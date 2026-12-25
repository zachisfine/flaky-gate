'use strict';

/**
 * Unit tests for the PR comment, driven through `postReport` with a fake
 * toolkit, a fake fetch that plays the GitHub REST API, and a fake event
 * payload. No request leaves the process.
 */

const {
  postReport,
  buildBody,
  apiBaseUrl,
  MARKER,
  MAX_BODY_LENGTH,
  API_VERSION,
  PER_PAGE,
  MAX_PAGES,
  REQUEST_TIMEOUT_MS,
} = require('../src/comment');

const TOKEN = 'ghs_unit_test_token';
const REPORT = '## Flaky Gate Report\n\n| Metric | Value |\n| --- | --- |\n| Passed | 3 |';
const EVENT_PATH = '/runner/_temp/event.json';

function makeCore({ inputs = {}, state = {} } = {}) {
  const calls = { info: [], warnings: [], secrets: [], failed: [] };
  return {
    calls,
    getInput: (name) => (inputs[name] === undefined ? '' : String(inputs[name])),
    getState: (name) => (state[name] === undefined ? '' : String(state[name])),
    setSecret: (value) => calls.secrets.push(value),
    info: (message) => calls.info.push(message),
    warning: (message) => calls.warnings.push(message),
    setFailed: (message) => calls.failed.push(message),
  };
}

/** What the API says about a comment posted with the GITHUB_TOKEN. */
const BOT = { user: { login: 'github-actions[bot]', type: 'Bot' }, author_association: 'NONE' };

/** What the API says about a comment of someone who only contributes to the repository. */
const OUTSIDER = { user: { login: 'mallory', type: 'User' }, author_association: 'CONTRIBUTOR' };

/**
 * A response of the API. Like a real one, its body can be read once, in any
 * of three ways; `bodyUsed` says whether it was.
 */
function response(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const res = {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    bodyUsed: false,
  };
  const read = () => {
    if (res.bodyUsed) throw new TypeError('Body is unusable: Body has already been read');
    res.bodyUsed = true;
    return text;
  };
  res.text = async () => read();
  res.json = async () => JSON.parse(read());
  res.arrayBuffer = async () => new TextEncoder().encode(read()).buffer;
  return res;
}

/**
 * A fetch that answers from `routes`: a function from the request to a
 * response (or a thrown error). Every request is recorded, and so is every
 * response.
 */
function fakeFetch(route) {
  const fetch = async (url, init) => {
    const request = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
    };
    fetch.requests.push(request);
    const answer = await route(request);
    fetch.responses.push(answer);
    return answer;
  };
  fetch.requests = [];
  fetch.responses = [];
  return fetch;
}

/** The API of a pull request that has `comments`; created and updated bodies are kept. */
function fakeApi(comments = []) {
  const api = { comments: comments.map((c) => ({ ...c })), nextId: 9000 };
  api.fetch = fakeFetch(({ url, method, body }) => {
    const { pathname, searchParams } = new URL(url);
    if (method === 'GET' && /\/issues\/\d+\/comments$/.test(pathname)) {
      const perPage = Number(searchParams.get('per_page'));
      const page = Number(searchParams.get('page'));
      return response(200, api.comments.slice((page - 1) * perPage, page * perPage));
    }
    if (method === 'POST' && /\/issues\/\d+\/comments$/.test(pathname)) {
      const created = { id: (api.nextId += 1), body: body.body, ...BOT };
      api.comments.push(created);
      return response(201, created);
    }
    const patch = method === 'PATCH' && pathname.match(/\/issues\/comments\/(\d+)$/);
    if (patch) {
      const comment = api.comments.find((c) => c.id === Number(patch[1]));
      if (!comment) return response(404, { message: 'Not Found' });
      comment.body = body.body;
      return response(200, comment);
    }
    return response(500, { message: `unexpected ${method} ${pathname}` });
  });
  return api;
}

const PULL_REQUEST = {
  number: 7,
  head: { repo: { full_name: 'octo/widgets' } },
  base: { repo: { full_name: 'octo/widgets' } },
};
/** What the payload holds once the fork of the pull request has been deleted. */
const DELETED_FORK_PULL_REQUEST = {
  number: 7,
  head: { repo: null },
  base: { repo: { full_name: 'octo/widgets' } },
};
const FORK_PULL_REQUEST = {
  number: 7,
  head: { repo: { full_name: 'contributor/widgets' } },
  base: { repo: { full_name: 'octo/widgets' } },
};

/** Everything `postReport` needs, for a pull request run with a token and a report. */
function setup({
  inputs = { 'github-token': TOKEN },
  state = { report: REPORT },
  payload = { pull_request: PULL_REQUEST },
  env = {},
  fetch = fakeApi().fetch,
} = {}) {
  const core = makeCore({ inputs, state });
  const readFile = (file) => {
    if (file !== EVENT_PATH || payload === null) {
      throw Object.assign(new Error(`ENOENT: no such file, open '${file}'`), { code: 'ENOENT' });
    }
    return typeof payload === 'string' ? payload : JSON.stringify(payload);
  };
  const fullEnv = {
    GITHUB_REPOSITORY: 'octo/widgets',
    GITHUB_EVENT_PATH: EVENT_PATH,
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '42',
    ...env,
  };
  return {
    core,
    fetch,
    go: () => postReport({ core, fetch, env: fullEnv, readFile }),
  };
}

