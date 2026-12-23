'use strict';

/**
 * Gate logic: run the test command, read the results it wrote, update the
 * history/quarantine state and decide whether the step passes.
 *
 * Red means broken: a test that fails in this run blocks the gate unless it is
 * quarantined or its history holds evidence that it is flaky (see ./detect).
 *
 * The gate fails closed. Anything that prevents it from trusting the results
 * (the command could not be started, no result file, a result file this run
 * did not write, an unsupported format, a non-zero exit that no failing test
 * explains) fails the step instead of passing it.
 *
 * Nothing here loads the @actions/* toolkit: `run` receives it as an argument
 * so the logic can be exercised with fakes. src/index.js wires in the real one.
 */

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const { parseJunit } = require('./junit');
const { mergeOutcomes, countOutcomes } = require('./results');
const { loadHistory, recordRun, saveHistory, WINDOW_SIZE } = require('./history');
const {
  loadQuarantine,
  quarantinedCount,
  planQuarantineUpdate,
  saveQuarantine,
} = require('./quarantine');
const { classifyRun } = require('./detect');
const { buildReport } = require('./report');

/** Parsers by `result-format` value. Only formats listed here are accepted. */
const RESULT_PARSERS = { junit: parseJunit };

/** Most pass/fail flips a full history window can hold. */
const MAX_FLIPS = WINDOW_SIZE - 1;

/** Value of the `exit-code` output when the command produced no exit code. */
const NO_EXIT_CODE = -1;

/** Locations searched, relative to `workdir`, when `result-file` is not set. */
const AUTO_DETECT_PATTERNS = [
  'junit.xml',
  'test-results/junit.xml',
  'results.xml',
  'surefire-reports/TEST-*.xml',
];

/**
 * Slack for comparing a file's modification time with the wall clock: file
 * systems round timestamps (up to 2 s on FAT) and may stamp a write slightly
 * behind Date.now(). Files that already existed before the command started are
 * caught by the pre-run snapshot, so this slack does not let them through.
 */
const MTIME_TOLERANCE_MS = 2000;

const INPUT_TOKEN_ENV = 'INPUT_GITHUB-TOKEN';

/**
 * Events for which the commit SHA of the run (GITHUB_SHA) names the code the
 * job checks out and tests, so that two runs with the same SHA are two runs of
 * the same code.
 *
 * For the other events the SHA is the head of the default or base branch
 * whatever is under test: `pull_request_target`, `workflow_run`,
 * `issue_comment` and the like run with one SHA for every pull request they
 * serve while the job usually checks out the pull request's code. A pass in one
 * pull request and a failure in another would then look like a pass and a
 * failure "on the same commit", and a real regression would be excused as
 * flaky. Outcomes of those events are recorded without a commit.
 */
const EVENTS_WITH_TESTED_SHA = new Set([
  'push',
  'pull_request',
  'merge_group',
  'workflow_dispatch',
  'schedule',
]);

/** A failure with a message written for the user; reported without a prefix. */
class GateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GateError';
  }
}

function parseBool(v, def) {
  if (v === undefined || v === '') return def;
  return ['true', '1', 'yes'].includes(String(v).toLowerCase());
}

function errorMessage(e) {
  return e && e.message ? e.message : String(e);
}

/**
 * How the command ended, for log and error messages: "exited N", or a phrase
 * that does not invent an exit code when the command was killed by a signal.
 */
function describeExit(exitCode) {
  return exitCode === NO_EXIT_CODE
    ? 'was terminated by a signal without an exit code'
    : `exited ${exitCode}`;
}

/**
 * Read an input that must be a whole number of at least 1. Anything else is
 * rejected: a threshold of 0 would class every failing test as flaky, and a
 * value that is not a number would silently switch the check off.
 */
function readCount(core, name, fallback) {
  const raw = (core.getInput(name) || '').trim();
  if (raw === '') return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new GateError(`Input "${name}" must be a whole number of at least 1, got "${raw}".`);
  }
  return value;
}

