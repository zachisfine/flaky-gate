'use strict';

/**
 * Fails when the committed bundle differs from a fresh build.
 *
 * Run it right after a build into an emptied output directory (the
 * `check-dist` npm script cleans, builds and then runs this). `git status` is
 * used rather than `git diff` so that files the build newly emits, which are
 * untracked, are reported as well as modified ones, and committed files the
 * build no longer emits are reported as deleted. Untracked files are requested
 * explicitly so the result does not depend on `status.showUntrackedFiles` in
 * the caller's git config. Only the working tree is compared with the index,
 * so a rebuilt bundle that is already staged for commit passes.
 */

const { spawnSync } = require('child_process');

const DEFAULT_DIR = 'dist';

function defaultRunGit(args) {
  return spawnSync('git', args, { encoding: 'utf8' });
}

/**
 * Parse `git status --porcelain` output into `{ state, file }` entries for
 * paths whose working tree copy differs from the index (or is untracked).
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
} = {}) {
  const result = runGit(['status', '--porcelain', '--untracked-files=all', '--', dir]);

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
