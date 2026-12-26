'use strict';

/**
 * End-to-end tests: run the action entry point (src/index.js) in a child
 * process with the real toolkit, a real shell and real test commands, the way
 * the runner does — inputs as INPUT_* variables, outputs read back from the
 * GITHUB_OUTPUT file.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ENTRY = path.resolve(__dirname, '..', 'src', 'index.js');
const IS_WINDOWS = process.platform === 'win32';

jest.setTimeout(60000);

// spawnSync blocks the event loop, so the Jest timeout cannot interrupt an
// action that never finishes: the child process carries its own, shorter limit.
const ACTION_TIMEOUT_MS = 30000;

let tmp;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-e2e-'));
});

afterEach(() => {
  // Retried: on Windows a process that was just killed can still hold the directory.
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const PASSING = '<testsuite><testcase classname="s" name="ok"/></testsuite>';
const FAILING =
  '<testsuite><testcase classname="s" name="ok"/>' +
  '<testcase classname="s" name="bad"><failure type="E">boom</failure></testcase></testsuite>';

/** Write a Node script into the temp dir and return a shell word that runs it. */
function script(name, source) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, source);
  return `node "${file}"`;
}

/** A command that writes `xml` to junit.xml in its working directory and exits with `code`. */
function testCommand(name, xml, code) {
  return script(
    name,
    `require('fs').writeFileSync('junit.xml', ${JSON.stringify(xml)}); process.exit(${code});`
  );
}

function parseOutputs(file) {
  const outputs = {};
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
  for (let i = 0; i < lines.length; i++) {
    const heredoc = lines[i].match(/^(.+?)<<(.+)$/);
    if (!heredoc) continue;
    const value = [];
    for (i += 1; i < lines.length && lines[i] !== heredoc[2]; i++) value.push(lines[i]);
    outputs[heredoc[1]] = value.join('\n');
  }
  return outputs;
}

/**
 * Run the action. `spawnOptions` and `nodeArgs` adjust how the action's own
 * process is started (by default its output is captured through pipes).
 */
function runAction(inputs, extraEnv = {}, { spawnOptions = {}, nodeArgs = [] } = {}) {
  // Start from a clean slate: when this suite itself runs inside the action
  // (or any workflow), the surrounding INPUT_* and GITHUB_* file variables
  // must not leak into the action under test.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^INPUT_/i.test(name) && !/^GITHUB_(OUTPUT|STATE|STEP_SUMMARY|ENV|PATH)$/i.test(name)
    )
  );
  const files = {
    output: path.join(tmp, 'github-output'),
    state: path.join(tmp, 'github-state'),
    summary: path.join(tmp, 'github-summary'),
    history: path.join(tmp, 'state', 'history.json'),
    quarantine: path.join(tmp, 'state', 'quarantine.json'),
  };
  for (const file of [files.output, files.state, files.summary]) fs.writeFileSync(file, '');

  const allInputs = {
    workdir: tmp,
    'result-file': path.join(tmp, 'junit.xml'),
    'history-file': files.history,
    'quarantine-file': files.quarantine,
    ...inputs,
  };
  for (const [name, value] of Object.entries(allInputs)) {
    env[`INPUT_${name.toUpperCase()}`] = value;
  }
  Object.assign(env, extraEnv, {
    GITHUB_OUTPUT: files.output,
    GITHUB_STATE: files.state,
    GITHUB_STEP_SUMMARY: files.summary,
  });

  const result = spawnSync(process.execPath, [...nodeArgs, ENTRY], {
    cwd: tmp,
    env,
    encoding: 'utf8',
    ...spawnOptions,
    // After the caller's options, so that no test can run without a limit.
    timeout: ACTION_TIMEOUT_MS,
  });
  if (result.error) {
    const reason =
      result.error.code === 'ETIMEDOUT'
        ? `did not finish within ${ACTION_TIMEOUT_MS} ms and was killed`
        : `could not be run: ${result.error.message}`;
    throw new Error(`The action ${reason}.\n${result.stdout || ''}\n${result.stderr || ''}`);
  }
  return {
    status: result.status,
    log: `${result.stdout}\n${result.stderr}`,
    outputs: parseOutputs(files.output),
    // What the post step turns into the PR comment; the state file is written like the output file.
    report: parseOutputs(files.state).report,
    summary: fs.readFileSync(files.summary, 'utf8'),
    files,
  };
}

