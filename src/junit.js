'use strict';

/**
 * JUnit XML report reader.
 *
 * The report is parsed into a tree by ./xml (a small dependency-free XML
 * reader) and the tree is walked here. Because the walk looks at elements, not
 * at text, nothing inside a CDATA section, a comment or an attribute value can
 * change an outcome, cut an element short or create a test.
 *
 * What is read:
 *
 *   - `<testsuites>` or `<testsuite>` as the root, with suites nested to any
 *     depth (PHPUnit, mocha);
 *   - every `<testcase>`, whose outcome comes from its direct children:
 *     `<failure>`, `<error>`, `<skipped>`, and the elements Maven Surefire
 *     writes when it re-runs failing tests (`<flakyFailure>`, `<flakyError>`,
 *     `<rerunFailure>`, `<rerunError>`);
 *   - `<error>` / `<failure>` directly inside a suite (a failed hook, fixture
 *     or collection step), and the `errors` / `failures` counters of a suite.
 *     Either one yields a failing record of its own when no test case accounts
 *     for it, so that a run in which something failed is never read as green.
 *
 * A document that is not well-formed XML, or whose root is not a JUnit
 * element, is rejected with a JunitError.
 */

const { parseXml, decodeXmlBytes, XmlError } = require('./xml');
const { normalizeMessage } = require('./message');

/** How much of a failure body is searched for the message line. */
const MAX_BODY_LENGTH = 64 * 1024;

/** Separator between the names of nested suites in a test id. */
const SUITE_SEPARATOR = ' > ';

/** `status` values of a `<testcase>`, in lower case, that mean the test did not run. */
const SKIPPED_STATUSES = new Set(['skipped', 'notrun', 'disabled', 'ignored']);

/** `message` attribute values that only repeat the outcome and say nothing about the cause. */
const GENERIC_MESSAGES = new Set(['failed', 'failure', 'fail', 'error', 'test failed']);

/**
 * Lines `go test` prints around the output of a test. gotestsum copies them
 * into the failure body, where the first one would otherwise be taken for the
 * message.
 */
const GO_FRAMING_RE = /^(?:=== (?:RUN|PAUSE|CONT|NAME)\b|--- (?:FAIL|PASS|SKIP)\b|(?:FAIL|PASS)$)/;

/** The report cannot be used: it is not well-formed XML or not a JUnit report. */
class JunitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JunitError';
  }
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A counter attribute (`errors="2"`) as a number; anything that is not a whole number is 0. */
function counter(value) {
  const text = trimmed(value);
  return /^\d{1,15}$/.test(text) ? Number(text) : 0;
}

function firstChild(element, ...names) {
  return element.children.find((child) => names.includes(child.name)) || null;
}

