'use strict';

const { describeEvidence } = require('./detect');
const { singleLine, truncate } = require('./sanitize');

/**
 * Report generation: markdown for the GitHub step summary and the PR comment.
 *
 * The report starts with the verdict of the gate: whether it passed or failed,
 * how the test command ended, and every reason for a failure, in the words of
 * the error annotations of the step. Every number comes from the same values
 * as the action outputs, and the quarantine sections describe what was
 * actually written to the quarantine file in this run.
 *
 * Test ids and failure messages are not written by the workflow author, and
 * the reasons for a failure quote test ids, file names and error messages. So
 * each of them is shown through `code` and nothing else: as an inline code
 * span, in which markdown, HTML, links, images, @mentions and issue references
 * are all plain text. (The commit in the evidence of a flaky test comes from
 * the history file; ./detect reduces it to letters and digits.)
 *
 * The report is bounded: every list shows at most MAX_LISTED entries, an id or
 * a message at most MAX_VALUE_LENGTH characters, and the verdict at most
 * MAX_REASONS reasons of MAX_REASON_LENGTH characters each. Its largest
 * possible size is well below what a step summary (1 MiB) and a PR comment
 * (65536 characters) can hold.
 */

const TITLE = '## Flaky Gate Report';

/** Entries shown per list; the rest is counted in an "...and N more" line. */
const MAX_LISTED = 25;

/** Longest test id or failure message shown. */
const MAX_VALUE_LENGTH = 200;

/** Reasons for a failed gate shown; the rest is counted in an "...and N more" line. */
const MAX_REASONS = 10;

/**
 * Longest reason shown. A reason is a sentence or two that may quote up to
 * five test ids or a few paths, so it gets more room than a single value.
 */
const MAX_REASON_LENGTH = 1000;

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
 * line; it is cut to `max` characters; a backtick, the only character that
 * could end the span, becomes an apostrophe. With `table` set the result is
 * also safe as the content of a table cell.
 *
 * @param {unknown} text
 * @param {{table?: boolean, max?: number}} [options]
 */
function code(text, { table = false, max = MAX_VALUE_LENGTH } = {}) {
  const clean = truncate(singleLine(text), max).replace(/`/g, "'") || EMPTY;
  return `\`${table ? escapeTablePipes(clean) : clean}\``;
}

/**
 * The title and the verdict, the start of every report: whether the gate
 * passed or failed, how the test command ended, and each reason for a failure.
 *
 * @param {string[]} lines  the report so far; the section is added to it
 * @param {object} verdict
 * @param {string[]} verdict.reasons  why the gate failed, in the words of the
 *   error annotations; none when it passed
 * @param {string|null} verdict.commandExit  how the test command ended, as the
 *   end of a sentence about it ("exited 3"); null when it was not run
 */
function verdictSection(lines, { reasons, commandExit }) {
  const failed = reasons.length > 0;
  const command = commandExit
    ? `The test command ${commandExit}.`
    : 'The test command was not run.';
  lines.push(TITLE, '');
  lines.push(`**Gate ${failed ? 'failed' : 'passed'}.** ${command}`, '');
  if (!failed) return;
  for (const reason of reasons.slice(0, MAX_REASONS)) {
    lines.push(`- ${code(reason, { max: MAX_REASON_LENGTH })}`);
  }
  if (reasons.length > MAX_REASONS) lines.push(`- ...and ${reasons.length - MAX_REASONS} more`);
  lines.push('');
}

/** What a failure of a flaky or quarantined test means for the gate in this run. */
function excusedPolicy(failOnFlaky) {
  return failOnFlaky
    ? '`fail-on-flaky` is set, so they fail the gate.'
    : 'They do not fail the gate: `fail-on-flaky` is not set.';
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
 * @param {boolean} [args.failOnFlaky] value of the fail-on-flaky input
 * @param {string[]} [args.reasons] why the gate failed (see `verdictSection`);
 *   none when it passed
 * @param {string|null} [args.commandExit] how the test command ended (see
 *   `verdictSection`)
 */
function buildReport({
  reasons = [],
  commandExit = null,
  failOnFlaky = false,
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

  verdictSection(lines, { reasons, commandExit });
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
        excusedPolicy(failOnFlaky),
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
      excusedPolicy(failOnFlaky),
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

/**
 * The report of a step that failed before it had a full report to give: the
 * verdict with the reason, and nothing else.
 *
 * @param {object} args
 * @param {string} args.reason  why the step failed, in the words of its error annotation
 * @param {string|null} [args.commandExit] how the test command ended (see
 *   `verdictSection`); null when it was not run
 */
function buildFailureReport({ reason, commandExit = null }) {
  const lines = [];
  verdictSection(lines, { reasons: [reason], commandExit });
  lines.push('The step failed before it could finish a full report, so this one has no counts.');
  return lines.join('\n');
}

module.exports = {
  buildReport,
  buildFailureReport,
  code,
  MAX_LISTED,
  MAX_VALUE_LENGTH,
  MAX_REASONS,
  MAX_REASON_LENGTH,
};
