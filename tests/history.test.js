'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  VERSION,
  WINDOW_SIZE,
  STALE_AFTER_RUNS,
  MAX_TESTS,
  emptyHistory,
  loadHistory,
  recordRun,
  pruneHistory,
  isStable,
  saveHistory,
} = require('../src/history');

const EMPTY = { version: 2, runs: 0, tests: {} };

const run = (entries) => new Map(Object.entries(entries).map(([id, outcome]) => [id, { outcome }]));
const outcomesOf = (history, id) => history.tests[id].outcomes.map((o) => o.outcome);

describe('loadHistory', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-history-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(contents) {
    const file = path.join(dir, 'history.json');
    fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return file;
  }

  test('the current format is version 2', () => {
    expect(VERSION).toBe(2);
    expect(emptyHistory()).toEqual(EMPTY);
  });

  test('returns an empty history when no path is given', () => {
    expect(loadHistory('')).toEqual({ history: EMPTY, found: false, notice: null });
    expect(loadHistory(undefined)).toEqual({ history: EMPTY, found: false, notice: null });
  });

  test('returns an empty history without a notice when the file does not exist', () => {
    expect(loadHistory(path.join(dir, 'missing.json'))).toEqual({
      history: EMPTY,
      found: false,
      notice: null,
    });
  });

  test('returns an empty history and says so when the file is not valid JSON', () => {
    const loaded = loadHistory(write('{ not json'));
    expect(loaded.history).toEqual(EMPTY);
    expect(loaded.found).toBe(true);
    expect(loaded.notice).toMatch(/is not valid JSON/);
  });

  test('returns an empty history and says so when the path cannot be read', () => {
    const loaded = loadHistory(dir);
    expect(loaded.history).toEqual(EMPTY);
    expect(loaded.notice).toMatch(/could not be read/);
  });

  test('discards a version 1 file (lifetime counters) instead of misreading it', () => {
    const v1 = {
      version: 1,
      commits: { abc: '2026-12-22T10:30:00.000Z' },
      tests: {
        'a::b': { runs: 9, passes: 4, failures: 5, lastOutcome: 'fail', failureMessages: { x: 5 } },
      },
    };
    const loaded = loadHistory(write(v1));
    expect(loaded.history).toEqual(EMPTY);
    expect(loaded.found).toBe(true);
    expect(loaded.notice).toMatch(/format version 1, not 2/);
  });

  test.each([
    ['a newer version', { version: 3, runs: 1, tests: {} }],
    ['no version', { runs: 1, tests: {} }],
    ['an array', []],
    ['null', null],
    ['a JSON string', '"history"'],
  ])('discards %s', (_name, stored) => {
    const loaded = loadHistory(write(stored));
    expect(loaded.history).toEqual(EMPTY);
    expect(loaded.notice).toMatch(/starts empty/);
  });

  test('returns the stored history when the version matches', () => {
    const stored = {
      version: 2,
      runs: 7,
      tests: {
        'a::b': {
          lastRun: 7,
          outcomes: [
            { sha: 'abc', outcome: 'pass' },
            { sha: null, outcome: 'fail' },
          ],
        },
      },
    };
    expect(loadHistory(write(stored))).toEqual({ history: stored, found: true, notice: null });
  });

  test('keeps only the well-formed part of a damaged file', () => {
    const stored = {
      version: 2,
      runs: 'many',
      tests: {
        'not::an-object': 'x',
        'no::outcomes': { lastRun: 1 },
        'all::invalid': { lastRun: 1, outcomes: [{ sha: 'a', outcome: 'error' }, 5, null] },
        'partly::valid': {
          lastRun: 99,
          outcomes: [
            { sha: 'a', outcome: 'pass' },
            { sha: 'a', outcome: 'skipped' },
            { sha: 42, outcome: 'fail' },
            { sha: 'x) | <b>injected</b>', outcome: 'pass' },
          ],
        },
      },
    };
    const { history, notice } = loadHistory(write(stored));
    expect(notice).toBeNull();
    expect(history).toEqual({
      version: 2,
      runs: 0,
      tests: {
        'partly::valid': {
          lastRun: 0,
          outcomes: [
            { sha: 'a', outcome: 'pass' },
            { sha: null, outcome: 'fail' },
            { sha: null, outcome: 'pass' },
          ],
        },
      },
    });
  });

  test.each([
    ['no "tests"', { version: 2, runs: 3 }],
    ['an array as "tests"', { version: 2, runs: 3, tests: [] }],
    ['a string as "tests"', { version: 2, runs: 3, tests: 'a::b' }],
    ['null as "tests"', { version: 2, runs: 3, tests: null }],
  ])('a current-version file with %s has no tests and keeps its run count', (_name, stored) => {
    expect(loadHistory(write(stored))).toEqual({
      history: { version: 2, runs: 3, tests: {} },
      found: true,
      notice: null,
    });
  });

  test('trims an oversized stored window to the most recent outcomes', () => {
    const outcomes = Array.from({ length: WINDOW_SIZE + 5 }, (_, i) => ({
      sha: `s${i}`,
      outcome: i < 5 ? 'fail' : 'pass',
    }));
    const { history } = loadHistory(
      write({ version: 2, runs: 30, tests: { 'a::b': { lastRun: 30, outcomes } } })
    );
    expect(history.tests['a::b'].outcomes).toHaveLength(WINDOW_SIZE);
    expect(outcomesOf(history, 'a::b')).not.toContain('fail');
  });

  test('a test id such as "__proto__" or "constructor" is an ordinary key', () => {
    const text =
      '{"version":2,"runs":1,"tests":{' +
      '"__proto__":{"lastRun":1,"outcomes":[{"sha":"a","outcome":"fail"}]},' +
      '"constructor":{"lastRun":1,"outcomes":[{"sha":"a","outcome":"pass"}]}}}';
    const { history } = loadHistory(write(text));
    expect(Object.keys(history.tests).sort()).toEqual(['__proto__', 'constructor']);
    expect({}.outcomes).toBeUndefined();
  });

  test('saveHistory creates missing directories and round-trips', () => {
    const file = path.join(dir, 'nested', 'deeper', 'history.json');
    const history = recordRun(emptyHistory(), 'abc', run({ 'a::b': 'pass', 'a::c': 'fail' }));
    saveHistory(file, history);
    expect(loadHistory(file)).toEqual({ history, found: true, notice: null });
  });
});

