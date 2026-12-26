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
    command: npx jest --reporters=default --reporters=jest-junit
    result-file: junit.xml
```

The command has to write a JUnit XML report, and `result-file` names it. The example is Jest with the [jest-junit](https://github.com/jest-community/jest-junit) reporter (`npm install --save-dev jest-junit`), which writes `junit.xml` into the directory it runs in; a command that writes no report, such as a bare `npm test`, fails the step (`Result file "<path>/junit.xml" does not exist`). [Language support](#language-support) has the command for other frameworks.

A test that fails in this run fails the step unless it is quarantined or its recorded history shows that it is flaky. That history lives in a JSON file, so flaky tests are only recognised once you [keep the state files between runs](#persisting-state-between-runs). Without them every failing test blocks, exactly as it would without flaky-gate.

---

## How it works

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  Run tests      │────▶│  Parse JUnit XML │────▶│  Detect flaky   │
│  (your command) │     │  (one outcome    │     │  (recorded      │
│                 │     │   per test)      │     │   history)      │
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
2. **Parses results** — one outcome per test for this run: pass, fail (a failure or an error) or skipped
3. **Tracks history** — appends the outcome and the commit it was seen on to a bounded per-test window in a JSON file
4. **Classifies the tests that failed in this run** — quarantined, flaky by history, or blocking
5. **Gates** — any blocking failure fails the step; flaky and quarantined failures are reported but do not block, unless `fail-on-flaky` is set
6. **Maintains the quarantine** — newly detected flaky tests are added, and tests that have been stable for a whole window are released

Only tests that ran in this run are considered: what an older run recorded about a test that has since been fixed, deleted or renamed never fails or excuses anything. See [How detection works](#how-detection-works).

The gate **fails closed**: when it cannot trust the results, the step fails. See [When the step fails](#when-the-step-fails).

---

## Why flaky tests destroy your CI

| Scenario               | Without flaky-gate | With flaky-gate                         |
| ---------------------- | ------------------ | --------------------------------------- |
| Known flaky test fails | ❌ Build fails     | ✅ Build passes, flaky test quarantined |
| Real bug introduced    | ❌ Build fails     | ❌ Build fails (correctly)              |
| Flaky test passes      | ✅ Build passes    | ✅ Build passes                         |
| Team trust in CI       | Erodes over time   | Restored — red means broken             |

---

## Installation

### Basic

```yaml
- uses: zachisfine/flaky-gate@v1
  with:
    command: npx jest --reporters=default --reporters=jest-junit
```

`result-file` is left out here: `junit.xml`, which jest-junit writes, is one of the [locations looked at by default](#result-files).

### With PR reporting

```yaml
name: Tests

