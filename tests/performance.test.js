'use strict';

/**
 * Running time on large input that test output controls.
 *
 * Every input here is about 5 MB and is built to make a backtracking or
 * rescanning reader quadratic: at that size a quadratic reader needs minutes
 * to hours, a linear one a fraction of a second. The bound is generous so that
 * a slow CI machine does not fail it, and still far below anything quadratic.
 */

const { parseJunit, JunitError } = require('../src/junit');
const { normalizeMessage } = require('../src/message');
const { parseXml, decodeText } = require('../src/xml');

const SIZE = 5 * 1024 * 1024;
const BOUND_MS = 5000;

/** `unit` repeated until the result is at least SIZE long. */
const fill = (unit, size = SIZE) => unit.repeat(Math.ceil(size / unit.length));

/** Run `fn`, return [its result or the error it threw, elapsed milliseconds]. */
function timed(fn) {
  const start = process.hrtime.bigint();
  let result;
  try {
    result = fn();
  } catch (e) {
    result = e;
  }
  return [result, Number(process.hrtime.bigint() - start) / 1e6];
}

describe('parseJunit on 5 MB of adversarial input', () => {
  const malformed = [
    [
      'repeated unterminated "<failure " tags',
      `<testsuite><testcase name="a">${fill('<failure ')}`,
    ],
    [
      'repeated "<failure " inside a closed test case',
      `<testsuite><testcase name="a">${fill('<failure ')}</testcase></testsuite>`,
    ],
    ['test cases that are never closed', `<testsuite>${fill('<testcase name="x">')}`],
    ['an unclosed test case followed by text', `<testsuite><testcase name="x">${fill('y ')}`],
    ['a long run of words inside a tag', `<testsuite><testcase ${fill('word ')}`],
    ['a long run of words that never gets "="', `<testsuite><testcase ${fill('w')}></testcase>`],
    ['unterminated comments', `<testsuite>${fill('<!-- ')}`],
    ['unterminated CDATA sections', `<testsuite><testcase name="a">${fill('<![CDATA[')}`],
    ['unterminated processing instructions', `<testsuite>${fill('<?x ')}`],
    ['an unterminated attribute value', `<testsuite><testcase name="${fill("a='b' ")}`],
    ['unterminated end tags', `<testsuite>${fill('</')}`],
    ['a doctype that never ends', `<!DOCTYPE x [${fill('<!ENTITY a "b"> [ ')}`],
    ['very deep nesting', fill('<testsuite>')],
    ['text that is not XML', fill('{"json":true}\n')],
  ];

  test.each(malformed)('%s', (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(SIZE);
    const [result, ms] = timed(() => parseJunit(input));
    expect(result).toBeInstanceOf(JunitError);
    expect(result.message.length).toBeLessThan(500);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  test('a large well-formed report', () => {
    const one =
      '<testcase classname="pkg.Class" name="test &amp; more">' +
      '<failure message="expected 1 to equal 2" type="AssertionError">' +
      '<![CDATA[trace <failure> </testcase>]]></failure>' +
      '<system-out>some &lt;output&gt; here</system-out></testcase>';
    const count = Math.ceil(SIZE / one.length);
    const input = `<testsuites><testsuite name="s">${one.repeat(count)}</testsuite></testsuites>`;
    const [result, ms] = timed(() => parseJunit(input));
    expect(result.tests).toHaveLength(count);
    expect(result.tests[count - 1]).toEqual({
      id: 'pkg.Class::test & more',
      outcome: 'fail',
      message: 'expected <NUM> to equal <NUM>',
      failureType: 'AssertionError',
    });
    expect(ms).toBeLessThan(BOUND_MS);
  });

  test('a report read from bytes', () => {
    const input = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><testsuite>${fill('<testcase classname="a" name="b"/>')}</testsuite>`
    );
    const [result, ms] = timed(() => parseJunit(input));
    expect(result.tests.length).toBeGreaterThan(100000);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  const bodies = [
    ['one very long line of digits', fill('9')],
    ['one very long line of words', fill('word ')],
    ['a flood of ampersands', fill('&')],
    ['a flood of unfinished references', fill('&#')],
    ['a flood of references', fill('&#x41;&lt;')],
    ['many blank lines before the message', `${fill('\n')}boom`],
    ['go test framing lines only', fill('=== RUN   TestX\n')],
  ];

  test.each(bodies)('a failure body with %s', (_name, body) => {
    const input = `<testsuite><testcase name="a"><failure>${body}</failure></testcase></testsuite>`;
    const [result, ms] = timed(() => parseJunit(input));
    expect(result.tests).toHaveLength(1);
    expect(result.tests[0].outcome).toBe('fail');
    expect(result.tests[0].message.length).toBeLessThanOrEqual(200);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  // A body line that repeats the test's own qualified name: every "::<name>"
  // in it could be where the heading's name starts.
  const BODY_LIMIT = 64 * 1024;
  const repeated = [
    ['a short name', 't', 'K', (name) => `K${fill(`::${name}`, BODY_LIMIT)}`],
    ['a name with a space', 'a b', 'K', (name) => `K${fill(`::${name}`, BODY_LIMIT)}`],
    ['a name of colons', ':'.repeat(BODY_LIMIT / 4), 'K', () => `K${fill(':', BODY_LIMIT)}`],
    [
      'a long name that overlaps itself',
      'ab'.repeat(BODY_LIMIT / 8),
      'K',
      (name) => `K::${name}${fill('ab', BODY_LIMIT)}`,
    ],
    ['the data set of every heading', 't', 'K', () => fill('K::t (1)\n', BODY_LIMIT)],
    ['one-character lines under a long name', 'n'.repeat(BODY_LIMIT / 2), 'K', () => fill('n\n')],
  ];

  test.each(repeated)(
    'failure bodies that repeat the name of the test: %s',
    (_what, name, classname, body) => {
      const one =
        `<testcase name="${name}" classname="${classname}"><failure>` +
        `${body(name).slice(0, BODY_LIMIT - 8)}\nreal 1\n</failure></testcase>`;
      const count = Math.ceil(SIZE / one.length);
      const input = `<testsuite>${one.repeat(count)}</testsuite>`;
      expect(input.length).toBeGreaterThanOrEqual(SIZE);
      const [result, ms] = timed(() => parseJunit(input));
      expect(result.tests).toHaveLength(count);
      expect(result.tests[count - 1]).toMatchObject({
        id: `${classname}::${name}`,
        outcome: 'fail',
      });
      expect(result.tests[count - 1].message.length).toBeLessThanOrEqual(200);
      expect(ms).toBeLessThan(BOUND_MS);
    }
  );

  test('a very long message attribute and a very long test name', () => {
    const input =
      `<testsuite><testcase name="${fill('n', SIZE / 2)}">` +
      `<failure message="${fill('9', SIZE / 2)}"/></testcase></testsuite>`;
    const [result, ms] = timed(() => parseJunit(input));
    expect(result.tests[0].message).toBe('<NUM>');
    expect(ms).toBeLessThan(BOUND_MS);
  });

  test('one big CDATA section', () => {
    const input = `<testsuite><testcase name="a"><system-out><![CDATA[${fill('<failure ]] ')}]]></system-out></testcase></testsuite>`;
    const [result, ms] = timed(() => parseJunit(input));
    expect(result.tests).toEqual([{ id: 'a', outcome: 'pass', message: '', failureType: '' }]);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  test('a great many attributes on one tag', () => {
    let attrs = '';
    for (let i = 0; attrs.length < SIZE / 4; i += 1) attrs += ` a${i}="v"`;
    const [result, ms] = timed(() => parseXml(`<testsuite${attrs}/>`));
    expect(result.name).toBe('testsuite');
    expect(ms).toBeLessThan(BOUND_MS);
  });
});

describe('normalizeMessage on 5 MB of adversarial input', () => {
  const inputs = [
    ['digits', fill('9')],
    ['digits and dots', fill('9.')],
    ['digits followed by half a unit', `${fill('9')} m`],
    ['hex digits', fill('a1')],
    ['hyphenated hex groups', fill('a1b2c3d-')],
    ['words', fill('word ')],
    ['one word', fill('w')],
    ['white space', fill(' \t')],
    ['opening quotes', fill('"')],
    ['opening single quotes', fill(" 'a")],
    ['backticks', fill('`')],
    ['slashes', fill('/')],
    ['temporary-looking path segments', fill('/tmp')],
    ['backslashes', fill('\\Temp')],
    ['timestamp beginnings', fill('2024-01-02T')],
    ['placeholder beginnings', fill('<')],
    ['astral characters', fill('\u{1F600}')],
  ];

  test.each(inputs)('%s', (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(SIZE);
    const [result, ms] = timed(() => normalizeMessage(input));
    expect(typeof result).toBe('string');
    expect(result.length).toBeLessThanOrEqual(200);
    expect(result.isWellFormed()).toBe(true);
    expect(ms).toBeLessThan(BOUND_MS);
  });
});

describe('decodeText on 5 MB of adversarial input', () => {
  test.each([
    ['ampersands', fill('&')],
    ['unfinished references', fill('&#x')],
    ['long digit runs in a reference', `&#${fill('9')};`],
    ['valid references', fill('&amp;&#65;')],
  ])('%s', (_name, input) => {
    const [result, ms] = timed(() => decodeText(input));
    expect(typeof result).toBe('string');
    expect(ms).toBeLessThan(BOUND_MS);
  });
});
