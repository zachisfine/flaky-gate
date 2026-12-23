'use strict';

const { buildReport } = require('../src/report');

const NONE = { added: [], released: [], expired: [] };
const EMPTY = { blocking: [], flaky: [], quarantined: [] };
const FLIPS = { kind: 'flips', flips: 2, runs: 5 };

function report(overrides = {}) {
  return buildReport({
    counts: { total: 3, passed: 3, failed: 0, skipped: 0 },
    classification: EMPTY,
    quarantineChanges: NONE,
    quarantinedTotal: 0,
    updateQuarantine: true,
    ...overrides,
  });
}

/** Value of a row of the metric table, by the start of its label. */
function metric(markdown, label) {
  const row = markdown.split('\n').find((line) => line.startsWith(`| ${label}`));
  if (!row) throw new Error(`no metric row starting with "${label}"`);
  return Number(row.split('|')[2].trim());
}

describe('buildReport', () => {
  test('a green run reports its counts and no failure sections', () => {
    const markdown = report();
    expect(markdown).toMatch(/^## Flaky Gate Report/);
    expect(metric(markdown, 'Tests in this run')).toBe(3);
    expect(metric(markdown, 'Passed')).toBe(3);
    expect(metric(markdown, 'Failed |')).toBe(0);
    expect(markdown).not.toContain('###');
  });

  test('the counters are the values of the action outputs', () => {
    const markdown = report({
      counts: { total: 7, passed: 2, failed: 4, skipped: 1 },
      classification: {
        blocking: [{ testId: 'a::broken', message: 'expected 1 to be 2' }],
        flaky: [{ testId: 'a::flaky', message: 'timeout', evidence: FLIPS }],
        quarantined: [
          { testId: 'a::q1', message: '' },
          { testId: 'a::q2', message: 'boom' },
        ],
      },
      quarantineChanges: { added: ['a::flaky'], released: ['a::healed'], expired: ['a::gone'] },
      quarantinedTotal: 9,
    });

    expect(metric(markdown, 'Skipped')).toBe(1);
    expect(metric(markdown, 'Failed |')).toBe(4);
    expect(metric(markdown, 'Failed, blocking (`deterministic-failures`)')).toBe(1);
    expect(metric(markdown, 'Failed, flaky or quarantined (`flaky-count`)')).toBe(3);
    expect(metric(markdown, 'Added to quarantine in this run')).toBe(1);
    expect(metric(markdown, 'Removed from quarantine in this run')).toBe(2);
    expect(metric(markdown, 'Quarantined in total (`quarantined-count`)')).toBe(9);

    expect(markdown).toContain('### Blocking failures');
    expect(markdown).toContain('- `a::broken`: expected 1 to be 2');
    expect(markdown).toContain(
      '| `a::flaky` | 2 pass/fail flips in the last 5 runs | added in this run |'
    );
    expect(markdown).toContain('### Quarantined failures');
    expect(markdown).toContain('- `a::q1`\n');
    expect(markdown).toContain('- `a::q2`: boom');
    expect(markdown).toContain('### Released from quarantine');
    expect(markdown).toContain('- `a::healed`');
    expect(markdown).toContain('### Dropped from quarantine');
    expect(markdown).toContain('- `a::gone`');
  });

  test.each([
    // update-quarantine, file unusable, ids written, expected state and "added" counter
    [true, false, ['a::flaky'], 'added in this run', 1],
    [false, false, [], 'not added (`update-quarantine` is off)', 0],
    [false, true, [], 'not added (`update-quarantine` is off)', 0],
    [true, false, [], 'not added (the quarantine file was not written)', 0],
    [true, true, [], 'not added (the quarantine file could not be used and was left as it is)', 0],
  ])(
    'a flaky test is reported as quarantined only when it was written (update=%s, unusable=%s, written=%j)',
    (updateQuarantine, quarantineUnusable, added, state, addedCount) => {
      const markdown = report({
        counts: { total: 1, passed: 0, failed: 1, skipped: 0 },
        classification: {
          ...EMPTY,
          flaky: [{ testId: 'a::flaky', message: 'x', evidence: FLIPS }],
        },
        quarantineChanges: { ...NONE, added },
        quarantinedTotal: added.length,
        updateQuarantine,
        quarantineUnusable,
      });
      expect(markdown).toContain(`| ${state} |`);
      expect(metric(markdown, 'Added to quarantine in this run')).toBe(addedCount);
      expect(metric(markdown, 'Quarantined in total')).toBe(added.length);
    }
  );

  test('test ids cannot break the table or the list they are shown in', () => {
    const markdown = report({
      counts: { total: 2, passed: 0, failed: 2, skipped: 0 },
      classification: {
        ...EMPTY,
        blocking: [{ testId: 'a::line\nbreak', message: '' }],
        flaky: [{ testId: 'a::pipe|and`tick', message: '', evidence: FLIPS }],
      },
    });
    expect(markdown).toContain('- `a::line break`');
    expect(markdown).toContain("| `a::pipe\\|and'tick` |");
  });

  test('long lists are cut off with a count of the rest', () => {
    const blocking = Array.from({ length: 30 }, (_, i) => ({ testId: `a::t${i}`, message: '' }));
    const markdown = report({
      counts: { total: 30, passed: 0, failed: 30, skipped: 0 },
      classification: { ...EMPTY, blocking },
    });
    expect(markdown).toContain('- `a::t24`');
    expect(markdown).not.toContain('- `a::t25`');
    expect(markdown).toContain('- ...and 5 more');
    expect(metric(markdown, 'Failed, blocking')).toBe(30);
  });

  test('a long flaky table is cut off with a count of the rest', () => {
    const flaky = Array.from({ length: 28 }, (_, i) => ({
      testId: `a::f${i}`,
      message: '',
      evidence: FLIPS,
    }));
    const markdown = report({
      counts: { total: 28, passed: 0, failed: 28, skipped: 0 },
      classification: { ...EMPTY, flaky },
      quarantineChanges: { ...NONE, added: flaky.map((f) => f.testId) },
      quarantinedTotal: 28,
    });
    const rows = markdown.split('\n').filter((line) => line.startsWith('| `a::f'));
    expect(rows).toHaveLength(25);
    expect(markdown).toContain('| `a::f24` |');
    expect(markdown).not.toContain('`a::f25`');
    expect(markdown).toContain('\n| ...and 3 more | | |\n');
    expect(metric(markdown, 'Failed, flaky or quarantined (`flaky-count`)')).toBe(28);
    expect(metric(markdown, 'Added to quarantine in this run')).toBe(28);
  });

  test('a flaky table of exactly the limit has no cut-off row', () => {
    const flaky = Array.from({ length: 25 }, (_, i) => ({
      testId: `a::f${i}`,
      message: '',
      evidence: FLIPS,
    }));
    const markdown = report({ classification: { ...EMPTY, flaky } });
    expect(markdown).toContain('| `a::f24` |');
    expect(markdown).not.toContain('...and');
  });
});
