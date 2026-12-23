'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { checkDist, parseStatus } = require('../scripts/check-dist');
const { cleanDist } = require('../scripts/clean-dist');

const SCRIPTS = path.resolve(__dirname, '..', 'scripts');

function gitStub(stdout, { status = 0, error, stderr = '' } = {}) {
  const calls = [];
  const runGit = (args) => {
    calls.push(args);
    return { status, stdout, stderr, error };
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

  test('reports files deleted from the working tree', () => {
    expect(parseStatus(' D dist/stale-chunk.js\nD  dist/removed-and-staged.js\n')).toEqual([
      { state: 'D', file: 'dist/stale-chunk.js' },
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
    expect(calls).toEqual([['status', '--porcelain', '--untracked-files=all', '--', 'dist']]);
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

  test('fails on committed files that the build no longer emits', () => {
    const { runGit } = gitStub(' D dist/stale-chunk.js\n');
    const { lines, log } = collectLogs();

    const result = checkDist({ runGit, log, error: log });

    expect(result.ok).toBe(false);
    expect(result.changed).toEqual([{ state: 'D', file: 'dist/stale-chunk.js' }]);
    expect(lines.join('\n')).toMatch(/D {2}dist\/stale-chunk\.js/);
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

    expect(calls).toEqual([['status', '--porcelain', '--untracked-files=all', '--', 'build']]);
  });

  test('throws when git exits non-zero instead of reporting a clean tree', () => {
    const { runGit } = gitStub('', { status: 128 });
    const { log } = collectLogs();

    expect(() => checkDist({ runGit, log, error: log })).toThrow(
      /^git status failed with exit code 128$/
    );
  });

  test('includes what git printed on stderr in the error', () => {
    const { runGit } = gitStub('', {
      status: 128,
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
    });
    const { log } = collectLogs();

    expect(() => checkDist({ runGit, log, error: log })).toThrow(
      /^git status failed with exit code 128: fatal: not a git repository \(or any of the parent directories\): \.git$/
    );
  });

  test('throws when git cannot be spawned', () => {
    const { runGit } = gitStub('', { status: null, error: new Error('spawn git ENOENT') });
    const { log } = collectLogs();

    expect(() => checkDist({ runGit, log, error: log })).toThrow(/ENOENT/);
  });
});

describe('cleanDist', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-clean-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('removes the output directory and everything in it', () => {
    fs.mkdirSync(path.join(root, 'dist', 'post'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'index.js'), 'x');
    fs.writeFileSync(path.join(root, 'dist', 'post', 'index.js'), 'x');
    fs.writeFileSync(path.join(root, 'keep.js'), 'x');

    expect(cleanDist({ root })).toBe(path.join(root, 'dist'));

    expect(fs.existsSync(path.join(root, 'dist'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'keep.js'))).toBe(true);
  });

  test('does nothing when the output directory is missing', () => {
    expect(() => cleanDist({ root })).not.toThrow();
  });

  test.each(['.', '..', '../elsewhere', path.resolve(os.tmpdir(), 'elsewhere')])(
    'refuses to remove %s, which is not inside the repository',
    (dir) => {
      const rm = jest.fn();

      expect(() => cleanDist({ root, dir, rm })).toThrow(/refusing to remove/);
      expect(rm).not.toHaveBeenCalled();
    }
  );
});

describe('command line', () => {
  let repo;

  function git(...args) {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout;
  }

  function run(script, cwd = repo) {
    return spawnSync(process.execPath, [path.join(SCRIPTS, script)], {
      cwd,
      encoding: 'utf8',
      // Keep git from finding a repository above the temporary directory.
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) },
    });
  }

  beforeEach(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-cli-')));
    fs.mkdirSync(path.join(repo, 'dist'));
    fs.writeFileSync(path.join(repo, 'dist', 'index.js'), 'bundle\n');
    fs.writeFileSync(path.join(repo, 'dist', 'stale-chunk.js'), 'stale\n');
    git('init', '--quiet');
    git('config', 'core.autocrlf', 'false');
    git('add', '.');
    git(
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--quiet',
      '-m',
      'x'
    );
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test('exits 0 when dist matches the committed bundle', () => {
    const result = run('check-dist.js');

    expect(result.stderr).toBe('');
    expect(result.stdout).toMatch(/dist\/ is up to date/);
    expect(result.status).toBe(0);
  });

  test('exits 1 and names a modified bundle file', () => {
    fs.appendFileSync(path.join(repo, 'dist', 'index.js'), 'changed\n');

    const result = run('check-dist.js');

    expect(result.stderr).toMatch(/does not match a fresh build/);
    expect(result.stderr).toMatch(/M {2}dist\/index\.js/);
    expect(result.status).toBe(1);
  });

  test('exits 1 and names an untracked bundle file', () => {
    fs.mkdirSync(path.join(repo, 'dist', 'post'));
    fs.writeFileSync(path.join(repo, 'dist', 'post', 'extra.js'), 'new\n');

    const result = run('check-dist.js');

    expect(result.stderr).toMatch(/\?\? dist\/post\/extra\.js/);
    expect(result.status).toBe(1);
  });

  test('still reports untracked files when git is configured to hide them', () => {
    git('config', 'status.showUntrackedFiles', 'no');
    fs.writeFileSync(path.join(repo, 'dist', 'extra.js'), 'new\n');

    const result = run('check-dist.js');

    expect(result.stderr).toMatch(/\?\? dist\/extra\.js/);
    expect(result.status).toBe(1);
  });

  test('exits 1 when a committed file is missing from the rebuilt bundle', () => {
    fs.rmSync(path.join(repo, 'dist', 'stale-chunk.js'));

    const result = run('check-dist.js');

    expect(result.stderr).toMatch(/D {2}dist\/stale-chunk\.js/);
    expect(result.status).toBe(1);
  });

  test('exits 2 with the git error outside a repository', () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-nogit-')));
    try {
      const result = run('check-dist.js', outside);

      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(
        /git status failed with exit code \d+: .*not a git repository/i
      );
      expect(result.status).toBe(2);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
