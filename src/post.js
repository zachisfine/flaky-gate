

'use strict';

const fs = require('fs');

// The @actions/* toolkit packages are ESM-only, so they cannot be require()d
// from this CommonJS module. They are loaded with import() instead; the
// webpackMode hint makes ncc inline them so dist stays a single file.
let core;
let github;

async function loadToolkit() {
  core = await import(/* webpackMode: "eager" */ '@actions/core');
  github = await import(/* webpackMode: "eager" */ '@actions/github');
}

/**
 * Post-action: post the report as a PR comment if github-token is provided.
 * Uses GITHUB_TOKEN (or the github-token input) via the REST API.
 */

async function post() {
  const token =
    core.getInput('github-token') || process.env.GITHUB_TOKEN || '';

  if (!token) {
    core.info('No github-token provided; skipping PR comment.');
    return;
  }

  const context = github.context;
  if (context.payload.pull_request === undefined) {
    core.info('Not a pull request event; skipping comment.');
    return;
  }

  // Retrieve the report saved by the main step via action state.
  const body =
    core.getState('report') || '## Flaky Gate\n\nSee the job summary for details.';

  try {
    const { owner, repo } = context.repo;
    const issueNumber = context.payload.pull_request.number;

    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
      {
        method: 'POST',
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github.v3+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body }),
      }
    );

    if (!res.ok) {
      core.warning(`Failed to post PR comment: ${res.status} ${res.statusText}`);
    } else {
      core.info('Posted flaky gate report as PR comment.');
    }
  } catch (e) {
    core.warning(`Error posting PR comment: ${e.message}`);
  }
}

loadToolkit()
  .then(post)
  .catch((e) => {
    const message = `Post step error: ${e.message}`;
    if (core) {
      core.warning(message);
    } else {
      console.warn(message);
    }
  });

