'use strict';

/**
 * Unit tests for the gate logic, driven through `run` with fake toolkit
 * objects. The fake spawn stands in for the test command: its implementation
 * writes (or does not write) the result file and returns an exit code.
 */

const childProcess = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  run,
  decideGate,
  resolveShell,
  childEnv,
  resultFileCandidates,
  COMMAND_STDIO,
  NO_EXIT_CODE,
  SUPPORTED_FORMATS,
} = require('../src/gate');
const { saveQuarantine } = require('../src/quarantine');
const { code, MAX_REASON_LENGTH } = require('../src/report');

const ROOT = path.resolve(__dirname, '..');
const OUTPUT_NAMES = ['deterministic-failures', 'exit-code', 'flaky-count', 'quarantined-count'];

let tmp;

beforeEach(() => {
  // Resolved, so that a path built from it is the one a state file is written
  // to even when the temporary directory is reached through a link.
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-unit-')));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function junit(cases) {
  const body = cases
    .map(({ name, outcome = 'pass', message = 'boom' }) => {
      const open = `<testcase classname="suite" name="${name}" time="0.01"`;
      if (outcome === 'fail')
        return `${open}><failure type="AssertionError">${message}</failure></testcase>`;
      if (outcome === 'error') return `${open}><error type="Error">${message}</error></testcase>`;
      if (outcome === 'skipped') return `${open}><skipped/></testcase>`;
      // Failed, was re-run by the reporter and passed (Maven Surefire).
      if (outcome === 'flaky')
        return `${open}><flakyFailure type="AssertionError">${message}</flakyFailure></testcase>`;
      return `${open}/>`;
    })
    .join('\n');
  return `<?xml version="1.0"?>\n<testsuite name="suite">\n${body}\n</testsuite>\n`;
}

function makeCore(inputs) {
  const calls = { outputs: {}, failed: [], info: [], warnings: [], secrets: [], state: {} };
  return {
    calls,
    getInput: (name) => (inputs[name] === undefined ? '' : String(inputs[name])),
    setOutput: (name, value) => {
      calls.outputs[name] = value;
    },
    setFailed: (message) => calls.failed.push(message),
    info: (message) => calls.info.push(message),
    warning: (message) => calls.warnings.push(message),
    setSecret: (value) => calls.secrets.push(value),
    saveState: (name, value) => {
      calls.state[name] = value;
    },
  };
}

/**
 * A stand-in for child_process.spawn. `command` is the fake test command: it
 * is called once the process has "started" and returns the exit code (null
 * for a process killed by a signal), or throws to simulate a process that
 * cannot be started. Like the real thing, the child has no stream objects
 * because nothing is piped to the parent.
 */
function fakeSpawn(command) {
  const spawn = (file, args, options) => {
    const child = new EventEmitter();
    child.stdin = null;
    child.stdout = null;
    child.stderr = null;
    spawn.calls.push({ file, args, options, child });
    setImmediate(() => {
      let code;
      try {
        code = command({ file, args, options });
      } catch (e) {
        child.emit('error', e);
        // Node follows a failed start with "close" and a negative errno.
        child.emit('close', -2, null);
        return;
      }
      child.emit('close', code, code === null ? 'SIGKILL' : null);
    });
    return child;
  };
  spawn.calls = [];
  return spawn;
}

/**
 * Build a run with everything pointed at the temp dir.
 * `command` is the fake test command, see fakeSpawn.
 */
function setup({ inputs = {}, command = () => 0, env = {}, platform = 'linux', now } = {}) {
  const paths = {
    result: path.join(tmp, 'junit.xml'),
    history: path.join(tmp, 'history.json'),
    quarantine: path.join(tmp, 'quarantine.json'),
  };
  const core = makeCore({
    command: 'run-tests --all',
    workdir: tmp,
    'result-file': paths.result,
    'history-file': paths.history,
    'quarantine-file': paths.quarantine,
    ...inputs,
  });
  const spawn = fakeSpawn(command);
  const github = { context: { sha: 'abc123', eventName: 'push' } };
  return {
    core,
    spawn,
    paths,
    github,
    go: () => run({ core, spawn, github, env: { PATH: '/usr/bin', ...env }, platform, now }),
  };
}

function writeResults(file, cases) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, junit(cases));
}

/** Make a file look like it was written well before the command started. */
function age(file) {
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(file, old, old);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Write a history file. `tests` maps a test id to its recorded outcomes, oldest
 * first, as a string of "P" (pass) and "F" (fail); every recorded run is on its
 * own commit unless `sha` names one commit for all of them.
 */
function writeHistory(file, tests, { sha } = {}) {
  const longest = Math.max(0, ...Object.values(tests).map((pattern) => pattern.length));
  const history = { version: 2, runs: longest, tests: {} };
  for (const [id, pattern] of Object.entries(tests)) {
    history.tests[id] = {
      lastRun: longest,
      outcomes: [...pattern].map((c, i) => ({
        sha: sha || `old${i}`,
        outcome: c === 'P' ? 'pass' : 'fail',
      })),
    };
  }
  fs.writeFileSync(file, JSON.stringify(history));
}

/** Recorded outcomes of a test in the history file, as a "P"/"F" string. */
function recorded(file, id) {
  const entry = readJson(file).tests[id];
  return entry ? entry.outcomes.map((o) => (o.outcome === 'pass' ? 'P' : 'F')).join('') : null;
}

/**
 * The report must reach all three places: the step summary file, the saved
 * state the post step turns into a PR comment, and the step log.
 */
function expectReportEmitted(t, summary) {
  expect(fs.readFileSync(summary, 'utf8')).toContain('## Flaky Gate Report');
  expect(t.core.calls.state.report).toContain('## Flaky Gate Report');
  expect(t.core.calls.info).toContain(t.core.calls.state.report);
}

/** A quarantine file with one entry, for checking quarantined-count on early failures. */
const ONE_QUARANTINED = {
  version: 1,
  quarantined: { 'suite::shaky': { reason: 'manual', addedAt: '2026-01-01T00:00:00.000Z' } },
  detected: {},
};

/** No log line or error may present the "no exit code" placeholder as a real exit code. */
function expectNoInventedExitCode(core) {
  for (const line of [...core.calls.info, ...core.calls.failed, ...core.calls.warnings]) {
    expect(line).not.toMatch(/exited -1/);
  }
}

function expectAllOutputsSet(core) {
  expect(Object.keys(core.calls.outputs).sort()).toEqual(OUTPUT_NAMES);
  for (const name of OUTPUT_NAMES) {
    expect(Number.isInteger(core.calls.outputs[name])).toBe(true);
  }
}

describe('passing run', () => {
  test('exit 0 with passing tests passes the gate and sets every output', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }, { name: 'b' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.outputs).toEqual({
      'exit-code': 0,
      'flaky-count': 0,
      'deterministic-failures': 0,
      'quarantined-count': 0,
    });
    expect(t.core.calls.info).toContain('All 2 parsed test(s) passed. Gate passes.');
    expect(readJson(t.paths.history)).toEqual({
      version: 2,
      runs: 1,
      tests: {
        'suite::a': { lastRun: 1, outcomes: [{ sha: 'abc123', outcome: 'pass' }] },
        'suite::b': { lastRun: 1, outcomes: [{ sha: 'abc123', outcome: 'pass' }] },
      },
    });
  });

  test('writes the report to the step summary, the log and the post step state', async () => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(fs.readFileSync(summary, 'utf8')).toContain('## Flaky Gate Report');
    expect(t.core.calls.state.report).toContain('## Flaky Gate Report');
    // The log is the only place the report shows when there is no step summary and no PR comment.
    expect(t.core.calls.info).toContain(t.core.calls.state.report);
  });

  test('an unwritable step summary is a warning, not a failure', async () => {
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: path.join(tmp, 'missing-dir', 'summary.md') },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.warnings.join('\n')).toMatch(/Could not write the step summary/);
    // The report is not lost with the summary: it still goes to the post step and the log.
    expect(t.core.calls.state.report).toContain('## Flaky Gate Report');
    expect(t.core.calls.info).toContain(t.core.calls.state.report);
  });
});

describe('exit code of the test command', () => {
  test('the real exit code is exposed as the exit-code output', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
        return 3;
      },
    });
    await t.go();

    expect(t.core.calls.outputs['exit-code']).toBe(3);
    expect(t.core.calls.info).toContain('Test command exited 3.');
  });

  test('the command runs in the working directory, once', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.spawn.calls).toHaveLength(1);
    expect(t.spawn.calls[0].options.cwd).toBe(tmp);
  });

  test('a command killed without an exit code reports -1 and fails the gate', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return null;
      },
    });
    await t.go();

    expect(t.core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.info).toContain(
      'Test command was terminated by a signal without an exit code.'
    );
    expect(t.core.calls.failed[0]).toBe(
      'Gate failed: test command was terminated by a signal without an exit code but none of ' +
        'the 1 parsed test(s) failed or errored, so nothing in the results explains the failure. ' +
        'The command may have crashed, failed to build or been killed.'
    );
    expectNoInventedExitCode(t.core);
  });

  test('a killed command that leaves no result file is not described with an exit code', async () => {
    const t = setup({ command: () => null });
    await t.go();

    expect(t.core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(
      'does not exist (test command was terminated by a signal without an exit code).'
    );
    expectNoInventedExitCode(t.core);
  });

  test('a killed command that leaves no auto-detected result file is not described with an exit code', async () => {
    const t = setup({ inputs: { 'result-file': '' }, command: () => null });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(
      '(test command was terminated by a signal without an exit code; looked for '
    );
    expectNoInventedExitCode(t.core);
  });

  test('a killed command with a leftover result file is not described with an exit code', async () => {
    const t = setup({ command: () => null });
    writeResults(t.paths.result, [{ name: 'a' }]);
    age(t.paths.result);
    await t.go();

    expect(t.core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(
      /is stale: .* and was terminated by a signal without an exit code\)\. /
    );
    expectNoInventedExitCode(t.core);
  });

  test('a killed command whose results show a failing test fails the gate on that test', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
        return null;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::a.',
    ]);
    expectNoInventedExitCode(t.core);
  });

  test('a killed command whose only failing test is quarantined says it was killed in the pass message', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
        return null;
      },
    });
    saveQuarantine(t.paths.quarantine, { version: 1, quarantined: { 'suite::a': {} } });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info).toContain(
      'Test command was terminated by a signal without an exit code; 1 test failed in this run ' +
        'and none blocks the gate (0 flaky by history, 1 quarantined). Gate passes.'
    );
    expectNoInventedExitCode(t.core);
  });
});

