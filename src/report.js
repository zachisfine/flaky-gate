'use strict';

const { describeEvidence } = require('./detect');
const { singleLine, truncate } = require('./sanitize');

/**
 * Report generation: markdown for the GitHub step summary and the PR comment.
 *
 * Every number comes from the same values as the action outputs, and the
 * quarantine sections describe what was actually written to the quarantine
 * file in this run.
 *
 * Test ids and failure messages are not written by the workflow author, so
 * each of them is shown through `code` and nothing else: as an inline code
 * span, in which markdown, HTML, links, images, @mentions and issue references
 * are all plain text. (The commit in the evidence of a flaky test comes from
 * the history file; ./detect reduces it to letters and digits.)
 *
 * The report is bounded: every list shows at most MAX_LISTED entries, and an
 * id or a message at most MAX_VALUE_LENGTH characters. Its largest possible
 * size is well below what a step summary (1 MiB) and a PR comment (65536
 * characters) can hold.
 */

/** Entries shown per list; the rest is counted in an "...and N more" line. */
const MAX_LISTED = 25;

/** Longest test id or failure message shown. */
const MAX_VALUE_LENGTH = 200;

/** Shown for a value with nothing in it: an empty code span is not one. */
const EMPTY = '(empty)';

/**
 * A pipe inside a table cell has to be escaped, also within a code span. The
 * backslashes in front of it are part of what the table reads: an odd number
 * of them would escape each other and leave the pipe to end the cell, so one
 * more is added to make the number even.
 */
function escapeTablePipes(text) {
  return text.replace(
    /(\\*)\|/g,
    (_, slashes) => `${slashes}${slashes.length % 2 === 1 ? '\\' : ''}\\|`
  );
}

/**
 * An untrusted value as an inline code span that cannot be left from inside.
 *
 * Line breaks and control characters become spaces, so the value stays on its
 * line; it is cut to MAX_VALUE_LENGTH; a backtick, the only character that
 * could end the span, becomes an apostrophe. With `table` set the result is
 * also safe as the content of a table cell.
 *
 * @param {unknown} text
 * @param {{table?: boolean}} [options]
 */
function code(text, { table = false } = {}) {
  const clean = truncate(singleLine(text), MAX_VALUE_LENGTH).replace(/`/g, "'") || EMPTY;
  return `\`${table ? escapeTablePipes(clean) : clean}\``;
}

function listSection(lines, title, intro, items, render) {
  if (items.length === 0) return;
  lines.push(`### ${title}`, '');
  lines.push(intro, '');
  for (const item of items.slice(0, MAX_LISTED)) lines.push(`- ${render(item)}`);
  if (items.length > MAX_LISTED) lines.push(`- ...and ${items.length - MAX_LISTED} more`);
  lines.push('');
}

function withMessage({ testId, message }) {
  return singleLine(message) ? `${code(testId)}: ${code(message)}` : code(testId);
}

/**
 * @param {object} args
 * @param {{total: number, passed: number, failed: number, skipped: number}} args.counts
 *   merged outcomes of this run
 * @param {{blocking: object[], flaky: object[], quarantined: object[]}} args.classification
 * @param {{added: string[], released: string[], expired: string[]}} args.quarantineChanges
 *   changes written to the quarantine file in this run (empty lists when none)
 * @param {number} args.quarantinedTotal  entries in the quarantine file after this run
 * @param {boolean} args.updateQuarantine value of the update-quarantine input
 * @param {boolean} [args.quarantineUnusable] the quarantine file exists but could
 *   not be used, so this run left it as it is
 */
function buildReport({
  counts,
  classification,
  quarantineChanges,
  quarantinedTotal,
  updateQuarantine,
  quarantineUnusable = false,
}) {
  const { blocking, flaky, quarantined } = classification;
  const { added, released, expired } = quarantineChanges;
  const addedIds = new Set(added);
  const lines = [];

  lines.push('## Flaky Gate Report', '');
  lines.push('| Metric | Value |', '| --- | --- |');
  lines.push(`| Tests in this run | ${counts.total} |`);
  lines.push(`| Passed | ${counts.passed} |`);
  lines.push(`| Skipped | ${counts.skipped} |`);
  lines.push(`| Failed | ${counts.failed} |`);
  lines.push(`| Failed, blocking (\`deterministic-failures\`) | ${blocking.length} |`);
  lines.push(
    `| Failed, flaky or quarantined (\`flaky-count\`) | ${flaky.length + quarantined.length} |`
  );
  lines.push(`| Added to quarantine in this run | ${added.length} |`);
  lines.push(`| Removed from quarantine in this run | ${released.length + expired.length} |`);
  lines.push(`| Quarantined in total (\`quarantined-count\`) | ${quarantinedTotal} |`);
  lines.push('');

  listSection(
    lines,
    'Blocking failures',
    'These tests failed in this run and nothing shows them to be flaky.',
    blocking,
    withMessage
  );

  if (flaky.length > 0) {
    lines.push('### Flaky failures', '');
    lines.push(
      'These tests failed in this run and their recorded outcomes show them to be flaky. ' +
        'They fail the gate only when `fail-on-flaky` is set.',
      ''
    );
    lines.push('| Test | Evidence | Quarantine |', '| --- | --- | --- |');
    for (const f of flaky.slice(0, MAX_LISTED)) {
      const state = addedIds.has(f.testId)
        ? 'added in this run'
        : !updateQuarantine
          ? 'not added (`update-quarantine` is off)'
          : quarantineUnusable
            ? 'not added (the quarantine file could not be used and was left as it is)'
            : 'not added (the quarantine file was not written)';
      lines.push(
        `| ${code(f.testId, { table: true })} | ${describeEvidence(f.evidence)} | ${state} |`
      );
    }
    if (flaky.length > MAX_LISTED) lines.push(`| ...and ${flaky.length - MAX_LISTED} more | | |`);
    lines.push('');
  }

  listSection(
    lines,
    'Quarantined failures',
    'These tests failed in this run and were already in the quarantine file. ' +
      'They fail the gate only when `fail-on-flaky` is set.',
    quarantined,
    withMessage
  );
  listSection(
    lines,
    'Released from quarantine',
    'Every recorded run in the history window of these tests passed.',
    released,
    (testId) => code(testId)
  );
  listSection(
    lines,
    'Dropped from quarantine',
    'These tests have not been part of the results for a long time.',
    expired,
    (testId) => code(testId)
  );

  return lines.join('\n');
}

module.exports = { buildReport, code, MAX_LISTED, MAX_VALUE_LENGTH };
