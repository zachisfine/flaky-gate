'use strict';

const { mergeOutcomes, countOutcomes } = require('../src/results');

const t = (id, outcome, message = '', failureType = '') => ({ id, outcome, message, failureType });

describe('mergeOutcomes', () => {
  test('maps failures and errors to one failing outcome', () => {
    const { outcomes, duplicateIds } = mergeOutcomes([
      t('a::pass', 'pass'),
      t('a::fail', 'fail', 'assertion failed'),
      t('a::error', 'error', 'boom'),
      t('a::skipped', 'skipped'),
    ]);
    expect([...outcomes]).toEqual([
      ['a::pass', { outcome: 'pass', message: '' }],
      ['a::fail', { outcome: 'fail', message: 'assertion failed' }],
      ['a::error', { outcome: 'fail', message: 'boom' }],
      ['a::skipped', { outcome: 'skipped', message: '' }],
    ]);
    expect(duplicateIds).toEqual([]);
  });

  test('falls back to the failure type when there is no message', () => {
    const { outcomes } = mergeOutcomes([t('a::t', 'fail', '', 'AssertionError')]);
    expect(outcomes.get('a::t')).toEqual({ outcome: 'fail', message: 'AssertionError' });
  });

  test.each([
    // instances of one id in file order -> merged outcome
    [['pass', 'pass'], 'pass'],
    [['pass', 'fail'], 'fail'],
    [['fail', 'pass'], 'fail'],
    [['error', 'pass'], 'fail'],
    [['pass', 'error', 'pass'], 'fail'],
    [['skipped', 'pass'], 'pass'],
    [['pass', 'skipped'], 'pass'],
    [['skipped', 'fail'], 'fail'],
    [['fail', 'skipped'], 'fail'],
    [['skipped', 'skipped'], 'skipped'],
  ])('duplicate id with outcomes %j counts once, as %s', (instances, merged) => {
    const { outcomes, duplicateIds } = mergeOutcomes(instances.map((o) => t('a::dup', o, o)));
    expect(outcomes.size).toBe(1);
    expect(outcomes.get('a::dup').outcome).toBe(merged);
    expect(duplicateIds).toEqual(['a::dup']);
  });

  test('a merged failure carries the message of the first failing instance', () => {
    const { outcomes } = mergeOutcomes([
      t('a::dup', 'pass'),
      t('a::dup', 'fail', 'first failure'),
      t('a::dup', 'error', 'second failure'),
    ]);
    expect(outcomes.get('a::dup')).toEqual({ outcome: 'fail', message: 'first failure' });
  });

  test('lists each duplicated id once and leaves other tests alone', () => {
    const { outcomes, duplicateIds } = mergeOutcomes([
      t('a::dup', 'pass'),
      t('a::other', 'pass'),
      t('a::dup', 'pass'),
      t('a::dup', 'pass'),
    ]);
    expect(duplicateIds).toEqual(['a::dup']);
    expect([...outcomes.keys()]).toEqual(['a::dup', 'a::other']);
  });

  describe('tests the reporter re-ran until they passed', () => {
    const flaky = (id) => ({ id, outcome: 'pass', message: '', failureType: '', flaky: true });

    test('a passing test marked flaky keeps the mark', () => {
      const { outcomes } = mergeOutcomes([flaky('a::t'), t('a::other', 'pass')]);
      expect(outcomes.get('a::t')).toEqual({ outcome: 'pass', message: '', flaky: true });
      expect(outcomes.get('a::other')).toEqual({ outcome: 'pass', message: '' });
    });

    test('the mark survives merging with plain passes and skips, in any order', () => {
      expect(mergeOutcomes([t('a::t', 'pass'), flaky('a::t')]).outcomes.get('a::t').flaky).toBe(
        true
      );
      expect(mergeOutcomes([flaky('a::t'), t('a::t', 'pass')]).outcomes.get('a::t').flaky).toBe(
        true
      );
      expect(mergeOutcomes([t('a::t', 'skipped'), flaky('a::t')]).outcomes.get('a::t')).toEqual({
        outcome: 'pass',
        message: '',
        flaky: true,
      });
    });

    test('a failing entry under the same id decides: the test failed', () => {
      for (const tests of [
        [flaky('a::t'), t('a::t', 'fail', 'broken')],
        [t('a::t', 'fail', 'broken'), flaky('a::t')],
      ]) {
        expect(mergeOutcomes(tests).outcomes.get('a::t')).toEqual({
          outcome: 'fail',
          message: 'broken',
        });
      }
    });

    test('the mark means nothing on a test that did not pass', () => {
      const { outcomes } = mergeOutcomes([
        { id: 'a::f', outcome: 'fail', message: 'm', flaky: true },
        { id: 'a::s', outcome: 'skipped', flaky: true },
        { id: 'a::p', outcome: 'pass', flaky: 'yes' },
      ]);
      expect(outcomes.get('a::f')).toEqual({ outcome: 'fail', message: 'm' });
      expect(outcomes.get('a::s')).toEqual({ outcome: 'skipped', message: '' });
      expect(outcomes.get('a::p')).toEqual({ outcome: 'pass', message: '' });
    });
  });

  test('ids that collide with Object.prototype members are ordinary ids', () => {
    const { outcomes, duplicateIds } = mergeOutcomes([t('constructor', 'fail', 'x')]);
    expect(outcomes.get('constructor').outcome).toBe('fail');
    expect(duplicateIds).toEqual([]);
  });
});

describe('countOutcomes', () => {
  test('counts merged outcomes, each test id once', () => {
    const { outcomes } = mergeOutcomes([
      t('a::1', 'pass'),
      t('a::2', 'fail'),
      t('a::2', 'pass'),
      t('a::3', 'error'),
      t('a::4', 'skipped'),
    ]);
    expect(countOutcomes(outcomes)).toEqual({ total: 4, passed: 1, failed: 2, skipped: 1 });
  });

  test('an empty run counts nothing', () => {
    expect(countOutcomes(new Map())).toEqual({ total: 0, passed: 0, failed: 0, skipped: 0 });
  });
});
