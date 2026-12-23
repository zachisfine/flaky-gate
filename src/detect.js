'use strict';

/**
 * Classification of the tests that failed in the current run.
 *
 * Red means broken: a failing test blocks the gate unless
 *   1. it is in the quarantine file, or
 *   2. its recorded outcomes hold positive evidence that it is flaky.
 *
 * Evidence of flakiness, judged on the test's window of recent outcomes
 * (which includes the current run):
 *
 *   - same commit: the test both passed and failed on one commit sha, i.e. a
 *     re-run of the same code gave a different answer; or
 *   - flips: the outcome changed between pass and fail at least
 *     `quarantineThreshold` times, over at least `minRuns` recorded runs.
 *
 * A regression (pass, pass, fail, fail) and a fix (fail, fail, pass) are one
 * flip each, so neither is flaky with a threshold of 2 or more. A failing test
 * without history has no evidence and blocks: the gate fails closed.
 *
 * Only tests that failed in this run are classified. Tests that passed, were
 * skipped or did not run are never reported, counted or able to block, and the
 * failure message plays no part in the decision.
 */

/** Number of pass<->fail changes between consecutive outcomes. */
function countFlips(outcomes) {
  let flips = 0;
  for (let i = 1; i < outcomes.length; i += 1) {
    if (outcomes[i].outcome !== outcomes[i - 1].outcome) flips += 1;
  }
  return flips;
}

/** The first commit sha with both a pass and a failure in the window, or null. */
function mixedCommit(outcomes) {
  const seen = new Map();
  for (const { sha, outcome } of outcomes) {
    // Runs without a known commit cannot be matched to each other.
    if (!sha) continue;
    if (seen.has(sha) && seen.get(sha) !== outcome) return sha;
    if (!seen.has(sha)) seen.set(sha, outcome);
  }
  return null;
}

/**
 * Throw unless both limits are whole numbers of at least 1. Anything else
 * would not fail but quietly change the rule: a comparison with NaN is never
 * true, so no test would ever be flaky, and a threshold of 0 is met by every
 * failing test.
 */
function checkLimits({ minRuns, quarantineThreshold }) {
  for (const [name, value] of [
    ['minRuns', minRuns],
    ['quarantineThreshold', quarantineThreshold],
  ]) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`${name} must be a whole number of at least 1, got ${String(value)}`);
    }
  }
}

/**
 * @param {Array<{sha: string|null, outcome: 'pass'|'fail'}>} outcomes oldest first
 * @returns {null | {kind: 'same-commit', sha: string} | {kind: 'flips', flips: number, runs: number}}
 * @throws {RangeError} when a limit is not a whole number of at least 1
 */
function flakyEvidence(outcomes, { minRuns, quarantineThreshold }) {
  checkLimits({ minRuns, quarantineThreshold });
  const sha = mixedCommit(outcomes);
  if (sha) return { kind: 'same-commit', sha };

  const flips = countFlips(outcomes);
  if (outcomes.length >= minRuns && flips >= quarantineThreshold) {
    return { kind: 'flips', flips, runs: outcomes.length };
  }
  return null;
}

/**
 * The evidence in words, for the report and the quarantine file. The commit is
 * read from the history file, so only its letters and digits are shown: a
 * crafted value cannot add markup to the report.
 */
function describeEvidence(evidence) {
  if (evidence.kind === 'same-commit') {
    const sha = String(evidence.sha ?? '')
      .replace(/[^0-9A-Za-z]/g, '')
      .slice(0, 12);
    return `passed and failed on the same commit (${sha})`;
  }
  return `${evidence.flips} pass/fail flips in the last ${evidence.runs} runs`;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Classify the failing tests of this run.
 *
 * @param {object} args
 * @param {Map<string, {outcome: string, message: string}>} args.outcomes merged outcomes of this run
 * @param {object} args.history     history with this run already recorded
 * @param {object} args.quarantine  quarantine as it was before this run
 * @param {number} args.minRuns
 * @param {number} args.quarantineThreshold
 * @returns {{
 *   blocking: Array<{testId: string, message: string}>,
 *   flaky: Array<{testId: string, message: string, evidence: object}>,
 *   quarantined: Array<{testId: string, message: string}>
 * }} `blocking` fails the gate, `flaky` has evidence and is not quarantined,
 *    `quarantined` was already in the quarantine file. Every failing test of
 *    the run is in exactly one list.
 * @throws {RangeError} when a limit is not a whole number of at least 1
 */
function classifyRun({ outcomes, history, quarantine, minRuns, quarantineThreshold }) {
  checkLimits({ minRuns, quarantineThreshold });
  const blocking = [];
  const flaky = [];
  const quarantined = [];

  for (const [testId, { outcome, message }] of outcomes) {
    if (outcome !== 'fail') continue;

    if (hasOwn(quarantine.quarantined, testId)) {
      quarantined.push({ testId, message });
      continue;
    }
    const entry = hasOwn(history.tests, testId) ? history.tests[testId] : null;
    const evidence = entry ? flakyEvidence(entry.outcomes, { minRuns, quarantineThreshold }) : null;
    if (evidence) flaky.push({ testId, message, evidence });
    else blocking.push({ testId, message });
  }

  return { blocking, flaky, quarantined };
}

module.exports = { classifyRun, flakyEvidence, countFlips, mixedCommit, describeEvidence };
