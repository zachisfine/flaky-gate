'use strict';

/**
 * Minimal file name pattern expansion for the `result-file` input and the
 * auto-detected report locations. Dependency-free.
 *
 * A pattern is a path whose segments may contain
 *
 *   `*`   any run of characters within one path segment,
 *   `?`   one character within one path segment,
 *   `**`  as a whole segment: any number of directories, including none.
 *
 * A name that starts with a dot is only matched by a segment that starts with
 * a dot. `**` does not descend into `node_modules`, into directories whose
 * name starts with a dot, or through symbolic links, so a broad pattern cannot
 * wander into dependency trees or loop.
 *
 * Reading directories is left to the caller (`listDir`), which also decides
 * what an unreadable directory means.
 */

const path = require('path');

/** Directories listed for one pattern before it is rejected as too broad. */
const MAX_DIRECTORIES = 20000;

/** How many directory levels `**` goes down before the pattern is rejected. */
const MAX_DEPTH = 256;

/** The pattern would have to search too many directories, or too deep. */
class GlobError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GlobError';
  }
}

/** True when `pattern` contains a wildcard, i.e. is not a plain path. */
function hasMagic(pattern) {
  return /[*?]/.test(pattern);
}

/** Matcher for one path segment with `*` / `?` in it. */
function segmentMatcher(segment) {
  const source = segment
    // Several stars in a row match the same names as one.
    .replace(/\*+/g, '*')
    .split('')
    .map((char) => {
      if (char === '*') return '[^/\\\\]*';
      if (char === '?') return '[^/\\\\]';
      return char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  const matchesDotFiles = segment.startsWith('.');
  const re = new RegExp(`^${source}$`);
  return (name) => (matchesDotFiles || !name.startsWith('.')) && re.test(name);
}

function isSearchable(name) {
  return name !== 'node_modules' && !name.startsWith('.');
}

/**
 * Split a pattern into the literal directory it starts with and the segments
 * after it, the first of which has a wildcard.
 */
function splitPattern(pattern, platform) {
  const normalized = platform === 'win32' ? pattern.replace(/\\/g, '/') : pattern;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const root = pathApi.parse(normalized).root;
  const segments = normalized.slice(root.length).split('/').filter(Boolean);

  const firstMagic = segments.findIndex(hasMagic);
  const literal = segments.slice(0, firstMagic);
  const rest = [];
  for (const segment of segments.slice(firstMagic)) {
    // "**/**" is "**"; "a**" is an ordinary segment.
    if (segment === '**' && rest[rest.length - 1] === '**') continue;
    rest.push(segment);
  }
  // A trailing "**" means everything below.
  if (rest[rest.length - 1] === '**') rest.push('*');
  return { base: literal.length > 0 || root ? pathApi.join(root, ...literal) : '', rest };
}

/**
 * Expand `pattern` into the paths it matches, sorted within each directory.
 *
 * The last segment matches anything that is not a directory; whether a match
 * is a readable regular file is for the caller to check. When the pattern ends
 * in plain segments after a wildcard (`reports/<any>/junit.xml`), those are appended to
 * every matching directory without checking that the result exists.
 *
 * @param {string} pattern  must contain a wildcard (see hasMagic)
 * @param {object} options
 * @param {(dir: string) => Array<{name: string, isDirectory(): boolean, isSymbolicLink(): boolean}>} options.listDir
 *   entries of a directory, in the order wanted; an empty list for a directory
 *   that does not exist or cannot be read
 * @param {string} [options.root]      directory the pattern is relative to; it
 *   is taken literally, wildcards in it mean nothing
 * @param {string} [options.platform]  defaults to process.platform
 * @returns {string[]} matching paths: `root` joined with the match, or, without
 *   a root, the match written the way the pattern is (relative stays relative)
 * @throws {GlobError} when the pattern is too broad to search: more than
 *   MAX_DIRECTORIES directories, or `**` going more than MAX_DEPTH levels down
 */
function expandGlob(pattern, { listDir, root = '', platform = process.platform }) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const { base, rest } = splitPattern(pattern, platform);
  const start = root ? pathApi.join(root, base) : base;
  const matchers = rest.map((segment) =>
    segment === '**' || !hasMagic(segment) ? null : segmentMatcher(segment)
  );

  const matches = new Set();
  // Each directory is read once, however many parts of the pattern look at it.
  const listings = new Map();
  const list = (dir) => {
    if (!listings.has(dir)) {
      if (listings.size >= MAX_DIRECTORIES) {
        throw new GlobError(
          `the pattern "${pattern}" is too broad: it searches more than ${MAX_DIRECTORIES} directories`
        );
      }
      listings.set(dir, listDir(dir === '' ? '.' : dir));
    }
    return listings.get(dir);
  };
  const join = (dir, name) => (dir === '' ? name : pathApi.join(dir, name));

  const walk = (dir, index, depth) => {
    const segment = rest[index];
    const last = index === rest.length - 1;

    if (segment === '**') {
      if (depth > MAX_DEPTH) {
        throw new GlobError(
          `the pattern "${pattern}" is too broad: it reaches directories nested more than ${MAX_DEPTH} levels deep`
        );
      }
      walk(dir, index + 1, depth);
      for (const entry of list(dir)) {
        if (entry.isDirectory() && isSearchable(entry.name)) {
          walk(join(dir, entry.name), index, depth + 1);
        }
      }
      return;
    }

    const matchesName = matchers[index];
    if (!matchesName) {
      if (last) matches.add(join(dir, segment));
      else walk(join(dir, segment), index + 1, depth);
      return;
    }
    for (const entry of list(dir)) {
      if (!matchesName(entry.name)) continue;
      if (last) {
        if (!entry.isDirectory()) matches.add(join(dir, entry.name));
      } else if (entry.isDirectory() || entry.isSymbolicLink()) {
        walk(join(dir, entry.name), index + 1, depth);
      }
    }
  };

  walk(start, 0, 0);
  return [...matches];
}

module.exports = { expandGlob, hasMagic, GlobError, MAX_DIRECTORIES, MAX_DEPTH };