describe('output of the test command', () => {
  test('stdout and stderr are inherited and stdin is closed: nothing is piped to the action', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(COMMAND_STDIO).toEqual(['ignore', 'inherit', 'inherit']);
    const { options } = t.spawn.calls[0];
    expect(options.stdio).toEqual(['ignore', 'inherit', 'inherit']);
    // Options that would make Node collect or re-encode the output.
    for (const name of ['encoding', 'maxBuffer', 'shell', 'detached']) {
      expect(options).not.toHaveProperty(name);
    }
  });

  test('the only listeners on the child wait for it to end', async () => {
    const t = setup({
      command: () => {
        // Still running here, so the listeners are the ones attached at start.
        const { child } = t.spawn.calls[0];
        expect(child.eventNames().sort()).toEqual(['close', 'error']);
        expect(child.listenerCount('close')).toBe(1);
        expect(child.listenerCount('error')).toBe(1);
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.spawn.calls).toHaveLength(1);
  });

  test('by default the command is started with child_process.spawn and has no output streams', async () => {
    const file = path.join(tmp, 'quiet.js');
    fs.writeFileSync(
      file,
      `require('fs').writeFileSync('junit.xml', ${JSON.stringify(junit([{ name: 'a' }]))});` +
        'process.exit(6);'
    );
    const core = makeCore({
      command: `node "${file}"`,
      workdir: tmp,
      'result-file': path.join(tmp, 'junit.xml'),
      'history-file': path.join(tmp, 'history.json'),
      'quarantine-file': path.join(tmp, 'quarantine.json'),
    });
    const spy = jest.spyOn(childProcess, 'spawn');
    let children;
    let options;
    try {
      // No spawn, env or platform given: the real ones are used.
      await run({ core, github: { context: { sha: 'abc123', eventName: 'push' } } });
      children = spy.mock.results.map((result) => result.value);
      options = spy.mock.calls.map((call) => call[2]);
    } finally {
      spy.mockRestore();
    }

    expect(core.calls.outputs['exit-code']).toBe(6);
    expect(children).toHaveLength(1);
    // A pipe to the parent would show up as a stream object here.
    expect(children[0].stdin).toBeNull();
    expect(children[0].stdout).toBeNull();
    expect(children[0].stderr).toBeNull();
    expect(options[0].stdio).toEqual(['ignore', 'inherit', 'inherit']);
  });
});

describe('command that cannot be started', () => {
  // No bash here, so the shell is sh on every machine that runs the tests.
  const NO_BASH_PATH = '/nonexistent-flaky-gate-bin';

  test('fails the step with a message naming the command, and sets outputs', async () => {
    // A leftover, all-passing result file must not be used.
    const t = setup({
      command: () => {
        throw new Error('spawn bash ENOENT');
      },
    });
    writeResults(t.paths.result, [{ name: 'a' }, { name: 'b' }]);
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Test command could not be started: "run-tests --all"/);
    expect(t.core.calls.failed[0]).toContain('spawn bash ENOENT');
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('a spawn that throws instead of emitting an error is reported the same way', async () => {
    const core = makeCore({
      command: 'run-tests --all',
      workdir: tmp,
      'result-file': path.join(tmp, 'junit.xml'),
      'history-file': path.join(tmp, 'history.json'),
      'quarantine-file': path.join(tmp, 'quarantine.json'),
    });
    const spawn = () => {
      throw new Error('spawn EACCES');
    };
    await run({ core, spawn, github: {}, env: { PATH: NO_BASH_PATH }, platform: 'linux' });

    expect(core.calls.failed).toEqual([
      `Test command could not be started: "run-tests --all" (workdir: ${tmp}, shell: sh): spawn EACCES`,
    ]);
    expectAllOutputsSet(core);
    expect(core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
  });

  test.each([
    ['does not exist', () => path.join(tmp, 'no-such-dir')],
    [
      'is a file',
      () => {
        const file = path.join(tmp, 'a-file');
        fs.writeFileSync(file, '');
        return file;
      },
    ],
  ])(
    'a working directory that %s is named as the cause and nothing is started',
    async (_, make) => {
      const workdir = make();
      const t = setup({ inputs: { workdir }, env: { PATH: NO_BASH_PATH }, command: () => 0 });
      await t.go();

      expect(t.spawn.calls).toEqual([]);
      expect(t.core.calls.failed).toEqual([
        `Test command could not be started: "run-tests --all" (workdir: ${workdir}, shell: sh): ` +
          `the working directory "${workdir}" does not exist or is not a directory`,
      ]);
      expectAllOutputsSet(t.core);
      expect(t.core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
    }
  );

  test('a working directory that cannot be inspected is reported with the real cause', async () => {
    const workdir = path.join(tmp, 'wd');
    fs.mkdirSync(workdir);
    const t = setup({ inputs: { workdir }, env: { PATH: NO_BASH_PATH }, command: () => 0 });
    const realStat = fs.statSync;
    const denied = `EACCES: permission denied, stat '${workdir}'`;
    jest.spyOn(fs, 'statSync').mockImplementation((file, ...rest) => {
      if (String(file) === workdir) throw Object.assign(new Error(denied), { code: 'EACCES' });
      return realStat(file, ...rest);
    });
    try {
      await t.go();
    } finally {
      jest.restoreAllMocks();
    }

    expect(t.spawn.calls).toEqual([]);
    expect(t.core.calls.failed).toEqual([
      `Test command could not be started: "run-tests --all" (workdir: ${workdir}, shell: sh): ` +
        `the working directory "${workdir}" could not be inspected: ${denied}`,
    ]);
    expect(t.core.calls.failed[0]).not.toContain('does not exist');
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs).toEqual({
      'exit-code': NO_EXIT_CODE,
      'flaky-count': 0,
      'deterministic-failures': 0,
      'quarantined-count': 0,
    });
  });

  // A working directory below a regular file is absent, not uninspectable. POSIX
  // reports that as ENOTDIR; Windows reports ENOENT, so the code is injected
  // rather than staged.
  test('a working directory below a regular file (ENOTDIR) is reported as not existing', async () => {
    const workdir = path.join(tmp, 'build.log', 'tests');
    const t = setup({ inputs: { workdir }, env: { PATH: NO_BASH_PATH }, command: () => 0 });
    const realStat = fs.statSync;
    jest.spyOn(fs, 'statSync').mockImplementation((file, ...rest) => {
      if (String(file) === workdir) {
        throw Object.assign(new Error(`ENOTDIR: not a directory, stat '${workdir}'`), {
          code: 'ENOTDIR',
        });
      }
      return realStat(file, ...rest);
    });
    try {
      await t.go();
    } finally {
      jest.restoreAllMocks();
    }

    expect(t.spawn.calls).toEqual([]);
    expect(t.core.calls.failed).toEqual([
      `Test command could not be started: "run-tests --all" (workdir: ${workdir}, shell: sh): ` +
        `the working directory "${workdir}" does not exist or is not a directory`,
    ]);
    expect(t.core.calls.failed[0]).not.toContain('ENOTDIR');
    expect(t.core.calls.failed[0]).not.toContain('could not be inspected');
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
  });
});

describe('non-zero exit not explained by the results', () => {
  test('fails when no test cases were parsed', async () => {
    const t = setup({
      command: () => {
        fs.writeFileSync(t.paths.result, '<testsuite></testsuite>');
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(
      /test command exited 1 but no test cases were parsed from result file ".*junit\.xml", so/
    );
    expect(t.core.calls.failed[0]).toContain(`from result file "${t.paths.result}", so nothing`);
    expect(t.core.calls.info.join('\n')).not.toMatch(/gate passes/i);
    expect(t.core.calls.outputs['exit-code']).toBe(1);
    expectAllOutputsSet(t.core);
  });

  test('fails when every parsed test passed', async () => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      command: () => {
        writeResults(t.paths.result, [
          { name: 'a' },
          { name: 'b' },
          { name: 'c', outcome: 'skipped' },
        ]);
        return 137;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(
      /test command exited 137 but none of the 3 parsed test\(s\) failed or errored/
    );
    expect(t.core.calls.info.join('\n')).not.toMatch(/quarantined\/flaky/);
    expect(t.core.calls.outputs['exit-code']).toBe(137);
    // A failing run still gets its report.
    expectReportEmitted(t, summary);
  });

  test('exit 0 with zero parsed tests still only warns', async () => {
    const t = setup({
      command: () => {
        fs.writeFileSync(t.paths.result, '<testsuite></testsuite>');
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.warnings).toContain(
      `No test cases parsed from result file "${t.paths.result}".`
    );
    // The pass message must not contradict the warning by claiming tests passed.
    const log = t.core.calls.info.join('\n');
    expect(log).not.toMatch(/tests? passed|\bAll\b/);
    expect(t.core.calls.info).toContain(
      `No test cases were parsed from result file "${t.paths.result}", so there is nothing ` +
        'to fail on. Gate passes.'
    );
  });

  test('exit 0 with skipped tests does not claim that all tests passed', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [
          { name: 'a' },
          { name: 'b', outcome: 'skipped' },
          { name: 'c', outcome: 'skipped' },
        ]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info.join('\n')).not.toMatch(/\bAll\b/);
    expect(t.core.calls.info).toContain(
      'No failing tests among 3 parsed test(s) (1 passed, 2 skipped). Gate passes.'
    );
  });
});

describe('non-zero exit explained by failing tests', () => {
  test('passes when the failing test is quarantined', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }, { name: 'shaky', outcome: 'fail' }]);
        return 1;
      },
    });
    saveQuarantine(t.paths.quarantine, {
      version: 1,
      quarantined: { 'suite::shaky': { reason: 'manual', addedAt: '2026-01-01T00:00:00.000Z' } },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info).toContain(
      'Test command exited 1; 1 test failed in this run and none blocks the gate ' +
        '(0 flaky by history, 1 quarantined). Gate passes.'
    );
    expect(t.core.calls.outputs).toEqual({
      'exit-code': 1,
      'flaky-count': 1,
      'deterministic-failures': 0,
      'quarantined-count': 1,
    });
  });

  test('passes when the failing test is flaky by history', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'shaky', outcome: 'error' }]);
        return 2;
      },
    });
    writeHistory(t.paths.history, { 'suite::shaky': 'PFP' });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info).toContain(
      'Test command exited 2; 1 test failed in this run and none blocks the gate ' +
        '(1 flaky by history, 0 quarantined). Gate passes.'
    );
    expect(t.core.calls.outputs).toMatchObject({
      'exit-code': 2,
      'flaky-count': 1,
      'deterministic-failures': 0,
    });
  });

  test('a first failure blocks, and the log does not call it flaky or quarantined', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'new-failure', outcome: 'fail' }]);
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::new-failure.',
    ]);
    expect(t.core.calls.info.join('\n')).not.toMatch(/Gate passes/);
    // Without a history file the log says why nothing can be recognised as flaky.
    expect(t.core.calls.info.join('\n')).toMatch(/this run starts with an empty history/);
  });

  test('fails on a blocking failure and names it in the report', async () => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      command: () => {
        writeResults(t.paths.result, [{ name: 'broken', outcome: 'fail' }]);
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::broken.',
    ]);
    expect(t.core.calls.outputs).toMatchObject({ 'exit-code': 1, 'deterministic-failures': 1 });
    // A failing run gets its report too.
    expectReportEmitted(t, summary);
    expect(t.core.calls.state.report).toContain('### Blocking failures');
    expect(t.core.calls.state.report).toContain('`suite::broken`');
  });

  test('fails on a blocking failure even when the command exits 0', async () => {
    // `npm test || true`, a wrapper that swallows the status or a pipeline all
    // reach the gate as exit 0 with the failure only in the result file.
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'broken', outcome: 'fail' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::broken.',
    ]);
    expect(t.core.calls.outputs).toMatchObject({ 'exit-code': 0, 'deterministic-failures': 1 });
  });

  test('fail-on-flaky fails the gate when a flaky test failed in this run', async () => {
    const t = setup({
      inputs: { 'fail-on-flaky': 'true' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'shaky', outcome: 'fail' }]);
        return 1;
      },
    });
    writeHistory(t.paths.history, { 'suite::shaky': 'PFP' });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: fail-on-flaky is set and 1 flaky or quarantined test failed in this run: ' +
        'suite::shaky.',
    ]);
  });

  test('a long list of blocking tests is cut short in the error line', async () => {
    const t = setup({
      command: () => {
        writeResults(
          t.paths.result,
          Array.from({ length: 8 }, (_, i) => ({ name: `t${i}`, outcome: 'fail' }))
        );
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 8 tests failed in this run with no evidence of flakiness: ' +
        'suite::t0, suite::t1, suite::t2, suite::t3, suite::t4 and 3 more.',
    ]);
    expect(t.core.calls.outputs['deterministic-failures']).toBe(8);
  });

  test.each([
    [5, 'suite::t0, suite::t1, suite::t2, suite::t3, suite::t4.'],
    [6, 'suite::t0, suite::t1, suite::t2, suite::t3, suite::t4 and 1 more.'],
  ])('%i blocking tests: the error line names five and counts the rest', async (count, tail) => {
    const t = setup({
      command: () => {
        writeResults(
          t.paths.result,
          Array.from({ length: count }, (_, i) => ({ name: `t${i}`, outcome: 'fail' }))
        );
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      `Gate failed: ${count} tests failed in this run with no evidence of flakiness: ${tail}`,
    ]);
  });
});

/**
 * The detection rules, end to end: a history file and a quarantine file as a
 * previous run left them, one run of the action, and what it decided and wrote.
 * The commit under test is always "abc123".
 */
