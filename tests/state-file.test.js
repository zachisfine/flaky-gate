'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { isPlainObject, temporaryPath, writeJsonFile } = require('../src/state-file');

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-state-'));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const denied = (what) =>
  Object.assign(new Error(`EACCES: permission denied, ${what}`), { code: 'EACCES' });

describe('isPlainObject', () => {
  test.each([
    [{}, true],
    [Object.create(null), true],
    [[], false],
    [null, false],
    ['x', false],
    [3, false],
    [undefined, false],
  ])('%p -> %p', (value, expected) => {
    expect(isPlainObject(value)).toBe(expected);
  });
});

describe('writeJsonFile', () => {
  test('writes indented JSON and leaves no temporary file', () => {
    const file = path.join(dir, 'state.json');
    writeJsonFile(file, { version: 1, list: [1, 2] });

    expect(fs.readFileSync(file, 'utf8')).toBe(
      JSON.stringify({ version: 1, list: [1, 2] }, null, 2)
    );
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
  });

  test('creates every missing parent directory', () => {
    const file = path.join(dir, 'a', 'b', 'c', 'state.json');
    writeJsonFile(file, { ok: true });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ok: true });
  });

  test('replaces an existing file and a temporary file left by a killed run', () => {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, '{"old":true}');
    fs.writeFileSync(temporaryPath(file), '{"half":');
    writeJsonFile(file, { old: false });

    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ old: false });
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
  });

  test('keys named like Object.prototype members are written like any other', () => {
    const file = path.join(dir, 'state.json');
    const data = Object.create(null);
    data['__proto__'] = { a: 1 };
    data.constructor = { b: 2 };
    writeJsonFile(file, { tests: data });

    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('"__proto__"');
    expect(Object.keys(JSON.parse(text).tests)).toEqual(['__proto__', 'constructor']);
  });

  test('the target is never written directly: the bytes go to the temporary file first', () => {
    const file = path.join(dir, 'state.json');
    const written = [];
    const renamed = [];
    const io = {
      mkdirSync: () => {},
      writeFileSync: (target) => written.push(target),
      renameSync: (from, to) => renamed.push([from, to]),
      rmSync: () => {},
    };
    writeJsonFile(file, {}, io);

    expect(written).toEqual([temporaryPath(file)]);
    expect(renamed).toEqual([[temporaryPath(file), file]]);
  });

  describe('a state file that is a symbolic link', () => {
    // Creating a link needs a privilege on Windows that a CI runner or a
    // developer machine may not have.
    const canLink = (() => {
      const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-link-'));
      try {
        fs.writeFileSync(path.join(probe, 'target'), '');
        fs.symlinkSync(path.join(probe, 'target'), path.join(probe, 'link'), 'file');
        return true;
      } catch {
        return false;
      } finally {
        fs.rmSync(probe, { recursive: true, force: true });
      }
    })();
    const linkTest = canLink ? test : test.skip;

    let persist;
    let real;
    let link;

    beforeEach(() => {
      persist = path.join(dir, 'persist');
      fs.mkdirSync(persist);
      real = path.join(persist, 'history.json');
      link = path.join(dir, 'work', 'history.json');
      fs.mkdirSync(path.dirname(link));
    });

    const isLink = (file) => fs.lstatSync(file).isSymbolicLink();

    linkTest('is written through: the linked file gets the data and the link stays', () => {
      fs.writeFileSync(real, '{"old":true}');
      fs.symlinkSync(real, link, 'file');
      writeJsonFile(link, { old: false });

      expect(isLink(link)).toBe(true);
      expect(isLink(real)).toBe(false);
      expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({ old: false });
      expect(JSON.parse(fs.readFileSync(link, 'utf8'))).toEqual({ old: false });
      // The temporary file was next to the linked file, and is gone.
      expect(fs.readdirSync(persist)).toEqual(['history.json']);
      expect(fs.readdirSync(path.dirname(link))).toEqual(['history.json']);
    });

    linkTest('a relative link is followed from the directory it is in', () => {
      fs.writeFileSync(real, '{"old":true}');
      fs.symlinkSync(path.join('..', 'persist', 'history.json'), link, 'file');
      writeJsonFile(link, { old: false });

      expect(isLink(link)).toBe(true);
      expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({ old: false });
    });

    linkTest('a link to a file that does not exist yet creates that file', () => {
      fs.symlinkSync(real, link, 'file');
      writeJsonFile(link, { first: true });

      expect(isLink(link)).toBe(true);
      expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({ first: true });
      expect(fs.readdirSync(persist)).toEqual(['history.json']);
    });

    linkTest('a link to a link is followed to the file at the end', () => {
      fs.writeFileSync(real, '{"old":true}');
      const middle = path.join(dir, 'middle.json');
      fs.symlinkSync(real, middle, 'file');
      fs.symlinkSync(middle, link, 'file');
      writeJsonFile(link, { old: false });

      expect(isLink(link)).toBe(true);
      expect(isLink(middle)).toBe(true);
      expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({ old: false });
    });

    linkTest('a failed write leaves the linked file and the link as they were', () => {
      fs.writeFileSync(real, '{"old":true}');
      fs.symlinkSync(real, link, 'file');
      const io = {
        ...fs,
        renameSync: () => {
          throw denied('rename');
        },
      };

      expect(() => writeJsonFile(link, { old: false }, io)).toThrow(/EACCES/);
      expect(isLink(link)).toBe(true);
      expect(fs.readFileSync(real, 'utf8')).toBe('{"old":true}');
      expect(fs.readdirSync(persist)).toEqual(['history.json']);
    });
  });

  // Runs everywhere: the same resolution with the file system stood in for.
  test('the temporary file is written next to the file a link leads to', () => {
    const file = path.join(dir, 'work', 'state.json');
    const target = path.join(dir, 'persist', 'state.json');
    const written = [];
    const renamed = [];
    const io = {
      mkdirSync: () => {},
      realpathSync: (p) => {
        if (p === file) return target;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      readlinkSync: () => {
        throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
      },
      writeFileSync: (p) => written.push(p),
      renameSync: (from, to) => renamed.push([from, to]),
      rmSync: () => {},
    };
    writeJsonFile(file, {}, io);

    expect(written).toEqual([temporaryPath(target)]);
    expect(renamed).toEqual([[temporaryPath(target), target]]);
  });

  test('a link whose target does not exist is followed by reading the link', () => {
    const file = path.join(dir, 'work', 'state.json');
    const target = path.join(dir, 'persist', 'state.json');
    const renamed = [];
    const io = {
      mkdirSync: () => {},
      realpathSync: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      readlinkSync: (p) => {
        if (p === file) return path.join('..', 'persist', 'state.json');
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      writeFileSync: () => {},
      renameSync: (from, to) => renamed.push([from, to]),
      rmSync: () => {},
    };
    writeJsonFile(file, {}, io);

    expect(renamed).toEqual([[temporaryPath(target), target]]);
  });

  test('links that never end are given up on: the path itself is written', () => {
    const file = path.join(dir, 'state.json');
    const renamed = [];
    const io = {
      mkdirSync: () => {},
      realpathSync: () => {
        throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' });
      },
      readlinkSync: (p) => p,
      writeFileSync: () => {},
      renameSync: (from, to) => renamed.push([from, to]),
      rmSync: () => {},
    };
    writeJsonFile(file, {}, io);

    expect(renamed).toEqual([[temporaryPath(file), file]]);
  });

  test('a write that fails half way leaves the previous file intact and no temporary file', () => {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, '{"old":true}');
    // The disk fills up after part of the new contents was written.
    const io = {
      ...fs,
      writeFileSync: (target, text) => {
        fs.writeFileSync(target, text.slice(0, 5));
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), {
          code: 'ENOSPC',
        });
      },
    };

    expect(() => writeJsonFile(file, { old: false, more: 'x'.repeat(100) }, io)).toThrow(/ENOSPC/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"old":true}');
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
  });

  test('a failed rename leaves the previous file intact and no temporary file', () => {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, '{"old":true}');
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw denied(`rename '${file}'`);
    });

    expect(() => writeJsonFile(file, { old: false })).toThrow(/EACCES/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"old":true}');
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
  });

  test('a parent that is a regular file is reported, and that file is left alone', () => {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');

    expect(() => writeJsonFile(path.join(blocker, 'state.json'), {})).toThrow();
    expect(fs.readFileSync(blocker, 'utf8')).toBe('not a directory');
  });

  test('the write error is reported even when the temporary file cannot be removed', () => {
    const io = {
      mkdirSync: () => {},
      writeFileSync: () => {
        throw denied('open');
      },
      renameSync: () => {},
      rmSync: () => {
        throw new Error('EBUSY: cleanup failed');
      },
    };
    expect(() => writeJsonFile(path.join(dir, 'state.json'), {}, io)).toThrow(/EACCES/);
  });

  test('data that cannot be serialised throws before anything is created', () => {
    const file = path.join(dir, 'nested', 'state.json');
    const cyclic = {};
    cyclic.self = cyclic;

    expect(() => writeJsonFile(file, cyclic)).toThrow(TypeError);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
