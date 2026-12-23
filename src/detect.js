
'use strict';

/**
 * Flaky detection — pure statistics, no AI.
 *
 * A test is flaky when it has produced BOTH passing and failing outcomes
 * across recorded runs. Deterministic failures are those that fail with a
 * consistent normalized message and never pass.
 *
 * Options:
 *   minRuns              minimum recorded runs before quarantine applies
 *   quarantineThreshold  failures required to auto-quarantine
 *   quarantine           quarantine file state (to check membership)
 */

function detectFlaky(history, options = {}) {
  const minRuns = options.minRuns ?? 3;
  const quarantine = options.quarantine || null;

  const flaky = [];
  const deterministicFailures = [];
  const quarantined = [];

  for (const [testId, entry] of Object.entries(history.tests)) {
    const hasFailures = entry.failures > 0;
    const hasPasses = entry.passes > 0;
    const isQuarantined =
      quarantine &&
      typeof quarantine.quarantined === 'object' &&
      Object.prototype.hasOwnProperty.call(quarantine.quarantined, testId);

    const flakyByHistory = hasFailures && hasPasses && entry.runs >= 1;

    if (flakyByHistory) {
      const detail = {
        testId,
        runs: entry.runs,
        passes: entry.passes,
        failures: entry.failures,
        distinctMessages: Object.keys(entry.failureMessages || {}).length,
        quarantined: isQuarantined,
      };
      flaky.push(detail);
      if (isQuarantined) quarantined.push(detail);
    }

    // Deterministic failure: currently failing, no pass history, and enough
    // runs to trust the signal. Skipped when below minRuns.
    const failingNow =
      entry.lastOutcome === 'fail' || entry.lastOutcome === 'error';

    if (failingNow && !hasPasses && entry.runs >= minRuns) {
      const msgs = Object.entries(entry.failureMessages || {});
      const repeatedSameMessage =
        entry.failures >= 2 && msgs.length === 1;
      const singleRunFailure = entry.runs === 1 && entry.failures === 1;

      if (repeatedSameMessage || (minRuns <= 1 && singleRunFailure)) {
        deterministicFailures.push({
          testId,
          message: msgs.length ? msgs[0][0] : '(no message)',
          failures: entry.failures,
        });
      }
    }
  }

  // New quarantine candidates: flaky by history, not yet quarantined,
  // with enough failures to trust the signal.
  const newCandidates = flaky.filter(
    (f) => !f.quarantined && f.failures >= (options.quarantineThreshold ?? 2)
  );

  return { flaky, deterministicFailures, quarantined, newCandidates };
}

module.exports = { detectFlaky };

