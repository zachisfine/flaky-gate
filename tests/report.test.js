'use strict';

const {
  buildReport,
  buildFailureReport,
  code,
  MAX_LISTED,
  MAX_VALUE_LENGTH,
  MAX_REASONS,
  MAX_REASON_LENGTH,
} = require('../src/report');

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

  test('the verdict is the first thing after the title, before the counts', () => {
    expect(report({ commandExit: 'exited 0' }).split('\n').slice(0, 5)).toEqual([
      '## Flaky Gate Report',
      '',
      '**Gate passed.** The test command exited 0.',
      '',
      '| Metric | Value |',
    ]);
  });

  test('a failed gate lists every reason below the verdict, then the counts', () => {
    const reasons = [
      'Gate failed: test command exited 3 but none of the 3 parsed test(s) failed or errored.',
      'Could not write history file "/state/history.json" (input "history-file"): EACCES',
    ];
    const lines = report({ reasons, commandExit: 'exited 3' }).split('\n');
    expect(lines.slice(0, 8)).toEqual([
      '## Flaky Gate Report',
      '',
      '**Gate failed.** The test command exited 3.',
      '',
      `- \`${reasons[0]}\``,
      `- \`${reasons[1]}\``,
      '',
      '| Metric | Value |',
    ]);
  });

  test('a passing report has no list of reasons', () => {
    expect(report({ commandExit: 'exited 0' })).not.toMatch(/^- /m);
  });

  test('how the command ended is said in the words it is given in', () => {
    const markdown = report({ commandExit: 'was terminated by a signal without an exit code' });
    expect(markdown).toContain(
      '**Gate passed.** The test command was terminated by a signal without an exit code.\n'
    );
  });

  test('a command that was not run is reported as such', () => {
    expect(report({ reasons: ['x'] })).toContain(
      '**Gate failed.** The test command was not run.\n'
    );
  });

  test.each([
    [true, '`fail-on-flaky` is set, so they fail the gate.'],
    [false, 'They do not fail the gate: `fail-on-flaky` is not set.'],
  ])(
    'the flaky and quarantined sections say what fail-on-flaky=%s means for them',
    (failOnFlaky, policy) => {
      const markdown = report({
        failOnFlaky,
        counts: { total: 2, passed: 0, failed: 2, skipped: 0 },
        classification: {
          ...EMPTY,
          flaky: [{ testId: 'a::flaky', message: '', evidence: FLIPS }],
          quarantined: [{ testId: 'a::q', message: '' }],
        },
      });
      expect(markdown).toContain(
        `These tests failed in this run and their recorded outcomes show them to be flaky. ${policy}\n`
      );
      expect(markdown).toContain(
        `These tests failed in this run and were already in the quarantine file. ${policy}\n`
      );
      expect(markdown).not.toContain('only when');
    }
  );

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

  test.each(HOSTILE)('%s in a reason for a failed gate stays inside its code span', (_, text) => {
    const reasons = [`Gate failed: 1 test failed: ${text}.`, text];
    const builds = {
      full: (list) => report({ reasons: list, commandExit: 'exited 1' }),
      early: (list) => buildFailureReport({ reason: list[0], commandExit: 'exited 1' }),
    };
    for (const build of Object.values(builds)) {
      const markdown = build(reasons);
      // Nothing of it adds a line: the report has the lines of the same report with tame reasons.
      expect(markdown.split('\n')).toHaveLength(build(['one', 'two']).split('\n').length);
      expect(markdown.replace(/\n/g, '')).not.toMatch(
        /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u
      );
      for (const line of markdown.split('\n')) {
        expect((line.match(/`/g) || []).length % 2).toBe(0);
        expect(outsideCode(line)).not.toMatch(/[<>@[\]!]|https?:|::/);
        expect(line).not.toMatch(/^\s*(::|##\[)/);
      }
      const items = markdown.split('\n').filter((line) => line.startsWith('- '));
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(item).toMatch(/^- `[^`]+`$/);
    }
  });

  test('a reason is not cut like a test id, but at its own limit, with an ellipsis', () => {
    const fits = `Gate failed: ${'x'.repeat(MAX_REASON_LENGTH - 13)}`;
    const long = `Gate failed: ${'y'.repeat(5000)}`;
    expect(fits).toHaveLength(MAX_REASON_LENGTH);
    expect(MAX_REASON_LENGTH).toBeGreaterThan(MAX_VALUE_LENGTH);

    const items = report({ reasons: [fits, long] })
      .split('\n')
      .filter((line) => line.startsWith('- '));
    expect(items).toEqual([`- \`${fits}\``, `- \`${long.slice(0, MAX_REASON_LENGTH - 1)}…\``]);
    expect(buildFailureReport({ reason: long })).toContain(
      `\n- \`${long.slice(0, MAX_REASON_LENGTH - 1)}…\`\n`
    );
  });

  test('more reasons than the limit are cut off with a count of the rest', () => {
    const reasons = Array.from({ length: MAX_REASONS + 3 }, (_, i) => `reason ${i}`);
    const items = report({ reasons })
      .split('\n')
      .filter((line) => line.startsWith('- '));
    expect(items).toHaveLength(MAX_REASONS + 1);
    expect(items[MAX_REASONS - 1]).toBe(`- \`reason ${MAX_REASONS - 1}\``);
    expect(items[MAX_REASONS]).toBe('- ...and 3 more');
  });

  test('exactly the limit of reasons has no cut-off line', () => {
    const reasons = Array.from({ length: MAX_REASONS }, (_, i) => `reason ${i}`);
    expect(report({ reasons })).not.toContain('...and');
  });

  test('a reason with nothing in it is a placeholder, not an empty span', () => {
    expect(report({ reasons: [' \n '] })).toContain('\n- `(empty)`\n');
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
      // More reasons than are shown, each longer than is shown.
      reasons: many.slice(0, 5 * MAX_REASONS),
      commandExit: 'was terminated by a signal without an exit code',
      failOnFlaky: true,
      counts: { total: 15000, passed: 0, failed: 15000, skipped: 0 },
      classification: { blocking: failures, flaky: failures, quarantined: failures },
      quarantineChanges: { added: [], released: many, expired: many },
      quarantinedTotal: 5000,
      quarantineUnusable: true,
    });

    expect(markdown.split('\n').filter((line) => line.startsWith('- `'))).toHaveLength(
      MAX_REASONS + 4 * MAX_LISTED
    );
    expect(markdown).toContain(`\n- ...and ${4 * MAX_REASONS} more\n`);
    expect(markdown.length).toBeLessThan(65000);
    expect(Buffer.byteLength(markdown, 'utf8')).toBeLessThan(1024 * 1024);
  });
});

describe('buildFailureReport', () => {
  test('is the verdict, the reason and a note that there are no counts', () => {
    const reason = 'Result file "/w/junit.xml" does not exist (test command exited 2).';
    expect(buildFailureReport({ reason, commandExit: 'exited 2' })).toBe(
      [
        '## Flaky Gate Report',
        '',
        '**Gate failed.** The test command exited 2.',
        '',
        `- \`${reason}\``,
        '',
        'The step failed before it could finish a full report, so this one has no counts.',
      ].join('\n')
    );
  });

  test('says that the command was not run when it was not', () => {
    expect(buildFailureReport({ reason: 'Unsupported result-format "tap".' })).toContain(
      '**Gate failed.** The test command was not run.\n'
    );
  });

  test('is small whatever the reason is', () => {
    const markdown = buildFailureReport({ reason: '\\|'.repeat(50000), commandExit: 'exited 1' });
    expect(markdown.length).toBeLessThan(MAX_REASON_LENGTH + 300);
  });
});