describe('when the comment is skipped', () => {
  test('without a github-token input nothing is requested', async () => {
    const t = setup({ inputs: {} });

    await expect(t.go()).resolves.toBe('no-token');
    expect(t.fetch.requests).toEqual([]);
    expect(t.core.calls.info).toEqual(['No github-token input; skipping the PR comment.']);
    expect(t.core.calls.warnings).toEqual([]);
  });

  test.each([[' '], ['\n'], [' \t\r\n ']])(
    'a github-token of only white space (%j) is no token',
    async (token) => {
      const t = setup({ inputs: { 'github-token': token } });

      await expect(t.go()).resolves.toBe('no-token');
      expect(t.fetch.requests).toEqual([]);
      expect(t.core.calls.secrets).toEqual([]);
      expect(t.core.calls.info).toEqual(['No github-token input; skipping the PR comment.']);
    }
  );

  test('white space around the token is not sent', async () => {
    const t = setup({ inputs: { 'github-token': `  ${TOKEN}\n` } });

    await expect(t.go()).resolves.toBe('created');
    expect(t.fetch.requests).toHaveLength(2);
    for (const request of t.fetch.requests) {
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(t.core.calls.secrets).toEqual([TOKEN]);
  });

  test('a GITHUB_TOKEN in the environment is never used in place of the input', async () => {
    const t = setup({
      inputs: {},
      env: { GITHUB_TOKEN: 'ghs_ambient_token', GH_TOKEN: 'ghs_other_ambient_token' },
    });

    await expect(t.go()).resolves.toBe('no-token');
    expect(t.fetch.requests).toEqual([]);
  });

  test('the input wins over a GITHUB_TOKEN in the environment', async () => {
    const t = setup({ env: { GITHUB_TOKEN: 'ghs_ambient_token' } });

    await expect(t.go()).resolves.toBe('created');
    for (const request of t.fetch.requests) {
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  test.each([
    ['a push event', { ref: 'refs/heads/main' }],
    ['an event without a payload file', null],
    ['a payload whose pull_request is null', { pull_request: null }],
    ['a payload that is not an object', '"text"'],
    ['a payload that is null', 'null'],
  ])('on %s nothing is requested', async (_, payload) => {
    const t = setup({ payload });

    await expect(t.go()).resolves.toBe('not-a-pull-request');
    expect(t.fetch.requests).toEqual([]);
    expect(t.core.calls.info).toEqual(['Not a pull request event; skipping the PR comment.']);
    expect(t.core.calls.warnings).toEqual([]);
  });

  test('without GITHUB_EVENT_PATH the run is not a pull request run', async () => {
    const t = setup({ env: { GITHUB_EVENT_PATH: '' } });

    await expect(t.go()).resolves.toBe('not-a-pull-request');
    expect(t.fetch.requests).toEqual([]);
  });

  test.each([[{}], [{ report: '' }], [{ report: '  \n ' }]])(
    'when the main step saved no report (%j) no comment is posted',
    async (state) => {
      const t = setup({ state });

      await expect(t.go()).resolves.toBe('no-report');
      expect(t.fetch.requests).toEqual([]);
      expect(t.core.calls.info).toEqual([
        'The main step did not produce a report; skipping the PR comment.',
      ]);
      expect(t.core.calls.warnings).toEqual([]);
    }
  );
});

describe('posting the comment', () => {
  test('the first run creates a comment that starts with the marker and holds the report', async () => {
    const api = fakeApi([{ id: 1, body: 'looks good to me' }]);
    const t = setup({ fetch: api.fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(api.fetch.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET https://api.github.com/repos/octo/widgets/issues/7/comments?per_page=${PER_PAGE}&page=1`,
      'POST https://api.github.com/repos/octo/widgets/issues/7/comments',
    ]);
    expect(api.comments).toHaveLength(2);
    expect(api.comments[1].body).toBe(`${MARKER}\n${REPORT}`);
    expect(t.core.calls.info).toEqual([
      'Posted the flaky-gate report as a comment on pull request #7.',
    ]);
    expect(t.core.calls.warnings).toEqual([]);
  });

  test('a later run updates that comment instead of adding another', async () => {
    const api = fakeApi();
    await setup({ fetch: api.fetch }).go();
    const second = setup({ fetch: api.fetch, state: { report: '## Flaky Gate Report\n\nsecond' } });

    await expect(second.go()).resolves.toBe('updated');
    await expect(setup({ fetch: api.fetch }).go()).resolves.toBe('updated');

    expect(api.comments).toHaveLength(1);
    expect(api.comments[0].body).toBe(`${MARKER}\n${REPORT}`);
    expect(api.fetch.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(api.fetch.requests.filter((r) => r.method === 'PATCH')).toHaveLength(2);
    expect(second.core.calls.info).toEqual([
      'Updated the flaky-gate report comment on pull request #7.',
    ]);
  });

  test('only a comment that starts with the marker is taken for the report', async () => {
    // The comments that only quote the marker have authors whose comment would
    // be taken: where the marker stands is all that keeps them out.
    const quotes = [
      { id: 1, body: `quoting it: ${MARKER}`, ...BOT },
      {
        id: 2,
        body: `> ${MARKER}\n> old report\n\nwhy does this test flake?`,
        user: { login: 'maintainer', type: 'User' },
        author_association: 'MEMBER',
      },
      { id: 3, body: ` ${MARKER}\nafter a space`, ...BOT },
    ];
    const api = fakeApi([
      ...quotes,
      { id: 4, body: null, ...BOT },
      { id: 5, body: `${MARKER}\nold report`, ...BOT },
      { id: 6, body: `${MARKER}\nnewer copy`, ...BOT },
    ]);
    const t = setup({ fetch: api.fetch });

    await expect(t.go()).resolves.toBe('updated');
    expect(api.fetch.requests.filter((r) => r.method === 'PATCH').map((r) => r.url)).toEqual([
      'https://api.github.com/repos/octo/widgets/issues/comments/5',
    ]);
    expect(api.comments.map((c) => c.body)).toEqual([
      ...quotes.map((c) => c.body),
      null,
      `${MARKER}\n${REPORT}`,
      `${MARKER}\nnewer copy`,
    ]);
  });

  test('without a report comment, one that quotes the marker is not overwritten', async () => {
    const quote = {
      id: 1,
      body: `> ${MARKER}\n> old report\n\nwhy does this test flake?`,
      user: { login: 'maintainer', type: 'User' },
      author_association: 'OWNER',
    };
    const api = fakeApi([quote, { id: 2, body: `see ${MARKER}`, ...BOT }]);
    const t = setup({ fetch: api.fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(api.fetch.requests.map((r) => r.method)).toEqual(['GET', 'POST']);
    expect(api.comments.map((c) => c.body)).toEqual([
      quote.body,
      `see ${MARKER}`,
      `${MARKER}\n${REPORT}`,
    ]);
  });

  test('the comment is found on a later page of a busy pull request', async () => {
    const others = Array.from({ length: 2 * PER_PAGE + 5 }, (_, i) => ({
      id: i + 1,
      body: `comment ${i}`,
    }));
    others[2 * PER_PAGE + 2] = { id: 777, body: `${MARKER}\nold`, ...BOT };
    const api = fakeApi(others);
    const t = setup({ fetch: api.fetch });

    await expect(t.go()).resolves.toBe('updated');
    expect(api.fetch.requests.map((r) => `${r.method} ${new URL(r.url).search}`)).toEqual([
      `GET ?per_page=${PER_PAGE}&page=1`,
      `GET ?per_page=${PER_PAGE}&page=2`,
      `GET ?per_page=${PER_PAGE}&page=3`,
      'PATCH ',
    ]);
    expect(api.fetch.requests[3].url).toBe(
      'https://api.github.com/repos/octo/widgets/issues/comments/777'
    );
    expect(api.comments).toHaveLength(others.length);
  });

  test('a full last page is followed by one more request before a comment is created', async () => {
    const api = fakeApi(Array.from({ length: PER_PAGE }, (_, i) => ({ id: i + 1, body: 'x' })));
    const t = setup({ fetch: api.fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(api.fetch.requests.map((r) => r.method)).toEqual(['GET', 'GET', 'POST']);
  });

  test('the search for the comment stops after a fixed number of pages', async () => {
    const fetch = fakeFetch(({ method }) =>
      method === 'GET'
        ? response(
            200,
            Array.from({ length: PER_PAGE }, (_, i) => ({ id: i + 1, body: 'x' }))
          )
        : response(201, { id: 1 })
    );
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(fetch.requests.filter((r) => r.method === 'GET')).toHaveLength(MAX_PAGES);
  });

  test('a comment deleted between the listing and the update is posted again', async () => {
    const api = fakeApi([{ id: 3, body: `${MARKER}\nold`, ...BOT }]);
    const inner = api.fetch;
    const fetch = fakeFetch((request) => {
      if (request.method === 'PATCH') api.comments.length = 0;
      return inner(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
      });
    });
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(fetch.requests.map((r) => r.method)).toEqual(['GET', 'PATCH', 'POST']);
    expect(api.comments).toHaveLength(1);
    expect(t.core.calls.warnings).toEqual([]);
  });

  test('every request carries the token, the API version and a time limit', async () => {
    const api = fakeApi([{ id: 3, body: `${MARKER}\nold`, ...BOT }]);
    const t = setup({ fetch: api.fetch });
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    let limits;
    try {
      await t.go();
      limits = timeout.mock.calls.map((args) => args[0]);
      // The signal of each request is the one that aborts at the limit.
      expect(api.fetch.requests.map((r) => r.signal)).toEqual(
        timeout.mock.results.map((result) => result.value)
      );
    } finally {
      timeout.mockRestore();
    }
    expect(REQUEST_TIMEOUT_MS).toBe(15000);
    expect(limits).toEqual([REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS]);

    expect(api.fetch.requests).toHaveLength(2);
    for (const request of api.fetch.requests) {
      expect(request.headers).toMatchObject({
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${TOKEN}`,
        'X-GitHub-Api-Version': API_VERSION,
        'User-Agent': 'flaky-gate',
      });
      expect(request.signal).toBeInstanceOf(AbortSignal);
    }
    expect(api.fetch.requests[0].headers['Content-Type']).toBeUndefined();
    expect(api.fetch.requests[1].headers['Content-Type']).toBe('application/json');
    expect(api.fetch.requests[1].body).toEqual({ body: `${MARKER}\n${REPORT}` });
  });

  test('the token is registered as a secret and appears in no message', async () => {
    const t = setup({
      fetch: fakeFetch(() => response(401, { message: 'Bad credentials' })),
    });
    await t.go();

    expect(t.core.calls.secrets).toEqual([TOKEN]);
    expect(JSON.stringify([t.core.calls.info, t.core.calls.warnings])).not.toContain(
      TOKEN.slice(4)
    );
  });

  test.each([
    ['created', []],
    ['updated', [{ id: 3, body: `${MARKER}\nold`, ...BOT }]],
  ])(
    'the body of every response is read to its end when the comment is %s',
    async (outcome, comments) => {
      // An unread body keeps the connection, and the post step, alive.
      const api = fakeApi(comments);
      const t = setup({ fetch: api.fetch });

      await expect(t.go()).resolves.toBe(outcome);
      expect(api.fetch.responses).toHaveLength(2);
      expect(api.fetch.responses.map((r) => r.bodyUsed)).toEqual([true, true]);
      expect(t.core.calls.warnings).toEqual([]);
    }
  );

  test('the body of a failed update is read before the comment is posted again', async () => {
    const fetch = fakeFetch(({ method }) => {
      if (method === 'GET') return response(200, [{ id: 3, body: `${MARKER}\nold`, ...BOT }]);
      return method === 'PATCH' ? response(404, { message: 'Not Found' }) : response(201, {});
    });
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(fetch.responses.map((r) => r.bodyUsed)).toEqual([true, true, true]);
  });

  test('a response body that cannot be read to its end still counts as posted', async () => {
    const fetch = fakeFetch(({ method }) => {
      if (method === 'GET') return response(200, []);
      const created = response(201, { id: 1 });
      created.arrayBuffer = async () => {
        throw new TypeError('terminated');
      };
      return created;
    });
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(t.core.calls.warnings).toEqual([]);
  });

  test.each([
    ['no id', { body: `${MARKER}\nold`, ...BOT }],
    ['an id that is text', { id: '12', body: `${MARKER}\nold`, ...BOT }],
    ['an id that is not whole', { id: 1.5, body: `${MARKER}\nold`, ...BOT }],
    ['an id of null', { id: null, body: `${MARKER}\nold`, ...BOT }],
  ])('a marker comment with %s is passed over', async (_, comment) => {
    const fetch = fakeFetch(({ method }) =>
      method === 'GET' ? response(200, [comment]) : response(201, { id: 1 })
    );
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(fetch.requests.map((r) => r.method)).toEqual(['GET', 'POST']);
    expect(t.core.calls.warnings).toEqual([]);
  });

  test('a successful response without a JSON body still counts as posted', async () => {
    const fetch = fakeFetch(({ method }) =>
      method === 'GET' ? response(200, []) : response(201, '<html>not json</html>')
    );
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(t.core.calls.warnings).toEqual([]);
  });
});

describe('whose comment is updated', () => {
  const theirs = `${MARKER}\nnot the report`;

  test.each([
    ['a contributor', OUTSIDER],
    [
      'a first-time contributor',
      { user: { login: 'mallory', type: 'User' }, author_association: 'FIRST_TIME_CONTRIBUTOR' },
    ],
    [
      'someone with no tie',
      { user: { login: 'mallory', type: 'User' }, author_association: 'NONE' },
    ],
    ['an organisation account', { user: { login: 'evil-org', type: 'Organization' } }],
    ['an author that is not known', {}],
    ['a deleted account', { user: null, author_association: 'NONE' }],
    ['an association of another type', { user: { type: 'User' }, author_association: ['OWNER'] }],
  ])('a comment that %s starts with the marker is left alone', async (_, author) => {
    const api = fakeApi([{ id: 1, body: theirs, ...author }]);
    const t = setup({ fetch: api.fetch });

    await expect(t.go()).resolves.toBe('created');
    expect(api.fetch.requests.map((r) => r.method)).toEqual(['GET', 'POST']);
    expect(api.comments.map((c) => c.body)).toEqual([theirs, `${MARKER}\n${REPORT}`]);
    expect(t.core.calls.warnings).toEqual([]);
  });

  test('the comment of the action is updated even when a forged one comes first', async () => {
    const api = fakeApi([
      { id: 1, body: theirs, ...OUTSIDER },
      { id: 2, body: `${MARKER}\nold`, ...BOT },
    ]);
    const t = setup({ fetch: api.fetch });

    await expect(t.go()).resolves.toBe('updated');
    await expect(setup({ fetch: api.fetch }).go()).resolves.toBe('updated');
    expect(api.comments.map((c) => c.body)).toEqual([theirs, `${MARKER}\n${REPORT}`]);
    expect(api.fetch.requests.filter((r) => r.method === 'PATCH').map((r) => r.url)).toEqual([
      'https://api.github.com/repos/octo/widgets/issues/comments/2',
      'https://api.github.com/repos/octo/widgets/issues/comments/2',
    ]);
  });

  test.each([['OWNER'], ['MEMBER'], ['COLLABORATOR']])(
    'a comment posted with the personal token of a repository %s is updated',
    async (association) => {
      const api = fakeApi([
        {
          id: 4,
          body: `${MARKER}\nold`,
          user: { login: 'maintainer', type: 'User' },
          author_association: association,
        },
      ]);
      const t = setup({ fetch: api.fetch });

      await expect(t.go()).resolves.toBe('updated');
      expect(api.comments.map((c) => c.body)).toEqual([`${MARKER}\n${REPORT}`]);
    }
  );

  test('a comment posted by a GitHub App is updated', async () => {
    const api = fakeApi([
      {
        id: 4,
        body: `${MARKER}\nold`,
        user: { login: 'ci-reporter[bot]', type: 'Bot' },
        author_association: 'NONE',
      },
    ]);
    const t = setup({ fetch: api.fetch });

    await expect(t.go()).resolves.toBe('updated');
  });
});

describe('the API that is used', () => {
  test.each([
    ['https://ghe.example.com/api/v3', 'https://ghe.example.com/api/v3'],
    ['https://ghe.example.com/api/v3/', 'https://ghe.example.com/api/v3'],
    ['https://api.octocorp.ghe.com', 'https://api.octocorp.ghe.com'],
    ['http://ghes.internal:8080/api/v3', 'http://ghes.internal:8080/api/v3'],
  ])('with GITHUB_API_URL=%s every request goes to that instance', async (apiUrl, base) => {
    const api = fakeApi();
    const t = setup({ fetch: api.fetch, env: { GITHUB_API_URL: apiUrl } });

    await expect(t.go()).resolves.toBe('created');
    expect(api.fetch.requests.map((r) => r.url)).toEqual([
      `${base}/repos/octo/widgets/issues/7/comments?per_page=${PER_PAGE}&page=1`,
      `${base}/repos/octo/widgets/issues/7/comments`,
    ]);
    for (const request of api.fetch.requests) expect(request.url).not.toContain('api.github.com');
  });

  test('without GITHUB_API_URL the public API is used', () => {
    expect(apiBaseUrl({})).toBe('https://api.github.com');
    expect(apiBaseUrl({ GITHUB_API_URL: '  ' })).toBe('https://api.github.com');
  });

  test.each([['not a url'], ['file:///etc/passwd'], ['ftp://ghe.example.com']])(
    'a GITHUB_API_URL that is not an http(s) URL (%s) is a warning, and the token is not sent',
    async (apiUrl) => {
      const t = setup({ env: { GITHUB_API_URL: apiUrl } });

      await expect(t.go()).resolves.toBe('failed');
      expect(t.fetch.requests).toEqual([]);
      expect(t.core.calls.warnings).toHaveLength(1);
      expect(t.core.calls.warnings[0]).toMatch(/GITHUB_API_URL is not an? (http\(s\) )?URL/);
    }
  );

  test('the repository comes from GITHUB_REPOSITORY', async () => {
    const api = fakeApi();
    const t = setup({ fetch: api.fetch, env: { GITHUB_REPOSITORY: 'other-org/other.repo' } });

    await t.go();
    expect(api.fetch.requests[0].url).toContain('/repos/other-org/other.repo/issues/7/comments');
  });

  test('without GITHUB_REPOSITORY the repository of the event is used', async () => {
    const api = fakeApi();
    const t = setup({
      fetch: api.fetch,
      env: { GITHUB_REPOSITORY: '' },
      payload: {
        pull_request: PULL_REQUEST,
        repository: { name: 'widgets', owner: { login: 'octo' } },
      },
    });

    await expect(t.go()).resolves.toBe('created');
    expect(api.fetch.requests[0].url).toContain('/repos/octo/widgets/issues/7/comments');
  });
});

describe('a report that is too long for a comment', () => {
  const line = `- \`suite::test\`: \`${'x'.repeat(180)}\``;
  const long = ['## Flaky Gate Report', '', ...Array.from({ length: 500 }, () => line)].join('\n');

  test('is cut at a line end, keeps the marker and says where the rest is', async () => {
    const api = fakeApi();
    const t = setup({ fetch: api.fetch, state: { report: long } });

    await expect(t.go()).resolves.toBe('created');
    const body = api.comments[0].body;
    expect(long.length).toBeGreaterThan(65536);
    expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
    expect(body.length).toBeGreaterThan(MAX_BODY_LENGTH - 2 * line.length);
    expect(body.startsWith(`${MARKER}\n## Flaky Gate Report\n`)).toBe(true);
    expect(body).toContain('**This report was truncated** because it is too long for a comment.');
    expect(body.endsWith('has all of it.')).toBe(true);
    expect(body).toContain('[job summary](https://github.com/octo/widgets/actions/runs/42)');

    // Only whole lines of the report were kept.
    const kept = body.slice(MARKER.length + 1, body.indexOf('\n\n---\n'));
    expect(long.startsWith(kept)).toBe(true);
    expect(kept.endsWith(line)).toBe(true);
  });

  test('the limit is below what the API accepts', () => {
    expect(MAX_BODY_LENGTH).toBeLessThan(65536);
  });

  test('a report at the limit is sent whole', () => {
    const fits = 'x'.repeat(MAX_BODY_LENGTH - MARKER.length - 1);
    expect(buildBody(fits)).toBe(`${MARKER}\n${fits}`);
    expect(buildBody(`${fits}y`)).toHaveLength(
      buildBody(`${fits}y`).indexOf('has all of it.') + 14
    );
    expect(buildBody(`${fits}y`).length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
  });

  test('a single line that is too long is dropped, never cut in the middle', () => {
    const body = buildBody('x'.repeat(100000));
    expect(body.startsWith(`${MARKER}\n\n\n---\n**This report was truncated**`)).toBe(true);
    expect(body).not.toContain('xx');
  });

  test('without a known run the notice has no link', () => {
    const body = buildBody(long, { limit: 2000 });
    expect(body.length).toBeLessThanOrEqual(2000);
    expect(body).toContain('The job summary has all of it.');
    expect(body).not.toContain('](');
  });

  test.each([
    [{ GITHUB_RUN_ID: '' }],
    [{ GITHUB_RUN_ID: '42) [x](https://example.test' }],
    [{ GITHUB_SERVER_URL: 'javascript:alert(1)' }],
    [{ GITHUB_SERVER_URL: 'https://github.com/) [x](https://example.test' }],
  ])('a run that cannot be linked safely (%j) is not linked', async (env) => {
    const api = fakeApi();
    const t = setup({ fetch: api.fetch, state: { report: long }, env });

    await t.go();
    expect(api.comments[0].body).toContain('The job summary has all of it.');
    expect(api.comments[0].body).not.toContain('](');
  });
});

describe('when the comment cannot be posted', () => {
  const FORBIDDEN = { message: 'Resource not accessible by integration' };

  test('a read-only token gets one warning that names the permission to grant', async () => {
    const fetch = fakeFetch(({ method }) =>
      method === 'GET' ? response(200, []) : response(403, FORBIDDEN)
    );
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    const warning = t.core.calls.warnings[0];
    expect(warning).toContain('Could not post the report as a PR comment.');
    expect(warning).toContain('The token may not write to this pull request');
    expect(warning).toContain('HTTP 403: Resource not accessible by integration');
    expect(warning).toContain('pull-requests: write');
    expect(warning).toContain('issues: write');
    expect(warning).toContain('The report is in the job summary.');
    expect(t.core.calls.failed).toEqual([]);
  });

  test('the warning tells a fork, where no permission helps, from Dependabot, where it does', async () => {
    const t = setup({ fetch: fakeFetch(() => response(403, FORBIDDEN)) });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toEqual([
      'Could not post the report as a PR comment. The token may not write to this pull request ' +
        '(HTTP 403: Resource not accessible by integration). ' +
        'Give the job "permissions: pull-requests: write" (or "issues: write") and pass a token ' +
        'that has it. ' +
        'For a pull request from a fork the GITHUB_TOKEN of a "pull_request" run is read-only ' +
        'whatever the workflow asks for (unless a private repository is set to send write ' +
        'tokens to such runs), so the comment cannot be posted there. ' +
        'For a Dependabot pull request the GITHUB_TOKEN is read-only by default only: that ' +
        '"permissions" entry in the workflow enables the comment there too. ' +
        'The report is in the job summary.',
    ]);
    // What cannot be changed is said of forks alone.
    const sentences = t.core.calls.warnings[0].split('. ');
    const unconditional = sentences.filter((s) => /whatever the workflow asks for/.test(s));
    expect(unconditional).toHaveLength(1);
    expect(unconditional[0]).toMatch(/^For a pull request from a fork /);
    expect(unconditional[0]).not.toMatch(/Dependabot/i);
    expect(t.core.calls.warnings[0]).not.toMatch(/Dependabot[^.]*cannot be posted/i);
  });

  test('on a pull request from a fork the warning says so', async () => {
    const t = setup({
      payload: { pull_request: FORK_PULL_REQUEST },
      fetch: fakeFetch(() => response(403, FORBIDDEN)),
    });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.fetch.requests).toHaveLength(1);
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain(
      'This pull request comes from a fork, and the token may not write to it'
    );
    expect(t.core.calls.warnings[0]).toContain('pull-requests: write');
    expect(t.core.calls.warnings[0]).toMatch(/from a fork the GITHUB_TOKEN .* is read-only/);
    // Dependabot's branches are in the repository: nothing about it applies here.
    expect(t.core.calls.warnings[0]).not.toMatch(/Dependabot/i);
  });

  test.each([
    ['the head repository is not known (a deleted fork)', DELETED_FORK_PULL_REQUEST],
    ['the base repository is not known', { number: 7, head: { repo: { full_name: 'a/b' } } }],
    ['neither repository is known', { number: 7 }],
  ])('a pull request is not called a fork when %s', async (_, pullRequest) => {
    const t = setup({
      payload: { pull_request: pullRequest },
      fetch: fakeFetch(() => response(403, FORBIDDEN)),
    });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain(
      'Could not post the report as a PR comment. The token may not write to this pull request ' +
        '(HTTP 403: Resource not accessible by integration). '
    );
    expect(t.core.calls.warnings[0]).not.toContain('comes from a fork');
    expect(t.core.calls.warnings[0]).toContain('For a Dependabot pull request');
  });

  test.each([
    ['an HTML page', '<html><body>Single sign-on required</body></html>'],
    ['JSON without a message', { error: 'forbidden' }],
    ['nothing', ''],
  ])('a 403 that answers with %s is reported with the status alone', async (_, body) => {
    const t = setup({ fetch: fakeFetch(() => response(403, body)) });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain(
      'Could not post the report as a PR comment. The token may not write to this pull request ' +
        '(HTTP 403). Give the job "permissions: pull-requests: write"'
    );
  });

  test.each([
    [
      'the primary rate limit',
      { message: 'API rate limit exceeded' },
      { 'x-ratelimit-remaining': '0' },
    ],
    [
      'a limit that only the headers tell',
      { message: 'Sorry, try again later' },
      { 'x-ratelimit-remaining': '0' },
    ],
    ['a secondary rate limit', { message: 'You have exceeded a secondary rate limit.' }, {}],
  ])('a 403 for %s is not blamed on permissions', async (_, body, headers) => {
    const t = setup({ fetch: fakeFetch(() => response(403, body, headers)) });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain(`GET request failed with HTTP 403: ${body.message}`);
    expect(t.core.calls.warnings[0]).not.toContain('pull-requests: write');
  });

  test.each([
    [401, { message: 'Bad credentials' }, 'GET request failed with HTTP 401: Bad credentials'],
    [404, { message: 'Not Found' }, 'GET request failed with HTTP 404: Not Found'],
    [502, '<html>Bad Gateway</html>', 'GET request failed with HTTP 502. '],
    [500, { error: 'no message field' }, 'GET request failed with HTTP 500. '],
  ])('HTTP %i is one warning with what the API said', async (status, body, expected) => {
    const t = setup({ fetch: fakeFetch(() => response(status, body)) });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain(
      `Could not post the report as a PR comment: ${expected}`
    );
    expect(t.core.calls.warnings[0]).toContain('The report is in the job summary.');
    expect(t.core.calls.failed).toEqual([]);
  });

  test('a 403 with requests left and no word of a limit is about permissions', async () => {
    const t = setup({
      fetch: fakeFetch(() => response(403, FORBIDDEN, { 'x-ratelimit-remaining': '4999' })),
    });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain('pull-requests: write');
  });

  test('an error response whose body cannot be read is one warning with the status', async () => {
    const fetch = fakeFetch(() => {
      const broken = response(500, { message: 'never seen' });
      broken.text = async () => {
        throw new TypeError('terminated');
      };
      return broken;
    });
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('failed');
    expect(fetch.requests).toHaveLength(1);
    expect(t.core.calls.warnings).toEqual([
      'Could not post the report as a PR comment: GET request failed with HTTP 500. ' +
        'The report is in the job summary.',
    ]);
  });

  test('a failure of the create request is reported as such', async () => {
    const fetch = fakeFetch(({ method }) =>
      method === 'GET'
        ? response(200, [])
        : response(422, { message: 'Validation Failed: body is too long' })
    );
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toEqual([
      'Could not post the report as a PR comment: POST request failed with HTTP 422: ' +
        'Validation Failed: body is too long. The report is in the job summary.',
    ]);
  });

  test('a failed update that is not "gone" does not fall back to a second comment', async () => {
    const fetch = fakeFetch(({ method }) =>
      method === 'GET'
        ? response(200, [{ id: 3, body: `${MARKER}\nold`, ...BOT }])
        : response(500, { message: 'Server Error' })
    );
    const t = setup({ fetch });

    await expect(t.go()).resolves.toBe('failed');
    expect(fetch.requests.map((r) => r.method)).toEqual(['GET', 'PATCH']);
    expect(t.core.calls.warnings).toHaveLength(1);
  });

  test('an API message cannot forge a log line or flood the log', async () => {
    const message = `oops\n::error file=README.md::forged\r\n${'x'.repeat(5000)}`;
    const t = setup({ fetch: fakeFetch(() => response(500, { message })) });

    await t.go();
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).not.toMatch(/[\r\n]/);
    expect(t.core.calls.warnings[0].length).toBeLessThan(800);
  });

  test('the API message of a 403 cannot forge a log line or flood the log', async () => {
    // The permissions warning quotes the message as the API gave it, so what
    // cleans it there is the reading of the response and nothing after it.
    const message = `denied\n::error file=README.md::forged\r\n##[error]forged too ${'x'.repeat(5000)}`;
    const t = setup({ fetch: fakeFetch(() => response(403, { message })) });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    const warning = t.core.calls.warnings[0];
    expect(warning).not.toMatch(/[\r\n]/);
    expect(warning).not.toContain('##[');
    expect(warning).toContain(
      '(HTTP 403: denied ::error file=README.md::forged # #[error]forged too xxx'
    );
    // 300 characters of the message, the last of them the ellipsis.
    expect(warning).toMatch(/x…\)\. Give the job "permissions: pull-requests: write"/);
    const quoted = warning.slice(warning.indexOf('HTTP 403: ') + 'HTTP 403: '.length);
    expect(quoted.indexOf('…')).toBe(299);
    expect(warning.length).toBeLessThan(1200);
    expect(warning).toContain('The report is in the job summary.');
  });

  test.each([
    [
      'the cause of a request that got no response',
      () =>
        new TypeError('fetch failed', {
          cause: new Error(`a\n::error::forged ##[error]too ${'x'.repeat(5000)}`),
        }),
      'fetch failed (a ::error::forged # #[error]too xxx',
    ],
    [
      'an error that is not one of the API',
      () => new Error(`boom\r\n::error::forged\u2028##[error]too ${'x'.repeat(5000)}`),
      'boom ::error::forged # #[error]too xxx',
    ],
  ])('%s cannot forge a log line or flood the log', async (_, thrown, shown) => {
    // No API message is involved, so nothing was cleaned before the warning is
    // put together.
    const t = setup({
      fetch: fakeFetch(() => {
        throw thrown();
      }),
    });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    const warning = t.core.calls.warnings[0];
    expect(warning).not.toMatch(/[\r\n\u2028]/);
    expect(warning).not.toContain('##[');
    expect(warning).toContain(`Could not post the report as a PR comment: ${shown}`);
    expect(warning.endsWith('x…. The report is in the job summary.')).toBe(true);
    expect(warning.length).toBeLessThan(400);
  });

  test('an event payload that is not JSON cannot put its text on a log line of its own', async () => {
    // The parser quotes what it could not read.
    const t = setup({ payload: `\n::error::forged ##[error]too ${'x'.repeat(5000)}` });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).not.toMatch(/[\r\n]/);
    expect(t.core.calls.warnings[0]).not.toContain('##[');
    expect(t.core.calls.warnings[0].length).toBeLessThan(400);
  });

  test.each([
    ['a network error', new TypeError('fetch failed')],
    [
      'a timeout',
      Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      }),
    ],
    ['a thrown value that is not an error', 'socket hang up'],
  ])('%s is a warning, not a failure', async (_, thrown) => {
    const t = setup({
      fetch: fakeFetch(() => {
        throw thrown;
      }),
    });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain(thrown.message || thrown);
    expect(t.core.calls.failed).toEqual([]);
  });

  test('a request without a response is reported with its underlying cause', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
      code: 'ECONNREFUSED',
    });
    const t = setup({
      fetch: fakeFetch(() => {
        throw new TypeError('fetch failed', { cause });
      }),
    });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toEqual([
      'Could not post the report as a PR comment: fetch failed (ECONNREFUSED). ' +
        'The report is in the job summary.',
    ]);
  });

  test('a cause that has no code is reported by its message', async () => {
    const cause = new Error('unable to verify the first certificate');
    const t = setup({
      fetch: fakeFetch(() => {
        throw new TypeError('fetch failed', { cause });
      }),
    });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toEqual([
      'Could not post the report as a PR comment: fetch failed (unable to verify the first ' +
        'certificate). The report is in the job summary.',
    ]);
  });

  test('a cause whose code is a number is reported by its message', async () => {
    const cause = Object.assign(new Error('the stream was reset'), { code: 23 });
    const t = setup({
      fetch: fakeFetch(() => {
        throw new TypeError('fetch failed', { cause });
      }),
    });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.core.calls.warnings).toEqual([
      'Could not post the report as a PR comment: fetch failed (the stream was reset). ' +
        'The report is in the job summary.',
    ]);
  });

  test.each([
    [
      'the connection drops',
      new TypeError('terminated', {
        cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
      }),
      'terminated (UND_ERR_SOCKET)',
    ],
    [
      'the time limit passes',
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      'The operation was aborted due to timeout',
    ],
    ['the read fails without a cause', new TypeError('terminated'), 'terminated'],
  ])(
    'a list of comments whose body stops arriving because %s is not called malformed',
    async (_, thrown, reason) => {
      const fetch = fakeFetch(() => {
        const cut = response(200, []);
        const fail = async () => {
          throw thrown;
        };
        cut.text = fail;
        cut.json = fail;
        return cut;
      });
      const t = setup({ fetch });

      await expect(t.go()).resolves.toBe('failed');
      expect(fetch.requests).toHaveLength(1);
      expect(t.core.calls.warnings).toEqual([
        `Could not post the report as a PR comment: could not read the list of comments from the API: ${reason}. ` +
          'The report is in the job summary.',
      ]);
      expect(t.core.calls.warnings[0]).not.toContain('is not JSON');
    }
  );

  test.each([
    ['is not JSON', '<html>login</html>', 'the list of comments returned by the API is not JSON'],
    ['is not a list', { message: 'ok' }, 'the list of comments returned by the API is not a list'],
  ])('a list of comments that %s is a warning', async (_, body, expected) => {
    const t = setup({ fetch: fakeFetch(() => response(200, body)) });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.fetch.requests).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain(expected);
  });

  test('an event payload that is not valid JSON is a warning', async () => {
    const t = setup({ payload: '{"pull_request": ' });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.fetch.requests).toEqual([]);
    expect(t.core.calls.warnings).toHaveLength(1);
    expect(t.core.calls.warnings[0]).toContain(
      'the event payload (GITHUB_EVENT_PATH) is not valid JSON'
    );
  });

  test('an event payload that cannot be read is a warning', async () => {
    const core = makeCore({ inputs: { 'github-token': TOKEN }, state: { report: REPORT } });
    const fetch = fakeFetch(() => response(200, []));
    const readFile = () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    };

    await expect(
      postReport({ core, fetch, env: { GITHUB_EVENT_PATH: EVENT_PATH }, readFile })
    ).resolves.toBe('failed');
    expect(fetch.requests).toEqual([]);
    // The cause is in the message already and is not repeated after it.
    expect(core.calls.warnings).toEqual([
      'Could not post the report as a PR comment: could not read the event payload ' +
        '(GITHUB_EVENT_PATH): EACCES: permission denied. The report is in the job summary.',
    ]);
  });

  test.each([
    ['no number', { pull_request: { title: 'x' } }],
    ['a number that is not one', { pull_request: { number: '7/../../x' } }],
    ['a negative number', { pull_request: { number: -1 } }],
  ])('a pull request with %s is a warning and nothing is requested', async (_, payload) => {
    const t = setup({ payload });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.fetch.requests).toEqual([]);
    expect(t.core.calls.warnings[0]).toContain('the event payload has no pull request number');
  });

  test.each([
    [{ GITHUB_REPOSITORY: '' }, 'GITHUB_REPOSITORY is not set'],
    [{ GITHUB_REPOSITORY: 'no-slash' }, 'GITHUB_REPOSITORY is not "owner/name"'],
    [{ GITHUB_REPOSITORY: 'a/b/c' }, 'GITHUB_REPOSITORY is not "owner/name"'],
  ])('a repository that is not known (%j) is a warning', async (env, expected) => {
    const t = setup({ env });

    await expect(t.go()).resolves.toBe('failed');
    expect(t.fetch.requests).toEqual([]);
    expect(t.core.calls.warnings[0]).toContain(expected);
  });

  test('a repository name cannot change the path of the request', async () => {
    const api = fakeApi();
    const t = setup({ fetch: api.fetch, env: { GITHUB_REPOSITORY: 'octo/..?x=#y' } });

    await t.go();
    expect(new URL(api.fetch.requests[0].url).pathname).toBe(
      '/repos/octo/..%3Fx%3D%23y/issues/7/comments'
    );
  });
});