/**
 * The commit to record this run's outcomes under: the SHA of the run when the
 * event guarantees that it names the tested code, otherwise null (the outcomes
 * then never count as same-commit evidence; see ./detect).
 */
function testedCommit(context) {
  const sha = context.sha || null;
  return sha && EVENTS_WITH_TESTED_SHA.has(context.eventName) ? sha : null;
}

function readInputs(core) {
  return {
    command: core.getInput('command', { required: true }),
    workdir: core.getInput('workdir') || '.',
    resultFile: core.getInput('result-file'),
    historyPath: core.getInput('history-file') || '.flaky-gate-history.json',
    quarantinePath: core.getInput('quarantine-file') || '.flaky-gate-quarantine.json',
    resultFormat: (core.getInput('result-format') || 'junit').trim().toLowerCase(),
    updateQuarantine: parseBool(core.getInput('update-quarantine'), true),
    failOnFlaky: parseBool(core.getInput('fail-on-flaky'), false),
    githubToken: core.getInput('github-token'),
  };
}

// --- Running the command ---------------------------------------------------

/** Case-insensitive environment lookup (Windows variable names ignore case). */
function envValue(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Environment for the wrapped command: everything the action has, minus the
 * github-token input, which is only meant for posting the PR comment.
 */
function childEnv(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toUpperCase() !== INPUT_TOKEN_ENV)
  );
}

function isOnPath(name, env, exists) {
  return String(env.PATH || '')
    .split(':')
    .filter(Boolean)
    .some((dir) => exists(path.posix.join(dir, name)));
}

/**
 * Pick the shell that runs the command, mirroring a workflow `run:` step:
 * bash with `-eo pipefail` where bash exists, `sh -e` otherwise, and cmd.exe
 * on Windows.
 *
 * Throws a GateError for a multi-line command on Windows: `cmd.exe /C` stops
 * reading at the first line break, so the remaining lines would be dropped
 * without any error and the first line alone would decide the gate.
 */
function resolveShell(command, { platform, env, exists = fs.existsSync }) {
  if (platform === 'win32') {
    if (/[\r\n]/.test(command)) {
      throw new GateError(
        'Multi-line "command" values are not supported on Windows: cmd.exe would run only the ' +
          `first of the ${command.split(/\r\n|\r|\n/).length} lines and ignore the rest. ` +
          'Join the commands with && on one line, or put them in a script and run that ' +
          '(for example "command: bash ./ci/test.sh").'
      );
    }
    const file = envValue(env, 'ComSpec') || 'cmd.exe';
    return {
      name: 'cmd',
      file,
      // cmd.exe has its own quoting rules: /S makes it strip exactly the outer
      // pair of quotes, so the command is passed through untouched.
      args: ['/D', '/S', '/C', `"${command}"`],
      // The arguments are passed verbatim, so nothing quotes the program name
      // at the start of the command line either: do it here when it needs it.
      options: { windowsVerbatimArguments: true, argv0: /\s/.test(file) ? `"${file}"` : file },
    };
  }
  if (isOnPath('bash', env, exists)) {
    return {
      name: 'bash',
      file: 'bash',
      args: ['--noprofile', '--norc', '-eo', 'pipefail', '-c', command],
      options: {},
    };
  }
  return { name: 'sh', file: 'sh', args: ['-e', '-c', command], options: {} };
}

/**
 * How the command's standard streams are wired: no stdin, and stdout/stderr
 * are the action's own, so the operating system carries the output straight to
 * the log. The output never passes through this process: it is not buffered,
 * split into lines or retained here, however much of it there is and whatever
 * line endings it uses.
 */
const COMMAND_STDIO = Object.freeze(['ignore', 'inherit', 'inherit']);

/**
 * Start `file` with `spawn` (child_process.spawn or a stand-in) and wait for it
 * to end. Resolves with the exit code, or null when the process ended without
 * one (killed by a signal). Rejects when the process could not be started.
 */
