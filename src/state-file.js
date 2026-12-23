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

/**
 * Write `data` as JSON to `file`, creating missing parent directories.
 *
 * The bytes go to a temporary file next to the target, which is then renamed
 * over it: a job that is cancelled or killed while writing leaves the previous
 * file intact instead of a truncated one. The temporary file has a fixed name,
 * so one left behind by a killed job is simply overwritten by the next write.
 *
 * @param {string} file
 * @param {unknown} data  anything JSON.stringify accepts
 * @param {object} [io]   file system functions; defaults to `fs`
 * @throws the file system error when the directory, the temporary file or the
 *   rename fails; the target is then unchanged and no temporary file is left
 */
function writeJsonFile(file, data, io = fs) {
  const text = JSON.stringify(data, null, 2);
  io.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = temporaryPath(file);
  try {
    io.writeFileSync(temporary, text);
    io.renameSync(temporary, file);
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
