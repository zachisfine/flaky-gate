'use strict';

/**
 * The state files and the inputs, driven through `run` with fake toolkit
 * objects: test ids named like Object.prototype members, state files that are
 * damaged or in another format version, strict boolean inputs, and the rule
 * that every path input is resolved against the workspace.
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { run, readBool, readCount } = require('../src/gate');
const { loadHistory } = require('../src/history');

const OUTPUT_NAMES = ['deterministic-failures', 'exit-code', 'flaky-count', 'quarantined-count'];
const PROTOTYPE_IDS = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'];

let tmp;

beforeEach(() => {
  // Resolved, so that a path built from it is the one a state file is written
  // to even when the temporary directory is reached through a link.
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-stores-')));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A report without suite or class names, so that a test id is the bare test name. */
function junit(cases) {
  const body = Object.entries(cases)
    .map(([name, outcome]) => {
      const open = `<testcase name="${name}"`;
      if (outcome === 'pass') return `${open}/>`;
      return `${open}><failure message="${outcome === 'fail' ? 'boom' : outcome}"/></testcase>`;
    })
    .join('\n');
  return `<?xml version="1.0"?>\n<testsuite>\n${body}\n</testsuite>\n`;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** A history file in which every id has the outcomes of `pattern` ("P"/"F", oldest first). */
function writeHistory(file, ids, pattern) {
  const tests = ids
    .map((id) => {
      const outcomes = [...pattern].map((c, i) => ({
        sha: `old${i}`,
        outcome: c === 'P' ? 'pass' : 'fail',
      }));
      return `${JSON.stringify(id)}:${JSON.stringify({ lastRun: pattern.length, outcomes })}`;
    })
    .join(',');
  // Written as text: an object literal cannot hold "__proto__" as a key.
  writeFile(file, `{"version":2,"runs":${pattern.length},"tests":{${tests}}}`);
}

/**
 * Build a run. `inputs` are given as the user writes them; `workspace` is the
 * directory relative ones are resolved against. `command` stands in for the
 * test command: it gets the directory it was started in and returns the exit
 * code.
 */
function setup({ inputs = {}, command = () => 0, workspace = tmp } = {}) {
  const values = { command: 'run-tests', ...inputs };
  const calls = { outputs: {}, failed: [], info: [], warnings: [], state: {}, cwd: [] };
  const core = {
    getInput: (name) => (values[name] === undefined ? '' : String(values[name])),
    setOutput: (name, value) => {
      calls.outputs[name] = value;
    },
    setFailed: (message) => calls.failed.push(message),
    info: (message) => calls.info.push(message),
    warning: (message) => calls.warnings.push(message),
    setSecret: () => {},
    saveState: (name, value) => {
      calls.state[name] = value;
    },
  };
  const spawn = (_file, _args, options) => {
    const child = new EventEmitter();
    calls.cwd.push(options.cwd);
    setImmediate(() => child.emit('close', command(options.cwd), null));
    return child;
  };
  return {
    calls,
    go: () =>
      run({
        core,
        spawn,
        github: { context: { sha: 'abc123', eventName: 'push' } },
        env: { PATH: '/usr/bin' },
        platform: 'linux',
        workspace,
      }),
  };
}

function expectAllOutputsSet(calls) {
  expect(Object.keys(calls.outputs).sort()).toEqual(OUTPUT_NAMES);
  for (const name of OUTPUT_NAMES) expect(Number.isInteger(calls.outputs[name])).toBe(true);
}

describe('test ids named like Object.prototype members', () => {
  const results = (outcome) => junit(Object.fromEntries(PROTOTYPE_IDS.map((id) => [id, outcome])));

  function runWith(outcome, inputs = {}) {
    const t = setup({
      inputs: { 'result-file': 'junit.xml', ...inputs },
      command: () => {
        writeFile(path.join(tmp, 'junit.xml'), results(outcome));
        return outcome === 'pass' ? 0 : 1;
      },
    });
    return t;
  }

  test('passing: they are recorded like any other test', async () => {
    const t = runWith('pass');
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.info).toContain(
      `All ${PROTOTYPE_IDS.length} parsed test(s) passed. Gate passes.`
    );
    const history = readJson(path.join(tmp, '.flaky-gate-history.json'));
    expect(Object.keys(history.tests).sort()).toEqual([...PROTOTYPE_IDS].sort());
    for (const id of PROTOTYPE_IDS) {
      expect(history.tests[id]).toEqual({
        lastRun: 1,
        outcomes: [{ sha: 'abc123', outcome: 'pass' }],
      });
    }
  });

  test('failing without history: each one blocks the gate and none is quarantined', async () => {
    const t = runWith('fail');
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toMatch(/^Gate failed: 5 tests failed in this run with no evidence/);
    for (const id of PROTOTYPE_IDS) expect(t.calls.failed[0]).toContain(id);
    expect(t.calls.outputs).toEqual({
      'exit-code': 1,
      'flaky-count': 0,
      'deterministic-failures': PROTOTYPE_IDS.length,
      'quarantined-count': 0,
    });
    expect(t.calls.state.report).toContain('## Flaky Gate Report');
    expect(fs.existsSync(path.join(tmp, '.flaky-gate-quarantine.json'))).toBe(false);
  });

  test('failing with a flaky history: each one is excused, quarantined and reported', async () => {
    writeHistory(path.join(tmp, '.flaky-gate-history.json'), PROTOTYPE_IDS, 'PFP');
    const t = runWith('fail');
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.warnings).toEqual([]);
    expect(t.calls.outputs).toEqual({
      'exit-code': 1,
      'flaky-count': PROTOTYPE_IDS.length,
      'deterministic-failures': 0,
      'quarantined-count': PROTOTYPE_IDS.length,
    });
    const quarantine = readJson(path.join(tmp, '.flaky-gate-quarantine.json'));
    expect(quarantine.version).toBe(1);
    expect(Object.keys(quarantine.quarantined).sort()).toEqual([...PROTOTYPE_IDS].sort());
    for (const id of PROTOTYPE_IDS) {
      expect(quarantine.quarantined[id].reason).toMatch(/^auto-detected flaky: /);
      expect(t.calls.state.report).toContain(id);
    }
    const history = readJson(path.join(tmp, '.flaky-gate-history.json'));
    expect(history.tests.constructor.outcomes.map((o) => o.outcome)).toEqual([
      'pass',
      'fail',
      'pass',
      'fail',
    ]);
  });

  test('a quarantine file listing them excuses exactly them', async () => {
    writeFile(
      path.join(tmp, '.flaky-gate-quarantine.json'),
      '{"version":1,"quarantined":{"__proto__":{"reason":"manual"},"toString":{}}}'
    );
    const t = runWith('fail', { 'update-quarantine': 'false' });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toMatch(/^Gate failed: 3 tests failed in this run/);
    expect(t.calls.failed[0]).not.toContain('__proto__');
    expect(t.calls.outputs).toMatchObject({
      'flaky-count': 2,
      'deterministic-failures': 3,
      'quarantined-count': 2,
    });
  });

  test('nothing leaks onto Object.prototype', async () => {
    writeHistory(path.join(tmp, '.flaky-gate-history.json'), PROTOTYPE_IDS, 'PFP');
    await runWith('fail').go();

    expect({}.outcomes).toBeUndefined();
    expect({}.lastRun).toBeUndefined();
    expect({}.reason).toBeUndefined();
    expect(Object.keys(Object.prototype)).toEqual([]);
  });

  test('a failure message that is the name of a prototype member is reported as text', async () => {
    const t = setup({
      inputs: { 'result-file': 'junit.xml' },
      command: () => {
        writeFile(
          path.join(tmp, 'junit.xml'),
          junit({ 'suite a': '__proto__', 'suite b': 'constructor', 'suite c': 'toString' })
        );
        return 1;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toMatch(/^Gate failed: 3 tests failed in this run/);
    expectAllOutputsSet(t.calls);
    expect(t.calls.outputs['deterministic-failures']).toBe(3);
    expect(t.calls.state.report).toContain('__proto__');
    // Failure messages are not stored.
    const stored = fs.readFileSync(path.join(tmp, '.flaky-gate-history.json'), 'utf8');
    expect(stored).not.toContain('__proto__');
  });
});

describe('state files that are damaged or in another format version', () => {
  function failingRun(inputs = {}) {
    const t = setup({
      inputs: { 'result-file': 'junit.xml', ...inputs },
      command: () => {
        writeFile(path.join(tmp, 'junit.xml'), junit({ t: 'fail', u: 'pass' }));
        return 1;
      },
    });
    return t;
  }

  test('a partly damaged history file is reported, used as far as it goes and rewritten clean', async () => {
    const historyFile = path.join(tmp, '.flaky-gate-history.json');
    writeFile(
      historyFile,
      JSON.stringify({
        version: 2,
        runs: 3,
        tests: {
          t: {
            lastRun: 3,
            outcomes: [
              { sha: 'a', outcome: 'pass' },
              { sha: 'b', outcome: 'fail' },
              { sha: 'c', outcome: 'pass' },
            ],
          },
          broken: 'x',
          u: { lastRun: 3, outcomes: [{ sha: 'a', outcome: 'pass' }, 'junk'] },
        },
      })
    );
    const t = failingRun();
    await t.go();

    expect(t.calls.warnings).toEqual([
      `History file "${historyFile}" is damaged: 1 test entry without usable outcomes dropped ` +
        '("broken"); 1 test entry with invalid outcomes, commit ids or run numbers kept without ' +
        'the invalid parts. What could be read is used, and the file is rewritten from it.',
    ]);
    // The intact entry still counts as evidence: the failure is flaky, not blocking.
    expect(t.calls.failed).toEqual([]);
    expect(t.calls.outputs).toMatchObject({ 'flaky-count': 1, 'deterministic-failures': 0 });
    expect(readJson(historyFile)).toEqual({
      version: 2,
      runs: 4,
      tests: {
        t: {
          lastRun: 4,
          outcomes: [
            { sha: 'a', outcome: 'pass' },
            { sha: 'b', outcome: 'fail' },
            { sha: 'c', outcome: 'pass' },
            { sha: 'abc123', outcome: 'fail' },
          ],
        },
        u: {
          lastRun: 4,
          outcomes: [
            { sha: 'a', outcome: 'pass' },
            { sha: 'abc123', outcome: 'pass' },
          ],
        },
      },
    });
    // The rewritten file loads without a complaint, here and in the next run.
    expect(loadHistory(historyFile).notice).toBeNull();
    // That run writes a report of another size: one identical to the report
    // already there could be taken for a leftover of the first run, and the
    // gate would then stop before it reads the history.
    const next = setup({
      inputs: { 'result-file': 'junit.xml' },
      command: () => {
        writeFile(path.join(tmp, 'junit.xml'), junit({ t: 'fail', u: 'pass', v: 'pass' }));
        return 1;
      },
    });
    await next.go();
    expect(next.calls.warnings).toEqual([]);
    expect(next.calls.failed).toEqual([]);
    const reread = readJson(historyFile);
    expect(reread.runs).toBe(5);
    expect(Object.keys(reread.tests)).toEqual(['t', 'u', 'v']);
    expect(reread.tests.t.outcomes).toHaveLength(5);
  });

  test.each([
    ['not JSON', '{"version":2,"runs":', /is not valid JSON; starting with an empty history/],
    ['version 1', '{"version":1,"tests":{}}', /has format version 1, not 2/],
    ['a newer version', '{"version":3,"runs":1,"tests":{}}', /has format version 3, not 2/],
    ['an array', '[]', /has format version unknown, not 2/],
    ['"tests" as a list', '{"version":2,"runs":1,"tests":[]}', /"tests" is not an object/],
  ])(
    'a history file that is %s is a visible warning, never a crash, and the failure blocks',
    async (_name, contents, warning) => {
      const historyFile = path.join(tmp, '.flaky-gate-history.json');
      writeFile(historyFile, contents);
      const t = failingRun();
      await t.go();

      expect(t.calls.warnings).toHaveLength(1);
      expect(t.calls.warnings[0]).toMatch(warning);
      expect(t.calls.warnings[0]).toContain(historyFile);
      expect(t.calls.failed).toHaveLength(1);
      expect(t.calls.failed[0]).toMatch(/^Gate failed: 1 test failed in this run/);
      expect(t.calls.failed.join('\n')).not.toMatch(/TypeError|flaky-gate failed/);
      expectAllOutputsSet(t.calls);
      expect(readJson(historyFile).version).toBe(2);
      expect(Object.keys(readJson(historyFile).tests)).toEqual(['t', 'u']);
    }
  );

  test.each([
    [
      'a newer version',
      '{"version":2,"quarantined":{"t":{"reason":"manual"}}}',
      /version 2, not 1/,
    ],
    ['a list of ids', '{"version":1,"quarantined":["t"]}', /does not have a "quarantined" object/],
    ['not JSON', '{"version":1,"quarantined":{"t":', /is not valid JSON/],
  ])(
    'a quarantine file that is %s is a visible warning, excuses nothing and is left untouched',
    async (_name, contents, warning) => {
      const quarantineFile = path.join(tmp, '.flaky-gate-quarantine.json');
      writeFile(quarantineFile, contents);
      // Flaky by history: without the guard the run would write a new quarantine file.
      writeHistory(path.join(tmp, '.flaky-gate-history.json'), ['t'], 'PFP');
      const t = failingRun();
      await t.go();

      expect(t.calls.warnings).toHaveLength(1);
      expect(t.calls.warnings[0]).toMatch(warning);
      expect(t.calls.warnings[0]).toMatch(
        /no test is treated as quarantined\. The file is left as it is: this run writes nothing to it\./
      );
      expect(fs.readFileSync(quarantineFile, 'utf8')).toBe(contents);
      expect(fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      expect(t.calls.failed.join('\n')).not.toMatch(/TypeError|flaky-gate failed/);
      expect(t.calls.outputs['quarantined-count']).toBe(0);
      expectAllOutputsSet(t.calls);
    }
  );

  test('quarantine entries that are not objects are reported, honoured and saved as entries', async () => {
    const quarantineFile = path.join(tmp, '.flaky-gate-quarantine.json');
    writeFile(
      quarantineFile,
      '{"version":1,"quarantined":{"t":"flaky, see ticket 123","gone":7,"u":{"reason":"manual"}}}'
    );
    const t = failingRun();
    await t.go();

    expect(t.calls.warnings).toEqual([
      `Quarantine file "${quarantineFile}": 2 entries have a value that is not an object ` +
        '("t", "gone"). Their tests are still quarantined; a text value is kept as the reason, ' +
        'any other value is read as an entry without details, and the file is written that ' +
        'way the next time it is saved. Write each entry as "<test id>": { "reason": "..." }.',
    ]);
    // The failing test is excused by its entry.
    expect(t.calls.failed).toEqual([]);
    expect(t.calls.outputs).toMatchObject({ 'flaky-count': 1, 'deterministic-failures': 0 });
    expect(readJson(quarantineFile)).toEqual({
      version: 1,
      quarantined: {
        t: { reason: 'flaky, see ticket 123' },
        gone: { missedRuns: 1 },
        u: { reason: 'manual' },
      },
    });
  });

  test('every state file written carries its format version', async () => {
    writeHistory(path.join(tmp, '.flaky-gate-history.json'), ['t'], 'PFP');
    await failingRun().go();

    expect(readJson(path.join(tmp, '.flaky-gate-history.json')).version).toBe(2);
    expect(readJson(path.join(tmp, '.flaky-gate-quarantine.json')).version).toBe(1);
    expect(fs.readdirSync(tmp).sort()).toEqual([
      '.flaky-gate-history.json',
      '.flaky-gate-quarantine.json',
      'junit.xml',
    ]);
  });

  test('when neither state file can be written, both are named and the report is still emitted', async () => {
    writeFile(path.join(tmp, 'blocker'), 'not a directory');
    const seed = path.join(tmp, 'seed.json');
    writeHistory(seed, ['t'], 'PFP');
    // The history is read from a real file; only replacing it fails.
    const realRenameSync = fs.renameSync;
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === seed) throw Object.assign(new Error('EROFS: read-only file system'), {});
      return realRenameSync.call(fs, from, to);
    });
    const t = failingRun({ 'history-file': 'seed.json', 'quarantine-file': 'blocker/q.json' });
    await t.go();

    expect(t.calls.failed).toHaveLength(2);
    expect(t.calls.failed[0]).toMatch(
      /^Could not write quarantine file ".*q\.json" \(input "quarantine-file"\): /
    );
    expect(t.calls.failed[1]).toBe(
      `Could not write history file "${seed}" (input "history-file"): EROFS: read-only file system`
    );
    expect(t.calls.outputs).toEqual({
      'exit-code': 1,
      'flaky-count': 1,
      'deterministic-failures': 0,
      'quarantined-count': 0,
    });
    expect(t.calls.state.report).toContain('## Flaky Gate Report');
    expect(fs.readFileSync(path.join(tmp, 'blocker'), 'utf8')).toBe('not a directory');
  });
});

