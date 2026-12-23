'use strict';

const { normalizeMessage, MAX_INPUT_LENGTH, MAX_MESSAGE_LENGTH } = require('../src/message');

describe('normalizeMessage', () => {
  test.each([
    ['', ''],
    [null, ''],
    [undefined, ''],
    [42, '<NUM>'],
    ['   padded   ', 'padded'],
    ['line   one\t two\n three', 'line one two three'],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeMessage(input)).toBe(expected);
  });

  describe('durations and sizes', () => {
    test.each([
      ['took 5s', 'took <N>'],
      ['took 5 s to run', 'took <N> to run'],
      ['waited 1.5ms', 'waited <N>'],
      ['5 seconds', '<N>'],
      ['timeout after 30 secs', 'timeout after <N>'],
      ['3 minutes 2 hours', '<N> <N>'],
      ['used 20MB of 2 GB', 'used <N> of <N>'],
      ['12 kB, 3 KiB, 10 bytes', '<N>, <N>, <N>'],
      ['took 5ns', 'took <N>'],
      ['took 5 ns', 'took <N>'],
      ['took 5us', 'took <N>'],
      ['took 5 us', 'took <N>'],
      // The micro sign (U+00B5) and the Greek letter mu (U+03BC).
      ['took 5\u00b5s', 'took <N>'],
      ['took 5 \u00b5s', 'took <N>'],
      ['took 5\u03bcs', 'took <N>'],
      ['took 5 \u03bcs', 'took <N>'],
      ['took 5ms', 'took <N>'],
      ['after 1 sec', 'after <N>'],
      ['after 1 second', 'after <N>'],
      ['after 1 min', 'after <N>'],
      ['after 2 mins', 'after <N>'],
      ['after 2mins', 'after <N>'],
      ['after 1 minute', 'after <N>'],
      ['after 1 hour', 'after <N>'],
      ['1 byte, 2 kb, 3 MiB, 4 Gb, 5 TiB', '<N>, <N>, <N>, <N>, <N>'],
    ])('%j -> %j', (input, expected) => {
      expect(normalizeMessage(input)).toBe(expected);
    });

    test('a unit is only a unit as a whole word: following words are left intact', () => {
      expect(normalizeMessage('404 status')).toBe('<NUM> status');
      expect(normalizeMessage('3 small things')).toBe('<NUM> small things');
      expect(normalizeMessage('2 mismatches in 4 sets')).toBe('<NUM> mismatches in <NUM> sets');
      expect(normalizeMessage('expected 1 to equal 2')).toBe('expected <NUM> to equal <NUM>');
    });

    test('a number that ends a word or follows a "." does not start a quantity', () => {
      expect(normalizeMessage('step2 seconds later')).toBe('step<NUM> seconds later');
      expect(normalizeMessage('retry_3 ms apart')).toBe('retry_<NUM> ms apart');
      expect(normalizeMessage('v1.2 s')).toBe('v<NUM> s');
      expect(normalizeMessage('step 2 seconds later')).toBe('step <N> later');
    });
  });

  describe('timestamps', () => {
    test('are replaced before the duration rule can take them apart', () => {
      expect(normalizeMessage('2024-01-02T03:04:05 started')).toBe('<TS> started');
      expect(normalizeMessage('2024-01-02T03:04:05.123Z done')).toBe('<TS> done');
      expect(normalizeMessage('at 2024-01-02 03:04:05 it took 5s')).toBe('at <TS> it took <N>');
    });

    test('two runs at different times give the same message', () => {
      expect(normalizeMessage('2024-01-02T03:04:05Z timeout after 1500ms')).toBe(
        normalizeMessage('2025-11-30T23:59:59Z timeout after 7ms')
      );
    });
  });

  describe('identifiers', () => {
    test.each([
      ['id 123e4567-e89b-12d3-a456-426614174000 gone', 'id <UUID> gone'],
      ['order 3f2b9c1e-77ad not found', 'order <HEX> not found'],
      ['commit 9fceb02d0ae598e95dc970b74767f19372d61af8', 'commit <HEX>'],
      ['sha 3f2b9c1 short', 'sha <HEX> short'],
      ['pointer 0x7ffee4c0a1b8 freed', 'pointer <ADDR> freed'],
      ['at 0X1F2E here', 'at <ADDR> here'],
      ['at 0x1f2e and 0X1f here', 'at <ADDR> and <ADDR> here'],
      ['1234567 is a number', '<NUM> is a number'],
    ])('%j -> %j', (input, expected) => {
      expect(normalizeMessage(input)).toBe(expected);
    });

    test('a run of hexadecimal digits is an id from 7 characters on, not before', () => {
      expect(normalizeMessage('commit abc123 broke')).toBe('commit abc<NUM> broke');
      expect(normalizeMessage('commit abc1234 broke')).toBe('commit <HEX> broke');
      expect(normalizeMessage('part a1b2c3-d4 missing')).toBe(
        'part a<NUM>b<NUM>c<NUM>-d<NUM> missing'
      );
      expect(normalizeMessage('part a1b2c3-d4e5f6a missing')).toBe('part <HEX> missing');
    });

    test('words made of the letters a-f are not taken for hex', () => {
      expect(normalizeMessage('deadbeef cafe decade')).toBe('deadbeef cafe decade');
      expect(normalizeMessage('face is a word, facade too')).toBe('face is a word, facade too');
    });

    test('two different ids give the same message', () => {
      expect(normalizeMessage('order 3f2b9c1e-77ad not found')).toBe(
        normalizeMessage('order 9c04d1aa-0b3e not found')
      );
      expect(normalizeMessage('row 0b8f7a66-1c2d-4e3f-8a9b-0c1d2e3f4a5b locked')).toBe(
        normalizeMessage('row f47ac10b-58cc-4372-a567-0e02b2c3d479 locked')
      );
    });
  });

  describe('quoted values', () => {
    test.each([
      ["assert 'abc' == 'xyz'", "assert '<STR>' == '<STR>'"],
      ['expected "a b" got ""', 'expected "<STR>" got "<STR>"'],
      ['no such column `user_id` in `users`', 'no such column `<STR>` in `<STR>`'],
      [`it's 'quoted' and "double" and \`tick\``, `it's '<STR>' and "<STR>" and \`<STR>\``],
    ])('%j -> %j', (input, expected) => {
      expect(normalizeMessage(input)).toBe(expected);
    });

    test('apostrophes are not quotes', () => {
      expect(normalizeMessage("can't find user's file")).toBe("can't find user's file");
      expect(normalizeMessage("don't won't 'x'")).toBe("don't won't '<STR>'");
    });

    test.each([
      // An apostrophe after a letter does not open a quoted value ...
      "it's the users' fault",
      "the tests' output isn't the users' problem",
      // ... and one before a letter does not close it.
      "expected 'it's fine'",
      "got 'a'b",
    ])('an apostrophe inside or at the end of a word is not a quote: %j', (input) => {
      expect(normalizeMessage(input)).toBe(input);
    });

    test('digits and underscores count as part of a word next to an apostrophe', () => {
      expect(normalizeMessage("x_'a' and 'b'_y")).toBe("x_'a' and 'b'_y");
      expect(normalizeMessage("('a') ['b'], 'c'.")).toBe("('<STR>') ['<STR>'], '<STR>'.");
    });
  });

  describe('temporary paths', () => {
    test.each([
      ['/tmp/build-123/out.log missing', '<TMP> missing'],
      ['file /private/tmp/a/b.', 'file <TMP>.'],
      ['open /var/folders/zz/abc123/T/tmp.X1/out.txt: no such file', 'open <TMP>: no such file'],
      ['C:\\Users\\runner\\AppData\\Local\\Temp\\abc\\x.txt missing', '<TMP> missing'],
      ['/home/runner/work/_temp/_runner_file_commands/x not found', '<TMP> not found'],
      ['D:\\a\\_temp\\x.log.', '<TMP>.'],
      ['(/tmp/x)', '(<TMP>)'],
      ['No space left in /tmp.', 'No space left in <TMP>.'],
      ['see /tmp: full', 'see <TMP>: full'],
      ['is it in /var/tmp?! no', 'is it in <TMP>?! no'],
      ['wrote /build/tmpdir/x.log', 'wrote <TMP>'],
      ['wrote /build/TMPDIR/x.log and /var/folders/ab/c', 'wrote <TMP> and <TMP>'],
    ])('%j -> %j', (input, expected) => {
      expect(normalizeMessage(input)).toBe(expected);
    });

    test('other paths and URLs are kept', () => {
      expect(normalizeMessage('see http://example.com/tmp/x and /usr/lib/x.so')).toBe(
        'see http://example.com/tmp/x and /usr/lib/x.so'
      );
      expect(normalizeMessage('/home/user/project/src/a.js:12:5')).toBe(
        '/home/user/project/src/a.js:<NUM>:<NUM>'
      );
    });
  });

  test('remaining numbers become <NUM>', () => {
    expect(normalizeMessage('v1.2.3 failed')).toBe('v<NUM> failed');
    expect(normalizeMessage('port 8080 refused 10.0.0.1:443')).toBe(
      'port <NUM> refused <NUM>:<NUM>'
    );
  });

  test('normalizing twice changes nothing', () => {
    for (const message of [
      '2024-01-02T03:04:05 took 5s for id 123e4567-e89b-12d3-a456-426614174000',
      'assert \'abc\' == "xyz" at /tmp/a/b.txt, 12 retries, 0xdeadbeef, 3f2b9c1e-77ad',
    ]) {
      const once = normalizeMessage(message);
      expect(normalizeMessage(once)).toBe(once);
    }
  });

  describe('length', () => {
    test('the result is at most MAX_MESSAGE_LENGTH long', () => {
      expect(MAX_MESSAGE_LENGTH).toBe(200);
      expect(normalizeMessage('x'.repeat(5000))).toBe('x'.repeat(200));
      expect(normalizeMessage('short')).toBe('short');
    });

    test('the cut never splits a surrogate pair', () => {
      const out = normalizeMessage('x'.repeat(199) + '\u{1F600} tail');
      expect(out).toBe('x'.repeat(199));
      expect(out.isWellFormed()).toBe(true);

      const several = normalizeMessage('k'.repeat(195) + '\u{1F600}'.repeat(3));
      expect(several).toBe('k'.repeat(195) + '\u{1F600}'.repeat(2));
      expect(several.isWellFormed()).toBe(true);
    });

    test('the cut never splits a placeholder', () => {
      expect(normalizeMessage('y'.repeat(197) + '12345')).toBe('y'.repeat(197));
      expect(normalizeMessage('z'.repeat(194) + ' "quoted string" and more text')).toBe(
        'z'.repeat(194)
      );
      for (let pad = 180; pad <= 200; pad += 1) {
        const out = normalizeMessage(`${'p'.repeat(pad)} 12 2024-01-02T03:04:05 5ms 99`);
        expect(out.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
        expect(out).not.toMatch(/<[A-Z]*$/);
        expect(out).toBe(out.trimEnd());
      }
    });

    test.each([
      ['"', '"abc"', '"<STR>"'],
      ["'", "'abc'", "'<STR>'"],
      ['`', '`abc`', '`<STR>`'],
    ])('a quoted placeholder is kept with both %s or left out', (_quote, value, placeholder) => {
      // The placeholder is 7 characters and follows `pad` characters and a space.
      for (let pad = 185; pad <= 200; pad += 1) {
        const out = normalizeMessage(`${'x'.repeat(pad)} ${value} rest of it`);
        const fits = pad + 1 + placeholder.length <= MAX_MESSAGE_LENGTH;
        const whole = `${'x'.repeat(pad)} ${placeholder}`;
        expect(out).toBe(
          fits ? `${whole} rest of it`.slice(0, MAX_MESSAGE_LENGTH).trimEnd() : 'x'.repeat(pad)
        );
        expect(out.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
        expect(out).not.toMatch(/[^>]["'`]$|<[A-Z]*$|["'`]<STR>$/);
      }
      // The two lengths at which the closing quote, then everything after the
      // opening quote, used to be lost.
      expect(normalizeMessage(`${'x'.repeat(193)} ${value} rest of it`)).toBe('x'.repeat(193));
      expect(normalizeMessage(`${'x'.repeat(194)} ${value} rest of it`)).toBe('x'.repeat(194));
      expect(normalizeMessage(`${'x'.repeat(192)} ${value} rest of it`)).toBe(
        `${'x'.repeat(192)} ${placeholder}`
      );
    });

    test('a quote that is not part of a placeholder is ordinary text at the cut', () => {
      expect(normalizeMessage(`${'x'.repeat(198)} "unfinished`)).toBe(`${'x'.repeat(198)} "`);
      expect(normalizeMessage(`${'x'.repeat(191)} a < b and more text`)).toBe(
        `${'x'.repeat(191)} a < b an`
      );
    });

    test('the result never ends in white space', () => {
      const out = normalizeMessage('a '.repeat(150));
      expect(out).toBe(out.trim());
      expect(out.length).toBe(199);
      expect(normalizeMessage('w'.repeat(199) + ' tail')).toBe('w'.repeat(199));
    });

    test('only the first MAX_INPUT_LENGTH characters are looked at', () => {
      expect(MAX_INPUT_LENGTH).toBe(2000);
      const head = 'failed: ';
      expect(normalizeMessage(head + ' '.repeat(MAX_INPUT_LENGTH) + 'never seen')).toBe('failed:');
      // The input cut does not leave half a surrogate pair behind either.
      const out = normalizeMessage(' '.repeat(MAX_INPUT_LENGTH - 1) + '\u{1F600}');
      expect(out).toBe('');
    });
  });
});
