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