describe('recordRun', () => {
  describe('a test that failed and then passed when re-run within the run', () => {
    const flakyRun = (id) => new Map([[id, { outcome: 'pass', message: '', flaky: true }]]);

    test('is recorded as a failure followed by a pass on the same commit', () => {
      const history = emptyHistory();
      recordRun(history, 'sha1', flakyRun('a::t'));

      expect(history.runs).toBe(1);
      expect(history.tests['a::t']).toEqual({
        lastRun: 1,
        outcomes: [
          { sha: 'sha1', outcome: 'fail' },
          { sha: 'sha1', outcome: 'pass' },
        ],
      });
    });

    test('the two entries are evidence that the test is flaky', () => {
      const { flakyEvidence } = require('../src/detect');
      const history = emptyHistory();
      recordRun(history, 'sha1', flakyRun('a::t'));
      recordRun(history, 'sha1', run({ 'a::steady': 'pass' }));

      const options = { minRuns: 5, quarantineThreshold: 3 };
      expect(flakyEvidence(history.tests['a::t'].outcomes, options)).toBeTruthy();
      expect(flakyEvidence(history.tests['a::steady'].outcomes, options)).toBeNull();
    });

    test('the window still holds at most WINDOW_SIZE outcomes', () => {
      const history = emptyHistory();
      for (let i = 0; i < WINDOW_SIZE; i += 1) recordRun(history, `s${i}`, run({ 'a::t': 'pass' }));
      recordRun(history, 'last', flakyRun('a::t'));

      expect(history.tests['a::t'].outcomes).toHaveLength(WINDOW_SIZE);
      expect(history.tests['a::t'].outcomes.slice(-2)).toEqual([
        { sha: 'last', outcome: 'fail' },
        { sha: 'last', outcome: 'pass' },
      ]);
      expect(isStable(history, 'a::t')).toBe(false);
    });

    test('the mark is ignored on a failing or skipped test', () => {
      const history = emptyHistory();
      recordRun(
        history,
        'sha1',
        new Map([
          ['a::f', { outcome: 'fail', flaky: true }],
          ['a::s', { outcome: 'skipped', flaky: true }],
        ])
      );
      expect(outcomesOf(history, 'a::f')).toEqual(['fail']);
      expect(history.tests['a::s']).toBeUndefined();
    });
  });

  test('appends one outcome per test, with the commit it was seen on', () => {
    const history = emptyHistory();
    recordRun(history, 'sha1', run({ 'a::t1': 'pass', 'a::t2': 'fail' }));
    recordRun(history, 'sha2', run({ 'a::t1': 'pass', 'a::t2': 'pass' }));

    expect(history.runs).toBe(2);
    expect(history.tests['a::t1']).toEqual({
      lastRun: 2,
      outcomes: [
        { sha: 'sha1', outcome: 'pass' },
        { sha: 'sha2', outcome: 'pass' },
      ],
    });
    expect(outcomesOf(history, 'a::t2')).toEqual(['fail', 'pass']);
  });

  test('stores nothing but the outcome and the commit', () => {
    const history = emptyHistory();
    recordRun(history, 'sha1', new Map([['a::t', { outcome: 'fail', message: 'secret text' }]]));
    expect(JSON.stringify(history)).not.toContain('secret text');
    expect(Object.keys(history)).toEqual(['version', 'runs', 'tests']);
  });

  test('records an unknown commit as null', () => {
    const history = emptyHistory();
    recordRun(history, undefined, run({ 'a::t': 'pass' }));
    recordRun(history, '', run({ 'a::t': 'fail' }));
    expect(history.tests['a::t'].outcomes.map((o) => o.sha)).toEqual([null, null]);
  });

  test('a skipped test that never ran gets no entry', () => {
    const history = emptyHistory();
    recordRun(history, 'sha1', run({ 'a::skipped': 'skipped', 'a::t': 'pass' }));
    expect(Object.keys(history.tests)).toEqual(['a::t']);
  });

  test('a skipped test keeps its entry exactly as it was', () => {
    const history = emptyHistory();
    recordRun(history, 'sha1', run({ 'a::t': 'fail' }));
    const before = JSON.parse(JSON.stringify(history.tests['a::t']));
    recordRun(history, 'sha2', run({ 'a::t': 'skipped', 'a::other': 'pass' }));
    expect(history.tests['a::t']).toEqual(before);
    expect(history.runs).toBe(2);
  });

  test('keeps at most WINDOW_SIZE outcomes per test: the oldest age out', () => {
    const history = emptyHistory();
    recordRun(history, 'old', run({ 'a::t': 'fail' }));
    for (let i = 0; i < WINDOW_SIZE; i += 1) recordRun(history, `s${i}`, run({ 'a::t': 'pass' }));

    expect(history.tests['a::t'].outcomes).toHaveLength(WINDOW_SIZE);
    expect(outcomesOf(history, 'a::t')).not.toContain('fail');
    expect(history.tests['a::t'].outcomes[0].sha).toBe('s0');
  });

  test('a run without any test case changes nothing', () => {
    const history = emptyHistory();
    recordRun(history, 'sha1', run({ 'a::t': 'pass' }));
    const before = JSON.parse(JSON.stringify(history));
    recordRun(history, 'sha2', new Map());
    expect(history).toEqual(before);
  });

  test('a test that stops running is forgotten after STALE_AFTER_RUNS runs', () => {
    const history = emptyHistory();
    recordRun(history, 'sha0', run({ 'a::deleted': 'fail', 'a::kept': 'pass' }));
    for (let i = 1; i < STALE_AFTER_RUNS; i += 1)
      recordRun(history, `s${i}`, run({ 'a::kept': 'pass' }));
    expect(history.tests['a::deleted']).toBeDefined();

    recordRun(history, 'last', run({ 'a::kept': 'pass' }));
    expect(history.tests['a::deleted']).toBeUndefined();
    expect(history.tests['a::kept']).toBeDefined();
  });

  test('a test that is skipped in every run is forgotten after STALE_AFTER_RUNS runs', () => {
    const history = emptyHistory();
    recordRun(history, 'sha0', run({ 'a::off': 'pass', 'a::kept': 'pass' }));
    recordRun(history, 'sha0', run({ 'a::off': 'fail', 'a::kept': 'pass' }));
    const before = JSON.parse(JSON.stringify(history.tests['a::off']));
    for (let i = 1; i < STALE_AFTER_RUNS; i += 1)
      recordRun(history, `s${i}`, run({ 'a::off': 'skipped', 'a::kept': 'pass' }));
    // A skip neither adds an outcome nor counts as a run of the test.
    expect(history.tests['a::off']).toEqual(before);

    recordRun(history, 'last', run({ 'a::off': 'skipped', 'a::kept': 'pass' }));
    expect(history.tests['a::off']).toBeUndefined();
    expect(history.tests['a::kept']).toBeDefined();

    // Re-enabled, it starts without any history.
    recordRun(history, 'back', run({ 'a::off': 'fail', 'a::kept': 'pass' }));
    expect(history.tests['a::off'].outcomes).toEqual([{ sha: 'back', outcome: 'fail' }]);
  });

  test('test ids that collide with Object.prototype members are recorded', () => {
    const history = emptyHistory();
    recordRun(history, 'sha1', run({ constructor: 'fail', toString: 'pass' }));
    expect(outcomesOf(history, 'constructor')).toEqual(['fail']);
    expect(outcomesOf(history, 'toString')).toEqual(['pass']);
  });
});

