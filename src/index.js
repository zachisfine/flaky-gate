'use strict';

// Entry point of the action: load the toolkit and hand it to the gate logic,
// which lives in ./gate so it can be tested without the toolkit.

const { run } = require('./gate');

// @actions/core is ESM-only, so it cannot be require()d from this CommonJS
// module. It is loaded with import() instead; the webpackMode hint makes ncc
// inline it so dist stays a single file.
async function loadToolkit() {
  return {
    core: await import(/* webpackMode: "eager" */ '@actions/core'),
    // The two facts about the run that the gate uses, as the runner provides them.
    github: {
      context: { sha: process.env.GITHUB_SHA, eventName: process.env.GITHUB_EVENT_NAME },
    },
  };
}

let toolkit;

loadToolkit()
  .then((loaded) => {
    toolkit = loaded;
    return run(toolkit);
  })
  .catch((e) => {
    const message = e && e.message ? e.message : String(e);
    if (toolkit) {
      toolkit.core.setFailed(message);
    } else {
      console.error(e);
      process.exitCode = 1;
    }
  });
