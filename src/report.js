
'use strict';

/**
 * PR report generation — markdown for GitHub step summary and comments.
 */

function buildReport({ run, history, detection, quarantine }) {
  const lines = [];
  const { flaky, deterministicFailures, newCandidates, quarantined } = detection;

  lines.push('## Flaky Gate Report');
  lines.push('');
  lines.push(`| Metric | Value |`);
  lines.push(`| --- | --- |`);
  lines.push(`| Tests recorded this run | ${run.total} |`);
  lines.push(`| Passing | ${run.passed} |`);
  lines.push(`| Failing (deterministic) | ${deterministicFailures.length} |`);
  lines.push(`| Flaky (mixed outcomes) | ${flaky.length} |`);
  lines.push(`| Currently quarantined | ${quarantined.length} |`);
  lines.push(`| New quarantine candidates | ${newCandidates.length} |`);
  lines.push('');

  if (deterministicFailures.length > 0) {
    lines.push('### Deterministic failures (gate-blocking)');
    lines.push('');
    for (const f of deterministicFailures.slice(0, 20)) {
      lines.push(`- \`${f.testId}\` — ${f.message} (${f.failures} run(s) failing)`);
    }
    if (deterministicFailures.length > 20) {
      lines.push(`- ...and ${deterministicFailures.length - 20} more`);
    }
    lines.push('');
  }

  if (flaky.length > 0) {
    lines.push('### Flaky tests detected');
    lines.push('');
    lines.push('| Test | Runs | Pass | Fail | Quarantined |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const f of flaky.slice(0, 25)) {
      lines.push(
        `| \`${f.testId}\` | ${f.runs} | ${f.passes} | ${f.failures} | ${f.quarantined ? 'yes' : 'no'} |`
      );
    }
    if (flaky.length > 25) {
      lines.push(`| ...and ${flaky.length - 25} more | | | | |`);
    }
    lines.push('');
  }

  if (newCandidates.length > 0) {
    lines.push('### Newly quarantined');
    lines.push('');
    for (const c of newCandidates) {
      lines.push(`- \`${c.testId}\` moved to quarantine`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

module.exports = { buildReport };

