
'use strict';

const fs = require('fs');
const path = require('path');

/**
 * History store: JSON file mapping test ID -> outcome history.
 *
 * Shape:
 * {
 *   "version": 1,
 *   "commits": { "<sha>": "<ISO timestamp>" },
 *   "tests": {
 *     "<testId>": {
 *       "runs": 5,
 *       "passes": 3,
 *       "failures": 2,
 *       "lastOutcome": "fail",
 *       "failureMessages": { "<normalized msg>": 2 }
 *     }
 *   }
 * }
 */

const VERSION = 1;

function loadHistory(historyPath) {
  if (!historyPath || !fs.existsSync(historyPath)) {
    return { version: VERSION, commits: {}, tests: {} };
  }
  try {
    const data = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    if (data.version !== VERSION) {
      // Future migration point; reset is safe for a scaffold.
      return { version: VERSION, commits: {}, tests: {} };
    }
    return data;
  } catch {
    return { version: VERSION, commits: {}, tests: {} };
  }
}

function recordRun(history, commitSha, tests) {
  const now = new Date().toISOString();
  history.commits[commitSha] = now;

  for (const test of tests) {
    let entry = history.tests[test.id];
    if (!entry) {
      entry = { runs: 0, passes: 0, failures: 0, lastOutcome: 'pass', failureMessages: {} };
      history.tests[test.id] = entry;
    }
    if (test.outcome === 'skipped') {
      // Skipped is neither pass nor fail — don't pollute the history.
      continue;
    }
    entry.runs += 1;
    if (test.outcome === 'pass') {
      entry.passes += 1;
    } else {
      entry.failures += 1;
      const key = test.message || test.failureType || 'unknown';
      entry.failureMessages[key] = (entry.failureMessages[key] || 0) + 1;
    }
    entry.lastOutcome = test.outcome;
  }

  pruneHistory(history);
  return history;
}

function pruneHistory(history) {
  // Keep at most 100 commits and 5000 tests to bound file size.
  const commitKeys = Object.keys(history.commits).sort(
    (a, b) => (history.commits[b] || '').localeCompare(history.commits[a] || '')
  );
  for (const sha of commitKeys.slice(100)) {
    delete history.commits[sha];
  }

  const testIds = Object.keys(history.tests);
  if (testIds.length > 5000) {
    const keep = new Set(testIds.slice(0, 5000));
    for (const id of testIds) {
      if (!keep.has(id)) delete history.tests[id];
    }
  }
}

function saveHistory(historyPath, history) {
  const dir = path.dirname(historyPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2));
}

module.exports = { loadHistory, recordRun, saveHistory, pruneHistory };
