'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { temporaryPath } = require('../src/state-file');
const {
  VERSION,
  EXPIRE_AFTER_MISSED_RUNS,
  emptyQuarantine,
  loadQuarantine,
  isQuarantined,
  quarantinedCount,
  planQuarantineUpdate,
  saveQuarantine,
} = require('../src/quarantine');
const { WINDOW_SIZE } = require('../src/history');

const NOW = new Date('2026-12-22T10:30:00.000Z');
const EMPTY = { version: 1, quarantined: {} };

const run = (entries) => new Map(Object.entries(entries).map(([id, outcome]) => [id, { outcome }]));
const passes = (n) => Array.from({ length: n }, () => ({ sha: null, outcome: 'pass' }));
const historyWith = (tests) => ({
  version: 2,
  runs: 100,
  tests: Object.fromEntries(
    Object.entries(tests).map(([id, outcomes]) => [id, { lastRun: 100, outcomes }])
  ),
});

function plan({ quarantined = {}, outcomes = {}, tests = {}, flaky = [] }) {
  return planQuarantineUpdate({
    quarantine: { version: 1, quarantined },
    outcomes: run(outcomes),
    history: historyWith(tests),
    flaky,
    now: NOW,
  });
}

describe('loadQuarantine', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-quarantine-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(contents) {
    const file = path.join(dir, 'quarantine.json');
    fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return file;
  }

  test('is empty without a notice when there is no file', () => {
    expect(loadQuarantine('')).toEqual({ quarantine: EMPTY, notice: null, warning: null });
    expect(loadQuarantine(path.join(dir, 'missing.json'))).toEqual({
      quarantine: EMPTY,
      notice: null,
      warning: null,
    });
  });

  test('loads entries keyed by test id', () => {
    const stored = {
      version: 1,
      quarantined: { 'a::t': { reason: 'known flaky', addedAt: '2026-12-01T00:00:00.000Z' } },
    };
    expect(loadQuarantine(write(stored))).toEqual({
      quarantine: stored,
      notice: null,
      warning: null,
    });
  });

  test('accepts hand-written entries without any detail', () => {
    const { quarantine, notice, warning } = loadQuarantine(
      write({ quarantined: { 'a::t': {}, 'a::u': {} } })
    );
    expect(quarantine).toEqual({ version: 1, quarantined: { 'a::t': {}, 'a::u': {} } });
    expect(notice).toBeNull();
    expect(warning).toBeNull();
  });

  test('an entry whose value is not an object still quarantines its test, and is reported', () => {
    const file = write({
      version: 1,
      quarantined: { 'a::t': null, 'a::ok': { reason: 'manual' }, 'a::u': true, 'a::v': 7 },
    });
    const { quarantine, notice, warning } = loadQuarantine(file);

    expect(quarantine).toEqual({
      version: 1,
      quarantined: { 'a::t': {}, 'a::ok': { reason: 'manual' }, 'a::u': {}, 'a::v': {} },
    });
    // The file is usable: it may be saved over.
    expect(notice).toBeNull();
    expect(warning).toBe(
      `Quarantine file "${file}": 3 entries have a value that is not an object ` +
        '("a::t", "a::u", "a::v"). Their tests are still quarantined; a text value is kept as ' +
        'the reason, any other value is read as an entry without details, and the file is ' +
        'written that way the next time it is saved. Write each entry as ' +
        '"<test id>": { "reason": "..." }.'
    );
  });

  test('a note written in place of an entry is kept as its reason', () => {
    const file = write({ quarantined: { 'mod::a': 'flaky, see ticket 123', 'mod::b': '  ' } });
    const { quarantine, warning } = loadQuarantine(file);

    expect(quarantine.quarantined).toEqual({
      'mod::a': { reason: 'flaky, see ticket 123' },
      'mod::b': {},
    });
    expect(warning).toContain('2 entries have a value that is not an object ("mod::a", "mod::b")');

    saveQuarantine(file, quarantine);
    expect(loadQuarantine(file)).toEqual({ quarantine, notice: null, warning: null });
  });

  test('a single entry that is not an object is reported in the singular', () => {
    const file = write({ quarantined: { 'a::t': [] } });
    expect(loadQuarantine(file).warning).toBe(
      `Quarantine file "${file}": 1 entry has a value that is not an object ("a::t"). ` +
        'Its test is still quarantined; a text value is kept as the reason, any other value is ' +
        'read as an entry without details, and the file is written that way the next time it ' +
        'is saved. Write each entry as "<test id>": { "reason": "..." }.'
    );
  });

  test('the warning names at most five entries and cuts long ids short', () => {
    const quarantined = {};
    for (let i = 0; i < 7; i += 1) quarantined[`${'x'.repeat(200)}${i}`] = 1;
    const { quarantine, warning } = loadQuarantine(write({ quarantined }));

    expect(Object.keys(quarantine.quarantined)).toHaveLength(7);
    expect(warning).toContain('7 entries have a value that is not an object');
    expect(warning.match(/"x+"/g)).toHaveLength(5);
    expect(warning).toContain(', ...)');
    expect(warning.length).toBeLessThan(900);
  });

  test('drops the "detected" map that older versions wrote', () => {
    const { quarantine, notice } = loadQuarantine(
      write({ version: 1, quarantined: { 'a::t': {} }, detected: { 'a::u': { detections: 4 } } })
    );
    expect(notice).toBeNull();
    expect(quarantine).toEqual({ version: 1, quarantined: { 'a::t': {} } });
  });

  test.each([
    ['invalid JSON', '{ nope', /is not valid JSON/],
    ['an array', '[]', /does not have a "quarantined" object/],
    [
      'a list of ids instead of an object',
      '{"quarantined":["a::t"]}',
      /does not have a "quarantined" object/,
    ],
    ['an object without the key', '{}', /does not have a "quarantined" object/],
    ['only a version', '{"version":1}', /does not have a "quarantined" object/],
    [
      'a misspelt key',
      '{"version":1,"quarantine":{"a::t":{}}}',
      /does not have a "quarantined" object/,
    ],
    ['ids at the top level', '{"a::t":{}}', /does not have a "quarantined" object/],
    ['a null "quarantined"', '{"quarantined":null}', /does not have a "quarantined" object/],
    ['a top-level null', 'null', /does not have a "quarantined" object/],
    ['a top-level number', '3', /does not have a "quarantined" object/],
    ['a top-level string', '"x"', /does not have a "quarantined" object/],
    ['a top-level boolean', 'true', /does not have a "quarantined" object/],
  ])('%s quarantines nothing and says so', (_name, contents, pattern) => {
    const { quarantine, notice } = loadQuarantine(write(contents));
    expect(quarantine).toEqual(EMPTY);
    expect(notice).toMatch(pattern);
    expect(notice).toMatch(/no test is treated as quarantined/);
  });

  test.each([
    ['a newer version', 2],
    ['version 0', 0],
    ['a version written as a string', '1'],
    ['a null version', null],
  ])(
    '%s is not read: nothing is quarantined and the notice names the version',
    (_name, version) => {
      const file = write({ version, quarantined: { 'a::t': { reason: 'manual' } } });
      const before = fs.readFileSync(file, 'utf8');
      const { quarantine, notice } = loadQuarantine(file);

      expect(quarantine).toEqual(EMPTY);
      expect(notice).toBe(
        `Quarantine file "${file}" has format version ${JSON.stringify(version)}, not 1; ` +
          'no test is treated as quarantined.'
      );
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    }
  );

  test('a hand-written file without a version is read as the current version', () => {
    const { quarantine, notice } = loadQuarantine(write({ quarantined: { 'a::t': {} } }));
    expect(notice).toBeNull();
    expect(quarantine).toEqual({ version: VERSION, quarantined: { 'a::t': {} } });
  });

  test('an empty "quarantined" object is a usable, empty quarantine', () => {
    expect(loadQuarantine(write({ quarantined: {} }))).toEqual({
      quarantine: EMPTY,
      notice: null,
      warning: null,
    });
  });

  // A path below a regular file reads as ENOTDIR on POSIX and as ENOENT on
  // Windows: either way there is no file, so both codes are driven here.
  test.each(['ENOENT', 'ENOTDIR'])('a read failing with %s means there is no file', (code) => {
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error(`${code}: simulated`), { code });
    });
    try {
      expect(loadQuarantine(path.join(dir, 'blocker', 'quarantine.json'))).toEqual({
        quarantine: EMPTY,
        notice: null,
        warning: null,
      });
    } finally {
      spy.mockRestore();
    }
  });

  test('an unreadable path quarantines nothing and says so', () => {
    const { quarantine, notice } = loadQuarantine(dir);
    expect(quarantine).toEqual(EMPTY);
    expect(notice).toMatch(/could not be read/);
  });

  test('ids that collide with Object.prototype members are not quarantined by accident', () => {
    const { quarantine } = loadQuarantine(write({ quarantined: { 'a::t': {} } }));
    expect(isQuarantined(quarantine, 'constructor')).toBe(false);
    expect(isQuarantined(quarantine, 'toString')).toBe(false);
    expect(isQuarantined(quarantine, 'a::t')).toBe(true);
    expect(quarantinedCount(quarantine)).toBe(1);
  });

  test('saveQuarantine creates missing directories and round-trips', () => {
    const file = path.join(dir, 'nested', 'quarantine.json');
    const quarantine = emptyQuarantine();
    quarantine.quarantined['a::t'] = { reason: 'r', addedAt: NOW.toISOString() };
    saveQuarantine(file, quarantine);
    expect(loadQuarantine(file)).toEqual({ quarantine, notice: null, warning: null });
  });

  test('saveQuarantine always writes the format version and nothing but the entries', () => {
    const file = path.join(dir, 'quarantine.json');
    saveQuarantine(file, { quarantined: { 'a::t': { reason: 'r' } }, detected: { x: 1 } });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      version: 1,
      quarantined: { 'a::t': { reason: 'r' } },
    });
    expect(fs.existsSync(temporaryPath(file))).toBe(false);
  });

  test('a failed save leaves the previous quarantine file as it was', () => {
    const file = write({ version: 1, quarantined: { 'a::kept': { reason: 'manual' } } });
    const before = fs.readFileSync(file, 'utf8');
    const spy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
    });
    try {
      expect(() => saveQuarantine(file, emptyQuarantine())).toThrow(/EACCES/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(['quarantine.json']);
  });

  test('ids named like Object.prototype members are ordinary entries from load to save', () => {
    const ids = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'];
    const text =
      '{"version":1,"quarantined":{' + ids.map((id) => `${JSON.stringify(id)}:{}`).join(',') + '}}';
    const { quarantine, notice } = loadQuarantine(write(text));

    expect(notice).toBeNull();
    expect(quarantinedCount(quarantine)).toBe(ids.length);
    for (const id of ids) expect(isQuarantined(quarantine, id)).toBe(true);
    expect(isQuarantined(quarantine, 'isPrototypeOf')).toBe(false);

    // Present in the run and failing: every entry stays, none is added twice.
    const result = planQuarantineUpdate({
      quarantine,
      outcomes: new Map(ids.map((id) => [id, { outcome: 'fail' }])),
      history: historyWith({}),
      flaky: [{ testId: '__proto__', evidence: { kind: 'same-commit', sha: 'abc' } }],
      now: NOW,
    });
    expect(result.added).toEqual([]);
    expect(Object.keys(result.next.quarantined).sort()).toEqual([...ids].sort());

    const file = path.join(dir, 'out.json');
    saveQuarantine(file, result.next);
    expect(Object.keys(loadQuarantine(file).quarantine.quarantined).sort()).toEqual(
      [...ids].sort()
    );
    expect({}.reason).toBeUndefined();
  });

  test('a flaky test named "__proto__" or "constructor" can be added to the quarantine', () => {
    const ids = ['__proto__', 'constructor'];
    const result = planQuarantineUpdate({
      quarantine: emptyQuarantine(),
      outcomes: new Map(ids.map((id) => [id, { outcome: 'fail' }])),
      history: historyWith({}),
      flaky: ids.map((testId) => ({ testId, evidence: { kind: 'flips', flips: 2, runs: 4 } })),
      now: NOW,
    });
    expect(result.added).toEqual(ids);
    expect(Object.keys(result.next.quarantined)).toEqual(ids);
    expect(result.next.quarantined.constructor.addedAt).toBe(NOW.toISOString());
  });
});

