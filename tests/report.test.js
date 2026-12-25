'use strict';

const { buildReport, code, MAX_LISTED, MAX_VALUE_LENGTH } = require('../src/report');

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
    expect(markdown).toContain('- `a::broken`: `expected 1 to be 2`\n');
    expect(markdown).toContain(
      '| `a::flaky` | 2 pass/fail flips in the last 5 runs | added in this run |'
    );
    expect(markdown).toContain('### Quarantined failures');
    expect(markdown).toContain('- `a::q1`\n');
    expect(markdown).toContain('- `a::q2`: `boom`\n');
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

/** Cells of a table row, split the way GitHub does: at pipes that are not escaped. */
function cells(row) {
  const out = [];
  let cell = '';
  for (let i = 0; i < row.length; i += 1) {
    if (row[i] === '\\' && i + 1 < row.length) {
      cell += row[i] + row[i + 1];
      i += 1;
    } else if (row[i] === '|') {
      out.push(cell);
      cell = '';
    } else {
      cell += row[i];
    }
  }
  out.push(cell);
  return out.slice(1, -1).map((c) => c.trim());
}

/** Everything in a line of the report that is outside of a code span. */
function outsideCode(line) {
  return line.replace(/`[^`]*`/g, '');
}

const HOSTILE = [
  ['a backtick that would end the code span', 'a::x` <b>bold</b> `y'],
  ['a run of backticks', 'a::```\n# heading\n```'],
  ['HTML', 'a::<img src=x onerror=alert(1)><details open><summary>s</summary>'],
  ['an HTML comment', 'a::<!-- flaky-gate:report -->'],
  ['a mention', 'a::@octocat and @org/team'],
  ['a link and an image', 'a::[click](https://example.test) ![i](https://example.test/i.png)'],
  ['a bare URL and an issue reference', 'a::https://example.test/x #1 GH-2'],
  ['line breaks', 'a::one\r\ntwo\nthree\rfour\u2028five\u2029six'],
  ['a workflow command on its own line', 'a::x\n::error file=README.md,line=1::forged'],
  ['control characters', 'a::bell\u0007esc\u001b[31mred\u0000nul\ttab'],
  ['bidirectional overrides', 'a::\u202Eevil\u2066x\u2069'],
  ['pipes', 'a::x | y || z'],
  ['a backslash before a pipe', 'a::x\\| y \\\\| z \\\\\\|'],
  ['markdown emphasis and headings', 'a::*x* _y_ ~~z~~ # h > q'],
];