describe('boolean inputs', () => {
  const coreWith = (value) => ({ getInput: () => value });

  test.each(['true', 'TRUE', 'True', 'yes', 'Yes', 'on', 'ON', '1', '  true  '])(
    '"%s" is true',
    (value) => {
      expect(readBool(coreWith(value), 'fail-on-flaky', false)).toBe(true);
    }
  );

  test.each(['false', 'FALSE', 'False', 'no', 'No', 'off', 'OFF', '0', ' false\n'])(
    '"%s" is false',
    (value) => {
      expect(readBool(coreWith(value), 'update-quarantine', true)).toBe(false);
    }
  );

  test.each(['', '   ', undefined])('an empty value (%p) is the default', (value) => {
    expect(readBool(coreWith(value), 'x', true)).toBe(true);
    expect(readBool(coreWith(value), 'x', false)).toBe(false);
  });

  test.each(['ture', 'flase', 'enabled', 'y', 'n', '2', '-1', 'true false', 'null', 'truee'])(
    '"%s" is rejected with the input name, the value and the accepted spellings',
    (value) => {
      expect(() => readBool(coreWith(value), 'fail-on-flaky', false)).toThrow(
        `Input "fail-on-flaky" must be true or false (also accepted: yes, on, 1, no, off, 0), got "${value}".`
      );
    }
  );

  test.each([
    ['update-quarantine', 'ture'],
    ['update-quarantine', 'disabled'],
    ['fail-on-flaky', 'yess'],
    ['fail-on-flaky', '2'],
  ])('%s "%s" fails the step before the command runs', async (name, value) => {
    writeFile(
      path.join(tmp, '.flaky-gate-quarantine.json'),
      '{"version":1,"quarantined":{"suite::shaky":{}}}'
    );
    const t = setup({ inputs: { [name]: value } });
    await t.go();

    expect(t.calls.cwd).toEqual([]);
    expect(t.calls.failed).toEqual([
      `Input "${name}" must be true or false (also accepted: yes, on, 1, no, off, 0), got "${value}".`,
    ]);
    expectAllOutputsSet(t.calls);
    // The existing quarantine is still reported.
    expect(t.calls.outputs['quarantined-count']).toBe(1);
    expect(t.calls.outputs['exit-code']).toBe(-1);
  });

  function flakyFailure(inputs) {
    writeHistory(path.join(tmp, '.flaky-gate-history.json'), ['t'], 'PFP');
    const t = setup({
      inputs: { 'result-file': 'junit.xml', ...inputs },
      command: () => {
        writeFile(path.join(tmp, 'junit.xml'), junit({ t: 'fail' }));
        return 1;
      },
    });
    return t;
  }

  test.each(['TRUE', 'Yes', 'on', '1'])('fail-on-flaky "%s" switches the option on', async (v) => {
    const t = flakyFailure({ 'fail-on-flaky': v });
    await t.go();
    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toMatch(/^Gate failed: fail-on-flaky is set/);
  });

  test.each(['FALSE', 'No', 'off', '0', ''])('fail-on-flaky "%s" leaves it off', async (v) => {
    const t = flakyFailure({ 'fail-on-flaky': v });
    await t.go();
    expect(t.calls.failed).toEqual([]);
  });

  test.each(['False', 'NO', 'Off', '0'])(
    'update-quarantine "%s" leaves the quarantine file alone',
    async (v) => {
      const t = flakyFailure({ 'update-quarantine': v });
      await t.go();
      expect(t.calls.failed).toEqual([]);
      expect(fs.existsSync(path.join(tmp, '.flaky-gate-quarantine.json'))).toBe(false);
    }
  );

  test.each(['True', 'YES', 'On', '1', ''])(
    'update-quarantine "%s" maintains the quarantine file',
    async (v) => {
      const t = flakyFailure({ 'update-quarantine': v });
      await t.go();
      expect(
        Object.keys(readJson(path.join(tmp, '.flaky-gate-quarantine.json')).quarantined)
      ).toEqual(['t']);
    }
  );
});

