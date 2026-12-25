'use strict';

/**
 * Guards for repository tooling: package metadata, action metadata, the CI
 * workflow and file hygiene. These keep the pieces that have to agree with
 * each other (Node version, output names, released version) from drifting.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function exists(relativePath) {
  return fs.existsSync(path.join(ROOT, relativePath));
}

function trackedFiles() {
  return execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .map((file) => file.trim())
    .filter(Boolean);
}

/** Text files maintained by hand (everything tracked except generated output). */
function handWrittenFiles() {
  return trackedFiles().filter((file) => !file.startsWith('dist/') && exists(file));
}

const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const actionYml = read('action.yml');
const workflow = exists('.github/workflows/self-test.yml')
  ? read('.github/workflows/self-test.yml')
  : '';

function actionRuntimeMajor() {
  const match = actionYml.match(/^\s*using:\s*['"]?node(\d+)['"]?\s*$/m);
  if (!match) throw new Error('action.yml does not declare a node runtime');
  return match[1];
}

describe('package.json metadata', () => {
  test('is private so the action cannot be published to npm by accident', () => {
    expect(pkg.private).toBe(true);
  });

  test('version is on the released v1 line and matches the lockfile', () => {
    expect(pkg.version).toMatch(/^1\.\d+\.\d+$/);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[''].version).toBe(pkg.version);
  });

  test('main points at the bundled action entry point', () => {
    const entry = actionYml.match(/^\s*main:\s*['"]?([^'"\s]+)['"]?\s*$/m)[1];
    expect(pkg.main).toBe(entry);
    expect(exists(pkg.main)).toBe(true);
  });

  test('engines matches the action runtime', () => {
    expect(pkg.engines).toEqual({ node: `>=${actionRuntimeMajor()}` });
    expect(lock.packages[''].engines).toEqual(pkg.engines);
  });

  test('declares repository, bugs and homepage', () => {
    expect(pkg.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/zachisfine/flaky-gate.git',
    });
    expect(pkg.bugs).toEqual({ url: 'https://github.com/zachisfine/flaky-gate/issues' });
    expect(pkg.homepage).toBe('https://github.com/zachisfine/flaky-gate#readme');
  });

  test.each([
    'lint',
    'format',
    'format:check',
    'clean',
    'check-dist',
    'build',
    'test',
    'test:coverage',
  ])('defines the %s script', (name) => {
    expect(typeof pkg.scripts[name]).toBe('string');
    expect(pkg.scripts[name].length).toBeGreaterThan(0);
  });
});

describe('check-dist script', () => {
  test('empties dist before rebuilding so files the build no longer emits are caught', () => {
    expect(pkg.scripts.clean).toBe('node scripts/clean-dist.js');
    expect(pkg.scripts['check-dist'].split(' && ')).toEqual([
      'npm run clean',
      'npm run build',
      'node scripts/check-dist.js',
    ]);
  });

  test('build writes only into dist, the directory that is cleaned and checked', () => {
    const outputs = [...pkg.scripts.build.matchAll(/ -o (\S+)/g)].map((m) => m[1]);
    expect(outputs).toEqual(['dist', 'dist/post']);
  });
});

