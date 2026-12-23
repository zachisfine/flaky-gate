'use strict';

const fs = require('fs');
const path = require('path');

const { parseJunit, normalizeMessage, JunitError } = require('../src/junit');
const message = require('../src/message');
const { mergeOutcomes } = require('../src/results');

const FIXTURES = path.join(__dirname, 'fixtures', 'junit');

/** Parse a fixture from its bytes, the way the action reads a result file. */
const fixture = (name) => parseJunit(fs.readFileSync(path.join(FIXTURES, name))).tests;

/** `id -> outcome` of a parsed report, in document order. */
const outcomes = (tests) => tests.map((t) => [t.id, t.outcome]);

const suite = (inner, attrs = '') => `<testsuite${attrs}>${inner}</testsuite>`;

/** The one record of a single-testcase report. */
const only = (xml) => {
  const { tests } = parseJunit(xml);
  expect(tests).toHaveLength(1);
  return tests[0];
};

describe('reporter fixtures', () => {
  test('jest-junit', () => {
    const tests = fixture('jest-junit.xml');
    expect(outcomes(tests)).toEqual([
      ['cart adds an item::cart adds an item', 'pass'],
      ['cart totals > 0 after adding::cart totals > 0 after adding', 'fail'],
      ['cart applies coupons::cart applies coupons', 'skipped'],
      ['format renders <br/> tags::format renders <br/> tags', 'pass'],
    ]);
    expect(tests[1]).toEqual({
      id: 'cart totals > 0 after adding::cart totals > 0 after adding',
      outcome: 'fail',
      message: 'Error: expect(received).toBe(expected) // Object.is equality',
      failureType: 'failure',
    });
    expect(tests[0]).toEqual({
      id: 'cart adds an item::cart adds an item',
      outcome: 'pass',
      message: '',
      failureType: '',
    });
  });

  test('pytest', () => {
    const tests = fixture('pytest.xml');
    expect(outcomes(tests)).toEqual([
      ['tests.test_math::test_add', 'pass'],
      ['tests.test_math::test_div[1-0]', 'fail'],
      ['tests.test_math::test_slow', 'skipped'],
      ['tests.test_db::test_query', 'error'],
      ['tests.test_io.TestFiles::test_read', 'pass'],
    ]);
    expect(tests[1].message).toBe('ZeroDivisionError: division by zero');
    expect(tests[3].message).toBe('failed on setup with "<STR>"');
    expect(tests[3].failureType).toBe('error');
  });

  test('Maven Surefire', () => {
    const tests = fixture('surefire.xml');
    expect(outcomes(tests)).toEqual([
      ['com.example.OrderServiceTest::createsOrder', 'pass'],
      ['com.example.OrderServiceTest::rejectsEmptyCart', 'fail'],
      ['com.example.OrderServiceTest::loadsCatalog', 'error'],
      ['com.example.OrderServiceTest::shipsAbroad', 'skipped'],
    ]);
    expect(tests[1]).toMatchObject({
      message: 'expected: <<NUM>> but was: <<NUM>>',
      failureType: 'org.opentest4j.AssertionFailedError',
    });
    expect(tests[2]).toMatchObject({
      message: 'java.lang.IllegalStateException: catalog missing',
      failureType: 'java.lang.IllegalStateException',
    });
  });

  test('Maven Surefire with rerunFailingTestsCount', () => {
    const tests = fixture('surefire-rerun.xml');
    expect(tests).toEqual([
      {
        id: 'com.example.RetryTest::passesOnSecondTry',
        outcome: 'pass',
        message: '',
        failureType: '',
        flaky: true,
      },
      {
        id: 'com.example.RetryTest::errorsThenPasses',
        outcome: 'pass',
        message: '',
        failureType: '',
        flaky: true,
      },
      {
        id: 'com.example.RetryTest::failsEveryTime',
        outcome: 'fail',
        message: 'always broken',
        failureType: 'java.lang.AssertionError',
      },
    ]);
  });

  test('gotestsum', () => {
    const tests = fixture('gotestsum.xml');
    expect(outcomes(tests)).toEqual([
      ['example.com/shop/cart::TestAdd', 'pass'],
      ['example.com/shop/cart::TestTotal/with_tax', 'fail'],
      ['example.com/shop/cart::TestRemote', 'skipped'],
      ['example.com/shop/money::TestAdd', 'pass'],
    ]);
    // Not "Failed" (the attribute) and not "=== RUN TestTotal/with_tax".
    expect(tests[1].message).toBe('cart_test.go:<NUM>: total = <NUM>, want <NUM>');
    expect(tests[1].failureType).toBe('failure');
  });

  test('Gradle', () => {
    const tests = fixture('gradle.xml');
    expect(outcomes(tests)).toEqual([
      ['com.example.CartTest::addsItem()', 'pass'],
      ['com.example.CartTest::totalsWithTax()', 'fail'],
      ['com.example.CartTest::shipsAbroad()', 'skipped'],
      ['com.example.CartTest::[1] code=SAVE10, expected=90', 'pass'],
    ]);
    expect(tests[1]).toEqual({
      id: 'com.example.CartTest::totalsWithTax()',
      outcome: 'fail',
      message: 'org.opentest<NUM>j.AssertionFailedError: expected: <<NUM>> but was: <<NUM>>',
      failureType: 'org.opentest4j.AssertionFailedError',
    });
  });

  test('go-junit-report', () => {
    const tests = fixture('go-junit-report.xml');
    expect(outcomes(tests)).toEqual([
      ['example.com/shop/cart::TestAdd', 'pass'],
      ['example.com/shop/cart::TestTotal', 'fail'],
      ['example.com/shop/cart::TestTotal/with_tax', 'fail'],
      ['example.com/shop/cart::TestRemote', 'skipped'],
      ['example.com/shop/money::TestAdd', 'pass'],
    ]);
    // Not "Failed" (the attribute) and not "=== NAME TestTotal".
    expect(tests[1]).toMatchObject({
      message: 'cart_test.go:<NUM>: total = <NUM>, want <NUM>',
      failureType: 'failure',
    });
    expect(tests[2].message).toBe('cart_test.go:<NUM>: total = <<NUM>>, want <<NUM>>');
  });

  test('mocha-junit-reporter', () => {
    const tests = fixture('mocha-junit-reporter.xml');
    expect(outcomes(tests)).toEqual([
      ["reads 'single' quotes::parser reads 'single' quotes", 'pass'],
      ['handles a > b::parser handles a > b', 'fail'],
      ['keeps going::parser keeps going', 'pass'],
      ['"before all" hook for "saves"::db "before all" hook for "saves"', 'fail'],
    ]);
    expect(tests[1]).toMatchObject({
      message: 'expected <NUM> to equal <NUM>',
      failureType: 'AssertionError',
    });
    expect(tests[3].message).toBe('connect ECONNREFUSED <NUM>:<NUM>');
    expect(tests.map((t) => t.id).join('\n')).not.toMatch(/phantom/);
  });

  test('PHPUnit nested suites', () => {
    const tests = fixture('phpunit.xml');
    expect(outcomes(tests)).toEqual([
      ['Tests.Unit.CartTest::testAdd', 'pass'],
      ['Tests.Unit.CartTest::testTotal with data set "empty"', 'pass'],
      ['Tests.Unit.CartTest::testTotal with data set "taxed"', 'fail'],
      ['Tests.Unit.CartTest::testDiscount with data set #0', 'pass'],
      ['Tests.Unit.CartTest::testDiscount with data set #1', 'fail'],
      ['Tests.Unit.MoneyTest::testAdd', 'error'],
      ['Tests.Unit.MoneyTest::testRound', 'skipped'],
    ]);
    // The counters of the enclosing suites are accounted for by the test cases.
    expect(tests.some((t) => t.id.includes('(suite'))).toBe(false);
    expect(tests[2].message).toBe('Failed asserting that <NUM> matches expected <NUM>.');
    // The heading of a data-provider test carries the data, which the name does not.
    expect(tests[4].message).toBe('Failed asserting that false is true.');
    expect(tests[5]).toMatchObject({
      message: 'DivisionByZeroError: Division by zero',
      failureType: 'DivisionByZeroError',
    });
  });

  test('every fixture gives one sample per id once merged', () => {
    for (const name of fs.readdirSync(FIXTURES)) {
      const tests = fixture(name);
      expect(tests.length).toBeGreaterThan(0);
      expect(mergeOutcomes(tests).outcomes.size).toBe(new Set(tests.map((t) => t.id)).size);
    }
  });
});

