'use strict';

/**
 * A small XML reader for test reports. Node has no built-in XML parser, and the
 * part of XML that JUnit-style reports use is small enough to read directly:
 *
 *   - elements with single- or double-quoted attributes, self-closing or not,
 *   - character data and CDATA sections,
 *   - comments, processing instructions and a DOCTYPE, which are skipped,
 *   - the five predefined entities and decimal / hexadecimal character
 *     references,
 *   - a leading byte order mark.
 *
 * The reader makes one pass over the text. Every construct is consumed once and
 * an unterminated one ends the parse with an error, so the running time is
 * linear in the size of the input whatever it contains.
 *
 * It checks well-formedness as far as the structure goes (one root element,
 * balanced and properly nested tags, quoted attribute values, terminated
 * comments and CDATA sections) and throws an XmlError otherwise. It is
 * deliberately lenient about details that do not affect the structure: names
 * are not validated, DTD-defined entities are left as written, and a character
 * XML does not allow is replaced by U+FFFD instead of being rejected.
 */

/** Deepest element nesting accepted; real reports nest a handful of levels. */
const MAX_DEPTH = 200;

const REPLACEMENT = '\uFFFD';

const NAMED_ENTITIES = Object.freeze({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" });

/**
 * Characters XML 1.0 does not allow in a document: C0 controls other than tab,
 * line feed and carriage return, U+FFFE, U+FFFF and (with the `u` flag, which
 * reads a well-formed pair as one character) unpaired surrogates.
 */
const INVALID_CHARS = '\\0-\\x08\\x0B\\x0C\\x0E-\\x1F\\uD800-\\uDFFF\\uFFFE\\uFFFF';
const INVALID_CHAR_RE = new RegExp(`[${INVALID_CHARS}]`, 'gu');

/** One reference, or one character that is not allowed. Each match is decided in a single pass. */
const REFERENCE_RE = new RegExp(
  `&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|(lt|gt|amp|quot|apos));|[${INVALID_CHARS}]`,
  'gu'
);

/**
 * A malformed document. When the position is known, `message` ends with the
 * line and column of the problem.
 */
class XmlError extends Error {
  constructor(message, text, offset) {
    const position = text === undefined ? null : locate(text, offset);
    super(position ? `${message} (line ${position.line}, column ${position.column})` : message);
    this.name = 'XmlError';
    this.line = position ? position.line : null;
    this.column = position ? position.column : null;
  }
}

/** Longest name quoted in an error message; the rest of a longer one is cut. */
const MAX_SHOWN_NAME = 60;

/** A tag or attribute name from the document, shortened for an error message. */
function shown(name) {
  return name.length > MAX_SHOWN_NAME ? `${name.slice(0, MAX_SHOWN_NAME)}...` : name;
}

/** 1-based line and column of `offset`. Only computed when an error is raised. */
function locate(text, offset) {
  let line = 1;
  let lineStart = 0;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) {
    line += 1;
    lineStart = i + 1;
  }
  return { line, column: offset - lineStart + 1 };
}

function isValidCodePoint(code) {
  if (code === 0x9 || code === 0xa || code === 0xd) return true;
  if (code >= 0x20 && code <= 0xd7ff) return true;
  if (code >= 0xe000 && code <= 0xfffd) return true;
  return code >= 0x10000 && code <= 0x10ffff;
}

/**
 * Decode character data or an attribute value: predefined entities and numeric
 * character references are replaced, exactly once (`&amp;lt;` becomes `&lt;`).
 * A reference to a character XML does not allow (`&#0;`, a surrogate, a value
 * past U+10FFFF) and a raw character of that kind become U+FFFD. Anything else
 * that starts with `&` is left as written.
 */
function decodeText(raw) {
  if (raw === '') return raw;
  return raw.replace(REFERENCE_RE, (match, decimal, hex, named) => {
    if (named) return NAMED_ENTITIES[named];
    if (decimal === undefined && hex === undefined) return REPLACEMENT;
    // An absurdly long digit run parses to Infinity, which is not a valid code point.
    const code = decimal !== undefined ? parseInt(decimal, 10) : parseInt(hex, 16);
    return isValidCodePoint(code) ? String.fromCodePoint(code) : REPLACEMENT;
  });
}

/** CDATA content is literal text: nothing is decoded, only invalid characters are replaced. */
function cleanLiteral(raw) {
  return raw.replace(INVALID_CHAR_RE, REPLACEMENT);
}

/**
 * Attribute values: a literal tab or line break counts as a space (XML
 * attribute-value normalization); one written as a character reference is kept.
 */
function decodeAttribute(raw) {
  return decodeText(raw.replace(/[\t\n\r]/g, ' '));
}

const TAB = 0x9;
const LF = 0xa;
const CR = 0xd;
const SPACE = 0x20;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const SLASH = 0x2f;
const LESS_THAN = 0x3c;
const EQUALS = 0x3d;
const GREATER_THAN = 0x3e;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const BOM = 0xfeff;

function isSpace(code) {
  return code === SPACE || code === TAB || code === LF || code === CR;
}

function isQuote(code) {
  return code === DOUBLE_QUOTE || code === SINGLE_QUOTE;
}

/** Characters that end a tag or attribute name. */
function endsName(code) {
  return (
    isSpace(code) ||
    isQuote(code) ||
    code === SLASH ||
    code === GREATER_THAN ||
    code === EQUALS ||
    code === LESS_THAN
  );
}

function skipSpaces(text, from) {
  let i = from;
  while (i < text.length && isSpace(text.charCodeAt(i))) i += 1;
  return i;
}

function nameEnd(text, from) {
  let i = from;
  while (i < text.length && !endsName(text.charCodeAt(i))) i += 1;
  return i;
}

/** Index just past the construct that starts at `start` and ends with `terminator`. */
function skipPast(text, start, from, terminator, what) {
  const end = text.indexOf(terminator, from);
  if (end === -1) throw new XmlError(`Unterminated ${what}`, text, start);
  return end + terminator.length;
}

/**
 * Index just past a `<!DOCTYPE ...>` (or any other `<!...>` declaration): the
 * first `>` that is outside quotes and outside an internal subset in brackets.
 */
function skipDeclaration(text, start) {
  let depth = 0;
  for (let i = start + 2; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isQuote(code)) {
      const close = text.indexOf(text[i], i + 1);
      if (close === -1) break;
      i = close;
    } else if (code === OPEN_BRACKET) depth += 1;
    else if (code === CLOSE_BRACKET) depth -= 1;
    else if (code === GREATER_THAN && depth <= 0) return i + 1;
  }
  throw new XmlError('Unterminated declaration', text, start);
}