const ALL_OUTPUTS = ['deterministic-failures', 'exit-code', 'flaky-count', 'quarantined-count'];

describe('action entry point', () => {
  test('a passing command passes the step and sets every output', () => {
    const r = runAction({ command: testCommand('pass.js', PASSING, 0) });

    expect(r.log).toContain('All 1 parsed test(s) passed. Gate passes.');
    expect(r.log).toContain('## Flaky Gate Report');
    expect(r.status).toBe(0);
    expect(r.outputs).toEqual({
      'exit-code': '0',
      'flaky-count': '0',
      'deterministic-failures': '0',
      'quarantined-count': '0',
    });
    expect(fs.readFileSync(r.files.summary, 'utf8')).toContain('## Flaky Gate Report');
    expect(fs.existsSync(r.files.history)).toBe(true);
  });

  test('the real exit code of the command is reported', () => {
    const r = runAction({ command: testCommand('fail3.js', FAILING, 3) });

    expect(r.outputs['exit-code']).toBe('3');
    expect(r.log).toContain('Test command exited 3.');
    // The failing test has no history, so nothing excuses it.
    expect(r.status).toBe(1);
  });

  test('a failing test without history fails the step', () => {
    const r = runAction({ command: testCommand('fail.js', FAILING, 1) });

    expect(r.status).toBe(1);
    expect(r.log).toContain(
      '::error::Gate failed: 1 test failed in this run with no evidence of flakiness: s::bad.'
    );
    expect(r.outputs).toMatchObject({
      'exit-code': '1',
      'deterministic-failures': '1',
      'flaky-count': '0',
      'quarantined-count': '0',
    });
    expect(fs.existsSync(r.files.quarantine)).toBe(false);
  });

  test('state kept between runs: a re-run of one commit with a different outcome is flaky', () => {
    const sha = {
      GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567',
      GITHUB_EVENT_NAME: 'push',
    };
    const nextRun = (name, xml, code, env) => {
      fs.rmSync(path.join(tmp, 'junit.xml'), { force: true });
      return runAction({ command: testCommand(name, xml, code) }, env);
    };

    // Green on the commit, then red on a re-run of the same commit.
    expect(nextRun('run1.js', PASSING.replace('"ok"', '"bad"'), 0, sha).status).toBe(0);
    const flaky = nextRun('run2.js', FAILING, 1, sha);
    expect(flaky.status).toBe(0);
    expect(flaky.outputs).toMatchObject({
      'deterministic-failures': '0',
      'flaky-count': '1',
      'quarantined-count': '1',
    });
    expect(flaky.log).toContain('passed and failed on the same commit (0123456789ab)');
    const quarantine = JSON.parse(fs.readFileSync(flaky.files.quarantine, 'utf8'));
    expect(Object.keys(quarantine.quarantined)).toEqual(['s::bad']);

    // On a later commit the quarantined test may fail without blocking...
    const later = {
      GITHUB_SHA: 'fedcba9876543210fedcba9876543210fedcba98',
      GITHUB_EVENT_NAME: 'push',
    };
    const quarantined = nextRun('run3.js', FAILING, 1, later);
    expect(quarantined.status).toBe(0);
    expect(quarantined.outputs).toMatchObject({ 'flaky-count': '1', 'quarantined-count': '1' });

    // ...unless fail-on-flaky is set.
    fs.rmSync(path.join(tmp, 'junit.xml'), { force: true });
    const strict = runAction(
      { command: testCommand('run4.js', FAILING, 1), 'fail-on-flaky': 'true' },
      later
    );
    expect(strict.status).toBe(1);
    expect(strict.log).toContain(
      '::error::Gate failed: fail-on-flaky is set and 1 flaky or quarantined test failed in this run: s::bad.'
    );

    const history = JSON.parse(fs.readFileSync(strict.files.history, 'utf8'));
    expect(history.version).toBe(2);
    expect(history.runs).toBe(4);
    expect(history.tests['s::bad'].outcomes.map((o) => o.outcome)).toEqual([
      'pass',
      'fail',
      'fail',
      'fail',
    ]);
  });

  test('a run whose SHA is not the tested commit gives no same-commit evidence', () => {
    // pull_request_target runs carry the base branch SHA for every pull request.
    const env = {
      GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567',
      GITHUB_EVENT_NAME: 'pull_request_target',
    };
    const first = runAction(
      { command: testCommand('run1.js', PASSING.replace('"ok"', '"bad"'), 0) },
      env
    );
    expect(first.status).toBe(0);
    fs.rmSync(path.join(tmp, 'junit.xml'), { force: true });
    const second = runAction({ command: testCommand('run2.js', FAILING, 1) }, env);

    expect(second.status).toBe(1);
    expect(second.outputs).toMatchObject({
      'deterministic-failures': '1',
      'flaky-count': '0',
      'quarantined-count': '0',
    });
    expect(second.log).toContain('This run was triggered by "pull_request_target"');
    expect(fs.existsSync(second.files.quarantine)).toBe(false);
    const history = JSON.parse(fs.readFileSync(second.files.history, 'utf8'));
    expect(history.tests['s::bad'].outcomes).toEqual([
      { sha: null, outcome: 'pass' },
      { sha: null, outcome: 'fail' },
    ]);
  });

  test.each([
    ['min-runs', '0'],
    ['quarantine-threshold', 'two'],
  ])('an invalid %s fails the step before the command runs', (name, value) => {
    const marker = path.join(tmp, 'ran');
    const command = script(
      'mark.js',
      `require('fs').writeFileSync(${JSON.stringify(marker)}, '');`
    );
    const r = runAction({ command, [name]: value });

    expect(r.status).toBe(1);
    expect(r.log).toContain(
      `::error::Input "${name}" must be a whole number of at least 1, got "${value}".`
    );
    expect(fs.existsSync(marker)).toBe(false);
    expect(Object.keys(r.outputs).sort()).toEqual(ALL_OUTPUTS);
  });

  test('a non-zero exit with only passing results fails the step', () => {
    const r = runAction({ command: testCommand('crash.js', PASSING, 2) });

    expect(r.status).toBe(1);
    expect(r.log).toMatch(/::error::Gate failed: test command exited 2 but none of the 1 parsed/);
    expect(r.log).not.toMatch(/gate passes/i);
    expect(Object.keys(r.outputs).sort()).toEqual(ALL_OUTPUTS);
    expect(r.outputs['exit-code']).toBe('2');
  });

  test('a non-zero exit with an empty result file fails the step', () => {
    const r = runAction({ command: testCommand('empty.js', '<testsuite></testsuite>', 1) });

    expect(r.status).toBe(1);
    expect(r.log).toMatch(/exited 1 but no test cases were parsed/);
  });

  test('a command that does not exist fails and a leftover result file is not used', () => {
    fs.writeFileSync(path.join(tmp, 'junit.xml'), PASSING);
    const r = runAction({ command: 'no-such-binary-flaky-gate-xyz --flag' });

    expect(r.status).toBe(1);
    expect(r.log).toMatch(/::error::Result file ".*junit\.xml" is stale/);
    expect(r.log).not.toMatch(/Parsed \d+ tests/);
    expect(Object.keys(r.outputs).sort()).toEqual(ALL_OUTPUTS);
    expect(r.outputs['exit-code']).not.toBe('0');
    expect(fs.existsSync(r.files.history)).toBe(false);
  });

  // cmd.exe has no way to end without an exit code, so these two need a POSIX shell.
  const posixTest = IS_WINDOWS ? test.skip : test;

  posixTest('a command killed by a signal is reported as killed, not as "exited -1"', () => {
    fs.writeFileSync(path.join(tmp, 'junit.xml'), PASSING);
    const r = runAction({ command: 'kill -9 $$' });

    expect(r.status).toBe(1);
    expect(r.outputs['exit-code']).toBe('-1');
    expect(r.log).toContain('Test command was terminated by a signal without an exit code.');
    expect(r.log).toMatch(
      /::error::Result file ".*junit\.xml" is stale: .* and was terminated by a signal without an exit code\)/
    );
    expect(r.log).not.toMatch(/exited -1/);
  });

  posixTest('a command killed after writing failing results fails on the blocking test', () => {
    const r = runAction({ command: `${testCommand('write.js', FAILING, 0)} && kill -9 $$` });

    expect(r.status).toBe(1);
    expect(r.outputs['exit-code']).toBe('-1');
    expect(r.outputs['deterministic-failures']).toBe('1');
    expect(r.log).toContain(
      '::error::Gate failed: 1 test failed in this run with no evidence of flakiness: s::bad.'
    );
    expect(r.log).not.toMatch(/exited -1/);
  });

  posixTest('a command killed after writing excused failures says so in the pass message', () => {
    fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'state', 'quarantine.json'),
      JSON.stringify({ version: 1, quarantined: { 's::bad': {} } })
    );
    const r = runAction({ command: `${testCommand('write.js', FAILING, 0)} && kill -9 $$` });

    expect(r.status).toBe(0);
    expect(r.outputs['exit-code']).toBe('-1');
    expect(r.outputs['flaky-count']).toBe('1');
    expect(r.log).toContain(
      'Test command was terminated by a signal without an exit code; 1 test failed in this run ' +
        'and none blocks the gate (0 flaky by history, 1 quarantined). Gate passes.'
    );
    expect(r.log).not.toMatch(/exited -1/);
  });

  test('a working directory that does not exist fails with a clear message', () => {
    const r = runAction({
      command: testCommand('pass.js', PASSING, 0),
      workdir: path.join(tmp, 'no-such-dir'),
    });

    expect(r.status).toBe(1);
    expect(r.log).toContain('::error::Test command could not be started: ');
    expect(r.log).toMatch(
      /: the working directory ".*no-such-dir" does not exist or is not a directory/
    );
    expect(r.log).not.toContain('ENOENT');
    expect(Object.keys(r.outputs).sort()).toEqual(ALL_OUTPUTS);
    expect(r.outputs['exit-code']).toBe('-1');
  });

  test('a missing result file fails with a clear message instead of ENOENT', () => {
    const r = runAction({ command: script('noop.js', 'process.exit(0);') });

    expect(r.status).toBe(1);
    expect(r.log).toMatch(/::error::Result file ".*junit\.xml" does not exist/);
    expect(r.log).not.toContain('ENOENT');
    expect(Object.keys(r.outputs).sort()).toEqual(ALL_OUTPUTS);
  });

  test('an unsupported result-format fails without running the command', () => {
    const marker = path.join(tmp, 'ran');
    const r = runAction({
      command: script('mark.js', `require('fs').writeFileSync(${JSON.stringify(marker)}, '');`),
      'result-format': 'tap',
    });

    expect(r.status).toBe(1);
    expect(r.log).toContain('::error::Unsupported result-format "tap". Supported values: junit.');
    expect(fs.existsSync(marker)).toBe(false);
    expect(Object.keys(r.outputs).sort()).toEqual(ALL_OUTPUTS);
  });
});