function nonBlankLines(text) {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * A test for lines that only name the test `testName`: exactly its name, or
 * `<class>::<name>` where the class is a single word (no white space; it may
 * be namespaced), optionally followed by a description of the test's data set
 * in parentheses that runs to the end of the line. A sentence that merely
 * mentions the test (`Error in K::t`, `K::t (mock) was not called`) is not a
 * heading.
 *
 * The class can itself contain `::<name>`, so the name can occur in a line
 * many times. Only one occurrence can be the heading's, and where it is
 * follows from the first white space of the line, so a line is looked at once,
 * whatever is in it.
 */
function headingTest(testName) {
  if (!testName) return () => false;
  const qualified = `::${testName}`;
  // The class has no white space in it: the first white space of a heading is
  // the first one of the name or, for a name without any, the one before the data.
  const spaceInName = qualified.search(/\s/);
  const beforeSpace = spaceInName === -1 ? qualified.length : spaceInName;

  return (line) => {
    if (line === testName) return true;
    const firstSpace = line.search(/\s/);

    // "<class>::<name>" and nothing else.
    const atEnd = line.length - qualified.length;
    if (atEnd > 0 && (firstSpace === -1 || firstSpace >= atEnd) && line.endsWith(qualified)) {
      return true;
    }

    // "<class>::<name> (<data>)".
    const at = firstSpace - beforeSpace;
    return (
      at > 0 &&
      line.endsWith(')') &&
      line.startsWith(qualified, at) &&
      line.startsWith(' (', at + qualified.length)
    );
  };
}

/**
 * The line that says why a test failed: the `message` attribute unless it is
 * empty or only repeats the outcome, otherwise the first line of the element
 * body that is neither test-runner framing nor the name of the test itself
 * (PHPUnit starts the body with `Class::test`, followed for a test with a data
 * provider by the data in parentheses, which the `name` attribute leaves out;
 * see headingTest for exactly what counts as such a heading).
 *
 * @param {object} element   the <failure> / <error> element
 * @param {string} [testName]  name of the test the element belongs to
 */
function failureMessage(element, testName) {
  const attributeLines = nonBlankLines(trimmed(element.attrs.message));
  const fromAttribute = attributeLines.length > 0 ? attributeLines[0] : '';
  if (fromAttribute && !GENERIC_MESSAGES.has(fromAttribute.toLowerCase())) return fromAttribute;

  const bodyLines = nonBlankLines(element.text.slice(0, MAX_BODY_LENGTH));
  const namesTest = headingTest(testName);
  const isHeading = (line) => GO_FRAMING_RE.test(line) || namesTest(line);
  return bodyLines.find((line) => !isHeading(line)) || bodyLines[0] || fromAttribute;
}

/** Message and type of a `<failure>` / `<error>` element, self-closing or not. */
function failureDetail(element, fallbackType, testName) {
  return {
    message: normalizeMessage(failureMessage(element, testName)),
    failureType: trimmed(element.attrs.type) || fallbackType,
  };
}

/**
 * Identity of a test: `<context>::<name>`. The context is the first of these
 * that is not empty: the `classname`, `class` and `suite` attributes of the
 * test case, the names of the enclosing suites, the `file` attribute of the
 * test case and that of the nearest enclosing suite that has one. Two tests
 * with the same name in different suites or files therefore get different ids.
 */
function testId(testcase, suite) {
  const { attrs } = testcase;
  const name = trimmed(attrs.name) || '(unnamed)';
  const context =
    trimmed(attrs.classname) ||
    trimmed(attrs.class) ||
    trimmed(attrs.suite) ||
    suite.label ||
    trimmed(attrs.file) ||
    suite.file;
  return context ? `${context}::${name}` : name;
}

function isSkipped(testcase) {
  return (
    firstChild(testcase, 'skipped') !== null ||
    SKIPPED_STATUSES.has(trimmed(testcase.attrs.status).toLowerCase())
  );
}

/**
 * One record for a `<testcase>`.
 *
 * A `<failure>` or `<error>` child decides first, whatever else is there. A
 * test that Surefire re-ran and that passed in the end has only
 * `<flakyFailure>` / `<flakyError>` children: it passed, and it is marked
 * `flaky` because the same code both failed and passed in this run. Re-run
 * elements without a final verdict (`<rerunFailure>` / `<rerunError>` alone)
 * are taken as a failure.
 */
function readTestcase(testcase, suite) {
  const id = testId(testcase, suite);
  const name = trimmed(testcase.attrs.name);

  const failure = firstChild(testcase, 'failure');
  if (failure) return { id, outcome: 'fail', ...failureDetail(failure, 'failure', name) };

  const error = firstChild(testcase, 'error');
  if (error) return { id, outcome: 'error', ...failureDetail(error, 'error', name) };

  const rerun = firstChild(testcase, 'rerunFailure', 'rerunError');
  if (rerun) {
    const isError = rerun.name === 'rerunError';
    return {
      id,
      outcome: isError ? 'error' : 'fail',
      ...failureDetail(rerun, isError ? 'error' : 'failure', name),
    };
  }

  if (isSkipped(testcase)) return { id, outcome: 'skipped', message: '', failureType: '' };

  const record = { id, outcome: 'pass', message: '', failureType: '' };
  if (firstChild(testcase, 'flakyFailure', 'flakyError')) record.flaky = true;
  return record;
}

/** A failing record for something a suite reports that no test case carries. */
function suiteRecord(suite, what, detail) {
  return { id: `${suite.label || '(suite)'}::(${what})`, outcome: 'error', ...detail };
}

/**
 * Walk a `<testsuite>` (or the `<testsuites>` root), appending its records to
 * `tests`. Returns the number of failing records found in it and below it.
 */
function readSuite(element, parent, tests) {
  const name = element.name === 'testsuite' ? trimmed(element.attrs.name) : '';
  const suite = {
    label: [parent.label, name].filter(Boolean).join(SUITE_SEPARATOR),
    file: trimmed(element.attrs.file) || parent.file,
  };

  let failing = 0;
  for (const child of element.children) {
    if (child.name === 'testcase') {
      const record = readTestcase(child, suite);
      if (record.outcome === 'fail' || record.outcome === 'error') failing += 1;
      tests.push(record);
    } else if (child.name === 'testsuite') {
      failing += readSuite(child, suite, tests);
    } else if (child.name === 'error' || child.name === 'failure') {
      failing += 1;
      tests.push(suiteRecord(suite, `suite ${child.name}`, failureDetail(child, child.name)));
    }
  }

  // The suite counts failures that none of its test cases shows: do not let
  // the run read as green.
  const declared = counter(element.attrs.errors) + counter(element.attrs.failures);
  if (declared > 0 && failing === 0) {
    failing = 1;
    tests.push(
      suiteRecord(suite, 'suite failures', {
        message: normalizeMessage(
          `the suite reports ${counter(element.attrs.failures)} failure(s) and ` +
            `${counter(element.attrs.errors)} error(s), but none of its test cases failed`
        ),
        failureType: 'suite',
      })
    );
  }
  return failing;
}

/**
 * Parse a JUnit XML report into test records.
 *
 * @param {string|Uint8Array} report  the report as text, or as the bytes of
 *   the file (decoded according to its byte order mark or XML declaration)
 * @returns {{ tests: Array<{
 *   id: string,
 *   outcome: 'pass'|'fail'|'error'|'skipped',
 *   message: string,
 *   failureType: string,
 *   flaky?: true
 * }> }}
 *   One record per `<testcase>`, in document order, plus one per failure that
 *   a suite reports outside its test cases. The same id can appear more than
 *   once; ./results merges them. `message` (normalized, see ./message) and
 *   `failureType` describe a failure and are empty otherwise; they are for the
 *   report only. `flaky` is present on a passing test that failed and was
 *   re-run successfully within this run.
 * @throws {JunitError} when the report is empty, not well-formed XML, or not a
 *   JUnit report
 */
function parseJunit(report) {
  let root;
  try {
    const text = typeof report === 'string' ? report : decodeXmlBytes(report);
    if (!/\S/.test(text)) throw new JunitError('the file is empty');
    root = parseXml(text);
  } catch (e) {
    if (e instanceof XmlError) throw new JunitError(`malformed XML: ${e.message}`);
    throw e;
  }
  if (root.name !== 'testsuites' && root.name !== 'testsuite') {
    throw new JunitError(
      `the root element is <${root.name.slice(0, 60)}>, expected <testsuites> or <testsuite>`
    );
  }

  const tests = [];
  readSuite(root, { label: '', file: '' }, tests);
  return { tests };
}

module.exports = { parseJunit, normalizeMessage, JunitError };