/**
 * Read the start tag at `start` (which points at its `<`).
 * @returns {{ element: object, selfClosing: boolean, next: number }}
 */
function readStartTag(text, start) {
  const nameStop = nameEnd(text, start + 1);
  const name = text.slice(start + 1, nameStop);
  if (name === '') {
    throw new XmlError('Unexpected "<" (it must be written as &lt; in text)', text, start);
  }

  const attrs = Object.create(null);
  let i = nameStop;
  for (;;) {
    i = skipSpaces(text, i);
    if (i >= text.length) throw new XmlError(`Unterminated <${shown(name)}> tag`, text, start);

    const code = text.charCodeAt(i);
    if (code === GREATER_THAN) {
      return { element: newElement(name, attrs, start), selfClosing: false, next: i + 1 };
    }
    if (code === SLASH) {
      if (text.charCodeAt(i + 1) !== GREATER_THAN) {
        throw new XmlError(`Expected ">" after "/" in the <${shown(name)}> tag`, text, i);
      }
      return { element: newElement(name, attrs, start), selfClosing: true, next: i + 2 };
    }

    const attrStop = nameEnd(text, i);
    const attrName = text.slice(i, attrStop);
    if (attrName === '') throw new XmlError(`Malformed <${shown(name)}> tag`, text, i);

    i = skipSpaces(text, attrStop);
    // The input ends inside the tag: say so, the attribute is not the problem.
    if (i >= text.length) throw new XmlError(`Unterminated <${shown(name)}> tag`, text, start);
    if (text.charCodeAt(i) !== EQUALS) {
      throw new XmlError(
        `Attribute "${shown(attrName)}" of <${shown(name)}> has no value`,
        text,
        attrStop
      );
    }
    i = skipSpaces(text, i + 1);
    if (i >= text.length) throw new XmlError(`Unterminated <${shown(name)}> tag`, text, start);
    if (!isQuote(text.charCodeAt(i))) {
      throw new XmlError(
        `The value of attribute "${shown(attrName)}" of <${shown(name)}> is not quoted`,
        text,
        i
      );
    }
    const close = text.indexOf(text[i], i + 1);
    if (close === -1) {
      throw new XmlError(
        `Unterminated value of attribute "${shown(attrName)}" of <${shown(name)}>`,
        text,
        i
      );
    }
    if (attrName in attrs) {
      throw new XmlError(
        `Attribute "${shown(attrName)}" appears twice in the <${shown(name)}> tag`,
        text,
        start
      );
    }
    attrs[attrName] = decodeAttribute(text.slice(i + 1, close));
    i = close + 1;
  }
}

function newElement(name, attrs, offset) {
  return { name, attrs, children: [], text: '', offset };
}

/**
 * Parse an XML document into a tree.
 *
 * @param {string} text  the document; a leading byte order mark is ignored
 * @param {{ maxDepth?: number }} [options]
 * @returns {{ name: string, attrs: Object<string, string>, children: object[], text: string }}
 *   the root element. `attrs` has no prototype, `children` holds the child
 *   elements in document order and `text` is the element's own character data
 *   (text and CDATA directly inside it, decoded), without that of its children.
 * @throws {XmlError} when the document is not well-formed
 */
