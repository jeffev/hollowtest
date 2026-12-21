# Changelog

## 0.4.0 (2026-12-21)

- **`--mutate --changed`: mutation-test a pull request's own code.** Mutates only the source lines changed in the working tree, or since the branch left `--base` (e.g. `origin/main`), up to 100 mutants. `--min-score` now applies to `--mutate` too, and on GitHub Actions every surviving mutant is an annotation on its line of the diff.
- **Parallel mutation.** Mutants run in up to 4 workers, each in a temporary copy of the project (`node_modules` linked, not copied), so the real files are never edited. The copies are checked first (they must pass the tests, and the tests must load the copied sources); otherwise it falls back to editing in place, one at a time. About 2.4x faster on the Python sample. `--jobs` sets the number of workers.
- **SARIF output.** `--format sarif` for GitHub code scanning, GitLab and IDEs, for both the static rules and `--mutate`.
- **Three Python rules.** `mock-no-assert` (`spy.called_once_with(1)` without `assert_`, or `spy.assert_called_once_with` without `()`), `unreachable-assertion` (checks after the raising line in `with pytest.raises(...)`) and `misused-assertion` (`assert f(), 42`, `assertTrue(x, expected)`). Run against the eight Python projects in the README, they found one real case each in flask and pydantic and no false positives.
- The GitHub Action takes `args` for extra flags.

## 0.3.0 (2026-11-23)

- **`--mutate` for Python.** Mutates comparisons, arithmetic, `and`/`or`, `not`, booleans, numbers, `if` conditions and returns in `.py` files, runs the related tests with pytest (or unittest when pytest is missing) and restores the source. Related tests are found by following imports through your packages, so a test that imports `mypkg` still exercises `mypkg/core.py`.
- **Unreached vs. survived.** A mutant that slips through is now probed: its expression is replaced with one that throws. If the tests still pass, no test runs that code, and it is reported as `unreached` instead of `survived`. That separates "the tests run this but check nothing" from "nothing runs this at all". Works with any runner, no coverage setup. `--no-probe` skips it. The JSON output gains `unreached` per run and `status: "unreached"` per mutant; `survived` still counts every mutant that slipped through.
- **pre-commit hook.** Add `jeffev/hollowtest` to `.pre-commit-config.yaml` to block commits with hollow tests.
- **Safer runs.** `--mutate` stops when the runner finds no tests, instead of reporting every mutant as a survivor.

Both ideas came from readers of the launch post. Thanks to gautamtalksdev and vladzoff.

## 0.2.0 (2026-11-01)

- First public release on npm: static rules for JS, TS and Python, `--fix`, `--mutate` for JS/TS, GitHub annotations, Claude Code plugin, and `eslint-plugin-hollowtest` 0.1.0.
