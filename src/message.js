'use strict';

/**
 * Failure message normalization.
 *
 * A failure message is shown in the report. To make the same failure read the
 * same from run to run, the parts that usually change between runs
 * (timestamps, ids, addresses, temporary paths, quoted values, durations,
 * numbers) are replaced by placeholders and the result is cut to a fixed
 * length.
 *
 * The input comes from test output, so its size is not trusted: only the first
 * MAX_INPUT_LENGTH characters are looked at, and that cut is made before any
 * pattern runs.
 */

/** Characters of the raw message that are examined. */
const MAX_INPUT_LENGTH = 2000;

/** Longest message returned. */
const MAX_MESSAGE_LENGTH = 200;

const TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;

const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;

const ADDRESS_RE = /\b0[xX][0-9a-fA-F]+\b/g;

/** A run of characters that can make up a path. */
const PATH_TOKEN_RE = /[^\s"'`<>()[\]{},;=|]+/g;

/** Directory names that mark a path as temporary, compared in lower case. */
const TEMP_SEGMENTS = new Set(['tmp', 'temp', '_temp', 'tmpdir']);

const DOUBLE_QUOTED_RE = /"[^"]*"/g;
/** Not an apostrophe inside a word (don't, it's) and not a possessive (tests'). */
const SINGLE_QUOTED_RE = /(?<![\p{L}\p{N}_])'[^']*'(?![\p{L}\p{N}_])/gu;
const BACKTICK_QUOTED_RE = /`[^`]*`/g;

/** A number followed by a unit of time or size, as a whole word. */
const QUANTITY_RE =
  /(?<![\w.])\d+(?:\.\d+)?\s?(?:ns|us|µs|μs|ms|s|secs?|seconds?|mins?|minutes?|hours?|[kKMGT]i?[bB]|bytes?)\b/g;

/** Runs of hexadecimal digits, possibly joined by hyphens (ids, hashes). */
const HEX_GROUPS_RE = /\b[0-9a-fA-F]+(?:-[0-9a-fA-F]+)*\b/g;

/** Shortest run of hexadecimal digits taken for an id or a hash. */
const MIN_HEX_LENGTH = 7;

const NUMBER_RE = /\d+(?:\.\d+)*/g;

/** Every placeholder as it is written into a message, the quoted ones with their quotes. */
const PLACEHOLDER_RE = /"<STR>"|'<STR>'|`<STR>`|<(?:TS|UUID|ADDR|TMP|N|HEX|NUM)>/g;

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

/** The first `max` UTF-16 units of `text`, without ending in half of a surrogate pair. */
function cut(text, max) {
  if (text.length <= max) return text;
  const end = isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}

/**
 * True for a path below a temporary directory: /tmp, /var/tmp, the macOS
 * /var/folders tree, a Windows `Temp` directory, the runner's `_temp`.
 */
function isTempPath(token) {
  if (!/[\\/]/.test(token) || token.includes('://')) return false;
  const segments = token.toLowerCase().split(/[\\/]+/);
  return segments.some(
    (segment, i) =>
      TEMP_SEGMENTS.has(segment) || (segment === 'var' && segments[i + 1] === 'folders')
  );
}

function replaceTempPaths(text) {
  return text.replace(PATH_TOKEN_RE, (token) => {
    // Punctuation that ends a sentence is not part of the path.
    const trailing = /[.:!?]+$/.exec(token);
    const body = trailing ? token.slice(0, trailing.index) : token;
    return isTempPath(body) ? `<TMP>${trailing ? trailing[0] : ''}` : token;
  });
}

/** An id or a hash: a long run of hexadecimal digits with both digits and letters in it. */
function looksLikeHexId(group) {
  return group.length >= MIN_HEX_LENGTH && /\d/.test(group) && /[a-fA-F]/.test(group);
}

/**
 * Where to cut `text` so that at most `max` characters are left and no
 * placeholder is cut in two: `max`, or the start of the placeholder that
 * reaches across it.
 */
function cutPoint(text, max) {
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    if (match.index >= max) break;
    if (match.index + match[0].length > max) return match.index;
  }
  return max;
}

function replaceHexIds(text) {
  return text.replace(HEX_GROUPS_RE, (match) =>
    match.split('-').some(looksLikeHexId) ? '<HEX>' : match
  );
}

/**
 * Normalize a failure message.
 *
 * The rules run in this order, so that an earlier, more specific one sees its
 * text before a later one can take it apart:
 *
 *   1. white space is collapsed,
 *   2. timestamps                       -> <TS>
 *   3. UUIDs                            -> <UUID>
 *   4. 0x... addresses                  -> <ADDR>
 *   5. paths in a temporary directory   -> <TMP>
 *   6. quoted values                    -> "<STR>", '<STR>', `<STR>`
 *   7. durations and sizes (5 ms, 2 GB) -> <N>
 *   8. hex ids and hashes               -> <HEX>
 *   9. remaining numbers                -> <NUM>
 *
 * and the result is cut to MAX_MESSAGE_LENGTH characters, never in the middle
 * of a placeholder (a quoted one includes its quotes) or of a surrogate pair,
 * and without trailing white space.
 *
 * @param {unknown} message
 * @returns {string}
 */
function normalizeMessage(message) {
  if (message === null || message === undefined) return '';
  const bounded = cut(String(message), MAX_INPUT_LENGTH);

  let text = bounded.replace(/\s+/g, ' ').trim();
  text = text.replace(TIMESTAMP_RE, '<TS>');
  text = text.replace(UUID_RE, '<UUID>');
  text = text.replace(ADDRESS_RE, '<ADDR>');
  text = replaceTempPaths(text);
  text = text.replace(DOUBLE_QUOTED_RE, '"<STR>"');
  text = text.replace(SINGLE_QUOTED_RE, "'<STR>'");
  text = text.replace(BACKTICK_QUOTED_RE, '`<STR>`');
  text = text.replace(QUANTITY_RE, '<N>');
  text = replaceHexIds(text);
  text = text.replace(NUMBER_RE, '<NUM>');

  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  // A placeholder that does not fit is left out as a whole.
  return cut(text, cutPoint(text, MAX_MESSAGE_LENGTH)).trimEnd();
}

module.exports = { normalizeMessage, MAX_INPUT_LENGTH, MAX_MESSAGE_LENGTH };
