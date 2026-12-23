'use strict';

const fs = require('fs');

const { isStable } = require('./history');
const { isPlainObject, writeJsonFile } = require('./state-file');
const { describeEvidence } = require('./detect');

/**
 * Quarantine file: the tests whose failures do not block the gate.
 *
 * Shape:
 * {
 *   "version": 1,
 *   "quarantined": {
 *     "<testId>": {
 *       "reason": "auto-detected flaky: 2 pass/fail flips in the last 5 runs",
 *       "addedAt": "<ISO timestamp>",
 *       "missedRuns": 3            // only while the test is absent from runs
 *     }
 *   }
 * }
 *
 * Quarantined tests still run and are reported; a failure of one does not fail
 * the build unless fail-on-flaky is set. Entries can be added by hand: only the
 * test id key is required, and a file without "version" is read as the current
 * version. The value of an entry should be an object; one that is not still
 * quarantines its test, but is reported and not kept as written (see
 * loadQuarantine). Any other version is not read (see loadQuarantine). The version is
 * written on every save.
 *
 * Test ids are used as keys, so `quarantined` is an object without a
 * prototype: "__proto__" and "constructor" are ordinary ids.
 *
 * With update-quarantine enabled the action maintains the file:
 *   - a failing test with evidence of flakiness is added;
 *   - a test is released once its whole history window is passing;
 *   - an entry whose test has been absent from EXPIRE_AFTER_MISSED_RUNS
 *     consecutive runs (deleted or renamed) is removed.
 */

const VERSION = 1;

/** Consecutive runs without the test after which its entry is removed. */
const EXPIRE_AFTER_MISSED_RUNS = 50;

function emptyQuarantine() {
  return { version: VERSION, quarantined: Object.create(null) };
}

/** Test ids named in a warning about entries that are not objects. */
const MAX_NAMED_IDS = 5;

/** Ids for a warning: JSON-quoted, cut short, and only the first few. */
function nameIds(ids) {
  const named = ids.slice(0, MAX_NAMED_IDS).map((id) => JSON.stringify(id.slice(0, 80)));
  return named.join(', ') + (ids.length > MAX_NAMED_IDS ? ', ...' : '');
}

/**
 * Load the quarantine file.
 *
 * Never throws: a file that is missing, unreadable, malformed or in another
 * format version yields an empty quarantine, which is the strict choice (no
 * test is exempt). Malformed includes a JSON object without a "quarantined"
 * object, and a list of ids in place of that object.
 *
 * In a usable file every key of "quarantined" is a quarantined test, whatever
 * its value. A value that is not an object cannot be kept as it is, because an
 * entry is an object: a text is taken as the entry's reason, anything else
 * becomes an entry without details. That is reported in `warning`.
 *
 * @returns {{ quarantine: object, notice: string|null, warning: string|null }}
 *   `notice` explains why an existing file was not used, or is null. A caller
 *   that gets a notice must not save over the file: it may hold entries this
 *   function could not read. `warning` says which entries of a file that is
 *   used were not objects and how they were read, or is null; it does not stop
 *   the file from being used or saved.
 */
function loadQuarantine(quarantinePath) {
  const fresh = (notice) => ({ quarantine: emptyQuarantine(), notice, warning: null });
  if (!quarantinePath) return fresh(null);

  let text;
  try {
    text = fs.readFileSync(quarantinePath, 'utf8');
  } catch (e) {
    // ENOTDIR: a parent of the path is a file, so there is no quarantine file
    // either. Nothing can be overwritten; a later write reports the path.
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return fresh(null);
    return fresh(
      `Quarantine file "${quarantinePath}" could not be read (${e && e.message ? e.message : e}); ` +
        'no test is treated as quarantined.'
    );
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return fresh(
      `Quarantine file "${quarantinePath}" is not valid JSON; no test is treated as quarantined.`
    );
  }
  // Entries of a format this version does not know are not guessed at. A file
  // written by hand may leave the version out.
  if (isPlainObject(data) && data.version !== undefined && data.version !== VERSION) {
    return fresh(
      `Quarantine file "${quarantinePath}" has format version ${JSON.stringify(data.version)}, ` +
        `not ${VERSION}; no test is treated as quarantined.`
    );
  }
  // A file without the key is as unusable as one with the wrong shape: it is
  // what a misspelt key or ids written at the top level look like.
  if (!isPlainObject(data) || !isPlainObject(data.quarantined)) {
    return fresh(
      `Quarantine file "${quarantinePath}" does not have a "quarantined" object keyed by test id; ` +
        'no test is treated as quarantined.'
    );
  }

  const quarantine = emptyQuarantine();
  const misshapen = [];
  for (const [id, entry] of Object.entries(data.quarantined)) {
    if (isPlainObject(entry)) {
      quarantine.quarantined[id] = { ...entry };
      continue;
    }
    misshapen.push(id);
    // A note written in place of the entry is the best reason there is.
    quarantine.quarantined[id] =
      typeof entry === 'string' && entry.trim() !== '' ? { reason: entry } : {};
  }
  const count = misshapen.length;
  return {
    quarantine,
    notice: null,
    warning:
      count > 0
        ? `Quarantine file "${quarantinePath}": ${count} ` +
          `${count === 1 ? 'entry has' : 'entries have'} a value that is not an object ` +
          `(${nameIds(misshapen)}). ` +
          `${count === 1 ? 'Its test is' : 'Their tests are'} still quarantined; a text value is ` +
          'kept as the reason, any other value is read as an entry without details, and the ' +
          'file is written that way the next time it is saved. Write each entry as ' +
          '"<test id>": { "reason": "..." }.'
        : null,
  };
}

