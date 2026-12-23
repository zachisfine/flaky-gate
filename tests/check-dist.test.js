'use strict';

const { checkDist, parseStatus } = require('../scripts/check-dist');

function gitStub(stdout, { status = 0, error } = {}) {
  const calls = [];
  const runGit = (args) => {
    calls.push(args);
    return { status, stdout, stderr: '', error };
  };
  return { runGit, calls };
}

function collectLogs() {
  const lines = [];
  return { lines, log: (line) => lines.push(line) };
}

describe('parseStatus', () => {
  test('returns no entries for empty output', () => {
    expect(parseStatus('')).toEqual([]);
    expect(parseStatus(undefined)).toEqual([]);
  });

  test('extracts state and path from porcelain lines', () => {
    expect(parseStatus(' M dist/index.js\n?? dist/extra.js\n')).toEqual([
      { state: 'M', file: 'dist/index.js' },
      { state: '??', file: 'dist/extra.js' },
    ]);
  });

  test('skips entries that are staged with a matching working tree', () => {
    expect(parseStatus('M  dist/index.js\nA  dist/new.js\nMM dist/post/index.js\n')).toEqual([
      { state: 'MM', file: 'dist/post/index.js' },
    ]);
  });

  test('tolerates CRLF output', () => {
    expect(parseStatus(' M dist/index.js\r\n')).toEqual([{ state: 'M', file: 'dist/index.js' }]);
  });
});

describe('checkDist', () => {
  test('passes when the bundle matches the committed one', () => {
    const { runGit, calls } = gitStub('');
    const { lines, log } = collectLogs();

    const result = checkDist({ runGit, log, error: log });

    expect(result).toEqual({ ok: true, changed: [] });
    expect(calls).toEqual([['status', '--porcelain', '--', 'dist']]);
    expect(lines.join('\n')).toMatch(/up to date/);
  });

  test('fails and lists modified bundle files', () => {
    const { runGit } = gitStub(' M dist/index.js\n M dist/index.js.map\n');
    const { lines, log } = collectLogs();

    const result = checkDist({ runGit, log, error: log });

    expect(result.ok).toBe(false);
    expect(result.changed.map((c) => c.file)).toEqual(['dist/index.js', 'dist/index.js.map']);
    const output = lines.join('\n');
    expect(output).toMatch(/dist\/index\.js/);
    expect(output).toMatch(/npm run build/);
  });

  test('fails on untracked files that a plain git diff would miss', () => {
    const { runGit } = gitStub('?? dist/post/new-chunk.js\n');
    const { log } = collectLogs();

    const result = checkDist({ runGit, log, error: log });

    expect(result.ok).toBe(false);
    expect(result.changed).toEqual([{ state: '??', file: 'dist/post/new-chunk.js' }]);
  });

  test('passes when the rebuilt bundle is already staged', () => {
    const { runGit } = gitStub('M  dist/index.js\nM  dist/index.js.map\n');
    const { log } = collectLogs();

    expect(checkDist({ runGit, log, error: log })).toEqual({ ok: true, changed: [] });
  });

  test('honours a custom bundle directory', () => {
    const { runGit, calls } = gitStub('');
    const { log } = collectLogs();

    checkDist({ runGit, log, error: log, dir: 'build' });

    expect(calls).toEqual([['status', '--porcelain', '--', 'build']]);
  });

  test('throws when git exits non-zero instead of reporting a clean tree', () => {
    const { runGit } = gitStub('', { status: 128 });
    const { log } = collectLogs();

    expect(() => checkDist({ runGit, log, error: log })).toThrow(/git status failed/);
  });

  test('throws when git cannot be spawned', () => {
    const { runGit } = gitStub('', { status: null, error: new Error('spawn git ENOENT') });
    const { log } = collectLogs();

    expect(() => checkDist({ runGit, log, error: log })).toThrow(/ENOENT/);
  });
});
