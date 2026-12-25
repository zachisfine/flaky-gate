'use strict';

// Entry point of the action: load the toolkit and hand it to the gate logic,
// which lives in ./gate so it can be tested without the toolkit.

const { run } = require('./gate');

// @actions/core is ESM-only, so it cannot be require()d from this CommonJS
// module. It is loaded with import() instead; the webpackMode hint makes ncc
// inline it so dist stays a single file.
function loadCore() {
  return import(/* webpackMode: "eager" */ '@actions/core');
}

/**
 * The two facts about the run that the gate uses, as the runner provides them.
 */
function runContext(env) {
  return { context: { sha: env.GITHUB_SHA, eventName: env.GITHUB_EVENT_NAME } };
}

/**
 * Load the toolkit and run the gate.
 *
 * Never rejects. An error the gate did not turn into a failed step itself is
 * reported through the toolkit; when the toolkit could not be loaded there is
 * nothing to report through, so the error is printed and the process is marked
 * as failed: the step must not pass because the action could not start.
 *
 * Everything the function touches can be replaced, so that it can be run in a
 * test without the toolkit, the process or the real gate.
 *
 * @param {object} [deps]
 * @param {() => Promise<object>} [deps.loadCore]  resolves with @actions/core
 * @param {(toolkit: {core: object, github: object}) => Promise<void>} [deps.run]  the gate
 * @param {object} [deps.env]      environment of the action; defaults to process.env
 * @param {{exitCode?: number|string}} [deps.process]  receives the exit code;
 *   defaults to the process
 * @param {{error: Function}} [deps.console]  defaults to the console
 */
async function main({
  loadCore: load = loadCore,
  run: runGate = run,
  env = process.env,
  process: proc = process,
  console: logger = console,
} = {}) {
  let core;
  try {
    core = await load();
    await runGate({ core, github: runContext(env) });
  } catch (e) {
    if (core) {
      core.setFailed(e && e.message ? e.message : String(e));
    } else {
      logger.error(e);
      proc.exitCode = 1;
    }
  }
}

// Only when this file is the program: requiring it (a test does) runs nothing.
if (require.main === module) main();

module.exports = { main, runContext };
