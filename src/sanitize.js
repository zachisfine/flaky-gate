'use strict';

/**
 * Making text that did not come from the workflow author safe to show.
 *
 * Test ids and failure messages are written by the code under test
 * (parameterised test names, server responses in a failure message), and API
 * error messages by a server. Before any of it reaches the log, the step
 * summary or a PR comment it goes through the helpers here.
 */

/**
 * Characters that end a line or are invisible and change how text reads:
 * control characters (CR, LF, tab, escape, ...), the Unicode line and
 * paragraph separators, and the bidirectional controls: the marks (LRM, RLM,
 * ALM), the embeddings and overrides, and the isolates.
 */
const UNSAFE_CHARS_RE = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;

const ELLIPSIS = '…';

/** A line that the runner would read as a workflow command. */
const COMMAND_LINE_RE = /^(\s*)(::|##\[)/;

/**
 * `text` on one line: every run of line breaks, control characters and white
 * space becomes a single space, and the ends are trimmed.
 */
function singleLine(text) {
  return String(text ?? '')
    .replace(UNSAFE_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isHighSurrogate(unit) {
  return unit >= 0xd800 && unit <= 0xdbff;
}

/**
 * `text` cut to at most `max` UTF-16 units, the last of them an ellipsis when
 * something was cut. Never ends in half of a surrogate pair.
 */
function truncate(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  if (max <= 0) return '';
  let end = max - ELLIPSIS.length;
  if (end > 0 && isHighSurrogate(value.charCodeAt(end - 1))) end -= 1;
  return value.slice(0, end) + ELLIPSIS;
}

/**
 * One value for a one-line log message: on a single line, so that nothing in
 * it can start a line of its own, and of bounded length.
 */
function logValue(text, max = 300) {
  return truncate(singleLine(text), max);
}

/**
 * Text of several lines for the log. The runner reads a line that starts with
 * `::` or `##[` as a workflow command (`::error::`, `::add-mask::`,
 * `::stop-commands::`, ...), so such a line is written with a space inside the
 * marker. Line breaks are normalised to LF and other control characters
 * removed.
 */
function logSafe(text) {
  return String(text ?? '')
    .split(/\r\n|\r|\n|\u2028|\u2029/)
    .map((line) =>
      line
        .replace(UNSAFE_CHARS_RE, ' ')
        .replace(COMMAND_LINE_RE, (_, indent, marker) =>
          marker === '::' ? `${indent}: :` : `${indent}# #[`
        )
    )
    .join('\n');
}

module.exports = { singleLine, truncate, logValue, logSafe };