function waitForCommand(spawn, file, args, options) {
  return new Promise((resolve, reject) => {
    // After a failed start Node emits "error" and then "close" with a
    // made-up code; the promise keeps the first of the two.
    const child = spawn(file, args, options);
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
}

/** Run the command through the shell and return its real exit code. */
async function runCommand({ core, spawn, env, platform }, inputs) {
  const { command, workdir } = inputs;
  const shell = resolveShell(command, { platform, env });
  core.info(`Running: ${command} (workdir: ${workdir}, shell: ${shell.name})`);

  let code;
  try {
    // spawn reports a missing working directory as "spawn <shell> ENOENT",
    // which reads as if the shell were missing.
    checkWorkdir(workdir);
    code = await waitForCommand(spawn, shell.file, shell.args, {
      ...shell.options,
      cwd: workdir,
      env: childEnv(env),
      stdio: COMMAND_STDIO,
    });
  } catch (e) {
    throw new GateError(
      `Test command could not be started: "${command}" ` +
        `(workdir: ${workdir}, shell: ${shell.name}): ${errorMessage(e)}`
    );
  }
  // A process killed by a signal reports no exit code.
  return Number.isInteger(code) ? code : NO_EXIT_CODE;
}

// --- Locating the result file ----------------------------------------------

/** Error codes that mean "nothing is there", as opposed to "could not look". */
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

/**
 * Note a path that could not be inspected. An absent path is not a problem;
 * anything else (EACCES, EIO, ...) is kept so that it can be reported instead
 * of claiming the path does not exist. Callers that do not care (the pre-run
 * snapshot) pass no `problems` list.
 */
function noteProblem(problems, kind, file, error) {
  if (problems && !(error && ABSENT_CODES.has(error.code))) problems.push({ kind, file, error });
}

function statFile(file, problems) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat : null;
  } catch (e) {
    noteProblem(problems, 'file', file, e);
    return null;
  }
}

