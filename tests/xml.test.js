'use strict';

const {
  MAX_DEPTH,
  XmlError,
  parseXml,
  decodeText,
  decodeXmlBytes,
  detectEncoding,
} = require('../src/xml');

/** Element names of the direct children. */
const names = (element) => element.children.map((child) => child.name);

describe('parseXml', () => {
  test('returns the root element with attributes, children and text', () => {
    const root = parseXml('<a x="1" y=\'2\'><b/>hello <c>inner</c>world</a>');
    expect(root.name).toBe('a');
    expect({ ...root.attrs }).toEqual({ x: '1', y: '2' });
    expect(names(root)).toEqual(['b', 'c']);
    expect(root.text).toBe('hello world');
    expect(root.children[1].text).toBe('inner');
    expect(root.children[0].children).toEqual([]);
  });

  test('reads single-quoted attribute values, with double quotes inside them', () => {
    const root = parseXml(`<a name='say "hi"' other="it's"/>`);
    expect(root.attrs.name).toBe('say "hi"');
    expect(root.attrs.other).toBe("it's");
  });

  test('a ">" inside an attribute value does not end the tag', () => {
    const root = parseXml('<a name="x > y" n=\'a/>b\'><b/></a>');
    expect(root.attrs.name).toBe('x > y');
    expect(root.attrs.n).toBe('a/>b');
    expect(names(root)).toEqual(['b']);
  });

  test('allows white space around "=" and before the end of a tag', () => {
    const root = parseXml('<a\n  x = "1"\n  y\t=\t"2"\n ><b  /></a >');
    expect({ ...root.attrs }).toEqual({ x: '1', y: '2' });
    expect(names(root)).toEqual(['b']);
  });

  test('attribute names cannot reach Object.prototype', () => {
    const root = parseXml('<a __proto__="x" constructor="y"/>');
    expect(Object.getPrototypeOf(root.attrs)).toBeNull();
    expect(root.attrs.constructor).toBe('y');
    expect(root.attrs.toString).toBeUndefined();
  });

  test('skips the declaration, comments, processing instructions and the doctype', () => {
    const root = parseXml(
      '\uFEFF<?xml version="1.0"?>\n<!DOCTYPE a [ <!ELEMENT a ANY> ]>\n<!-- <x> -->\n' +
        '<a><!-- <b/> --><?pi <c/> ?><d/></a>\n<!-- after -->\n'
    );
    expect(root.name).toBe('a');
    expect(names(root)).toEqual(['d']);
    expect(root.text).toBe('');
  });

  test('a ">" inside a quoted literal of the doctype does not end it', () => {
    expect(parseXml('<!DOCTYPE testsuite SYSTEM "a>b"><testsuite/>').name).toBe('testsuite');
    expect(parseXml('<!DOCTYPE a PUBLIC \'-//x>//y\' "z>.dtd"><a><b/></a>').children).toHaveLength(
      1
    );
    // Brackets inside a literal are not an internal subset either.
    expect(parseXml('<!DOCTYPE a SYSTEM "x[y"><a/>').name).toBe('a');
    const root = parseXml('<!DOCTYPE a [ <!ENTITY e "]>"> ]><a>text</a>');
    expect(root.name).toBe('a');
    expect(root.text).toBe('text');
  });

  test('a doctype whose quoted literal never ends is unterminated', () => {
    expect(() => parseXml('<!DOCTYPE testsuite SYSTEM "a><testsuite/>')).toThrow(
      new XmlError('Unterminated declaration (line 1, column 1)')
    );
    expect(() => parseXml("<?xml version='1.0'?>\n<!DOCTYPE a SYSTEM 'x><a/>")).toThrow(
      new XmlError('Unterminated declaration (line 2, column 1)')
    );
  });

  test('characters XML does not allow are replaced inside CDATA', () => {
    const root = parseXml('<failure><![CDATA[a\u0000b\uFFFFc\u0008\uD800d &#0; \t\n]]></failure>');
    expect(root.text).toBe('a\uFFFDb\uFFFDc\uFFFD\uFFFDd &#0; \t\n');
    expect(root.text.isWellFormed()).toBe(true);
    // A well-formed pair is one character and is kept.
    expect(parseXml('<a><![CDATA[\u{1F600}]]></a>').text).toBe('\u{1F600}');
  });

  test('characters XML does not allow are replaced in text and attribute values', () => {
    const root = parseXml('<a v="x\u0000y">p\u0001q\uFFFEr</a>');
    expect(root.attrs.v).toBe('x\uFFFDy');
    expect(root.text).toBe('p\uFFFDq\uFFFDr');
  });

  test('CDATA is opaque text: no markup, no entity decoding', () => {
    const root = parseXml('<a>x<![CDATA[<b attr="1"> &amp; </a> ]] > ]]>y</a>');
    expect(root.children).toEqual([]);
    expect(root.text).toBe('x<b attr="1"> &amp; </a> ]] > y');
  });

  test('decodes entities in text and attribute values exactly once', () => {
    const root = parseXml('<a v="&lt;&amp;lt;&#x41;&#66;&quot;&apos;">&amp;amp; &gt;</a>');
    expect(root.attrs.v).toBe('<&lt;AB"\'');
    expect(root.text).toBe('&amp; >');
  });

  test('literal tabs and line breaks in an attribute value become spaces', () => {
    expect(parseXml('<a v="x\ty\nz"/>').attrs.v).toBe('x y z');
    expect(parseXml('<a v="x&#x9;y&#10;z"/>').attrs.v).toBe('x\ty\nz');
  });

  test('records where each element starts', () => {
    const text = '<a>\n  <b/>\n</a>';
    const root = parseXml(text);
    expect(root.offset).toBe(0);
    expect(root.children[0].offset).toBe(text.indexOf('<b'));
  });

  describe('malformed input', () => {
    const cases = [
      ['', /No root element/],
      ['   \n ', /No root element/],
      ['<!-- only a comment -->', /No root element/],
      ['{"json":true}', /Unexpected text before the root element/],
      ['plain text', /Unexpected text before the root element/],
      ['<a/>trailing', /Unexpected text after the root element/],
      ['<a/><b/>', /More than one root element/],
      ['<![CDATA[x]]><a/>', /CDATA section outside the root element/],
      ['<a><b></a>', /Unexpected <\/a>: <b> \(opened at line 1\) is not closed/],
      ['<a></b>', /Unexpected <\/b>/],
      ['</a>', /Unexpected <\/a>/],
      ['<a><b>', /Unexpected end of file: <b> \(opened at line 1\) is not closed/],
      ['<a>\n<b>x', /Unexpected end of file: <b> \(opened at line 2\) is not closed/],
      ['<a', /Unterminated/],
      ['<a x="1', /Unterminated value of attribute "x" of <a>/],
      ['<a x', /Unterminated <a> tag/],
      ['<a x=', /Unterminated <a> tag/],
      ['<a x="1" ', /Unterminated <a> tag/],
      ['<a x=\'1"/>', /Unterminated/],
      ['<a><!-- never closed </a>', /Unterminated comment/],
      ['<a><![CDATA[ never closed </a>', /Unterminated CDATA/],
      ['<a><?pi never closed </a>', /Unterminated/],
      ['<!DOCTYPE a [ <a/>', /Unterminated/],
      ['<a></a', /Unterminated/],
      ['<a x></a>', /Attribute "x" of <a> has no value/],
      ['<a x=1></a>', /The value of attribute "x" of <a> is not quoted/],
      ['<a x="1" x="2"/>', /Attribute "x" appears twice in the <a> tag/],
      ['<a>1 < 2</a>', /Unexpected "<" \(it must be written as &lt; in text\)/],
      ['<a><></a>', /Unexpected "<"/],
      ['<a /x></a>', /^Expected ">" after "\/" in the <a> tag \(line 1, column 4\)$/],
      ['<a x="1"/', /^Expected ">" after "\/" in the <a> tag \(line 1, column 9\)$/],
    ];

    test.each(cases)('%j is rejected', (text, pattern) => {
      let error;
      try {
        parseXml(text);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(XmlError);
      expect(error.message).toMatch(pattern);
    });

    test.each([
      ['junk<a/>', 'before', 1, 1],
      ['  junk<a/>', 'before', 1, 3],
      ['\n\n  junk<a/>', 'before', 3, 3],
      ['\r\n\t junk <a/>', 'before', 2, 3],
      ['<!-- c -->\n   junk<a/>', 'before', 2, 4],
      ['<a/>junk', 'after', 1, 5],
      ['<a/>  junk', 'after', 1, 7],
      ['<a/>\n\n  junk', 'after', 3, 3],
      ['<a>\n</a>\n\n\tjunk\n', 'after', 4, 2],
      ['<a/>\n<!-- c -->\n    junk', 'after', 3, 5],
    ])('stray text in %j is reported where it starts', (text, where, line, column) => {
      expect(() => parseXml(text)).toThrow(
        new XmlError(`Unexpected text ${where} the root element (line ${line}, column ${column})`)
      );
    });

    test('the message says where the problem is', () => {
      expect(() => parseXml('<a>\n  <b>\n</a>')).toThrow(/\(line 3, column 1\)$/);
      expect(() => parseXml('<a>\n  <b x=1/>\n</a>')).toThrow(/\(line 2, column \d+\)$/);
    });

    test('a very long name is shortened in the message', () => {
      const long = 'n'.repeat(5000);
      let message = '';
      try {
        parseXml(`<a></${long}>`);
      } catch (e) {
        message = e.message;
      }
      expect(message).toMatch(/Unexpected <\/n+/);
      expect(message.length).toBeLessThan(300);
    });

    test('nesting deeper than the limit is rejected instead of overflowing the stack', () => {
      const deep = (n) => '<a>'.repeat(n) + '</a>'.repeat(n);
      expect(parseXml(deep(MAX_DEPTH)).name).toBe('a');
      expect(() => parseXml(deep(MAX_DEPTH + 1))).toThrow(
        new RegExp(`nested more than ${MAX_DEPTH} levels deep`)
      );
      expect(() => parseXml('<a>'.repeat(200000))).toThrow(XmlError);
      expect(() => parseXml(deep(4), { maxDepth: 3 })).toThrow(/nested more than 3 levels deep/);
    });
  });
});

describe('decodeText', () => {
  test('decodes the five named entities', () => {
    expect(decodeText('&lt;a&gt; &amp; &quot;b&quot; &apos;c&apos;')).toBe('<a> & "b" \'c\'');
  });

  test('decodes decimal and hexadecimal references, also above U+FFFF', () => {
    expect(decodeText('&#65;&#x41;&#xe9;&#128512;&#x1F600;')).toBe('AA\u00e9\u{1F600}\u{1F600}');
  });

  test('replaces references to characters XML does not allow', () => {
    expect(decodeText('a&#0;b')).toBe('a\uFFFDb');
    expect(decodeText('&#x0;&#1;&#xD800;&#xDFFF;&#x110000;&#99999999999999999999;')).toBe(
      '\uFFFD'.repeat(6)
    );
    expect(decodeText('&#xFFFE;&#xFFFF;')).toBe('\uFFFD\uFFFD');
    expect(decodeText('&#9;&#10;&#13;')).toBe('\t\n\r');
  });

  test('never decodes twice', () => {
    expect(decodeText('&amp;lt;')).toBe('&lt;');
    expect(decodeText('&amp;#65;')).toBe('&#65;');
    expect(decodeText('&amp;amp;amp;')).toBe('&amp;amp;');
  });

  test('leaves unknown entities and stray ampersands as they are', () => {
    expect(decodeText('&nbsp; & &; &#; &#x; &#xZZ; a&b')).toBe('&nbsp; & &; &#; &#x; &#xZZ; a&b');
  });

  test('text without an ampersand is returned unchanged', () => {
    expect(decodeText('plain')).toBe('plain');
    expect(decodeText('')).toBe('');
  });
});

describe('decodeXmlBytes', () => {
  const utf16le = (text) => Buffer.from(text, 'utf16le');
  const utf16be = (text) => Buffer.from(text, 'utf16le').swap16();

  test('UTF-8 is the default, with or without a byte order mark', () => {
    expect(decodeXmlBytes(Buffer.from('<a n="é"/>'))).toBe('<a n="é"/>');
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<a n="é"/>')]);
    expect(parseXml(decodeXmlBytes(withBom)).attrs.n).toBe('é');
  });

  test('UTF-16 with a byte order mark, either byte order', () => {
    const text = '<?xml version="1.0" encoding="UTF-16"?><a n="é\u{1F600}"/>';
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le(text)]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(text)]);
    expect(parseXml(decodeXmlBytes(le)).attrs.n).toBe('é\u{1F600}');
    expect(parseXml(decodeXmlBytes(be)).attrs.n).toBe('é\u{1F600}');
  });

  test('UTF-16 without a byte order mark is recognized by its shape', () => {
    const text = '<?xml version="1.0" encoding="UTF-16"?><a n="é"/>';
    expect(detectEncoding(utf16le(text))).toMatch(/utf-16le/i);
    expect(detectEncoding(utf16be(text))).toMatch(/utf-16be/i);
    expect(parseXml(decodeXmlBytes(utf16le(text))).attrs.n).toBe('é');
    expect(parseXml(decodeXmlBytes(utf16be(text))).attrs.n).toBe('é');
  });

  test('the encoding named in the declaration is used', () => {
    const latin1 = Buffer.from(
      '<?xml version="1.0" encoding="ISO-8859-1"?><a n="café"/>',
      'latin1'
    );
    expect(parseXml(decodeXmlBytes(latin1)).attrs.n).toBe('café');
    const single = Buffer.from("<?xml version='1.0' encoding='windows-1252'?><a n='é'/>", 'latin1');
    expect(parseXml(decodeXmlBytes(single)).attrs.n).toBe('é');
  });

  test('bytes that are not UTF-16 are not read as UTF-16 because the declaration says so', () => {
    // What .NET writes when a document serialized through a string writer is saved as UTF-8.
    for (const label of ['utf-16', 'UTF-16', 'utf-16le', 'UTF-16BE']) {
      const bytes = Buffer.from(
        `<?xml version="1.0" encoding="${label}"?><testsuite><testcase name="caf\u00e9"/></testsuite>`,
        'utf8'
      );
      expect(detectEncoding(bytes)).toBe('utf-8');
      expect(parseXml(decodeXmlBytes(bytes)).children[0].attrs.name).toBe('caf\u00e9');
    }
  });

  test('an encoding the runtime does not know is an error, not a guess', () => {
    const bytes = Buffer.from('<?xml version="1.0" encoding="x-nope-42"?><a/>');
    expect(() => decodeXmlBytes(bytes)).toThrow(XmlError);
    expect(() => decodeXmlBytes(bytes)).toThrow('Unsupported encoding "x-nope-42"');
  });

  test('bytes that are not valid in the encoding become U+FFFD', () => {
    const bytes = Buffer.concat([Buffer.from('<a n="'), Buffer.from([0xff]), Buffer.from('"/>')]);
    expect(parseXml(decodeXmlBytes(bytes)).attrs.n).toBe('\uFFFD');
  });

  test('an empty file decodes to an empty string', () => {
    expect(decodeXmlBytes(Buffer.alloc(0))).toBe('');
    expect(decodeXmlBytes(new Uint8Array(0))).toBe('');
  });
});