function parseXml(text, { maxDepth = MAX_DEPTH } = {}) {
  if (typeof text !== 'string') throw new TypeError('parseXml expects a string');

  const stack = [];
  let root = null;
  let pos = text.charCodeAt(0) === BOM ? 1 : 0;

  const current = () => stack[stack.length - 1];

  while (pos < text.length) {
    const lt = text.indexOf('<', pos);
    const textEnd = lt === -1 ? text.length : lt;

    if (textEnd > pos) {
      const raw = text.slice(pos, textEnd);
      if (stack.length > 0) current().text += decodeText(raw);
      else if (/\S/.test(raw)) {
        throw new XmlError(
          root
            ? 'Unexpected text after the root element'
            : 'Unexpected text before the root element',
          text,
          pos + raw.search(/\S/)
        );
      }
    }
    if (lt === -1) break;

    if (text.startsWith('<!--', lt)) {
      pos = skipPast(text, lt, lt + 4, '-->', 'comment');
    } else if (text.startsWith('<![CDATA[', lt)) {
      if (stack.length === 0) {
        throw new XmlError('CDATA section outside the root element', text, lt);
      }
      pos = skipPast(text, lt, lt + 9, ']]>', 'CDATA section');
      current().text += cleanLiteral(text.slice(lt + 9, pos - 3));
    } else if (text.startsWith('<?', lt)) {
      pos = skipPast(text, lt, lt + 2, '?>', 'processing instruction');
    } else if (text.startsWith('<!', lt)) {
      pos = skipDeclaration(text, lt);
    } else if (text.charCodeAt(lt + 1) === SLASH) {
      const gt = text.indexOf('>', lt + 2);
      if (gt === -1) throw new XmlError('Unterminated end tag', text, lt);
      const name = text.slice(lt + 2, gt).trim();
      const open = current();
      if (!open) throw new XmlError(`Unexpected </${shown(name)}>: no element is open`, text, lt);
      if (open.name !== name) {
        const opened = locate(text, open.offset);
        throw new XmlError(
          `Unexpected </${shown(name)}>: <${shown(open.name)}> (opened at line ${opened.line}) is not closed`,
          text,
          lt
        );
      }
      stack.pop();
      pos = gt + 1;
    } else {
      const { element, selfClosing, next } = readStartTag(text, lt);
      if (stack.length > 0) current().children.push(element);
      else if (root) throw new XmlError('More than one root element', text, lt);
      else root = element;

      if (!selfClosing) {
        if (stack.length >= maxDepth) {
          throw new XmlError(`Elements are nested more than ${maxDepth} levels deep`, text, lt);
        }
        stack.push(element);
      }
      pos = next;
    }
  }

  if (stack.length > 0) {
    const open = current();
    const opened = locate(text, open.offset);
    throw new XmlError(
      `Unexpected end of file: <${shown(open.name)}> (opened at line ${opened.line}) is not closed`,
      text,
      text.length
    );
  }
  if (!root) throw new XmlError('No root element', text, text.length);
  return root;
}

// --- Bytes to text -----------------------------------------------------------

/** How much of the file is searched for the XML declaration. */
const DECLARATION_BYTES = 256;

function startsWithBytes(bytes, prefix) {
  return prefix.every((byte, i) => bytes[i] === byte);
}

/**
 * The encoding of an XML file: from its byte order mark, else from the shape
 * of its first characters (UTF-16 without a mark), else from the `encoding`
 * of the XML declaration, else UTF-8.
 */
function detectEncoding(bytes) {
  if (startsWithBytes(bytes, [0xef, 0xbb, 0xbf])) return 'utf-8';
  if (startsWithBytes(bytes, [0xff, 0xfe])) return 'utf-16le';
  if (startsWithBytes(bytes, [0xfe, 0xff])) return 'utf-16be';
  if (startsWithBytes(bytes, [LESS_THAN, 0x00])) return 'utf-16le';
  if (startsWithBytes(bytes, [0x00, LESS_THAN])) return 'utf-16be';

  const head = Buffer.from(bytes.subarray(0, DECLARATION_BYTES)).toString('latin1');
  const declared = /^\s*<\?xml\s[^>]*?\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(head);
  const label = declared ? (declared[1] || declared[2] || '').trim().toLowerCase() : '';
  // The bytes are not UTF-16 (checked above), whatever the declaration says.
  return label === '' || label.startsWith('utf-16') ? 'utf-8' : label;
}

/**
 * Decode the bytes of an XML file. Bytes that are not valid in the encoding
 * become U+FFFD; the byte order mark, if any, is removed.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 * @throws {XmlError} when the file declares an encoding this runtime does not know
 */
function decodeXmlBytes(bytes) {
  const encoding = detectEncoding(bytes);
  let decoder;
  try {
    decoder = new TextDecoder(encoding);
  } catch {
    throw new XmlError(`Unsupported encoding "${shown(encoding)}" in the XML declaration`);
  }
  return decoder.decode(bytes);
}

module.exports = {
  MAX_DEPTH,
  XmlError,
  parseXml,
  decodeText,
  decodeXmlBytes,
  detectEncoding,
};
