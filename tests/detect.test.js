'use strict';

const {
  classifyRun,
  flakyEvidence,
  countFlips,
  mixedCommit,
  describeEvidence,
} = require('../src/detect');
const { parseJunit, normalizeMessage } = require('../src/junit');

const DEFAULTS = { minRuns: 3, quarantineThreshold: 2 };

/**
 * Build a window from a compact string: "P" is a pass and "F" a failure, oldest
 * first. Every run is on its own commit unless `shas` names them.
 */
function window(pattern, shas) {
  return [...pattern].map((c, i) => ({
    sha: shas ? shas[i] : `sha${i}`,
    outcome: c === 'P' ? 'pass' : 'fail',
  }));
}

describe('limits that are not whole numbers of at least 1', () => {
  const BAD = [0, -1, 2.5, NaN, Infinity, '3', null, undefined];

  test.each(BAD)('flakyEvidence rejects minRuns %p', (minRuns) => {
    expect(() => flakyEvidence(window('PFPF'), { ...DEFAULTS, minRuns })).toThrow(
      new RangeError(`minRuns must be a whole number of at least 1, got ${String(minRuns)}`)
    );
  });

  test.each(BAD)('flakyEvidence rejects quarantineThreshold %p', (quarantineThreshold) => {
    expect(() => flakyEvidence(window('PFPF'), { ...DEFAULTS, quarantineThreshold })).toThrow(
      /^quarantineThreshold must be a whole number of at least 1, got /
    );
  });

  test.each(BAD)('classifyRun rejects %p for either limit, even with no failing test', (bad) => {
    const args = {
      outcomes: new Map([['a::t', { outcome: 'pass' }]]),
      history: { version: 2, runs: 1, tests: {} },
      quarantine: { version: 1, quarantined: {} },
    };
    expect(() => classifyRun({ ...args, ...DEFAULTS, minRuns: bad })).toThrow(RangeError);
    expect(() => classifyRun({ ...args, ...DEFAULTS, quarantineThreshold: bad })).toThrow(
      RangeError
    );
  });

  test('1 is the smallest accepted value for both', () => {
    expect(flakyEvidence(window('PF'), { minRuns: 1, quarantineThreshold: 1 })).toEqual({
      kind: 'flips',
      flips: 1,
      runs: 2,
    });
  });
});

describe('normalizeMessage', () => {
  test('strips durations and addresses', () => {
    expect(normalizeMessage('timeout after 500ms at 0x7fff1234')).toBe(
      'timeout after <N> at <ADDR>'
    );
  });

  test('normalizes timestamps', () => {
    expect(normalizeMessage('failed at 2026-12-22T10:30:00Z')).toBe('failed at <TS>');
  });
});

describe('parseJunit', () => {
  test('parses passing and failing test cases', () => {
    const xml = `
      <testsuites>
        <testsuite name="suite1">
          <testcase name="testA" classname="mod.a" time="0.5"/>
          <testcase name="testB" classname="mod.a">
            <failure message="assertion failed">assertion failed</failure>
          </testcase>
          <testcase name="testC" classname="mod.b">
            <error message="boom">boom</error>
          </testcase>
          <testcase name="testD" classname="mod.b"><skipped/></testcase>
        </testsuite>
      </testsuites>`;
    const { tests } = parseJunit(xml);
    expect(tests).toHaveLength(4);
    expect(tests[0]).toMatchObject({ id: 'mod.a::testA', outcome: 'pass' });
    expect(tests[1].outcome).toBe('fail');
    expect(tests[1].message).toBe('assertion failed');
    expect(tests[2].outcome).toBe('error');
    expect(tests[3].outcome).toBe('skipped');
  });
});

describe('countFlips', () => {
  test.each([
    ['', 0],
    ['P', 0],
    ['F', 0],
    ['PPPP', 0],
    ['FFFF', 0],
    ['PPPF', 1],
    ['FFFP', 1],
    ['PPFF', 1],
    ['PFP', 2],
    ['FPF', 2],
    ['PFPF', 3],
    ['PPFFPPFF', 3],
  ])('%s has %i flip(s)', (pattern, flips) => {
    expect(countFlips(window(pattern))).toBe(flips);
  });
});

