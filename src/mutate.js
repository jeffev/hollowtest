import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { parseSource, walk } from './ast.js';
import { fileURLToPath } from 'node:url';
import { discoverTestFiles, resolveImport, findPython } from './index.js';
import { toSarif, sarifResult } from './report.js';

const JOURNAL = '.hollowtest-restore.json';
// Swapped in for the mutated expression of a survivor: if the tests still pass, nothing runs that code.
const PROBE = {
  js: "(() => { throw new Error('hollowtest probe') })()",
  py: "(_ for _ in ()).throw(RuntimeError('hollowtest probe'))",
};
const PY_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'python', 'mutate_py.py');
const isPy = (f) => f.endsWith('.py');
const FLIP = { '===': '!==', '!==': '===', '==': '!=', '!=': '==', '<': '<=', '<=': '<', '>': '>=', '>=': '>', '+': '-', '-': '+', '*': '/', '/': '*', '&&': '||', '||': '&&', '??': '&&' };
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const red = c('31'), green = c('32'), yellow = c('33'), dim = c('2'), bold = c('1'), cyan = c('36');

/** Small seeded PRNG so a run is reproducible (--seed). */
function rng(seed) {
  let s = [...String(seed)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 2166136261);
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** Enumerate mutation candidates in one source file. Each is a text splice. */
export function findMutants(code, file) {
  let ast;
  try { ast = parseSource(code, file); } catch { return []; }
  const lines = code.split('\n');
  const out = [];
  const add = (node, start, end, replacement, label, probe = node) => {
    const lineNo = code.slice(0, start).split('\n').length;
    if (/hollowtest-ignore|istanbul ignore|c8 ignore/.test(lines[lineNo - 1] || '') || /^\s*(\/\/|\/\*|\*).*hollowtest-ignore/.test(lines[lineNo - 2] || '')) return;
    out.push({ file, start, end, replacement, original: code.slice(start, end), line: lineNo, label, probeStart: probe.start, probeEnd: probe.end });
  };
  walk(ast.program, (node, parent) => {
    if (node.type.startsWith('TS') && node.type !== 'TSAsExpression' && node.type !== 'TSNonNullExpression' && node.type !== 'TSSatisfiesExpression') return false;
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration') return false;
    if (node.type === 'CallExpression') {
      const callee = code.slice(node.callee.start, node.callee.end);
      if (/^(console|logger|log|debug|assert|invariant|warning)\b/.test(callee)) return false;
    }
    if ((node.type === 'BinaryExpression' || node.type === 'LogicalExpression') && FLIP[node.operator]) {
      // String concatenation: `+` on a string literal or template is noise, skip it.
      if (node.operator === '+' && [node.left, node.right].some((n) => n.type === 'StringLiteral' || n.type === 'TemplateLiteral')) return;
      const between = code.slice(node.left.end, node.right.start);
      const idx = between.indexOf(node.operator);
      if (idx >= 0) {
        const start = node.left.end + idx;
        add(node, start, start + node.operator.length, FLIP[node.operator], `${node.operator} → ${FLIP[node.operator]}`);
      }
    } else if (node.type === 'UnaryExpression' && node.operator === '!' && parent?.type !== 'UnaryExpression') {
      add(node, node.start, node.argument.start, '', 'remove !');
    } else if (node.type === 'BooleanLiteral') {
      add(node, node.start, node.end, String(!node.value), `${node.value} → ${!node.value}`);
    } else if (node.type === 'IfStatement') {
      add(node, node.test.start, node.test.end, node.alternate ? 'false' : 'true', node.alternate ? 'if (…) → if (false)' : 'if (…) → if (true)', node.test);
    } else if (node.type === 'ConditionalExpression') {
      add(node, node.test.start, node.test.end, 'false', 'ternary → always else', node.test);
    } else if (node.type === 'ReturnStatement' && node.argument && !['Identifier', 'NullLiteral'].includes(node.argument.type) && !(node.argument.type === 'Identifier' && node.argument.name === 'undefined')) {
      add(node, node.argument.start, node.argument.end, 'null', 'return … → return null', node.argument);
    } else if (node.type === 'NumericLiteral' && parent?.type !== 'MemberExpression' && parent?.type !== 'ObjectProperty' && node.value !== 0) {
      add(node, node.start, node.end, String(node.value + 1), `${node.value} → ${node.value + 1}`);
    }
  });
  return out;
}

function detectRunner(cwd) {
  let dir = path.resolve(cwd);
  while (true) {
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj)) {
      const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps.vitest) return 'npx vitest run --reporter=dot {files}';
      if (deps.jest) return 'npx jest --silent {files}';
      if (deps.mocha) return 'npx mocha {files}';
      if (deps.ava) return 'npx ava {files}';
      return 'node --test {files}';
    }
    const up = path.dirname(dir);
    if (up === dir) return 'node --test {files}';
    dir = up;
  }
}