describe('attributes', () => {
  test('single-quoted attributes are read', () => {
    const { tests } = parseJunit(
      suite(
        "<testcase classname='a' name='t1'/>" +
          "<testcase classname='a' name='t2'><failure>x</failure></testcase>"
      )
    );
    expect(outcomes(tests)).toEqual([
      ['a::t1', 'pass'],
      ['a::t2', 'fail'],
    ]);
  });

  test('a ">" inside an attribute value does not end the tag', () => {
    const { tests } = parseJunit(
      suite(
        '<testcase classname="a" name="x > y" time="2"></testcase>' +
          '<testcase classname="a" name="x > z" time="2"/>'
      )
    );
    expect(outcomes(tests)).toEqual([
      ['a::x > y', 'pass'],
      ['a::x > z', 'pass'],
    ]);
  });

  test('"/>" inside a name does not make the test case self-closing', () => {
    const test1 = only(
      suite(
        '<testcase classname="a" name="renders &lt;br/> ok"><failure>always</failure></testcase>'
      )
    );
    expect(test1).toMatchObject({ id: 'a::renders <br/> ok', outcome: 'fail', message: 'always' });
  });

  test('a ">" inside the message attribute is part of the message', () => {
    const record = only(
      suite(
        '<testcase classname="a" name="t"><failure message="a > b">real body</failure></testcase>'
      )
    );
    expect(record).toMatchObject({ outcome: 'fail', message: 'a > b' });
  });
});

