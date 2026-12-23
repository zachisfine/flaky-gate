'use strict';

/**
 * Fails when the committed bundle differs from a fresh build.
 *
 * Run it right after a build into an emptied output directory (the
 * `check-dist` npm script cleans, builds and then runs this). `git status` is
 * used rather than `git diff` so that files the build newly emits, which are
 * untracked, are reported as well as modified ones, and committed files the
 * build no longer emits are reported as deleted. Untracked and ignored files
 * are requested explicitly so that a newly emitted file is reported whatever
 * `status.showUntrackedFiles` is set to and even when the caller's ignore
 * rules (a global excludes file, `.git/info/exclude`) cover the output
 * directory. Only the working tree is compared with the index, so a rebuilt
 * bundle that is already staged for commit passes.
 *
 * git runs in the repository root, which is resolved from this file's
 * location the same way `clean-dist.js` resolves it, so the check looks at
 * the same directory whatever the caller's working directory is.
 */

const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DIR = 'dist';
const STATUS_ARGS = ['status', '--porcelain', '--untracked-files=all', '--ignored'];

function defaultRunGit(args, { cwd } = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

/**
 * Parse `git status --porcelain` output into `{ state, file }` entries for
 * paths whose working tree copy differs from the index (or is untracked or
 * ignored).
 */
function parseStatus(stdout) {
  return String(stdout || '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '' && line[1] !== ' ')
    .map((line) => ({ state: line.slice(0, 2).trim(), file: line.slice(3) }));
}

function checkDist({
  runGit = defaultRunGit,
  log = console.log,
  error = console.error,
  dir = DEFAULT_DIR,
  root = ROOT,
} = {}) {
  const result = runGit([...STATUS_ARGS, '--', dir], { cwd: root });

  if (result.error) {
    throw new Error(`git status failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || '').trim();
    throw new Error(`git status failed with exit code ${result.status}${detail && `: ${detail}`}`);
  }

  const changed = parseStatus(result.stdout);
  if (changed.length === 0) {
    log(`${dir}/ is up to date with the sources.`);
    return { ok: true, changed };
  }

  error(`${dir}/ does not match a fresh build of the sources:`);
  for (const { state, file } of changed) {
    error(`  ${state.padEnd(2)} ${file}`);
  }
  error('');
  error(`Run "npm run clean && npm run build" and commit the resulting changes in ${dir}/.`);
  return { ok: false, changed };
}

if (require.main === module) {
  try {
    process.exitCode = checkDist().ok ? 0 : 1;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
  }
}

module.exports = { checkDist, parseStatus };