describe('detection scenarios', () => {
  const HEAD = 'abc123';
  /** A further run in the same directory: the previous run's result file is gone. */
  const nextRun = (options) => {
    fs.rmSync(path.join(tmp, 'junit.xml'), { force: true });
    return setup(options);
  };
  const WINDOW = 20;
  const pass = (name) => ({ name });
  const fail = (name, message = 'boom') => ({ name, outcome: 'fail', message });
  const error = (name, message = 'boom') => ({ name, outcome: 'error', message });
  const skipped = (name) => ({ name, outcome: 'skipped' });

  const BLOCKED = /^Gate failed: \d+ tests? failed in this run with no evidence of flakiness: /;
  const FAIL_ON_FLAKY = /^Gate failed: fail-on-flaky is set and \d+ flaky or quarantined tests? /;

  const scenarios = [
    {
      name: 'regression after a long passing streak blocks',
      history: { 'suite::t': 'P'.repeat(19) },
      results: [fail('t')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::t': 'P'.repeat(19) + 'F' },
    },
    {
      name: 'regression that keeps failing keeps blocking',
      history: { 'suite::t': 'PPPPPPFFF' },
      results: [fail('t')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'a test that has always failed blocks, whatever its failure looks like',
      history: { 'suite::t': 'FFFFFF' },
      results: [error('t', 'a message never seen before 0x1234')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'fixed test: passing after a failing streak is neither flaky nor quarantined',
      history: { 'suite::t': 'FFFF' },
      results: [pass('t')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::t': 'FFFFP' },
    },
    {
      name: 'regression followed by its fix is not quarantined on the fixing run',
      history: { 'suite::t': 'PPPFF' },
      results: [pass('t')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'first failure with an empty history blocks',
      results: [pass('a'), fail('t')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::t': 'F', 'suite::a': 'P' },
    },
    {
      name: 'quarantined failing test does not block',
      history: { 'suite::t': 'FFFF' },
      quarantine: ['suite::t'],
      results: [pass('a'), fail('t')],
      exit: 1,
      fails: [],
      outputs: { flaky: 1, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::t'],
    },
    {
      name: 'a quarantined test does not excuse another failing test',
      quarantine: ['suite::q'],
      results: [fail('q'), fail('t')],
      exit: 1,
      fails: [/no evidence of flakiness: suite::t\.$/],
      outputs: { flaky: 1, blocking: 1, quarantined: 1 },
      quarantineIds: ['suite::q'],
    },
    {
      name: 'deleted test: failures recorded for a test that no longer runs are ignored',
      history: { 'suite::deleted': 'FFFF', 'suite::a': 'PPPP' },
      results: [pass('a')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::deleted': 'FFFF' },
    },
    {
      name: 'renamed test: the new id has no history, so its failure blocks',
      history: { 'suite::old-name': 'PFPF' },
      results: [fail('new-name')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'skipped test that was failing before does not block and keeps its record',
      history: { 'suite::t': 'FFF', 'suite::a': 'PPP' },
      results: [pass('a'), skipped('t')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::t': 'FFF', 'suite::a': 'PPPP' },
    },
    {
      name: 'skipped test that never ran gets no history entry',
      results: [pass('a'), skipped('t')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::t': null },
    },
    {
      name: 'skipped quarantined test stays quarantined, untouched',
      history: { 'suite::t': 'P'.repeat(WINDOW) },
      quarantine: ['suite::t'],
      results: [pass('a'), skipped('t')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::t'],
    },
    {
      name: 'same-commit re-run: failing after passing on the same sha is flaky',
      history: { 'suite::t': 'P' },
      historySha: HEAD,
      results: [fail('t')],
      exit: 1,
      fails: [],
      outputs: { flaky: 1, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::t'],
      reason: /^auto-detected flaky: passed and failed on the same commit \(abc123\)$/,
    },
    {
      name: 'same-commit re-run: failing again on the same sha is not flaky',
      history: { 'suite::t': 'F' },
      historySha: HEAD,
      results: [fail('t')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'same-commit re-run: passing after failing does not quarantine the passing test',
      history: { 'suite::t': 'F' },
      historySha: HEAD,
      results: [pass('t')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'pass/fail flips at the threshold over enough runs are flaky and quarantined',
      history: { 'suite::t': 'PFP' },
      results: [fail('t')],
      exit: 1,
      fails: [],
      outputs: { flaky: 1, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::t'],
      reason: /^auto-detected flaky: 3 pass\/fail flips in the last 4 runs$/,
    },
    {
      name: 'one flip over enough runs is below the default quarantine-threshold',
      history: { 'suite::t': 'PP' },
      results: [fail('t')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'quarantine-threshold raises the number of flips needed',
      inputs: { 'quarantine-threshold': '4' },
      history: { 'suite::t': 'PFP' },
      results: [fail('t')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'min-runs: enough flips over too few recorded runs is not evidence',
      inputs: { 'min-runs': '5' },
      history: { 'suite::t': 'PFP' },
      results: [fail('t')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'min-runs: the same flips count once that many runs are recorded',
      inputs: { 'min-runs': '5' },
      history: { 'suite::t': 'PPFP' },
      results: [fail('t')],
      exit: 1,
      fails: [],
      outputs: { flaky: 1, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::t'],
    },
    {
      name: 'duplicate id in one run, pass and fail: counted once, as failing, and not flaky',
      results: [pass('dup'), fail('dup'), pass('a')],
      exit: 1,
      fails: [/no evidence of flakiness: suite::dup\.$/],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::dup': 'F' },
      warns: /1 test id appear\(s\) more than once in the results/,
    },
    {
      name: 'more than five duplicated ids: the warning lists five and marks the cut',
      results: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'].flatMap((name) => [
        pass(name),
        pass(name),
      ]),
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      warns:
        /^7 test ids appear\(s\) more than once in the results; .*: suite::d1, suite::d2, suite::d3, suite::d4, suite::d5, \.\.\.\.$/,
    },
    {
      name: 'six duplicated ids: the warning lists five and marks the cut',
      results: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].flatMap((name) => [pass(name), pass(name)]),
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      warns:
        /^6 test ids appear\(s\) more than once in the results; .*: suite::d1, suite::d2, suite::d3, suite::d4, suite::d5, \.\.\.\.$/,
    },
    {
      name: 'five duplicated ids: the warning lists all of them, without a cut',
      results: ['d1', 'd2', 'd3', 'd4', 'd5'].flatMap((name) => [pass(name), pass(name)]),
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      warns:
        /^5 test ids appear\(s\) more than once in the results; .*: suite::d1, suite::d2, suite::d3, suite::d4, suite::d5\.$/,
    },
    {
      name: 'duplicate id in one run, failing twice: one blocking failure, one history entry',
      results: [fail('dup'), error('dup')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::dup': 'F' },
    },
    {
      name: 'duplicate id in one run, all passing: one pass',
      results: [pass('dup'), pass('dup')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      recorded: { 'suite::dup': 'P' },
    },
    {
      name: 'fail-on-flaky on a green run passes, whatever the history and quarantine hold',
      inputs: { 'fail-on-flaky': 'true' },
      history: { 'suite::t': 'PFPF', 'suite::q': 'FPFP' },
      quarantine: ['suite::q'],
      results: [pass('t'), pass('q')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::q'],
    },
    {
      name: 'fail-on-flaky fails on a flaky failure in this run',
      inputs: { 'fail-on-flaky': 'true' },
      history: { 'suite::t': 'PFP' },
      results: [fail('t')],
      exit: 1,
      fails: [FAIL_ON_FLAKY],
      outputs: { flaky: 1, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::t'],
    },
    {
      name: 'fail-on-flaky fails on a quarantined failure in this run',
      inputs: { 'fail-on-flaky': 'true' },
      quarantine: ['suite::q'],
      results: [fail('q')],
      exit: 1,
      fails: [FAIL_ON_FLAKY],
      outputs: { flaky: 1, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::q'],
    },
    {
      name: 'fail-on-flaky reports blocking and flaky failures separately',
      inputs: { 'fail-on-flaky': 'true' },
      history: { 'suite::t': 'PFP' },
      results: [fail('t'), fail('broken')],
      exit: 1,
      fails: [BLOCKED, FAIL_ON_FLAKY],
      outputs: { flaky: 1, blocking: 1, quarantined: 1 },
      quarantineIds: ['suite::t'],
    },
    {
      name: 'update-quarantine false: a flaky failure is excused but nothing is written',
      inputs: { 'update-quarantine': 'false' },
      history: { 'suite::t': 'PFP' },
      results: [fail('t')],
      exit: 1,
      fails: [],
      outputs: { flaky: 1, blocking: 0, quarantined: 0 },
      quarantineIds: null,
      reportHas: 'not added (`update-quarantine` is off)',
    },
    {
      name: 'update-quarantine false: an existing quarantine still applies and is not rewritten',
      inputs: { 'update-quarantine': 'false' },
      history: { 'suite::q': 'P'.repeat(WINDOW), 'suite::t': 'PFP' },
      quarantine: ['suite::q', 'suite::gone'],
      results: [pass('q'), fail('t')],
      exit: 1,
      fails: [],
      outputs: { flaky: 1, blocking: 0, quarantined: 2 },
      quarantineIds: ['suite::gone', 'suite::q'],
    },
    {
      name: 'automatic release: a quarantined test whose whole window passes is released',
      history: { 'suite::q': 'P'.repeat(WINDOW - 1) },
      quarantine: ['suite::q'],
      results: [pass('q')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 0 },
      quarantineIds: [],
      reportHas: '### Released from quarantine',
    },
    {
      name: 'no release while a failure is still inside the window',
      history: { 'suite::q': 'F' + 'P'.repeat(WINDOW - 2) },
      quarantine: ['suite::q'],
      results: [pass('q')],
      exit: 0,
      fails: [],
      outputs: { flaky: 0, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::q'],
    },
    {
      name: 'a released test that fails again blocks like any other test',
      history: { 'suite::q': 'P'.repeat(WINDOW) },
      results: [fail('q')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
    {
      name: 'flips that are still inside the window of 20 runs count',
      history: { 'suite::t': 'PFPF' + 'P'.repeat(WINDOW - 4) },
      results: [fail('t')],
      exit: 1,
      fails: [],
      outputs: { flaky: 1, blocking: 0, quarantined: 1 },
      quarantineIds: ['suite::t'],
    },
    {
      name: 'old outcomes age out: a failure after a full window of passes blocks',
      history: { 'suite::t': 'PFPF' + 'P'.repeat(WINDOW) },
      results: [fail('t')],
      exit: 1,
      fails: [BLOCKED],
      outputs: { flaky: 0, blocking: 1, quarantined: 0 },
      quarantineIds: null,
    },
  ];

  test.each(scenarios)('$name', async (scenario) => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      inputs: scenario.inputs,
      env: { GITHUB_STEP_SUMMARY: summary },
      command: () => {
        writeResults(t.paths.result, scenario.results);
        return scenario.exit;
      },
    });
    if (scenario.history) {
      writeHistory(t.paths.history, scenario.history, { sha: scenario.historySha });
    }
    if (scenario.quarantine) {
      saveQuarantine(t.paths.quarantine, {
        version: 1,
        quarantined: Object.fromEntries(
          scenario.quarantine.map((id) => [id, { reason: 'manual' }])
        ),
      });
    }
    const quarantineBefore = scenario.quarantine
      ? fs.readFileSync(t.paths.quarantine, 'utf8')
      : null;

    await t.go();

    expect(t.core.calls.failed).toHaveLength(scenario.fails.length);
    scenario.fails.forEach((pattern, i) => expect(t.core.calls.failed[i]).toMatch(pattern));

    expect(t.core.calls.outputs).toEqual({
      'exit-code': scenario.exit,
      'flaky-count': scenario.outputs.flaky,
      'deterministic-failures': scenario.outputs.blocking,
      'quarantined-count': scenario.outputs.quarantined,
    });

    // The quarantine file holds exactly what quarantined-count says.
    if (scenario.quarantineIds === null) {
      expect(fs.existsSync(t.paths.quarantine)).toBe(false);
    } else {
      const ids = Object.keys(readJson(t.paths.quarantine).quarantined).sort();
      expect(ids).toEqual(scenario.quarantineIds);
      expect(ids).toHaveLength(scenario.outputs.quarantined);
    }
    if (scenario.inputs && scenario.inputs['update-quarantine'] === 'false' && quarantineBefore) {
      expect(fs.readFileSync(t.paths.quarantine, 'utf8')).toBe(quarantineBefore);
    }
    if (scenario.reason) {
      const [id] = scenario.quarantineIds;
      expect(readJson(t.paths.quarantine).quarantined[id].reason).toMatch(scenario.reason);
    }

    for (const [id, pattern] of Object.entries(scenario.recorded || {})) {
      expect(recorded(t.paths.history, id)).toBe(pattern);
    }
    if (scenario.warns) expect(t.core.calls.warnings.join('\n')).toMatch(scenario.warns);

    // The report shows the same numbers as the outputs.
    const report = t.core.calls.state.report;
    expectReportEmitted(t, summary);
    expect(report).toContain(
      `| Failed, blocking (\`deterministic-failures\`) | ${scenario.outputs.blocking} |`
    );
    expect(report).toContain(
      `| Failed, flaky or quarantined (\`flaky-count\`) | ${scenario.outputs.flaky} |`
    );
    expect(report).toContain(
      `| Quarantined in total (\`quarantined-count\`) | ${scenario.outputs.quarantined} |`
    );
    if (scenario.reportHas) expect(report).toContain(scenario.reportHas);
  });

  test('a broken test blocks on every run, with varying messages and alternating failure and error', async () => {
    const runs = [
      fail('t', 'expected 1 to equal 2'),
      error('t', 'TypeError: x is undefined at 0x7fff1234'),
      fail('t', 'timeout after 500ms'),
      error('t', 'timeout after 731ms at 2026-12-22T10:30:00Z'),
      fail('t', ''),
      error('t', 'connection reset by peer (attempt 6)'),
    ];
    for (const [i, result] of runs.entries()) {
      const t = nextRun({
        command: () => {
          writeResults(t.paths.result, [pass('a'), result]);
          return 1;
        },
      });
      t.github.context.sha = `commit${i}`;
      await t.go();

      expect(t.core.calls.failed).toEqual([
        'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::t.',
      ]);
      expect(t.core.calls.outputs).toMatchObject({ 'flaky-count': 0, 'deterministic-failures': 1 });
      expect(fs.existsSync(t.paths.quarantine)).toBe(false);
    }
    const t = setup();
    expect(recorded(t.paths.history, 'suite::t')).toBe('FFFFFF');
  });

  test('a regression is reported on the run it appears in and on every run until it is fixed', async () => {
    // 6 green runs, 3 red runs, then the fix: only the red runs fail the gate,
    // and the test is never quarantined.
    const sequence = 'PPPPPPFFFP';
    const gateFailed = [];
    for (const [i, c] of [...sequence].entries()) {
      const t = nextRun({
        command: () => {
          writeResults(t.paths.result, [c === 'P' ? pass('t') : fail('t')]);
          return c === 'P' ? 0 : 1;
        },
      });
      t.github.context.sha = `commit${i}`;
      await t.go();
      gateFailed.push(t.core.calls.failed.length > 0 ? 'F' : 'P');
      expect(t.core.calls.outputs['flaky-count']).toBe(0);
      expect(t.core.calls.outputs['quarantined-count']).toBe(0);
    }
    expect(gateFailed.join('')).toBe(sequence);
  });

  test('a flaky test is quarantined, keeps passing the gate, and is released after a full passing window', async () => {
    const step = async (outcome, sha) => {
      const t = nextRun({
        command: () => {
          writeResults(t.paths.result, [outcome === 'P' ? pass('t') : fail('t')]);
          return outcome === 'P' ? 0 : 1;
        },
      });
      t.github.context.sha = sha;
      await t.go();
      return t;
    };

    // Green, then a failure and a pass on the same commit: the first failure
    // blocks (nothing is known yet), the re-run passes.
    expect((await step('P', 'c1')).core.calls.failed).toEqual([]);
    expect((await step('F', 'c2')).core.calls.failed).toHaveLength(1);
    expect((await step('P', 'c2')).core.calls.failed).toEqual([]);

    // The next failure has evidence behind it: not blocking, and quarantined.
    let t = await step('F', 'c3');
    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.outputs).toMatchObject({ 'flaky-count': 1, 'quarantined-count': 1 });
    expect(Object.keys(readJson(t.paths.quarantine).quarantined)).toEqual(['suite::t']);

    // While quarantined it can fail without blocking.
    t = await step('F', 'c4');
    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.outputs).toMatchObject({ 'flaky-count': 1, 'quarantined-count': 1 });

    // 19 passing runs: a failure is still in the window, so it stays.
    for (let i = 0; i < WINDOW - 1; i += 1) t = await step('P', `p${i}`);
    expect(t.core.calls.outputs['quarantined-count']).toBe(1);

    // The 20th passing run fills the window with passes: released.
    t = await step('P', 'p-last');
    expect(t.core.calls.outputs['quarantined-count']).toBe(0);
    expect(readJson(t.paths.quarantine).quarantined).toEqual({});
    expect(t.core.calls.info.join('\n')).toMatch(/Released 1 test from quarantine/);

    // Back under the gate: the next failure blocks again.
    t = await step('F', 'after');
    expect(t.core.calls.failed).toEqual([
      'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::t.',
    ]);
  });

  test('a quarantined test that is deleted is dropped after 50 runs without it', async () => {
    const first = setup();
    saveQuarantine(first.paths.quarantine, {
      version: 1,
      quarantined: { 'suite::deleted': { reason: 'manual', missedRuns: 48 } },
    });
    const step = async () => {
      const t = nextRun({
        command: () => {
          writeResults(t.paths.result, [pass('a')]);
          return 0;
        },
      });
      await t.go();
      return t;
    };

    let t = await step();
    expect(t.core.calls.outputs['quarantined-count']).toBe(1);
    expect(readJson(t.paths.quarantine).quarantined['suite::deleted'].missedRuns).toBe(49);
    expect(t.core.calls.info.join('\n')).not.toMatch(/Dropped \d+ test/);

    t = await step();
    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.outputs['quarantined-count']).toBe(0);
    expect(readJson(t.paths.quarantine).quarantined).toEqual({});
    expect(t.core.calls.state.report).toContain('### Dropped from quarantine');
    expect(t.core.calls.info).toContain(
      'Dropped 1 test that no longer run(s) from quarantine: suite::deleted.'
    );
  });

  test('a history file in the old format is discarded: nothing in it excuses a failure', async () => {
    const t = nextRun({
      command: () => {
        writeResults(t.paths.result, [fail('t')]);
        return 1;
      },
    });
    // Version 1 kept lifetime counters; this one would have called the test flaky.
    fs.writeFileSync(
      t.paths.history,
      JSON.stringify({
        version: 1,
        commits: { old: '2026-01-01T00:00:00.000Z' },
        tests: {
          'suite::t': {
            runs: 40,
            passes: 20,
            failures: 20,
            lastOutcome: 'pass',
            failureMessages: { boom: 20 },
          },
        },
      })
    );
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::t.',
    ]);
    expect(t.core.calls.warnings.join('\n')).toMatch(
      /has format version 1, not 2; its contents cannot be converted, so the history starts empty/
    );
    // The file is rewritten in the current format with just this run.
    expect(readJson(t.paths.history)).toEqual({
      version: 2,
      runs: 1,
      tests: { 'suite::t': { lastRun: 1, outcomes: [{ sha: 'abc123', outcome: 'fail' }] } },
    });
  });

  test.each([
    ['not JSON', '{ "version": 2, '],
    ['an array', '[]'],
  ])(
    'a history file that is %s is replaced, with a warning, and excuses nothing',
    async (_n, text) => {
      const t = nextRun({
        command: () => {
          writeResults(t.paths.result, [fail('t')]);
          return 1;
        },
      });
      fs.writeFileSync(t.paths.history, text);
      await t.go();

      expect(t.core.calls.failed).toHaveLength(1);
      expect(t.core.calls.warnings.join('\n')).toMatch(
        /History file .* (starting with an|starts) empty/
      );
      expect(readJson(t.paths.history).version).toBe(2);
    }
  );

  test('a quarantine file that cannot be used quarantines nothing', async () => {
    const t = nextRun({
      command: () => {
        writeResults(t.paths.result, [fail('t')]);
        return 1;
      },
    });
    fs.writeFileSync(t.paths.quarantine, '{"quarantined":["suite::t"]}');
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.warnings.join('\n')).toMatch(/no test is treated as quarantined/);
    expect(t.core.calls.outputs['quarantined-count']).toBe(0);
    expect(fs.readFileSync(t.paths.quarantine, 'utf8')).toBe('{"quarantined":["suite::t"]}');
  });

  describe('a quarantine file that cannot be used is never written to', () => {
    const UNUSABLE = [
      [
        'a hand edit that left a trailing comma',
        '{"version":1,"quarantined":{"suite::manual":{"reason":"hand written"},}}',
        /is not valid JSON/,
      ],
      [
        'a misspelt "quarantined" key',
        '{"version":1,"quarantine":{"suite::manual":{}}}',
        /does not have a "quarantined" object/,
      ],
      ['ids at the top level', '{"suite::manual":{}}', /does not have a "quarantined" object/],
      [
        'a list of ids',
        '{"quarantined":["suite::manual"]}',
        /does not have a "quarantined" object/,
      ],
      ['a file holding only null', 'null', /does not have a "quarantined" object/],
    ];

    test.each(UNUSABLE)(
      '%s: a flaky failure is excused by its history but not added',
      async (_name, contents, notice) => {
        const t = nextRun({
          command: () => {
            // "manual" is in the broken file: it is not quarantined, so it blocks.
            writeResults(t.paths.result, [fail('t'), fail('manual')]);
            return 1;
          },
        });
        fs.writeFileSync(t.paths.quarantine, contents);
        writeHistory(t.paths.history, { 'suite::t': 'PFP' });
        await t.go();

        expect(fs.readFileSync(t.paths.quarantine, 'utf8')).toBe(contents);
        expect(t.core.calls.warnings).toHaveLength(1);
        expect(t.core.calls.warnings[0]).toMatch(notice);
        expect(t.core.calls.warnings[0]).toMatch(
          /no test is treated as quarantined\. The file is left as it is: this run writes nothing to it\./
        );
        expect(t.core.calls.failed).toEqual([
          'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::manual.',
        ]);
        expect(t.core.calls.outputs).toMatchObject({
          'flaky-count': 1,
          'deterministic-failures': 1,
          'quarantined-count': 0,
        });
        expect(t.core.calls.info.join('\n')).not.toMatch(/Quarantined \d+ flaky/);
        const report = t.core.calls.state.report;
        expect(report).toContain(
          '| `suite::t` | 3 pass/fail flips in the last 4 runs | not added (the quarantine file could not be used and was left as it is) |'
        );
        expect(report).not.toContain('added in this run');
        expect(report).toContain('| Added to quarantine in this run | 0 |');
        expect(report).toContain('| Quarantined in total (`quarantined-count`) | 0 |');
        // The history does not depend on the quarantine file.
        expect(recorded(t.paths.history, 'suite::t')).toBe('PFPF');
      }
    );

    test('a quarantine path that cannot be read is not replaced either', async () => {
      const t = nextRun({
        inputs: { 'quarantine-file': path.join(tmp, 'quarantine-dir') },
        command: () => {
          writeResults(t.paths.result, [fail('t')]);
          return 1;
        },
      });
      // A directory where the file should be: reading fails, and so would writing.
      fs.mkdirSync(path.join(tmp, 'quarantine-dir'));
      writeHistory(t.paths.history, { 'suite::t': 'PFP' });
      await t.go();

      // Nothing was attempted, so there is no write error either.
      expect(t.core.calls.failed).toEqual([]);
      expect(t.core.calls.warnings.join('\n')).toMatch(/could not be read/);
      expect(t.core.calls.outputs).toMatchObject({ 'flaky-count': 1, 'quarantined-count': 0 });
      expect(fs.readdirSync(path.join(tmp, 'quarantine-dir'))).toEqual([]);
    });

    test('once the file is corrected the flaky test is added on the next failure', async () => {
      const step = async (contents) => {
        const t = nextRun({
          command: () => {
            writeResults(t.paths.result, [fail('t')]);
            return 1;
          },
        });
        fs.writeFileSync(t.paths.quarantine, contents);
        await t.go();
        return t;
      };
      writeHistory(setup().paths.history, { 'suite::t': 'PFP' });

      let t = await step('{"quarantined":{"suite::manual":{},}}');
      expect(t.core.calls.outputs['quarantined-count']).toBe(0);

      t = await step('{"quarantined":{"suite::manual":{}}}');
      expect(t.core.calls.warnings).toEqual([]);
      expect(Object.keys(readJson(t.paths.quarantine).quarantined).sort()).toEqual([
        'suite::manual',
        'suite::t',
      ]);
      expect(t.core.calls.outputs['quarantined-count']).toBe(2);
    });
  });

  describe('commit recorded for a run', () => {
    // Pass, then fail, with the same run SHA both times.
    const passThenFail = async (context) => {
      const runs = [];
      for (const outcome of ['P', 'F']) {
        const t = nextRun({
          command: () => {
            writeResults(t.paths.result, [outcome === 'P' ? pass('t') : fail('t')]);
            return outcome === 'P' ? 0 : 1;
          },
        });
        Object.assign(t.github.context, context);
        await t.go();
        runs.push(t);
      }
      return runs[1];
    };

    test.each(['push', 'pull_request', 'merge_group', 'workflow_dispatch', 'schedule'])(
      'on "%s" the run SHA is the tested commit: a re-run with another outcome is flaky',
      async (eventName) => {
        const t = await passThenFail({ sha: 'aaaa', eventName });

        expect(t.core.calls.failed).toEqual([]);
        expect(t.core.calls.outputs).toMatchObject({
          'flaky-count': 1,
          'deterministic-failures': 0,
          'quarantined-count': 1,
        });
        expect(readJson(t.paths.history).tests['suite::t'].outcomes).toEqual([
          { sha: 'aaaa', outcome: 'pass' },
          { sha: 'aaaa', outcome: 'fail' },
        ]);
      }
    );

    test.each([
      'pull_request_target',
      'workflow_run',
      'issue_comment',
      'pull_request_review',
      'repository_dispatch',
      'some_future_event',
      undefined,
    ])(
      'on "%s" the run SHA is not the tested commit: a pass and a failure under it are not evidence',
      async (eventName) => {
        // Two pull requests served by one default-branch SHA: the first passes,
        // the second breaks the test. That is a regression, not a flaky test.
        const t = await passThenFail({
          sha: 'aaaa',
          eventName,
          payload: { pull_request: { head: { sha: 'bbbb' } } },
        });

        expect(t.core.calls.failed).toEqual([
          'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::t.',
        ]);
        expect(t.core.calls.outputs).toMatchObject({
          'flaky-count': 0,
          'deterministic-failures': 1,
          'quarantined-count': 0,
        });
        expect(fs.existsSync(t.paths.quarantine)).toBe(false);
        expect(readJson(t.paths.history).tests['suite::t'].outcomes).toEqual([
          { sha: null, outcome: 'pass' },
          { sha: null, outcome: 'fail' },
        ]);
        expect(t.core.calls.info.join('\n')).toMatch(
          /does not identify the code under test: its outcomes are recorded without a commit/
        );
      }
    );

    test('flips still count on such an event', async () => {
      const t = nextRun({
        command: () => {
          writeResults(t.paths.result, [fail('t')]);
          return 1;
        },
      });
      t.github.context.eventName = 'pull_request_target';
      writeHistory(t.paths.history, { 'suite::t': 'PFP' });
      await t.go();

      expect(t.core.calls.failed).toEqual([]);
      expect(t.core.calls.outputs['flaky-count']).toBe(1);
    });
  });

  test('without a known commit, runs are never matched as the same commit', async () => {
    const step = async (outcome) => {
      const t = nextRun({
        command: () => {
          writeResults(t.paths.result, [outcome === 'P' ? pass('t') : fail('t')]);
          return outcome === 'P' ? 0 : 1;
        },
      });
      t.github.context.sha = '';
      await t.go();
      return t;
    };
    await step('P');
    const t = await step('F');

    expect(t.core.calls.failed).toHaveLength(1);
    expect(readJson(t.paths.history).tests['suite::t'].outcomes).toEqual([
      { sha: null, outcome: 'pass' },
      { sha: null, outcome: 'fail' },
    ]);
    // The event is "push": its SHA would name the tested code, there just is
    // none. The note about events whose SHA does not is not for this run.
    expect(t.core.calls.info.join('\n')).not.toMatch(/does not identify the code under test/);
  });

  test('a test added to the quarantine is stamped with the time the command started, from the injected clock', async () => {
    const STARTED_AT = Date.UTC(2026, 0, 15, 12, 0, 0);
    const t = nextRun({
      now: () => STARTED_AT,
      command: () => {
        writeResults(t.paths.result, [fail('t')]);
        return 1;
      },
    });
    writeHistory(t.paths.history, { 'suite::t': 'PFP' });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(readJson(t.paths.quarantine).quarantined['suite::t'].addedAt).toBe(
      new Date(STARTED_AT).toISOString()
    );
  });

  test('a failed quarantine write fails the step and reports nothing as quarantined', async () => {
    const t = nextRun({
      inputs: { 'quarantine-file': path.join(tmp, 'blocker', 'quarantine.json') },
      command: () => {
        writeResults(t.paths.result, [fail('t')]);
        return 1;
      },
    });
    // A file where the directory should be makes the write fail.
    fs.writeFileSync(path.join(tmp, 'blocker'), 'x');
    writeHistory(t.paths.history, { 'suite::t': 'PFP' });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Could not write quarantine file /);
    expect(t.core.calls.outputs).toMatchObject({ 'flaky-count': 1, 'quarantined-count': 0 });
    expect(t.core.calls.state.report).toContain('not added (the quarantine file was not written)');
    expect(t.core.calls.state.report).toContain('| Added to quarantine in this run | 0 |');
    // The history write is independent of the quarantine write.
    expect(recorded(t.paths.history, 'suite::t')).toBe('PFPF');
  });
});

describe('min-runs and quarantine-threshold inputs', () => {
  test.each([
    ['min-runs', '0'],
    ['min-runs', '-1'],
    ['min-runs', '2.5'],
    ['min-runs', 'three'],
    ['quarantine-threshold', '0'],
    ['quarantine-threshold', '-2'],
    ['quarantine-threshold', '1e2'],
    ['quarantine-threshold', 'NaN'],
  ])('%s "%s" is rejected before the command runs', async (name, value) => {
    const t = setup({ inputs: { [name]: value } });
    saveQuarantine(t.paths.quarantine, ONE_QUARANTINED);
    await t.go();

    expect(t.spawn.calls).toHaveLength(0);
    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(`"${name}"`);
    expect(t.core.calls.failed[0]).toContain(`"${value}"`);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['quarantined-count']).toBe(1);
  });

  test('empty values fall back to the defaults (3 runs, 2 flips)', async () => {
    const t = setup({
      inputs: { 'min-runs': '', 'quarantine-threshold': '  ' },
      command: () => {
        writeResults(t.paths.result, [{ name: 't', outcome: 'fail' }]);
        return 1;
      },
    });
    writeHistory(t.paths.history, { 'suite::t': 'FP' });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.outputs['flaky-count']).toBe(1);
  });

  test('a min-runs larger than the history window is called out', async () => {
    const t = setup({
      inputs: { 'min-runs': '21' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.warnings.join('\n')).toMatch(/min-runs is 21, but only the last 20 runs/);
  });

  test('a quarantine-threshold no window can reach is called out', async () => {
    const t = setup({
      inputs: { 'quarantine-threshold': '20' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.warnings).toEqual([
      'quarantine-threshold is 20, but only the last 20 runs of a test are kept, which hold at most ' +
        '19 pass/fail flips: no test can be classed as flaky by its pass/fail flips. Use a value of ' +
        'at most 19.',
    ]);
  });

  test('both limits are called out when both are exceeded', async () => {
    const t = setup({
      inputs: { 'min-runs': '21', 'quarantine-threshold': '25' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.warnings).toHaveLength(2);
    expect(t.core.calls.warnings[0]).toMatch(/^min-runs is 21, /);
    expect(t.core.calls.warnings[1]).toMatch(/^quarantine-threshold is 25, /);
  });

  test('the largest values the window can satisfy are accepted without a warning and still work', async () => {
    const t = setup({
      inputs: { 'min-runs': '20', 'quarantine-threshold': '19' },
      command: () => {
        writeResults(t.paths.result, [{ name: 't', outcome: 'fail' }]);
        return 1;
      },
    });
    // 19 alternating outcomes ending in a pass; this run's failure is the 19th flip.
    writeHistory(t.paths.history, { 'suite::t': 'PF'.repeat(9) + 'P' });
    await t.go();

    expect(t.core.calls.warnings).toEqual([]);
    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.outputs['flaky-count']).toBe(1);
  });
});

describe('missing result file', () => {
  test('an explicit result-file that does not exist is a clear failure with outputs set', async () => {
    const t = setup({ command: () => 1 });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(`Result file "${t.paths.result}" does not exist`);
    expect(t.core.calls.failed[0]).toContain('test command exited 1');
    expect(t.core.calls.failed[0]).not.toMatch(/ENOENT/);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(1);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('fails even when the command exited 0', async () => {
    const t = setup({ command: () => 0 });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.outputs['exit-code']).toBe(0);
  });

  test('auto-detection finding nothing is a clear failure with outputs set', async () => {
    const t = setup({ inputs: { 'result-file': '' }, command: () => 0 });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^No JUnit XML result file found in /);
    expect(t.core.calls.failed[0]).toContain('Set the "result-file" input.');
    expectAllOutputsSet(t.core);
  });

  test('a directory at the result-file path is reported as a directory, not as missing', async () => {
    const reports = path.join(tmp, 'reports');
    const t = setup({
      inputs: { 'result-file': reports },
      command: () => {
        writeResults(path.join(reports, 'junit.xml'), [{ name: 'a' }]);
        return 0;
      },
    });
    fs.mkdirSync(reports);
    await t.go();

    expect(t.core.calls.failed).toEqual([
      `Result file "${reports}" is a directory, not a file (test command exited 0). ` +
        'Set "result-file" to the JUnit XML file the command writes.',
    ]);
    expect(t.core.calls.failed[0]).not.toContain('does not exist');
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(0);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('a directory created by the command at the result-file path is reported as a directory', async () => {
    const t = setup({
      command: () => {
        fs.mkdirSync(t.paths.result);
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(
      `Result file "${t.paths.result}" is a directory, not a file (test command exited 1).`
    );
  });

  test('quarantined-count still reports the existing quarantine', async () => {
    const t = setup({ command: () => 1 });
    saveQuarantine(t.paths.quarantine, ONE_QUARANTINED);
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain('does not exist');
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['quarantined-count']).toBe(1);
  });
});

describe('stale result file', () => {
  test.each([0, 1])(
    'a file the command did not rewrite is rejected (command exit %i)',
    async (exitCode) => {
      const t = setup({ command: () => exitCode });
      writeResults(t.paths.result, [{ name: 'a' }, { name: 'b' }]);
      await t.go();

      expect(t.core.calls.failed).toHaveLength(1);
      expect(t.core.calls.failed[0]).toContain(`Result file "${t.paths.result}" is stale`);
      expectAllOutputsSet(t.core);
      expect(t.core.calls.outputs['exit-code']).toBe(exitCode);
      // The stale results must not be recorded as a new run.
      expect(fs.existsSync(t.paths.history)).toBe(false);
    }
  );

  test('quarantined-count still reports the existing quarantine', async () => {
    const t = setup({ command: () => 0 });
    writeResults(t.paths.result, [{ name: 'a' }]);
    saveQuarantine(t.paths.quarantine, ONE_QUARANTINED);
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/is stale/);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['quarantined-count']).toBe(1);
  });

  test('a file created during the run but dated before it is rejected', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        age(t.paths.result);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/is stale/);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  describe('modification time boundary, with an injected clock', () => {
    const STARTED_AT = Date.UTC(2026, 0, 15, 12, 0, 0);

    /** A run whose command writes a new result file dated `offsetMs` from the start. */
    function runWithFileDated(offsetMs) {
      const now = jest.fn(() => STARTED_AT);
      const t = setup({
        now,
        command: () => {
          writeResults(t.paths.result, [{ name: 'a' }]);
          const mtime = new Date(STARTED_AT + offsetMs);
          fs.utimesSync(t.paths.result, mtime, mtime);
          return 0;
        },
      });
      return { t, now };
    }

    test.each([-1000, 0, 1000])(
      'a new file dated %i ms from the command start is accepted',
      async (offsetMs) => {
        const { t, now } = runWithFileDated(offsetMs);
        await t.go();

        expect(now).toHaveBeenCalledTimes(1);
        expect(t.core.calls.failed).toEqual([]);
        expect(Object.keys(readJson(t.paths.history).tests)).toEqual(['suite::a']);
      }
    );

    test('the start time is read before the command runs, not after it', async () => {
      // The clock advances a minute while the command runs. The file is dated
      // just after the start, so it is fresh only against the earlier reading.
      let clock = STARTED_AT;
      const t = setup({
        now: () => clock,
        command: () => {
          writeResults(t.paths.result, [{ name: 'a' }]);
          const mtime = new Date(STARTED_AT + 1000);
          fs.utimesSync(t.paths.result, mtime, mtime);
          clock = STARTED_AT + 60000;
          return 0;
        },
      });
      await t.go();

      expect(t.core.calls.failed).toEqual([]);
      expect(Object.keys(readJson(t.paths.history).tests)).toEqual(['suite::a']);
    });

    test.each([-3000, -60000])(
      'a new file dated %i ms from the command start is rejected as stale',
      async (offsetMs) => {
        const { t } = runWithFileDated(offsetMs);
        await t.go();

        expect(t.core.calls.failed).toHaveLength(1);
        expect(t.core.calls.failed[0]).toContain(`Result file "${t.paths.result}" is stale`);
        expect(t.core.calls.failed[0]).toContain(
          `last modified ${new Date(STARTED_AT + offsetMs).toISOString()}, ` +
            `command started ${new Date(STARTED_AT).toISOString()} and exited 0`
        );
        expectAllOutputsSet(t.core);
        expect(t.core.calls.outputs['exit-code']).toBe(0);
        expect(fs.existsSync(t.paths.history)).toBe(false);
      }
    );
  });

  test('a pre-existing file rewritten by the command is accepted', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    writeResults(t.paths.result, [{ name: 'old' }]);
    age(t.paths.result);
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(Object.keys(readJson(t.paths.history).tests)).toEqual(['suite::a']);
  });

  describe('a pre-existing file rewritten by the command, with explicit times', () => {
    const STARTED_AT = Date.UTC(2026, 0, 15, 12, 0, 0);

    function setTime(file, ms) {
      const time = new Date(ms);
      fs.utimesSync(file, time, time);
    }

    test('a rewrite of the same size with a newer modification time is accepted', async () => {
      const cases = [{ name: 'a' }, { name: 'b' }];
      const t = setup({
        now: () => STARTED_AT,
        command: () => {
          writeResults(t.paths.result, cases);
          setTime(t.paths.result, STARTED_AT + 1000);
          return 0;
        },
      });
      writeResults(t.paths.result, cases);
      setTime(t.paths.result, STARTED_AT - 60 * 60 * 1000);
      const sizeBefore = fs.statSync(t.paths.result).size;
      await t.go();

      expect(fs.statSync(t.paths.result).size).toBe(sizeBefore);
      expect(t.core.calls.failed).toEqual([]);
      expect(Object.keys(readJson(t.paths.history).tests).sort()).toEqual(['suite::a', 'suite::b']);
      expect(recorded(t.paths.history, 'suite::a')).toBe('P');
    });

    test('a rewrite of a different size with the same modification time is accepted', async () => {
      const t = setup({
        now: () => STARTED_AT,
        command: () => {
          writeResults(t.paths.result, [{ name: 'a' }]);
          setTime(t.paths.result, STARTED_AT);
          return 0;
        },
      });
      writeResults(t.paths.result, [{ name: 'a-much-longer-name' }]);
      setTime(t.paths.result, STARTED_AT);
      const sizeBefore = fs.statSync(t.paths.result).size;
      await t.go();

      expect(fs.statSync(t.paths.result).size).not.toBe(sizeBefore);
      expect(t.core.calls.failed).toEqual([]);
      expect(Object.keys(readJson(t.paths.history).tests)).toEqual(['suite::a']);
    });
  });

  test('auto-detection skips a stale candidate in favour of a fresh one', async () => {
    const fresh = path.join(tmp, 'results.xml');
    const t = setup({
      inputs: { 'result-file': '' },
      command: () => {
        writeResults(fresh, [{ name: 'fresh' }]);
        return 0;
      },
    });
    writeResults(path.join(tmp, 'junit.xml'), [{ name: 'stale' }]);
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(Object.keys(readJson(t.paths.history).tests)).toEqual(['suite::fresh']);
  });

  test('auto-detection with only stale candidates is rejected', async () => {
    const t = setup({ inputs: { 'result-file': '' }, command: () => 1 });
    writeResults(path.join(tmp, 'surefire-reports', 'TEST-suite.xml'), [{ name: 'stale' }]);
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/TEST-suite\.xml" is stale/);
  });
});

describe('unreadable result file', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a fresh result file that cannot be read is a named failure with outputs set', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
        return 5;
      },
    });
    const realRead = fs.readFileSync;
    jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
      if (file === t.paths.result) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), {
          code: 'EACCES',
        });
      }
      return realRead(file, ...rest);
    });
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toBe(
      `Could not read result file "${t.paths.result}": ` +
        `EACCES: permission denied, open '${t.paths.result}'`
    );
    expect(t.core.calls.failed[0]).not.toMatch(/^flaky-gate failed/);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs).toEqual({
      'exit-code': 5,
      'flaky-count': 0,
      'deterministic-failures': 0,
      'quarantined-count': 0,
    });
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });
});

describe('result file location that cannot be inspected', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function eacces(syscall, file) {
    return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${file}'`), {
      code: 'EACCES',
    });
  }

  function enotdir(syscall, file) {
    return Object.assign(new Error(`ENOTDIR: not a directory, ${syscall} '${file}'`), {
      code: 'ENOTDIR',
    });
  }

  /**
   * Make fs.statSync / fs.readdirSync fail with `makeError` for everything
   * inside `dirs` (one directory, or a list of them).
   */
  function failAccessTo(dirs, makeError) {
    const list = [].concat(dirs);
    const inside = (file) =>
      list.some((dir) => String(file) === dir || String(file).startsWith(dir + path.sep));
    const realStat = fs.statSync;
    const realReaddir = fs.readdirSync;
    jest.spyOn(fs, 'statSync').mockImplementation((file, ...rest) => {
      if (inside(file)) throw makeError('stat', file);
      return realStat(file, ...rest);
    });
    jest.spyOn(fs, 'readdirSync').mockImplementation((file, ...rest) => {
      if (inside(file)) throw makeError('scandir', file);
      return realReaddir(file, ...rest);
    });
  }

  /** Make fs.statSync / fs.readdirSync fail with EACCES for everything inside `dirs`. */
  function denyAccessTo(dirs) {
    failAccessTo(dirs, eacces);
  }

  test('an explicit result-file that cannot be stat-ed reports the error, not "does not exist"', async () => {
    const reports = path.join(tmp, 'reports');
    const result = path.join(reports, 'junit.xml');
    const t = setup({
      inputs: { 'result-file': result },
      command: () => {
        writeResults(result, [{ name: 'a', outcome: 'fail' }]);
        return 5;
      },
    });
    denyAccessTo(reports);
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed).toEqual([
      `Could not read result file "${result}" (test command exited 5): ` +
        `EACCES: permission denied, stat '${result}'`,
    ]);
    expect(t.core.calls.failed[0]).not.toContain('does not exist');
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs).toEqual({
      'exit-code': 5,
      'flaky-count': 0,
      'deterministic-failures': 0,
      'quarantined-count': 0,
    });
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('auto-detection reports a candidate file that cannot be stat-ed', async () => {
    const results = path.join(tmp, 'test-results');
    const t = setup({
      inputs: { 'result-file': '' },
      command: () => {
        writeResults(path.join(results, 'junit.xml'), [{ name: 'a' }]);
        return 0;
      },
    });
    denyAccessTo(results);
    await t.go();
    jest.restoreAllMocks();

    const file = path.join(results, 'junit.xml');
    expect(t.core.calls.failed).toEqual([
      `Could not read result file "${file}" (test command exited 0): ` +
        `EACCES: permission denied, stat '${file}'`,
    ]);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(0);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('auto-detection reports a report directory that cannot be listed', async () => {
    const surefire = path.join(tmp, 'surefire-reports');
    const t = setup({
      inputs: { 'result-file': '' },
      command: () => {
        writeResults(path.join(surefire, 'TEST-a.xml'), [{ name: 'a' }]);
        return 0;
      },
    });
    denyAccessTo(surefire);
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed).toEqual([
      `Could not read result directory "${surefire}" (test command exited 0): ` +
        `EACCES: permission denied, scandir '${surefire}'`,
    ]);
    expect(t.core.calls.failed[0]).not.toMatch(/No JUnit XML result file found/);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(0);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('a signal-killed command is not given an exit code in the message', async () => {
    const t = setup({ command: () => null });
    denyAccessTo(t.paths.result);
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(
      /^Could not read result file ".*" \(test command was terminated by a signal without an exit code\): EACCES/
    );
    expectNoInventedExitCode(t.core);
  });

  test('an unreadable location does not hide a fresh result file found elsewhere', async () => {
    const surefire = path.join(tmp, 'surefire-reports');
    fs.mkdirSync(surefire);
    const t = setup({
      inputs: { 'result-file': '' },
      command: () => {
        writeResults(path.join(tmp, 'results.xml'), [{ name: 'a' }]);
        return 0;
      },
    });
    denyAccessTo(surefire);
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info).toContain(`Parsed 1 tests from ${path.join(tmp, 'results.xml')}`);
    expect(fs.existsSync(t.paths.history)).toBe(true);
    // The location that was skipped is named in the log.
    expect(t.core.calls.warnings).toEqual([
      `Could not read result directory "${surefire}": ` +
        `EACCES: permission denied, scandir '${surefire}'. Results there, if any, are not part ` +
        `of this gate; it uses "${path.join(tmp, 'results.xml')}".`,
    ]);
  });

  test('no warning about skipped locations when every location could be inspected', async () => {
    const t = setup({
      inputs: { 'result-file': '' },
      command: () => {
        writeResults(path.join(tmp, 'results.xml'), [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.warnings).toEqual([]);
  });

  test('a stale file elsewhere does not hide a location that cannot be inspected', async () => {
    const stale = path.join(tmp, 'junit.xml');
    const surefire = path.join(tmp, 'surefire-reports');
    writeResults(stale, [{ name: 'a' }]);
    const t = setup({
      inputs: { 'result-file': '' },
      command: () => {
        writeResults(path.join(surefire, 'TEST-a.xml'), [{ name: 'a', outcome: 'fail' }]);
        return 1;
      },
    });
    denyAccessTo(surefire);
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(`Result file "${stale}" is stale`);
    expect(t.core.calls.failed[0]).toMatch(
      /Refusing to gate on results from an earlier run\. The results of this run may be elsewhere: /
    );
    expect(
      t.core.calls.failed[0].endsWith(
        `could not read result directory "${surefire}": ` +
          `EACCES: permission denied, scandir '${surefire}'.`
      )
    ).toBe(true);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(1);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('a stale file with every location inspected says nothing about other locations', async () => {
    const stale = path.join(tmp, 'junit.xml');
    writeResults(stale, [{ name: 'a' }]);
    const t = setup({ inputs: { 'result-file': '' }, command: () => 1 });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(
      t.core.calls.failed[0].endsWith('Refusing to gate on results from an earlier run.')
    ).toBe(true);
  });

  test('every location that cannot be inspected is named, not only the first', async () => {
    const results = path.join(tmp, 'test-results');
    const surefire = path.join(tmp, 'surefire-reports');
    const t = setup({ inputs: { 'result-file': '' }, command: () => 0 });
    denyAccessTo([results, surefire]);
    await t.go();
    jest.restoreAllMocks();

    const file = path.join(results, 'junit.xml');
    expect(t.core.calls.failed).toEqual([
      `Could not read result directory "${surefire}" (test command exited 0): ` +
        `EACCES: permission denied, scandir '${surefire}'. ` +
        `Also could not read result file "${file}": EACCES: permission denied, stat '${file}'`,
    ]);
  });

  test('a stale file names every location that cannot be inspected, not only the first', async () => {
    const stale = path.join(tmp, 'junit.xml');
    const results = path.join(tmp, 'test-results');
    const surefire = path.join(tmp, 'surefire-reports');
    writeResults(stale, [{ name: 'a' }]);
    const t = setup({ inputs: { 'result-file': '' }, command: () => 1 });
    denyAccessTo([results, surefire]);
    await t.go();
    jest.restoreAllMocks();

    const file = path.join(results, 'junit.xml');
    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(`Result file "${stale}" is stale`);
    expect(
      t.core.calls.failed[0].endsWith(
        'Refusing to gate on results from an earlier run. ' +
          'The results of this run may be elsewhere: ' +
          `could not read result directory "${surefire}": ` +
          `EACCES: permission denied, scandir '${surefire}'; ` +
          `could not read result file "${file}": EACCES: permission denied, stat '${file}'.`
      )
    ).toBe(true);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(1);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('a fresh file warns about every location that cannot be inspected, not only the first', async () => {
    const fresh = path.join(tmp, 'results.xml');
    const results = path.join(tmp, 'test-results');
    const surefire = path.join(tmp, 'surefire-reports');
    const t = setup({
      inputs: { 'result-file': '' },
      command: () => {
        writeResults(fresh, [{ name: 'a' }]);
        return 0;
      },
    });
    denyAccessTo([results, surefire]);
    await t.go();
    jest.restoreAllMocks();

    const file = path.join(results, 'junit.xml');
    const tail = `. Results there, if any, are not part of this gate; it uses "${fresh}".`;
    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info).toContain(`Parsed 1 tests from ${fresh}`);
    expect(t.core.calls.warnings).toEqual([
      `Could not read result directory "${surefire}": ` +
        `EACCES: permission denied, scandir '${surefire}'` +
        tail,
      `Could not read result file "${file}": EACCES: permission denied, stat '${file}'` + tail,
    ]);
    expect(t.core.calls.outputs['exit-code']).toBe(0);
    expect(fs.existsSync(t.paths.history)).toBe(true);
  });

  test('a path that is unreadable only before the command runs is simply not snapshotted', async () => {
    const t = setup({
      command: () => {
        jest.restoreAllMocks();
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    denyAccessTo(t.paths.result);
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.outputs['exit-code']).toBe(0);
  });

  // A path below a regular file is absent, not unreadable. POSIX reports that as
  // ENOTDIR; Windows reports ENOENT, so the code is injected rather than staged.
  test('an explicit result-file below a regular file (ENOTDIR) is reported as missing', async () => {
    const result = path.join(tmp, 'build', 'junit.xml');
    const t = setup({ inputs: { 'result-file': result }, command: () => 5 });
    failAccessTo(result, enotdir);
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(`Result file "${result}" does not exist`);
    expect(t.core.calls.failed[0]).not.toMatch(/^Could not read result/);
    expect(t.core.calls.failed[0]).not.toContain('ENOTDIR');
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(5);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('an auto-detect location below a regular file (ENOTDIR) is reported as not found', async () => {
    const t = setup({ inputs: { 'result-file': '' }, command: () => 0 });
    failAccessTo(path.join(tmp, 'test-results', 'junit.xml'), enotdir);
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^No JUnit XML result file found in /);
    expect(t.core.calls.failed[0]).not.toContain('ENOTDIR');
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(0);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });
});

describe('resultFileCandidates', () => {
  test('returns only the configured file when result-file is set, resolved against the workspace', () => {
    const workdir = path.join(tmp, 'pkg');
    expect(resultFileCandidates({ resultFile: 'out/r.xml', workdir, workspace: tmp })).toEqual([
      path.join(tmp, 'out', 'r.xml'),
    ]);
  });

  test('an absolute result-file is returned as written', () => {
    const file = path.join(tmp, 'elsewhere', 'r.xml');
    expect(
      resultFileCandidates({ resultFile: file, workdir: tmp, workspace: path.join(tmp, 'ws') })
    ).toEqual([file]);
  });

  test('lists the auto-detect locations, expanding surefire reports', () => {
    const surefire = path.join(tmp, 'surefire-reports');
    fs.mkdirSync(surefire);
    fs.writeFileSync(path.join(surefire, 'TEST-b.xml'), '');
    fs.writeFileSync(path.join(surefire, 'TEST-a.xml'), '');
    fs.writeFileSync(path.join(surefire, 'notes.txt'), '');
    // Neither of these is a surefire report: the pattern is anchored at both ends.
    fs.writeFileSync(path.join(surefire, 'old-TEST-a.xml'), '');
    fs.writeFileSync(path.join(surefire, 'TEST-a.xml.bak'), '');
    // Nor is this one: the dot in the pattern is a literal dot, not "any character".
    fs.writeFileSync(path.join(surefire, 'TEST-a-xml'), '');

    expect(resultFileCandidates({ resultFile: '', workdir: tmp })).toEqual([
      path.join(tmp, 'junit.xml'),
      path.join(tmp, 'test-results', 'junit.xml'),
      path.join(tmp, 'results.xml'),
      path.join(surefire, 'TEST-a.xml'),
      path.join(surefire, 'TEST-b.xml'),
    ]);
  });
});

describe('result-format', () => {
  test('junit is the only supported format', () => {
    expect(SUPPORTED_FORMATS).toEqual(['junit']);
  });

  test.each(['tap', 'junit-xml', 'constructor', '__proto__'])(
    'rejects %j before running the command',
    async (format) => {
      const t = setup({
        inputs: { 'result-format': format },
        command: () => {
          writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
          return 1;
        },
      });
      await t.go();

      expect(t.spawn.calls).toEqual([]);
      expect(t.core.calls.failed).toEqual([
        `Unsupported result-format "${format}". Supported values: junit.`,
      ]);
      expectAllOutputsSet(t.core);
      expect(t.core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
    }
  );

  test('quarantined-count still reports the existing quarantine', async () => {
    const t = setup({ inputs: { 'result-format': 'tap' }, command: () => 0 });
    saveQuarantine(t.paths.quarantine, ONE_QUARANTINED);
    await t.go();

    expect(t.spawn.calls).toEqual([]);
    expect(t.core.calls.failed).toEqual([
      'Unsupported result-format "tap". Supported values: junit.',
    ]);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['quarantined-count']).toBe(1);
  });

  test('accepts JUnit in any letter case', async () => {
    const t = setup({
      inputs: { 'result-format': 'JUnit' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
  });

  test('action.yml and README advertise only supported formats', () => {
    const actionYml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
    const description = actionYml.match(/^ {2}result-format:\n {4}description: (.*)$/m)[1];
    expect(description).toContain('junit');
    expect(description).not.toMatch(/\btap\b/i);

    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const row = readme.split('\n').find((line) => line.startsWith('| `result-format`'));
    expect(row).toContain('`junit`');
    expect(row).not.toMatch(/\btap\b/i);
  });
});

describe('shell', () => {
  test('uses bash with errexit and pipefail when bash is on PATH', () => {
    const shell = resolveShell('npm run build && npm test | tee log', {
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      exists: (file) => file === '/usr/bin/bash',
    });
    expect(shell).toEqual({
      name: 'bash',
      file: 'bash',
      args: [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        'npm run build && npm test | tee log',
      ],
      options: {},
    });
  });

  test('falls back to sh when bash is not installed', () => {
    const shell = resolveShell('make test', {
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      exists: () => false,
    });
    expect(shell).toEqual({ name: 'sh', file: 'sh', args: ['-e', '-c', 'make test'], options: {} });
  });

  test('falls back to sh when PATH is not set', () => {
    expect(resolveShell('make test', { platform: 'darwin', env: {} }).name).toBe('sh');
  });

  test('uses cmd.exe from ComSpec on Windows and passes the command verbatim', () => {
    const shell = resolveShell('npm run build && npm test', {
      platform: 'win32',
      env: { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
    });
    expect(shell).toEqual({
      name: 'cmd',
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/D', '/S', '/C', '"npm run build && npm test"'],
      options: { windowsVerbatimArguments: true, argv0: 'C:\\Windows\\System32\\cmd.exe' },
    });
  });

  test('defaults to cmd.exe when ComSpec is not set', () => {
    expect(resolveShell('x', { platform: 'win32', env: {} }).file).toBe('cmd.exe');
  });

  const MULTI_LINE = 'npm run build\nnpm test\nexit 7';

  test.each([
    ['LF', 'npm run build\nnpm test', 2],
    ['CRLF', 'npm run build\r\nnpm test\r\nexit /b 7', 3],
    ['CR', 'npm run build\rnpm test', 2],
  ])('rejects a multi-line command on Windows (%s line breaks)', (_name, command, lines) => {
    const resolve = () => resolveShell(command, { platform: 'win32', env: {} });
    expect(resolve).toThrow(/^Multi-line "command" values are not supported on Windows/);
    expect(resolve).toThrow(`run only the first of the ${lines} lines`);
  });

  test('a multi-line command reaches bash as a single intact -c argument', () => {
    const shell = resolveShell(MULTI_LINE, {
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      exists: () => true,
    });
    expect(shell.name).toBe('bash');
    expect(shell.args).toEqual(['--noprofile', '--norc', '-eo', 'pipefail', '-c', MULTI_LINE]);
  });

  test('a multi-line command reaches sh as a single intact -c argument', () => {
    const shell = resolveShell(MULTI_LINE, { platform: 'linux', env: {}, exists: () => false });
    expect(shell.args).toEqual(['-e', '-c', MULTI_LINE]);
  });

  test('a multi-line command is run in full by the shell on Linux', async () => {
    const t = setup({
      inputs: { command: MULTI_LINE },
      env: { PATH: '/nonexistent-flaky-gate-bin' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.spawn.calls).toHaveLength(1);
    expect(t.spawn.calls[0].args).toEqual(['-e', '-c', MULTI_LINE]);
  });

  test('a multi-line command on Windows fails the step without running anything', async () => {
    const t = setup({
      inputs: { command: MULTI_LINE },
      platform: 'win32',
      command: () => {
        // What cmd.exe would do: run the first line only and report success.
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.spawn.calls).toEqual([]);
    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(
      /^Multi-line "command" values are not supported on Windows: cmd\.exe would run only the first of the 3 lines/
    );
    expect(t.core.calls.failed[0]).not.toMatch(/^flaky-gate failed/);
    expect(t.core.calls.info.join('\n')).not.toMatch(/gate passes/i);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(NO_EXIT_CODE);
    expect(fs.existsSync(t.paths.result)).toBe(false);
    expect(fs.existsSync(t.paths.history)).toBe(false);
  });

  test('the whole command string is handed to the shell as one argument', async () => {
    const command = 'FOO=1 npm test && echo done | cat > out.txt';
    const t = setup({
      inputs: { command },
      env: { PATH: '/nonexistent-flaky-gate-bin' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    const { file, args } = t.spawn.calls[0];
    expect(file).toBe('sh');
    expect(args).toEqual(['-e', '-c', command]);
    expect(t.core.calls.info[0]).toBe(`Running: ${command} (workdir: ${tmp}, shell: sh)`);
  });

  test('a shell path containing spaces is started as is and quoted on its command line', async () => {
    const t = setup({
      platform: 'win32',
      env: { ComSpec: 'C:\\Program Files\\shell\\cmd.exe' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    const { file, args, options } = t.spawn.calls[0];
    expect(file).toBe('C:\\Program Files\\shell\\cmd.exe');
    expect(args).toEqual(['/D', '/S', '/C', '"run-tests --all"']);
    expect(options.windowsVerbatimArguments).toBe(true);
    expect(options.argv0).toBe('"C:\\Program Files\\shell\\cmd.exe"');
  });
});

describe('github-token', () => {
  test('childEnv removes the token input whatever its case and keeps the rest', () => {
    const env = {
      PATH: '/usr/bin',
      'INPUT_GITHUB-TOKEN': 'ghp_secret',
      'input_github-token': 'ghp_secret',
      INPUT_COMMAND: 'npm test',
      GITHUB_TOKEN: 'workflow-provided',
    };
    expect(childEnv(env)).toEqual({
      PATH: '/usr/bin',
      INPUT_COMMAND: 'npm test',
      GITHUB_TOKEN: 'workflow-provided',
    });
    expect(env).toHaveProperty('INPUT_GITHUB-TOKEN');
  });

  test('the command does not receive the token and the token is masked', async () => {
    const t = setup({
      inputs: { 'github-token': 'ghp_secret' },
      env: { 'INPUT_GITHUB-TOKEN': 'ghp_secret', KEEP_ME: 'yes' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    const { env } = t.spawn.calls[0].options;
    expect(env).not.toHaveProperty('INPUT_GITHUB-TOKEN');
    expect(JSON.stringify(env)).not.toContain('ghp_secret');
    expect(env.KEEP_ME).toBe('yes');
    expect(t.core.calls.secrets).toEqual(['ghp_secret']);
  });

  test('nothing is masked when no token is given', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.secrets).toEqual([]);
  });
});

describe('errors after the results are parsed', () => {
  // Two flips over three runs: one more failure is a flaky failure.
  const FLAKY_HISTORY = { 'suite::shaky': 'PFP' };

  function flakyRun(overrides = {}) {
    const t = setup({
      ...overrides,
      command: () => {
        writeResults(t.paths.result, [{ name: 'shaky', outcome: 'fail' }]);
        return 1;
      },
    });
    return t;
  }

  test('a new flaky test is written to the quarantine file, creating its directory', async () => {
    const quarantineFile = path.join(tmp, 'state', 'nested', 'quarantine.json');
    const t = flakyRun({ inputs: { 'quarantine-file': quarantineFile } });
    writeHistory(t.paths.history, FLAKY_HISTORY);
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(Object.keys(readJson(quarantineFile).quarantined)).toEqual(['suite::shaky']);
    expect(t.core.calls.outputs['quarantined-count']).toBe(1);
  });

  test('a quarantine file that cannot be written fails the step, keeps outputs and still saves history', async () => {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = flakyRun({ inputs: { 'quarantine-file': path.join(blocker, 'quarantine.json') } });
    writeHistory(t.paths.history, FLAKY_HISTORY);
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Could not write quarantine file /);
    // The new candidate never reached the quarantine file, so it is not counted.
    expect(t.core.calls.outputs).toMatchObject({
      'exit-code': 1,
      'flaky-count': 1,
      'quarantined-count': 0,
    });
    expectAllOutputsSet(t.core);
    expect(recorded(t.paths.history, 'suite::shaky')).toBe('PFPF');
  });

  test('a failed quarantine write reports the entries the quarantine file still holds', async () => {
    const t = flakyRun();
    writeHistory(t.paths.history, FLAKY_HISTORY);
    const existing = {
      version: 1,
      quarantined: { 'suite::known': { reason: 'manual', addedAt: '2026-01-01T00:00:00.000Z' } },
      detected: {},
    };
    fs.writeFileSync(t.paths.quarantine, JSON.stringify(existing));

    // Only the quarantine file cannot be replaced; every other write goes through.
    const realRenameSync = fs.renameSync;
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === t.paths.quarantine) {
        throw Object.assign(new Error(`EACCES: permission denied, rename '${to}'`), {
          code: 'EACCES',
        });
      }
      return realRenameSync.call(fs, from, to);
    });
    try {
      await t.go();
    } finally {
      jest.restoreAllMocks();
    }

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toBe(
      `Could not write quarantine file "${t.paths.quarantine}" (input "quarantine-file"): ` +
        `EACCES: permission denied, rename '${t.paths.quarantine}'`
    );
    // One entry is on disk; the new candidate was never written, so it is not counted.
    expect(t.core.calls.outputs).toMatchObject({
      'exit-code': 1,
      'flaky-count': 1,
      'quarantined-count': 1,
    });
    expectAllOutputsSet(t.core);
    expect(readJson(t.paths.quarantine)).toEqual(existing);
    // Nothing of the failed write is left next to the file.
    expect(fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(recorded(t.paths.history, 'suite::shaky')).toBe('PFPF');
  });

  test('update-quarantine: false leaves the quarantine alone, even when its file is not writable', async () => {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = flakyRun({
      inputs: {
        'update-quarantine': 'false',
        'quarantine-file': path.join(blocker, 'quarantine.json'),
      },
    });
    writeHistory(t.paths.history, FLAKY_HISTORY);
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs).toMatchObject({
      'exit-code': 1,
      'flaky-count': 1,
      'quarantined-count': 0,
    });
    expect(fs.readFileSync(blocker, 'utf8')).toBe('not a directory');
    expect(recorded(t.paths.history, 'suite::shaky')).toBe('PFPF');
  });

  test('a history file that cannot be written fails the step and keeps outputs', async () => {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = setup({
      inputs: { 'history-file': path.join(blocker, 'history.json') },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Could not write history file /);
    expect(t.core.calls.failed[0]).toContain(
      `"${path.join(blocker, 'history.json')}" (input "history-file"): `
    );
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(0);
  });

  test('a gate failure and a failed history write are both reported, in that order', async () => {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = setup({
      inputs: { 'history-file': path.join(blocker, 'history.json') },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 9;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(2);
    expect(t.core.calls.failed[0]).toMatch(/^Gate failed: test command exited 9 /);
    expect(t.core.calls.failed[1]).toMatch(/^Could not write history file /);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(9);
  });

  test('an unexpected error fails the step with a prefixed message and keeps outputs', async () => {
    const core = makeCore({
      command: 'run-tests',
      workdir: tmp,
      'result-file': path.join(tmp, 'junit.xml'),
      'history-file': path.join(tmp, 'history.json'),
      'quarantine-file': path.join(tmp, 'quarantine.json'),
    });
    const spawn = fakeSpawn(() => {
      writeResults(path.join(tmp, 'junit.xml'), [{ name: 'a' }]);
      return 4;
    });
    const github = {
      get context() {
        throw new Error('context unavailable');
      },
    };
    await expect(run({ core, spawn, github, env: {}, platform: 'linux' })).resolves.toBeUndefined();

    expect(core.calls.failed).toEqual(['flaky-gate failed: context unavailable']);
    expectAllOutputsSet(core);
    expect(core.calls.outputs['exit-code']).toBe(4);
  });

  test('a missing required input fails the step and still sets outputs', async () => {
    const core = makeCore({});
    core.getInput = () => {
      throw new Error('Input required and not supplied: command');
    };
    await run({ core, github: {}, env: {}, platform: 'linux' });

    expect(core.calls.failed).toEqual([
      'flaky-gate failed: Input required and not supplied: command',
    ]);
    expectAllOutputsSet(core);
  });
});

describe('decideGate', () => {
  const none = { blocking: [], flaky: [], quarantined: [] };
  const counts = (passed, failed = 0, skipped = 0) => ({
    total: passed + failed + skipped,
    passed,
    failed,
    skipped,
  });
  const ids = (...names) => names.map((testId) => ({ testId, message: '' }));
  const decide = (overrides) =>
    decideGate({
      exitCode: 1,
      counts: counts(0, 1),
      classification: none,
      failOnFlaky: false,
      ...overrides,
    });

  test.each([
    // name, arguments, number of reasons the gate fails for
    ['green run', { exitCode: 0, counts: counts(3) }, 0],
    ['green run with fail-on-flaky', { exitCode: 0, counts: counts(3), failOnFlaky: true }, 0],
    ['blocking failure', { classification: { ...none, blocking: ids('a') } }, 1],
    [
      'blocking failure, exit 0',
      { exitCode: 0, classification: { ...none, blocking: ids('a') } },
      1,
    ],
    ['flaky failure', { classification: { ...none, flaky: ids('a') } }, 0],
    ['quarantined failure', { classification: { ...none, quarantined: ids('a') } }, 0],
    [
      'flaky failure with fail-on-flaky',
      { classification: { ...none, flaky: ids('a') }, failOnFlaky: true },
      1,
    ],
    [
      'quarantined failure with fail-on-flaky',
      { classification: { ...none, quarantined: ids('a') }, failOnFlaky: true },
      1,
    ],
    [
      'flaky failure with fail-on-flaky, exit 0',
      { exitCode: 0, classification: { ...none, flaky: ids('a') }, failOnFlaky: true },
      1,
    ],
    [
      'blocking and flaky failures',
      { counts: counts(0, 2), classification: { ...none, blocking: ids('a'), flaky: ids('b') } },
      1,
    ],
    [
      'blocking and flaky failures with fail-on-flaky',
      {
        counts: counts(0, 2),
        classification: { ...none, blocking: ids('a'), flaky: ids('b') },
        failOnFlaky: true,
      },
      2,
    ],
    ['non-zero exit without a failing test', { exitCode: 2, counts: counts(1) }, 1],
    ['non-zero exit with only skipped tests', { exitCode: 1, counts: counts(0, 0, 1) }, 1],
    ['non-zero exit without any test', { exitCode: 1, counts: counts(0) }, 1],
  ])('%s', (_name, overrides, reasonCount) => {
    const { reasons, message } = decide(overrides);
    expect(reasons).toHaveLength(reasonCount);
    // A decision either fails with reasons or passes with a message, never both.
    expect(message === '').toBe(reasonCount > 0);
  });

  test('a blocking failure is named', () => {
    expect(decide({ classification: { ...none, blocking: ids('suite::a') } }).reasons).toEqual([
      'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::a.',
    ]);
  });

  test('fail-on-flaky names the flaky and the quarantined tests that failed', () => {
    const { reasons } = decide({
      counts: counts(0, 2),
      classification: { ...none, flaky: ids('f'), quarantined: ids('q') },
      failOnFlaky: true,
    });
    expect(reasons).toEqual([
      'Gate failed: fail-on-flaky is set and 2 flaky or quarantined tests failed in this run: f, q.',
    ]);
  });

  test('an excused failure and a blocking one are not reported as all excused', () => {
    const { reasons, message } = decide({
      counts: counts(0, 2),
      classification: { ...none, blocking: ids('new'), quarantined: ids('known') },
    });
    expect(reasons).toEqual([
      'Gate failed: 1 test failed in this run with no evidence of flakiness: new.',
    ]);
    expect(message).toBe('');
  });

  test('the pass message for excused failures says how each was excused', () => {
    const { reasons, message } = decide({
      exitCode: 3,
      counts: counts(4, 3),
      classification: { ...none, flaky: ids('a'), quarantined: ids('b', 'c') },
    });
    expect(reasons).toEqual([]);
    expect(message).toBe(
      'Test command exited 3; 3 tests failed in this run and none blocks the gate ' +
        '(1 flaky by history, 2 quarantined). Gate passes.'
    );
  });

  test('a command killed by a signal is not described with an exit code', () => {
    expect(decide({ exitCode: NO_EXIT_CODE, counts: counts(0) }).reasons).toEqual([
      'Gate failed: test command was terminated by a signal without an exit code but no test ' +
        'cases were parsed from the result files, so nothing in the results explains the failure. ' +
        'The command may have crashed, failed to build or been killed.',
    ]);
    expect(
      decide({ exitCode: NO_EXIT_CODE, classification: { ...none, quarantined: ids('a') } }).message
    ).toBe(
      'Test command was terminated by a signal without an exit code; 1 test failed in this run ' +
        'and none blocks the gate (0 flaky by history, 1 quarantined). Gate passes.'
    );
  });

  test('an unexplained exit is reported next to a blocking failure only when no test failed', () => {
    // A failing test explains the exit code, so there is one reason, not two.
    expect(
      decide({ exitCode: 2, classification: { ...none, blocking: ids('a') } }).reasons
    ).toHaveLength(1);
    expect(decide({ exitCode: 2, counts: counts(1) }).reasons[0]).toMatch(
      /exited 2 but none of the 1 parsed test\(s\) failed or errored/
    );
  });

  test('exit 0 with no parsed tests passes without claiming that tests passed', () => {
    expect(decide({ exitCode: 0, counts: counts(0), failOnFlaky: true })).toEqual({
      reasons: [],
      message:
        'No test cases were parsed from the result files, so there is nothing to fail on. Gate passes.',
    });
  });

  test('a run without parsed tests names the files that were read', () => {
    const one = { counts: counts(0), resultFiles: ['out/junit.xml'] };
    expect(decide({ exitCode: 0, ...one }).message).toBe(
      'No test cases were parsed from result file "out/junit.xml", so there is nothing to fail ' +
        'on. Gate passes.'
    );
    expect(decide({ exitCode: 2, ...one }).reasons).toEqual([
      'Gate failed: test command exited 2 but no test cases were parsed from result file ' +
        '"out/junit.xml", so nothing in the results explains the failure. The command may have ' +
        'crashed, failed to build or been killed.',
    ]);

    const seven = { counts: counts(0), resultFiles: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] };
    expect(decide({ exitCode: 0, ...seven }).message).toBe(
      'No test cases were parsed from the 7 result files (a, b, c, d, e and 2 more), so there ' +
        'is nothing to fail on. Gate passes.'
    );
    expect(decide({ exitCode: 2, ...seven }).reasons[0]).toContain(
      'no test cases were parsed from the 7 result files (a, b, c, d, e and 2 more), so nothing'
    );
  });

  test.each([
    [counts(1), 'All 1 parsed test(s) passed. Gate passes.'],
    [
      counts(1, 0, 1),
      'No failing tests among 2 parsed test(s) (1 passed, 1 skipped). Gate passes.',
    ],
    [
      counts(0, 0, 1),
      'No failing tests among 1 parsed test(s) (0 passed, 1 skipped). Gate passes.',
    ],
  ])('the pass message for %j states only what was parsed', (parsed, message) => {
    expect(decide({ exitCode: 0, counts: parsed })).toEqual({ reasons: [], message });
  });
});

describe('text from the results in the log', () => {
  // A test name with a line break in it, followed by what the runner would
  // read as a command if it started a line of the log.
  const FORGED = '::error file=README.md,line=1::forged annotation';
  const NAME = `evil&#10;${FORGED}&#13;&#10;##[error]forged too`;
  const ID = `suite::evil\n${FORGED}\r\n##[error]forged too`;

  /** Every line the action wrote, whatever it was written with. */
  function loggedLines(core) {
    return [...core.calls.info, ...core.calls.warnings, ...core.calls.failed].flatMap((message) =>
      String(message).split(/\r\n|\r|\n/)
    );
  }

  function expectNoForgedLine(core) {
    const lines = loggedLines(core);
    expect(lines.join('\n')).toContain('forged annotation');
    expect(lines.join('\n')).toContain('forged too');
    for (const line of lines) {
      // "::" is a command only at the start of a line, "##[" anywhere in it.
      expect(line).not.toMatch(/^\s*::/);
      expect(line).not.toContain('##[');
    }
  }

  test('a failing test cannot write a workflow command through its name', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: NAME, outcome: 'fail', message: `x\n${FORGED}` }]);
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.outputs['deterministic-failures']).toBe(1);
    expectNoForgedLine(t.core);
    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).not.toMatch(/[\r\n]/);
    // The report is the only message of more than one line.
    const multiLine = t.core.calls.info.filter((message) => /[\r\n]/.test(message));
    // In the log it has no "##[" left; the copy for the summary and the comment
    // is not changed.
    const report = t.core.calls.state.report;
    expect(report).toContain('##[error]forged too');
    expect(multiLine).toEqual([report.replaceAll('##[', '# #[')]);
  });

  test('a failure message cannot write a workflow command from inside a line', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [
          { name: 'x ##[error]forged annotation', outcome: 'fail', message: 'm ##[add-mask]the' },
        ]);
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.state.report).toContain(
      '- `suite::x ##[error]forged annotation`: `m ##[add-mask]the`'
    );
    const lines = loggedLines(t.core);
    expect(lines).toContain('- `suite::x # #[error]forged annotation`: `m # #[add-mask]the`');
    for (const line of lines) expect(line).not.toContain('##[');
  });

  test('a test added to the quarantine is named on one line', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: NAME, outcome: 'fail' }]);
        return 1;
      },
    });
    writeHistory(t.paths.history, { [ID]: 'PFPFP' });
    await t.go();

    expect(Object.keys(readJson(t.paths.quarantine).quarantined)).toEqual([ID]);
    const line = t.core.calls.info.find((message) => message.startsWith('Quarantined 1 flaky'));
    expect(line).toBe(`Quarantined 1 flaky test: suite::evil ${FORGED} # #[error]forged too.`);
    expectNoForgedLine(t.core);
  });

  test('a test released from the quarantine is named on one line', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: NAME }]);
        return 0;
      },
    });
    writeHistory(t.paths.history, { [ID]: 'P'.repeat(30) });
    saveQuarantine(t.paths.quarantine, {
      version: 1,
      quarantined: { [ID]: { reason: 'manual', addedAt: '2026-01-01T00:00:00.000Z' } },
      detected: {},
    });
    await t.go();

    const line = t.core.calls.info.find((message) => message.startsWith('Released 1 test'));
    expect(line).toContain(`: suite::evil ${FORGED} # #[error]forged too.`);
    expect(line).not.toMatch(/[\r\n]/);
    expectNoForgedLine(t.core);
  });

  test('a test dropped from the quarantine is named on one line', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'another test' }]);
        return 0;
      },
    });
    saveQuarantine(t.paths.quarantine, {
      version: 1,
      quarantined: { [ID]: { reason: 'manual', missedRuns: 49 } },
      detected: {},
    });
    await t.go();

    expect(readJson(t.paths.quarantine).quarantined).toEqual({});
    const line = t.core.calls.info.find((message) => message.startsWith('Dropped 1 test'));
    expect(line).toBe(
      `Dropped 1 test that no longer run(s) from quarantine: suite::evil ${FORGED} # #[error]forged too.`
    );
    expectNoForgedLine(t.core);
  });

  test('a test id that appears twice is named on one line', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: NAME }, { name: NAME }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toMatch(/^1 test id appear\(s\) more than once/);
    expect(t.core.calls.warnings[0]).toContain(`: suite::evil ${FORGED} # #[error]forged too.`);
    expect(t.core.calls.warnings[0]).not.toMatch(/[\r\n]/);
    expectNoForgedLine(t.core);
  });

  test('a test that failed and passed within the run is named on one line', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: NAME, outcome: 'flaky' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    const lines = t.core.calls.info.filter((message) => message.includes('re-run within this run'));
    expect(lines).toEqual([
      '1 test failed and then passed when re-run within this run; each is recorded as a failure ' +
        `followed by a pass: suite::evil ${FORGED} # #[error]forged too.`,
    ]);
    expectNoForgedLine(t.core);
  });

  describe('a test id that is too long for a line of the log', () => {
    // 1024 characters are shown, the last of them the ellipsis.
    const LONG_NAME = `long ${'n'.repeat(3000)}`;
    const LONG_ID = `suite::${LONG_NAME}`;
    const SHOWN = `${LONG_ID.slice(0, 1023)}…`;

    test('the shown id is 1024 characters, whatever the length of the id', () => {
      expect(LONG_ID.length).toBeGreaterThan(1024);
      expect(SHOWN).toHaveLength(1024);
    });

    test('is cut where the tests that passed on a re-run are listed', async () => {
      const t = setup({
        command: () => {
          writeResults(t.paths.result, [{ name: LONG_NAME, outcome: 'flaky' }]);
          return 0;
        },
      });
      await t.go();

      const line = t.core.calls.info.find((message) => message.includes('re-run within this run'));
      expect(line.endsWith(`followed by a pass: ${SHOWN}.`)).toBe(true);
    });

    test('is cut where the tests added to the quarantine are listed', async () => {
      const t = setup({
        command: () => {
          writeResults(t.paths.result, [{ name: LONG_NAME, outcome: 'fail' }]);
          return 1;
        },
      });
      writeHistory(t.paths.history, { [LONG_ID]: 'PFPFP' });
      await t.go();

      // The files hold the whole id; only the log line is cut.
      expect(Object.keys(readJson(t.paths.quarantine).quarantined)).toEqual([LONG_ID]);
      const line = t.core.calls.info.find((message) => message.startsWith('Quarantined 1 flaky'));
      expect(line).toBe(`Quarantined 1 flaky test: ${SHOWN}.`);
    });

    test('is cut where the ids that appear twice are listed', async () => {
      const t = setup({
        command: () => {
          writeResults(t.paths.result, [{ name: LONG_NAME }, { name: LONG_NAME }]);
          return 0;
        },
      });
      await t.go();

      expect(t.core.calls.warnings).toHaveLength(1);
      expect(t.core.calls.warnings[0].endsWith(`entries failed: ${SHOWN}.`)).toBe(true);
    });

    test('a file name is cut the same way in the pass message', () => {
      const file = `/w/reports/${'f'.repeat(3000)}.xml`;
      const { message } = decideGate({
        exitCode: 0,
        counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
        classification: { blocking: [], flaky: [], quarantined: [] },
        failOnFlaky: false,
        resultFiles: [file],
      });

      expect(message).toBe(
        `No test cases were parsed from result file "${file.slice(0, 1023)}…", so there is ` +
          'nothing to fail on. Gate passes.'
      );
    });
  });

  test('the pass message names a result file without test cases on one line', () => {
    const { reasons, message } = decideGate({
      exitCode: 0,
      counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
      classification: { blocking: [], flaky: [], quarantined: [] },
      failOnFlaky: false,
      resultFiles: [`/w/reports/a\n${FORGED}\r\n##[error]forged too.xml`],
    });

    expect(reasons).toEqual([]);
    expect(message).toBe(
      `No test cases were parsed from result file "/w/reports/a ${FORGED} # #[error]forged too.xml", ` +
        'so there is nothing to fail on. Gate passes.'
    );
  });

  test('a non-zero exit without test cases names the result file on one line', () => {
    const { reasons } = decideGate({
      exitCode: 2,
      counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
      classification: { blocking: [], flaky: [], quarantined: [] },
      failOnFlaky: false,
      resultFiles: [`/w/reports/a\n${FORGED}.xml`],
    });

    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(`result file "/w/reports/a ${FORGED}.xml"`);
    expect(reasons[0]).not.toMatch(/[\r\n]/);
  });

  // A file name with a line break in it: not something Windows can hold.
  const onPosix = process.platform === 'win32' ? describe.skip : describe;

  onPosix('a result file whose name has a line break in it', () => {
    const fileName = `a\n${FORGED} ##[error]forged too.xml`;
    const shownName = `a ${FORGED} # #[error]forged too.xml`;

    function setupWithHostileFile(cases, exitCode = 0) {
      const dir = path.join(tmp, 'reports');
      const t = setup({
        inputs: { 'result-file': path.join(dir, '*.xml') },
        command: () => {
          writeResults(path.join(dir, fileName), cases);
          return exitCode;
        },
      });
      return t;
    }

    test('is named on one line where the parsed tests are counted', async () => {
      const t = setupWithHostileFile([{ name: 'fine' }]);
      await t.go();

      expect(t.core.calls.failed).toEqual([]);
      const line = t.core.calls.info.find((message) => message.startsWith('Parsed 1 tests from'));
      expect(line).toBe(`Parsed 1 tests from ${path.join(tmp, 'reports', shownName)}`);
      expectNoForgedLine(t.core);
    });

    test('is named on one line when it holds no test cases', async () => {
      const t = setupWithHostileFile([]);
      await t.go();

      expect(t.core.calls.failed).toEqual([]);
      const shown = path.join(tmp, 'reports', shownName);
      expect(t.core.calls.warnings).toEqual([`No test cases parsed from result file "${shown}".`]);
      expect(t.core.calls.info[t.core.calls.info.length - 1]).toBe(
        `No test cases were parsed from result file "${shown}", so there is nothing to fail on. ` +
          'Gate passes.'
      );
      expectNoForgedLine(t.core);
    });

    test('is named on one line when the command failed without test cases', async () => {
      const t = setupWithHostileFile([], 3);
      await t.go();

      expect(t.core.calls.failed).toHaveLength(1);
      expect(t.core.calls.failed[0]).not.toMatch(/[\r\n]/);
      expect(t.core.calls.failed[0]).toContain(
        `result file "${path.join(tmp, 'reports', shownName)}"`
      );
      expectNoForgedLine(t.core);
    });
  });
});