describe('CDATA and comments', () => {
  test('"<skipped" in the output of a failing test does not make it skipped', () => {
    const record = only(
      suite(
        '<testcase classname="a" name="b"><failure>x</failure>' +
          '<system-out><![CDATA[a <skipped/> b]]></system-out></testcase>'
      )
    );
    expect(record).toMatchObject({ id: 'a::b', outcome: 'fail', message: 'x' });
  });

  test('"<failure" or "<error" in the output of a passing test does not fail it', () => {
    const { tests } = parseJunit(
      suite(
        '<testcase classname="a" name="ok"><system-out><![CDATA[log <failure> x]]></system-out></testcase>' +
          '<testcase classname="a" name="ok2"><system-err><![CDATA[<error message="no"/>]]></system-err></testcase>' +
          '<testcase classname="a" name="ok3"><system-out>&lt;failure&gt;x&lt;/failure&gt;</system-out></testcase>'
      )
    );
    expect(tests.map((t) => t.outcome)).toEqual(['pass', 'pass', 'pass']);
  });

  test('closing tags inside CDATA do not cut the element short', () => {
    const { tests } = parseJunit(
      suite(
        '<testcase classname="a" name="t">' +
          '<system-out><![CDATA[</testcase> </failure> </testsuite>]]></system-out>' +
          '<failure message="real reason" type="T"><![CDATA[body </failure> more]]></failure>' +
          '</testcase>' +
          '<testcase classname="a" name="after"/>'
      )
    );
    expect(tests).toEqual([
      { id: 'a::t', outcome: 'fail', message: 'real reason', failureType: 'T' },
      { id: 'a::after', outcome: 'pass', message: '', failureType: '' },
    ]);
  });

  test('test cases written inside CDATA are not tests', () => {
    const { tests } = parseJunit(
      suite(
        '<testcase classname="a" name="real"><system-out><![CDATA[' +
          '<testcase classname="x" name="phantom"/>' +
          '<testcase classname="x" name="phantom2"><failure>no</failure></testcase>' +
          ']]></system-out></testcase>'
      )
    );
    expect(outcomes(tests)).toEqual([['a::real', 'pass']]);
  });

  test('a commented-out test case is not counted', () => {
    const { tests } = parseJunit(
      suite(
        '<!-- <testcase classname="old" name="c"><failure>x</failure></testcase> -->' +
          '<testcase classname="new" name="c"/>'
      )
    );
    expect(outcomes(tests)).toEqual([['new::c', 'pass']]);
  });

  test('the CDATA wrapper is not part of the message', () => {
    const record = only(
      suite('<testcase name="t"><failure><![CDATA[AssertionError: boom]]></failure></testcase>')
    );
    expect(record.message).toBe('AssertionError: boom');
  });

  test('CDATA is not entity-decoded, text is', () => {
    const cdata = only(
      suite('<testcase name="t"><failure><![CDATA[a &lt; b]]></failure></testcase>')
    );
    expect(cdata.message).toBe('a &lt; b');
    const text = only(suite('<testcase name="t"><failure>a &lt; b</failure></testcase>'));
    expect(text.message).toBe('a < b');
  });

  test('a failure element nested deeper than a direct child does not decide the outcome', () => {
    const record = only(
      suite(
        '<testcase classname="a" name="t"><properties><property name="p"><failure>inner</failure>' +
          '</property></properties></testcase>'
      )
    );
    expect(record.outcome).toBe('pass');
  });
});

