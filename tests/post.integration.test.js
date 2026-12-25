'use strict';

/**
 * End-to-end tests of the post step: run its entry point (src/post.js) in a
 * child process with the real toolkit and the real fetch, the way the runner
 * does — the input as an INPUT_* variable, the saved report as a STATE_*
 * variable — against a local HTTP server that plays the REST API of a GitHub
 * Enterprise Server instance.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { MARKER } = require('../src/comment');

const ENTRY = path.resolve(__dirname, '..', 'src', 'post.js');
const MAIN_ENTRY = path.resolve(__dirname, '..', 'src', 'index.js');
const POST_TIMEOUT_MS = 30000;
const TOKEN = 'ghs_e2e_fake_token_value';
const REPORT = '## Flaky Gate Report\n\n- `s::bad`: `boom`';

jest.setTimeout(60000);

let tmp;
let server;
let requests;
let respond;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-post-'));
  requests = [];
  respond = () => ({ status: 500, body: { message: 'no route' } });
  server = http.createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      text += chunk;
    });
    req.on('end', () => {
      const request = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: text ? JSON.parse(text) : undefined,
      };
      requests.push(request);
      const { status, body } = respond(request);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Run the post step; resolves with its exit status and everything it printed. */
function runPost({ token = TOKEN, report = REPORT, event, env: extraEnv = {} } = {}) {
  // A clean slate: nothing of a surrounding workflow run may reach the step.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(INPUT_|STATE_|GITHUB_|GH_)/i.test(name))
  );
  if (token !== null) env['INPUT_GITHUB-TOKEN'] = token;
  if (report !== null) env.STATE_report = report;
  if (event !== undefined) {
    env.GITHUB_EVENT_PATH = path.join(tmp, 'event.json');
    fs.writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(event));
  }
  Object.assign(env, {
    GITHUB_REPOSITORY: 'octo/widgets',
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}/api/v3/`,
    ...extraEnv,
  });

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY], { cwd: tmp, env, timeout: POST_TIMEOUT_MS });
    let log = '';
    child.stdout.on('data', (chunk) => {
      log += chunk;
    });
    child.stderr.on('data', (chunk) => {
      log += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, log }));
  });
}

const PULL_REQUEST_EVENT = { pull_request: { number: 12 } };

/**
 * Run the main step with a test command that exits with 2 and writes no
 * results, and return the report it saved for the post step.
 */
function reportOfCrashedMainStep() {
  const state = path.join(tmp, 'github-state');
  fs.writeFileSync(state, '');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(INPUT_|STATE_|GITHUB_|GH_)/i.test(name))
  );
  Object.assign(env, {
    INPUT_COMMAND: 'exit 2',
    INPUT_WORKDIR: tmp,
    'INPUT_RESULT-FILE': path.join(tmp, 'junit.xml'),
    'INPUT_HISTORY-FILE': path.join(tmp, 'history.json'),
    'INPUT_QUARANTINE-FILE': path.join(tmp, 'quarantine.json'),
    GITHUB_STATE: state,
  });
  const main = spawnSync(process.execPath, [MAIN_ENTRY], {
    cwd: tmp,
    env,
    encoding: 'utf8',
    timeout: POST_TIMEOUT_MS,
  });
  expect(main.status).toBe(1);
  const [, delimiter] = fs.readFileSync(state, 'utf8').match(/^report<<(.+)$/m);
  const lines = fs.readFileSync(state, 'utf8').split(/\r?\n/);
  return lines
    .slice(lines.indexOf(`report<<${delimiter}`) + 1, lines.indexOf(delimiter))
    .join('\n');
}

describe('post step entry point', () => {
  test('creates the comment through the API of the instance the job runs on', async () => {
    respond = ({ method }) =>
      method === 'GET' ? { status: 200, body: [] } : { status: 201, body: { id: 1 } };
    const r = await runPost({ event: PULL_REQUEST_EVENT });

    expect(r.status).toBe(0);
    expect(r.log).toContain('Posted the flaky-gate report as a comment on pull request #12.');
    expect(r.log).not.toContain('::warning');
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      'GET /api/v3/repos/octo/widgets/issues/12/comments?per_page=100&page=1',
      'POST /api/v3/repos/octo/widgets/issues/12/comments',
    ]);
    for (const request of requests) {
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.headers.accept).toBe('application/vnd.github+json');
      expect(request.headers['x-github-api-version']).toBe('2022-11-28');
      expect(request.headers['user-agent']).toBe('flaky-gate');
    }
    expect(requests[1].body).toEqual({ body: `${MARKER}\n${REPORT}` });
  });

  test('updates the comment of an earlier run', async () => {
    respond = ({ method }) =>
      method === 'GET'
        ? {
            status: 200,
            body: [
              { id: 5, body: 'hello' },
              {
                id: 6,
                body: `${MARKER}\nold`,
                user: { login: 'github-actions[bot]', type: 'Bot' },
                author_association: 'NONE',
              },
            ],
          }
        : { status: 200, body: { id: 6 } };
    const r = await runPost({ event: PULL_REQUEST_EVENT });

    expect(r.status).toBe(0);
    expect(r.log).toContain('Updated the flaky-gate report comment on pull request #12.');
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      'GET /api/v3/repos/octo/widgets/issues/12/comments?per_page=100&page=1',
      'PATCH /api/v3/repos/octo/widgets/issues/comments/6',
    ]);
  });

  test('a main step that failed before it had results replaces the comment of a green run', async () => {
    const report = reportOfCrashedMainStep();
    expect(report).toMatch(
      /^## Flaky Gate Report\n\n\*\*Gate failed\.\*\* The test command exited 2\.\n\n- `Result file /
    );

    respond = ({ method }) =>
      method === 'GET'
        ? {
            status: 200,
            body: [
              {
                id: 6,
                body: `${MARKER}\n## Flaky Gate Report\n\n**Gate passed.** The test command exited 0.`,
                user: { login: 'github-actions[bot]', type: 'Bot' },
                author_association: 'NONE',
              },
            ],
          }
        : { status: 200, body: { id: 6 } };
    const r = await runPost({ report, event: PULL_REQUEST_EVENT });

    expect(r.status).toBe(0);
    expect(r.log).toContain('Updated the flaky-gate report comment on pull request #12.');
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      'GET /api/v3/repos/octo/widgets/issues/12/comments?per_page=100&page=1',
      'PATCH /api/v3/repos/octo/widgets/issues/comments/6',
    ]);
    expect(requests[1].body).toEqual({ body: `${MARKER}\n${report}` });
  });

  // The API answers a create or an update with the whole comment. Left unread,
  // a body of that size keeps the connection open, and the step with it, for
  // seconds after the comment is posted.
  test.each([
    ['created', 'POST', 201, []],
    [
      'updated',
      'PATCH',
      200,
      [
        {
          id: 6,
          body: `${MARKER}\nold`,
          user: { login: 'github-actions[bot]', type: 'Bot' },
          author_association: 'NONE',
        },
      ],
    ],
  ])(
    'the step ends promptly when the %s comment comes back in full',
    async (_, method, status, comments) => {
      const echoed = { id: 6, body: 'x'.repeat(60000), body_html: 'y'.repeat(60000) };
      respond = (request) =>
        request.method === 'GET' ? { status: 200, body: comments } : { status, body: echoed };

      const startedAt = Date.now();
      const r = await runPost({ event: PULL_REQUEST_EVENT });
      const elapsed = Date.now() - startedAt;

      expect(r.status).toBe(0);
      expect(r.log).not.toContain('::warning');
      expect(requests.map((q) => q.method)).toEqual(['GET', method]);
      // With the body left unread the step takes more than 5 s to end.
      expect(elapsed).toBeLessThan(4000);
    }
  );

  test('a token that may not write is one warning and the step still succeeds', async () => {
    respond = ({ method }) =>
      method === 'GET'
        ? { status: 200, body: [] }
        : { status: 403, body: { message: 'Resource not accessible by integration' } };
    const r = await runPost({ event: PULL_REQUEST_EVENT });

    expect(r.status).toBe(0);
    expect(r.log.match(/::warning::/g)).toHaveLength(1);
    expect(r.log).toContain('::warning::Could not post the report as a PR comment.');
    expect(r.log).toContain('pull-requests: write');
    expect(r.log).not.toContain('::error');
  });

  test('an API that cannot be reached is a warning and the step still succeeds', async () => {
    const r = await runPost({
      event: PULL_REQUEST_EVENT,
      // Port 9 (discard) on the loopback interface: nothing listens there.
      env: { GITHUB_API_URL: 'http://127.0.0.1:9' },
    });

    expect(r.status).toBe(0);
    expect(r.log).toContain('::warning::Could not post the report as a PR comment: ');
    expect(requests).toEqual([]);
  });

  test('without the input no request is made, whatever token the job exports', async () => {
    const r = await runPost({
      token: null,
      event: PULL_REQUEST_EVENT,
      env: { GITHUB_TOKEN: 'ghs_ambient_token' },
    });

    expect(r.status).toBe(0);
    expect(r.log).toContain('No github-token input; skipping the PR comment.');
    expect(requests).toEqual([]);
  });

  test('without a report of the main step no comment is posted', async () => {
    const r = await runPost({ report: null, event: PULL_REQUEST_EVENT });

    expect(r.status).toBe(0);
    expect(r.log).toContain('The main step did not produce a report; skipping the PR comment.');
    expect(requests).toEqual([]);
  });

  test('on an event that is not a pull request no request is made', async () => {
    const r = await runPost({ event: { ref: 'refs/heads/main' } });

    expect(r.status).toBe(0);
    expect(r.log).toContain('Not a pull request event; skipping the PR comment.');
    expect(requests).toEqual([]);
  });
});