describe('the verdict in the report', () => {
  /** The reasons the report lists, as the lines between its verdict and its counts. */
  function reportedReasons(report) {
    const lines = report.split('\n');
    return lines.slice(4, lines.indexOf('| Metric | Value |')).filter((line) => line !== '');
  }

  /** The report opens with the verdict and lists what the error annotations say. */
  function expectVerdict(t, verdictLine) {
    const report = t.core.calls.state.report;
    expect(report.split('\n').slice(0, 4)).toEqual(['## Flaky Gate Report', '', verdictLine, '']);
    expect(reportedReasons(report)).toEqual(
      t.core.calls.failed.map((reason) => `- ${code(reason, { max: MAX_REASON_LENGTH })}`)
    );
    expect(report).toContain('| Metric | Value |');
  }

  test('a passing run says so, with the exit of the command', async () => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expectVerdict(t, '**Gate passed.** The test command exited 0.');
    expectReportEmitted(t, summary);
    expect(fs.readFileSync(summary, 'utf8')).toBe(`${t.core.calls.state.report}\n`);
  });

  test('a non-zero exit that no parsed test explains fails, with the reason and the exit code', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 3;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Gate failed: test command exited 3 /);
    expectVerdict(t, '**Gate failed.** The test command exited 3.');
  });

  test('a blocking failure fails, with the reason', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'broken', outcome: 'fail' }]);
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expectVerdict(t, '**Gate failed.** The test command exited 1.');
  });

  test('a quarantined failure fails under fail-on-flaky, and the report says that it does', async () => {
    const t = setup({
      inputs: { 'fail-on-flaky': 'true' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'shaky', outcome: 'fail' }]);
        return 1;
      },
    });
    fs.writeFileSync(t.paths.quarantine, JSON.stringify(ONE_QUARANTINED));
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain('fail-on-flaky');
    expectVerdict(t, '**Gate failed.** The test command exited 1.');
    expect(t.core.calls.state.report).toContain('`fail-on-flaky` is set, so they fail the gate.');
    expect(t.core.calls.state.report).not.toContain('do not fail the gate');
  });

  test('a quarantined failure is excused without fail-on-flaky, and the report says that it is', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'shaky', outcome: 'fail' }]);
        return 1;
      },
    });
    fs.writeFileSync(t.paths.quarantine, JSON.stringify(ONE_QUARANTINED));
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expectVerdict(t, '**Gate passed.** The test command exited 1.');
    expect(t.core.calls.state.report).toContain(
      'They do not fail the gate: `fail-on-flaky` is not set.'
    );
  });

  test('every reason is listed: a gate failure and a state file that could not be written', async () => {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = setup({
      inputs: { 'history-file': path.join(blocker, 'history.json') },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 9;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(2);
    expectVerdict(t, '**Gate failed.** The test command exited 9.');
  });

  test('a state file that could not be written fails a run that would have passed', async () => {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = setup({
      inputs: { 'history-file': path.join(blocker, 'history.json') },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Could not write history file /);
    expectVerdict(t, '**Gate failed.** The test command exited 0.');
  });

  test('a command killed by a signal is reported without an invented exit code', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return null;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expectVerdict(
      t,
      '**Gate failed.** The test command was terminated by a signal without an exit code.'
    );
    expect(t.core.calls.state.report).not.toMatch(/exited -1/);
  });

  test('a report that cannot be saved is a warning: the gate still fails for every reason', async () => {
    const summary = path.join(tmp, 'summary.md');
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      inputs: { 'history-file': path.join(blocker, 'history.json') },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
        return 1;
      },
    });
    t.core.saveState = () => {
      throw new Error('state file is gone');
    };
    await t.go();

    // An unreadable history file under the blocker warns too, on the platforms
    // that report it as something other than an absent path.
    expect(t.core.calls.warnings).toContain(
      'Could not save the report for the post step: state file is gone'
    );
    expect(t.core.calls.failed).toHaveLength(2);
    expect(t.core.calls.failed[0]).toMatch(/^Gate failed: /);
    expect(t.core.calls.failed[1]).toMatch(/^Could not write history file /);
    // The verdict is still in the job summary and in the log.
    const report = fs.readFileSync(summary, 'utf8');
    expect(report).toContain('**Gate failed.** The test command exited 1.');
    expect(report).toContain('| Metric | Value |');
    expectAllOutputsSet(t.core);
  });

  test('a report that cannot be logged is a warning: the gate still fails for every reason', async () => {
    const summary = path.join(tmp, 'summary.md');
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      inputs: { 'history-file': path.join(blocker, 'history.json') },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
        return 1;
      },
    });
    const info = t.core.info;
    t.core.info = (message) => {
      if (message.startsWith('## Flaky Gate Report')) throw new Error('log closed');
      info(message);
    };
    await t.go();

    expect(t.core.calls.warnings).toContain('Could not write the report: log closed');
    expect(t.core.calls.failed).toHaveLength(2);
    expect(t.core.calls.failed[0]).toBe(
      'Gate failed: 1 test failed in this run with no evidence of flakiness: suite::a.'
    );
    expect(t.core.calls.failed[1]).toMatch(/^Could not write history file /);
    // What was written before the log failed is in place.
    expectVerdict(t, '**Gate failed.** The test command exited 1.');
    expect(fs.readFileSync(summary, 'utf8')).toBe(`${t.core.calls.state.report}\n`);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['deterministic-failures']).toBe(1);
  });

  test('a reason names a test as the error annotation does, the list below it as the results do', async () => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      command: () => {
        writeResults(t.paths.result, [
          { name: 'reads ##[group] markers', outcome: 'fail', message: 'm' },
        ]);
        return 1;
      },
    });
    await t.go();

    const reason =
      'Gate failed: 1 test failed in this run with no evidence of flakiness: ' +
      'suite::reads # #[group] markers.';
    expect(t.core.calls.failed).toEqual([reason]);
    const report = t.core.calls.state.report;
    expect(fs.readFileSync(summary, 'utf8')).toBe(`${report}\n`);
    const lines = report.split('\n');
    // The reason line quotes the annotation, which has no "##[" in it.
    expect(reportedReasons(report)).toEqual([`- \`${reason}\``]);
    // The list has the id of the test, the one a quarantine entry is keyed by.
    expect(lines).toContain('- `suite::reads ##[group] markers`: `m`');
    expect(lines.filter((line) => line.includes('##['))).toHaveLength(1);
  });

  test('a failure after a passing report is reported, so no comment stays green', async () => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 0;
      },
    });
    const info = t.core.info;
    t.core.info = (message) => {
      if (/Gate passes\.$/.test(message)) throw new Error('log closed');
      info(message);
    };
    await t.go();

    expect(t.core.calls.failed).toEqual(['flaky-gate failed: log closed']);
    // The report the post step comments with states the failure, not the
    // verdict the step went on to contradict.
    const saved = t.core.calls.state.report;
    expect(saved).toContain('**Gate failed.** The test command exited 0.');
    expect(saved).toContain('- `flaky-gate failed: log closed`');
    expect(saved).not.toContain('**Gate passed.**');
    expect(saved).not.toContain('| Metric | Value |');
    // The job summary has the full report of the gate and then the failure.
    const written = fs.readFileSync(summary, 'utf8');
    expect(written).toContain('**Gate passed.** The test command exited 0.');
    expect(written).toContain('| Metric | Value |');
    expect(written.endsWith(`${saved}\n`)).toBe(true);
    expectAllOutputsSet(t.core);
  });

  test('a failure after a failing report leaves that report as it is', async () => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', failure: 'boom' }]);
        return 1;
      },
    });
    const failed = t.core.setFailed;
    let first = true;
    t.core.setFailed = (message) => {
      failed(message);
      if (first) {
        first = false;
        throw new Error('annotations closed');
      }
    };
    await t.go();

    expect(t.core.calls.failed).toHaveLength(2);
    expect(t.core.calls.failed[0]).toContain('Gate failed:');
    expect(t.core.calls.failed[1]).toBe('flaky-gate failed: annotations closed');
    // One report only: the gate's own, which already states the failure.
    const report = t.core.calls.state.report;
    expect(report).toContain('| Metric | Value |');
    expect(report).toContain('**Gate failed.**');
    expect(fs.readFileSync(summary, 'utf8')).toBe(`${report}\n`);
    expectAllOutputsSet(t.core);
  });
});