describe('failure message and type', () => {
  test('a self-closing failure keeps its message and type', () => {
    const record = only(
      suite('<testcase classname="a" name="t1"><failure message="boom A" type="X"/></testcase>')
    );
    expect(record).toEqual({ id: 'a::t1', outcome: 'fail', message: 'boom A', failureType: 'X' });
  });

  test('a self-closing error keeps its message and type', () => {
    const record = only(
      suite('<testcase classname="a" name="t1"><error message="boom B" type="Y"/></testcase>')
    );
    expect(record).toEqual({ id: 'a::t1', outcome: 'error', message: 'boom B', failureType: 'Y' });
  });

  test('self-closing and open/close forms give the same record', () => {
    const selfClosing = only(
      suite('<testcase classname="a" name="t"><failure message="m" type="T"/></testcase>')
    );
    const openClose = only(
      suite('<testcase classname="a" name="t"><failure message="m" type="T"></failure></testcase>')
    );
    expect(selfClosing).toEqual(openClose);
  });

  test.each([
    ['the name alone', 'testA with data set #0'],
    ['class and name', 'FooTest::testA with data set #0'],
    ['class, name and the data', 'FooTest::testA with data set #0 (1, 2)'],
    ['a namespaced class, name and the data', 'App\\Tests\\FooTest::testA with data set #0 (1, 2)'],
    [
      'data with parentheses and line-like text',
      "FooTest::testA with data set #0 ('a (b)', 'c::d')",
    ],
  ])('a heading that only names the test is passed over: %s', (_what, heading) => {
    const record = only(
      suite(
        '<testcase name="testA with data set #0" class="FooTest" classname="FooTest">' +
          `<failure type="E">${heading}\nFailed asserting that false is true.</failure></testcase>`
      )
    );
    expect(record.message).toBe('Failed asserting that false is true.');
  });

  test.each([
    'FooTest::testA with data set #01 failed',
    'FooTest::testA with data set #0: expected 1',
    'see FooTest::testAB',
    // Text before the class: a sentence that mentions the test.
    'Error in FooTest::testA with data set #0',
    'expected call to FooTest::testA with data set #0 (mock) but got none',
    'see FooTest::testA with data set #0 (1, 2)',
    // Text after the parentheses: they do not hold the data of the test.
    'FooTest::testA with data set #0 (mock) was not called',
    // The bare name is a heading only when it is the whole line.
    'testA with data set #0 (1, 2)',
    '::testA with data set #0',
  ])('a line that says more than the name of the test is the message: %s', (line) => {
    const record = only(
      suite(
        '<testcase name="testA with data set #0" classname="FooTest">' +
          `<failure type="E">${line}\nsecond line</failure></testcase>`
      )
    );
    expect(record.message).toBe(normalizeMessage(line));
  });

  test('a sentence that mentions the test is the message, also under a generic attribute', () => {
    const called = only(
      suite(
        '<testcase name="u" classname="K">' +
          '<failure>expected call to K::u (mock) but got none\nat line 3</failure></testcase>'
      )
    );
    expect(called.message).toBe('expected call to K::u (mock) but got none');
    const errorIn = only(
      suite(
        '<testcase name="t" classname="K">' +
          '<failure message="Failed">Error in K::t\nreal reason here</failure></testcase>'
      )
    );
    expect(errorIn.message).toBe('Error in K::t');
  });

  test('a class that itself contains "::<name>" is still recognized as a heading', () => {
    const record = only(
      suite(
        '<testcase name="t" classname="A::t"><failure>A::t::t (1, 2)\nthe reason</failure></testcase>'
      )
    );
    expect(record.message).toBe('the reason');
  });

  test.each([
    // [name, classname, first body line, is it a heading?]
    ['t', 'K', 'K::t', true],
    ['t', 'K', 'K::t::t', true],
    ['t', 'K', 'K::t::t (1)', true],
    ['t', 'K', 'K::t::t::t ()', true],
    ['t', 'K', 'K::t::t x', false],
    ['t', 'K', 'K::t (1) K::t', false],
    ['t', 'K', 'K::t (1) K::t (2)', true],
    ['t', 'K', 'K::tt', false],
    ['t', 'K', 'K::t(1)', false],
    ['t', 'K', 'K::t  (1)', false],
    ['t', 'K', 'K::t (1', false],
    ['t', 'K', 'a K::t', false],
    ['t', 'K', 'a K::t (1)', false],
    ['t', 'K', '::t (1)', false],
    ['a b', 'K', 'K::a b', true],
    ['a b', 'K', 'K::a b (x y)', true],
    ['a b', 'K', 'K::a b::a b', false],
    ['a b', 'K', 'K::a::a b', true],
    ['a b', 'K', 'K::a::a b (1)', true],
    ['a b', 'K', 'K::a b (1) K::a b', false],
    ['a b', 'K', 'see K::a b', false],
    // A tab in the name, written as a reference so that it stays a tab.
    ['a&#9;b', 'K', 'K::a\tb (1)', true],
    ['a&#9;b', 'K', 'K::a b (1)', false],
  ])('name %j, class %j: %j is a heading: %j', (name, classname, line, heading) => {
    const record = only(
      suite(
        `<testcase name="${name}" classname="${classname}">` +
          `<failure>${line}\nthe reason</failure></testcase>`
      )
    );
    expect(record.message).toBe(heading ? 'the reason' : normalizeMessage(line));
  });

  test('a body that is nothing but the heading still gives a message', () => {
    const record = only(
      suite(
        '<testcase name="testA" classname="FooTest">' +
          '<failure type="E">FooTest::testA (1, 2)</failure></testcase>'
      )
    );
    expect(record.message).toBe('FooTest::testA (<NUM>, <NUM>)');
  });

  test('a later sibling is not mistaken for the content of a self-closing failure', () => {
    const record = only(
      suite(
        '<testcase classname="a" name="t"><failure type="X"/>' +
          '<system-out>unrelated output</system-out></testcase>'
      )
    );
    expect(record).toEqual({ id: 'a::t', outcome: 'fail', message: '', failureType: 'X' });
  });

  test('the message attribute wins over the body (pytest)', () => {
    const record = only(
      suite(
        '<testcase classname="t" name="test_x">' +
          '<failure message="assert 1 == 2">def test_x():\n&gt;  assert 1 == 2</failure></testcase>'
      )
    );
    expect(record.message).toBe('assert <NUM> == <NUM>');
  });

  test('without a message attribute the first line of the body is used', () => {
    const record = only(
      suite('<testcase name="t"><failure>\n\n   first line  \nsecond line\n</failure></testcase>')
    );
    expect(record).toMatchObject({ message: 'first line', failureType: 'failure' });
  });

  test('a message that only repeats the outcome gives way to the body (gotestsum)', () => {
    const record = only(
      suite(
        '<testcase classname="pkg" name="TestX"><failure message="Failed" type="">' +
          '=== RUN   TestX\n    x_test.go:10: got 1, want 2\n--- FAIL: TestX (0.00s)\n' +
          '</failure></testcase>'
      )
    );
    expect(record.message).toBe('x_test.go:<NUM>: got <NUM>, want <NUM>');
    expect(record.message).not.toMatch(/=== RUN/);
  });

  test.each([
    '=== RUN   TestX',
    '=== PAUSE TestX',
    '=== CONT  TestX',
    '=== NAME  TestX',
    '--- FAIL: TestX (0.00s)',
    '--- PASS: TestX/sub (0.00s)',
    '--- SKIP: TestX/sub (0.00s)',
    'FAIL',
    'PASS',
  ])('a "go test" framing line is passed over: %s', (framing) => {
    const record = only(
      suite(
        `<testcase name="TestX"><failure>${framing}\n    x_test.go:9: boom</failure></testcase>`
      )
    );
    expect(record.message).toBe('x_test.go:<NUM>: boom');
  });

  test.each(['=== RUNNING TestX', '--- FAILED: TestX', 'PASS: all good', 'FAILURE in setup'])(
    'a line that only resembles "go test" framing is the message: %s',
    (line) => {
      const record = only(
        suite(`<testcase name="TestX"><failure>${line}\n    x_test.go:9: boom</failure></testcase>`)
      );
      expect(record.message).toBe(normalizeMessage(line));
    }
  );

  test.each([
    'failed',
    'failure',
    'fail',
    'error',
    'test failed',
    'Failed',
    'FAILURE',
    'Fail',
    'Error',
    'TEST FAILED',
    'Test Failed',
    '  error  ',
  ])('a message that only repeats the outcome gives way to the body: %j', (generic) => {
    for (const element of ['failure', 'error']) {
      const record = only(
        suite(
          `<testcase name="t"><${element} message="${generic}">real reason</${element}></testcase>`
        )
      );
      expect(record.message).toBe('real reason');
      // Without a body it is all there is.
      const bare = only(suite(`<testcase name="t"><${element} message="${generic}"/></testcase>`));
      expect(bare.message).toBe(generic.trim());
    }
  });

  test.each(['failed: timeout', 'test failed again', 'errors', 'an error', 'failing'])(
    'a message that says more than the outcome is kept: %j',
    (specific) => {
      const record = only(
        suite(`<testcase name="t"><failure message="${specific}">body line</failure></testcase>`)
      );
      expect(record.message).toBe(specific);
    }
  );

  test.each([
    ['failure', 'fail', '  '],
    ['failure', 'fail', ' \t&#10; '],
    ['failure', 'fail', ''],
    ['error', 'error', '  '],
    ['error', 'error', ' \t&#10; '],
    ['error', 'error', ''],
  ])('a <%s> with a blank type gets the element name as its type', (element, outcome, type) => {
    const record = only(
      suite(`<testcase name="t"><${element} message="m" type="${type}"/></testcase>`)
    );
    expect(record).toEqual({ id: 't', outcome, message: 'm', failureType: element });
  });

  test('a blank type on a suite-level element or a re-run falls back the same way', () => {
    const { tests } = parseJunit(
      '<testsuite name="s"><error message="hook" type="  "/><failure message="fixture" type=" "/>' +
        '<testcase name="r"><rerunError message="again" type="   "/></testcase>' +
        '<testcase name="q"><rerunFailure message="again" type="   "/></testcase></testsuite>'
    );
    expect(tests.map((t) => [t.id, t.failureType])).toEqual([
      ['s::(suite error)', 'error'],
      ['s::(suite failure)', 'failure'],
      ['s::r', 'error'],
      ['s::q', 'failure'],
    ]);
  });

  test('a type is trimmed', () => {
    const record = only(
      suite('<testcase name="t"><failure message="m" type="  AssertionError "/></testcase>')
    );
    expect(record.failureType).toBe('AssertionError');
  });

  test('a generic message is still used when the body has nothing better', () => {
    expect(only(suite('<testcase name="t"><failure message="Failed"/></testcase>')).message).toBe(
      'Failed'
    );
    expect(
      only(suite('<testcase name="t"><failure message="Failed">=== RUN   T</failure></testcase>'))
        .message
    ).toBe('=== RUN T');
  });

  test('only the first line of a multi-line message attribute is kept', () => {
    const record = only(
      suite('<testcase name="t"><failure message="first&#10;second&#10;third"/></testcase>')
    );
    expect(record.message).toBe('first');
  });

  test('a failure wins over an error and over skipped', () => {
    const record = only(
      suite(
        '<testcase name="t"><skipped/><error message="e" type="E"/><failure message="f" type="F"/></testcase>'
      )
    );
    expect(record).toMatchObject({ outcome: 'fail', message: 'f', failureType: 'F' });
  });

  test('skipped is recognized from the element and from the status attribute', () => {
    const { tests } = parseJunit(
      suite(
        '<testcase name="a"><skipped/></testcase>' +
          '<testcase name="b"><skipped message="why">text</skipped></testcase>' +
          '<testcase name="c" status="notrun"/>' +
          '<testcase name="d" status="SKIPPED"/>' +
          '<testcase name="e" status="run"/>' +
          '<testcase name="f" status="skipped"><failure>x</failure></testcase>'
      )
    );
    expect(tests.map((t) => t.outcome)).toEqual([
      'skipped',
      'skipped',
      'skipped',
      'skipped',
      'pass',
      'fail',
    ]);
  });

  test.each([
    'skipped',
    'notrun',
    'disabled',
    'ignored',
    'Skipped',
    'NOTRUN',
    'Disabled',
    ' ignored ',
  ])('status="%s" means the test did not run', (status) => {
    expect(only(suite(`<testcase name="a" status="${status}"/>`)).outcome).toBe('skipped');
    // What the test case holds still decides first.
    expect(
      only(suite(`<testcase name="a" status="${status}"><failure>x</failure></testcase>`)).outcome
    ).toBe('fail');
    expect(
      only(suite(`<testcase name="a" status="${status}"><error>x</error></testcase>`)).outcome
    ).toBe('error');
  });

  test.each(['run', 'passed', 'success', 'skip', 'not run', ''])(
    'status="%s" is not a skip',
    (status) => {
      expect(only(suite(`<testcase name="a" status="${status}"/>`)).outcome).toBe('pass');
    }
  );

  test('a tag with something between "/" and ">" is malformed, with the place of the "/"', () => {
    expect(() => parseJunit('<testsuite><testcase name="a" /x></testsuite>')).toThrow(
      new Error('malformed XML: Expected ">" after "/" in the <testcase> tag (line 1, column 31)')
    );
  });
});

