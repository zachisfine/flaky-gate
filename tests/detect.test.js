'use strict';

const { detectFlaky } = require('../src/detect');
const { parseJunit, normalizeMessage } = require('../src/junit');
const { recordRun } = require('../src/history');

describe('normalizeMessage', () => {
  test('strips durations and addresses', () => {
    expect(normalizeMessage('timeout after 500ms at 0x7fff1234')).toBe(
      'timeout after <N> at <ADDR>'
    );
  });

  test('normalizes timestamps', () => {
    expect(normalizeMessage('failed at 2026-12-22T10:30:00Z')).toBe('failed at <TS>');
  });
});

describe('parseJunit', () => {
  test('parses passing and failing test cases', () => {
    const xml = `
      <testsuites>
        <testsuite name="suite1">
          <testcase name="testA" classname="mod.a" time="0.5"/>
          <testcase name="testB" classname="mod.a">
            <failure message="assertion failed">assertion failed</failure>
          </testcase>
          <testcase name="testC" classname="mod.b">
            <error message="boom">boom</error>
          </testcase>
          <testcase name="testD" classname="mod.b"><skipped/></testcase>
        </testsuite>
      </testsuites>`;
    const { tests } = parseJunit(xml);
    expect(tests).toHaveLength(4);
    expect(tests[0]).toMatchObject({ id: 'mod.a::testA', outcome: 'pass' });
    expect(tests[1].outcome).toBe('fail');
    expect(tests[1].message).toBe('assertion failed');
    expect(tests[2].outcome).toBe('error');
    expect(tests[3].outcome).toBe('skipped');
  });
});

describe('detectFlaky', () => {
  const mkHistory = (tests) => ({ version: 1, commits: {}, tests });

  test('detects flaky test (mixed pass/fail)', () => {
    const history = mkHistory({
      'mod::flaky': {
        runs: 5,
        passes: 2,
        failures: 3,
        lastOutcome: 'fail',
        failureMessages: { '<N>ms': 3 },
      },
    });
    const { flaky } = detectFlaky(history, { minRuns: 1 });
    expect(flaky).toHaveLength(1);
    expect(flaky[0].testId).toBe('mod::flaky');
  });

  test('detects deterministic failure (always fails, same message)', () => {
    const history = mkHistory({
      'mod::broken': {
        runs: 3,
        passes: 0,
        failures: 3,
        lastOutcome: 'fail',
        failureMessages: { 'assert failed': 3 },
      },
    });
    const { deterministicFailures, flaky } = detectFlaky(history, { minRuns: 1 });
    expect(deterministicFailures).toHaveLength(1);
    expect(flaky).toHaveLength(0);
  });

  test('skips tests below minRuns', () => {
    const history = mkHistory({
      'mod::new': {
        runs: 1,
        passes: 0,
        failures: 1,
        lastOutcome: 'fail',
        failureMessages: { x: 1 },
      },
    });
    const { deterministicFailures } = detectFlaky(history, { minRuns: 5 });
    expect(deterministicFailures).toHaveLength(0);
  });

  test('first-run failure counts as deterministic', () => {
    const history = mkHistory({
      'mod::brandnew': {
        runs: 1,
        passes: 0,
        failures: 1,
        lastOutcome: 'fail',
        failureMessages: { segfault: 1 },
      },
    });
    const { deterministicFailures } = detectFlaky(history, { minRuns: 1 });
    expect(deterministicFailures).toHaveLength(1);
  });

  test('respects quarantine membership', () => {
    const history = mkHistory({
      'mod::flaky': {
        runs: 5,
        passes: 2,
        failures: 3,
        lastOutcome: 'fail',
        failureMessages: { 'flaky msg': 3 },
      },
    });
    const quarantine = { version: 1, quarantined: { 'mod::flaky': {} }, detected: {} };
    const { quarantined } = detectFlaky(history, { minRuns: 1, quarantine });
    expect(quarantined).toHaveLength(1);
  });
});

describe('history recordRun', () => {
  test('accumulates outcomes per test', () => {
    const history = { version: 1, commits: {}, tests: {} };
    const tests = [
      { id: 'a::t1', outcome: 'pass', message: '' },
      { id: 'a::t2', outcome: 'fail', message: 'boom' },
    ];
    recordRun(history, 'sha1', tests);
    recordRun(history, 'sha2', tests);
    expect(history.tests['a::t1'].runs).toBe(2);
    expect(history.tests['a::t1'].passes).toBe(2);
    expect(history.tests['a::t2'].failures).toBe(2);
    expect(history.commits['sha1']).toBeDefined();
    expect(history.commits['sha2']).toBeDefined();
  });
});
