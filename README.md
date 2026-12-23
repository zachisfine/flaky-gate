<div align="center">

# flaky-gate

**Detect flaky tests. Gate CI on real failures only.**

[![Self-test](https://github.com/zachisfine/flaky-gate/actions/workflows/self-test.yml/badge.svg)](https://github.com/zachisfine/flaky-gate/actions/workflows/self-test.yml)
[![Release](https://img.shields.io/github/v/release/zachisfine/flaky-gate)](https://github.com/zachisfine/flaky-gate/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Stop ignoring red CI builds. flaky-gate separates flaky noise from real failures — so when your build is red, it actually means something is broken.

</div>

---

## Quick start

Add this to any workflow that runs tests:

```yaml
- name: Test with flaky gate
  uses: zachisfine/flaky-gate@v1
  with:
    command: npm test
    result-file: junit.xml
```

That's it. Your build now fails only on **deterministic** failures. Flaky tests are detected, quarantined, and reported — but they no longer block your merge.

---

## How it works

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  Run tests      │────▶│  Parse JUnit XML │────▶│  Detect flaky   │
│  (your command) │     │  (normalized)    │     │  (statistics)   │
└─────────────────┘     └──────────────────┘     └────────┬────────┘
                                                          │
                    ┌─────────────────────────────────────┘
                    ▼
         ┌─────────────────────┐
         │  Quarantine flaky   │
         │  fail on real bugs  │
         └─────────────────────┘
```

1. **Runs your test command** — any language, any framework, as long as it emits JUnit XML
2. **Parses results** — normalizes failure messages (strips durations, addresses, timestamps) so identical root causes match across runs
3. **Tracks history** — records pass/fail outcomes per test across commits in a JSON file
4. **Detects flaky** — a test with both passing and failing history is flaky
5. **Quarantines** — flaky tests are moved to a quarantine list; their failures don't block the build
6. **Gates** — deterministic failures (consistent, no pass history) fail the build

The gate **fails closed**: when it cannot trust the results, the step fails. See [When the step fails](#when-the-step-fails).

---

## Why flaky tests destroy your CI

| Scenario            | Without flaky-gate | With flaky-gate                         |
| ------------------- | ------------------ | --------------------------------------- |
| 1 flaky test fails  | ❌ Build fails     | ✅ Build passes, flaky test quarantined |
| Real bug introduced | ❌ Build fails     | ❌ Build fails (correctly)              |
| Flaky test passes   | ✅ Build passes    | ✅ Build passes                         |
| Team trust in CI    | Erodes over time   | Restored — red means broken             |

---

## Installation

### Basic

```yaml
- uses: zachisfine/flaky-gate@v1
  with:
    command: npm test
```

### With PR reporting

```yaml
- uses: zachisfine/flaky-gate@v1
  with:
    command: pytest --junitxml=results.xml
    result-file: results.xml
    github-token: ${{ secrets.GITHUB_TOKEN }}
```

### Custom thresholds

```yaml
- uses: zachisfine/flaky-gate@v1
  with:
    command: go test ./...
    min-runs: '5'
    quarantine-threshold: '3'
    fail-on-flaky: 'false'
```

---

## Inputs

| Input                  | Required | Default                       | Description                                                                   |
| ---------------------- | -------- | ----------------------------- | ----------------------------------------------------------------------------- |
| `command`              | ✅       | —                             | Test command to run, [through a shell](#the-command-runs-in-a-shell)          |
| `workdir`              |          | `.`                           | Working directory for the command                                             |
| `result-file`          |          | (auto)                        | Path to the JUnit XML file the command writes; it must be written by this run |
| `history-file`         |          | `.flaky-gate-history.json`    | Cross-run outcome history                                                     |
| `quarantine-file`      |          | `.flaky-gate-quarantine.json` | Quarantined test list                                                         |
| `min-runs`             |          | `3`                           | Minimum runs before quarantine applies                                        |
| `quarantine-threshold` |          | `2`                           | Failures needed to auto-quarantine                                            |
| `update-quarantine`    |          | `true`                        | Write newly detected flaky tests to quarantine                                |
| `fail-on-flaky`        |          | `false`                       | Also fail on flaky tests (not just deterministic)                             |
| `result-format`        |          | `junit`                       | Result file format. Only `junit` is supported; any other value fails the step |
| `github-token`         |          | `''`                          | Token for posting PR report comments. Not passed on to the test command       |

### The command runs in a shell

`command` is executed like a workflow `run:` step, so `&&`, pipes, redirects and environment variable expansion work; with bash and sh, `VAR=value cmd` works too:

| Runner          | Shell                                                  |
| --------------- | ------------------------------------------------------ |
| Linux / macOS   | `bash --noprofile --norc -eo pipefail -c "<command>"`  |
| No bash on PATH | `sh -e -c "<command>"` (for example Alpine containers) |
| Windows         | `cmd.exe /D /S /C "<command>"`                         |

```yaml
- uses: zachisfine/flaky-gate@v1
  with:
    command: go test -v ./... 2>&1 | go-junit-report > junit.xml
    result-file: junit.xml
```

With `pipefail`, a failing `go test` still makes the pipeline exit non-zero. That holds for the bash row only: `sh` and `cmd.exe` have no `pipefail`, so in a pipeline they report only the last command's exit status, and a crash or build failure on the left of a pipe reaches the gate as exit 0. A test command that must be piped needs bash (or a script that checks the status itself) for such a failure to fail the step. On Windows the command must be a single `cmd.exe` line: use `%VAR%`, not `$VAR`, and `set VAR=value&& cmd` instead of `VAR=value cmd` (no space before `&&`, or the space becomes part of the value). `cmd.exe /C` would run only the first line of a multi-line value, so a `command` containing a line break (for example a `command: |` block with several lines) fails the step on Windows before anything runs: join the commands with `&&`, or put them in a script and run that. Multi-line commands work with bash and sh. To use another shell on Windows, invoke it explicitly, for example `command: bash -c "..."` or `command: bash ./ci/test.sh`.

The command writes directly to the step log: its stdout and stderr are the action's own, so the output is not captured, buffered or reformatted by the action on any runner, however long it is. Its stdin is closed (reads return end-of-file).

The command inherits the step's environment except for the `github-token` input (`INPUT_GITHUB-TOKEN`), which is removed so the token given for PR comments is not readable by your tests.

### When the step fails

Besides deterministic test failures (and flaky tests when `fail-on-flaky` is set), the step fails whenever the results cannot be trusted:

- **The command cannot be started** — for example `workdir` does not exist or is not a directory. A `workdir` that is there but cannot be inspected is reported with the underlying error (`the working directory "<workdir>" could not be inspected: EACCES: permission denied ...`) rather than as missing.
- **The command has more than one line on Windows** — `cmd.exe` would silently run only the first line, so nothing is run.
- **The command exits non-zero and no failing test explains it** — no test cases were parsed, or every parsed test passed. This is what a crash, a compile error, a timeout or an out-of-memory kill looks like.
- **The result file is missing** — the configured `result-file` does not exist or is a directory (it must name the JUnit XML file itself, not the folder it is written to), or auto-detection finds none of `junit.xml`, `test-results/junit.xml`, `results.xml`, `surefire-reports/TEST-*.xml` under `workdir`.
- **The result file cannot be read** — for example a report written by a container as another user. The error names the path and the underlying cause instead of reporting the file as missing: `Could not read result file "<path>" ...: EACCES: permission denied ...` when the file itself is unreadable, or `Could not read result directory "<dir>" ...: EACCES: permission denied ...` when a report directory searched by auto-detection cannot be listed. If another auto-detected location does hold a result file, the unreadable location is still named: in the error when that file is stale, and in a warning when it is fresh and the gate goes on to use it.
- **The result file is stale** — it was not written by this run of the command (unchanged since before the command started, or dated before it). Stale results are never recorded in the history.
- **`result-format` is not supported.**
- **The history or quarantine file cannot be written.**

A non-zero exit that _is_ explained by failing tests is handled by the flaky/deterministic classification as usual.

---

## Outputs

| Output                   | Description                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `exit-code`              | Exit code of the test command; `-1` if it was not run, could not be started or was killed without one |
| `flaky-count`            | Tests detected as flaky this run                                                                      |
| `deterministic-failures` | Non-flaky failures                                                                                    |
| `quarantined-count`      | Total quarantined tests after this run                                                                |

All four outputs are set on every run, including when the step fails.

Use outputs in later steps:

```yaml
- id: gate
  uses: zachisfine/flaky-gate@v1
  with:
    command: npm test

- if: steps.gate.outputs.flaky-count > 0
  run: echo "${{ steps.gate.outputs.flaky-count }} flaky tests detected"
```

---

## Full workflow example

```yaml
name: CI

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: '24'
          cache: 'npm'

      - run: npm ci

      - name: Run tests with flaky gate
        id: gate
        uses: zachisfine/flaky-gate@v1
        with:
          command: npm test
          result-file: junit.xml
          github-token: ${{ secrets.GITHUB_TOKEN }}

      - name: Comment on PR if flaky tests found
        if: steps.gate.outputs.flaky-count > 0
        run: |
          echo "⚠️ ${{ steps.gate.outputs.flaky-count }} flaky test(s) detected"
          echo "Quarantined: ${{ steps.gate.outputs.quarantined-count }}"
```

---

## Language support

flaky-gate works with any framework that emits JUnit XML:

| Language              | Framework     | Command                                                |
| --------------------- | ------------- | ------------------------------------------------------ |
| JavaScript/TypeScript | Jest          | `jest --reporters=jest-junit`                          |
| Python                | pytest        | `pytest --junitxml=junit.xml`                          |
| Go                    | go-test       | `go test -v ./... 2>&1 \| go-junit-report > junit.xml` |
| Java                  | Maven         | `mvn test` (surefire reports)                          |
| Ruby                  | RSpec         | `rspec --format j`                                     |
| Rust                  | cargo-nextest | `cargo nextest run`                                    |

---

## How detection works

A test is **flaky** when it produces both passing and failing outcomes across recorded runs. The detector uses pure statistics — no ML, no guessing:

```
Test: user.login
  Run 1: ✅ pass
  Run 2: ❌ fail (timeout after 5000ms)
  Run 3: ✅ pass
  Run 4: ❌ fail (timeout after 4800ms)

  → 2 passes + 2 failures = FLAKY
  → Quarantined after quarantine-threshold failures
```

Failure messages are normalized before comparison:

- Durations (`500ms`, `2.3s`) → `<N>`
- Memory addresses (`0x7fff...`) → `<ADDR>`
- Timestamps (`2026-12-22T10:30:00Z`) → `<TS>`
- Temp paths (`/tmp/...`) → `<TMP>`

This means the same root cause (e.g., a timeout that varies in duration) is recognized as identical across runs.

---

## Quarantine file

Quarantined tests are stored in `.flaky-gate-quarantine.json`:

```json
{
  "version": 1,
  "quarantined": {
    "user.test::login": {
      "reason": "auto-detected flaky",
      "addedAt": "2026-12-22T10:30:00Z"
    }
  },
  "detected": {
    "user.test::login": {
      "runs": 5,
      "passes": 2,
      "failures": 3,
      "detectedAt": "2026-12-22T10:30:00Z"
    }
  }
}
```

Commit this file to your repo so the quarantine persists across CI runs.

---

## Development

```bash
git clone https://github.com/zachisfine/flaky-gate
cd flaky-gate
npm ci
npm test               # run the Jest suite
npm run lint           # ESLint (flat config)
npm run format         # format with Prettier (format:check only verifies)
npm run build          # bundle dist/index.js and dist/post/index.js
npm run check-dist     # clean rebuild; fail if dist/ differs from what is committed
```

The action runs on Node 24 (`runs.using` in `action.yml`); `.node-version` and `engines` in `package.json` track it.

`dist/` is committed because GitHub runs the bundle directly. After changing anything under `src/` or bumping a dependency, run `npm run clean && npm run build` and commit the result — CI runs lint, the format check, the tests and `check-dist`, and fails when the bundle is stale. `.gitattributes` forces LF line endings so the build is identical on every platform.

---

## Roadmap

- [ ] TAP format support
- [ ] GitHub check runs with inline annotations
- [ ] Slack/Discord notifications
- [ ] Per-branch history isolation
- [ ] Automatic PR comment updates (not just new comments)

---

## License

MIT — use it, fork it, ship it.

---

<div align="center">

**If flaky-gate saves your team from ignoring CI, star the repo.**

</div>