describe('gate verdict in the report', () => {
  test('a passing run says so at the top of the job summary and of the saved report', () => {
    const r = runAction({ command: testCommand('pass.js', PASSING, 0) });

    expect(r.status).toBe(0);
    expect(r.report).toMatch(
      /^## Flaky Gate Report\n\n\*\*Gate passed\.\*\* The test command exited 0\.\n\n\| Metric/
    );
    expect(r.summary).toBe(`${r.report}\n`);
    expect(r.log).toContain('**Gate passed.** The test command exited 0.');
  });

  test('a failed gate gives the reason of the error annotation, with the exit code', () => {
    const r = runAction({ command: testCommand('crash.js', PASSING, 3) });

    expect(r.status).toBe(1);
    const [, reason] = r.log.match(/^::error::(Gate failed: test command exited 3 .*)$/m);
    expect(r.report.split('\n').slice(0, 7)).toEqual([
      '## Flaky Gate Report',
      '',
      '**Gate failed.** The test command exited 3.',
      '',
      `- \`${reason}\``,
      '',
      '| Metric | Value |',
    ]);
    expect(r.summary).toBe(`${r.report}\n`);
  });

  test('a quarantined failure under fail-on-flaky is reported as failing the gate', () => {
    fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'state', 'quarantine.json'),
      JSON.stringify({ version: 1, quarantined: { 's::bad': {} } })
    );
    const r = runAction({
      command: testCommand('fail.js', FAILING, 1),
      'fail-on-flaky': 'true',
    });

    expect(r.status).toBe(1);
    expect(r.report).toContain('**Gate failed.** The test command exited 1.');
    expect(r.report).toContain('`fail-on-flaky` is set, so they fail the gate.');
    expect(r.report).not.toContain('only when');
  });
});