function isQuarantined(quarantine, testId) {
  return Object.prototype.hasOwnProperty.call(quarantine.quarantined, testId);
}

function quarantinedCount(quarantine) {
  return Object.keys(quarantine.quarantined).length;
}

function missedRuns(entry) {
  return Number.isSafeInteger(entry.missedRuns) && entry.missedRuns > 0 ? entry.missedRuns : 0;
}

/**
 * Work out what this run changes in the quarantine. Does not modify
 * `quarantine`; the caller saves `next` and reports the lists only once the
 * write succeeded.
 *
 * @param {object} args
 * @param {object} args.quarantine  quarantine as loaded
 * @param {Map<string, {outcome: string}>} args.outcomes merged outcomes of this run
 * @param {object} args.history     history with this run already recorded
 * @param {Array<{testId: string, evidence: object}>} args.flaky  failing tests with evidence
 * @param {Date} args.now
 * @returns {{ next: object, added: string[], released: string[], expired: string[], changed: boolean }}
 */
function planQuarantineUpdate({ quarantine, outcomes, history, flaky, now }) {
  const next = emptyQuarantine();
  const added = [];
  const released = [];
  const expired = [];
  let changed = false;

  for (const [testId, entry] of Object.entries(quarantine.quarantined)) {
    const ran = outcomes.get(testId);

    if (!ran) {
      // An empty result set says nothing about which tests still exist.
      if (outcomes.size === 0) {
        next.quarantined[testId] = entry;
        continue;
      }
      const missed = missedRuns(entry) + 1;
      changed = true;
      if (missed >= EXPIRE_AFTER_MISSED_RUNS) expired.push(testId);
      else next.quarantined[testId] = { ...entry, missedRuns: missed };
      continue;
    }

    // Skipped: the test still exists but nothing was observed; leave it as is.
    if (ran.outcome === 'skipped') {
      next.quarantined[testId] = entry;
      continue;
    }

    if (ran.outcome === 'pass' && isStable(history, testId)) {
      released.push(testId);
      changed = true;
      continue;
    }

    if (entry.missedRuns === undefined) {
      next.quarantined[testId] = entry;
    } else {
      // Seen again: the count of missed runs starts over.
      const rest = { ...entry };
      delete rest.missedRuns;
      next.quarantined[testId] = rest;
      changed = true;
    }
  }

  for (const { testId, evidence } of flaky) {
    // classifyRun never lists a quarantined test as flaky; for any other
    // caller, an existing entry (possibly written by hand) is not replaced.
    if (isQuarantined(next, testId)) continue;
    next.quarantined[testId] = {
      reason: `auto-detected flaky: ${describeEvidence(evidence)}`,
      addedAt: now.toISOString(),
    };
    added.push(testId);
    changed = true;
  }

  return { next, added, released, expired, changed };
}

/**
 * Write the quarantine file: atomically, creating missing directories, and
 * always with the format version. Throws when it cannot be written.
 */
function saveQuarantine(quarantinePath, quarantine) {
  writeJsonFile(quarantinePath, { version: VERSION, quarantined: quarantine.quarantined });
}

module.exports = {
  VERSION,
  EXPIRE_AFTER_MISSED_RUNS,
  emptyQuarantine,
  loadQuarantine,
  isQuarantined,
  quarantinedCount,
  planQuarantineUpdate,
  saveQuarantine,
};
