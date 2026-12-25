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

/**
 * The two markers of a workflow command. The runner reads a line as a command
 * when, leading white space aside, it starts with `::`, and also when it has
 * the older `##[` anywhere in it.
 */
const COMMAND_LINE_START_RE = /^(\s*)::/;
const LEGACY_COMMAND_RE = /##\[/g;

/** `line` with a space inside every `##[`, so that none is left to be found. */
function defuseLegacyCommands(line) {
  return line.replace(LEGACY_COMMAND_RE, '# #[');
}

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
 * it can start a line of its own, without a `##[` (which the runner would
 * take for a workflow command wherever it is in the line), and of bounded
 * length.
 */
function logValue(text, max = 300) {
  return truncate(defuseLegacyCommands(singleLine(text)), max);
}

/**
 * Text of several lines for the log. The runner reads a line that starts with
 * `::`, or that has `##[` anywhere in it, as a workflow command (`::error::`,
 * `::add-mask::`, `::stop-commands::`, `##[error]`, ...), so a `::` at the
 * start of a line and every `##[` are written with a space inside the marker.
 * Line breaks are normalised to LF; every other control character and every
 * bidirectional control becomes a space.
 */
function logSafe(text) {
  return String(text ?? '')
    .split(/\r\n|\r|\n|\u2028|\u2029/)
    .map((line) =>
      defuseLegacyCommands(line.replace(UNSAFE_CHARS_RE, ' ')).replace(
        COMMAND_LINE_START_RE,
        (_, indent) => `${indent}: :`
      )
    )
    .join('\n');
}

module.exports = { singleLine, truncate, logValue, logSafe };
