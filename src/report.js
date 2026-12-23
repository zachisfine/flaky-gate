'use strict';

const { describeEvidence } = require('./detect');

/**
 * Report generation: markdown for the GitHub step summary and the PR comment.
 *
 * Every number comes from the same values as the action outputs, and the
 * quarantine sections describe what was actually written to the quarantine
 * file in this run.
 */

const MAX_LISTED = 25;

/** A test id as inline code that cannot break a list or a table. */
function code(text) {
  const clean = String(text)
    .replace(/[\r\n]+/g, ' ')
    .replace(/`/g, "'")
    .replace(/\|/g, '\\|');
  return `\`${clean}\``;
}

function listSection(lines, title, intro, items, render) {
  if (items.length === 0) return;
  lines.push(`### ${title}`, '');
  if (intro) lines.push(intro, '');
  for (const item of items.slice(0, MAX_LISTED)) lines.push(`- ${render(item)}`);
  if (items.length > MAX_LISTED) lines.push(`- ...and ${items.length - MAX_LISTED} more`);
  lines.push('');
}

function withMessage({ testId, message }) {
  return message ? `${code(testId)}: ${message}` : code(testId);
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
      lines.push(`| ${code(f.testId)} | ${describeEvidence(f.evidence)} | ${state} |`);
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
    code
  );
  listSection(
    lines,
    'Dropped from quarantine',
    'These tests have not been part of the results for a long time.',
    expired,
    code
  );

  return lines.join('\n');
}

module.exports = { buildReport };