describe('count inputs', () => {
  const coreWith = (value) => ({ getInput: () => value });

  test.each([
    ['1', 1],
    [' 7 ', 7],
    ['020', 20],
  ])('"%s" is %d', (value, expected) => {
    expect(readCount(coreWith(value), 'min-runs', 3)).toBe(expected);
  });

  test.each(['0', '-1', '+3', '2.5', '1e2', '0x10', 'three', 'NaN', 'Infinity', '9'.repeat(20)])(
    '"%s" is rejected with the input name and the value',
    (value) => {
      expect(() => readCount(coreWith(value), 'quarantine-threshold', 2)).toThrow(
        `Input "quarantine-threshold" must be a whole number of at least 1, got "${value}".`
      );
    }
  );

  test('an empty value is the default', () => {
    expect(readCount(coreWith(''), 'min-runs', 3)).toBe(3);
    expect(readCount(coreWith(undefined), 'min-runs', 3)).toBe(3);
  });
});

describe('path inputs are resolved against the workspace, not against workdir', () => {
  let workspace;
  let pkg;

  beforeEach(() => {
    workspace = path.join(tmp, 'ws');
    pkg = path.join(workspace, 'packages', 'api');
    fs.mkdirSync(pkg, { recursive: true });
  });

  /** The test command of a package: writes out/junit.xml in the directory it runs in. */
  const writesReport = (cases, code) => (cwd) => {
    writeFile(path.join(cwd, 'out', 'junit.xml'), junit(cases));
    return code;
  };

  test('workdir, result-file, history-file and quarantine-file all start at the workspace', async () => {
    writeHistory(path.join(workspace, 'state', 'history.json'), ['t'], 'PFP');
    const t = setup({
      workspace,
      inputs: {
        workdir: 'packages/api',
        'result-file': 'packages/api/out/junit.xml',
        'history-file': 'state/history.json',
        'quarantine-file': './state/quarantine.json',
      },
      command: writesReport({ t: 'fail' }, 1),
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.cwd).toEqual([pkg]);
    expect(readJson(path.join(workspace, 'state', 'history.json')).runs).toBe(4);
    expect(
      Object.keys(readJson(path.join(workspace, 'state', 'quarantine.json')).quarantined)
    ).toEqual(['t']);
    // Nothing was created under workdir but what the command wrote.
    expect(fs.readdirSync(pkg)).toEqual(['out']);
    expect(fs.readdirSync(workspace).sort()).toEqual(['packages', 'state']);
  });

  test('the default state files are created in the workspace when workdir is set', async () => {
    const t = setup({
      workspace,
      inputs: { workdir: 'packages/api', 'result-file': 'packages/api/out/junit.xml' },
      command: writesReport({ t: 'pass' }, 0),
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(fs.existsSync(path.join(workspace, '.flaky-gate-history.json'))).toBe(true);
    expect(fs.readdirSync(pkg)).toEqual(['out']);
  });

  test('a result-file pattern is expanded from the workspace', async () => {
    const t = setup({
      workspace,
      inputs: { workdir: 'packages/api', 'result-file': 'packages/*/out/*.xml' },
      command: writesReport({ t: 'pass' }, 0),
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.info).toContain(`Parsed 1 tests from ${path.join(pkg, 'out', 'junit.xml')}`);
  });

  test('without result-file the built-in locations are searched under workdir', async () => {
    const t = setup({
      workspace,
      inputs: { workdir: 'packages/api' },
      command: (cwd) => {
        writeFile(path.join(cwd, 'junit.xml'), junit({ t: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.info).toContain(`Parsed 1 tests from ${path.join(pkg, 'junit.xml')}`);
  });

  test('a result-file written relative to workdir is not found, and the error says what to write', async () => {
    const t = setup({
      workspace,
      inputs: { workdir: 'packages/api', 'result-file': 'out/junit.xml' },
      command: writesReport({ t: 'pass' }, 0),
    });
    await t.go();

    expect(t.calls.failed).toEqual([
      `Result file "${path.join(workspace, 'out', 'junit.xml')}" does not exist ` +
        '(test command exited 0). Check the ' +
        '"result-file" input and that the command writes its results there. Relative ' +
        `"result-file" paths are resolved against the workspace ("${workspace}"), not against ` +
        '"workdir": a file of that name exists under "workdir", so use ' +
        '"packages/api/out/junit.xml".',
    ]);
    expectAllOutputsSet(t.calls);
  });

  test('no hint when the file is under workdir neither, or when workdir is the workspace', async () => {
    const missing = setup({
      workspace,
      inputs: { workdir: 'packages/api', 'result-file': 'out/other.xml' },
      command: writesReport({ t: 'pass' }, 0),
    });
    await missing.go();
    expect(missing.calls.failed).toHaveLength(1);
    expect(missing.calls.failed[0]).toBe(
      `Result file "${path.join(workspace, 'out', 'other.xml')}" does not exist ` +
        '(test command exited 0). Check the "result-file" input and that the command writes ' +
        'its results there.'
    );

    const same = setup({ workspace, inputs: { 'result-file': 'nope.xml' } });
    await same.go();
    expect(same.calls.failed[0]).toBe(
      `Result file "${path.join(workspace, 'nope.xml')}" does not exist ` +
        '(test command exited 0). Check the "result-file" input and that the command writes ' +
        'its results there.'
    );
  });

  test('a result-file that names a directory in the workspace is reported as one', async () => {
    const t = setup({
      workspace,
      inputs: { workdir: 'packages/api', 'result-file': 'packages/api/out' },
      command: writesReport({ t: 'pass' }, 0),
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toBe(
      `Result file "${path.join(pkg, 'out')}" is a directory, not a file (test command ` +
        'exited 0). Set "result-file" to the JUnit XML file the command writes.'
    );
  });

  test('a relative result-file pattern that matches nothing names the directory it was searched from', async () => {
    const t = setup({
      workspace,
      inputs: { workdir: 'packages/api', 'result-file': 'reports/*.xml' },
      command: writesReport({ t: 'pass' }, 0),
    });
    await t.go();

    expect(t.calls.failed).toEqual([
      `Result file pattern "reports/*.xml" matched no files in "${workspace}" (test command ` +
        'exited 0). Check the "result-file" input and that the command writes its results there.',
    ]);
  });

  test('messages show the resolved paths of the inputs, not the values as written', async () => {
    const t = setup({
      workspace,
      inputs: { workdir: 'packages/api', 'result-file': 'packages/api/out/junit.xml' },
      command: writesReport({ t: 'pass' }, 0),
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    // The shell named at the end depends on the machine the tests run on.
    expect(t.calls.info[0].startsWith(`Running: run-tests (workdir: ${pkg}, shell: `)).toBe(true);
    expect(t.calls.info).toContain(`Parsed 1 tests from ${path.join(pkg, 'out', 'junit.xml')}`);
    expect(t.calls.info.join('\n')).toContain(
      `No history file at "${path.join(workspace, '.flaky-gate-history.json')}"`
    );
  });

  test('absolute paths are used as written, wherever the workspace is', async () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    const t = setup({
      workspace,
      inputs: {
        workdir: pkg,
        'result-file': path.join(pkg, 'out', 'junit.xml'),
        'history-file': path.join(elsewhere, 'history.json'),
        'quarantine-file': path.join(elsewhere, 'quarantine.json'),
      },
      command: writesReport({ t: 'pass' }, 0),
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.cwd).toEqual([pkg]);
    expect(fs.readdirSync(elsewhere)).toEqual(['history.json']);
    expect(fs.readdirSync(workspace)).toEqual(['packages']);
  });

  test('the directory the process runs in plays no part once a workspace is given', async () => {
    const before = fs.readdirSync(process.cwd()).sort();
    const t = setup({
      workspace,
      inputs: { 'result-file': 'out/junit.xml' },
      command: writesReport({ t: 'pass' }, 0),
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.cwd).toEqual([workspace]);
    expect(fs.readdirSync(process.cwd()).sort()).toEqual(before);
  });
});