// NODE_TEST_CONTEXT leaks in when hollowtest itself runs under `node --test` and makes a nested run report success.
const { NODE_TEST_CONTEXT: _ignored, ...baseEnv } = process.env;
const TEST_ENV = { ...baseEnv, CI: '1', FORCE_COLOR: '0', PYTHONDONTWRITEBYTECODE: '1' };

function testCommand(cmdTemplate, files, cwd) {
  const quoted = files.map((f) => JSON.stringify(path.relative(cwd, f).replace(/\\/g, '/'))).join(' ');
  return cmdTemplate.includes('{files}') ? cmdTemplate.replace('{files}', quoted) : cmdTemplate;
}

function runTests(cmdTemplate, files, timeoutMs, cwd) {
  const t0 = Date.now();
  const r = spawnSync(testCommand(cmdTemplate, files, cwd), { cwd, shell: true, timeout: timeoutMs, encoding: 'utf8', env: TEST_ENV, windowsHide: true });
  return { ok: r.status === 0, timedOut: r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM', ms: Date.now() - t0, output: (r.stdout || '') + (r.stderr || '') };
}

const live = new Set();
function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } }
}

/** Same as runTests, without blocking: several sandboxes run their tests at once. */
function runTestsAsync(cmdTemplate, files, timeoutMs, cwd) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let output = '';
    let timedOut = false;
    const child = spawn(testCommand(cmdTemplate, files, cwd), { cwd, shell: true, env: TEST_ENV, windowsHide: true, detached: process.platform !== 'win32' });
    live.add(child);
    const keep = (d) => { output = (output + d).slice(-20_000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const done = (code) => { clearTimeout(timer); live.delete(child); resolve({ ok: code === 0 && !timedOut, timedOut, ms: Date.now() - t0, output }); };
    child.on('close', done);
    child.on('error', () => done(1));
  });
}

function restoreFromJournal(cwd) {
  const j = path.join(cwd, JOURNAL);
  if (!fs.existsSync(j)) return 0;
  const saved = JSON.parse(fs.readFileSync(j, 'utf8'));
  for (const [file, content] of Object.entries(saved)) fs.writeFileSync(file, content);
  fs.unlinkSync(j);
  return Object.keys(saved).length;
}