function isDirectory(file) {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Throw unless `workdir` is a directory the command can be started in. Only an
 * absent path is reported as not existing; any other failure to look (EACCES,
 * EIO, ...) is reported with its own cause.
 */
function checkWorkdir(workdir) {
  let stat;
  try {
    stat = fs.statSync(workdir);
  } catch (e) {
    if (e && ABSENT_CODES.has(e.code)) stat = null;
    else {
      throw new Error(
        `the working directory "${workdir}" could not be inspected: ${errorMessage(e)}`,
        { cause: e }
      );
    }
  }
  if (!stat || !stat.isDirectory()) {
    throw new Error(`the working directory "${workdir}" does not exist or is not a directory`);
  }
}

function listDir(dir, problems) {
  try {
    return fs.readdirSync(dir).sort();
  } catch (e) {
    noteProblem(problems, 'directory', dir, e);
    return [];
  }
}

/**
 * Paths that may hold the results: the configured file, or the auto-detect list.
 * Directories that exist but could not be listed are added to `problems`, if given.
 */
function resultFileCandidates({ resultFile, workdir }, problems) {
  if (resultFile) return [resultFile];

  const candidates = [];
  for (const pattern of AUTO_DETECT_PATTERNS) {
    const dir = path.resolve(workdir, path.dirname(pattern));
    const base = path.basename(pattern);
    if (base.includes('*')) {
      const matcher = new RegExp(
        `^${base
          .split('*')
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`
      );
      for (const name of listDir(dir, problems)) {
        if (matcher.test(name)) candidates.push(path.join(dir, name));
      }
    } else {
      candidates.push(path.join(dir, base));
    }
  }
  return candidates;
}

/** Record what the candidate files look like before the command runs. */
function snapshotResultFiles(inputs) {
  const snapshot = new Map();
  for (const file of resultFileCandidates(inputs)) {
    const stat = statFile(file);
    if (stat) snapshot.set(file, { mtimeMs: stat.mtimeMs, size: stat.size });
  }
  return snapshot;
}

/** True when `stat` shows a file this run of the command did not write. */
function isStale(stat, before, startedAt) {
  const unchanged = before && before.mtimeMs === stat.mtimeMs && before.size === stat.size;
  return Boolean(unchanged) || stat.mtimeMs < startedAt - MTIME_TOLERANCE_MS;
}

/** One location that could not be inspected, for an error or warning message. */
function describeProblem({ kind, file, error }) {
  return `result ${kind} "${file}": ${errorMessage(error)}`;
}

/**
 * Find the result file written by this run. Throws a GateError when there is
 * none, when a candidate location could not be inspected and no result file
 * was found elsewhere, or when the only files present predate the command.
 * Every error names the locations that could not be inspected.
 *
 * Returns { file, problems }: the result file, and the candidate locations
 * that could not be inspected while it was found elsewhere.
 */
function locateResultFile(inputs, snapshot, startedAt, exitCode) {
  const problems = [];
  const existing = resultFileCandidates(inputs, problems)
    .map((file) => ({ file, stat: statFile(file, problems) }))
    .filter(({ stat }) => stat);

  if (existing.length === 0) {
    if (problems.length > 0) {
      // Something may well be there: say what went wrong instead of "not found".
      const [{ kind, file, error }, ...others] = problems;
      throw new GateError(
        `Could not read result ${kind} "${file}" (test command ${describeExit(exitCode)}): ` +
          errorMessage(error) +
          others.map((p) => `. Also could not read ${describeProblem(p)}`).join('')
      );
    }
    if (inputs.resultFile && isDirectory(inputs.resultFile)) {
      throw new GateError(
        `Result file "${inputs.resultFile}" is a directory, not a file (test command ${describeExit(exitCode)}). ` +
          'Set "result-file" to the JUnit XML file the command writes.'
      );
    }
    throw new GateError(
      inputs.resultFile
        ? `Result file "${inputs.resultFile}" does not exist (test command ${describeExit(exitCode)}). ` +
            'Check the "result-file" input and that the command writes its results there.'
        : `No JUnit XML result file found in "${inputs.workdir}" (test command ${describeExit(exitCode)}; ` +
            `looked for ${AUTO_DETECT_PATTERNS.join(', ')}). Set the "result-file" input.`
    );
  }

  const fresh = existing.find(({ file, stat }) => !isStale(stat, snapshot.get(file), startedAt));
  if (!fresh) {
    const { file, stat } = existing[0];
    throw new GateError(
      `Result file "${file}" is stale: it was not written by this run of the test command ` +
        `(last modified ${new Date(stat.mtimeMs).toISOString()}, command started ` +
        `${new Date(startedAt).toISOString()} and ${describeExit(exitCode)}). ` +
        'Refusing to gate on results from an earlier run.' +
        // The results of this run may be in a place that could not be searched.
        (problems.length > 0
          ? ' The results of this run may be elsewhere: ' +
            problems.map((p) => `could not read ${describeProblem(p)}`).join('; ') +
            '.'
          : '')
    );
  }
  return { file: fresh.file, problems };
}

function parseResultFile(resultFile, parse) {
  let text;
  try {
    text = fs.readFileSync(resultFile, 'utf8');
  } catch (e) {
    throw new GateError(`Could not read result file "${resultFile}": ${errorMessage(e)}`);
  }
  return parse(text).tests;
}

// --- Gate decision ---------------------------------------------------------

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** At most five test ids, for a one-line message. */
function listIds(items) {
  const ids = items.map((item) => item.testId);
  const shown = ids.slice(0, 5).join(', ');
  return ids.length > 5 ? `${shown} and ${ids.length - 5} more` : shown;
}

/** Pass message for a run without failing tests; says only what the results show. */
function passMessage(counts) {
  if (counts.total === 0) {
    return 'No test cases were parsed from the result file, so there is nothing to fail on. Gate passes.';
  }
  if (counts.passed === counts.total) {
    return `All ${counts.total} parsed test(s) passed. Gate passes.`;
  }
  return (
    `No failing tests among ${counts.total} parsed test(s) ` +
    `(${counts.passed} passed, ${counts.skipped} skipped). Gate passes.`
  );
}

/**
 * Decide whether the gate passes.
 *
 * @param {object} args
 * @param {number} args.exitCode  exit code of the test command
 * @param {{total: number, passed: number, failed: number, skipped: number}} args.counts
 *   merged outcomes of this run
 * @param {{blocking: object[], flaky: object[], quarantined: object[]}} args.classification
 *   the failing tests of this run (see ./detect)
 * @param {boolean} args.failOnFlaky
 * @returns {{ reasons: string[], message: string }} `reasons` lists why the gate
 *   fails (empty when it passes) and `message` describes a pass.
 */
function decideGate({ exitCode, counts, classification, failOnFlaky }) {
  const { blocking, flaky, quarantined } = classification;
  const excused = flaky.length + quarantined.length;
  const reasons = [];

  if (blocking.length > 0) {
    reasons.push(
      `Gate failed: ${plural(blocking.length, 'test')} failed in this run with no evidence of ` +
        `flakiness: ${listIds(blocking)}.`
    );
  }
  if (failOnFlaky && excused > 0) {
    reasons.push(
      `Gate failed: fail-on-flaky is set and ${plural(excused, 'flaky or quarantined test')} ` +
        `failed in this run: ${listIds([...flaky, ...quarantined])}.`
    );
  }

  // A non-zero exit must be accounted for by at least one failing test in the
  // results of this run. Otherwise the command crashed, failed to compile, was
  // killed or failed for a reason the results do not show.
  if (exitCode !== 0 && counts.failed === 0) {
    const parsed =
      counts.total === 0
        ? 'no test cases were parsed from the result file'
        : `none of the ${counts.total} parsed test(s) failed or errored`;
    reasons.push(
      `Gate failed: test command ${describeExit(exitCode)} but ${parsed}, so nothing in the results ` +
        'explains the failure. The command may have crashed, failed to build or been killed.'
    );
  }

  if (reasons.length > 0) return { reasons, message: '' };
  if (counts.failed === 0) return { reasons, message: passMessage(counts) };

  // Every failing test is flaky or quarantined, and fail-on-flaky is off.
  return {
    reasons,
    message:
      `Test command ${describeExit(exitCode)}; ${plural(counts.failed, 'test')} failed in this run and ` +
      `none blocks the gate (${flaky.length} flaky by history, ${quarantined.length} quarantined). ` +
      'Gate passes.',
  };
}

// --- Orchestration ---------------------------------------------------------

function setOutputs(core, outputs) {
  core.setOutput('exit-code', outputs.exitCode);
  core.setOutput('flaky-count', outputs.flakyCount);
  core.setOutput('deterministic-failures', outputs.deterministicFailures);
  core.setOutput('quarantined-count', outputs.quarantinedCount);
}

function emitReport({ core, env }, report) {
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, report + '\n');
    } catch (e) {
      core.warning(`Could not write the step summary: ${errorMessage(e)}`);
    }
  }
  core.saveState('report', report);
  core.info(report);
}

