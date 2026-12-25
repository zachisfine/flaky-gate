'use strict';

/**
 * The PR comment: the report of the main step, kept in one comment per pull
 * request that is updated in place on every run.
 *
 * It is posted only when all of these hold: the `github-token` input is set
 * (no other token is ever used), the event carries a pull request, and the
 * main step saved a report. Anything else is a logged skip.
 *
 * Nothing here can fail the job: every problem (network, HTTP status, a
 * malformed event payload, a missing variable) ends in a warning.
 *
 * Nothing here loads the toolkit or touches the process: `postReport` receives
 * `core`, `fetch` and the environment, so it can be exercised with fakes.
 * src/post.js wires in the real ones.
 */

const fs = require('fs');

const { logValue } = require('./sanitize');

/**
 * First line of the comment, invisible when rendered. A comment that starts
 * with it, and was written by an account this action trusts (see
 * `isOwnComment`), is the one this action updates.
 */
const MARKER = '<!-- flaky-gate:report -->';

/**
 * How the author of a comment relates to the repository (`author_association`)
 * when a person, not a bot, may have posted the report: the comment of a run
 * that was given a personal access token belongs to that person.
 */
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Longest comment body sent. GitHub rejects a body of more than 65536
 * characters; the difference leaves room for any way of counting them.
 */
const MAX_BODY_LENGTH = 65000;

const DEFAULT_API_URL = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const USER_AGENT = 'flaky-gate';

/** Comments requested per page, and the most pages read to find the comment. */
const PER_PAGE = 100;
const MAX_PAGES = 50;

/** A request that takes longer is abandoned, so the post step cannot hang the job. */
const REQUEST_TIMEOUT_MS = 15000;

const PERMISSIONS_HINT =
  'Give the job "permissions: pull-requests: write" (or "issues: write") and pass a token ' +
  'that has it.';
/**
 * Only a fork takes the permission out of the workflow's hands (a private
 * repository can give it back in its settings). For a Dependabot pull request
 * the read-only token is a default that `permissions` raises, so the two are
 * not told in one sentence: the fix for the one is not available to the other.
 */
const FORK_HINT =
  'For a pull request from a fork the GITHUB_TOKEN of a "pull_request" run is read-only ' +
  'whatever the workflow asks for (unless a private repository is set to send write tokens to ' +
  'such runs), so the comment cannot be posted there.';
const DEPENDABOT_HINT =
  'For a Dependabot pull request the GITHUB_TOKEN is read-only by default only: that ' +
  '"permissions" entry in the workflow enables the comment there too.';
const SUMMARY_HINT = 'The report is in the job summary.';

/** A response of the API that is not a success. */
class ApiError extends Error {
  constructor(method, status, apiMessage, rateLimited) {
    super(`${method} request failed with HTTP ${status}${apiMessage ? `: ${apiMessage}` : ''}`);
    this.name = 'ApiError';
    this.status = status;
    this.apiMessage = apiMessage;
    this.rateLimited = rateLimited;
  }
}

function errorMessage(e) {
  return e && e.message ? e.message : String(e);
}

/**
 * The base URL of the REST API: GITHUB_API_URL, which the runner sets to the
 * API of the instance the job belongs to (GitHub Enterprise Server, GHE.com),
 * or api.github.com when it is not set. The token is only ever sent there.
 */
function apiBaseUrl(env) {
  const raw = String(env.GITHUB_API_URL || '').trim() || DEFAULT_API_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`GITHUB_API_URL is not a URL: "${logValue(raw)}"`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`GITHUB_API_URL is not an http(s) URL: "${logValue(raw)}"`);
  }
  return raw.replace(/\/+$/, '');
}

/** The event payload at GITHUB_EVENT_PATH; an empty object when there is none. */
function readEventPayload(env, readFile) {
  const file = env.GITHUB_EVENT_PATH;
  if (!file) return {};
  let text;
  try {
    text = readFile(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    throw new Error(`could not read the event payload (GITHUB_EVENT_PATH): ${errorMessage(e)}`, {
      cause: e,
    });
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (e) {
    throw new Error(`the event payload (GITHUB_EVENT_PATH) is not valid JSON: ${errorMessage(e)}`, {
      cause: e,
    });
  }
  return payload !== null && typeof payload === 'object' ? payload : {};
}

/**
 * Owner and name of the repository of the run: GITHUB_REPOSITORY, or the
 * repository of the event payload when that is not set.
 */
function repository(env, payload) {
  const slug = String(env.GITHUB_REPOSITORY || '').trim();
  if (slug) {
    const parts = slug.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`GITHUB_REPOSITORY is not "owner/name": "${logValue(slug)}"`);
    }
    return { owner: parts[0], repo: parts[1] };
  }
  const repo = payload.repository;
  if (repo && repo.owner && typeof repo.owner.login === 'string' && typeof repo.name === 'string') {
    return { owner: repo.owner.login, repo: repo.name };
  }
  throw new Error('GITHUB_REPOSITORY is not set and the event payload names no repository');
}