/** Ask the stdlib-only Python helper for the import map or for mutants. */
function callPython(py, request) {
  const r = spawnSync(py.cmd, [...py.args, '-I', PY_SCRIPT], { input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('Python mutation helper failed: ' + (r.stderr || '').slice(-2000));
  return JSON.parse(r.stdout);
}

/** pytest when it is installed, otherwise unittest (both take test file paths). */
export function detectPyRunner(cwd, py) {
  const exe = [/\s/.test(py.cmd) ? JSON.stringify(py.cmd) : py.cmd, ...py.args].join(' ');
  const hasPytest = spawnSync(py.cmd, [...py.args, '-c', 'import pytest'], { cwd, encoding: 'utf8' }).status === 0;
  return hasPytest ? `${exe} -m pytest -q -x -p no:cacheprovider {files}` : `${exe} -m unittest {files}`;
}

/** Map each JS/TS source file to the test files that import it. */
function mapJsTests(tests, testSet, testsBySource) {
  for (const t of tests) {
    let ast;
    try { ast = parseSource(fs.readFileSync(t, 'utf8'), t); } catch { continue; }
    walk(ast.program, (n) => {
      let spec = null;
      if (n.type === 'ImportDeclaration' && n.importKind !== 'type') spec = n.source.value;
      else if (n.type === 'CallExpression' && (n.callee.name === 'require' || n.callee.type === 'Import') && n.arguments[0]?.type === 'StringLiteral') spec = n.arguments[0].value;
      if (!spec) return;
      const target = resolveImport(t, spec);
      if (!target || testSet.has(target) || /node_modules/.test(target)) return;
      if (!testsBySource.has(target)) testsBySource.set(target, new Set());
      testsBySource.get(target).add(t);
    });
  }
}

/**
 * Lines changed in the working tree, or since the merge base with `base`, as Map(absolute file -> Set of
 * line numbers in the current file). New untracked files map to null: every line counts.
 */
export function changedLines(base, cwd = process.cwd()) {
  const git = (args) => {
    const r = spawnSync('git', ['-c', 'core.quotepath=off', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`);
    return r.stdout;
  };
  const top = git(['rev-parse', '--show-toplevel']).trim();
  const from = base ? git(['merge-base', base, 'HEAD']).trim() : 'HEAD';
  const out = new Map();
  let file = null;
  for (const line of git(['diff', '-U0', '--no-color', '--no-ext-diff', from]).split('\n')) {
    if (line.startsWith('+++ ')) {
      const name = line.slice(4).replace(/^"(.*)"$/, '$1');
      file = name === '/dev/null' ? null : path.resolve(top, name.replace(/^b\//, ''));
      if (file && !out.has(file)) out.set(file, new Set());
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      for (let i = start; i < start + count; i++) out.get(file).add(i);
    }
  }
  for (const name of git(['ls-files', '--others', '--exclude-standard']).split('\n').map((s) => s.trim()).filter(Boolean)) out.set(path.resolve(top, name), null);
  return out;
}

// ---------------------------------------------------------------- sandboxes

const SANDBOX_SKIP = new Set(['node_modules', '.git', '.hg', '.svn', '.venv', 'venv', '.tox', '.nox', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'coverage', '.nyc_output', '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache']);
const SANDBOX_MAX_FILES = 20_000;
const SANDBOX_MAX_BYTES = 300 * 1024 * 1024;

export function defaultJobs() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(4, cpus - 1));
}

/** Files to copy into a sandbox, or null if the project is too big to copy cheaply. */
function sandboxPlan(root) {
  const files = [];
  const links = [];
  let bytes = 0;
  const visit = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules') { links.push(p); continue; }
        if (SANDBOX_SKIP.has(e.name) || fs.existsSync(path.join(p, 'pyvenv.cfg'))) continue;
        if (visit(p) === false) return false;
      } else if (e.isFile()) {
        if (e.name === JOURNAL) continue;
        bytes += fs.statSync(p).size;
        files.push(p);
        if (files.length > SANDBOX_MAX_FILES || bytes > SANDBOX_MAX_BYTES) return false;
      }
    }
  };
  return visit(root) === false ? null : { files, links };
}

function createSandbox(root, plan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hollowtest-'));
  const linked = [];
  for (const f of plan.files) {
    const to = path.join(dir, path.relative(root, f));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(f, to);
  }
  for (const l of plan.links) {
    const to = path.join(dir, path.relative(root, l));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.symlinkSync(l, to, process.platform === 'win32' ? 'junction' : 'dir');
    linked.push(to);
  }
  return { dir, linked };
}

/** Unlink the node_modules links first, so removing the copy can never reach the real node_modules. */
function removeSandbox(sb) {
  for (const l of sb.linked) {
    try { fs.unlinkSync(l); } catch { try { fs.rmdirSync(l); } catch {} }
  }
  if (sb.linked.some((l) => fs.existsSync(l))) return; // a link survived: leave the temp dir rather than risk it
  try { fs.rmSync(sb.dir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}

const CANARY = { js: "throw new Error('hollowtest canary');\n", py: "raise RuntimeError('hollowtest canary')\n" };

/**
 * Mutation check: for each mutant, change the source, run only the tests that import it, and put the
 * source back. A mutant that survives is a behavior change no test notices. Each survivor then gets a
 * probe (its expression replaced by one that throws): if the tests still pass, no test runs that code
 * at all, and the survivor is reported as unreached instead.
 *
 * With jobs > 1 the mutants run in parallel, each worker in its own copy of the project, so the real
 * files are never touched. If a copy does not behave like the project (a test that fails there, or a
 * source change the tests do not see), it falls back to mutating in place, one mutant at a time.
 */
export async function runMutation(inputs, opts = {}) {
  const cwd = process.cwd();
  const restored = restoreFromJournal(cwd);
  if (restored) console.error(yellow(`Restored ${restored} file(s) from an interrupted previous run.`));
  const format = opts.format || (opts.json ? 'json' : 'text');
  const quiet = format === 'json' || format === 'sarif';
  const log = (...a) => { if (!quiet) console.log(...a); };

  const tests = discoverTestFiles(['.'], { include: opts.include });
  const testSet = new Set(tests);
  const testsBySource = new Map();
  mapJsTests(tests.filter((t) => !isPy(t)), testSet, testsBySource);

  const pyTests = tests.filter(isPy);
  let py = null;
  if (pyTests.length) {
    py = findPython();
    if (py) {
      const { testsBySource: pyMap } = callPython(py, { cmd: 'map', tests: pyTests, cwd });
      for (const [src, ts] of Object.entries(pyMap)) testsBySource.set(path.resolve(src), new Set(ts.map((t) => path.resolve(t))));
    }
  }

  const wanted = inputs.map((p) => path.resolve(p));
  let sources = [...testsBySource.keys()].filter((s) => wanted.some((w) => s === w || s.startsWith(w + path.sep)) && !/(\.|_|-)(test|spec)\./.test(s));
  // git and the file walk can spell one path differently (C:\Users\RUNNER~1 vs C:/Users/runneradmin).
  const real = (f) => { try { return fs.realpathSync.native(f); } catch { return path.resolve(f); } };
  const changed = opts.lines ? new Map([...opts.lines].map(([f, set]) => [real(f), set])) : null;
  if (changed) sources = sources.filter((s) => changed.has(real(s)));
  if (!sources.length) {
    if (opts.lines) {
      log(green('No changed source lines that a test imports, so there is nothing to mutate.'));
      if (format === 'json') console.log(JSON.stringify({ score: null, mutants: 0, killed: 0, survived: 0, unreached: 0, results: [] }, null, 2));
      if (format === 'sarif') console.log(toSarif(null, { version: opts.version, extraRules: MUTATION_RULES }));
      return 0;
    }
    const pyHint = pyTests.length && !py ? '\nPython 3.8+ was not found (set HOLLOWTEST_PYTHON to point at it).' : '';
    console.log(yellow('No source files imported by tests under: ' + inputs.join(', ')) + dim('\nPass a source path that your tests import, e.g. `npx hollowtest --mutate src/cart.ts` or `--mutate app/cart.py`.' + pyHint));
    return 2;
  }

  const langOf = (f) => (isPy(f) ? 'py' : 'js');
  const langs = [...new Set(sources.map(langOf))];
  const cmds = {};
  for (const l of langs) cmds[l] = opts.testCmd || (l === 'py' ? detectPyRunner(cwd, py) : detectRunner(cwd));
  const relatedTests = (l) => [...new Set(sources.filter((s) => langOf(s) === l).flatMap((s) => [...testsBySource.get(s)]))];
  const runnerText = langs.map((l) => cmds[l]).join(' | ');

  const all = [];
  for (const s of sources.filter((f) => !isPy(f))) all.push(...findMutants(fs.readFileSync(s, 'utf8'), s));
  const pySources = sources.filter(isPy);
  if (pySources.length) {
    const { mutants } = callPython(py, { cmd: 'mutants', files: pySources });
    for (const [file, list] of Object.entries(mutants)) all.push(...list.map((m) => ({ ...m, file: path.resolve(file) })));
  }
  const candidates = changed ? all.filter((m) => { const set = changed.get(real(m.file)); return set === null || set.has(m.line); }) : all;
  // Shuffle deterministically, then take a spread across files.
  const random = rng(opts.seed ?? 'hollowtest');
  for (let i = candidates.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [candidates[i], candidates[j]] = [candidates[j], candidates[i]]; }
  const picked = candidates.slice(0, opts.maxMutants || 30);
  const scope = opts.lines ? 'changed lines in ' : '';
  log(`${bold('hollowtest --mutate')}  ${dim(`${scope}${sources.length} source file(s), ${langs.reduce((n, l) => n + relatedTests(l).length, 0)} test file(s), runner: ${runnerText}`)}`);
  if (!picked.length) {
    log(green('No mutants on the changed lines (only comments, imports, logging or ignored lines changed).'));
    if (format === 'json') console.log(JSON.stringify({ score: null, mutants: 0, killed: 0, survived: 0, unreached: 0, runner: runnerText, results: [] }, null, 2));
    if (format === 'sarif') console.log(toSarif(null, { version: opts.version, extraRules: MUTATION_RULES }));
    return 0;
  }

  const timeouts = {};
  for (const l of langs) {
    const baseline = runTests(cmds[l], relatedTests(l), 300_000, cwd);
    if (!baseline.ok) {
      console.error(red('The tests fail before any mutation, so the check cannot run. Output:\n') + baseline.output.slice(-3000));
      return 2;
    }
    // "0 passing" / "no tests ran": a runner that finds nothing passes every mutant.
    if (/\b(Ran 0 tests|no tests ran|collected 0 items|0 passing)\b/i.test(baseline.output)) {
      console.error(red(`The test runner ran no tests (${cmds[l]}), so every mutant would survive. Pass --test-cmd.`));
      return 2;
    }
    timeouts[l] = Math.max(10_000, baseline.ms * 3);
  }

  const originals = new Map(sources.map((s) => [s, fs.readFileSync(s, 'utf8')]));
  const jobsWanted = Math.max(1, Number(opts.jobs ?? defaultJobs()) || 1);
  const workers = await setUpWorkers({ cwd, jobs: Math.min(jobsWanted, picked.length), sources, originals, langOf, cmds, relatedTests, testsBySource, timeouts, log });

  const results = new Array(picked.length);
  let probes = 0;
  try {
    let next = 0;
    let shown = 0;
    await Promise.all(workers.list.map(async (w) => {
      while (next < picked.length) {
        const i = next++;
        const m = picked[i];
        const r = await w.trySplice(m.file, m.start, m.end, m.replacement);
        const status = r.timedOut ? 'timeout' : r.ok ? 'survived' : 'killed';
        results[i] = { ...m, status };
        if (!quiet) process.stdout.write(status === 'survived' ? red('S') : status === 'timeout' ? yellow('T') : green('.'));
        if (!quiet && ++shown % 50 === 0) process.stdout.write('\n');
      }
    }));
    if (opts.probe !== false) {
      // One probe per distinct expression: several survivors often share one.
      const byProbe = new Map();
      for (const r of results) {
        if (r.status !== 'survived' || r.probeStart == null) continue;
        const key = `${r.file}:${r.probeStart}:${r.probeEnd}`;
        if (!byProbe.has(key)) byProbe.set(key, []);
        byProbe.get(key).push(r);
      }
      const groups = [...byProbe.values()];
      let g = 0;
      await Promise.all(workers.list.map(async (w) => {
        while (g < groups.length) {
          const group = groups[g++];
          const { file, probeStart, probeEnd } = group[0];
          const r = await w.trySplice(file, probeStart, probeEnd, PROBE[langOf(file)]);
          probes++;
          if (r.ok) for (const m of group) m.status = 'unreached';
        }
      }));
    }
  } finally {
    workers.close();
  }

  const originalsByRel = new Map();
  for (const r of results) {
    const rel = path.relative(cwd, r.file).replace(/\\/g, '/');
    originalsByRel.set(rel, originals.get(r.file));
    r.file = rel;
  }
  const killed = results.filter((r) => r.status === 'killed' || r.status === 'timeout').length;
  const unreached = results.filter((r) => r.status === 'unreached').length;
  const score = results.length ? Math.round((100 * killed) / results.length) : null;
  const belowMin = opts.minScore !== undefined && score !== null && score < Number(opts.minScore);
  const exitCode = belowMin ? 1 : 0;
  const order = (a, b) => a.file.localeCompare(b.file) || a.line - b.line;
  const survivors = results.filter((r) => r.status === 'survived').sort(order);
  const notRun = results.filter((r) => r.status === 'unreached').sort(order);
  const lineText = (s) => originalsByRel.get(s.file).split(/\r?\n/)[s.line - 1].trim();

  if (format === 'json') {
    console.log(JSON.stringify({ score, mutants: results.length, killed, survived: results.length - killed, unreached, runner: runnerText, jobs: workers.list.length, results: results.map(({ start, end, probeStart, probeEnd, ...r }) => r) }, null, 2));
    return exitCode;
  }
  if (format === 'sarif') {
    const extra = [...survivors, ...notRun].map((s) => sarifResult({ rule: s.status === 'survived' ? 'mutant-survived' : 'mutant-unreached', severity: s.status === 'survived' ? 'warn' : 'info', message: mutantMessage(s) }, s.file, s.line));
    console.log(toSarif(null, { version: opts.version, extraRules: MUTATION_RULES, extra }));
    return exitCode;
  }
  if (format === 'github') {
    for (const s of survivors) console.log(`::warning file=${s.file},line=${s.line},title=hollowtest: mutant survived::${ghEsc(mutantMessage(s))}`);
    for (const s of notRun) console.log(`::notice file=${s.file},line=${s.line},title=hollowtest: no test runs this::${ghEsc(mutantMessage(s))}`);
  }
  console.log('\n');
  const show = (list, tag) => {
    for (const s of list) {
      console.log(`  ${tag}  ${dim(`${s.file}:${s.line}`)}  ${bold(s.label)}`);
      console.log(`             ${dim(lineText(s).slice(0, 110))}`);
    }
  };
  show(survivors, red('survived '));
  show(notRun, yellow('unreached'));
  const slipped = results.length - killed;
  const colorFor = score >= 80 ? green : score >= 60 ? yellow : red;
  const split = unreached ? ` (${survivors.length} in code the tests run, ${unreached} in code no test runs)` : '';
  console.log(`\n${bold('Mutation score')}  ${colorFor(bold(`${score}%`))}  ${dim(`${killed} of ${results.length} breaking changes caught by a test, ${slipped} slipped through${split}`)}`);
  if (survivors.length) console.log(dim('survived: the tests run this code but no assertion notices the change. Add an assertion that would fail for it.'));
  if (notRun.length) console.log(dim('unreached: no test runs this code at all (or an error there is swallowed). Cover it first; assertions come after.'));
  const sampled = opts.lines ? `Mutated ${results.length} of ${candidates.length} possible mutants on changed lines` : `Sampled ${results.length} of ${all.length} possible mutants`;
  const par = workers.list.length > 1 ? `, ${workers.list.length} in parallel` : '';
  console.log(dim(`${sampled} (seed ${opts.seed ?? 'hollowtest'})${probes ? `, plus ${probes} reachability probe(s)` : ''}${par}.${candidates.length > results.length ? ' Use --max-mutants for more.' : ''}`));
  if (belowMin) console.error(`\nhollowtest: mutation score ${score} is below --min-score ${opts.minScore}`);
  return exitCode;
}

export const MUTATION_RULES = [
  { id: 'mutant-survived', severity: 'warn', title: 'Mutant survived', why: 'The tests run this code, but none of them fails when it is broken on purpose.' },
  { id: 'mutant-unreached', severity: 'info', title: 'Code no test runs', why: 'Breaking this code made no test fail, and a probe showed no test executes it at all.' },
];

function mutantMessage(s) {
  return s.status === 'survived'
    ? `\`${s.original}\` → \`${s.replacement || '(removed)'}\` (${s.label}) and every related test still passes. Add an assertion that fails for this change.`
    : `No test runs this code: changing \`${s.original}\` (${s.label}) went unnoticed and a probe here did not run either.`;
}

const ghEsc = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/**
 * Workers that apply one splice, run the related tests and undo it. Parallel workers each own a copy of
 * the project; a single worker (or the fallback) edits the real files, with a journal for crash recovery.
 */
async function setUpWorkers({ cwd, jobs, sources, originals, langOf, cmds, relatedTests, testsBySource, timeouts, log }) {
  const inPlace = () => {
    fs.writeFileSync(path.join(cwd, JOURNAL), JSON.stringify(Object.fromEntries(originals)));
    const restoreAll = () => { for (const [f, content] of originals) fs.writeFileSync(f, content); try { fs.unlinkSync(path.join(cwd, JOURNAL)); } catch {} };
    const onSignal = () => { restoreAll(); process.exit(130); };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    const worker = {
      async trySplice(file, start, end, text) {
        const src = originals.get(file);
        fs.writeFileSync(file, src.slice(0, start) + text + src.slice(end));
        const l = langOf(file);
        const r = runTests(cmds[l], [...testsBySource.get(file)], timeouts[l], cwd);
        fs.writeFileSync(file, src);
        return r;
      },
    };
    return { list: [worker], close() { restoreAll(); process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); } };
  };

  if (jobs < 2 || sources.some((s) => path.relative(cwd, s).startsWith('..'))) return inPlace();
  const plan = sandboxPlan(cwd);
  if (!plan) { log(dim('Project too large to copy for parallel runs; mutating in place, one at a time.')); return inPlace(); }

  const boxes = [];
  const cleanup = () => { for (const k of live) killTree(k); for (const b of boxes) removeSandbox(b); };
  const onSignal = () => { cleanup(); process.exit(130); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const close = () => { cleanup(); process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); };
  try {
    boxes.push(createSandbox(cwd, plan));
    // The copy must pass the tests, and must fail them when a source file is broken at the top.
    const box = boxes[0].dir;
    const inBox = (f) => path.join(box, path.relative(cwd, f));
    for (const l of Object.keys(cmds)) {
      const base = await runTestsAsync(cmds[l], relatedTests(l).map(inBox), Math.max(60_000, timeouts[l] * 2), box);
      const src = sources.find((s) => langOf(s) === l);
      fs.writeFileSync(inBox(src), CANARY[l] + originals.get(src));
      const canary = await runTestsAsync(cmds[l], [...testsBySource.get(src)].map(inBox), Math.max(60_000, timeouts[l] * 2), box);
      fs.writeFileSync(inBox(src), originals.get(src));
      if (!base.ok || canary.ok) {
        log(dim(`A copy of the project did not run like the original (${!base.ok ? 'tests fail there' : 'the tests do not load the copied sources'}); mutating in place, one at a time.`));
        close();
        return inPlace();
      }
    }
    while (boxes.length < jobs) boxes.push(createSandbox(cwd, plan));
  } catch (err) {
    log(dim(`Could not set up parallel copies (${err.message}); mutating in place, one at a time.`));
    close();
    return inPlace();
  }
  // Tests run slower when several suites share the machine.
  const slack = 1 + 0.5 * (boxes.length - 1);
  const list = boxes.map((b) => ({
    async trySplice(file, start, end, text) {
      const src = originals.get(file);
      const target = path.join(b.dir, path.relative(cwd, file));
      fs.writeFileSync(target, src.slice(0, start) + text + src.slice(end));
      const l = langOf(file);
      const r = await runTestsAsync(cmds[l], [...testsBySource.get(file)].map((t) => path.join(b.dir, path.relative(cwd, t))), timeouts[l] * slack, b.dir);
      fs.writeFileSync(target, src);
      return r;
    },
  }));
  return { list, close };
}
