'use strict';

const { singleLine, truncate, logValue, logSafe } = require('../src/sanitize');

describe('singleLine', () => {
  test.each([
    ['one\ntwo', 'one two'],
    ['one\r\ntwo\rthree', 'one two three'],
    ['one\u2028two\u2029three', 'one two three'],
    ['  padded \t text  ', 'padded text'],
    ['bell\u0007 esc\u001b[0m nul\u0000', 'bell esc [0m nul'],
    ['\u202Eoverride\u2066isolate\u2069', 'override isolate'],
    ['left\u200Eto\u200Fright\u061Cmarks', 'left to right marks'],
    ['\u200Fmark at the start', 'mark at the start'],
    ['', ''],
    [null, ''],
    [undefined, ''],
    [42, '42'],
  ])('%j becomes %j', (text, expected) => {
    expect(singleLine(text)).toBe(expected);
  });
});

describe('truncate', () => {
  test('text within the limit is returned as it is', () => {
    expect(truncate('abc', 3)).toBe('abc');
  });

  test('longer text is cut and ends in an ellipsis, within the limit', () => {
    expect(truncate('abcdef', 4)).toBe('abc…');
  });

  test('a surrogate pair is never cut in two', () => {
    expect(truncate('ab\u{1F600}cd', 4)).toBe('ab…');
  });

  test('a limit of zero leaves nothing', () => {
    expect(truncate('abc', 0)).toBe('');
  });
});

describe('logValue', () => {
  test('a value cannot start a line of its own in the log', () => {
    expect(logValue('suite::t\n::error file=a.js::forged')).toBe(
      'suite::t ::error file=a.js::forged'
    );
  });

  test.each([
    ['s::x ##[error]forged', 's::x # #[error]forged'],
    ['##[add-mask]value', '# #[add-mask]value'],
    ['a ##[group]b ##[endgroup]c', 'a # #[group]b # #[endgroup]c'],
    ['a ###[error]b', 'a ## #[error]b'],
    ['split #\n#[error] and ##\u0000[error]', 'split # #[error] and ## [error]'],
  ])('the older command marker in %j is defused wherever it is', (value, expected) => {
    expect(logValue(value)).toBe(expected);
    expect(logValue(value)).not.toContain('##[');
  });

  test('a value is still bounded after a marker in it was defused', () => {
    const value = logValue('##['.repeat(200), 50);
    expect(value).toHaveLength(50);
    expect(value).not.toContain('##[');
  });

  test('a value is bounded', () => {
    expect(logValue('x'.repeat(1000))).toHaveLength(300);
    expect(logValue('x'.repeat(1000), 10)).toBe(`${'x'.repeat(9)}…`);
  });
});

describe('logSafe', () => {
  test('ordinary text of several lines is not changed', () => {
    const text = '## Flaky Gate Report\n\n| Metric | Value |\n- `a::b`: `boom`\n';
    expect(logSafe(text)).toBe(text);
  });

  test.each([
    ['::error::forged', ': :error::forged'],
    ['  ::warning file=a::forged', '  : :warning file=a::forged'],
    ['::add-mask::value', ': :add-mask::value'],
    ['::stop-commands::token', ': :stop-commands::token'],
    ['##[error]forged', '# #[error]forged'],
    ['\t##[group]forged', ' # #[group]forged'],
  ])('a line that the runner would read as a command (%j) is defused', (line, expected) => {
    expect(logSafe(line)).toBe(expected);
    expect(logSafe(`first\n${line}\nlast`)).toBe(`first\n${expected}\nlast`);
  });

  test('a command cannot hide behind another kind of line break', () => {
    for (const lineBreak of ['\r', '\r\n', '\u2028', '\u2029']) {
      const lines = logSafe(`first${lineBreak}::error::forged`).split('\n');
      expect(lines).toEqual(['first', ': :error::forged']);
    }
  });

  test.each([
    [
      '- `s::x ##[error]forged`: `m ##[add-mask]the`',
      '- `s::x # #[error]forged`: `m # #[add-mask]the`',
    ],
    ['text ##[stop-commands]token', 'text # #[stop-commands]token'],
    ['::error::a ##[error]b', ': :error::a # #[error]b'],
    ['a ###[error]b', 'a ## #[error]b'],
    ['a #\u0000#[error]b ##\u001b[error]c', 'a # #[error]b ## [error]c'],
  ])('the older command marker inside a line (%j) is defused', (line, expected) => {
    expect(logSafe(line)).toBe(expected);
    expect(logSafe(`first\n${line}\nlast`)).toBe(`first\n${expected}\nlast`);
    expect(logSafe(`first\n${line}\nlast`)).not.toContain('##[');
  });

  test('"::" inside a line is left alone', () => {
    expect(logSafe('- `suite::test`')).toBe('- `suite::test`');
  });

  test('control characters become a space', () => {
    expect(logSafe('a\u0007b')).toBe('a b');
    expect(logSafe('a\u001b[31mb\u0000c')).toBe('a [31mb c');
  });

  test('bidirectional controls become a space', () => {
    expect(logSafe('a\u200Eb\u200Fc\u061Cd\u202Ee\u2067f')).toBe('a b c d e f');
  });
});