describe('failures a suite reports outside its test cases', () => {
  test('a suite-level error becomes a failing record', () => {
    const { tests } = parseJunit(
      '<testsuites errors="1"><testsuite name="s" tests="1" errors="1" failures="0">' +
        '<error message="beforeAll hook failed" type="Error">x</error>' +
        '<testcase name="a" classname="m" time="0"/></testsuite></testsuites>'
    );
    expect(tests).toEqual([
      {
        id: 's::(suite error)',
        outcome: 'error',
        message: 'beforeAll hook failed',
        failureType: 'Error',
      },
      { id: 'm::a', outcome: 'pass', message: '', failureType: '' },
    ]);
  });

  test('a suite-level failure becomes a failing record', () => {
    const { tests } = parseJunit(
      suite('<failure type="Timeout">suite timed out</failure><testcase name="a"/>', ' name="s"')
    );
    expect(tests[0]).toEqual({
      id: 's::(suite failure)',
      outcome: 'error',
      message: 'suite timed out',
      failureType: 'Timeout',
    });
  });

  test('non-zero counters without a failing test case become a failing record', () => {
    const { tests } = parseJunit(
      '<testsuites><testsuite name="s" tests="1" errors="1" failures="2">' +
        '<testcase name="a" classname="m"/></testsuite></testsuites>'
    );
    expect(tests).toEqual([
      { id: 'm::a', outcome: 'pass', message: '', failureType: '' },
      {
        id: 's::(suite failures)',
        outcome: 'error',
        message: normalizeMessage(
          'the suite reports 2 failure(s) and 1 error(s), but none of its test cases failed'
        ),
        failureType: 'suite',
      },
    ]);
  });

  test.each([
    ['errors', ' errors="1"', 'the suite reports 0 failure(s) and 1 error(s)'],
    ['failures', ' failures="3"', 'the suite reports 3 failure(s) and 0 error(s)'],
    ['errors', ' errors="2" failures="0"', 'the suite reports 0 failure(s) and 2 error(s)'],
  ])('the %s counter alone is enough: %s', (_counter, attrs, says) => {
    const { tests } = parseJunit(`<testsuite name="s"${attrs}><testcase name="a"/></testsuite>`);
    expect(tests).toEqual([
      { id: 's::a', outcome: 'pass', message: '', failureType: '' },
      {
        id: 's::(suite failures)',
        outcome: 'error',
        message: normalizeMessage(`${says}, but none of its test cases failed`),
        failureType: 'suite',
      },
    ]);
  });

  test('counters on the root alone are enough', () => {
    const { tests } = parseJunit(
      '<testsuites failures="1"><testsuite name="s"><testcase name="a"/></testsuite></testsuites>'
    );
    expect(outcomes(tests)).toEqual([
      ['s::a', 'pass'],
      ['(suite)::(suite failures)', 'error'],
    ]);
  });

  test('counters accounted for by a failing test case add nothing', () => {
    const { tests } = parseJunit(
      '<testsuites failures="1" errors="0"><testsuite name="s" failures="1">' +
        '<testcase name="a"><failure>x</failure></testcase><testcase name="b"/>' +
        '</testsuite></testsuites>'
    );
    expect(outcomes(tests)).toEqual([
      ['s::a', 'fail'],
      ['s::b', 'pass'],
    ]);
  });

  test('zero, empty and non-numeric counters add nothing', () => {
    const { tests } = parseJunit(
      '<testsuites failures="0" errors=""><testsuite name="s" failures="none" errors="-1">' +
        '<testcase name="a"/></testsuite></testsuites>'
    );
    expect(outcomes(tests)).toEqual([['s::a', 'pass']]);
  });

  test.each([
    '1.0',
    '1 failed',
    '1e3',
    '0x1',
    '+1',
    '-1',
    'one',
    '１',
    '1234567890123456',
    '0',
    '000',
    '',
  ])('a counter of "%s" is not a whole number above zero and adds nothing', (value) => {
    for (const attribute of ['failures', 'errors']) {
      const { tests } = parseJunit(
        `<testsuite name="s" ${attribute}="${value}"><testcase name="a"/></testsuite>`
      );
      expect(outcomes(tests)).toEqual([['s::a', 'pass']]);
    }
  });

  test.each(['1', ' 2 ', '007', '123456789012345'])(
    'a counter of "%s" is a whole number and is counted',
    (value) => {
      const { tests } = parseJunit(
        `<testsuite name="s" failures="${value}"><testcase name="a"/></testsuite>`
      );
      expect(outcomes(tests)).toEqual([
        ['s::a', 'pass'],
        ['s::(suite failures)', 'error'],
      ]);
      expect(tests[1].message).toBe(
        'the suite reports <NUM> failure(s) and <NUM> error(s), but none of its test cases failed'
      );
    }
  );

  test('a run with such a record is never all green once merged', () => {
    const { tests } = parseJunit(
      suite('<error message="collection failed"/><testcase name="a"/>', ' name="s" errors="1"')
    );
    const merged = mergeOutcomes(tests).outcomes;
    expect([...merged.values()].some((t) => t.outcome === 'fail')).toBe(true);
  });
});

