'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const { main, checkStep, parseExpectations, parseStep } = require('../scripts/assert-step');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'assert-step.js');

/** What `toJSON(steps.<id>)` gives for a gate step that failed under continue-on-error. */
const FAILED_STEP = {
  outputs: {
    'exit-code': '1',
    'flaky-count': '0',
    'deterministic-failures': '1',
    'quarantined-count': '0',
  },
  outcome: 'failure',
  conclusion: 'success',
};

function run(args, step) {
  const logger = { log: jest.fn(), error: jest.fn() };
  const env =
    step === undefined ? {} : { STEP: typeof step === 'string' ? step : JSON.stringify(step) };
  const code = main({ args, env, console: logger });
  return {
    code,
    out: logger.log.mock.calls.map((call) => call[0]),
    err: logger.error.mock.calls.map((call) => call[0]),
  };
}

describe('parseExpectations', () => {
  test('splits each argument at the first "="', () => {
    expect(parseExpectations(['outcome=failure', 'exit-code=1', 'note=a=b', 'empty='])).toEqual([
      { name: 'outcome', expected: 'failure' },
      { name: 'exit-code', expected: '1' },
      { name: 'note', expected: 'a=b' },
      { name: 'empty', expected: '' },
    ]);
  });

  test.each([
    [[], /no expectations given/],
    [['outcome'], /"outcome" is not of the form name=value/],
    [['=failure'], /"=failure" is not of the form name=value/],
    [[' =x'], /is not of the form name=value/],
    [['outcome=failure', 'outcome=success'], /"outcome" is given more than once/],
  ])('rejects %j', (args, message) => {
    expect(() => parseExpectations(args)).toThrow(message);
  });
});

describe('parseStep', () => {
  test('returns the step context', () => {
    expect(parseStep(JSON.stringify(FAILED_STEP))).toEqual(FAILED_STEP);
  });

  test.each([
    ['nothing', undefined, /STEP is not set/],
    ['an empty text', '  ', /STEP is not set/],
    ['text that is not JSON', '{outcome', /STEP is not valid JSON/],
    ['the null of a step id that does not exist', 'null', /not a step context/],
    ['an array', '[]', /not a step context/],
    ['an object without an outcome', '{"outputs":{}}', /not a step context/],
  ])('rejects %s', (_label, json, message) => {
    expect(() => parseStep(json)).toThrow(message);
  });
});

describe('checkStep', () => {
  test('passes when every expectation is met', () => {
    const result = checkStep(FAILED_STEP, [
      { name: 'outcome', expected: 'failure' },
      { name: 'conclusion', expected: 'success' },
      { name: 'exit-code', expected: '1' },
    ]);
    expect(result).toEqual({
      ok: true,
      lines: [
        'ok    outcome is "failure"',
        'ok    conclusion is "success"',
        'ok    exit-code is "1"',
      ],
    });
  });

  test('reports every expectation that is not met, not only the first', () => {
    const result = checkStep(FAILED_STEP, [
      { name: 'outcome', expected: 'success' },
      { name: 'exit-code', expected: '1' },
      { name: 'flaky-count', expected: '1' },
    ]);
    expect(result.ok).toBe(false);
    expect(result.lines).toEqual([
      'FAIL  outcome is "failure", expected "success"',
      'ok    exit-code is "1"',
      'FAIL  flaky-count is "0", expected "1"',
    ]);
  });

  test('an output the step did not set is not equal to a value', () => {
    const result = checkStep({ outcome: 'failure', outputs: {} }, [
      { name: 'exit-code', expected: '1' },
    ]);
    expect(result).toEqual({ ok: false, lines: ['FAIL  exit-code is (not set), expected "1"'] });
  });

  test('"name=" expects an output that is empty or not set', () => {
    const expectation = [{ name: 'exit-code', expected: '' }];
    expect(checkStep({ outcome: 'failure' }, expectation).ok).toBe(true);
    expect(checkStep({ outcome: 'failure', outputs: null }, expectation).ok).toBe(true);
    expect(checkStep({ outcome: 'failure', outputs: { 'exit-code': '' } }, expectation).ok).toBe(
      true
    );
    expect(checkStep(FAILED_STEP, expectation).ok).toBe(false);
  });

  test('outcome and conclusion are never read from the outputs', () => {
    const step = { outcome: 'failure', conclusion: 'success', outputs: { outcome: 'success' } };
    expect(checkStep(step, [{ name: 'outcome', expected: 'success' }]).ok).toBe(false);
  });

  test('an output named like an inherited property is not set', () => {
    const result = checkStep(FAILED_STEP, [{ name: 'constructor', expected: '' }]);
    expect(result.ok).toBe(true);
  });

  test('compares values as text', () => {
    const step = { outcome: 'success', outputs: { 'exit-code': 0 } };
    expect(checkStep(step, [{ name: 'exit-code', expected: '0' }]).ok).toBe(true);
  });
});

describe('main', () => {
  test('returns 0 and lists what was checked', () => {
    const r = run(['outcome=failure', 'deterministic-failures=1'], FAILED_STEP);
    expect(r).toEqual({
      code: 0,
      out: ['ok    outcome is "failure"', 'ok    deterministic-failures is "1"'],
      err: [],
    });
  });

  test('returns 1 when the step did something else', () => {
    const r = run(['outcome=success', 'exit-code=1'], FAILED_STEP);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([
      'FAIL  outcome is "failure", expected "success"',
      'ok    exit-code is "1"',
    ]);
    expect(r.err).toEqual(['assert-step: the step did not do what was expected']);
  });

  test.each([
    ['STEP is missing', ['outcome=failure'], undefined, /STEP is not set/],
    ['STEP is not JSON', ['outcome=failure'], 'nope', /not valid JSON/],
    ['the step id does not exist', ['outcome=failure'], 'null', /not a step context/],
    ['there are no expectations', [], FAILED_STEP, /no expectations given/],
    ['an expectation is malformed', ['outcome'], FAILED_STEP, /not of the form/],
  ])('returns 2 when %s', (_label, args, step, message) => {
    const r = run(args, step);
    expect(r.code).toBe(2);
    expect(r.out).toEqual([]);
    expect(r.err).toHaveLength(1);
    expect(r.err[0]).toMatch(/^assert-step: /);
    expect(r.err[0]).toMatch(message);
  });

  test('an unexpected error is not reported as a usage problem', () => {
    const env = {
      get STEP() {
        throw new TypeError('broken environment');
      },
    };
    expect(() =>
      main({ args: ['outcome=failure'], env, console: { log() {}, error() {} } })
    ).toThrow('broken environment');
  });
});

describe('as a command', () => {
  function runScript(args, step) {
    const env = { ...process.env };
    delete env.STEP;
    if (step !== undefined) env.STEP = JSON.stringify(step);
    return spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
  }

  test('exits 0 when the expectations are met', () => {
    const r = runScript(['outcome=failure', 'exit-code=1'], FAILED_STEP);
    expect(r.stdout).toContain('ok    outcome is "failure"');
    expect(r.status).toBe(0);
  });

  test('exits 1 when they are not', () => {
    const r = runScript(['outcome=success'], FAILED_STEP);
    expect(r.stdout).toContain('FAIL  outcome is "failure", expected "success"');
    expect(r.status).toBe(1);
  });

  test('exits 2 without a step', () => {
    const r = runScript(['outcome=success']);
    expect(r.stderr).toContain('assert-step: STEP is not set');
    expect(r.status).toBe(2);
  });
});