on: [pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write # lets the token post the report comment
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-python@v6
        with:
          python-version: '3.x'
      - run: pip install pytest
      - uses: zachisfine/flaky-gate@v1
        with:
          command: pytest --junitxml=results.xml
          result-file: results.xml
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

The report is then also kept in one comment on the pull request; see [PR comment](#pr-comment) for the permission it needs and for pull requests from forks.

### Custom thresholds

```yaml
- uses: zachisfine/flaky-gate@v1
  with:
    command: gotestsum --junitfile junit.xml ./...
    result-file: junit.xml
    min-runs: '5'
    quarantine-threshold: '3'
    fail-on-flaky: 'false'
```

`go test` writes no JUnit XML by itself; [gotestsum](https://github.com/gotestyourself/gotestsum) (`go install gotest.tools/gotestsum@latest` in an earlier step) runs it and writes the report.

---

## Inputs

| Input                  | Required | Default                       | Description                                                                                                                                                                                     |
| ---------------------- | -------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`              | ✅       | —                             | Test command to run, [through a shell](#the-command-runs-in-a-shell)                                                                                                                            |
| `workdir`              |          | `.`                           | Working directory for the command; see [Paths](#paths)                                                                                                                                          |
| `result-file`          |          | (auto)                        | [JUnit XML files the command writes](#result-files): paths or patterns, one per line; written by this run                                                                                       |
| `history-file`         |          | `.flaky-gate-history.json`    | Recent outcomes per test. [Must be kept between runs](#persisting-state-between-runs) for flaky tests to be recognised                                                                          |
| `quarantine-file`      |          | `.flaky-gate-quarantine.json` | Tests whose failures do not block the gate                                                                                                                                                      |
| `min-runs`             |          | `3`                           | Recorded runs of a test (this run included) needed before its pass/fail flips can class it as flaky. Whole number of at least 1; above 20 the flip rule is off                                  |
| `quarantine-threshold` |          | `2`                           | Pass/fail flips within a test's recorded window that class it as flaky. Whole number of at least 1; `1` excuses every plain regression, above 19 the flip rule is off                           |
| `update-quarantine`    |          | `true`                        | Maintain the quarantine file: add newly detected flaky tests, release stable ones, drop tests that no longer run. `false` leaves the file untouched. [`true` or `false`](#true-or-false-inputs) |
| `fail-on-flaky`        |          | `false`                       | Also fail the step when a flaky or quarantined test failed in this run. [`true` or `false`](#true-or-false-inputs)                                                                              |
| `result-format`        |          | `junit`                       | Result file format. Only `junit` is supported; any other value fails the step                                                                                                                   |
| `github-token`         |          | `''`                          | Token for the [PR comment](#pr-comment); needs `pull-requests: write`. Not passed on to the test command                                                                                        |

### Paths

One rule holds for every path input (`workdir`, `history-file`, `quarantine-file` and each entry of `result-file`): an absolute path is used as written, and a relative path is resolved against the **workspace**, the directory the action runs in (`GITHUB_WORKSPACE`, the repository root in a normal job). `workdir` changes where the command runs and nothing else: it is not the base of any other input.

Only the [auto-detected result locations](#result-files) are looked up under `workdir`, because they are the places a test command writes to relative to where it runs. So with `workdir: packages/api` and a command that writes `junit.xml` there, either leave `result-file` out or set it to `packages/api/junit.xml`. When a relative `result-file` entry does not exist in the workspace but a file of that name does exist under `workdir`, the error says so and names the path to use.

This is how paths have always been resolved, so no workflow has to change. Missing parent directories of `history-file` and `quarantine-file` are created.

Log lines, warnings and errors show the **resolved, absolute path** of `workdir`, of the state files and of every result file, not the value as written in the workflow: with `result-file: packages/api/junit.xml` the log reads `Parsed 12 tests from /home/runner/work/repo/repo/packages/api/junit.xml`, and a missing file is reported as `Result file "/home/runner/work/repo/repo/packages/api/junit.xml" does not exist`. A message therefore always says where a file was looked for or written. A `result-file` pattern is not a path and is quoted as written; when a relative one matches nothing, the message names the directory it was searched from (`Result file pattern "reports/*.xml" matched no files in "/home/runner/work/repo/repo"`).

### True or false inputs

`update-quarantine` and `fail-on-flaky` take `true` or `false` in any letter case; `yes`, `on` and `1` are accepted for true, and `no`, `off` and `0` for false. Leaving the input out or empty gives its default. Any other value (a typo such as `ture`, for example) fails the step before the command runs, with an error that names the input, instead of being read as one or the other.

### Result files

`result-file` takes one path or pattern per line. Every file named is read and the results are merged into one run:

```yaml
- uses: zachisfine/flaky-gate@v1
  with:
    command: mvn -B verify
    result-file: |
      **/target/surefire-reports/TEST-*.xml
      **/target/failsafe-reports/TEST-*.xml
```

List only what the build writes: this example is for a build with both unit tests (Surefire) and integration tests (Failsafe), and without the Failsafe plugin its second line would match nothing and fail the step.

In a pattern, `*` matches any run of characters within one path segment, `?` matches one character, and `**` as a whole segment matches any number of directories (including none). There are no other wildcards: braces, brackets and `!` are ordinary characters. `**` does not descend into `node_modules`, into directories whose name starts with a dot, or through symbolic links, and a name that starts with a dot is matched only by a segment that starts with a dot. A pattern that would have to search more than 20000 directories, or more than 256 levels deep, fails the step: make it more specific.

Every entry must name at least one file written by this run. A file matched by a pattern but left over from an earlier run is left out, with a warning, as long as the same entry also matches a fresh file.

Without `result-file` these locations under `workdir` are all looked at, and every file in them that this run wrote is read:

| Location                             | Written by                           |
| ------------------------------------ | ------------------------------------ |
| `junit.xml`                          | jest-junit, gotestsum, many others   |
| `test-results/junit.xml`             |                                      |
| `results.xml`                        |                                      |
| `surefire-reports/TEST-*.xml`        |                                      |
| `target/surefire-reports/TEST-*.xml` | Maven Surefire (one file per class)  |
| `target/failsafe-reports/TEST-*.xml` | Maven Failsafe                       |
| `build/test-results/*/TEST-*.xml`    | Gradle (`build/test-results/<task>`) |

Results in several locations are merged, like the files of a `result-file` list: a run that writes both Surefire and Failsafe reports is gated on both, and a failing test in either one fails the step. A location that holds only files left over from an earlier run is ignored as long as another one has results from this run. Reports of multi-module builds are below the module directories and are not found by auto-detection: name them in `result-file`, for example `**/target/surefire-reports/TEST-*.xml`.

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

[go-junit-report](https://github.com/jstemmer/go-junit-report) has to be installed in an earlier step (`go install github.com/jstemmer/go-junit-report/v2@latest`). With `pipefail`, a failing `go test` still makes the pipeline exit non-zero. That holds for the bash row only: `sh` and `cmd.exe` have no `pipefail`, so in a pipeline they report only the last command's exit status, and a crash or build failure on the left of a pipe reaches the gate as exit 0. A test command that must be piped needs bash (or a script that checks the status itself) for such a failure to fail the step. On Windows the command must be a single `cmd.exe` line: use `%VAR%`, not `$VAR`, and `set VAR=value&& cmd` instead of `VAR=value cmd` (no space before `&&`, or the space becomes part of the value). `cmd.exe /C` would run only the first line of a multi-line value, so a `command` containing a line break (for example a `command: |` block with several lines) fails the step on Windows before anything runs: join the commands with `&&`, or put them in a script and run that. Multi-line commands work with bash and sh. To use another shell on Windows, invoke it explicitly, for example `command: bash -c "..."` or `command: bash ./ci/test.sh`.

The command writes directly to the step log: its stdout and stderr are the action's own, so the output is not captured, buffered or reformatted by the action on any runner, however long it is. Its stdin is closed (reads return end-of-file).

The command inherits the step's environment except for the `github-token` input (`INPUT_GITHUB-TOKEN`), which is removed so the token given for PR comments is not readable by your tests.

### When the step fails

Besides blocking test failures (and flaky or quarantined failures when `fail-on-flaky` is set), the step fails whenever the results cannot be trusted:

- **The command cannot be started** — for example `workdir` does not exist or is not a directory. A `workdir` that is there but cannot be inspected is reported with the underlying error (`the working directory "<workdir>" could not be inspected: EACCES: permission denied ...`) rather than as missing.
- **The command has more than one line on Windows** — `cmd.exe` would silently run only the first line, so nothing is run.
- **The command exits non-zero and no failing test explains it** — no test cases were parsed, or every parsed test passed. This is what a crash, a compile error, a timeout or an out-of-memory kill looks like.
- **A result file is missing** — an entry of `result-file` does not exist, is a directory (it must name the JUnit XML file itself, or a pattern for the files, not the folder they are written to) or is a pattern that matches no file, or auto-detection finds nothing in any of [its locations](#result-files) under `workdir`.
- **A result file is not a usable JUnit XML report** — it is empty, cut short, not well-formed XML, in an encoding that cannot be decoded, or its root element is not `<testsuites>` or `<testsuite>`. The error names the file and what is wrong with it (`Result file "<path>" is not a usable JUnit XML report: malformed XML: ...`). Nothing from such a run is recorded, even when other result files are fine: a report that cannot be read in full is never taken as "no failures".
- **A result file is larger than 256 MiB** (268435456 bytes).
- **A `result-file` pattern is too broad** — see [Result files](#result-files).
- **The result file cannot be read** — for example a report written by a container as another user. The error names the path and the underlying cause instead of reporting the file as missing: `Could not read result file "<path>" ...: EACCES: permission denied ...` when the file itself is unreadable, or `Could not read result directory "<dir>" ...: EACCES: permission denied ...` when a directory that had to be searched cannot be listed. A file or plain path named in `result-file` that cannot be inspected always fails the step. A directory that a `result-file` pattern could not list fails the step only when that pattern matched no file from this run; when it did, the gate uses what it found and a warning names the directory that was not searched (a `**` pattern is not defeated by an unrelated directory owned by another user). If another auto-detected location does hold a result file, the unreadable location is still named: in the error when that file is stale, and in a warning when it is fresh and the gate goes on to use it.
- **The result file is stale** — it was not written by this run of the command (unchanged since before the command started, or dated before it), and the entry or location names no fresh file either. Stale results are never recorded in the history.
- **`result-format` is not supported.**
- **`min-runs` or `quarantine-threshold` is not a whole number of at least 1** — the step fails before the command runs instead of quietly using a different rule.
- **`update-quarantine` or `fail-on-flaky` is not [a true or false value](#true-or-false-inputs)** — the step fails before the command runs.
- **The history or quarantine file cannot be written.** The error names the file and the input it came from (`Could not write quarantine file "<path>" (input "quarantine-file"): ...`). The two files are written independently and the report comes after both attempts, so a quarantine file that cannot be written does not cost the run's history, its outputs, the summary or the PR comment. The report lists the failed write among the reasons the gate failed.

A history or quarantine file that exists but cannot be used (unreadable, not valid JSON, another format version, no `quarantined` object) does not fail the step by itself: a warning names the file, it is treated as empty, and so no test is excused because of it. An unusable history file is replaced by this run's history; an unusable [quarantine file](#quarantine-file) is left untouched.

A history file that is only damaged in part (an entry that is not an object, an outcome that is neither `pass` nor `fail`, a run counter that is not a number) is not thrown away: a warning says what was wrong and names the first tests affected, the entries that can be read are used, and the file is rewritten from them. The same file always gives the same result.

A non-zero exit that _is_ explained by failing tests is handled by the classification described in [How detection works](#how-detection-works).

Whatever the step fails for, the reason is in its error annotation and in the [report](#report), which quotes the annotation except for the text of the `command` input.

---

## Outputs

| Output                   | Description                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `exit-code`              | Exit code of the test command; `-1` if it was not run, could not be started or was killed without one |
| `deterministic-failures` | Tests that failed in this run and block the gate (not quarantined, no evidence of flakiness)          |
| `flaky-count`            | Tests that failed in this run and do not block the gate: flaky by history, or quarantined             |
| `quarantined-count`      | Entries in the quarantine file after this run, whether or not those tests ran                         |

All four outputs are set on every run, including when the step fails. Every test that failed in this run is counted in exactly one of `deterministic-failures` and `flaky-count`; a test that passed or was skipped is counted in neither. The [report](#report) of a run that got as far as its results shows the same numbers.

Use outputs in later steps:

```yaml
- id: gate
  uses: zachisfine/flaky-gate@v1
  with:
    command: npx jest --reporters=default --reporters=jest-junit

- if: steps.gate.outputs.flaky-count > 0
  run: echo "${{ steps.gate.outputs.flaky-count }} flaky or quarantined test(s) failed"
```

A step like this one runs only when the gate passed. To read the outputs after a failed gate as well, start the condition with `always() &&`, as the [full workflow example](#full-workflow-example) does.

---

## Report

Every run that reaches its end, passing or failing, writes its report to the job summary and to the step log; a step that is stopped from outside (a cancelled job, a timeout) writes none.

- **The verdict comes first.** The report opens with **Gate passed.** or **Gate failed.** and with how the test command ended: `exited 1`, `was terminated by a signal without an exit code`, or `was not run`.
- **A failed gate gives every reason.** Under the verdict is one line for each reason the step failed, in the words of its error annotations: blocking failures, flaky or quarantined failures under `fail-on-flaky`, a non-zero exit that no failing test explains, a history or quarantine file that could not be written. One reason is shorter in the report than in its annotation: a test command that could not be started is reported with the working directory, the shell and the cause but without the command itself, which may hold a secret the workflow interpolated into it (the step log and its annotations, where the runner masks registered secrets, carry the command in full).
- **Then the results.** The counts of the run and the tests that failed in it, listed as blocking, flaky and quarantined. The flaky and quarantined lists say whether these failures fail the gate, which depends on `fail-on-flaky`.
- **A step that fails early still reports.** When the step fails before it can finish a full report (an invalid input, a command that cannot be started, a result file that is missing, stale, unreadable or not a usable report; see [When the step fails](#when-the-step-fails) — and any unexpected failure before the report, even one after the results were read), the report is short: the verdict, how the command ended and the reason, with a line saying that there are no counts. The job summary of such a step is not empty, and the [PR comment](#pr-comment) is replaced by this report instead of staying as an earlier run left it.
- **A failure after the report still shows as a failure.** If the step fails after a report that said the gate passed has gone out, a short failure report follows it, so the [PR comment](#pr-comment) and the end of the job summary state the failure rather than the verdict the step went on to contradict.

A job summary file that cannot be written is a warning in the log; the report still goes to the log and to the PR comment. A report that cannot be saved for the post step is a warning too, and the step still fails with every reason in its error annotations.

---

## PR comment

With `github-token` set, a run triggered by a pull request also keeps its [report](#report) in a comment on that pull request:

```yaml
permissions:
  contents: read
  pull-requests: write
```

- **Permission.** The token has to be allowed to comment: `pull-requests: write` (or `issues: write`) in the `permissions` of the job or the workflow. When a workflow sets `permissions`, everything it does not list is off, so list `contents: read` as well for the checkout. A fine-grained personal access token or a GitHub App token needs "Pull requests: write" on the repository.
- **Only the input is used.** Without `github-token` no comment is posted and no request is made, also when the job has a `GITHUB_TOKEN` in its environment for another tool.
- **Pull requests only.** On any event whose payload has no pull request (`push`, `schedule`, `workflow_dispatch`, ...) the comment is skipped and the log says so. It is also skipped, and the log says so, when the main step left no report for the post step: it was stopped before its end (a cancelled job or a timeout, for example), or it could not save the report, which its own log then says. A step that fails, however early, does leave one.
- **One comment, kept up to date.** The first run posts the comment; every later run on the same pull request, re-runs included, replaces its content instead of adding another. The comment is recognised by a hidden marker on its first line (`<!-- flaky-gate:report -->`) together with its author: only a comment written by a bot account (the `GITHUB_TOKEN` and GitHub App tokens post as one) or by the repository's owner, a member of its organisation or a collaborator (a personal access token posts as its owner) is updated. A comment that someone else starts with the marker is left alone, so the report never ends up in a comment an outside contributor can edit. All jobs that use the action on a pull request share that one comment, so with several jobs or a matrix it shows the report of the job that finished last; each job's own report is always in its job summary. To have a comment only from one job, pass `github-token` in that job only.
- **Dependabot.** For a pull request opened by Dependabot the `GITHUB_TOKEN` is read-only by default, but only by default: the `permissions` block above raises it, so with `pull-requests: write` in the workflow these pull requests get the comment like any other. Without it the step logs a warning that names the permission.
- **Pull requests from forks.** For these the `GITHUB_TOKEN` of a `pull_request` run is read-only whatever `permissions` asks for, so the comment cannot be posted. (The one exception is a private repository whose Actions settings send write tokens to workflows from fork pull requests.) The step logs one warning that says so, and the gate itself is not affected. Do not switch the workflow to `pull_request_target` to get a token that can write: that event runs with the base repository's secrets, and a test command that then checks out and runs the pull request's code hands them to it. The job summary works for every pull request.
- **Never fails the job.** The comment is posted in the action's post step. Whatever goes wrong there (missing permission, rate limit, network error, an API that cannot be reached) is a single warning in the log; it changes neither the step's result nor its outputs.
- **GitHub Enterprise.** Requests go to the API of the instance the job runs on (`GITHUB_API_URL`, set by the runner), so GitHub Enterprise Server and GHE.com work without configuration. The token is sent nowhere else.
- **Size.** A comment can hold 65536 characters. The report is bounded well below that: it shows at most 10 reasons for a failed gate, each cut at 1000 characters, and each list shows at most 25 tests and each test id and message at most 200 characters, with a count of the rest. The error annotations of the step carry the reasons in full. Should a report still be too long, the comment is cut at the end of a line and says that the job summary has all of it.

Test ids and failure messages come from the code under test, and the reasons for a failed gate quote them along with paths and input values, so the report shows each of these as inline code and nothing else: HTML, links, images, `@mentions` and issue references in them are plain text, a line break, a control character or a bidirectional control (marks, overrides, isolates) becomes a space, and a backtick is shown as an apostrophe. The same values are written to the step log on one line each, so a test name cannot start a line that the runner would read as a workflow command (`::error::`, `::add-mask::`, ...). The older form of a command, `##[error]` and the like, is read by the runner wherever it stands in a line, so in the log every `##[` from these values is written `# #[`. The lists of tests in the job summary and in the comment show the text as it is. A reason for a failed gate is shown as the step's error annotation has it, so where the annotation names test ids or result files with `# #[` for a `##[`, the reason does too; the id of each test is in the list below it.

---

## Persisting state between runs

flaky-gate decides from two files: the history (`history-file`) and the quarantine (`quarantine-file`). A runner starts from a fresh checkout, so unless you carry those files from one run to the next, every run starts with an empty history and **every failing test blocks**. That is safe, but nothing is ever recognised as flaky.

### Recommended: the Actions cache

Restore the files before the gate and save them afterwards, also when the gate fails:

```yaml
- name: Restore flaky-gate state
  uses: actions/cache/restore@v6
  with:
    path: |
      .flaky-gate-history.json
      .flaky-gate-quarantine.json
    key: flaky-gate/${{ github.workflow }}/${{ github.job }}/${{ github.run_id }}-${{ github.run_attempt }}
    restore-keys: |
      flaky-gate/${{ github.workflow }}/${{ github.job }}/

- name: Test with flaky gate
  uses: zachisfine/flaky-gate@v1
  with:
    command: npx jest --reporters=default --reporters=jest-junit
    result-file: junit.xml

- name: Save flaky-gate state
  if: always()
  uses: actions/cache/save@v6
  with:
    path: |
      .flaky-gate-history.json
      .flaky-gate-quarantine.json
    key: flaky-gate/${{ github.workflow }}/${{ github.job }}/${{ github.run_id }}-${{ github.run_attempt }}
```

How this works:

- A cache entry cannot be overwritten, so the key is unique per run and attempt: each run saves a new entry. The exact key never exists at restore time, so `restore-keys` picks the most recent entry with the prefix.
- `if: always()` on the save step matters: the runs in which tests fail are the ones the history needs most.
- Re-running a failed job records a second outcome for the same commit. A test that fails and then passes on the same commit is the strongest evidence of flakiness there is. This applies to the events whose SHA [identifies the tested code](#which-commit-a-run-is-recorded-under).
- Caches are scoped by branch. A run can restore entries saved on its own branch or on the default branch, and a pull request saves into a scope only that pull request can read. So run the workflow on pushes to the default branch as well: that is the history every pull request starts from, and a pull request cannot alter it.
- Give each job its own key prefix, otherwise jobs would read each other's history: a pass in one job and a failure in another on one commit would count as same-commit evidence. The example uses `github.workflow` and `github.job`; for a matrix job add the matrix values before the last `/`. `restore-keys` are prefix matches, so the prefix has to end in a separator that cannot be part of a job id (`/` here): a prefix of `flaky-gate-test-` would also match the entries of a job called `test-e2e`.
- GitHub evicts caches that are not read for 7 days and trims the oldest ones when the repository goes over its cache quota. Losing the state is safe: the gate is simply strict again until the history has built up.
- Add both files to `.gitignore` so they are not committed by accident.

Both files are written in one step: the new content goes to `<file>.tmp` next to the file, which is then renamed over it. A run that is cancelled or runs out of disk space while writing therefore leaves the previous file intact, never half a file. A leftover `<file>.tmp` from such a run is harmless and is overwritten by the next one.

A state file may be a symbolic link, for example into a directory that outlives the job on a self-hosted runner. The file the link leads to is the one that is replaced, with its `.tmp` next to it, and the link stays a link; a link to a file that does not exist yet creates that file, provided its directory exists.

### Alternative: committing the files

You can also commit one or both files, for example a hand-maintained quarantine list used with `update-quarantine: 'false'`. Know what that means before you do:

- **Whoever can change the files can open the gate.** A pull request that adds a test to the quarantine file, or edits the history so that a test looks flaky, makes its own failures non-blocking. Committed state files need the same review as the workflow file itself (for example a `CODEOWNERS` rule). State kept in the cache cannot be edited by the code under test in this way.
- The action only writes the files into the workspace. It never commits or pushes; that would be a separate step of your own, with write permission, on every run.
- With `update-quarantine` on, the quarantine file is rewritten while a quarantined test is absent from the results, so a committed copy shows up as modified.

---

## Full workflow example

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write # for the report comment on pull requests
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: '24'
          cache: 'npm'

      # jest and jest-junit are devDependencies of the project
      - run: npm ci

      - name: Restore flaky-gate state
        uses: actions/cache/restore@v6
        with:
          path: |
            .flaky-gate-history.json
            .flaky-gate-quarantine.json
          key: flaky-gate/${{ github.workflow }}/${{ github.job }}/${{ github.run_id }}-${{ github.run_attempt }}
          restore-keys: |
            flaky-gate/${{ github.workflow }}/${{ github.job }}/

      - name: Run tests with flaky gate
        id: gate
        uses: zachisfine/flaky-gate@v1
        with:
          command: npx jest --reporters=default --reporters=jest-junit
          result-file: junit.xml
          github-token: ${{ secrets.GITHUB_TOKEN }}

      - name: Save flaky-gate state
        if: always()
        uses: actions/cache/save@v6
        with:
          path: |
            .flaky-gate-history.json
            .flaky-gate-quarantine.json
          key: flaky-gate/${{ github.workflow }}/${{ github.job }}/${{ github.run_id }}-${{ github.run_attempt }}

      - name: Note flaky failures
        if: always() && steps.gate.outputs.flaky-count > 0
        run: |
          echo "⚠️ ${{ steps.gate.outputs.flaky-count }} flaky or quarantined test(s) failed"
          echo "Quarantined in total: ${{ steps.gate.outputs.quarantined-count }}"
```

---

## Language support

flaky-gate works with any framework that can write JUnit XML. Reports in the shape written by jest-junit, pytest, Maven Surefire, Gradle, gotestsum, go-junit-report, mocha-junit-reporter and PHPUnit (nested suites) are part of the test suite.

No framework in this table writes JUnit XML unless it is asked to, and a command that writes none fails the step. Each row gives a `command` that does write a report and the `result-file` that names it; "auto" means the file is in one of the [locations looked at by default](#result-files), so `result-file` can be left out. Paths are those of a command that runs in the repository root: with a `workdir`, put it in front of the `result-file` (see [Paths](#paths)).

| Language              | Framework     | `command`                                                                          | `result-file`                               | Needs                                                                            |
| --------------------- | ------------- | ---------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------- |
| JavaScript/TypeScript | Jest          | `npx jest --reporters=default --reporters=jest-junit`                              | `junit.xml` (auto)                          | the `jest-junit` package                                                         |
| JavaScript/TypeScript | Mocha         | `npx mocha --reporter mocha-junit-reporter`                                        | `test-results.xml`                          | the `mocha-junit-reporter` package                                               |
| Python                | pytest        | `pytest --junitxml=junit.xml`                                                      | `junit.xml` (auto)                          |                                                                                  |
| Go                    | gotestsum     | `gotestsum --junitfile junit.xml ./...`                                            | `junit.xml` (auto)                          | `gotestsum` installed                                                            |
| Go                    | go test       | `go test -v ./... 2>&1 \| go-junit-report > junit.xml`                             | `junit.xml` (auto)                          | `go-junit-report` installed; bash, see [the shell](#the-command-runs-in-a-shell) |
| Java                  | Maven         | `mvn -B test`                                                                      | `target/surefire-reports/TEST-*.xml` (auto) | a single-module build; otherwise `**/target/surefire-reports/TEST-*.xml`         |
| Java/Kotlin           | Gradle        | `gradle test`                                                                      | `build/test-results/*/TEST-*.xml` (auto)    | a single-project build; otherwise `**/build/test-results/*/TEST-*.xml`           |
| PHP                   | PHPUnit       | `vendor/bin/phpunit --log-junit junit.xml`                                         | `junit.xml` (auto)                          |                                                                                  |
| Ruby                  | RSpec         | `bundle exec rspec --format progress --format RspecJunitFormatter --out rspec.xml` | `rspec.xml`                                 | the `rspec_junit_formatter` gem                                                  |
| Rust                  | cargo-nextest | `cargo nextest run --profile ci`                                                   | `target/nextest/ci/junit.xml`               | `cargo-nextest` installed, and the profile below in `.config/nextest.toml`       |

nextest writes JUnit XML only for a profile that configures it:

```toml
[profile.ci.junit]
path = "junit.xml"
```

Other reporters' own output formats (RSpec's `--format json`, `go test -json`, TAP) are not read: only JUnit XML is.

---

## How detection works

Pure bookkeeping — no ML, no guessing, and the failure message is never part of the decision.

### What is recorded

For every test that passed or failed in a run, the history file gets one entry: the outcome and the commit the run tested ([when that is known](#which-commit-a-run-is-recorded-under)). A JUnit `<failure>` and an `<error>` are both a fail, and a test case that has one is a fail even when it also carries `<skipped>`. Per test only the last **20** outcomes are kept (the window), so old results age out by themselves, and a test that has not passed or failed in the last 50 recorded runs (for example because it was deleted, renamed or skipped all that time) is dropped from the file. The file holds at most **5000** tests: beyond that the tests that ran longest ago are dropped first. A test that ran in the current run is never dropped, so the file is larger only when a single run has more than 5000 tests.

- **Skipped tests** record nothing. A test case is skipped when it has a `<skipped>` child, or a `status` attribute of `skipped`, `notrun`, `disabled` or `ignored` in any letter case (`status="notrun"` is what GoogleTest writes for a disabled test, for example); any other `status` value is not looked at, and a `<failure>` or `<error>` child makes the test a fail whatever `status` says. A skip is not an outcome: a skip creates no entry, adds no outcome and never blocks, whatever the test did before. A skip does not count as running either, so a test skipped for 50 recorded runs in a row loses its history and starts again without any when it is re-enabled (its next failure blocks).
- **A test id that appears more than once in the results of one run**, in one file or across files (retries, parameterised cases with the same name, the same report written to two places), counts once for that run, as failed if any of its entries failed. Two entries with one id that pass and fail within a single run are deliberately _not_ treated as evidence of flakiness: reporters reuse one id for different cases, and one of those cases may simply be broken. A warning lists the duplicated ids.
- **A test the reporter re-ran until it passed** is the exception, because there the report itself says that one test gave two answers: Maven Surefire with `rerunFailingTestsCount` writes `<flakyFailure>` / `<flakyError>` inside a test case that failed first and passed on a re-run. Such a test passes for this run and is recorded as a fail followed by a pass on the same commit, which is [evidence of flakiness](#which-failures-block) from then on. A test whose re-runs all failed (`<failure>` plus `<rerunFailure>` / `<rerunError>`) is an ordinary fail.
- **A failure that belongs to no test case** is recorded as a failing test of its own, so that the run cannot read as green: an `<error>` or `<failure>` directly inside a `<testsuite>` (a failed `beforeAll` hook, fixture or collection step) gets the id `<suite>::(suite error)` or `<suite>::(suite failure)`, and a suite whose `errors` / `failures` counters are above zero while none of its test cases failed gets `<suite>::(suite failures)`.

### Test ids

A test is identified by `<context>::<name>`, where the name is the `name` attribute of the `<testcase>` and the context is the first of these that is present and not empty:

1. the `classname` attribute of the `<testcase>`;
2. the `class` attribute of the `<testcase>`;
3. its `suite` attribute;
4. the names of the enclosing suites, outermost first, joined by `>` with a space on each side: a test `t` in suite `B` inside suite `A` is `A > B::t` (so two tests with the same name in different suites stay apart);
5. the `file` attribute of the `<testcase>`;
6. the `file` attribute of the nearest enclosing suite that has one.

A test with none of them is identified by its name alone. A test case without a name is `(unnamed)` in its context. Outcomes are read from the direct children of a `<testcase>` only: text inside `<system-out>`, CDATA sections, comments or attribute values never changes an outcome or adds a test.

### Which failures block

Each test that **failed in this run** lands in exactly one group:

| Group       | When                                                                 | Blocks the gate           |
| ----------- | -------------------------------------------------------------------- | ------------------------- |
| Quarantined | Its id is in the quarantine file                                     | Only with `fail-on-flaky` |
| Flaky       | Not quarantined, and its history holds evidence of flakiness (below) | Only with `fail-on-flaky` |
| Blocking    | Everything else, including any test with no history                  | Always                    |

Evidence of flakiness is one of:

1. **Mixed outcomes on the same commit** — the window holds both a pass and a fail recorded for one commit SHA (a re-run of the job, or two runs of the same commit). The code did not change, the outcome did. This needs a run whose SHA [identifies the tested code](#which-commit-a-run-is-recorded-under).
2. **Repeated flips** — the window holds at least `min-runs` outcomes and at least `quarantine-threshold` changes between pass and fail.

```
P P P P P P P P F     1 flip   → blocking   a regression after a long passing streak
F F F F               0 flips  → blocking   consistently broken
F                     0 flips  → blocking   first failure, no history
P F P F               3 flips  → flaky
F(abc123) after P(abc123)      → flaky      passed and failed on the same commit
```

With the defaults a regression (one flip) blocks, and so does every later failure of that test until it is fixed. A fix (`F F P`) is one flip too, and since passing tests are never classified it needs no special handling.

Things to know:

- **No history means strict.** The first run, a lost cache, or a history file that cannot be read all behave the same: every failing test that is not quarantined blocks.
- **Flips cannot tell a flaky test from a twice-broken one.** A test that failed, was fixed and failed again within the window (`F P F` has 2 flips, `P F P F` has 3) is classed as flaky with the default threshold. Raise `quarantine-threshold` to demand more evidence; `1` treats every plain regression as flaky and is rarely what you want.
- **The window limits both thresholds.** 20 recorded outcomes hold at most 19 flips, so a `min-runs` above 20 or a `quarantine-threshold` above 19 can never be met: either switches the flip rule off, and a warning says so. Neither applies to same-commit evidence.
- **A run without a known commit** records its outcomes without one, and they never count as same-commit evidence. See below.
- History written by an earlier version of flaky-gate (totals per test instead of a window) cannot be converted, because totals do not say in which order or on which commit the outcomes happened. Such a file is discarded with a warning and rebuilt from this run on.

### Which commit a run is recorded under

Same-commit evidence rests on one assumption: two runs recorded under the same SHA tested the same code. The action cannot see what your job checked out, so it records the SHA of the run (`GITHUB_SHA`) only for the events where that SHA names the code a normal checkout tests:

| Event                                                                         | Recorded commit                                    |
| ----------------------------------------------------------------------------- | -------------------------------------------------- |
| `push`, `pull_request`, `merge_group`, `workflow_dispatch`, `schedule`        | `GITHUB_SHA`                                       |
| Any other event (`pull_request_target`, `workflow_run`, `issue_comment`, ...) | none: the run never counts as same-commit evidence |

For the events in the second row `GITHUB_SHA` is the head of the default or base branch, whichever pull request the job goes on to check out, and those events also share the default branch's cache between pull requests. A test that passes in one pull request and is broken by another would otherwise be recorded as a pass and a fail on one commit, excused as flaky and quarantined for everyone. Such runs are still recorded and still count towards the flip rule; a log line says that no commit was recorded.

Two things follow for the events in the first row:

- For `pull_request` the SHA is the merge commit of the pull request with its base. A new run after the base branch moved tests a different commit even when the pull request's own head did not change (for example after closing and reopening it); re-running an existing run keeps its SHA.
- If a job triggered by one of these events checks out something other than `GITHUB_SHA` (another ref, another repository), the assumption does not hold for it: give that job [a history of its own](#recommended-the-actions-cache), or do not rely on same-commit evidence there.

### Failure messages

The report shows one line per failure. It is the first line of the `message` attribute of the `<failure>` or `<error>` element; when that attribute is missing, empty or only repeats the outcome (`Failed`, `Error`), it is the first non-empty line of the element's text, passing over `go test` framing lines (`=== RUN`, `--- FAIL`) and a heading that only repeats the test's name: a line that is exactly the name, or `<class>::<name>` with a class written without white space, alone on the line or followed only by the test's data in parentheses up to the end of the line (`CartTest::testTotal with data set #1 (100, 90)`, as PHPUnit writes it). A line that says anything more is the message. An element with neither shows its `type`. Only the first 2000 characters of the line are looked at. The parts that vary from run to run are replaced by placeholders, in the order of this table, and the result is cut to 200 characters (never inside a placeholder: one that does not fit is left out whole, a quoted one together with its quotes):

| Placeholder | Replaces                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `<TS>`      | A timestamp with date and time (`2026-12-22T10:30:00.123Z`, `2026-12-22 10:30:00,123+01:00`)                                                |
| `<UUID>`    | A UUID                                                                                                                                      |
| `<ADDR>`    | A hexadecimal address (`0x7fff1234`)                                                                                                        |
| `<TMP>`     | A path with a temporary directory in it: `/tmp`, `/var/tmp`, `/var/folders/...`, `C:\Users\me\AppData\Local\Temp\...`, the runner's `_temp` |
| `"<STR>"`   | Every quoted value, including expected and actual ones. The quotes are kept: `"<STR>"`, `'<STR>'` or `` `<STR>` ``                          |
| `<N>`       | A number with a unit of time or size as a whole word (`500ms`, `1.5 s`, `5 seconds`, `12MB`); `404 status` is not one                       |
| `<HEX>`     | An id or hash: at least 7 hexadecimal characters with both digits and letters (`3f9a2c1`, `deadbeef01-77ab`)                                |
| `<NUM>`     | Every other number                                                                                                                          |

So `Expected "alice" to equal "bob" at row 42` is shown as `Expected "<STR>" to equal "<STR>" at row <NUM>`: the line identifies the kind of failure, and the values are in the test command's own output in the step log. The message is display only and never part of a decision. In the report it is shown as inline code, like the test id, and a backtick in it as an apostrophe; a test id longer than 200 characters is cut there too (the history and quarantine files always hold the whole id).

---

## History file

The history is what a test did in its last runs, and nothing else. `history-file` is written by the action at the end of every run whose result files it could read:

```json
{
  "version": 2,
  "runs": 42,
  "tests": {
    "user.test::login": {
      "lastRun": 42,
      "outcomes": [
        { "sha": "3f9a2c1d5e6b7a8c9d0e1f2a3b4c5d6e7f8a9b0c", "outcome": "pass" },
        { "sha": "3f9a2c1d5e6b7a8c9d0e1f2a3b4c5d6e7f8a9b0c", "outcome": "fail" },
        { "sha": null, "outcome": "pass" }
      ]
    }
  }
}
```

| Field                | Meaning                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `version`            | Format of the file, `2`. A file with any other version is not converted: a warning names it and the history starts empty                 |
| `runs`               | Number of runs recorded so far. A run whose result files hold no test case is not counted                                                |
| `tests`              | One entry per [test id](#test-ids)                                                                                                       |
| `lastRun`            | The value of `runs` when the test last passed or failed; this is how tests that no longer run are found                                  |
| `outcomes`           | The window: the last 20 outcomes of the test, oldest first                                                                               |
| `outcomes[].sha`     | The commit the run tested, or `null` when the event does not [identify the tested code](#which-commit-a-run-is-recorded-under)           |
| `outcomes[].outcome` | `pass` or `fail` (a JUnit failure or error). Skips are not recorded, and neither are failure messages: they play no part in any decision |

The file stays small without any maintenance: 20 outcomes per test, a test that has not passed or failed for 50 recorded runs is dropped, and at most 5000 tests are kept (see [What is recorded](#what-is-recorded)). There is nothing to edit in it by hand, and an edit can only change what the gate excuses, so treat a committed history file [like the workflow file](#alternative-committing-the-files).

**Starting over.** Deleting the file resets the history, and the gate is strict again until a new one has built up: every failing test that is not quarantined blocks. With the [cache setup above](#recommended-the-actions-cache) the file lives in the cache entries, so delete those (the repository's _Actions → Caches_ page, or `gh cache list --key flaky-gate/` and `gh cache delete <id>`) on the default branch and on the branches that have their own. To forget a single test, remove its entry from `tests`. The quarantine file is separate: a test that is quarantined stays excused whatever happens to the history, until it is [removed from the quarantine](#removing-a-test-from-the-quarantine).

A history file that cannot be used, or is damaged in part, never fails the step by itself; [When the step fails](#when-the-step-fails) says what happens to it.

---

## Quarantine file

Quarantined tests still run and are still reported; their failures just do not block (unless `fail-on-flaky` is set). The file is keyed by test id:

```json
{
  "version": 1,
  "quarantined": {
    "user.test::login": {
      "reason": "auto-detected flaky: 3 pass/fail flips in the last 6 runs",
      "addedAt": "2026-12-22T10:30:00.000Z"
    },
    "checkout.test::applies coupon": {}
  }
}
```

You can add entries by hand; only the id is needed, in the form shown in the lists of the report (see [Test ids](#test-ids)). Any id is safe to use, including names such as `__proto__`, `constructor` or `toString`.

The value of an entry is an object, `{}` when there is nothing to say. An entry written with any other value (`"some.test::name": "flaky, see ticket 123"`, `null`, `true`, a number, a list) still quarantines its test, and a warning names the file and the first such ids. The value itself cannot be kept: a text becomes the entry's `reason`, anything else is read as `{}`, and the file is written that way the next time the action saves it.

`version` is the format of the file and is written on every save. A hand-written file may leave it out; a file that states any other version is [not used](#an-unusable-quarantine-file).

With `update-quarantine: 'true'` (the default) the action maintains the file after each run:

- **Added** — a test that failed in this run with evidence of flakiness.
- **Released** — a quarantined test that passed in this run and whose whole window is passing: 20 recorded passes in a row. From then on its failures block again. Release needs the history file; without it nothing is ever released.
- **Dropped** — an entry whose test has not appeared in the results for 50 runs in a row (deleted or renamed). The count is kept in the entry as `missedRuns` and starts over when the test shows up again. A run that parsed no tests at all, and a run in which the test was skipped, change nothing.

With `update-quarantine: 'false'` the file is only read: flaky tests are still detected and excused by their history, but nothing is added, released or dropped.

A quarantined test that turns into a real, permanent failure keeps being excused until it is released or you remove the entry: that is what quarantine means. The report lists every quarantined test that failed, and `fail-on-flaky: 'true'` turns those failures into a red build when you want a strict run.

The file has to be [kept between runs](#persisting-state-between-runs) like the history.

### Removing a test from the quarantine

Delete its entry from `quarantined` (and keep the rest of the file valid JSON). Where the file lives decides how:

- **Committed file** — edit it in a pull request.
- **File in the cache** — a cache entry cannot be edited, but the file can be changed once it is restored. For one run on the default branch (whose cache every pull request starts from), add a step between the restore step and the gate that deletes the entry, for example `jq 'del(.quarantined["user.test::login"])' .flaky-gate-quarantine.json > q.json && mv q.json .flaky-gate-quarantine.json`; the save step then stores the file without it. Or start again: delete the cache entries as described under [History file](#history-file), which empties the quarantine and the history together.

Removing the entry is not enough while the history still shows the test as flaky: with `update-quarantine` on, its next failure is excused by the history and puts it back. A test that has really been fixed needs no removal at all, because it is released by itself after 20 passes in a row; to make its failures block before that, remove its entry from the history file's `tests` as well.

### An unusable quarantine file

A file that exists but cannot be used (it cannot be read, is not valid JSON, states a `version` other than 1, or is not an object with a `quarantined` object keyed by test id, as with `{}`, a misspelt key or ids at the top level) is ignored with a warning: no test is treated as quarantined. It is also **left exactly as it is**. Nothing is added, released or dropped in that run, flaky tests are reported as "not added", and `quarantined-count` is 0, so a typo in a hand edit cannot cost you the rest of the list. Correct the file, or delete it to start a new one.

---

## Development

```bash
git clone https://github.com/zachisfine/flaky-gate
cd flaky-gate
npm ci
npm test               # run the Jest suite
npm run test:coverage  # the same with coverage; fails below the thresholds
npm run lint           # ESLint (flat config)
npm run format         # format with Prettier (format:check only verifies)
npm run build          # bundle dist/index.js and dist/post/index.js
npm run check-dist     # clean rebuild; fail if dist/ differs from what is committed
```

The action runs on Node 24 (`runs.using` in `action.yml`); `.node-version` and `engines` in `package.json` track it.

Coverage is measured over every file in `src/` and `scripts/`, none excluded, and `npm run test:coverage` fails when statements, branches, functions or lines fall below the thresholds in `package.json` (`jest.coverageThreshold`, 90% each). New code comes with tests; lowering a threshold or excluding a file is not the way to get a change through.

`dist/` is committed because GitHub runs the bundle directly. After changing anything under `src/` or bumping a dependency, run `npm run clean && npm run build` and commit the result — CI runs lint, the format check, the tests with the coverage thresholds and `check-dist`, and fails when the bundle is stale. `.gitattributes` forces LF line endings so the build is identical on every platform.

CI then runs the built action itself (`uses: ./`): once on this repository's own test suite, and once on each of the prepared cases in `tests/fixtures/dogfood` (a failure with no history, one with a flaky history, a quarantined one, `fail-on-flaky`, a command that fails with a green report, and one that writes no report). Every case is followed by a step that compares the step's outcome and outputs with what the gate had to decide (`scripts/assert-step.js`), so a bundle that passes a failure it should block, or blocks one it should excuse, fails CI. `tests/dogfood.test.js` runs the same cases locally.

---

## Roadmap

- [ ] TAP format support
- [ ] GitHub check runs with inline annotations
- [ ] Slack/Discord notifications
- [ ] Per-branch history isolation

---

## License

MIT — use it, fork it, ship it.

---

<div align="center">

**If flaky-gate saves your team from ignoring CI, star the repo.**

</div>