describe('Node version', () => {
  test('.node-version matches the action runtime', () => {
    expect(read('.node-version').trim()).toBe(actionRuntimeMajor());
  });

  const NODE_20 = /node(?:\.?js)?[ @-]?(?:version: ['"]?)?v?20\b/i;

  test.each([
    'Node 20',
    'node20',
    'Node.js 20',
    'Node.js v20',
    'nodejs 20',
    'NodeJS v20',
    'Node v20',
    'node@20',
    "using: 'node20'",
    'node-version: 20',
    "node-version: '20'",
    'node-version: "20.x"',
  ])('the Node 20 pattern matches %j', (sample) => {
    expect(NODE_20.test(sample)).toBe(true);
  });

  test.each([
    'Node 24',
    'node24',
    'Node.js v24',
    'node@24',
    "node-version: '24'",
    'Node 200',
    'Node.js 2024',
    'node 2.0',
    '20 nodes',
    'the last 20 runs',
  ])('the Node 20 pattern does not match %j', (sample) => {
    expect(NODE_20.test(sample)).toBe(false);
  });

  test('no Node 20 references remain in docs, workflow or source comments', () => {
    const files = handWrittenFiles().filter(
      (file) => /\.(md|ya?ml)$/.test(file) || file.startsWith('src/')
    );
    const offenders = files.filter((file) => NODE_20.test(read(file)));
    expect(offenders).toEqual([]);
  });
});

describe('test coverage', () => {
  const METRICS = ['statements', 'branches', 'functions', 'lines'];

  test('is measured over all of src and scripts, with no file left out', () => {
    // The README names both directories; dropping either here would also make
    // the global threshold easier to meet.
    expect([...pkg.jest.collectCoverageFrom].sort()).toEqual(['scripts/**/*.js', 'src/**/*.js']);
    expect(pkg.jest.collectCoverageFrom.filter((pattern) => pattern.startsWith('!'))).toEqual([]);
    expect(pkg.jest.coveragePathIgnorePatterns).toBeUndefined();
  });

  test('has a threshold of at least 80% for every metric', () => {
    const thresholds = pkg.jest.coverageThreshold.global;
    expect(Object.keys(thresholds).sort()).toEqual([...METRICS].sort());
    for (const metric of METRICS) expect(thresholds[metric]).toBeGreaterThanOrEqual(80);
  });

  test('the test:coverage script is the one that enforces it', () => {
    expect(pkg.scripts['test:coverage']).toBe('jest --coverage');
  });
});

describe('action.yml outputs', () => {
  function declaredOutputs() {
    const block = actionYml.match(/^outputs:\n((?:(?: +.*)?\n)+)/m);
    if (!block) return {};
    const outputs = {};
    let current = null;
    for (const line of block[1].split('\n')) {
      const name = line.match(/^ {2}([\w-]+):\s*$/);
      const prop = line.match(/^ {4}([\w-]+):\s*(.*)$/);
      if (name) {
        current = name[1];
        outputs[current] = {};
      } else if (prop && current) {
        outputs[current][prop[1]] = prop[2];
      }
    }
    return outputs;
  }

  function outputsSetInCode() {
    return [...read('src/gate.js').matchAll(/core\.setOutput\('([^']+)'/g)].map((m) => m[1]);
  }

  test('declares exactly the outputs the action sets', () => {
    const inCode = outputsSetInCode();
    expect(inCode.length).toBeGreaterThan(0);
    expect(Object.keys(declaredOutputs()).sort()).toEqual([...inCode].sort());
  });

  test('each output has a description and no composite-only value', () => {
    for (const [name, props] of Object.entries(declaredOutputs())) {
      expect({ name, keys: Object.keys(props) }).toEqual({ name, keys: ['description'] });
      expect(props.description.length).toBeGreaterThan(0);
    }
  });

  test('README documents every declared output', () => {
    const readme = read('README.md');
    for (const name of Object.keys(declaredOutputs())) {
      expect(readme).toContain(`\`${name}\``);
    }
  });
});

describe('self-test workflow', () => {
  test('restricts the token to read-only contents', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n/m);
  });

  test('cancels superseded runs', () => {
    expect(workflow).toMatch(/^concurrency:\n {2}group: .*github\.workflow.*github\.ref/m);
    expect(workflow).toMatch(/^ {2}cancel-in-progress: true$/m);
  });

  test('bounds the job with a timeout', () => {
    expect(workflow).toMatch(/^ {4}timeout-minutes: \d+$/m);
  });

  test('does not persist checkout credentials', () => {
    expect(workflow).toMatch(/persist-credentials: false/);
  });

  test('pins every third-party action to a full commit SHA with a version comment', () => {
    const uses = [...workflow.matchAll(/^\s*(?:- )?uses: (\S+)(.*)$/gm)]
      .map((m) => ({ ref: m[1], rest: m[2] }))
      .filter(({ ref }) => !ref.startsWith('./'));
    expect(uses.length).toBeGreaterThan(0);
    for (const { ref, rest } of uses) {
      expect(ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      expect(rest).toMatch(/^ # v\d+\.\d+\.\d+$/);
    }
  });

  test('takes the Node version from .node-version', () => {
    expect(workflow).toMatch(/node-version-file: ['"]?\.node-version['"]?/);
    expect(workflow).not.toMatch(/node-version: /);
  });

  test('runs lint, format check, tests with coverage and the dist check before dogfooding', () => {
    const order = [
      'npm ci',
      'npm run lint',
      'npm run format:check',
      '- run: npm run test:coverage\n',
      'npm run check-dist',
      'uses: ./',
    ].map((needle) => workflow.indexOf(needle));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('cache keys for the gate state', () => {
  // restore-keys are prefix matches. A prefix that ends in the job id, or in a
  // character a job id may contain, also matches the entries of other jobs
  // ("flaky-gate-test-" matches "flaky-gate-test-e2e-..."), which would then
  // share one history.
  function cacheKeys(text) {
    const keys = [...text.matchAll(/^ +key: (flaky-gate.*)$/gm)].map((m) => m[1]);
    const restore = [...text.matchAll(/^ +restore-keys: \|\n +(flaky-gate.*)$/gm)].map((m) => m[1]);
    return { keys, restore };
  }

  test.each([
    ['README.md', 4, 2],
    ['.github/workflows/self-test.yml', 2, 1],
  ])(
    '%s restores by a prefix that only this job of this workflow has',
    (file, keyCount, restoreCount) => {
      const { keys, restore } = cacheKeys(read(file));
      expect(keys).toHaveLength(keyCount);
      expect(restore).toHaveLength(restoreCount);

      // "/" cannot be part of a job id, so no other job's key starts with the prefix.
      const prefix = 'flaky-gate/${{ github.workflow }}/${{ github.job }}/';
      for (const restoreKey of restore) expect(restoreKey).toBe(prefix);
      for (const key of keys) {
        expect(key).toBe(prefix + '${{ github.run_id }}-${{ github.run_attempt }}');
      }
      expect(read(file)).not.toMatch(/flaky-gate-\$\{\{/);
    }
  );
});

describe('dependabot config', () => {
  test('covers npm and github-actions weekly', () => {
    const config = exists('.github/dependabot.yml') ? read('.github/dependabot.yml') : '';
    expect(config).toMatch(/^version: 2$/m);
    expect(config).toMatch(/package-ecosystem: ['"]?npm['"]?/);
    expect(config).toMatch(/package-ecosystem: ['"]?github-actions['"]?/);
    expect(config.match(/interval: ['"]?weekly['"]?/g)).toHaveLength(2);
  });
});

describe('repository hygiene', () => {
  test('.gitattributes forces LF and marks dist as generated', () => {
    const attributes = exists('.gitattributes') ? read('.gitattributes') : '';
    expect(attributes).toMatch(/^\* text=auto eol=lf$/m);
    expect(attributes).toMatch(/^dist\/\*\* .*linguist-generated(=true)?/m);
  });

  test('.gitignore ignores coverage output', () => {
    expect(read('.gitignore')).toMatch(/^coverage\/$/m);
  });

  test('Prettier ignores generated output', () => {
    const prettierIgnore = exists('.prettierignore') ? read('.prettierignore') : '';
    for (const entry of ['dist/', 'coverage/', 'package-lock.json']) {
      expect(prettierIgnore.split('\n')).toContain(entry);
    }
  });

  test('ESLint flat config globally ignores generated output', () => {
    const config = require('../eslint.config.js');
    expect(Array.isArray(config)).toBe(true);
    // Only an entry whose sole key is `ignores` excludes files from linting altogether.
    const globalIgnores = config
      .filter((entry) => Object.keys(entry).join() === 'ignores')
      .flatMap((entry) => entry.ignores);
    expect(globalIgnores).toEqual(expect.arrayContaining(['dist/', 'coverage/']));
  });

  test('no tracked file starts with a blank line or uses CRLF', () => {
    const offenders = [];
    for (const file of handWrittenFiles()) {
      const text = read(file);
      if (/^\s*\n/.test(text)) offenders.push(`${file}: leading blank line`);
      if (text.includes('\r\n')) offenders.push(`${file}: CRLF line endings`);
    }
    expect(offenders).toEqual([]);
  });
});
