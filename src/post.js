

'use strict';

const core = require('@actions/core');
const github = require('@actions/github');
const fs = require('fs');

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

post().catch((e) => core.warning(`Post step error: ${e.message}`));

