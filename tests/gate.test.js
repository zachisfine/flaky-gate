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

const ROOT = path.resolve(__dirname, '..');
const OUTPUT_NAMES = ['deterministic-failures', 'exit-code', 'flaky-count', 'quarantined-count'];

let tmp;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-unit-'));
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
  const github = { context: { sha: 'abc123' } };
  return {
    core,
    spawn,
    paths,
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
    expect(Object.keys(readJson(t.paths.history).tests)).toEqual(['suite::a', 'suite::b']);
    expect(readJson(t.paths.history).commits).toHaveProperty('abc123');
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

  test('a killed command whose results show a failing test says it was killed in the pass message', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'a', outcome: 'fail' }]);
        return null;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info).toContain(
      'Test command was terminated by a signal without an exit code with 1 failing test(s): ' +
        '0 quarantined/flaky, 1 not yet classified as deterministic failures — gate passes.'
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
      await run({ core, github: { context: { sha: 'abc123' } } });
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
      /test command exited 1 but no test cases were parsed from the result file/
    );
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
    expect(t.core.calls.warnings).toContain('No test cases parsed from result file.');
    // The pass message must not contradict the warning by claiming tests passed.
    const log = t.core.calls.info.join('\n');
    expect(log).not.toMatch(/tests? passed|\bAll\b/);
    expect(t.core.calls.info).toContain(
      'No test cases were parsed from the result file, so there is nothing to fail on. Gate passes.'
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
      detected: {},
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info).toContain(
      'Test command exited 1 but all 1 failing test(s) are quarantined/flaky — gate passes.'
    );
    expect(t.core.calls.outputs).toMatchObject({ 'exit-code': 1, 'quarantined-count': 1 });
  });

  test('passes when the failing test is flaky by history', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'shaky', outcome: 'error' }]);
        return 2;
      },
    });
    fs.writeFileSync(
      t.paths.history,
      JSON.stringify({
        version: 1,
        commits: {},
        tests: {
          'suite::shaky': {
            runs: 2,
            passes: 2,
            failures: 0,
            lastOutcome: 'pass',
            failureMessages: {},
          },
        },
      })
    );
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(t.core.calls.info).toContain(
      'Test command exited 2 but all 1 failing test(s) are quarantined/flaky — gate passes.'
    );
    expect(t.core.calls.outputs).toMatchObject({ 'exit-code': 2, 'flaky-count': 1 });
  });

  test('does not claim failures are quarantined/flaky when they are merely unclassified', async () => {
    const t = setup({
      command: () => {
        writeResults(t.paths.result, [{ name: 'new-failure', outcome: 'fail' }]);
        return 1;
      },
    });
    await t.go();

    // Below min-runs the failure is not deterministic yet, so the gate passes,
    // but the log must say what actually happened.
    expect(t.core.calls.failed).toEqual([]);
    const log = t.core.calls.info.join('\n');
    expect(log).not.toMatch(/all .* are quarantined\/flaky/);
    expect(log).toContain(
      'Test command exited 1 with 1 failing test(s): 0 quarantined/flaky, ' +
        '1 not yet classified as deterministic failures — gate passes.'
    );
  });

  test('fails on a deterministic failure', async () => {
    const summary = path.join(tmp, 'summary.md');
    const t = setup({
      env: { GITHUB_STEP_SUMMARY: summary },
      inputs: { 'min-runs': '1' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'broken', outcome: 'fail' }]);
        return 1;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 1 deterministic failure(s), 0 flaky test(s).',
    ]);
    expect(t.core.calls.outputs).toMatchObject({ 'exit-code': 1, 'deterministic-failures': 1 });
    // The error line only counts the failures; the report is what names the
    // tests, so it must be written on a failing run too.
    expectReportEmitted(t, summary);
    expect(t.core.calls.state.report).toContain('broken');
  });

  test('fails on a deterministic failure even when the command exits 0', async () => {
    // `npm test || true`, a wrapper that swallows the status or a pipeline all
    // reach the gate as exit 0 with the failure only in the result file.
    const t = setup({
      inputs: { 'min-runs': '1' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'broken', outcome: 'fail' }]);
        return 0;
      },
    });
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 1 deterministic failure(s), 0 flaky test(s).',
    ]);
    expect(t.core.calls.outputs).toMatchObject({ 'exit-code': 0, 'deterministic-failures': 1 });
  });

  test('fail-on-flaky fails the gate when a flaky test exists', async () => {
    const t = setup({
      inputs: { 'fail-on-flaky': 'true' },
      command: () => {
        writeResults(t.paths.result, [{ name: 'shaky', outcome: 'fail' }]);
        return 1;
      },
    });
    fs.writeFileSync(
      t.paths.history,
      JSON.stringify({
        version: 1,
        commits: {},
        tests: {
          'suite::shaky': {
            runs: 1,
            passes: 1,
            failures: 0,
            lastOutcome: 'pass',
            failureMessages: {},
          },
        },
      })
    );
    await t.go();

    expect(t.core.calls.failed).toEqual([
      'Gate failed: 0 deterministic failure(s), 1 flaky test(s).',
    ]);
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
      expect(readJson(t.paths.history).tests['suite::a'].runs).toBe(1);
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
  test('returns only the configured file when result-file is set', () => {
    expect(resultFileCandidates({ resultFile: 'out/r.xml', workdir: tmp })).toEqual(['out/r.xml']);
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
  const flakyHistory = {
    version: 1,
    commits: {},
    tests: {
      'suite::shaky': {
        runs: 3,
        passes: 2,
        failures: 1,
        lastOutcome: 'pass',
        failureMessages: { boom: 1 },
      },
    },
  };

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
    fs.writeFileSync(t.paths.history, JSON.stringify(flakyHistory));
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expect(Object.keys(readJson(quarantineFile).quarantined)).toEqual(['suite::shaky']);
    expect(t.core.calls.outputs['quarantined-count']).toBe(1);
  });

  test('a quarantine file that cannot be written fails the step, keeps outputs and still saves history', async () => {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const t = flakyRun({ inputs: { 'quarantine-file': path.join(blocker, 'quarantine.json') } });
    fs.writeFileSync(t.paths.history, JSON.stringify(flakyHistory));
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
    expect(readJson(t.paths.history).tests['suite::shaky'].runs).toBe(4);
  });

  test('a failed quarantine write reports the entries the quarantine file still holds', async () => {
    const t = flakyRun();
    fs.writeFileSync(t.paths.history, JSON.stringify(flakyHistory));
    const existing = {
      version: 1,
      quarantined: { 'suite::known': { reason: 'manual', addedAt: '2026-01-01T00:00:00.000Z' } },
      detected: {},
    };
    saveQuarantine(t.paths.quarantine, existing);

    // Only the quarantine file is unwritable; every other write goes through.
    const realWriteFileSync = fs.writeFileSync;
    jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...rest) => {
      if (file === t.paths.quarantine) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), {
          code: 'EACCES',
        });
      }
      return realWriteFileSync.call(fs, file, ...rest);
    });
    try {
      await t.go();
    } finally {
      jest.restoreAllMocks();
    }

    expect(t.core.calls.failed).toHaveLength(1);
    expect(t.core.calls.failed[0]).toMatch(/^Could not write quarantine file .*EACCES/);
    // One entry is on disk; the new candidate was never written, so it is not counted.
    expect(t.core.calls.outputs).toMatchObject({
      'exit-code': 1,
      'flaky-count': 1,
      'quarantined-count': 1,
    });
    expectAllOutputsSet(t.core);
    expect(readJson(t.paths.quarantine)).toEqual(existing);
    expect(readJson(t.paths.history).tests['suite::shaky'].runs).toBe(4);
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
    fs.writeFileSync(t.paths.history, JSON.stringify(flakyHistory));
    await t.go();

    expect(t.core.calls.failed).toEqual([]);
    expectAllOutputsSet(t.core);
    expect(t.core.calls.outputs).toMatchObject({
      'exit-code': 1,
      'flaky-count': 1,
      'quarantined-count': 0,
    });
    expect(fs.readFileSync(blocker, 'utf8')).toBe('not a directory');
    expect(readJson(t.paths.history).tests['suite::shaky'].runs).toBe(4);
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
  const none = { flaky: [], deterministicFailures: [] };
  const quarantine = { quarantined: {} };

  test('reports both a deterministic failure and an unexplained exit', () => {
    const { reasons } = decideGate({
      exitCode: 2,
      tests: [{ id: 'a', outcome: 'pass' }],
      detection: { flaky: [], deterministicFailures: [{ testId: 'old' }] },
      quarantine,
      failOnFlaky: false,
    });
    expect(reasons).toHaveLength(2);
    expect(reasons[0]).toMatch(/1 deterministic failure/);
    expect(reasons[1]).toMatch(/exited 2 but none of the 1 parsed test/);
  });

  test('failing results fail the gate whatever the exit code, including 0', () => {
    const tests = [{ id: 'a', outcome: 'fail' }];

    expect(
      decideGate({
        exitCode: 0,
        tests,
        detection: { flaky: [], deterministicFailures: [{ testId: 'a' }] },
        quarantine,
        failOnFlaky: false,
      }).reasons
    ).toEqual(['Gate failed: 1 deterministic failure(s), 0 flaky test(s).']);

    const flaky = { flaky: [{ testId: 'a' }], deterministicFailures: [] };
    expect(
      decideGate({ exitCode: 0, tests, detection: flaky, quarantine, failOnFlaky: true }).reasons
    ).toEqual(['Gate failed: 0 deterministic failure(s), 1 flaky test(s).']);
    // Without fail-on-flaky the same flaky result does not fail the gate.
    expect(
      decideGate({ exitCode: 0, tests, detection: flaky, quarantine, failOnFlaky: false }).reasons
    ).toEqual([]);
  });

  test('an errored test explains a non-zero exit', () => {
    const { reasons, message } = decideGate({
      exitCode: 1,
      tests: [{ id: 'a', outcome: 'error' }],
      detection: none,
      quarantine,
      failOnFlaky: false,
    });
    expect(reasons).toEqual([]);
    expect(message).toMatch(/1 not yet classified as deterministic failures — gate passes\.$/);
  });

  test('one excused and one unclassified failure are counted separately, not reported as all excused', () => {
    const tests = [
      { id: 'known', outcome: 'fail' },
      { id: 'new', outcome: 'fail' },
    ];
    const expected =
      'Test command exited 1 with 2 failing test(s): 1 quarantined/flaky, 1 not yet classified ' +
      'as deterministic failures — gate passes.';

    const quarantined = decideGate({
      exitCode: 1,
      tests,
      detection: none,
      quarantine: { quarantined: { known: { reason: 'manual' } } },
      failOnFlaky: false,
    });
    expect(quarantined.reasons).toEqual([]);
    expect(quarantined.message).toBe(expected);
    expect(quarantined.message).not.toMatch(/all .* are quarantined\/flaky/);

    const flaky = decideGate({
      exitCode: 1,
      tests,
      detection: { flaky: [{ testId: 'known' }], deterministicFailures: [] },
      quarantine,
      failOnFlaky: false,
    });
    expect(flaky.reasons).toEqual([]);
    expect(flaky.message).toBe(expected);
    expect(flaky.message).not.toMatch(/all .* are quarantined\/flaky/);
  });

  test('a command killed by a signal is not described with an exit code', () => {
    const killed = (overrides) =>
      decideGate({
        exitCode: NO_EXIT_CODE,
        tests: [{ id: 'a', outcome: 'fail' }],
        detection: none,
        quarantine,
        failOnFlaky: false,
        ...overrides,
      });

    expect(killed({ tests: [] }).reasons).toEqual([
      'Gate failed: test command was terminated by a signal without an exit code but no test ' +
        'cases were parsed from the result file, so nothing in the results explains the failure. ' +
        'The command may have crashed, failed to build or been killed.',
    ]);
    expect(killed({ quarantine: { quarantined: { a: { reason: 'manual' } } } }).message).toBe(
      'Test command was terminated by a signal without an exit code but all 1 failing test(s) ' +
        'are quarantined/flaky — gate passes.'
    );
    expect(killed().message).toBe(
      'Test command was terminated by a signal without an exit code with 1 failing test(s): ' +
        '0 quarantined/flaky, 1 not yet classified as deterministic failures — gate passes.'
    );
  });

  test('skipped tests do not explain a non-zero exit', () => {
    const { reasons } = decideGate({
      exitCode: 1,
      tests: [{ id: 'a', outcome: 'skipped' }],
      detection: none,
      quarantine,
      failOnFlaky: false,
    });
    expect(reasons).toHaveLength(1);
  });

  test('exit 0 with no parsed tests passes without claiming that tests passed', () => {
    expect(
      decideGate({ exitCode: 0, tests: [], detection: none, quarantine, failOnFlaky: true })
    ).toEqual({
      reasons: [],
      message:
        'No test cases were parsed from the result file, so there is nothing to fail on. Gate passes.',
    });
  });

  test.each([
    [[{ id: 'a', outcome: 'pass' }], 'All 1 parsed test(s) passed. Gate passes.'],
    [
      [
        { id: 'a', outcome: 'pass' },
        { id: 'b', outcome: 'skipped' },
      ],
      'No failing tests among 2 parsed test(s) (1 passed, 1 skipped). Gate passes.',
    ],
    [
      [{ id: 'a', outcome: 'skipped' }],
      'No failing tests among 1 parsed test(s) (0 passed, 1 skipped). Gate passes.',
    ],
  ])('the pass message for %j states only what was parsed', (tests, message) => {
    expect(
      decideGate({ exitCode: 0, tests, detection: none, quarantine, failOnFlaky: false })
    ).toEqual({ reasons: [], message });
  });
});
