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

let core;

loadCore()
  .then((loaded) => {
    core = loaded;
    return postReport({ core, fetch: globalThis.fetch, env: process.env });
  })
  .catch((e) => {
    // The post step reports and never fails the job: no exit code is set.
    const message = `Post step error: ${e && e.message ? e.message : String(e)}`;
    if (core) {
      core.warning(message);
    } else {
      console.warn(logSafe(message));
    }
  });