describe('re-runs within one run (Surefire)', () => {
  test('a test that failed and then passed is a pass marked flaky', () => {
    const record = only(
      suite(
        '<testcase classname="a" name="flk"><flakyFailure message="m">trace</flakyFailure></testcase>'
      )
    );
    expect(record).toEqual({
      id: 'a::flk',
      outcome: 'pass',
      message: '',
      failureType: '',
      flaky: true,
    });
  });

  test('flakyError marks the pass as flaky too', () => {
    const record = only(
      suite('<testcase classname="a" name="flk"><flakyError message="m" type="E"/></testcase>')
    );
    expect(record).toMatchObject({ outcome: 'pass', flaky: true });
  });

  test('a test that failed every time has its failure and is not marked flaky', () => {
    const record = only(
      suite(
        '<testcase classname="a" name="t"><failure message="first" type="F"/>' +
          '<rerunFailure message="again" type="F"/><rerunError message="and again"/></testcase>'
      )
    );
    expect(record).toEqual({ id: 'a::t', outcome: 'fail', message: 'first', failureType: 'F' });
  });

  test('re-run elements without a final verdict count as a failure', () => {
    const failed = only(
      suite('<testcase classname="a" name="t"><rerunFailure message="again" type="F"/></testcase>')
    );
    expect(failed).toEqual({ id: 'a::t', outcome: 'fail', message: 'again', failureType: 'F' });
    const errored = only(
      suite('<testcase classname="a" name="t"><rerunError message="again"/></testcase>')
    );
    expect(errored).toEqual({
      id: 'a::t',
      outcome: 'error',
      message: 'again',
      failureType: 'error',
    });
  });

  test('an ordinary pass has no flaky property', () => {
    expect(only(suite('<testcase name="t"/>'))).not.toHaveProperty('flaky');
  });
});

