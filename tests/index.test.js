'use strict';

/**
 * The entry point of the action (src/index.js) with everything it touches
 * replaced: the toolkit loader, the gate, the environment, the process and the
 * console. tests/action.integration.test.js runs the same file as a process.
 */

const { main, runContext } = require('../src/index');

function makeCore() {
  return { failed: [], setFailed: jest.fn() };
}

function makeDeps(overrides = {}) {
  const core = makeCore();
  return {
    core,
    deps: {
      loadCore: jest.fn(async () => core),
      run: jest.fn(async () => {}),
      env: { GITHUB_SHA: 'abc123', GITHUB_EVENT_NAME: 'push' },
      process: {},
      console: { error: jest.fn() },
      ...overrides,
    },
  };
}

describe('runContext', () => {
  test('takes the commit and the event from the environment', () => {
    expect(runContext({ GITHUB_SHA: 'abc123', GITHUB_EVENT_NAME: 'pull_request' })).toEqual({
      context: { sha: 'abc123', eventName: 'pull_request' },
    });
  });

  test('leaves both undefined outside a workflow run', () => {
    expect(runContext({})).toEqual({ context: { sha: undefined, eventName: undefined } });
  });
});

describe('main', () => {
  test('requiring the module does not start the action', () => {
    // The require at the top of this file would have loaded the toolkit and
    // run the gate against this process; main is only a function here.
    expect(typeof main).toBe('function');
    expect(process.exitCode).toBeUndefined();
  });

  test('hands the toolkit and the run context to the gate', async () => {
    const { core, deps } = makeDeps();

    await main(deps);

    expect(deps.loadCore).toHaveBeenCalledTimes(1);
    expect(deps.run).toHaveBeenCalledTimes(1);
    const toolkit = deps.run.mock.calls[0][0];
    expect(toolkit.core).toBe(core);
    expect(toolkit.github).toEqual({ context: { sha: 'abc123', eventName: 'push' } });
    expect(core.setFailed).not.toHaveBeenCalled();
    expect(deps.console.error).not.toHaveBeenCalled();
    expect(deps.process.exitCode).toBeUndefined();
  });

  test('fails the step with the message of an error the gate threw', async () => {
    const { core, deps } = makeDeps({
      run: jest.fn(async () => {
        throw new Error('history file is a directory');
      }),
    });

    await expect(main(deps)).resolves.toBeUndefined();

    expect(core.setFailed).toHaveBeenCalledTimes(1);
    expect(core.setFailed).toHaveBeenCalledWith('history file is a directory');
    expect(deps.console.error).not.toHaveBeenCalled();
    // The toolkit sets the exit code when it marks the step as failed.
    expect(deps.process.exitCode).toBeUndefined();
  });

  test.each([
    ['a string', 'plain string', 'plain string'],
    ['undefined', undefined, 'undefined'],
    ['null', null, 'null'],
    ['an error without a message', new Error(''), 'Error'],
    ['an object without a message', { code: 7 }, '[object Object]'],
  ])('fails the step when the gate rejects with %s', async (_label, thrown, expected) => {
    const { core, deps } = makeDeps({ run: jest.fn(() => Promise.reject(thrown)) });

    await main(deps);

    expect(core.setFailed).toHaveBeenCalledWith(expected);
  });

  test('prints the error and fails the process when the toolkit cannot be loaded', async () => {
    const failure = new Error('Cannot find package @actions/core');
    const { core, deps } = makeDeps({
      loadCore: jest.fn(async () => {
        throw failure;
      }),
    });

    await expect(main(deps)).resolves.toBeUndefined();

    expect(deps.run).not.toHaveBeenCalled();
    expect(core.setFailed).not.toHaveBeenCalled();
    expect(deps.console.error).toHaveBeenCalledWith(failure);
    expect(deps.process.exitCode).toBe(1);
  });

  test('a gate that throws synchronously is reported the same way', async () => {
    const { core, deps } = makeDeps({
      run: () => {
        throw new Error('sync failure');
      },
    });

    await main(deps);

    expect(core.setFailed).toHaveBeenCalledWith('sync failure');
  });

  test('defaults to the real gate, environment, process and console', async () => {
    // Only the loader is replaced: it fails, so the real gate never runs, and
    // the failure lands on the real console and process.
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const before = process.exitCode;
    try {
      const failure = new Error('no toolkit');
      await main({
        loadCore: async () => {
          throw failure;
        },
      });
      expect(error).toHaveBeenCalledWith(failure);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
      error.mockRestore();
    }
  });
});