describe('mixedCommit', () => {
  test('finds a commit that both passed and failed', () => {
    expect(mixedCommit(window('PFP', ['a', 'b', 'b']))).toBe('b');
  });

  test('does not need the two runs to be adjacent', () => {
    expect(mixedCommit(window('FPP', ['a', 'b', 'a']))).toBe('a');
  });

  test('is null when every commit has a single outcome', () => {
    expect(mixedCommit(window('PPFF', ['a', 'a', 'b', 'b']))).toBeNull();
  });

  test('never matches runs whose commit is unknown', () => {
    expect(mixedCommit(window('PF', [null, null]))).toBeNull();
  });

  test('runs without a commit do not hide a mix on a known commit later in the window', () => {
    expect(mixedCommit(window('PFPF', [null, null, 'a', 'a']))).toBe('a');
    expect(mixedCommit(window('PPFF', [null, 'a', null, 'a']))).toBe('a');
  });

  test.each([[''], [undefined]])('a commit recorded as %p is unknown too', (sha) => {
    expect(mixedCommit(window('PF', [sha, sha]))).toBeNull();
  });
});

describe('flakyEvidence', () => {
  test.each([
    // name, window, options, expected kind (null = no evidence)
    ['no outcomes', '', DEFAULTS, null],
    ['first ever failure', 'F', DEFAULTS, null],
    ['always failing', 'FFFFFF', DEFAULTS, null],
    ['always passing', 'PPPPPP', DEFAULTS, null],
    ['regression after a long passing streak', 'PPPPPPPPPPPPPPPPPPPF', DEFAULTS, null],
    ['regression that keeps failing', 'PPPPPPFFFF', DEFAULTS, null],
    ['fixed test', 'FFFFP', DEFAULTS, null],
    ['two flips over enough runs', 'PFP', DEFAULTS, 'flips'],
    ['intermittent failures', 'PPFPPPFP', DEFAULTS, 'flips'],
    ['two flips but fewer runs than min-runs', 'PFP', { minRuns: 4, quarantineThreshold: 2 }, null],
    ['flips below a raised threshold', 'PFPP', { minRuns: 3, quarantineThreshold: 3 }, null],
    ['flips at a raised threshold', 'PFPF', { minRuns: 3, quarantineThreshold: 3 }, 'flips'],
    ['a threshold of one accepts one flip', 'PPF', { minRuns: 3, quarantineThreshold: 1 }, 'flips'],
  ])('%s', (_name, pattern, options, kind) => {
    const evidence = flakyEvidence(window(pattern), options);
    if (kind === null) expect(evidence).toBeNull();
    else expect(evidence).toMatchObject({ kind });
  });

  test('reports the number of flips and runs it was based on', () => {
    expect(flakyEvidence(window('PPFPF'), DEFAULTS)).toEqual({ kind: 'flips', flips: 3, runs: 5 });
  });

  test('mixed outcomes on one commit are evidence regardless of min-runs and threshold', () => {
    const outcomes = window('PF', ['same', 'same']);
    expect(flakyEvidence(outcomes, { minRuns: 10, quarantineThreshold: 10 })).toEqual({
      kind: 'same-commit',
      sha: 'same',
    });
  });

  test('a regression across two commits is not same-commit evidence', () => {
    expect(flakyEvidence(window('PPFF', ['a', 'a', 'b', 'b']), DEFAULTS)).toBeNull();
  });

  // A window that mixes events: runs recorded without a commit
  // (pull_request_target, workflow_run, ...) next to runs of push. The threshold
  // is out of reach, so only the same-commit rule can give evidence.
  describe('window with runs recorded without a commit', () => {
    const NO_FLIPS = { minRuns: 3, quarantineThreshold: 5 };

    test('a pass and a failure without a commit do not stop a later same-commit mix from being found', () => {
      expect(flakyEvidence(window('PFPF', [null, null, 'A', 'A']), NO_FLIPS)).toEqual({
        kind: 'same-commit',
        sha: 'A',
      });
    });

    test('a pass and a failure without a commit are not same-commit evidence themselves', () => {
      expect(flakyEvidence(window('PFPP', [null, null, 'A', 'A']), NO_FLIPS)).toBeNull();
      expect(flakyEvidence(window('PFPF', [null, null, 'A', 'B']), NO_FLIPS)).toBeNull();
    });
  });
});