describe('test ids', () => {
  test('tests with the same name in different suites get different ids', () => {
    const { tests } = parseJunit(
      '<testsuites><testsuite name="A"><testcase name="works"/></testsuite>' +
        '<testsuite name="B"><testcase name="works"><failure>x</failure></testcase></testsuite></testsuites>'
    );
    expect(outcomes(tests)).toEqual([
      ['A::works', 'pass'],
      ['B::works', 'fail'],
    ]);
  });

  test('the names of nested suites are joined', () => {
    const { tests } = parseJunit(
      '<testsuites name="ignored"><testsuite name="outer"><testsuite name="inner">' +
        '<testcase name="t"/></testsuite><testcase name="t"/></testsuite></testsuites>'
    );
    expect(tests.map((t) => t.id)).toEqual(['outer > inner::t', 'outer::t']);
    // The separator is " > ", with the spaces: this is the form the README gives.
    expect(
      parseJunit(
        '<testsuite name="A"><testsuite name="B"><testcase name="t"/></testsuite></testsuite>'
      ).tests[0].id
    ).toBe('A > B::t');
  });

  test('a class name wins over the suite name', () => {
    const { tests } = parseJunit(suite('<testcase classname="pkg.Class" name="t"/>', ' name="S"'));
    expect(tests[0].id).toBe('pkg.Class::t');
  });

  test('each source of the context is used in turn, and the first one present wins', () => {
    const ids = (testcase) =>
      parseJunit(
        `<testsuite name="s" file="s.js"><testcase name="t" ${testcase}/></testsuite>`
      ).tests.map((t) => t.id);
    expect(ids('classname="C" class="K" suite="Z" file="f.js"')).toEqual(['C::t']);
    expect(ids('class="K" suite="Z" file="f.js"')).toEqual(['K::t']);
    expect(ids('suite="Z" file="f.js"')).toEqual(['Z::t']);
    expect(ids('file="f.js"')).toEqual(['s::t']);
    // An empty or blank attribute is as good as none.
    expect(ids('classname="" class=" " suite="Z"')).toEqual(['Z::t']);
    expect(ids('classname=" " class="K"')).toEqual(['K::t']);
  });

  test('the class and suite attributes of a test case win over the suite names', () => {
    const { tests } = parseJunit(
      suite(
        '<testcase name="a"/><testcase name="b" class="K"/><testcase name="c" suite="Z"/>',
        ' name="s"'
      )
    );
    expect(tests.map((t) => t.id)).toEqual(['s::a', 'K::b', 'Z::c']);
  });

  test('the file of an outer suite reaches test cases in unnamed inner suites', () => {
    const { tests } = parseJunit(
      '<testsuite file="a.js"><testsuite><testcase name="x"/></testsuite>' +
        '<testsuite file="b.js"><testsuite><testcase name="y"/>' +
        '<testcase name="z" file="c.js"/></testsuite></testsuite></testsuite>'
    );
    expect(tests.map((t) => t.id)).toEqual(['a.js::x', 'b.js::y', 'c.js::z']);
  });

  test('the file is used when there is neither a class nor a suite name', () => {
    const { tests } = parseJunit(
      '<testsuites><testsuite file="a.test.js"><testcase name="t"/></testsuite>' +
        '<testsuite><testcase name="t" file="b.test.js"/></testsuite>' +
        '<testsuite><testcase name="t"/></testsuite></testsuites>'
    );
    expect(tests.map((t) => t.id)).toEqual(['a.test.js::t', 'b.test.js::t', 't']);
  });

  test('a single <testsuite> root works like one inside <testsuites>', () => {
    expect(parseJunit('<testsuite name="S"><testcase name="t"/></testsuite>').tests[0].id).toBe(
      'S::t'
    );
  });

  test('a test case without a name still belongs to its class', () => {
    const { tests } = parseJunit(
      suite('<testcase classname="a"/><testcase classname="b"><failure>x</failure></testcase>')
    );
    expect(outcomes(tests)).toEqual([
      ['a::(unnamed)', 'pass'],
      ['b::(unnamed)', 'fail'],
    ]);
  });

  test('the same id twice in one report is one sample, and a failure wins', () => {
    const { tests } = parseJunit(
      suite(
        '<testcase classname="a" name="t"/>' +
          '<testcase classname="a" name="t"><failure message="second copy failed"/></testcase>' +
          '<testcase classname="a" name="t"/>'
      )
    );
    expect(tests).toHaveLength(3);
    const { outcomes: merged, duplicateIds } = mergeOutcomes(tests);
    expect(duplicateIds).toEqual(['a::t']);
    expect(merged.size).toBe(1);
    expect(merged.get('a::t')).toEqual({ outcome: 'fail', message: 'second copy failed' });
  });

  test('entities in names are decoded once', () => {
    const { tests } = parseJunit(
      suite('<testcase classname="a&amp;b" name="x &amp;lt; y &quot;z&quot;"/>')
    );
    expect(tests[0].id).toBe('a&b::x &lt; y "z"');
  });
});

describe('character references', () => {
  test('hexadecimal, astral and invalid references', () => {
    const { tests } = parseJunit(suite('<testcase name="&#x41;&#128512;&#0;"/>'));
    expect(tests[0].id).toBe('A\u{1F600}\uFFFD');
    expect(tests[0].id.isWellFormed()).toBe(true);
    expect(tests[0].id).not.toContain('\u0000');
  });

  test('hexadecimal references in a message are decoded before it is normalized', () => {
    const record = only(
      suite('<testcase name="t"><failure message="caf&#xE9; closed&#xA;second line"/></testcase>')
    );
    expect(record.message).toBe('café closed');
  });

  test('"&amp;lt;" stays "&lt;"', () => {
    const record = only(
      suite('<testcase name="t"><failure message="&amp;lt;b&amp;gt;"/></testcase>')
    );
    expect(record.message).toBe('&lt;b&gt;');
  });
});

