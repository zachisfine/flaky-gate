'use strict';

/**
 * How path inputs are resolved.
 *
 * One rule for every path the user gives (`workdir`, `history-file`,
 * `quarantine-file` and each entry of `result-file`): an absolute path is used
 * as it is, and a relative one is resolved against the workspace, the directory
 * the action runs in (GITHUB_WORKSPACE in a normal job). None of them is
 * resolved against `workdir`. This is how `path` inputs of other actions and
 * `working-directory` itself behave, so a path can be copied between steps.
 *
 * Only the built-in locations that are searched when `result-file` is empty
 * are relative to `workdir`: they are not paths the user wrote.
 */

const path = require('path');

/** The absolute path a path input stands for. Absolute values are not rewritten. */
function resolveInputPath(workspace, value) {
  return path.isAbsolute(value) ? value : path.resolve(workspace, value);
}

module.exports = { resolveInputPath };