const NO_QUARANTINE_CHANGES = Object.freeze({ added: [], released: [], expired: [] });

/**
 * Write the quarantine changes of this run, if there are any.
 * Returns { quarantine, changes, error }: the quarantine as it now is on disk,
 * the changes that were written, and the write error if the write failed (in
 * which case the quarantine is unchanged and no change is reported).
 */
function persistQuarantine(inputs, quarantine, update) {
  if (!update || !update.changed) return { quarantine, changes: NO_QUARANTINE_CHANGES };
  try {
    saveQuarantine(inputs.quarantinePath, update.next);
  } catch (error) {
    return { quarantine, changes: NO_QUARANTINE_CHANGES, error };
  }
  const { added, released, expired } = update;
  return { quarantine: update.next, changes: { added, released, expired } };
}

function logQuarantineChanges(core, { added, released, expired }) {
  if (added.length > 0) {
    core.info(`Quarantined ${plural(added.length, 'flaky test')}: ${added.join(', ')}.`);
  }
  if (released.length > 0) {
    core.info(
      `Released ${plural(released.length, 'test')} from quarantine (the last ${WINDOW_SIZE} runs ` +
        `passed): ${released.join(', ')}.`
    );
  }
  if (expired.length > 0) {
    core.info(
      `Dropped ${plural(expired.length, 'test')} that no longer run(s) from quarantine: ` +
        `${expired.join(', ')}.`
    );
  }
}

