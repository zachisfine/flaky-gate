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
 * did not write, a result file that is not a well-formed report, an
 * unsupported format, a non-zero exit that no failing test explains) fails the
 * step instead of passing it.
 *
 * Nothing here loads the @actions/* toolkit: `run` receives it as an argument
 * so the logic can be exercised with fakes. src/index.js wires in the real one.
 */

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const { parseJunit, JunitError } = require('./junit');
const { expandGlob, hasMagic, GlobError } = require('./glob');
const { mergeOutcomes, countOutcomes } = require('./results');
const { loadHistory, recordRun, saveHistory, WINDOW_SIZE } = require('./history');
const {
  loadQuarantine,
  quarantinedCount,
  planQuarantineUpdate,
  saveQuarantine,
} = require('./quarantine');
const { classifyRun } = require('./detect');
const { buildReport, buildFailureReport } = require('./report');
const { resolveInputPath } = require('./paths');
const { logValue, logSafe } = require('./sanitize');

/**
 * Parsers by `result-format` value. Only formats listed here are accepted.
 * A parser takes the bytes of one result file and returns { tests }.
 */
const RESULT_PARSERS = { junit: parseJunit };

/** Most pass/fail flips a full history window can hold. */
const MAX_FLIPS = WINDOW_SIZE - 1;

/** Value of the `exit-code` output when the command produced no exit code. */
const NO_EXIT_CODE = -1;

/**
 * Locations searched, relative to `workdir`, when `result-file` is not set.
 * Every file in them that this run wrote is read, in this order.
 */
const AUTO_DETECT_PATTERNS = [
  'junit.xml',
  'test-results/junit.xml',
  'results.xml',
  'surefire-reports/TEST-*.xml',
  // Maven: one file per test class.
  'target/surefire-reports/TEST-*.xml',
  'target/failsafe-reports/TEST-*.xml',
  // Gradle: build/test-results/<task>/TEST-<class>.xml
  'build/test-results/*/TEST-*.xml',
];

/**
 * Largest result file that is read. The whole file is held in memory while it
 * is parsed, so a runaway report is refused instead of exhausting the runner.
 */
const MAX_RESULT_FILE_BYTES = 256 * 1024 * 1024;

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

/**
 * A failure with a message written for the user; reported without a prefix.
 *
 * `reportReason` is what the report says instead of `message`, for the one
 * message that quotes a value which must not leave the step log: the test
 * command (see `runCommand`). It is the message itself unless a caller gives
 * another.
 */
class GateError extends Error {
  constructor(message, reportReason) {
    super(message);
    this.name = 'GateError';
    this.reportReason = reportReason === undefined ? message : reportReason;
  }
}

/** Spellings accepted for a boolean input, compared without regard to case. */
const TRUE_VALUES = ['true', 'yes', 'on', '1'];
const FALSE_VALUES = ['false', 'no', 'off', '0'];

/**
 * Read a boolean input. An empty value is the default; anything that is not
 * one of the accepted spellings is rejected: a typo such as "ture" would
 * otherwise quietly switch the option off.
 */
