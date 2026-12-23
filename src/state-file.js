'use strict';

/**
 * What the history and quarantine stores share: writing a JSON state file so
 * that it is either the old contents or the new ones, never a part of either.
 */

const fs = require('fs');
const path = require('path');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Name of the temporary file a state file is written to before it is renamed. */
function temporaryPath(file) {
  return `${file}.tmp`;
}

/** Symbolic links followed from one state file path before giving up. */
const MAX_LINKS = 40;

/**
 * The file that writing to `file` changes: `file` itself, or what it leads to
 * when it is a symbolic link (a state file linked into a directory that
 * outlives the job, say). A link whose target does not exist yet is followed
 * as well, so that the first write creates the target instead of replacing the
 * link. Whatever cannot be resolved is left to the write to report.
 */
function writeTarget(file, io) {
  let target = file;
  for (let followed = 0; followed < MAX_LINKS; followed += 1) {
    try {
      return io.realpathSync(target);
    } catch {
      // Not there (yet), or not resolvable: see whether it is a link itself.
    }
    let link;
    try {
      link = io.readlinkSync(target);
    } catch {
      return target;
    }
    target = path.resolve(path.dirname(target), link);
  }
  return file;
}

/**
 * Write `data` as JSON to `file`, creating missing parent directories.
 *
 * The bytes go to a temporary file next to the target, which is then renamed
 * over it: a job that is cancelled or killed while writing leaves the previous
 * file intact instead of a truncated one. The temporary file has a fixed name,
 * so one left behind by a killed job is simply overwritten by the next write.
 *
 * When `file` is a symbolic link, the target is the file the link leads to:
 * the temporary file is written next to that file and renamed over it, and the
 * link stays a link. Renaming over `file` itself would replace the link with a
 * regular file and leave the linked file with its old contents.
 *
 * @param {string} file
 * @param {unknown} data  anything JSON.stringify accepts
 * @param {object} [io]   file system functions; defaults to `fs`
 * @throws the file system error when the directory, the temporary file or the
 *   rename fails; the target is then unchanged and no temporary file is left.
 *   A link to a file in a directory that does not exist fails that way too.
 */
function writeJsonFile(file, data, io = fs) {
  const text = JSON.stringify(data, null, 2);
  io.mkdirSync(path.dirname(file), { recursive: true });
  const target = writeTarget(file, io);
  const temporary = temporaryPath(target);
  try {
    io.writeFileSync(temporary, text);
    io.renameSync(temporary, target);
  } catch (e) {
    try {
      io.rmSync(temporary, { force: true });
    } catch {
      // The write error is the one worth reporting.
    }
    throw e;
  }
}

module.exports = { isPlainObject, temporaryPath, writeJsonFile };
