'use strict';

/**
 * The entry point of the post step (src/post.js) with everything it touches
 * replaced: the toolkit loader, the comment logic, fetch, the environment and
 * the console. tests/post.integration.test.js runs the same file as a process.
 */

const { main } = require('../src/post');

function makeDeps(overrides = {}) {
  const core = { warning: jest.fn(), setFailed: jest.fn() };
  return {
    core,
    deps: {
      loadCore: jest.fn(async () => core),
      postReport: jest.fn(async () => {}),
      fetch: jest.fn(),
      env: { GITHUB_REPOSITORY: 'octo/repo' },
      console: { warn: jest.fn() },
      ...overrides,
    },
  };
}

describe('main', () => {
  test('requiring the module does not start the post step', async () => {
    // A post step that started here would fail to load the toolkit (Jest does
    // not run the dynamic import) and say so on the console.
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let loaded;
      jest.isolateModules(() => {
        loaded = require('../src/post');
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(typeof loaded.main).toBe('function');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('hands the toolkit, fetch and the environment to the comment logic', async () => {
    const { core, deps } = makeDeps();

    await main(deps);

    expect(deps.postReport).toHaveBeenCalledTimes(1);
    const given = deps.postReport.mock.calls[0][0];
    expect(given.core).toBe(core);
    expect(given.fetch).toBe(deps.fetch);
    expect(given.env).toBe(deps.env);
    expect(core.warning).not.toHaveBeenCalled();
    expect(deps.console.warn).not.toHaveBeenCalled();
  });

  test('an error from the comment logic is a warning, never a failure', async () => {
    const { core, deps } = makeDeps({
      postReport: jest.fn(async () => {
        throw new Error('socket hang up');
      }),
    });
    const before = process.exitCode;

    await expect(main(deps)).resolves.toBeUndefined();

    expect(core.warning).toHaveBeenCalledTimes(1);
    expect(core.warning).toHaveBeenCalledWith('Post step error: socket hang up');
    expect(core.setFailed).not.toHaveBeenCalled();
    expect(deps.console.warn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(before);
  });

  test.each([
    ['a string', 'plain string', 'Post step error: plain string'],
    ['undefined', undefined, 'Post step error: undefined'],
    ['an error without a message', new Error(''), 'Post step error: Error'],
  ])('warns when the comment logic rejects with %s', async (_label, thrown, expected) => {
    const { core, deps } = makeDeps({ postReport: jest.fn(() => Promise.reject(thrown)) });

    await main(deps);

    expect(core.warning).toHaveBeenCalledWith(expected);
  });

  test('warns on the console when the toolkit cannot be loaded', async () => {
    const { core, deps } = makeDeps({
      loadCore: jest.fn(async () => {
        throw new Error('Cannot find package @actions/core');
      }),
    });
    const before = process.exitCode;

    await expect(main(deps)).resolves.toBeUndefined();

    expect(deps.postReport).not.toHaveBeenCalled();
    expect(core.warning).not.toHaveBeenCalled();
    expect(deps.console.warn).toHaveBeenCalledTimes(1);
    expect(deps.console.warn).toHaveBeenCalledWith(
      'Post step error: Cannot find package @actions/core'
    );
    expect(process.exitCode).toBe(before);
  });

  test('the console warning cannot carry a workflow command', async () => {
    // Without the toolkit nothing escapes the text, and the runner reads the
    // output of the step for commands.
    const { deps } = makeDeps({
      loadCore: jest.fn(async () => {
        throw new Error('boom\n::error::injected');
      }),
    });

    await main(deps);

    const [printed] = deps.console.warn.mock.calls[0];
    expect(printed).toContain('Post step error: boom');
    expect(printed).not.toMatch(/^::/m);
  });

  test('defaults to the real comment logic, fetch, environment and console', async () => {
    // Only the loader is replaced: it fails, so nothing is posted and the
    // warning lands on the real console.
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await main({
        loadCore: async () => {
          throw new Error('no toolkit');
        },
      });
      expect(warn).toHaveBeenCalledWith('Post step error: no toolkit');
    } finally {
      warn.mockRestore();
    }
  });
});