async function gate(deps, outputs) {
  const { core, github, now } = deps;
  const inputs = readInputs(core);

  if (inputs.githubToken) core.setSecret(inputs.githubToken);

  // Loaded before anything can fail below, so that quarantined-count reports
  // the existing quarantine on every early failure.
  const loadedQuarantine = loadQuarantine(inputs.quarantinePath);
  // A file that could not be used may hold entries written by hand: it is
  // never replaced by what this run would write.
  const quarantineUnusable = Boolean(loadedQuarantine.notice);
  if (quarantineUnusable) {
    core.warning(
      `${loadedQuarantine.notice} The file is left as it is: this run writes nothing to it. ` +
        'Correct or delete it.'
    );
  }
  outputs.quarantinedCount = quarantinedCount(loadedQuarantine.quarantine);

  const minRuns = readCount(core, 'min-runs', 3);
  const quarantineThreshold = readCount(core, 'quarantine-threshold', 2);
  if (minRuns > WINDOW_SIZE) {
    core.warning(
      `min-runs is ${minRuns}, but only the last ${WINDOW_SIZE} runs of a test are kept: no test can ` +
        'be classed as flaky by its pass/fail flips. Use a value of at most ' +
        `${WINDOW_SIZE}.`
    );
  }
  if (quarantineThreshold > MAX_FLIPS) {
    core.warning(
      `quarantine-threshold is ${quarantineThreshold}, but only the last ${WINDOW_SIZE} runs of a test are kept, which hold at most ${MAX_FLIPS} pass/fail flips: no test can be classed as flaky by its ` +
        `pass/fail flips. Use a value of at most ${MAX_FLIPS}.`
    );
  }

  const parse = Object.prototype.hasOwnProperty.call(RESULT_PARSERS, inputs.resultFormat)
    ? RESULT_PARSERS[inputs.resultFormat]
    : null;
  if (!parse) {
    throw new GateError(
      `Unsupported result-format "${inputs.resultFormat}". ` +
        `Supported values: ${Object.keys(RESULT_PARSERS).join(', ')}.`
    );
  }

  // --- 1. Run the test command ---
  const snapshot = snapshotResultFiles(inputs);
  const startedAt = now();
  const exitCode = await runCommand(deps, inputs);
  outputs.exitCode = exitCode;
  core.info(`Test command ${describeExit(exitCode)}.`);

  // --- 2. Locate and parse the results this run wrote ---
  const { file: resultFile, problems } = locateResultFile(inputs, snapshot, startedAt, exitCode);
  for (const problem of problems) {
    core.warning(
      `Could not read ${describeProblem(problem)}. Results there, if any, are not part of ` +
        `this gate; it uses "${resultFile}".`
    );
  }
  const tests = parseResultFile(resultFile, parse);
  if (tests.length === 0) {
    core.warning('No test cases parsed from result file.');
  }
  core.info(`Parsed ${tests.length} tests from ${resultFile}`);

  // One outcome per test id; everything below looks only at these tests.
  const { outcomes, duplicateIds } = mergeOutcomes(tests);
  if (duplicateIds.length > 0) {
    core.warning(
      `${plural(duplicateIds.length, 'test id')} appear(s) more than once in the results; each is ` +
        'counted once for this run, as failed if any of its entries failed: ' +
        `${duplicateIds.slice(0, 5).join(', ')}${duplicateIds.length > 5 ? ', ...' : ''}.`
    );
  }
  const counts = countOutcomes(outcomes);

  // --- 3. Record this run and classify the tests that failed in it ---
  const loadedHistory = loadHistory(inputs.historyPath);
  if (loadedHistory.notice) core.warning(loadedHistory.notice);
  if (!loadedHistory.found) {
    core.info(
      `No history file at "${inputs.historyPath}": this run starts with an empty history, so every ` +
        'failing test that is not quarantined blocks the gate. Flaky tests are only recognised ' +
        'when the history file is kept between runs.'
    );
  }
  const commit = testedCommit(github.context);
  if (!commit && github.context.sha) {
    core.info(
      `This run was triggered by "${github.context.eventName}", for which the commit SHA of the run ` +
        'does not identify the code under test: its outcomes are recorded without a commit and ' +
        'do not count as same-commit evidence of flakiness.'
    );
  }
  const history = recordRun(loadedHistory.history, commit, outcomes);

  const classification = classifyRun({
    outcomes,
    history,
    quarantine: loadedQuarantine.quarantine,
    minRuns,
    quarantineThreshold,
  });
  outputs.deterministicFailures = classification.blocking.length;
  outputs.flakyCount = classification.flaky.length + classification.quarantined.length;

  // --- 4. Gate decision ---
  const { reasons, message } = decideGate({
    exitCode,
    counts,
    classification,
    failOnFlaky: inputs.failOnFlaky,
  });

  // --- 5. Persist state; a failed write fails the step but not the other write ---
  const update =
    inputs.updateQuarantine && !quarantineUnusable
      ? planQuarantineUpdate({
          quarantine: loadedQuarantine.quarantine,
          outcomes,
          history,
          flaky: classification.flaky,
          now: new Date(startedAt),
        })
      : null;
  const persisted = persistQuarantine(inputs, loadedQuarantine.quarantine, update);
  if (persisted.error) {
    reasons.push(
      `Could not write quarantine file "${inputs.quarantinePath}": ${errorMessage(persisted.error)}`
    );
  }
  logQuarantineChanges(core, persisted.changes);
  outputs.quarantinedCount = quarantinedCount(persisted.quarantine);

  try {
    saveHistory(inputs.historyPath, history);
  } catch (e) {
    reasons.push(`Could not write history file "${inputs.historyPath}": ${errorMessage(e)}`);
  }

  // --- 6. Report what was decided and what was actually written ---
  emitReport(
    deps,
    buildReport({
      counts,
      classification,
      quarantineChanges: persisted.changes,
      quarantinedTotal: outputs.quarantinedCount,
      updateQuarantine: inputs.updateQuarantine,
      quarantineUnusable,
    })
  );

  if (reasons.length > 0) {
    for (const reason of reasons) core.setFailed(reason);
  } else {
    core.info(message);
  }
}