/** True when the pull request's branch is known to be in another repository. */
function isFromFork(pullRequest) {
  const head = pullRequest.head && pullRequest.head.repo && pullRequest.head.repo.full_name;
  const base = pullRequest.base && pullRequest.base.repo && pullRequest.base.repo.full_name;
  return Boolean(head && base && head !== base);
}

/** A link to the run, whose page shows the job summary; '' when the run is not known. */
function runUrl(env, { owner, repo }) {
  const server = String(env.GITHUB_SERVER_URL || '').replace(/\/+$/, '');
  const runId = String(env.GITHUB_RUN_ID || '');
  if (!/^https?:\/\/[^\s<>()[\]]+$/.test(server) || !/^\d+$/.test(runId)) return '';
  return `${server}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`;
}

/**
 * The comment body: the marker and the report, in at most `limit` characters.
 * A report that does not fit is cut at the end of a line (so no code span or
 * table row is cut in two) and followed by a notice that says where the rest
 * is. The marker is the first line either way.
 */
function buildBody(report, { summaryUrl = '', limit = MAX_BODY_LENGTH } = {}) {
  const head = `${MARKER}\n`;
  const text = String(report).trim();
  if (head.length + text.length <= limit) return head + text;

  const where = summaryUrl ? `[job summary](${summaryUrl})` : 'job summary';
  const notice =
    '\n\n---\n' +
    `**This report was truncated** because it is too long for a comment. The ${where} has all of it.`;
  const room = Math.max(0, limit - head.length - notice.length);
  let kept = text.slice(0, room);
  const lastBreak = kept.lastIndexOf('\n');
  // Without a line break to cut at, nothing of a line that long is kept.
  kept = lastBreak === -1 ? '' : kept.slice(0, lastBreak);
  return head + kept.trimEnd() + notice;
}

/** What the API said went wrong, on one line; '' when the response says nothing. */
async function readApiMessage(response) {
  let text;
  try {
    text = await response.text();
  } catch {
    return '';
  }
  try {
    const data = JSON.parse(text);
    if (data && typeof data.message === 'string') return logValue(data.message);
  } catch {
    // Not JSON (an HTML error page of a proxy, say): the status has to do.
  }
  return '';
}

function isRateLimited(response, apiMessage) {
  const remaining = response.headers && response.headers.get('x-ratelimit-remaining');
  return remaining === '0' || /rate limit/i.test(apiMessage);
}

/**
 * Read a response body that is not needed to its end and drop it. A body that
 * is left unread keeps its connection, and with it the process, alive for
 * seconds after the work is done: the API answers a create or an update with
 * the whole comment. The read is under the time limit of the request; a body
 * that cannot be read changes nothing, the request has succeeded.
 */
async function discardBody(response) {
  try {
    await response.arrayBuffer();
  } catch {
    // Nothing in the body is used.
  }
}

/**
 * One request to the REST API. Resolves with the response, whose body the
 * caller has to read or discard; rejects with an ApiError for a response that
 * is not a success, and with the error of `fetch` when there was no response
 * (network failure, timeout).
 */
async function apiRequest({ fetch, token }, method, url, body) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': USER_AGENT,
  };
  const init = { method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const response = await fetch(url, init);
  if (!response.ok) {
    const apiMessage = await readApiMessage(response);
    throw new ApiError(method, response.status, apiMessage, isRateLimited(response, apiMessage));
  }
  return response;
}

/**
 * True for a comment that this action may take for its own: it starts with the
 * marker and has a usable id, and its author is a bot (the GITHUB_TOKEN and
 * GitHub App tokens post as one) or someone the repository trusts (the owner,
 * a member of its organisation, a collaborator: where a personal access token
 * comes from).
 *
 * The marker alone is not enough: it is documented, so anyone who can comment
 * on the pull request, its author from a fork included, can post a comment
 * that starts with it. Updating that comment would put the report into a
 * comment its author can rewrite between runs.
 */
function isOwnComment(comment) {
  if (!comment || typeof comment.body !== 'string' || !comment.body.startsWith(MARKER)) {
    return false;
  }
  if (!Number.isSafeInteger(comment.id)) return false;
  const isBot = Boolean(comment.user) && comment.user.type === 'Bot';
  return isBot || TRUSTED_ASSOCIATIONS.has(comment.author_association);
}

/**
 * What went wrong, with the underlying cause when the error names one: the
 * "fetch failed" of a request that got no response, and the "terminated" of a
 * body that stopped half way, say why only there (ECONNREFUSED, ENOTFOUND, a
 * certificate error, ...). A code counts when it is a name: the number that a
 * DOMException (a timeout) carries says nothing.
 */
function failureReason(error) {
  const message = errorMessage(error);
  const cause = error && error.cause;
  const code = cause && typeof cause.code === 'string' ? cause.code : '';
  const detail = cause ? String(code || cause.message || '') : '';
  return detail && !message.includes(detail) ? `${message} (${detail})` : message;
}

/**
 * The id of the comment this action posted on the pull request earlier, or
 * null. Reads the comments page by page until one is found (see
 * `isOwnComment`).
 *
 * A body that does not arrive (the connection drops, the time limit of the
 * request passes) and a body that is not JSON are two failures, and are
 * reported as such.
 */