describe('a step that fails before it has results', () => {
  const NOT_RUN = 'was not run';
  const mark = () => script('mark.js', `require('fs').writeFileSync('ran', '');`);

  /** The reason without the quoted command: what the report says for a failed start. */
  const withoutCommand = (reason) => reason.replace(/: ".*" \(workdir: /, ' (workdir: ');

  test.each([
    [
      'the command crashed without writing a result file',
      () => ({ command: script('crash.js', 'process.exit(2);') }),
      /^Result file ".*junit\.xml" does not exist/,
      'exited 2',
    ],
    [
      'the result file is left over from an earlier run',
      () => {
        const file = path.join(tmp, 'junit.xml');
        fs.writeFileSync(file, PASSING);
        const old = new Date(Date.now() - 60 * 60 * 1000);
        fs.utimesSync(file, old, old);
        return { command: script('noop.js', 'process.exit(0);') };
      },
      /^Result file ".*junit\.xml" is stale/,
      'exited 0',
    ],
    [
      'the result file is malformed',
      () => ({ command: testCommand('cut.js', '<testsuite><testcase name="a"', 1) }),
      /^Result file ".*junit\.xml" is not a usable JUnit XML report/,
      'exited 1',
    ],
    [
      'the result file is a directory',
      () => ({ command: script('dir.js', `require('fs').mkdirSync('junit.xml');`) }),
      /junit\.xml/,
      'exited 0',
    ],
    [
      'a count input is not a number',
      () => ({ command: mark(), 'min-runs': 'three' }),
      /^Input "min-runs" must be a whole number/,
      NOT_RUN,
    ],
    [
      'a boolean input is not a boolean',
      () => ({ command: mark(), 'fail-on-flaky': 'maybe' }),
      /fail-on-flaky/,
      NOT_RUN,
    ],
    [
      'the result format is not supported',
      () => ({ command: mark(), 'result-format': 'tap' }),
      /^Unsupported result-format "tap"/,
      NOT_RUN,
    ],
    [
      'the working directory does not exist',
      () => ({ command: mark(), workdir: path.join(tmp, 'no-such-dir') }),
      /^Test command could not be started: "/,
      NOT_RUN,
      // The report leaves the command out; see the test below.
      withoutCommand,
    ],
  ])(
    '%s: the job summary and the saved report give the verdict and the reason',
    (_, inputs, reasonPattern, commandExit, reported = (reason) => reason) => {
      const r = runAction(inputs());

      expect(r.status).toBe(1);
      const errors = r.log.match(/^::error::.*$/gm);
      expect(errors).toHaveLength(1);
      const reason = errors[0].slice('::error::'.length);
      expect(reason).toMatch(reasonPattern);
      expect(r.report).toBe(
        [
          '## Flaky Gate Report',
          '',
          `**Gate failed.** The test command ${commandExit}.`,
          '',
          `- \`${reported(reason)}\``,
          '',
          'The step failed before it could finish a full report, so this one has no counts.',
        ].join('\n')
      );
      expect(r.summary).toBe(`${r.report}\n`);
      expect(r.log).toContain(`**Gate failed.** The test command ${commandExit}.`);
      expect(fs.existsSync(path.join(tmp, 'ran'))).toBe(false);
      expect(Object.keys(r.outputs).sort()).toEqual(ALL_OUTPUTS);
    }
  );

  // The report is also sent to the issues API as a PR comment, which is not
  // masked, so the command stays out of it: a workflow may have interpolated a
  // secret into it.
  test('the report of a command that could not be started leaves the command out', () => {
    const command = `${mark()} --token SUPERSECRETVALUE`;
    const r = runAction({ command, workdir: path.join(tmp, 'no-such-dir') });

    expect(r.status).toBe(1);
    expect(r.log).toContain('SUPERSECRETVALUE');
    expect(r.report).not.toContain('SUPERSECRETVALUE');
    expect(r.report).not.toContain('--token');
    expect(r.summary).not.toContain('SUPERSECRETVALUE');
    expect(r.report).toContain('- `Test command could not be started (workdir: ');
    expect(r.report).toContain('does not exist or is not a directory`');
  });

  test('a required input that is missing is reported too', () => {
    const r = runAction({});

    expect(r.status).toBe(1);
    expect(r.log).toContain('::error::flaky-gate failed: Input required and not supplied: command');
    expect(r.report).toContain('**Gate failed.** The test command was not run.');
    expect(r.report).toContain('- `flaky-gate failed: Input required and not supplied: command`');
    expect(r.summary).toBe(`${r.report}\n`);
  });
});

describe('text from the results', () => {
  // A test whose name has a line break followed by what the runner would read
  // as a command, and whose failure message is markdown and HTML.
  const HOSTILE =
    '<testsuite><testcase classname="s" name="evil&#10;::error file=README.md,line=1::forged annotation">' +
    '<failure type="E">oops | &lt;img src=x&gt; @octocat `[a](https://example.test)</failure>' +
    '</testcase></testsuite>';

  test('cannot write workflow commands to the log or markup to the report', () => {
    const r = runAction({ command: testCommand('hostile.js', HOSTILE, 1) });

    expect(r.status).toBe(1);
    expect(r.outputs['deterministic-failures']).toBe('1');
    expect(r.log).toContain('forged annotation');
    const commands = r.log.split(/\r?\n/).filter((line) => /^\s*(::|##\[)/.test(line));
    // The one command in the log is the gate's own error, on one line.
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/^::error::Gate failed: 1 test failed in this run/);

    const summary = fs.readFileSync(r.files.summary, 'utf8');
    expect(summary).toContain(
      '- `s::evil ::error file=README.md,line=1::forged annotation`: ' +
        "`oops | <img src=x> @octocat '[a](https://example.test)`"
    );
  });
});

describe('output of the command', () => {
  test('stdout and stderr reach the log unchanged, between the start and end lines', () => {
    const noisy = script(
      'noisy.js',
      // Bare \n line endings and an unterminated last line.
      `process.stdout.write('out-line-1\\nout-line-2\\n');` +
        `process.stderr.write('err-line-1\\nerr-tail');` +
        `require('fs').writeFileSync('junit.xml', ${JSON.stringify(PASSING)});`
    );
    const r = runAction({ command: noisy });

    expect(r.status).toBe(0);
    expect(r.log).toContain('out-line-1\nout-line-2\n');
    expect(r.log).toContain('err-line-1\nerr-tail');
    const started = r.log.indexOf('Running: ');
    const output = r.log.indexOf('out-line-1');
    const ended = r.log.indexOf('Test command exited 0.');
    expect(started).toBeGreaterThanOrEqual(0);
    expect(output).toBeGreaterThan(started);
    expect(ended).toBeGreaterThan(output);
  });

  test('the command reads end-of-file on stdin instead of waiting for input', () => {
    const reader = script(
      'reader.js',
      `let seen = 0; process.stdin.on('data', (d) => { seen += d.length; });` +
        `process.stdin.on('end', () => {` +
        `require('fs').writeFileSync('stdin.txt', String(seen));` +
        `require('fs').writeFileSync('junit.xml', ${JSON.stringify(PASSING)}); });`
    );
    const r = runAction(
      { command: reader },
      {},
      { spawnOptions: { input: 'not for the command' } }
    );

    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(tmp, 'stdin.txt'), 'utf8')).toBe('0');
  });

  test('a large output with bare \\n line endings is not held in memory by the action', () => {
    // Loaded into the action's process only: records its peak memory on exit.
    const probe = path.join(tmp, 'probe.js');
    const peakFile = path.join(tmp, 'peak-rss');
    fs.writeFileSync(
      probe,
      `process.on('exit', () => require('fs').writeFileSync(${JSON.stringify(peakFile)}, ` +
        `String(process.resourceUsage().maxRSS)));`
    );
    const logFile = path.join(tmp, 'action.log');

    /** Run the action on `megabytes` MB of 100-byte lines; returns its peak memory in MB. */
    function peakMegabytes(megabytes) {
      const command = script(
        `print-${megabytes}.js`,
        `const chunk = ('x'.repeat(99) + '\\n').repeat(10486);` +
          `let left = ${megabytes};` +
          `(function write() {` +
          `  while (left-- > 0) { if (!process.stdout.write(chunk)) return process.stdout.once('drain', write); }` +
          `  require('fs').writeFileSync('junit.xml', ${JSON.stringify(PASSING)});` +
          `})();`
      );
      fs.rmSync(peakFile, { force: true });
      const log = fs.openSync(logFile, 'w');
      let r;
      try {
        r = runAction(
          { command },
          {},
          { nodeArgs: ['--require', probe], spawnOptions: { stdio: ['ignore', log, log] } }
        );
      } finally {
        fs.closeSync(log);
      }

      expect(r.status).toBe(0);
      expect(r.outputs['exit-code']).toBe('0');
      expect(fs.statSync(logFile).size).toBeGreaterThanOrEqual(megabytes * 1024 * 1024);
      const peak = Number(fs.readFileSync(peakFile, 'utf8')) / 1024;
      expect(peak).toBeGreaterThan(0);
      return peak;
    }

    // The same action, probe and command, once printing nothing and once
    // printing MEGABYTES MB: an action that kept the output would peak higher
    // by more than the size of the output; one that lets the command write
    // straight to the log peaks the same either way. Comparing the two runs
    // keeps the check independent of how much memory Node itself needs.
    const MEGABYTES = 48;
    const quiet = peakMegabytes(0);
    const verbose = peakMegabytes(MEGABYTES);

    expect(verbose - quiet).toBeLessThan(MEGABYTES / 2);
  });
});

