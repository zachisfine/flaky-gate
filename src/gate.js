'use strict';

/**
 * Gate logic: run the test command, read the results it wrote, update the
 * history/quarantine state and decide whether the step passes.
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
const { loadHistory, recordRun, saveHistory } = require('./history');
const {
  loadQuarantine,
  isQuarantined,
  addToQuarantine,
  recordDetection,
  saveQuarantine,
} = require('./quarantine');
const { detectFlaky } = require('./detect');
const { buildReport } = require('./report');

/** Parsers by `result-format` value. Only formats listed here are accepted. */
const RESULT_PARSERS = { junit: parseJunit };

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

function readInputs(core) {
  return {
    command: core.getInput('command', { required: true }),
    workdir: core.getInput('workdir') || '.',
    resultFile: core.getInput('result-file'),
    historyPath: core.getInput('history-file') || '.flaky-gate-history.json',
    quarantinePath: core.getInput('quarantine-file') || '.flaky-gate-quarantine.json',
    resultFormat: (core.getInput('result-format') || 'junit').trim().toLowerCase(),
    minRuns: parseInt(core.getInput('min-runs') || '3', 10),
    quarantineThreshold: parseInt(core.getInput('quarantine-threshold') || '2', 10),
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

function isFailing(test) {
  return test.outcome === 'fail' || test.outcome === 'error';
}

/** Pass message for a run without failing tests; says only what the results show. */
function passMessage(tests) {
  const total = tests.length;
  if (total === 0) {
    return 'No test cases were parsed from the result file, so there is nothing to fail on. Gate passes.';
  }
  const passed = tests.filter((t) => t.outcome === 'pass').length;
  if (passed === total) return `All ${total} parsed test(s) passed. Gate passes.`;
  return (
    `No failing tests among ${total} parsed test(s) ` +
    `(${passed} passed, ${total - passed} skipped). Gate passes.`
  );
}

/**
 * Decide whether the gate passes.
 * Returns { reasons, message }: `reasons` lists why the gate fails (empty when
 * it passes) and `message` describes a pass.
 */
function decideGate({ exitCode, tests, detection, quarantine, failOnFlaky }) {
  const failing = tests.filter(isFailing);
  const deterministic = detection.deterministicFailures.length;
  const flaky = detection.flaky.length;
  const reasons = [];

  if (deterministic > 0 || (failOnFlaky && flaky > 0)) {
    reasons.push(`Gate failed: ${deterministic} deterministic failure(s), ${flaky} flaky test(s).`);
  }

  // A non-zero exit must be accounted for by at least one failing test in the
  // results of this run. Otherwise the command crashed, failed to compile, was
  // killed or failed for a reason the results do not show.
  if (exitCode !== 0 && failing.length === 0) {
    const parsed =
      tests.length === 0
        ? 'no test cases were parsed from the result file'
        : `none of the ${tests.length} parsed test(s) failed or errored`;
    reasons.push(
      `Gate failed: test command ${describeExit(exitCode)} but ${parsed}, so nothing in the results ` +
        'explains the failure. The command may have crashed, failed to build or been killed.'
    );
  }

  if (reasons.length > 0) return { reasons, message: '' };

  if (failing.length === 0) return { reasons, message: passMessage(tests) };

  const flakyIds = new Set(detection.flaky.map((f) => f.testId));
  const excused = failing.filter((t) => flakyIds.has(t.id) || isQuarantined(quarantine, t.id));
  const message =
    excused.length === failing.length
      ? `Test command ${describeExit(exitCode)} but all ${failing.length} failing test(s) are ` +
        'quarantined/flaky — gate passes.'
      : `Test command ${describeExit(exitCode)} with ${failing.length} failing test(s): ` +
        `${excused.length} quarantined/flaky, ${failing.length - excused.length} not yet ` +
        'classified as deterministic failures — gate passes.';
  return { reasons, message };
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

async function gate(deps, outputs) {
  const { core, github, now } = deps;
  const inputs = readInputs(core);

  if (inputs.githubToken) core.setSecret(inputs.githubToken);

  // Loaded before anything can fail below, so that quarantined-count reports
  // the existing quarantine on every early failure.
  const quarantine = loadQuarantine(inputs.quarantinePath);
  const quarantinedOnDisk = Object.keys(quarantine.quarantined).length;
  outputs.quarantinedCount = quarantinedOnDisk;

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

  // --- 3. Record this run and detect flaky tests ---
  const history = loadHistory(inputs.historyPath);
  recordRun(history, github.context.sha || 'local', tests);

  const detection = detectFlaky(history, {
    minRuns: inputs.minRuns,
    quarantine,
    quarantineThreshold: inputs.quarantineThreshold,
  });

  const quarantineChanged = inputs.updateQuarantine && detection.newCandidates.length > 0;
  if (quarantineChanged) {
    for (const candidate of detection.newCandidates) {
      addToQuarantine(quarantine, candidate.testId, 'auto-detected flaky');
      recordDetection(quarantine, candidate.testId, {
        runs: candidate.runs,
        passes: candidate.passes,
        failures: candidate.failures,
      });
    }
  }

  outputs.flakyCount = detection.flaky.length;
  outputs.deterministicFailures = detection.deterministicFailures.length;
  outputs.quarantinedCount = Object.keys(quarantine.quarantined).length;

  // --- 4. Report ---
  const passed = tests.filter((t) => t.outcome === 'pass').length;
  emitReport(deps, buildReport({ run: { total: tests.length, passed }, detection }));

  // --- 5. Gate decision ---
  const { reasons, message } = decideGate({
    exitCode,
    tests,
    detection,
    quarantine,
    failOnFlaky: inputs.failOnFlaky,
  });

  // --- 6. Persist state; a failed write fails the step but not the other write ---
  if (quarantineChanged) {
    try {
      saveQuarantine(inputs.quarantinePath, quarantine);
      core.info(`Quarantined ${detection.newCandidates.length} flaky test(s).`);
    } catch (e) {
      // Nothing new was quarantined: report what the quarantine file still holds.
      outputs.quarantinedCount = quarantinedOnDisk;
      reasons.push(
        `Could not write quarantine file "${inputs.quarantinePath}": ${errorMessage(e)}`
      );
    }
  }
  try {
    saveHistory(inputs.historyPath, history);
  } catch (e) {
    reasons.push(`Could not write history file "${inputs.historyPath}": ${errorMessage(e)}`);
  }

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
 * @param {object} deps.github   @actions/github (context.sha)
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
