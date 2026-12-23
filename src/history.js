'use strict';

const fs = require('fs');
const path = require('path');

/**
 * History store: a JSON file with a bounded window of recent outcomes per test.
 *
 * Shape (version 2):
 * {
 *   "version": 2,
 *   "runs": 42,                      // number of runs recorded so far
 *   "tests": {
 *     "<testId>": {
 *       "lastRun": 42,               // value of "runs" when the test last ran
 *       "outcomes": [                // oldest first, at most WINDOW_SIZE
 *         { "sha": "<commit sha or null>", "outcome": "pass" | "fail" }
 *       ]
 *     }
 *   }
 * }
 *
 * Only what the flaky decision needs is stored: the order of passes and
 * failures and the commit each one was observed on. `fail` covers both JUnit
 * failures and errors; failure messages are not stored because they play no
 * part in any decision.
 *
 * Version 1 files held lifetime counters, which cannot be turned into an
 * ordered window, so they are discarded and the history starts empty. An empty
 * history exempts nothing: every failing test blocks the gate.
 */

const VERSION = 2;

/** Outcomes kept per test. Older outcomes age out of every decision. */
const WINDOW_SIZE = 20;

/**
 * A test that has not passed or failed for this many recorded runs is forgotten.
 * A skip is not a run of the test: one that is skipped all that time goes too.
 */
const STALE_AFTER_RUNS = 50;

/** Upper bound on tracked tests; the least recently run are dropped first. */
const MAX_TESTS = 5000;

const OUTCOMES = new Set(['pass', 'fail']);

function emptyHistory() {
  // No prototype, so a test id such as "constructor" is an ordinary key.
  return { version: VERSION, runs: 0, tests: Object.create(null) };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * A stored commit id is shown in the report, so only plain identifiers are
 * accepted from the file; anything else is treated as "commit unknown".
 */
function isSha(value) {
  return typeof value === 'string' && /^[\w.-]{1,64}$/.test(value);
}

/** Keep the well-formed part of a stored entry; null when nothing is usable. */
function sanitizeEntry(entry, runs) {
  if (!isPlainObject(entry) || !Array.isArray(entry.outcomes)) return null;
  const outcomes = entry.outcomes
    .filter((o) => isPlainObject(o) && OUTCOMES.has(o.outcome))
    .map((o) => ({ sha: isSha(o.sha) ? o.sha : null, outcome: o.outcome }))
    .slice(-WINDOW_SIZE);
  if (outcomes.length === 0) return null;
  const lastRun = isCount(entry.lastRun) && entry.lastRun <= runs ? entry.lastRun : runs;
  return { lastRun, outcomes };
}

/**
 * Load the history file.
 *
 * Never throws: a file that is missing, unreadable, malformed or in an older
 * format yields an empty history, which is the strict choice (nothing is
 * exempt from the gate without recorded evidence).
 *
 * @returns {{ history: object, found: boolean, notice: string|null }}
 *   `found` is false when there is no file; `notice` explains why an existing
 *   file was not used, or is null.
 */
function loadHistory(historyPath) {
  const fresh = (found, notice) => ({ history: emptyHistory(), found, notice });
  if (!historyPath) return fresh(false, null);

  let text;
  try {
    text = fs.readFileSync(historyPath, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return fresh(false, null);
    return fresh(
      true,
      `History file "${historyPath}" could not be read (${e && e.message ? e.message : e}); ` +
        'starting with an empty history.'
    );
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return fresh(
      true,
      `History file "${historyPath}" is not valid JSON; starting with an empty history.`
    );
  }
  if (!isPlainObject(data) || data.version !== VERSION) {
    const version = isPlainObject(data) ? JSON.stringify(data.version) : 'unknown';
    return fresh(
      true,
      `History file "${historyPath}" has format version ${version}, not ${VERSION}; ` +
        'its contents cannot be converted, so the history starts empty.'
    );
  }

  const history = emptyHistory();
  history.runs = isCount(data.runs) ? data.runs : 0;
  if (isPlainObject(data.tests)) {
    for (const [id, entry] of Object.entries(data.tests)) {
      const clean = sanitizeEntry(entry, history.runs);
      if (clean) history.tests[id] = clean;
    }
  }
  return { history, found: true, notice: null };
}

/**
 * Record one run: append this run's outcome to the window of every test that
 * passed or failed. Skipped tests are left exactly as they were: no entry is
 * created and nothing about an existing entry changes, so a skip does not keep
 * an entry from going stale either.
 *
 * A passing test marked `flaky` failed and then passed when the test runner
 * re-ran it within this run. Both attempts are recorded, the failure first, so
 * that the window shows the same code giving two answers (see ./detect).
 *
 * @param {object} history   as returned by loadHistory
 * @param {string|null} sha  commit the run tested; null when unknown
 * @param {Map<string, {outcome: string, flaky?: boolean}>} outcomes  merged outcomes (./results)
 */
function recordRun(history, sha, outcomes) {
  // A run without any test case says nothing about any test: do not let it
  // push the tests that exist towards being forgotten.
  if (outcomes.size === 0) return history;

  history.runs += 1;
  for (const [id, { outcome, flaky }] of outcomes) {
    if (!OUTCOMES.has(outcome)) continue;
    const entry = Object.hasOwn(history.tests, id)
      ? history.tests[id]
      : { lastRun: history.runs, outcomes: [] };
    if (flaky && outcome === 'pass') entry.outcomes.push({ sha: sha || null, outcome: 'fail' });
    entry.outcomes.push({ sha: sha || null, outcome });
    if (entry.outcomes.length > WINDOW_SIZE) {
      entry.outcomes.splice(0, entry.outcomes.length - WINDOW_SIZE);
    }
    entry.lastRun = history.runs;
    history.tests[id] = entry;
  }

  pruneHistory(history);
  return history;
}

/** Forget tests that no longer run and keep the file within MAX_TESTS. */
function pruneHistory(history) {
  for (const [id, entry] of Object.entries(history.tests)) {
    if (history.runs - entry.lastRun >= STALE_AFTER_RUNS) delete history.tests[id];
  }

  const ids = Object.keys(history.tests);
  if (ids.length > MAX_TESTS) {
    // Stable sort: among tests that ran equally recently, the first ones stay.
    ids.sort((a, b) => history.tests[b].lastRun - history.tests[a].lastRun);
    for (const id of ids.slice(MAX_TESTS)) delete history.tests[id];
  }
  return history;
}

/** True when the test's window is full and every outcome in it is a pass. */
function isStable(history, testId) {
  const entry = Object.hasOwn(history.tests, testId) ? history.tests[testId] : null;
  return Boolean(
    entry &&
    entry.outcomes.length >= WINDOW_SIZE &&
    entry.outcomes.every((o) => o.outcome === 'pass')
  );
}

function saveHistory(historyPath, history) {
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2));
}

module.exports = {
  VERSION,
  WINDOW_SIZE,
  STALE_AFTER_RUNS,
  MAX_TESTS,
  emptyHistory,
  loadHistory,
  recordRun,
  pruneHistory,
  isStable,
  saveHistory,
};