async function findReportComment(api, commentsUrl) {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await apiRequest(
      api,
      'GET',
      `${commentsUrl}?per_page=${PER_PAGE}&page=${page}`
    );
    let text;
    try {
      text = await response.text();
    } catch (e) {
      throw new Error(`could not read the list of comments from the API: ${failureReason(e)}`, {
        cause: e,
      });
    }
    let comments;
    try {
      comments = JSON.parse(text);
    } catch (e) {
      throw new Error(`the list of comments returned by the API is not JSON: ${errorMessage(e)}`, {
        cause: e,
      });
    }
    if (!Array.isArray(comments)) {
      throw new Error('the list of comments returned by the API is not a list');
    }
    const found = comments.find(isOwnComment);
    if (found) return found.id;
    if (comments.length < PER_PAGE) return null;
  }
  return null;
}

/**
 * Create the comment, or update the one that is there.
 * Resolves with 'created' or 'updated'.
 */
async function upsertComment(api, { baseUrl, owner, repo, number }, body) {
  const repoUrl = `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const commentsUrl = `${repoUrl}/issues/${number}/comments`;

  const existing = await findReportComment(api, commentsUrl);
  if (existing !== null) {
    try {
      await discardBody(
        await apiRequest(api, 'PATCH', `${repoUrl}/issues/comments/${existing}`, { body })
      );
      return 'updated';
    } catch (e) {
      // Deleted since it was listed: post a new one.
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
  }
  await discardBody(await apiRequest(api, 'POST', commentsUrl, { body }));
  return 'created';
}

/** The one warning for a comment that could not be posted. */
function failureWarning(error, { fromFork }) {
  if (error instanceof ApiError && error.status === 403 && !error.rateLimited) {
    const said = error.apiMessage ? `HTTP 403: ${error.apiMessage}` : 'HTTP 403';
    const lead = fromFork
      ? 'This pull request comes from a fork, and the token may not write to it'
      : 'The token may not write to this pull request';
    // Dependabot's branches are in the repository itself: on a pull request
    // that is known to come from a fork its hint has nothing to say.
    const hints = fromFork
      ? [PERMISSIONS_HINT, FORK_HINT]
      : [PERMISSIONS_HINT, FORK_HINT, DEPENDABOT_HINT];
    return (
      `Could not post the report as a PR comment. ${lead} (${said}). ` +
      `${hints.join(' ')} ${SUMMARY_HINT}`
    );
  }
  return `Could not post the report as a PR comment: ${logValue(failureReason(error))}. ${SUMMARY_HINT}`;
}

/**
 * Post the report saved by the main step as a PR comment.
 *
 * @param {object} deps
 * @param {object} deps.core    @actions/core (getInput, getState, setSecret, info, warning)
 * @param {Function} deps.fetch the Fetch API function used for every request
 * @param {object} deps.env     environment of the action (GITHUB_API_URL,
 *   GITHUB_REPOSITORY, GITHUB_EVENT_PATH, GITHUB_SERVER_URL, GITHUB_RUN_ID);
 *   GITHUB_TOKEN is never read from it
 * @param {Function} [deps.readFile] reads the event payload; defaults to fs.readFileSync
 * @returns {Promise<'no-token'|'not-a-pull-request'|'no-report'|'created'|'updated'|'failed'>}
 *   what happened. Never rejects.
 */
async function postReport({ core, fetch, env, readFile = fs.readFileSync }) {
  let fromFork = false;
  try {
    // Only the token given to the action is used: a GITHUB_TOKEN that the job
    // exports for another tool was not granted to this one.
    const token = String(core.getInput('github-token') || '').trim();
    if (!token) {
      core.info('No github-token input; skipping the PR comment.');
      return 'no-token';
    }
    core.setSecret(token);

    const payload = readEventPayload(env, readFile);
    const pullRequest = payload.pull_request;
    if (pullRequest === null || typeof pullRequest !== 'object') {
      core.info('Not a pull request event; skipping the PR comment.');
      return 'not-a-pull-request';
    }

    const report = String(core.getState('report') || '').trim();
    if (!report) {
      core.info('The main step did not produce a report; skipping the PR comment.');
      return 'no-report';
    }

    const number = pullRequest.number;
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error('the event payload has no pull request number');
    }
    fromFork = isFromFork(pullRequest);
    const target = { baseUrl: apiBaseUrl(env), ...repository(env, payload), number };
    const body = buildBody(report, { summaryUrl: runUrl(env, target) });

    const outcome = await upsertComment({ fetch, token }, target, body);
    core.info(
      outcome === 'updated'
        ? `Updated the flaky-gate report comment on pull request #${number}.`
        : `Posted the flaky-gate report as a comment on pull request #${number}.`
    );
    return outcome;
  } catch (e) {
    core.warning(failureWarning(e, { fromFork }));
    return 'failed';
  }
}

module.exports = {
  postReport,
  buildBody,
  apiBaseUrl,
  MARKER,
  MAX_BODY_LENGTH,
  API_VERSION,
  PER_PAGE,
  MAX_PAGES,
  REQUEST_TIMEOUT_MS,
};
