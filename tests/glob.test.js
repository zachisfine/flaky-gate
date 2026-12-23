'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { expandGlob, hasMagic, GlobError, MAX_DIRECTORIES, MAX_DEPTH } = require('../src/glob');

/**
 * An in-memory directory tree. `tree` maps a name to a nested object (a
 * directory), to 'link' or ['link', { ... }] (a symbolic link to a directory,
 * the second with the contents of that directory) or to anything else (a
 * file). As with fs.readdirSync, a link is not reported as a directory.
 * Returns a listDir for expandGlob plus the directories it was asked for.
 */
function fakeFs(tree, sep = '/') {
  const listed = [];
  const entry = (name, value) => ({
    name,
    isDirectory: () => typeof value === 'object' && !Array.isArray(value),
    isSymbolicLink: () => value === 'link' || Array.isArray(value),
  });
  const target = (value) => (Array.isArray(value) ? value[1] : value);
  const listDir = (dir) => {
    listed.push(dir);
    let node = tree;
    for (const part of dir.split(sep).filter((p) => p && p !== '.')) {
      node = node && typeof node === 'object' ? target(node[part]) : undefined;
    }
    if (!node || typeof node !== 'object') return [];
    return Object.keys(node)
      .sort()
      .map((name) => entry(name, node[name]));
  };
  return { listDir, listed };
}

const TREE = {
  'junit.xml': 1,
  '.hidden.xml': 1,
  reports: {
    'TEST-a.xml': 1,
    'TEST-b.xml': 1,
    'TEST-c.txt': 1,
    'notes.md': 1,
    'TEST-dir.xml': {},
    nested: { 'TEST-d.xml': 1, deeper: { 'TEST-e.xml': 1 } },
  },
  modules: {
    one: { target: { 'surefire-reports': { 'TEST-One.xml': 1 } } },
    two: { target: { 'surefire-reports': { 'TEST-Two.xml': 1, 'TEST-Two2.xml': 1 } } },
    three: { 'README.md': 1 },
  },
  node_modules: { pkg: { 'TEST-dep.xml': 1 } },
  '.git': { 'TEST-git.xml': 1 },
  linked: 'link',
};

const expand = (pattern, options = {}) =>
  expandGlob(pattern, { platform: 'linux', ...fakeFs(TREE), ...options });

describe('hasMagic', () => {
  test.each([
    ['junit.xml', false],
    ['out/results.xml', false],
    ['reports/[a].xml', false],
    ['reports/*.xml', true],
    ['TEST-?.xml', true],
    ['**/junit.xml', true],
  ])('%j -> %j', (pattern, expected) => {
    expect(hasMagic(pattern)).toBe(expected);
  });
});

