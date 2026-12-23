'use strict';

/**
 * Removes the build output directory.
 *
 * `ncc build` writes into an existing directory without emptying it, so a
 * committed file that the build no longer emits would survive a rebuild
 * untouched. `check-dist` runs this first: such a file then shows up as
 * deleted in `git status` and fails the check.
 *
 * Usage: node scripts/clean-dist.js [dir]
 * `dir` is resolved against the repository root and defaults to `dist`.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DIR = 'dist';

function cleanDist({ root = ROOT, dir = DEFAULT_DIR, rm = fs.rmSync } = {}) {
  const target = path.resolve(root, dir);
  const relative = path.relative(root, target);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`);
  if (relative === '' || outside || path.isAbsolute(relative)) {
    throw new Error(`refusing to remove ${target}: not a directory inside ${root}`);
  }
  rm(target, { recursive: true, force: true });
  return target;
}

if (require.main === module) {
  try {
    const dir = process.argv[2];
    cleanDist(dir === undefined ? {} : { dir });
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
  }
}

module.exports = { cleanDist };