/**
 * Run the gate.
 *
 * @param {object} deps
 * @param {object} deps.core     @actions/core (getInput, setOutput, setFailed, ...)
 * @param {object} deps.github   @actions/github (context.sha, context.eventName)
 * @param {object} [deps.env]      environment of the action; defaults to process.env
 * @param {string} [deps.platform] defaults to process.platform
 * @param {Function} [deps.now]    clock in epoch milliseconds; defaults to Date.now
 * @param {Function} [deps.spawn]  starts the test command; defaults to child_process.spawn
 *
 * Never rejects for a gate failure: failures are reported through
 * core.setFailed, and all four outputs are set on every path.
 */
async function run({ core, github, env, platform, now, spawn }) {
  const deps = {
    core,
    github,
    spawn: spawn || childProcess.spawn,
    env: env || process.env,
    platform: platform || process.platform,
    now: now || Date.now,
  };
  const outputs = {
    exitCode: NO_EXIT_CODE,
    flakyCount: 0,
    deterministicFailures: 0,
    quarantinedCount: 0,
  };

  try {
    await gate(deps, outputs);
  } catch (e) {
    core.setFailed(e instanceof GateError ? e.message : `flaky-gate failed: ${errorMessage(e)}`);
  } finally {
    setOutputs(core, outputs);
  }
}

module.exports = {
  run,
  decideGate,
  resolveShell,
  childEnv,
  resultFileCandidates,
  COMMAND_STDIO,
  NO_EXIT_CODE,
  SUPPORTED_FORMATS: Object.keys(RESULT_PARSERS),
};