describe('untrusted text in the report', () => {
  test.each(HOSTILE)('%s in a test id or a message stays inside its code span', (_, text) => {
    const markdown = report({
      counts: { total: 3, passed: 0, failed: 3, skipped: 0 },
      classification: {
        blocking: [{ testId: text, message: text }],
        flaky: [{ testId: text, message: text, evidence: FLIPS }],
        quarantined: [{ testId: text, message: text }],
      },
      quarantineChanges: { added: [text], released: [text], expired: [text] },
      quarantinedTotal: 1,
    });

    // Nothing of it adds a line: the report has the lines of the same report with a tame id.
    const tame = report({
      counts: { total: 3, passed: 0, failed: 3, skipped: 0 },
      classification: {
        blocking: [{ testId: 'a::t', message: 'm' }],
        flaky: [{ testId: 'a::t', message: 'm', evidence: FLIPS }],
        quarantined: [{ testId: 'a::t', message: 'm' }],
      },
      quarantineChanges: { added: ['a::t'], released: ['a::t'], expired: ['a::t'] },
      quarantinedTotal: 1,
    });
    expect(markdown.split('\n')).toHaveLength(tame.split('\n').length);
    // No control character other than the line breaks of the report itself.
    expect(markdown.replace(/\n/g, '')).not.toMatch(
      /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u
    );

    const lines = markdown.split('\n');
    for (const line of lines) {
      // Backticks pair up on every line, so no span is left open or closed early.
      expect((line.match(/`/g) || []).length % 2).toBe(0);
      // Outside of the code spans there is only text this action wrote.
      expect(outsideCode(line)).not.toMatch(/[<>@[\]!]|https?:|::/);
      expect(line).not.toMatch(/^\s*(::|##\[)/);
    }

    const row = lines.find((line) => line.startsWith('| `') && line.includes('flips'));
    expect(cells(row)).toHaveLength(3);
    expect(cells(row)[1]).toBe('2 pass/fail flips in the last 5 runs');
    expect(cells(row)[2]).toBe('added in this run');

    const items = lines.filter((line) => line.startsWith('- '));
    expect(items).toHaveLength(4);
    for (const item of items) expect(item).toMatch(/^- `[^`]+`(: `[^`]+`)?$/);
  });

  test.each([
    ['x|y', '`x\\|y`'],
    ['x\\|y', '`x\\\\\\|y`'],
    ['x\\\\|y', '`x\\\\\\|y`'],
    ['x\\y', '`x\\y`'],
    ['||', '`\\|\\|`'],
  ])('in a table cell the pipe of %j is escaped whatever precedes it', (text, expected) => {
    expect(code(text, { table: true })).toBe(expected);
    expect(cells(`| ${code(text, { table: true })} | b |`)).toHaveLength(2);
  });

  test('outside of a table pipes and backslashes are left as they are', () => {
    expect(code('x\\|y')).toBe('`x\\|y`');
  });

  test('a backtick becomes an apostrophe, so the span cannot be closed from inside', () => {
    expect(code('a`b``c')).toBe("`a'b''c`");
  });

  test.each([[''], ['  '], ['\n\t'], [null], [undefined]])(
    'an id with nothing in it (%j) is shown as a placeholder, not as an empty span',
    (text) => {
      expect(code(text)).toBe('`(empty)`');
    }
  );

  test('a message of only white space is left out', () => {
    const markdown = report({
      classification: { ...EMPTY, blocking: [{ testId: 'a::t', message: ' \n ' }] },
    });
    expect(markdown).toContain('- `a::t`\n');
  });

  test('a long id or message is cut to the limit with an ellipsis', () => {
    const long = `a::${'x'.repeat(5000)}`;
    const markdown = report({
      classification: { ...EMPTY, blocking: [{ testId: long, message: 'm'.repeat(5000) }] },
    });
    const item = markdown.split('\n').find((line) => line.startsWith('- '));
    expect(item).toBe(
      `- \`a::${'x'.repeat(MAX_VALUE_LENGTH - 4)}…\`: \`${'m'.repeat(MAX_VALUE_LENGTH - 1)}…\``
    );
    expect(code(`${'x'.repeat(MAX_VALUE_LENGTH - 2)}\u{1F600}\u{1F600}`)).toBe(
      `\`${'x'.repeat(MAX_VALUE_LENGTH - 2)}…\``
    );
  });

  test('the largest possible report fits a PR comment and a step summary', () => {
    // Every list full and over its limit, every id and message as long and as
    // expensive to escape as they get.
    const worst = (i) => `${String(i).padStart(4, '0')}${'\\|'.repeat(5000)}`;
    const many = Array.from({ length: 5000 }, (_, i) => worst(i));
    const failures = many.map((testId) => ({ testId, message: worst('m'), evidence: FLIPS }));
    const markdown = report({
      counts: { total: 15000, passed: 0, failed: 15000, skipped: 0 },
      classification: { blocking: failures, flaky: failures, quarantined: failures },
      quarantineChanges: { added: [], released: many, expired: many },
      quarantinedTotal: 5000,
      quarantineUnusable: true,
    });

    expect(markdown.split('\n').filter((line) => line.startsWith('- `'))).toHaveLength(
      4 * MAX_LISTED
    );
    expect(markdown.length).toBeLessThan(65000);
    expect(Buffer.byteLength(markdown, 'utf8')).toBeLessThan(1024 * 1024);
  });
});
