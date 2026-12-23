'use strict';

/**
 * One outcome per test id for a run.
 *
 * A result file can contain the same test id more than once: parameterized
 * cases that share a name, a suite reported twice, or a reporter that emits
 * every retry. The gate works with a single outcome per id per run:
 *
 *   - any failing instance (`fail` or `error`) makes the test `fail`,
 *   - otherwise any passing instance makes it `pass`,
 *   - otherwise every instance was skipped and it is `skipped`.
 *
 * A pass and a failure under one id in the same run is NOT taken as evidence of
 * flakiness. The result file cannot tell a retried test from several different
 * parameter cases that share an id, and in the second case one of them is
 * simply broken. Treating the mix as flaky would hide that, so fail wins and
 * the test is judged like any other failing test. Retries become evidence when
 * they are separate runs of the action on the same commit (see ./detect).
 */

function isFailing(outcome) {
  return outcome === 'fail' || outcome === 'error';
}

/**
 * @param {Array<{id: string, outcome: string, message?: string, failureType?: string}>} tests
 * @returns {{ outcomes: Map<string, {outcome: 'pass'|'fail'|'skipped', message: string}>, duplicateIds: string[] }}
 *   `outcomes` keeps the order in which ids first appear; `message` is the
 *   detail of the first failing instance (empty when the test did not fail).
 */
function mergeOutcomes(tests) {
  const outcomes = new Map();
  const duplicates = new Set();

  for (const test of tests) {
    const failing = isFailing(test.outcome);
    const outcome = failing ? 'fail' : test.outcome === 'pass' ? 'pass' : 'skipped';
    const message = failing ? test.message || test.failureType || '' : '';

    const merged = outcomes.get(test.id);
    if (!merged) {
      outcomes.set(test.id, { outcome, message });
      continue;
    }
    duplicates.add(test.id);
    if (merged.outcome === 'fail') continue;
    if (outcome === 'fail') {
      merged.outcome = 'fail';
      merged.message = message;
    } else if (outcome === 'pass') {
      merged.outcome = 'pass';
    }
  }

  return { outcomes, duplicateIds: [...duplicates] };
}

/** Number of merged outcomes per kind: { total, passed, failed, skipped }. */
function countOutcomes(outcomes) {
  const counts = { total: outcomes.size, passed: 0, failed: 0, skipped: 0 };
  for (const { outcome } of outcomes.values()) {
    if (outcome === 'pass') counts.passed += 1;
    else if (outcome === 'fail') counts.failed += 1;
    else counts.skipped += 1;
  }
  return counts;
}

module.exports = { mergeOutcomes, countOutcomes, isFailing };
