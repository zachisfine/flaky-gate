'use strict';

// Entry point of the action: load the toolkit and hand it to the gate logic,
// which lives in ./gate so it can be tested without the toolkit.

const { run } = require('./gate');

// The @actions/* toolkit packages are ESM-only, so they cannot be require()d
// from this CommonJS module. They are loaded with import() instead; the
// webpackMode hint makes ncc inline them so dist stays a single file.
async function loadToolkit() {
  return {
    core: await import(/* webpackMode: "eager" */ '@actions/core'),
    exec: await import(/* webpackMode: "eager" */ '@actions/exec'),
    github: await import(/* webpackMode: "eager" */ '@actions/github'),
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
