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

/**
 * Environment for git in a temporary repository. It must not pick up the
 * contributor's git setup (commit signing, a global ignore file, ...) nor,
 * when the suite runs from a git hook, the repository that hook belongs to.
 */
function hermeticGitEnv(base, { globalConfig, ceiling }) {
  const env = { ...base };
  for (const name of Object.keys(env)) {
    if (
      /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|PREFIX|NAMESPACE)$/i.test(name) ||
      /^GIT_CONFIG_(COUNT|PARAMETERS|SYSTEM|KEY_\d+|VALUE_\d+)$/i.test(name)
    ) {
      delete env[name];
    }
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: ceiling,
  };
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

  test('reports ignored files', () => {
    expect(parseStatus('!! dist/extra.js\n')).toEqual([{ state: '!!', file: 'dist/extra.js' }]);
  });
});

describe('checkDist', () => {
  test('passes when the bundle matches the committed one', () => {
    const { runGit, calls } = gitStub('');
    const { lines, log } = collectLogs();

    const result = checkDist({ runGit, log, error: log });

    expect(result).toEqual({ ok: true, changed: [] });
    expect(calls).toEqual([
      ['status', '--porcelain', '--untracked-files=all', '--ignored', '--', 'dist'],
    ]);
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

  test("fails on new files that the caller's ignore rules cover", () => {
    const { runGit } = gitStub('!! dist/extra.js\n');
    const { lines, log } = collectLogs();

    const result = checkDist({ runGit, log, error: log });

    expect(result.ok).toBe(false);
    expect(result.changed).toEqual([{ state: '!!', file: 'dist/extra.js' }]);
    expect(lines.join('\n')).toMatch(/!! dist\/extra\.js/);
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

    expect(calls).toEqual([
      ['status', '--porcelain', '--untracked-files=all', '--ignored', '--', 'build'],
    ]);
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
  let sandbox;
  let repo;
  let env;

  function git(...args) {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout;
  }

  function run(script, { cwd = repo, args = [] } = {}) {
    return spawnSync(process.execPath, [script, ...args], {
      cwd,
      encoding: 'utf8',
      // Keep git from finding a repository above the temporary directory.
      env: { ...env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) },
    });
  }

  const checkDistScript = path.join(SCRIPTS, 'check-dist.js');

  // clean-dist.js resolves the repository root from its own location, so a
  // copy placed in the temporary repository cleans that repository.
  function installCleanDist() {
    const script = path.join(repo, 'scripts', 'clean-dist.js');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.copyFileSync(path.join(SCRIPTS, 'clean-dist.js'), script);
    return script;
  }

  beforeEach(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-cli-')));
    repo = path.join(sandbox, 'repo');
    const globalConfig = path.join(sandbox, 'gitconfig');
    fs.writeFileSync(globalConfig, '');

    env = hermeticGitEnv(process.env, { globalConfig, ceiling: sandbox });

    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist', 'index.js'), 'bundle\n');
    fs.writeFileSync(path.join(repo, 'dist', 'stale-chunk.js'), 'stale\n');
    fs.writeFileSync(path.join(repo, 'keep.js'), 'keep\n');
    git('init', '--quiet');
    git('config', 'core.autocrlf', 'false');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.com');
    git('add', '.');
    git('commit', '--quiet', '--no-verify', '-m', 'x');
  });

  afterEach(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('exits 0 when dist matches the committed bundle', () => {
    const result = run(checkDistScript);

    expect(result.stderr).toBe('');
    expect(result.stdout).toMatch(/dist\/ is up to date/);
    expect(result.status).toBe(0);
  });

  test('exits 1 and names a modified bundle file', () => {
    fs.appendFileSync(path.join(repo, 'dist', 'index.js'), 'changed\n');

    const result = run(checkDistScript);

    expect(result.stderr).toMatch(/does not match a fresh build/);
    expect(result.stderr).toMatch(/M {2}dist\/index\.js/);
    expect(result.status).toBe(1);
  });

  test('exits 1 and names an untracked bundle file', () => {
    fs.mkdirSync(path.join(repo, 'dist', 'post'));
    fs.writeFileSync(path.join(repo, 'dist', 'post', 'extra.js'), 'new\n');

    const result = run(checkDistScript);

    expect(result.stderr).toMatch(/\?\? dist\/post\/extra\.js/);
    expect(result.status).toBe(1);
  });

  test('still reports untracked files when git is configured to hide them', () => {
    git('config', 'status.showUntrackedFiles', 'no');
    fs.writeFileSync(path.join(repo, 'dist', 'extra.js'), 'new\n');

    const result = run(checkDistScript);

    expect(result.stderr).toMatch(/\?\? dist\/extra\.js/);
    expect(result.status).toBe(1);
  });

  test('exits 1 when a committed file is missing from the rebuilt bundle', () => {
    fs.rmSync(path.join(repo, 'dist', 'stale-chunk.js'));

    const result = run(checkDistScript);

    expect(result.stderr).toMatch(/D {2}dist\/stale-chunk\.js/);
    expect(result.status).toBe(1);
  });

  test.each([
    ['core.excludesFile', (file) => git('config', 'core.excludesFile', file)],
    [
      '.git/info/exclude',
      (file) => fs.copyFileSync(file, path.join(repo, '.git', 'info', 'exclude')),
    ],
  ])('still reports new files when %s ignores dist/', (_name, apply) => {
    const ignoreFile = path.join(sandbox, 'ignore');
    fs.writeFileSync(ignoreFile, 'dist/\n');
    fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    apply(ignoreFile);
    fs.writeFileSync(path.join(repo, 'dist', 'extra.js'), 'new\n');

    const result = run(checkDistScript);

    expect(result.stderr).toMatch(/!! dist\/extra\.js/);
    expect(result.status).toBe(1);
  });

  test('the temporary repository ignores git settings inherited from the environment', () => {
    const hostile = {
      ...process.env,
      GIT_DIR: path.join(sandbox, 'elsewhere.git'),
      GIT_WORK_TREE: sandbox,
      GIT_INDEX_FILE: path.join(sandbox, 'elsewhere-index'),
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'commit.gpgsign',
      GIT_CONFIG_VALUE_0: 'true',
      GIT_CONFIG_KEY_1: 'gpg.program',
      GIT_CONFIG_VALUE_1: 'nonexistent-gpg',
    };
    const hostileGlobal = path.join(sandbox, 'hostile-gitconfig');
    fs.writeFileSync(
      hostileGlobal,
      '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = nonexistent-gpg\n'
    );
    hostile.GIT_CONFIG_GLOBAL = hostileGlobal;

    env = hermeticGitEnv(hostile, {
      globalConfig: path.join(sandbox, 'gitconfig'),
      ceiling: sandbox,
    });

    expect(
      Object.keys(env).filter((name) => /^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name))
    ).toEqual([]);
    expect(Object.keys(env).filter((name) => /^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(name))).toEqual(
      []
    );
    expect(env.GIT_CONFIG_GLOBAL).toBe(path.join(sandbox, 'gitconfig'));
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');

    fs.appendFileSync(path.join(repo, 'keep.js'), 'more\n');
    git('commit', '--quiet', '--no-verify', '-am', 'y');
    expect(git('rev-list', '--count', 'HEAD').trim()).toBe('2');
    expect(run(checkDistScript).status).toBe(0);
  });

  test('clean-dist removes dist/ and nothing else, exiting 0', () => {
    const script = installCleanDist();

    const result = run(script);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(repo, 'dist'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'keep.js'))).toBe(true);
    expect(fs.existsSync(script)).toBe(true);
  });

  test('clean-dist followed by check-dist reports every committed file as deleted', () => {
    expect(run(installCleanDist()).status).toBe(0);

    const result = run(checkDistScript);

    expect(result.stderr).toMatch(/D {2}dist\/index\.js/);
    expect(result.stderr).toMatch(/D {2}dist\/stale-chunk\.js/);
    expect(result.status).toBe(1);
  });

  test('clean-dist removes the directory named on the command line', () => {
    fs.mkdirSync(path.join(repo, 'out'));
    fs.writeFileSync(path.join(repo, 'out', 'index.js'), 'x');

    const result = run(installCleanDist(), { args: ['out'] });

    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(repo, 'out'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'dist', 'index.js'))).toBe(true);
  });

  test('clean-dist exits 2 with the reason when it refuses the target', () => {
    const result = run(installCleanDist(), { args: ['..'] });

    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/refusing to remove .*: not a directory inside/);
    expect(result.status).toBe(2);
    expect(fs.existsSync(path.join(repo, 'dist', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'keep.js'))).toBe(true);
  });

  test('exits 2 with the git error outside a repository', () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-nogit-')));
    try {
      const result = run(checkDistScript, { cwd: outside });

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
