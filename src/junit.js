'use strict';

/**
 * JUnit XML report parser — dependency-free. Node (the action runs on
 * Node 24) has no built-in DOMParser, so we use a small regex-based parser
 * for the xunit schema we care about.
 *
 * Handles the standard <testsuite>/<testsuites> with <testcase> children
 * including <failure>, <error>, and <skipped> elements.
 */

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

function normalizeMessage(msg) {
  return (msg || '')
    .replace(/\d+(\.\d+)?\s?(ms|s|MB|KB|GB)/g, '<N>')
    .replace(/0x[0-9a-fA-F]+/g, '<ADDR>')
    .replace(/\/tmp\/[^\s"'<>]+/g, '<TMP>')
    .replace(/"[^"]*"/g, '"<STR>"')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?/g, '<TS>')
    .replace(/\d+/g, '<NUM>')
    .trim()
    .slice(0, 200);
}

/**
 * Parse JUnit XML text into normalized test records.
 * Returns { tests: Array<{id, outcome, message, failureType}> }, one record per
 * <testcase> element (the same id can appear more than once).
 * Outcome: 'pass' | 'fail' | 'error' | 'skipped'
 * `message` and `failureType` describe a failure for the report only; no
 * decision depends on them.
 */
function parseJunit(xmlText) {
  const tests = [];

  // Match each <testcase ...>...</testcase> or self-closing <testcase .../>
  const testCaseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let match;

  while ((match = testCaseRe.exec(xmlText)) !== null) {
    const attrsStr = match[1];
    const body = match[2] || '';

    const attrs = parseAttributes(attrsStr);
    const name = attrs.name || '(unnamed)';
    const classname = attrs.classname || attrs['class'] || attrs.suite || '';
    const id = classname ? `${classname}::${name}` : name;

    let outcome = 'pass';
    let message = '';
    let failureType = '';

    if (/<skipped\b/.test(body) || attrs.status === 'skipped') {
      outcome = 'skipped';
    } else if (/<failure\b/.test(body)) {
      outcome = 'fail';
      const m = body.match(/<failure\b([^>]*)>([\s\S]*?)(?:<\/failure>|\/>)/);
      if (m) {
        message = normalizeMessage(
          decodeEntities((m[2] || '').split('\n').find((l) => l.trim()) || '')
        );
        failureType = parseAttributes(m[1]).type || 'failure';
      }
    } else if (/<error\b/.test(body)) {
      outcome = 'error';
      const m = body.match(/<error\b([^>]*)>([\s\S]*?)(?:<\/error>|\/>)/);
      if (m) {
        message = normalizeMessage(
          decodeEntities((m[2] || '').split('\n').find((l) => l.trim()) || '')
        );
        failureType = parseAttributes(m[1]).type || 'error';
      }
    }

    tests.push({ id, outcome, message, failureType });
  }

  return { tests };
}

function parseAttributes(str) {
  const attrs = {};
  const re = /(\w[\w.-]*)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    attrs[m[1]] = decodeEntities(m[2]);
  }
  return attrs;
}

module.exports = { parseJunit, normalizeMessage };