describe('planQuarantineUpdate', () => {
  test('nothing to do leaves the quarantine unchanged', () => {
    const result = plan({ quarantined: { 'a::q': { reason: 'r' } }, outcomes: { 'a::q': 'fail' } });
    expect(result).toEqual({
      next: { version: 1, quarantined: { 'a::q': { reason: 'r' } } },
      added: [],
      released: [],
      expired: [],
      changed: false,
    });
  });

  test('adds a failing flaky test with the evidence as the reason', () => {
    const result = plan({
      outcomes: { 'a::flaky': 'fail' },
      flaky: [{ testId: 'a::flaky', evidence: { kind: 'flips', flips: 2, runs: 5 } }],
    });
    expect(result.added).toEqual(['a::flaky']);
    expect(result.changed).toBe(true);
    expect(result.next.quarantined['a::flaky']).toEqual({
      reason: 'auto-detected flaky: 2 pass/fail flips in the last 5 runs',
      addedAt: '2026-12-22T10:30:00.000Z',
    });
  });

  test('a flaky test that is already quarantined keeps its entry and is not reported as added', () => {
    const existing = { reason: 'tracked in the bug tracker', addedAt: '2026-01-01T00:00:00.000Z' };
    const result = plan({
      quarantined: { 'a::known': existing },
      outcomes: { 'a::known': 'fail' },
      flaky: [{ testId: 'a::known', evidence: { kind: 'flips', flips: 2, runs: 5 } }],
    });
    expect(result.next.quarantined['a::known']).toEqual(existing);
    expect(result.added).toEqual([]);
    expect(result.changed).toBe(false);
  });

  test('does not modify the quarantine it was given', () => {
    const quarantine = { version: 1, quarantined: { 'a::gone': { reason: 'r' } } };
    const before = JSON.parse(JSON.stringify(quarantine));
    planQuarantineUpdate({
      quarantine,
      outcomes: run({ 'a::flaky': 'fail' }),
      history: historyWith({}),
      flaky: [{ testId: 'a::flaky', evidence: { kind: 'same-commit', sha: 'abc' } }],
      now: NOW,
    });
    expect(quarantine).toEqual(before);
  });

  test('releases a test that passed once its whole window is passing', () => {
    const result = plan({
      quarantined: { 'a::healed': { reason: 'r' }, 'a::other': {} },
      outcomes: { 'a::healed': 'pass', 'a::other': 'fail' },
      tests: { 'a::healed': passes(WINDOW_SIZE) },
    });
    expect(result.released).toEqual(['a::healed']);
    expect(result.changed).toBe(true);
    expect(Object.keys(result.next.quarantined)).toEqual(['a::other']);
  });

  test.each([
    ['the window is not full yet', passes(WINDOW_SIZE - 1)],
    [
      'a failure is still in the window',
      [{ sha: null, outcome: 'fail' }, ...passes(WINDOW_SIZE - 1)],
    ],
    ['there is no history for the test', null],
  ])('keeps a passing quarantined test while %s', (_name, outcomes) => {
    const result = plan({
      quarantined: { 'a::q': { reason: 'r' } },
      outcomes: { 'a::q': 'pass' },
      tests: outcomes ? { 'a::q': outcomes } : {},
    });
    expect(result.released).toEqual([]);
    expect(result.changed).toBe(false);
    expect(result.next.quarantined['a::q']).toEqual({ reason: 'r' });
  });

  test('a skipped quarantined test is left exactly as it was', () => {
    const result = plan({
      quarantined: { 'a::q': { reason: 'r', missedRuns: 7 } },
      outcomes: { 'a::q': 'skipped', 'a::other': 'pass' },
      tests: { 'a::q': passes(WINDOW_SIZE) },
    });
    expect(result.changed).toBe(false);
    expect(result.next.quarantined['a::q']).toEqual({ reason: 'r', missedRuns: 7 });
  });

  test('counts the runs a quarantined test is absent from', () => {
    const first = plan({
      quarantined: { 'a::gone': { reason: 'r' } },
      outcomes: { 'a::t': 'pass' },
    });
    expect(first.changed).toBe(true);
    expect(first.expired).toEqual([]);
    expect(first.next.quarantined['a::gone']).toEqual({ reason: 'r', missedRuns: 1 });

    const second = plan({
      quarantined: first.next.quarantined,
      outcomes: { 'a::t': 'pass' },
    });
    expect(second.next.quarantined['a::gone'].missedRuns).toBe(2);
  });

  test('drops an entry whose test has been absent for EXPIRE_AFTER_MISSED_RUNS runs', () => {
    const result = plan({
      quarantined: { 'a::gone': { reason: 'r', missedRuns: EXPIRE_AFTER_MISSED_RUNS - 1 } },
      outcomes: { 'a::t': 'pass' },
    });
    expect(result.expired).toEqual(['a::gone']);
    expect(result.next.quarantined).toEqual({});
    expect(result.changed).toBe(true);
  });

  test('a test that shows up again starts counting from zero', () => {
    const result = plan({
      quarantined: { 'a::back': { reason: 'r', missedRuns: 12 } },
      outcomes: { 'a::back': 'fail' },
    });
    expect(result.changed).toBe(true);
    expect(result.next.quarantined['a::back']).toEqual({ reason: 'r' });
  });

  test('a run without any test case neither counts absences nor expires anything', () => {
    const result = plan({
      quarantined: { 'a::q': { reason: 'r', missedRuns: EXPIRE_AFTER_MISSED_RUNS - 1 } },
      outcomes: {},
    });
    expect(result.changed).toBe(false);
    expect(result.expired).toEqual([]);
    expect(result.next.quarantined['a::q'].missedRuns).toBe(EXPIRE_AFTER_MISSED_RUNS - 1);
  });

  test('a damaged missedRuns value counts as zero', () => {
    const result = plan({
      quarantined: { 'a::gone': { missedRuns: 'lots' } },
      outcomes: { 'a::t': 'pass' },
    });
    expect(result.next.quarantined['a::gone'].missedRuns).toBe(1);
  });
});
