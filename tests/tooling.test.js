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

  test.each(['lint', 'format', 'format:check', 'check-dist', 'build', 'test'])(
    'defines the %s script',
    (name) => {
      expect(typeof pkg.scripts[name]).toBe('string');
      expect(pkg.scripts[name].length).toBeGreaterThan(0);
    }
  );
});

describe('Node version', () => {
  test('.node-version matches the action runtime', () => {
    expect(read('.node-version').trim()).toBe(actionRuntimeMajor());
  });

  test('no Node 20 references remain in docs, workflow or source comments', () => {
    const files = handWrittenFiles().filter(
      (file) => /\.(md|ya?ml)$/.test(file) || file.startsWith('src/')
    );
    const offenders = files.filter((file) =>
      /node[ -]?(?:js )?(?:version: ['"]?)?20\b/i.test(read(file))
    );
    expect(offenders).toEqual([]);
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
    return [...read('src/index.js').matchAll(/core\.setOutput\('([^']+)'/g)].map((m) => m[1]);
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

  test('runs lint, format check, tests and the dist check before dogfooding', () => {
    const order = [
      'npm ci',
      'npm run lint',
      'npm run format:check',
      'npm test',
      'npm run check-dist',
      'uses: ./',
    ].map((needle) => workflow.indexOf(needle));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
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

  test('lint and format configs ignore generated output', () => {
    const prettierIgnore = exists('.prettierignore') ? read('.prettierignore') : '';
    for (const entry of ['dist/', 'coverage/', 'package-lock.json']) {
      expect(prettierIgnore.split('\n')).toContain(entry);
    }
    expect(exists('eslint.config.js')).toBe(true);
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
