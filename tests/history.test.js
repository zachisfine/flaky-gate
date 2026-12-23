'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadHistory } = require('../src/history');

const EMPTY = { version: 1, commits: {}, tests: {} };

describe('loadHistory', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-history-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(contents) {
    const file = path.join(dir, 'history.json');
    fs.writeFileSync(file, contents);
    return file;
  }

  test('returns an empty history when no path is given', () => {
    expect(loadHistory('')).toEqual(EMPTY);
    expect(loadHistory(undefined)).toEqual(EMPTY);
  });

  test('returns an empty history when the file does not exist', () => {
    expect(loadHistory(path.join(dir, 'missing.json'))).toEqual(EMPTY);
  });

  test('returns an empty history when the file is not valid JSON', () => {
    expect(loadHistory(write('{ not json'))).toEqual(EMPTY);
  });

  test('returns an empty history when the stored version differs', () => {
    const stored = { version: 2, commits: { abc: 'x' }, tests: { 'a::b': { runs: 1 } } };
    expect(loadHistory(write(JSON.stringify(stored)))).toEqual(EMPTY);
  });

  test('returns the stored history when the version matches', () => {
    const stored = {
      version: 1,
      commits: { abc: '2026-12-22T10:30:00.000Z' },
      tests: {
        'a::b': { runs: 2, passes: 1, failures: 1, lastOutcome: 'fail', failureMessages: { x: 1 } },
      },
    };
    expect(loadHistory(write(JSON.stringify(stored)))).toEqual(stored);
  });
});