describe('a step that fails before it has results still writes a report', () => {
  const NOT_RUN = 'was not run';

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function failureReport(reason, commandExit) {
    return [
      '## Flaky Gate Report',
      '',
      `**Gate failed.** The test command ${commandExit}.`,
      '',
      `- ${code(reason, { max: MAX_REASON_LENGTH })}`,
      '',
      'The step failed before it could finish a full report, so this one has no counts.',
    ].join('\n');
  }

  /**
   * The reason the report gives for a command that could not be started: its
   * error annotation without the quoted command.
   */
  function reportedStartFailure(core, token) {
    const command = token ? `node emit.js --token ${token}` : 'run-tests --all';
    return core.calls.failed[0].replace(`: "${command}" `, ' ');
  }

  /**
   * The one reason the step failed for is in the job summary, in the state the
   * post step turns into the PR comment, and in the log, under a failed
   * verdict. `reason` says what the report gives when that is not the whole
   * error annotation (a command that could not be started).
   */
  function expectFailureReport(core, summary, commandExit, reason = core.calls.failed[0]) {
    expect(core.calls.failed).toHaveLength(1);
    const report = failureReport(reason, commandExit);
    expect(fs.readFileSync(summary, 'utf8')).toBe(`${report}\n`);
    expect(core.calls.state.report).toBe(report);
    expect(core.calls.info).toContain(report);
    expectAllOutputsSet(core);
  }

  function early(options = {}) {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({ ...options, env: { GITHUB_STEP_SUMMARY: summary, ...options.env } });
    return { ...t, summary };
  }

  test('the command crashed and wrote no result file', async () => {
    const t = early({ command: () => 2 });
    await t.go();

    expect(t.core.calls.failed[0]).toMatch(/^Result file .* does not exist/);
    expectFailureReport(t.core, t.summary, 'exited 2');
  });

  test('the command was killed by a signal and wrote no result file', async () => {
    const t = early({ command: () => null });
    await t.go();

    expectFailureReport(t.core, t.summary, 'was terminated by a signal without an exit code');
    expect(t.core.calls.state.report).not.toMatch(/exited -1/);
  });

  test('the result file is left over from an earlier run', async () => {
    const t = early({ command: () => 0 });
    writeResults(t.paths.result, [{ name: 'a' }]);
    age(t.paths.result);
    await t.go();

    expect(t.core.calls.failed[0]).toMatch(/was not written by this run/);
    expectFailureReport(t.core, t.summary, 'exited 0');
  });

  test('the result file cannot be read', async () => {
    const t = early({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
        return 5;
      },
    });
    const realRead = fs.readFileSync;
    jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
      if (file === t.paths.result) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return realRead(file, ...rest);
    });
    await t.go();
    jest.restoreAllMocks();

    expect(t.core.calls.failed[0]).toMatch(/^Could not read result file /);
    expectFailureReport(t.core, t.summary, 'exited 5');
  });

  test('the result file is malformed', async () => {
    const t = early({
      command: () => {
        fs.writeFileSync(t.paths.result, '<testsuite><testcase name="a"');
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed[0]).toContain('is not a usable JUnit XML report');
    expectFailureReport(t.core, t.summary, 'exited 1');
  });

  test.each([
    ['min-runs', 'three'],
    ['quarantine-threshold', '-1'],
    ['fail-on-flaky', 'maybe'],
    ['update-quarantine', 'yes please'],
    ['result-format', 'tap'],
  ])('the input %s is invalid: the command is not run', async (name, value) => {
    const t = early({ inputs: { [name]: value } });
    await t.go();

    expect(t.spawn.calls).toEqual([]);
    expect(t.core.calls.failed[0]).toContain(name);
    expectFailureReport(t.core, t.summary, NOT_RUN);
  });

  test('a required input is missing', async () => {
    const t = early();
    t.core.getInput = () => {
      throw new Error('Input required and not supplied: command');
    };
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'flaky-gate failed: Input required and not supplied: command',
    ]);
    expectFailureReport(t.core, t.summary, NOT_RUN);
  });

  test('the command cannot be started', async () => {
    const t = early({
      command: () => {
        throw new Error('spawn bash ENOENT');
      },
    });
    await t.go();

    expect(t.core.calls.failed[0]).toMatch(
      /^Test command could not be started: "run-tests --all" /
    );
    expectFailureReport(t.core, t.summary, NOT_RUN, reportedStartFailure(t.core));
  });

  test('the working directory does not exist', async () => {
    const t = early({ inputs: { workdir: path.join(tmp, 'no-such-dir') } });
    await t.go();

    expect(t.spawn.calls).toEqual([]);
    expect(t.core.calls.failed[0]).toContain('does not exist or is not a directory');
    expectFailureReport(t.core, t.summary, NOT_RUN, reportedStartFailure(t.core));
  });

  // The command may hold a secret the workflow interpolated into it, and the
  // report is sent to a PR comment, which is not masked.
  test('the report of a command that could not be started leaves the command out', async () => {
    const secret = 'SUPERSECRETVALUE';
    const t = early({
      inputs: { command: `node emit.js --token ${secret}`, workdir: path.join(tmp, 'no-such-dir') },
    });
    await t.go();

    expect(t.core.calls.failed[0]).toContain(secret);
    expect(t.core.calls.state.report).not.toContain(secret);
    expect(t.core.calls.state.report).not.toContain('node emit.js');
    expect(fs.readFileSync(t.summary, 'utf8')).not.toContain(secret);
    expect(t.core.calls.state.report).toContain('Test command could not be started (workdir: ');
    expect(t.core.calls.state.report).toContain('does not exist or is not a directory');
    expectFailureReport(t.core, t.summary, NOT_RUN, reportedStartFailure(t.core, secret));
  });

  test('an unexpected error after the command ran', async () => {
    const t = early({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a' }]);
        return 4;
      },
    });
    Object.defineProperty(t.github, 'context', {
      get() {
        throw new Error('context unavailable');
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual(['flaky-gate failed: context unavailable']);
    expectFailureReport(t.core, t.summary, 'exited 4');
  });

  test('text of the reason cannot leave its code span or add lines to the report', async () => {
    const hostile = 'x`</code>\n## injected\n<img src=x> @octocat [l](http://e.example) ::error::y';
    const t = early({ inputs: { 'result-format': hostile } });
    await t.go();

    expect(t.core.calls.failed[0]).toContain(hostile);
    const lines = t.core.calls.state.report.split('\n');
    expect(lines).toHaveLength(7);
    expect(lines[4]).toMatch(/^- `[^`]+`$/);
    expect(lines[4]).toContain("x'</code> ## injected <img src=x> @octocat");
    expect(fs.readFileSync(t.summary, 'utf8')).toBe(`${t.core.calls.state.report}\n`);
  });

  test('a long reason is cut in the report and whole in the error annotation', async () => {
    const t = early({ inputs: { 'result-format': 'x'.repeat(5000) } });
    await t.go();

    expect(t.core.calls.failed[0].length).toBeGreaterThan(5000);
    expect(t.core.calls.state.report.length).toBeLessThan(MAX_REASON_LENGTH + 300);
    expectFailureReport(t.core, t.summary, NOT_RUN);
  });

  test('without a job summary file the report still reaches the post step and the log', async () => {
    const t = setup({ command: () => 2 });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    const report = failureReport(t.core.calls.failed[0], 'exited 2');
    expect(t.core.calls.state.report).toBe(report);
    expect(t.core.calls.info).toContain(report);
    expect(t.core.calls.warnings).toEqual([]);
  });

  test('a job summary that cannot be written is a warning: the post step still gets the report', async () => {
    const t = early({ command: () => 2, env: { GITHUB_STEP_SUMMARY: tmp } });
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Result file /);
    expect(t.core.calls.warnings).toEqual([
      expect.stringMatching(/^Could not write the step summary: /),
    ]);
    expect(t.core.calls.state.report).toBe(failureReport(t.core.calls.failed[0], 'exited 2'));
  });

  test('a report that cannot be saved is a warning: the step fails for its own reason', async () => {
    const t = early({ command: () => 2 });
    t.core.saveState = () => {
      throw new Error('state file is gone');
    };
    await t.go();

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Result file .* does not exist/);
    expect(t.core.calls.warnings).toEqual([
      'Could not save the report for the post step: state file is gone',
    ]);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(2);
  });

  test('a report that cannot be logged is a warning: the step fails for its own reason', async () => {
    const t = early({ command: () => 2 });
    const info = t.core.info;
    t.core.info = (message) => {
      if (message.startsWith('## Flaky Gate Report')) throw new Error('log closed');
      info(message);
    };
    await t.go();

    expect(t.core.calls.warnings).toEqual(['Could not write the report: log closed']);
    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toContain(`Result file "${t.paths.result}" does not exist`);
    // What was written before the log failed is in place.
    const report = failureReport(t.core.calls.failed[0], 'exited 2');
    expect(t.core.calls.state.report).toBe(report);
    expect(fs.readFileSync(t.summary, 'utf8')).toBe(`${report}\n`);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs['exit-code']).toBe(2);
  });
});
