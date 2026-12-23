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

| Input                  | Required | Default                       | Description                                       |
| ---------------------- | -------- | ----------------------------- | ------------------------------------------------- |
| `command`              | ✅       | —                             | Test command to run                               |
| `workdir`              |          | `.`                           | Working directory for the command                 |
| `result-file`          |          | (auto)                        | Path to JUnit XML output                          |
| `history-file`         |          | `.flaky-gate-history.json`    | Cross-run outcome history                         |
| `quarantine-file`      |          | `.flaky-gate-quarantine.json` | Quarantined test list                             |
| `min-runs`             |          | `3`                           | Minimum runs before quarantine applies            |
| `quarantine-threshold` |          | `2`                           | Failures needed to auto-quarantine                |
| `update-quarantine`    |          | `true`                        | Write newly detected flaky tests to quarantine    |
| `fail-on-flaky`        |          | `false`                       | Also fail on flaky tests (not just deterministic) |
| `result-format`        |          | `junit`                       | Result file format                                |
| `github-token`         |          | `''`                          | Token for posting PR report comments              |

---

## Outputs

| Output                   | Description                            |
| ------------------------ | -------------------------------------- |
| `exit-code`              | Exit code of the test command          |
| `flaky-count`            | Tests detected as flaky this run       |
| `deterministic-failures` | Non-flaky failures                     |
| `quarantined-count`      | Total quarantined tests after this run |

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

| Language              | Framework     | Command                                |
| --------------------- | ------------- | -------------------------------------- |
| JavaScript/TypeScript | Jest          | `jest --reporters=jest-junit`          |
| Python                | pytest        | `pytest --junitxml=junit.xml`          |
| Go                    | go-test       | `go test -v ./...` (with junit report) |
| Java                  | Maven         | `mvn test` (surefire reports)          |
| Ruby                  | RSpec         | `rspec --format j`                     |
| Rust                  | cargo-nextest | `cargo nextest run`                    |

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