describe('expandGlob', () => {
  test('"*" matches within one path segment, files only', () => {
    expect(expand('reports/TEST-*.xml')).toEqual(['reports/TEST-a.xml', 'reports/TEST-b.xml']);
    expect(expand('reports/*')).toEqual([
      'reports/TEST-a.xml',
      'reports/TEST-b.xml',
      'reports/TEST-c.txt',
      'reports/notes.md',
    ]);
    expect(expand('*.xml')).toEqual(['junit.xml']);
  });

  test('"?" matches exactly one character', () => {
    expect(expand('reports/TEST-?.xml')).toEqual(['reports/TEST-a.xml', 'reports/TEST-b.xml']);
    expect(expand('reports/TEST-??.xml')).toEqual([]);
    expect(expand('reports/TEST-?.x?l')).toEqual(['reports/TEST-a.xml', 'reports/TEST-b.xml']);
  });

  test('a wildcard can stand for a directory', () => {
    expect(expand('modules/*/target/surefire-reports/TEST-*.xml')).toEqual([
      'modules/one/target/surefire-reports/TEST-One.xml',
      'modules/two/target/surefire-reports/TEST-Two.xml',
      'modules/two/target/surefire-reports/TEST-Two2.xml',
    ]);
  });

  test('"**" matches any number of directories, including none', () => {
    expect(expand('reports/**/TEST-*.xml')).toEqual([
      'reports/TEST-a.xml',
      'reports/TEST-b.xml',
      'reports/nested/TEST-d.xml',
      'reports/nested/deeper/TEST-e.xml',
    ]);
    expect(expand('**/surefire-reports/TEST-*.xml')).toEqual([
      'modules/one/target/surefire-reports/TEST-One.xml',
      'modules/two/target/surefire-reports/TEST-Two.xml',
      'modules/two/target/surefire-reports/TEST-Two2.xml',
    ]);
    expect(expand('**/**/junit.xml')).toContain('junit.xml');
  });

  test('"**" does not search node_modules, dot-directories or symbolic links', () => {
    const { listDir, listed } = fakeFs(TREE);
    const found = expandGlob('**/TEST-*.xml', { listDir, platform: 'linux' });
    expect(found).not.toContain('node_modules/pkg/TEST-dep.xml');
    expect(found).not.toContain('.git/TEST-git.xml');
    expect(listed).not.toContain('node_modules');
    expect(listed).not.toContain('.git');
    expect(listed).not.toContain('linked');
    // Naming them is still possible.
    expect(expand('node_modules/*/TEST-*.xml')).toEqual(['node_modules/pkg/TEST-dep.xml']);
    expect(expand('.git/TEST-*.xml')).toEqual(['.git/TEST-git.xml']);
  });

  test('"*" goes through a symbolic link to a directory, "**" does not', () => {
    const tree = {
      modules: {
        real: { 'TEST-real.xml': 1 },
        linked: ['link', { 'TEST-linked.xml': 1, deeper: { 'TEST-deep.xml': 1 } }],
        'TEST-link.xml': ['link', {}],
      },
    };
    const run = (pattern) => {
      const { listDir, listed } = fakeFs(tree);
      return { found: expandGlob(pattern, { listDir, platform: 'linux' }), listed };
    };

    // A segment with a wildcard may name the link, like a plain segment can.
    expect(run('modules/*/TEST-*.xml').found).toEqual([
      'modules/linked/TEST-linked.xml',
      'modules/real/TEST-real.xml',
    ]);
    expect(run('modules/l?nked/*/TEST-*.xml').found).toEqual([
      'modules/linked/deeper/TEST-deep.xml',
    ]);
    expect(run('modules/linked/TEST-*.xml').found).toEqual(['modules/linked/TEST-linked.xml']);

    // "**" stays out of it, so that a link back up the tree cannot make it loop.
    const everywhere = run('modules/**/TEST-*.xml');
    expect(everywhere.found).toEqual(['modules/TEST-link.xml', 'modules/real/TEST-real.xml']);
    expect(everywhere.listed).not.toContain('modules/linked');
  });

  test('a trailing "**" means every file below', () => {
    expect(expand('reports/nested/**')).toEqual([
      'reports/nested/TEST-d.xml',
      'reports/nested/deeper/TEST-e.xml',
    ]);
  });

  test('names starting with a dot need a pattern segment starting with a dot', () => {
    expect(expand('*.xml')).not.toContain('.hidden.xml');
    expect(expand('.*.xml')).toEqual(['.hidden.xml']);
    expect(expand('?hidden.xml')).toEqual([]);
  });

  test('characters special to regular expressions are literal', () => {
    const tree = { 'a+b(1).xml': 1, 'aab1.xml': 1, 'x.xml': 1, xxxml: 1, '[a].xml': 1, 'a.xml': 1 };
    const run = (pattern) => expandGlob(pattern, { platform: 'linux', ...fakeFs(tree) });
    expect(run('a+b(1)*.xml')).toEqual(['a+b(1).xml']);
    expect(run('x.x*')).toEqual(['x.xml']);
    expect(run('[a]*.xml')).toEqual(['[a].xml']);
  });

  test('plain segments after a wildcard are appended without looking', () => {
    expect(expand('modules/*/README.md')).toEqual([
      'modules/one/README.md',
      'modules/three/README.md',
      'modules/two/README.md',
    ]);
  });

  test('a pattern that matches nothing, or starts in a missing directory, gives no paths', () => {
    expect(expand('reports/*.json')).toEqual([]);
    expect(expand('missing/*.xml')).toEqual([]);
    expect(expand('junit.xml/*.xml')).toEqual([]);
  });

  test('the root is prepended and taken literally', () => {
    const { listDir, listed } = fakeFs({ 'w*rk': TREE });
    expect(expandGlob('reports/TEST-*.xml', { listDir, root: 'w*rk', platform: 'linux' })).toEqual([
      'w*rk/reports/TEST-a.xml',
      'w*rk/reports/TEST-b.xml',
    ]);
    expect(listed).toEqual(['w*rk/reports']);
  });

  test('an absolute pattern stays absolute', () => {
    const { listDir, listed } = fakeFs({ srv: { 'a.xml': 1 } });
    expect(expandGlob('/srv/*.xml', { listDir, platform: 'linux' })).toEqual(['/srv/a.xml']);
    expect(listed).toEqual(['/srv']);
  });

  test('the current directory is listed as "."', () => {
    const { listDir, listed } = fakeFs(TREE);
    expandGlob('*.xml', { listDir, platform: 'linux' });
    expect(listed).toEqual(['.']);
  });

  test('a backslash separates segments on Windows only', () => {
    const windows = fakeFs({ reports: { 'TEST-a.xml': 1 } }, '\\');
    expect(
      expandGlob('reports\\TEST-*.xml', { listDir: windows.listDir, platform: 'win32' })
    ).toEqual(['reports\\TEST-a.xml']);

    const posix = fakeFs({ 'reports\\TEST-a.xml': 1, reports: { 'TEST-a.xml': 1 } });
    expect(
      expandGlob('reports\\TEST-*.xml', { listDir: posix.listDir, platform: 'linux' })
    ).toEqual(['reports\\TEST-a.xml']);
  });

  test('each directory is read once and every match is returned once', () => {
    const { listDir, listed } = fakeFs(TREE);
    const found = expandGlob('**/nested/**/TEST-*.xml', { listDir, platform: 'linux' });
    expect(found).toEqual(['reports/nested/TEST-d.xml', 'reports/nested/deeper/TEST-e.xml']);
    expect(new Set(listed).size).toBe(listed.length);
  });

  test('a pattern that would search too many directories is rejected', () => {
    const directory = (name) => ({ name, isDirectory: () => true, isSymbolicLink: () => false });
    // A wide tree: 200 directories, each with 200 directories, four levels down.
    const names = Array.from({ length: 200 }, (_, i) => directory(`d${i}`));
    const wide = (dir) => (dir.split('/').length > 3 ? [] : names);
    let calls = 0;
    const listDir = (dir) => {
      calls += 1;
      return wide(dir);
    };
    expect(() => expandGlob('**/x*.xml', { listDir, platform: 'linux' })).toThrow(GlobError);
    expect(calls).toBe(MAX_DIRECTORIES);
    expect(() => expandGlob('**/x*.xml', { listDir: wide, platform: 'linux' })).toThrow(
      `the pattern "**/x*.xml" is too broad: it searches more than ${MAX_DIRECTORIES} directories`
    );
  });

  test('a tree deeper than any real one is rejected instead of overflowing the stack', () => {
    const directory = (name) => ({ name, isDirectory: () => true, isSymbolicLink: () => false });
    const listDir = () => [directory('a')];
    expect(() => expandGlob('**/x*.xml', { listDir, platform: 'linux' })).toThrow(GlobError);
    expect(() => expandGlob('**/x*.xml', { listDir, platform: 'linux' })).toThrow(
      `the pattern "**/x*.xml" is too broad: it reaches directories nested more than ${MAX_DEPTH} levels deep`
    );
  });

  test('works against a real directory tree', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-glob-'));
    try {
      fs.mkdirSync(path.join(root, 'build', 'test-results', 'test'), { recursive: true });
      fs.mkdirSync(path.join(root, 'build', 'test-results', 'integrationTest'), {
        recursive: true,
      });
      fs.writeFileSync(path.join(root, 'build', 'test-results', 'test', 'TEST-A.xml'), '');
      fs.writeFileSync(path.join(root, 'build', 'test-results', 'test', 'TEST-B.xml'), '');
      fs.writeFileSync(path.join(root, 'build', 'test-results', 'test', 'other.bin'), '');
      fs.writeFileSync(
        path.join(root, 'build', 'test-results', 'integrationTest', 'TEST-C.xml'),
        ''
      );
      const listDir = (dir) => {
        try {
          return fs
            .readdirSync(dir, { withFileTypes: true })
            .sort((a, b) => (a.name < b.name ? -1 : 1));
        } catch {
          return [];
        }
      };
      const found = expandGlob('build/test-results/*/TEST-*.xml', { listDir, root });
      expect(found.map((file) => path.relative(root, file).split(path.sep).join('/'))).toEqual([
        'build/test-results/integrationTest/TEST-C.xml',
        'build/test-results/test/TEST-A.xml',
        'build/test-results/test/TEST-B.xml',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