describe('command runs through a shell', () => {
  test('&& chains commands', () => {
    const first = script('first.js', `require('fs').writeFileSync('first-ran', '');`);
    const second = testCommand('second.js', PASSING, 0);
    const r = runAction({ command: `${first} && ${second}` });

    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(tmp, 'first-ran'))).toBe(true);
    expect(r.log).toContain('Parsed 1 tests');
  });

  test('&& stops at the first failing command and its exit code is reported', () => {
    const first = script('first.js', 'process.exit(5);');
    const second = testCommand('second.js', PASSING, 0);
    const r = runAction({ command: `${first} && ${second}` });

    expect(r.status).toBe(1);
    expect(r.outputs['exit-code']).toBe('5');
    expect(fs.existsSync(path.join(tmp, 'junit.xml'))).toBe(false);
  });

  test('a multi-line command is never cut short to its first line', () => {
    // Line 1 alone looks like a green run; line 2 is the one that fails.
    const first = testCommand('first.js', PASSING, 0);
    const second = script(
      'second.js',
      `require('fs').writeFileSync('second-ran', ''); process.exit(7);`
    );
    const r = runAction({ command: `${first}\n${second}` });

    expect(r.status).toBe(1);
    expect(r.log).not.toMatch(/gate passes/i);
    expect(Object.keys(r.outputs).sort()).toEqual(ALL_OUTPUTS);
    if (IS_WINDOWS) {
      // cmd.exe would drop line 2, so the command is rejected before it runs.
      expect(r.log).toContain('::error::Multi-line "command" values are not supported on Windows');
      expect(r.outputs['exit-code']).toBe('-1');
      expect(fs.existsSync(path.join(tmp, 'junit.xml'))).toBe(false);
      expect(fs.existsSync(path.join(tmp, 'second-ran'))).toBe(false);
    } else {
      expect(fs.existsSync(path.join(tmp, 'second-ran'))).toBe(true);
      expect(r.outputs['exit-code']).toBe('7');
      expect(r.log).toContain('test command exited 7 but none of the 1 parsed test(s) failed');
    }
  });

  test('pipes and redirects work', () => {
    const emit = script('emit.js', `process.stdout.write(${JSON.stringify(PASSING)});`);
    const passThrough = script('pass-through.js', 'process.stdin.pipe(process.stdout);');
    const r = runAction({ command: `${emit} | ${passThrough} > junit.xml` });

    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(tmp, 'junit.xml'), 'utf8')).toBe(PASSING);
    expect(r.log).toContain('Parsed 1 tests');
  });

  test('environment variables are expanded', () => {
    const reference = IS_WINDOWS ? '%FLAKY_GATE_E2E_VALUE%' : '$FLAKY_GATE_E2E_VALUE';
    const record = script(
      'record.js',
      `require('fs').writeFileSync('arg.txt', process.argv[2]);` +
        `require('fs').writeFileSync('junit.xml', ${JSON.stringify(PASSING)});`
    );
    const r = runAction(
      { command: `${record} ${reference}` },
      { FLAKY_GATE_E2E_VALUE: 'expanded-value' }
    );

    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(tmp, 'arg.txt'), 'utf8')).toBe('expanded-value');
  });
});

describe('github-token input', () => {
  test('is not visible to the command, while other variables are', () => {
    const record = script(
      'env.js',
      `const seen = Object.keys(process.env).filter((k) => /github-token/i.test(k));` +
        `require('fs').writeFileSync('env.json', JSON.stringify({ seen, all: JSON.stringify(process.env), keep: process.env.FLAKY_GATE_E2E_KEEP }));` +
        `require('fs').writeFileSync('junit.xml', ${JSON.stringify(PASSING)});`
    );
    const r = runAction(
      { command: record, 'github-token': 'ghp_e2e_fake_token_value' },
      { FLAKY_GATE_E2E_KEEP: 'kept' }
    );

    expect(r.status).toBe(0);
    const seen = JSON.parse(fs.readFileSync(path.join(tmp, 'env.json'), 'utf8'));
    expect(seen.seen).toEqual([]);
    expect(seen.all).not.toContain('ghp_e2e_fake_token_value');
    expect(seen.keep).toBe('kept');
  });
});