function readBool(core, name, fallback) {
  const raw = (core.getInput(name) || '').trim();
  if (raw === '') return fallback;
  const value = raw.toLowerCase();
  if (TRUE_VALUES.includes(value)) return true;
  if (FALSE_VALUES.includes(value)) return false;
  throw new GateError(
    `Input "${name}" must be true or false (also accepted: ` +
      `${[...TRUE_VALUES.slice(1), ...FALSE_VALUES.slice(1)].join(', ')}), got "${raw}".`
  );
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

/**
 * The inputs that cannot be invalid. Path inputs are made absolute here, by
 * the one rule in ./paths, so that nothing below depends on the directory the
 * process happens to be in. Messages show these resolved paths, not the values
 * as written: a message then says where a file was looked for or written. The
 * inputs that are validated (counts, booleans) are read by `gate` once the
 * quarantine has been loaded.
 */
function readInputs(core, workspace) {
  const pathInput = (name, fallback) =>
    resolveInputPath(workspace, (core.getInput(name) || '').trim() || fallback);
  return {
    command: core.getInput('command', { required: true }),
    workspace,
    workdir: pathInput('workdir', '.'),
    resultFile: core.getInput('result-file'),
    historyPath: pathInput('history-file', '.flaky-gate-history.json'),
    quarantinePath: pathInput('quarantine-file', '.flaky-gate-quarantine.json'),
    resultFormat: (core.getInput('result-format') || 'junit').trim().toLowerCase(),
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
    const cause = `(workdir: ${workdir}, shell: ${shell.name}): ${errorMessage(e)}`;
    throw new GateError(
      `Test command could not be started: "${command}" ${cause}`,
      // The report is also sent to a PR comment, which the API does not mask,
      // so the command stays out of it: a workflow may have interpolated a
      // secret into it. The command is in the log (where the runner masks
      // registered secrets) and in the error annotation of the step.
      `Test command could not be started ${cause}`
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

/** Entries of a directory, sorted by name; none when it is absent or unreadable. */
function listDir(dir, problems) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (e) {
    noteProblem(problems, 'directory', dir, e);
    return [];
  }
}

/** The entries of the `result-file` input: one path or pattern per line. */
function resultFileEntries(resultFile) {
  return String(resultFile || '')
    .split(/\r\n|\r|\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Where the results may be: one group per entry of `result-file`, or one per
 * auto-detect location when the input is empty. A group is
 * { pattern, isPattern, files, problems }: the entry as written, whether it
 * has wildcards, the paths it stands for (the path itself for a plain entry,
 * whether or not it exists), and the directories that exist but could not be
 * listed while its pattern was expanded.
 * Those directories are also added to `problems`, if given.
 *
 * Entries of `result-file` are resolved against the workspace like every
 * other path input (see ./paths); the auto-detect locations are under
 * `workdir`. Either way the paths in a group are absolute.
 */
function resultGroups({ resultFile, workdir, workspace = process.cwd() }, problems) {
  const entries = resultFileEntries(resultFile);
  const explicit = entries.length > 0;
  const base = explicit ? workspace : resolveInputPath(workspace, workdir);

  try {
    return (explicit ? entries : AUTO_DETECT_PATTERNS).map((pattern) => {
      const isPattern = hasMagic(pattern);
      const unlisted = [];
      const options = {
        listDir: (dir) => listDir(dir, unlisted),
        // An absolute pattern already says where it starts.
        root: path.isAbsolute(pattern) ? '' : base,
      };
      const files = isPattern ? expandGlob(pattern, options) : [resolveInputPath(base, pattern)];
      if (problems) problems.push(...unlisted);
      return { pattern, isPattern, files, problems: unlisted };
    });
  } catch (e) {
    if (e instanceof GlobError) throw new GateError(`Input "result-file": ${e.message}.`);
    throw e;
  }
}

/**
 * Paths that may hold the results: the configured files, or the auto-detect list.
 * Directories that exist but could not be listed are added to `problems`, if given.
 */
function resultFileCandidates(inputs, problems) {
  return [...new Set(resultGroups(inputs, problems).flatMap((group) => group.files))];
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
 * A hint for a relative `result-file` entry that is missing where it is looked
 * up but present under `workdir`: the path was most likely written relative to
 * the directory the command runs in.
 */
function workdirHint(pattern, { workspace, workdir }) {
  if (path.isAbsolute(pattern)) return '';
  const underWorkdir = path.resolve(workdir, pattern);
  // When "workdir" is the workspace this is the file just found missing.
  if (!statFile(underWorkdir)) return '';
  const fromWorkspace = path.relative(workspace, underWorkdir).split(path.sep).join('/');
  return (
    ` Relative "result-file" paths are resolved against the workspace ("${workspace}"), not ` +
    `against "workdir": a file of that name exists under "workdir", so use "${fromWorkspace}".`
  );
}

/**
 * The error for an entry of `result-file` that names nothing this run could
 * use. A plain entry is shown as the path it was resolved to, like in every
 * other message about a result file; a pattern is not a path and is shown as
 * written, with the directory a relative one was searched from.
 */
function missingResultError({ pattern, isPattern, files }, exitCode, inputs) {
  const searched = path.isAbsolute(pattern) ? '' : ` in "${inputs.workspace}"`;
  const exit = describeExit(exitCode);
  if (isPattern) {
    return new GateError(
      `Result file pattern "${pattern}" matched no files${searched} (test command ${exit}). ` +
        'Check the "result-file" input and that the command writes its results there.'
    );
  }
  if (isDirectory(files[0])) {
    return new GateError(
      `Result file "${files[0]}" is a directory, not a file (test command ${exit}). ` +
        'Set "result-file" to the JUnit XML file the command writes.'
    );
  }
  return new GateError(
    `Result file "${files[0]}" does not exist (test command ${exit}). ` +
      'Check the "result-file" input and that the command writes its results there.' +
      workdirHint(pattern, inputs)
  );
}

function staleResultError({ file, stat }, startedAt, exitCode, problems) {
  return new GateError(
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

/** The entries of `list` without repeats of the same file, however its path is written. */
function uniqueFiles(list) {
  const seen = new Set();
  return list.filter(({ file }) => {
    const key = path.resolve(file);
    return !seen.has(key) && seen.add(key);
  });
}

/** The error for locations that could not be inspected; the first one leads. */
function unreadableError(problems, exitCode) {
  const [{ kind, file, error }, ...others] = uniqueFiles(problems);
  return new GateError(
    `Could not read result ${kind} "${file}" (test command ${describeExit(exitCode)}): ` +
      errorMessage(error) +
      others.map((p) => `. Also could not read ${describeProblem(p)}`).join('')
  );
}

/**
 * Find the result files written by this run.
 *
 * With `result-file` set, every entry must name at least one file this run
 * wrote: a plain path that is missing or stale, or a pattern that matches
 * nothing fresh, is an error. So is a file that could not be inspected, and a
 * directory that could not be listed while expanding a pattern that then
 * matched nothing fresh: the results may be in there. A pattern can search a
 * whole tree, so a directory it could not list is not an error when the same
 * pattern did find results of this run; it is returned in `problems`. A
 * pattern may also match files from an earlier run next to fresh ones; those
 * are left out and returned as `skipped`.
 *
 * Without it, the fresh files of every auto-detect location are used: a run
 * that wrote results to two of them (Surefire and Failsafe reports, say) is
 * gated on both. Throws when there is none, when a location could not be
 * inspected and no result file was found elsewhere, or when the only files
 * present predate the command.
 *
 * Every error names the locations that could not be inspected.
 *
 * Returns { files, skipped, problems }: the result files as { file, stat },
 * the stale files that were left out of a location or pattern that also holds
 * fresh ones, and the locations that could not be inspected while results were
 * found all the same.
 */
function locateResultFiles(inputs, snapshot, startedAt, exitCode) {
  const problems = [];
  const explicit = resultFileEntries(inputs.resultFile).length > 0;

  // Every directory is listed before any file is looked at, and each file is
  // looked at once however many entries name it.
  const groups = resultGroups(inputs, problems);
  const stats = new Map();
  const statOnce = (file) => {
    if (!stats.has(file)) stats.set(file, statFile(file, problems));
    return stats.get(file);
  };
  const isFresh = ({ file, stat }) => !isStale(stat, snapshot.get(file), startedAt);
  const located = groups.map((group) => {
    const existing = group.files
      .map((file) => ({ file, stat: statOnce(file) }))
      .filter(({ stat }) => stat);
    return {
      ...group,
      existing,
      fresh: existing.filter(isFresh),
      stale: existing.filter((entry) => !isFresh(entry)),
    };
  });
  const existing = uniqueFiles(located.flatMap((group) => group.existing));
  const fresh = (list) => uniqueFiles(list.flatMap((group) => group.fresh));
  const stale = (list) => uniqueFiles(list.flatMap((group) => group.stale));

  if (explicit) {
    // Results may well be in a place that could not be searched: say what went
    // wrong instead of "not found". Nothing is assumed about a file the user
    // named, or about a directory when the entry that searched it came back
    // without results of this run.
    const fatal = [
      ...problems.filter(({ kind }) => kind === 'file'),
      ...located.filter((group) => group.fresh.length === 0).flatMap((group) => group.problems),
    ];
    if (fatal.length > 0) throw unreadableError([...fatal, ...problems], exitCode);

    for (const group of located) {
      if (group.existing.length === 0) throw missingResultError(group, exitCode, inputs);
      if (group.fresh.length === 0) {
        throw staleResultError(group.existing[0], startedAt, exitCode, problems);
      }
    }
    return { files: fresh(located), skipped: stale(located), problems: uniqueFiles(problems) };
  }

  if (existing.length === 0) {
    if (problems.length > 0) throw unreadableError(problems, exitCode);
    throw new GateError(
      `No JUnit XML result file found in "${inputs.workdir}" (test command ${describeExit(exitCode)}; ` +
        `looked for ${AUTO_DETECT_PATTERNS.join(', ')}). Set the "result-file" input.`
    );
  }
  const used = located.filter((group) => group.fresh.length > 0);
  if (used.length === 0) throw staleResultError(existing[0], startedAt, exitCode, problems);
  return { files: fresh(used), skipped: stale(used), problems: uniqueFiles(problems) };
}

/**
 * Read and parse one result file. A file that cannot be read, is too large or
 * is not a well-formed report is a GateError: the gate does not guess at
 * results it could not read in full.
 */
function parseResultFile({ file, stat }, parse) {
  if (stat.size > MAX_RESULT_FILE_BYTES) {
    throw new GateError(
      `Result file "${file}" is too large to read (${stat.size} bytes; the limit is ` +
        `${MAX_RESULT_FILE_BYTES} bytes).`
    );
  }
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    throw new GateError(`Could not read result file "${file}": ${errorMessage(e)}`);
  }
  try {
    return parse(bytes).tests;
  } catch (e) {
    if (e instanceof JunitError) {
      throw new GateError(
        `Result file "${file}" is not a usable JUnit XML report: ${e.message}. ` +
          'It may have been cut short or written in another format; the gate does not guess ' +
          'at results it cannot read in full.'
      );
    }
    throw e;
  }
}

/** Longest test id or file name written into a one-line message. */
const MAX_LOGGED_NAME = 1024;

/**
 * At most five names, for a one-line message. A name (a test id, a file name)
 * is not written by the workflow author: each is put on one line and cut to a
 * fixed length, so that none can start a log line of its own.
 */
function listSome(names) {
  const shown = names
    .slice(0, 5)
    .map((name) => logValue(name, MAX_LOGGED_NAME))
    .join(', ');
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

/**
 * The files the results of this run were read from, for a message:
 * `result file "a.xml"`, or `the 3 result files (a.xml, b.xml, c.xml)`.
 * The names are on one line each, like every name in a message (see
 * `listSome`): the pass message they end up in is written to the log as it is.
 */
function describeResultFiles(files) {
  if (files.length === 0) return 'the result files';
  if (files.length === 1) return `result file "${logValue(files[0], MAX_LOGGED_NAME)}"`;
  return `the ${files.length} result files (${listSome(files)})`;
}

// --- Gate decision ---------------------------------------------------------

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** At most five test ids, for a one-line message. */
function listIds(items) {
  return listSome(items.map((item) => item.testId));
}

/** Pass message for a run without failing tests; says only what the results show. */
function passMessage(counts, resultFiles) {
  if (counts.total === 0) {
    return (
      `No test cases were parsed from ${describeResultFiles(resultFiles)}, so there is nothing ` +
      'to fail on. Gate passes.'
    );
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
 * @param {string[]} [args.resultFiles]  the files the results were read from,
 *   named when no test case was parsed from them
 * @returns {{ reasons: string[], message: string }} `reasons` lists why the gate
 *   fails (empty when it passes) and `message` describes a pass.
 */
function decideGate({ exitCode, counts, classification, failOnFlaky, resultFiles = [] }) {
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
        ? `no test cases were parsed from ${describeResultFiles(resultFiles)}`
        : `none of the ${counts.total} parsed test(s) failed or errored`;
    reasons.push(
      `Gate failed: test command ${describeExit(exitCode)} but ${parsed}, so nothing in the results ` +
        'explains the failure. The command may have crashed, failed to build or been killed.'
    );
  }

  if (reasons.length > 0) return { reasons, message: '' };
  if (counts.failed === 0) return { reasons, message: passMessage(counts, resultFiles) };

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
  try {
    core.saveState('report', report);
  } catch (e) {
    core.warning(`Could not save the report for the post step: ${errorMessage(e)}`);
  }
  // No line of the report can start with a workflow command: every value in it
  // that comes from the results is inside a code span on a line of its own
  // making. logSafe guards the log all the same.
  core.info(logSafe(report));
}

/**
 * Emit a report, whatever becomes of it. `emitReport` turns the two failures
 * it expects (the job summary and the saved state) into warnings of their own;
 * this is the last line of defence for anything else it throws, such as a log
 * that cannot be written to. Every report goes out this way, so on no path
 * does a report cost the step the reasons it fails for: the verdict of the
 * gate is in the error annotations even when nothing could be written anywhere.
 */
function reportSafely(deps, report) {
  try {
    emitReport(deps, report);
  } catch (e) {
    deps.core.warning(`Could not write the report: ${errorMessage(e)}`);
  }
}

/** Report a step that failed before it had a full report to give. */
function reportEarlyFailure(deps, reason, commandExit) {
  reportSafely(deps, buildFailureReport({ reason, commandExit }));
}

const NO_QUARANTINE_CHANGES = Object.freeze({ added: [], released: [], expired: [] });

/** The error text for a state file that could not be written; names its input. */
function writeFailure(kind, input, file, error) {
  return `Could not write ${kind} file "${file}" (input "${input}"): ${errorMessage(error)}`;
}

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

/** Test ids for a one-line log message, each on one line and of bounded length. */
function joinIds(ids) {
  return ids.map((id) => logValue(id, MAX_LOGGED_NAME)).join(', ');
}

function logQuarantineChanges(core, { added, released, expired }) {
  if (added.length > 0) {
    core.info(`Quarantined ${plural(added.length, 'flaky test')}: ${joinIds(added)}.`);
  }
  if (released.length > 0) {
    core.info(
      `Released ${plural(released.length, 'test')} from quarantine (the last ${WINDOW_SIZE} runs ` +
        `passed): ${joinIds(released)}.`
    );
  }
  if (expired.length > 0) {
    core.info(
      `Dropped ${plural(expired.length, 'test')} that no longer run(s) from quarantine: ` +
        `${joinIds(expired)}.`
    );
  }
}

/**
 * The gate itself. `outputs` and `progress` are filled in as it goes, so that
 * `run` knows how far it got when it throws: `progress.commandExit` says how
 * the test command ended once it has run, and `progress.reported` is set once
 * the report of the run is on its way out.
 */
async function gate(deps, outputs, progress) {
  const { core, github, now } = deps;
  const inputs = readInputs(core, deps.workspace);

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
  if (loadedQuarantine.warning) core.warning(loadedQuarantine.warning);
  outputs.quarantinedCount = quarantinedCount(loadedQuarantine.quarantine);

  // Validated only now: a rejected value must still report the quarantine.
  const updateQuarantine = readBool(core, 'update-quarantine', true);
  const failOnFlaky = readBool(core, 'fail-on-flaky', false);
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
  progress.commandExit = describeExit(exitCode);
  core.info(`Test command ${progress.commandExit}.`);

  // --- 2. Locate and parse the results this run wrote ---
  const located = locateResultFiles(inputs, snapshot, startedAt, exitCode);
  const resultFiles = located.files.map(({ file }) => file);
  const single = resultFiles.length === 1;
  for (const problem of located.problems) {
    core.warning(
      `Could not read ${describeProblem(problem)}. Results there, if any, are not part of ` +
        `this gate; it uses ${single ? `"${resultFiles[0]}"` : `${resultFiles.length} other result files`}.`
    );
  }
  if (located.skipped.length > 0) {
    core.warning(
      `${plural(located.skipped.length, 'result file')} not written by this run of the test command ` +
        `(left over from an earlier run) and not part of this gate: ` +
        `${listSome(located.skipped.map(({ file }) => file))}.`
    );
  }
  // Appended in place: one run can read thousands of files, and copying what
  // was read so far for each of them would make the cost quadratic.
  const tests = [];
  for (const resultFile of located.files) {
    for (const test of parseResultFile(resultFile, parse)) tests.push(test);
  }
  if (tests.length === 0) {
    core.warning(`No test cases parsed from ${describeResultFiles(resultFiles)}.`);
  }
  core.info(
    single
      ? `Parsed ${tests.length} tests from ${logValue(resultFiles[0], MAX_LOGGED_NAME)}`
      : `Parsed ${tests.length} tests from ${resultFiles.length} result files: ${listSome(resultFiles)}`
  );

  // One outcome per test id; everything below looks only at these tests.
  const { outcomes, duplicateIds } = mergeOutcomes(tests);
  if (duplicateIds.length > 0) {
    core.warning(
      `${plural(duplicateIds.length, 'test id')} appear(s) more than once in the results; each is ` +
        'counted once for this run, as failed if any of its entries failed: ' +
        `${duplicateIds
          .slice(0, 5)
          .map((id) => logValue(id, MAX_LOGGED_NAME))
          .join(', ')}${duplicateIds.length > 5 ? ', ...' : ''}.`
    );
  }
  const counts = countOutcomes(outcomes);
  const retried = [...outcomes].filter(([, merged]) => merged.flaky).map(([id]) => id);
  if (retried.length > 0) {
    core.info(
      `${plural(retried.length, 'test')} failed and then passed when re-run within this run; ` +
        `each is recorded as a failure followed by a pass: ${listSome(retried)}.`
    );
  }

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
    failOnFlaky,
    resultFiles,
  });

  // --- 5. Persist state; a failed write fails the step but not the other write ---
  const update =
    updateQuarantine && !quarantineUnusable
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
      writeFailure('quarantine', 'quarantine-file', inputs.quarantinePath, persisted.error)
    );
  }
  logQuarantineChanges(core, persisted.changes);
  outputs.quarantinedCount = quarantinedCount(persisted.quarantine);

  try {
    saveHistory(inputs.historyPath, history);
  } catch (e) {
    reasons.push(writeFailure('history', 'history-file', inputs.historyPath, e));
  }

  // --- 6. Report what was decided and what was actually written ---
  progress.reported = true;
  progress.reportedPass = reasons.length === 0;
  reportSafely(
    deps,
    buildReport({
      reasons,
      commandExit: progress.commandExit,
      failOnFlaky,
      counts,
      classification,
      quarantineChanges: persisted.changes,
      quarantinedTotal: outputs.quarantinedCount,
      updateQuarantine,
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
 * @param {object} deps.github   the run: context.sha (GITHUB_SHA) and
 *   context.eventName (GITHUB_EVENT_NAME)
 * @param {object} [deps.env]      environment of the action; defaults to process.env
 * @param {string} [deps.platform] defaults to process.platform
 * @param {Function} [deps.now]    clock in epoch milliseconds; defaults to Date.now
 * @param {Function} [deps.spawn]  starts the test command; defaults to child_process.spawn
 * @param {string} [deps.workspace] directory that relative path inputs are resolved
 *   against (see ./paths); defaults to the directory the process runs in
 *
 * Never rejects for a gate failure: failures are reported through
 * core.setFailed, and all four outputs are set on every path. So is the
 * report: a step that fails before it has a full report to give (an invalid
 * input, a command that cannot be started, results that are missing, stale or
 * unreadable, or an unexpected error) still writes one, with the verdict and
 * the reason. The job summary then shows why the step failed, and the PR
 * comment is replaced instead of being left to show the report of an earlier
 * run or a verdict the step went on to contradict.
 */
async function run({ core, github, env, platform, now, spawn, workspace }) {
  const deps = {
    core,
    github,
    spawn: spawn || childProcess.spawn,
    env: env || process.env,
    platform: platform || process.platform,
    now: now || Date.now,
    workspace: path.resolve(workspace || process.cwd()),
  };
  const outputs = {
    exitCode: NO_EXIT_CODE,
    flakyCount: 0,
    deterministicFailures: 0,
    quarantinedCount: 0,
  };

  const progress = { commandExit: null, reported: false, reportedPass: false };

  try {
    await gate(deps, outputs, progress);
  } catch (e) {
    const reason = e instanceof GateError ? e.message : `flaky-gate failed: ${errorMessage(e)}`;
    // The report may say less than the annotation: see GateError.
    const reported = e instanceof GateError ? e.reportReason : reason;
    // A report that already said the gate failed stands. One that said it
    // passed is followed by a failure report, which replaces the state the
    // post step comments with and is the last thing in the job summary, so
    // that neither ends on a green verdict for a step that then failed.
    if (!progress.reported || progress.reportedPass) {
      reportEarlyFailure(deps, reported, progress.commandExit);
    }
    core.setFailed(reason);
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
  readBool,
  readCount,
  COMMAND_STDIO,
  NO_EXIT_CODE,
  MAX_RESULT_FILE_BYTES,
  SUPPORTED_FORMATS: Object.keys(RESULT_PARSERS),
};