describe('describeEvidence', () => {
  test('describes flips', () => {
    expect(describeEvidence({ kind: 'flips', flips: 3, runs: 7 })).toBe(
      '3 pass/fail flips in the last 7 runs'
    );
  });

  test('describes a same-commit mix with a shortened sha', () => {
    expect(
      describeEvidence({ kind: 'same-commit', sha: '0123456789abcdef0123456789abcdef01234567' })
    ).toBe('passed and failed on the same commit (0123456789ab)');
  });

  // The cell this text goes into is the one value of the flaky table that is
  // not a code span.
  test.each([
    ['ab|c`<b>@x\n::error::y', 'abcbxerrory'],
    ['<img src=x onerror=alert(1)>', 'imgsrcxonerr'],
    ['[x](https://example.test) | a | b', 'xhttpsexampl'],
    ['\u202Eabc\u200Fdef', 'abcdef'],
    ['---', ''],
  ])('only the letters and digits of a commit (%j) are shown', (sha, shown) => {
    const text = describeEvidence({ kind: 'same-commit', sha });
    expect(text).toBe(`passed and failed on the same commit (${shown})`);
    expect(text).toMatch(/^[ A-Za-z]+\([0-9A-Za-z]{0,12}\)$/);
  });

  test.each([[undefined], [null]])('a commit of %s is shown as nothing', (sha) => {
    expect(describeEvidence({ kind: 'same-commit', sha })).toBe(
      'passed and failed on the same commit ()'
    );
  });

  test('a commit that is not text is shown by its letters and digits', () => {
    expect(describeEvidence({ kind: 'same-commit', sha: 1234567 })).toBe(
      'passed and failed on the same commit (1234567)'
    );
  });
});

describe('classifyRun', () => {
  const run = (entries) => new Map(Object.entries(entries));
  const fail = (message = 'boom') => ({ outcome: 'fail', message });
  const pass = { outcome: 'pass', message: '' };
  const skipped = { outcome: 'skipped', message: '' };
  const noQuarantine = { version: 1, quarantined: {} };

  function classify({ outcomes, tests = {}, quarantined = {}, options = DEFAULTS }) {
    return classifyRun({
      outcomes: run(outcomes),
      history: { version: 2, runs: 1, tests },
      quarantine: { version: 1, quarantined },
      ...options,
    });
  }

  test('a failing test without history blocks', () => {
    const result = classify({ outcomes: { 'a::t': fail('nope') } });
    expect(result).toEqual({
      blocking: [{ testId: 'a::t', message: 'nope' }],
      flaky: [],
      quarantined: [],
    });
  });

  test('a failing test with flaky evidence is flaky, not blocking', () => {
    const result = classify({
      outcomes: { 'a::t': fail() },
      tests: { 'a::t': { lastRun: 1, outcomes: window('PFPF') } },
    });
    expect(result.blocking).toEqual([]);
    expect(result.flaky).toEqual([
      { testId: 'a::t', message: 'boom', evidence: { kind: 'flips', flips: 3, runs: 4 } },
    ]);
  });

  test('a quarantined failing test is quarantined whatever its history says', () => {
    const result = classify({
      outcomes: { 'a::t': fail() },
      tests: { 'a::t': { lastRun: 1, outcomes: window('FFFF') } },
      quarantined: { 'a::t': {} },
    });
    expect(result).toEqual({
      blocking: [],
      flaky: [],
      quarantined: [{ testId: 'a::t', message: 'boom' }],
    });
  });

  test('passing and skipped tests are never classified, even with a flaky history', () => {
    const result = classify({
      outcomes: { 'a::passes': pass, 'a::skipped': skipped },
      tests: {
        'a::passes': { lastRun: 1, outcomes: window('PFPFP') },
        'a::skipped': { lastRun: 1, outcomes: window('FFFF') },
      },
    });
    expect(result).toEqual({ blocking: [], flaky: [], quarantined: [] });
  });

  test('tests that are only in the history are ignored', () => {
    const result = classify({
      outcomes: { 'a::t': pass },
      tests: { 'a::deleted': { lastRun: 1, outcomes: window('FFFF') } },
      quarantined: { 'a::gone': {} },
    });
    expect(result).toEqual({ blocking: [], flaky: [], quarantined: [] });
  });

  test('every failing test lands in exactly one list', () => {
    const result = classify({
      outcomes: {
        'a::broken': fail(),
        'a::flaky': fail(),
        'a::quarantined': fail(),
        'a::ok': pass,
      },
      tests: {
        'a::broken': { lastRun: 1, outcomes: window('PPPF') },
        'a::flaky': { lastRun: 1, outcomes: window('PFPF') },
      },
      quarantined: { 'a::quarantined': {} },
    });
    expect(result.blocking.map((t) => t.testId)).toEqual(['a::broken']);
    expect(result.flaky.map((t) => t.testId)).toEqual(['a::flaky']);
    expect(result.quarantined.map((t) => t.testId)).toEqual(['a::quarantined']);
  });

  test('test ids that collide with Object.prototype members are ordinary ids', () => {
    const result = classifyRun({
      outcomes: run({ constructor: fail(), toString: fail() }),
      history: { version: 2, runs: 1, tests: {} },
      quarantine: noQuarantine,
      ...DEFAULTS,
    });
    expect(result.blocking.map((t) => t.testId)).toEqual(['constructor', 'toString']);
    expect(result.quarantined).toEqual([]);
  });
});
