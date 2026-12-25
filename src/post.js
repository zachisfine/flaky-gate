'use strict';

// Entry point of the post step: load the toolkit and hand it, with the real
// fetch and environment, to the comment logic in ./comment, which can be
// tested without any of them.

const { postReport } = require('./comment');
const { logSafe } = require('./sanitize');

// @actions/core is ESM-only, so it cannot be require()d from this CommonJS
// module. It is loaded with import() instead; the webpackMode hint makes ncc
// inline it so dist stays a single file.
function loadCore() {
  return import(/* webpackMode: "eager" */ '@actions/core');
}

/**
 * Load the toolkit and post the report.
 *
 * Never rejects and never sets an exit code: the post step reports, and
 * whatever goes wrong in it is a warning that leaves the job as it is. The
 * warning goes through the toolkit, or to the console when the toolkit itself
 * could not be loaded.
 *
 * Everything the function touches can be replaced, so that it can be run in a
 * test without the toolkit, the network or the process.
 *
 * @param {object} [deps]
 * @param {() => Promise<object>} [deps.loadCore]  resolves with @actions/core
 * @param {(deps: {core: object, fetch: Function, env: object}) => Promise<unknown>} [deps.postReport]
 *   posts the comment (see ./comment)
 * @param {Function} [deps.fetch]  the Fetch API function; defaults to the global one
 * @param {object} [deps.env]      environment of the action; defaults to process.env
 * @param {{warn: Function}} [deps.console]  defaults to the console
 */
async function main({
  loadCore: load = loadCore,
  postReport: post = postReport,
  fetch = globalThis.fetch,
  env = process.env,
  console: logger = console,
} = {}) {
  let core;
  try {
    core = await load();
    await post({ core, fetch, env });
  } catch (e) {
    const message = `Post step error: ${e && e.message ? e.message : String(e)}`;
    if (core) {
      core.warning(message);
    } else {
      logger.warn(logSafe(message));
    }
  }
}

// Only when this file is the program: requiring it (a test does) runs nothing.
if (require.main === module) main();

module.exports = { main };