describe('pruneHistory', () => {
  test('keeps at most MAX_TESTS tests, dropping the least recently run', () => {
    const history = emptyHistory();
    history.runs = 2;
    for (let i = 0; i < MAX_TESTS + 3; i += 1) {
      history.tests[`t${i}`] = {
        lastRun: i < 3 ? 1 : 2,
        outcomes: [{ sha: null, outcome: 'pass' }],
      };
    }
    pruneHistory(history);
    const ids = Object.keys(history.tests);
    expect(ids).toHaveLength(MAX_TESTS);
    expect(ids).not.toContain('t0');
    expect(ids).not.toContain('t2');
    expect(ids).toContain('t3');
  });
});

describe('isStable', () => {
  const historyWith = (outcomes) => ({
    version: 2,
    runs: outcomes.length,
    tests: { 'a::t': { lastRun: outcomes.length, outcomes } },
  });
  const passes = (n) => Array.from({ length: n }, () => ({ sha: null, outcome: 'pass' }));

  test('is true once the whole window is passing', () => {
    expect(isStable(historyWith(passes(WINDOW_SIZE)), 'a::t')).toBe(true);
  });

  test('is false while the window is not full', () => {
    expect(isStable(historyWith(passes(WINDOW_SIZE - 1)), 'a::t')).toBe(false);
  });

  test('is false while a failure is still in the window', () => {
    const outcomes = [{ sha: null, outcome: 'fail' }, ...passes(WINDOW_SIZE - 1)];
    expect(isStable(historyWith(outcomes), 'a::t')).toBe(false);
  });

  test('is false for a test without history', () => {
    expect(isStable(emptyHistory(), 'a::t')).toBe(false);
    expect(isStable(emptyHistory(), 'constructor')).toBe(false);
  });
});