describe('input that cannot be used', () => {
  const rejected = (input) => {
    let error;
    try {
      parseJunit(input);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(JunitError);
    return error.message;
  };

  test('a report cut short is an error, not a shorter report', () => {
    expect(
      rejected(
        '<testsuite><testcase classname="a" name="ok"/><testcase classname="a" name="b"><failure>x'
      )
    ).toMatch(
      /^malformed XML: Unexpected end of file: <failure> \(opened at line 1\) is not closed/
    );
    expect(
      rejected('<testsuite><testcase classname="a" name="ok"/><testcase classname="a" na')
    ).toMatch(/^malformed XML: Unterminated/);
    expect(rejected('<testsuite><testcase classname="a" name="ok"/>')).toMatch(
      /^malformed XML: Unexpected end of file: <testsuite>/
    );
  });

  test('every prefix of a report is rejected', () => {
    const full = fs.readFileSync(path.join(FIXTURES, 'surefire.xml'), 'utf8').trimEnd();
    expect(parseJunit(full).tests).toHaveLength(4);
    for (let length = 0; length < full.length; length += 7) {
      expect(() => parseJunit(full.slice(0, length))).toThrow(JunitError);
    }
  });

  test('input that is not XML is an error', () => {
    expect(rejected('{"json":true}')).toBe(
      'malformed XML: Unexpected text before the root element (line 1, column 1)'
    );
    expect(rejected('TAP version 13\n1..1\nok 1 - works\n')).toMatch(/^malformed XML: /);
  });

  test('an empty file is an error', () => {
    expect(rejected('')).toBe('the file is empty');
    expect(rejected(' \n\t ')).toBe('the file is empty');
    expect(rejected(Buffer.alloc(0))).toBe('the file is empty');
  });

  test('XML that is not a JUnit report is an error', () => {
    expect(rejected('<html><body/></html>')).toBe(
      'the root element is <html>, expected <testsuites> or <testsuite>'
    );
    expect(rejected('<testcase classname="a" name="t"/>')).toBe(
      'the root element is <testcase>, expected <testsuites> or <testsuite>'
    );
    expect(rejected(`<${'x'.repeat(500)}/>`).length).toBeLessThan(200);
  });

  test('two documents in one file are an error', () => {
    expect(
      rejected(
        "<testcase classname='a' name='t1'/><testcase classname='a' name='t2'><failure>x</failure></testcase>"
      )
    ).toMatch(/^malformed XML: More than one root element/);
  });

  test('an unknown encoding is an error', () => {
    expect(rejected(Buffer.from('<?xml version="1.0" encoding="x-nope-42"?><testsuite/>'))).toBe(
      'malformed XML: Unsupported encoding "x-nope-42" in the XML declaration'
    );
  });

  test('a well-formed report without tests is not an error', () => {
    expect(parseJunit('<testsuites/>')).toEqual({ tests: [] });
    expect(
      parseJunit('<?xml version="1.0"?>\n<testsuite name="s" tests="0"></testsuite>\n')
    ).toEqual({ tests: [] });
  });

  test('errors other than malformed input are not swallowed', () => {
    expect(() => parseJunit(null)).toThrow(TypeError);
  });
});

describe('encodings', () => {
  const report = (declaration) =>
    `${declaration}<testsuite><testcase classname="caf\u00e9" name="na\u00efve \u00fcber"/>` +
    '<testcase classname="caf\u00e8" name="na\u00efve \u00fcber"/></testsuite>';
  const expected = ['caf\u00e9::na\u00efve \u00fcber', 'caf\u00e8::na\u00efve \u00fcber'];
  const ids = (bytes) => parseJunit(bytes).tests.map((t) => t.id);

  test('UTF-8, with and without a byte order mark', () => {
    const text = report('<?xml version="1.0" encoding="UTF-8"?>');
    expect(ids(Buffer.from(text))).toEqual(expected);
    expect(ids(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]))).toEqual(
      expected
    );
    expect(ids(`\uFEFF${text}`)).toEqual(expected);
  });

  test('UTF-16, little and big endian', () => {
    const text = report('<?xml version="1.0" encoding="UTF-16"?>');
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
    expect(ids(le)).toEqual(expected);
    expect(ids(be)).toEqual(expected);
    expect(ids(Buffer.from(text, 'utf16le'))).toEqual(expected);
  });

  test('ISO-8859-1: names that differ in a non-ASCII letter stay different', () => {
    const bytes = Buffer.from(report('<?xml version="1.0" encoding="ISO-8859-1"?>'), 'latin1');
    expect(ids(bytes)).toEqual(expected);
    expect(ids(bytes).join('')).not.toContain('\uFFFD');
  });

  test('a Uint8Array works like a Buffer', () => {
    const bytes = new Uint8Array(Buffer.from(report('')));
    expect(ids(bytes)).toEqual(expected);
  });
});

describe('module surface', () => {
  test('normalizeMessage is the one from the message module', () => {
    expect(normalizeMessage).toBe(message.normalizeMessage);
  });

  test('records have exactly the documented properties', () => {
    for (const name of fs.readdirSync(FIXTURES)) {
      for (const record of fixture(name)) {
        const keys = Object.keys(record).sort();
        expect([
          ['failureType', 'id', 'message', 'outcome'],
          ['failureType', 'flaky', 'id', 'message', 'outcome'],
        ]).toContainEqual(keys);
        expect(['pass', 'fail', 'error', 'skipped']).toContain(record.outcome);
      }
    }
  });
});
