


# flaky-gate

GitHub Action that runs your test suite, detects flaky tests statistically, and fails CI only on **deterministic** failures — so red builds actually mean broken code.

## Usage

```yaml
- uses:zachisfine/flaky-gate@v1
  with:
    command: npm test
    result-file: junit.xml
```

### Inputs

| Input | Default | Description |
| --- | --- | --- |
| `command` | (required) | Test command to run |
| `workdir` | `.` | Working directory |
| `result-file` | (auto-detect) | Path to JUnit XML output |
| `history-file` | `.flaky-gate-history.json` | Cross-run outcome history |
| `quarantine-file` | `.flaky-gate-quarantine.json` | Quarantined (flaky) test list |
| `min-runs` | `3` | Minimum runs before quarantine applies |
| `quarantine-threshold` | `2` | Failures needed to auto-quarantine |
| `update-quarantine` | `true` | Write newly detected flaky tests to quarantine |
| `fail-on-flaky` | `false` | Also fail on flaky tests (not just deterministic) |
| `result-format` | `junit` | Result file format (junit only for now) |
| `github-token` | `''` | Token for posting PR report comments |

### Outputs

| Output | Description |
| --- | --- |
| `exit-code` | Exit code of the test command |
| `flaky-count` | Tests detected as flaky |
| `deterministic-failures` | Non-flaky failures |
| `quarantined-count` | Total quarantined tests |

## How it works

1. Runs your test command, which writes JUnit XML.
2. Parses the XML into stable test IDs (`classname::name`).
3. Normalizes failure messages (strips durations, addresses, timestamps) so identical root causes hash the same across runs.
4. Records outcomes in a JSON history file keyed by test ID.
5. A test is **flaky** if it has both passing and failing history — it is quarantined and its failures do not fail the gate.
6. A test is a **deterministic failure** if it fails consistently with the same normalized message and never passes — this fails the gate.
7. Emits a markdown report to `$GITHUB_STEP_SUMMARY` (and optionally a PR comment).

## Why it matters

Flaky tests destroy trust in CI. Teams start ignoring red builds, and real bugs slip through. flaky-gate restores signal by separating flaky noise from real failures.

## Development

```bash
npm install
npm test
npm run build   # bundles dist/index.js and dist/post.js via ncc
```

## License

MIT


