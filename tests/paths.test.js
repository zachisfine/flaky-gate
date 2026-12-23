'use strict';

const path = require('path');

const { resolveInputPath } = require('../src/paths');

describe('resolveInputPath', () => {
  const workspace = path.resolve('some', 'workspace');

  test('a relative path is resolved against the workspace', () => {
    expect(resolveInputPath(workspace, 'state/history.json')).toBe(
      path.join(workspace, 'state', 'history.json')
    );
    expect(resolveInputPath(workspace, './history.json')).toBe(
      path.join(workspace, 'history.json')
    );
    expect(resolveInputPath(workspace, '.')).toBe(workspace);
  });

  test('a relative path may leave the workspace', () => {
    expect(resolveInputPath(workspace, '../shared/q.json')).toBe(
      path.join(path.dirname(workspace), 'shared', 'q.json')
    );
  });

  test('an absolute path is used exactly as written', () => {
    // Joined by hand: path.join would normalise the ".." segment away, and a
    // path in normal form cannot tell "as written" from "resolved".
    const absolute = [path.resolve('elsewhere'), 'x', '..', 'history.json'].join(path.sep);
    expect(absolute).toContain(`${path.sep}..${path.sep}`);
    expect(path.resolve(absolute)).not.toBe(absolute);
    expect(resolveInputPath(workspace, absolute)).toBe(absolute);
  });
});
