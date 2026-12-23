'use strict';

/**
 * Which result files a run reads and what happens when one cannot be used:
 * several files, patterns, the Maven and Gradle locations, reports that are
 * malformed or cut short, and tests a reporter re-ran within the run. Driven
 * through `run` with fake toolkit objects, like gate.test.js.
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { run, resultFileCandidates, MAX_RESULT_FILE_BYTES } = require('../src/gate');

const FIXTURES = path.join(__dirname, 'fixtures', 'junit');

let tmp;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-files-'));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Make listing `dir` fail the way a directory owned by another user does. */
function denyListing(dir) {
  const real = fs.readdirSync;
  jest.spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
    if (String(target) === dir) {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${dir}'`), {
        code: 'EACCES',
      });
    }
    return real(target, ...rest);
  });
}

/** What the gate says about a directory made unreadable by denyListing. */
const denied = (dir) =>
  `Could not read result directory "${dir}": EACCES: permission denied, scandir '${dir}'`;

/** A report with one suite; `cases` maps a test name to 'pass' | 'fail' | 'skipped'. */
function junit(classname, cases) {
  const body = Object.entries(cases)
    .map(([name, outcome]) => {
      const open = `<testcase classname="${classname}" name="${name}"`;
      if (outcome === 'fail') return `${open}><failure message="boom in ${name}"/></testcase>`;
      if (outcome === 'skipped') return `${open}><skipped/></testcase>`;
      return `${open}/>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${classname}">\n${body}\n</testsuite>\n`;
}

/** Write `content` to `file` (relative to the temp dir), creating directories. */
function write(file, content) {
  const full = path.join(tmp, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

/** Make a file look like it was written well before the command started. */
function age(file) {
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(path.join(tmp, file), old, old);
}

function fakeSpawn(command) {
  return () => {
    const child = new EventEmitter();
    child.stdin = null;
    child.stdout = null;
    child.stderr = null;
    setImmediate(() => child.emit('close', command(), null));
    return child;
  };
}

/**
 * Build a run in the temp dir. `resultFile` is the `result-file` input ('' for
 * auto-detection), each of its lines relative to the temp dir: the input itself
 * is resolved against the directory the action runs in, so the tests pass
 * absolute paths. `command` is the fake test command and returns its exit code.
 */
function setup({ resultFile = '', command = () => 0, sha = 'abc123', inputs = {} } = {}) {
  const values = {
    command: 'run-tests',
    workdir: tmp,
    'result-file': resultFile
      .split('\n')
      .map((line) => (line.trim() ? line.replace(line.trim(), inTmp(line.trim())) : line))
      .join('\n'),
    'history-file': path.join(tmp, 'history.json'),
    'quarantine-file': path.join(tmp, 'quarantine.json'),
    ...inputs,
  };
  const calls = { outputs: {}, failed: [], info: [], warnings: [], state: {} };
  const core = {
    calls,
    getInput: (name) => (values[name] === undefined ? '' : String(values[name])),
    setOutput: (name, value) => {
      calls.outputs[name] = value;
    },
    setFailed: (message) => calls.failed.push(message),
    info: (message) => calls.info.push(message),
    warning: (message) => calls.warnings.push(message),
    setSecret: () => {},
    saveState: (name, value) => {
      calls.state[name] = value;
    },
  };
  const github = { context: { sha, eventName: 'push' } };
  return {
    core,
    calls,
    history: values['history-file'],
    go: () =>
      run({
        core,
        spawn: fakeSpawn(command),
        github,
        env: { PATH: '/usr/bin' },
        platform: 'linux',
      }),
  };
}

/** Recorded outcomes per test id in the history file, as "P"/"F" strings. */
function recorded(file) {
  const { tests } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Object.fromEntries(
    Object.entries(tests).map(([id, entry]) => [
      id,
      entry.outcomes.map((o) => (o.outcome === 'pass' ? 'P' : 'F')).join(''),
    ])
  );
}

const rel = (...parts) => path.join(tmp, ...parts);

/** A path or pattern in the temp dir, as it is given in the `result-file` input. */
function inTmp(entry) {
  return `${tmp}${path.sep}${entry.split('/').join(path.sep)}`;
}

describe('several result files', () => {
  test('one path per line: every file is read and the results are merged', async () => {
    const t = setup({
      resultFile: 'reports/unit.xml\n  reports/integration.xml  \n\n',
      command: () => {
        write('reports/unit.xml', junit('unit', { a: 'pass', b: 'pass' }));
        write('reports/integration.xml', junit('integration', { c: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'unit::a': 'P', 'unit::b': 'P', 'integration::c': 'P' });
    expect(t.calls.info).toContain('All 3 parsed test(s) passed. Gate passes.');
    expect(t.calls.info.find((line) => line.startsWith('Parsed '))).toBe(
      `Parsed 3 tests from 2 result files: ${rel('reports', 'unit.xml')}, ${rel('reports', 'integration.xml')}`
    );
  });

  test('a failure in the second file gates the run', async () => {
    const t = setup({
      resultFile: 'a.xml\nb.xml',
      command: () => {
        write('a.xml', junit('A', { ok: 'pass' }));
        write('b.xml', junit('B', { broken: 'fail' }));
        return 1;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('B::broken');
    expect(t.calls.outputs['deterministic-failures']).toBe(1);
    expect(recorded(t.history)).toEqual({ 'A::ok': 'P', 'B::broken': 'F' });
  });

  test('a listed file that was not written fails the run, even if the others were', async () => {
    const t = setup({
      resultFile: 'a.xml\nb.xml',
      command: () => {
        write('a.xml', junit('A', { ok: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain(`Result file "${rel('b.xml')}" does not exist`);
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('a listed file left over from an earlier run fails the run', async () => {
    write('b.xml', junit('B', { broken: 'fail' }));
    age('b.xml');
    const t = setup({
      resultFile: 'a.xml\nb.xml',
      command: () => {
        write('a.xml', junit('A', { ok: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain(rel('b.xml'));
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('the same file listed twice is read once', async () => {
    const t = setup({
      resultFile: 'a.xml\na.xml\n./a.xml\nsub/../a.xml',
      command: () => {
        // "sub/.." only resolves on POSIX when the directory is there.
        write('sub/note.txt', 'not a report');
        write('a.xml', junit('A', { ok: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.warnings.join('\n')).not.toMatch(/more than once|duplicate/i);
    expect(recorded(t.history)).toEqual({ 'A::ok': 'P' });
  });

  test('the same test in two files is one sample, and a failure wins', async () => {
    const t = setup({
      resultFile: 'a.xml\nb.xml',
      command: () => {
        write('a.xml', junit('S', { t: 'pass' }));
        write('b.xml', junit('S', { t: 'fail' }));
        return 1;
      },
    });
    await t.go();

    expect(recorded(t.history)).toEqual({ 'S::t': 'F' });
    expect(t.calls.failed).toHaveLength(1);
  });
});

describe('result-file patterns', () => {
  test('"*" reads every matching file', async () => {
    const t = setup({
      resultFile: 'target/surefire-reports/TEST-*.xml',
      command: () => {
        write('target/surefire-reports/TEST-com.A.xml', junit('com.A', { one: 'pass' }));
        write('target/surefire-reports/TEST-com.B.xml', junit('com.B', { two: 'fail' }));
        write('target/surefire-reports/TEST-com.C.xml', junit('com.C', { three: 'pass' }));
        write('target/surefire-reports/com.A.txt', 'Tests run: 1');
        write('target/surefire-reports/testng-results.xml', '<testng-results/>');
        return 1;
      },
    });
    await t.go();

    expect(recorded(t.history)).toEqual({
      'com.A::one': 'P',
      'com.B::two': 'F',
      'com.C::three': 'P',
    });
    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('com.B::two');
    expect(t.calls.outputs['deterministic-failures']).toBe(1);
  });

  test('"**" finds the reports of every module', async () => {
    const t = setup({
      resultFile: '**/target/surefire-reports/TEST-*.xml',
      command: () => {
        write('api/target/surefire-reports/TEST-Api.xml', junit('Api', { a: 'pass' }));
        write('core/db/target/surefire-reports/TEST-Db.xml', junit('Db', { b: 'pass' }));
        write('node_modules/x/target/surefire-reports/TEST-Dep.xml', junit('Dep', { c: 'fail' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'Api::a': 'P', 'Db::b': 'P' });
  });

  test('patterns and plain paths can be mixed', async () => {
    const t = setup({
      resultFile: 'unit/*.xml\ne2e/results.xml',
      command: () => {
        write('unit/a.xml', junit('A', { a: 'pass' }));
        write('unit/b.xml', junit('B', { b: 'pass' }));
        write('e2e/results.xml', junit('E', { e: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(Object.keys(recorded(t.history)).sort()).toEqual(['A::a', 'B::b', 'E::e']);
  });

  test('a pattern that matches nothing is a clear failure', async () => {
    const t = setup({ resultFile: 'reports/*.xml', command: () => 3 });
    await t.go();

    expect(t.calls.failed).toEqual([
      `Result file pattern "${inTmp('reports/*.xml')}" matched no files (test command exited 3). ` +
        'Check the "result-file" input and that the command writes its results there.',
    ]);
    expect(t.calls.outputs['exit-code']).toBe(3);
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('one pattern of several matching nothing fails the run', async () => {
    const t = setup({
      resultFile: 'unit/*.xml\ne2e/*.xml',
      command: () => {
        write('unit/a.xml', junit('A', { a: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain(
      `Result file pattern "${inTmp('e2e/*.xml')}" matched no files`
    );
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('matching files left over from an earlier run are left out, with a warning', async () => {
    write('reports/TEST-Old.xml', junit('Old', { removed: 'fail' }));
    age('reports/TEST-Old.xml');
    const t = setup({
      resultFile: 'reports/TEST-*.xml',
      command: () => {
        write('reports/TEST-New.xml', junit('New', { a: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'New::a': 'P' });
    const warning = t.calls.warnings.find((line) => line.includes('TEST-Old.xml'));
    expect(warning).toMatch(/^1 result file not written by this run of the test command/);
    expect(warning).toContain('not part of this gate');
  });

  test('a pattern matching only files from an earlier run fails the run', async () => {
    write('reports/TEST-Old.xml', junit('Old', { a: 'pass' }));
    age('reports/TEST-Old.xml');
    const t = setup({ resultFile: 'reports/TEST-*.xml', command: () => 0 });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('TEST-Old.xml');
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('a pattern too broad to search is rejected', async () => {
    // 150 x 150 directories is more than the search goes through.
    for (let i = 0; i < 150; i += 1) fs.mkdirSync(rel('wide', `d${i}`), { recursive: true });
    const real = fs.readdirSync;
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation((dir, ...rest) => {
      const text = String(dir);
      if (!text.includes(`${path.sep}wide`)) return real(dir, ...rest);
      // Every directory below wide/ looks like wide/ itself, a few levels down.
      const depth = text.slice(text.indexOf(`${path.sep}wide`)).split(path.sep).length;
      return depth > 5 ? [] : real(rel('wide'), ...rest);
    });
    try {
      const t = setup({ resultFile: 'wide/**/TEST-*.xml', command: () => 0 });
      await t.go();
      expect(t.calls.failed).toEqual([
        `Input "result-file": the pattern "${inTmp('wide/**/TEST-*.xml')}" is too broad: it searches more than 20000 directories.`,
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test('an unreadable directory elsewhere in the tree does not fail a pattern that found its results', async () => {
    fs.mkdirSync(rel('secretdir'));
    const t = setup({
      resultFile: '**/target/surefire-reports/TEST-*.xml',
      command: () => {
        write('api/target/surefire-reports/TEST-A.xml', junit('A', { a: 'pass' }));
        return 0;
      },
    });
    denyListing(rel('secretdir'));
    await t.go();

    const report = rel('api', 'target', 'surefire-reports', 'TEST-A.xml');
    expect(t.calls.failed).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'A::a': 'P' });
    expect(t.calls.info).toContain(`Parsed 1 tests from ${report}`);
    // The directory that was not searched is still named.
    expect(t.calls.warnings).toEqual([
      `${denied(rel('secretdir'))}. Results there, if any, are not part of this gate; ` +
        `it uses "${report}".`,
    ]);
  });

  test('a failing test is still gated on when a directory elsewhere is unreadable', async () => {
    fs.mkdirSync(rel('secretdir'));
    const t = setup({
      resultFile: '**/TEST-*.xml',
      command: () => {
        write('api/TEST-A.xml', junit('A', { a: 'fail' }));
        return 1;
      },
    });
    denyListing(rel('secretdir'));
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('A::a');
    expect(t.calls.warnings).toHaveLength(1);
    expect(t.calls.warnings[0]).toContain(denied(rel('secretdir')));
  });

  test('an unreadable directory fails a pattern that found no results of this run', async () => {
    fs.mkdirSync(rel('secretdir'));
    write('old/TEST-Old.xml', junit('Old', { a: 'pass' }));
    age('old/TEST-Old.xml');
    const t = setup({ resultFile: '**/TEST-*.xml', command: () => 0 });
    denyListing(rel('secretdir'));
    await t.go();

    // Not "matched no files" and not "stale": the results may be in there.
    expect(t.calls.failed).toEqual([
      `${denied(rel('secretdir')).replace('":', '" (test command exited 0):')}`,
    ]);
    expect(t.calls.warnings).toEqual([]);
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('each pattern must find its own results: one that did not fails on the unreadable directory', async () => {
    fs.mkdirSync(rel('secretdir'));
    const t = setup({
      resultFile: '**/surefire-reports/TEST-*.xml\n**/failsafe-reports/TEST-*.xml',
      command: () => {
        write('api/target/surefire-reports/TEST-A.xml', junit('A', { a: 'pass' }));
        return 0;
      },
    });
    denyListing(rel('secretdir'));
    await t.go();

    // Named once, although both patterns ran into it.
    expect(t.calls.failed).toEqual([
      `${denied(rel('secretdir')).replace('":', '" (test command exited 0):')}`,
    ]);
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('a pattern that finds results does not excuse a plain path that cannot be inspected', async () => {
    fs.mkdirSync(rel('secretdir'));
    const plain = rel('locked', 'junit.xml');
    const t = setup({
      resultFile: '**/TEST-*.xml\nlocked/junit.xml',
      command: () => {
        write('api/TEST-A.xml', junit('A', { a: 'pass' }));
        return 0;
      },
    });
    denyListing(rel('secretdir'));
    const realStat = fs.statSync;
    jest.spyOn(fs, 'statSync').mockImplementation((target, ...rest) => {
      if (String(target) === plain) {
        throw Object.assign(new Error(`EACCES: permission denied, stat '${plain}'`), {
          code: 'EACCES',
        });
      }
      return realStat(target, ...rest);
    });
    await t.go();

    // The file the user named leads; the directory is mentioned after it.
    expect(t.calls.failed).toEqual([
      `Could not read result file "${plain}" (test command exited 0): ` +
        `EACCES: permission denied, stat '${plain}'. ` +
        `Also could not read result directory "${rel('secretdir')}": ` +
        `EACCES: permission denied, scandir '${rel('secretdir')}'`,
    ]);
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('resultFileCandidates lists what a pattern matches', () => {
    write('r/TEST-a.xml', '');
    write('r/TEST-b.xml', '');
    write('r/other.xml', '');
    expect(
      resultFileCandidates({
        resultFile: `${inTmp('r/TEST-*.xml')}\nplain.xml`,
        workdir: 'x',
        workspace: tmp,
      })
    ).toEqual([rel('r', 'TEST-a.xml'), rel('r', 'TEST-b.xml'), rel('plain.xml')]);
  });
});

describe('auto-detected locations', () => {
  test('Maven: every TEST-*.xml under target/surefire-reports is read', async () => {
    const t = setup({
      command: () => {
        write('target/surefire-reports/TEST-com.A.xml', junit('com.A', { one: 'pass' }));
        write('target/surefire-reports/TEST-com.B.xml', junit('com.B', { two: 'fail' }));
        write('target/surefire-reports/com.A.txt', 'Tests run: 1');
        return 1;
      },
    });
    await t.go();

    expect(recorded(t.history)).toEqual({ 'com.A::one': 'P', 'com.B::two': 'F' });
    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('com.B::two');
  });

  test('Maven: the reports of the Surefire fixtures are read from bytes', async () => {
    const t = setup({
      command: () => {
        for (const name of ['surefire.xml', 'surefire-rerun.xml']) {
          write(`target/surefire-reports/TEST-${name}`, fs.readFileSync(path.join(FIXTURES, name)));
        }
        return 1;
      },
    });
    await t.go();

    expect(recorded(t.history)).toEqual({
      'com.example.RetryTest::passesOnSecondTry': 'FP',
      'com.example.RetryTest::errorsThenPasses': 'FP',
      'com.example.RetryTest::failsEveryTime': 'F',
      'com.example.OrderServiceTest::createsOrder': 'P',
      'com.example.OrderServiceTest::rejectsEmptyCart': 'F',
      'com.example.OrderServiceTest::loadsCatalog': 'F',
    });
    expect(t.calls.outputs['deterministic-failures']).toBe(3);
  });

  test('Maven failsafe reports are found', async () => {
    const t = setup({
      command: () => {
        write('target/failsafe-reports/TEST-com.IT.xml', junit('com.IT', { it: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'com.IT::it': 'P' });
  });

  test('Gradle: every TEST-*.xml under build/test-results/<task> is read', async () => {
    const t = setup({
      command: () => {
        write('build/test-results/test/TEST-com.A.xml', junit('com.A', { one: 'pass' }));
        write('build/test-results/test/TEST-com.B.xml', junit('com.B', { two: 'pass' }));
        write(
          'build/test-results/integrationTest/TEST-com.C.xml',
          junit('com.C', { three: 'fail' })
        );
        write('build/test-results/test/binary/results.bin', 'not xml');
        return 1;
      },
    });
    await t.go();

    expect(recorded(t.history)).toEqual({
      'com.C::three': 'F',
      'com.A::one': 'P',
      'com.B::two': 'P',
    });
    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('com.C::three');
  });

  test('the location is named when several files are used', async () => {
    const t = setup({
      command: () => {
        write('target/surefire-reports/TEST-A.xml', junit('A', { a: 'pass' }));
        write('target/surefire-reports/TEST-B.xml', junit('B', { b: 'pass' }));
        return 0;
      },
    });
    await t.go();

    const parsed = t.calls.info.find((line) => line.startsWith('Parsed '));
    expect(parsed).toContain('Parsed 2 tests from 2 result files: ');
    expect(parsed).toContain('TEST-A.xml');
    expect(parsed).toContain('TEST-B.xml');
  });

  test('reports left over from an earlier run are not mixed into this one', async () => {
    write('target/surefire-reports/TEST-Old.xml', junit('Old', { gone: 'fail' }));
    age('target/surefire-reports/TEST-Old.xml');
    const t = setup({
      command: () => {
        write('target/surefire-reports/TEST-New.xml', junit('New', { a: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'New::a': 'P' });
  });

  test('results in several locations are all read', async () => {
    const t = setup({
      command: () => {
        write('junit.xml', junit('Root', { r: 'pass' }));
        write('target/surefire-reports/TEST-A.xml', junit('A', { a: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(t.calls.warnings).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'Root::r': 'P', 'A::a': 'P' });
    expect(t.calls.info).toContain(
      `Parsed 2 tests from 2 result files: ${rel('junit.xml')}, ${rel('target', 'surefire-reports', 'TEST-A.xml')}`
    );
  });

  test('a failure in a later location gates the run, even on exit 0', async () => {
    const t = setup({
      command: () => {
        write('target/surefire-reports/TEST-a.A.xml', junit('a.A', { unit: 'pass' }));
        write('target/failsafe-reports/TEST-a.IT.xml', junit('a.IT', { integration: 'fail' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('a.IT::integration');
    expect(t.calls.info.join('\n')).not.toMatch(/Gate passes/);
    expect(t.calls.outputs['deterministic-failures']).toBe(1);
    expect(recorded(t.history)).toEqual({ 'a.A::unit': 'P', 'a.IT::integration': 'F' });
  });

  test.each([
    ['junit.xml', 'build/test-results/test/TEST-B.xml'],
    ['test-results/junit.xml', 'results.xml'],
    ['surefire-reports/TEST-A.xml', 'target/surefire-reports/TEST-B.xml'],
    ['target/failsafe-reports/TEST-A.xml', 'build/test-results/it/TEST-B.xml'],
  ])('a failure is found whichever of %s and %s holds it', async (first, second) => {
    for (const failing of [first, second]) {
      fs.rmSync(rel(first), { force: true });
      fs.rmSync(rel(second), { force: true });
      fs.rmSync(rel('history.json'), { force: true });
      const t = setup({
        command: () => {
          write(first, junit('A', { a: failing === first ? 'fail' : 'pass' }));
          write(second, junit('B', { b: failing === second ? 'fail' : 'pass' }));
          return 1;
        },
      });
      await t.go();

      expect(t.calls.failed).toHaveLength(1);
      expect(t.calls.outputs['deterministic-failures']).toBe(1);
      expect(recorded(t.history)).toEqual(
        failing === first ? { 'A::a': 'F', 'B::b': 'P' } : { 'A::a': 'P', 'B::b': 'F' }
      );
    }
  });

  test('a report written to two locations is one sample per test', async () => {
    const t = setup({
      command: () => {
        write('junit.xml', junit('S', { t: 'pass', u: 'fail' }));
        write('test-results/junit.xml', junit('S', { t: 'pass', u: 'fail' }));
        return 1;
      },
    });
    await t.go();

    expect(recorded(t.history)).toEqual({ 'S::t': 'P', 'S::u': 'F' });
    expect(t.calls.outputs['deterministic-failures']).toBe(1);
    expect(t.calls.warnings).toEqual([
      '2 test ids appear(s) more than once in the results; each is counted once for this run, ' +
        'as failed if any of its entries failed: S::t, S::u.',
    ]);
  });

  test('a location that holds only reports of an earlier run is left alone', async () => {
    write('results.xml', junit('Old', { gone: 'fail' }));
    age('results.xml');
    write('target/failsafe-reports/TEST-Old.xml', junit('OldIT', { gone: 'fail' }));
    age('target/failsafe-reports/TEST-Old.xml');
    const t = setup({
      command: () => {
        write('target/failsafe-reports/TEST-New.xml', junit('NewIT', { it: 'pass' }));
        write('junit.xml', junit('New', { a: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'New::a': 'P', 'NewIT::it': 'P' });
    // Only the leftover next to a fresh report is worth a warning.
    expect(t.calls.warnings).toEqual([
      '1 result file not written by this run of the test command (left over from an earlier ' +
        `run) and not part of this gate: ${rel('target', 'failsafe-reports', 'TEST-Old.xml')}.`,
    ]);
  });
});

describe('reports without test cases', () => {
  const EMPTY = '<testsuite name="empty"></testsuite>';

  test('one empty report is named', async () => {
    const t = setup({
      resultFile: 'junit.xml',
      command: () => {
        write('junit.xml', EMPTY);
        return 0;
      },
    });
    await t.go();

    const named = `result file "${rel('junit.xml')}"`;
    expect(t.calls.failed).toEqual([]);
    expect(t.calls.warnings).toEqual([`No test cases parsed from ${named}.`]);
    expect(t.calls.info).toContain(
      `No test cases were parsed from ${named}, so there is nothing to fail on. Gate passes.`
    );
  });

  test('several empty reports are not called "the result file"', async () => {
    const t = setup({
      resultFile: 'reports/*.xml',
      command: () => {
        write('reports/a.xml', EMPTY);
        write('reports/b.xml', EMPTY);
        write('reports/c.xml', EMPTY);
        return 0;
      },
    });
    await t.go();

    const named =
      'the 3 result files ' +
      `(${rel('reports', 'a.xml')}, ${rel('reports', 'b.xml')}, ${rel('reports', 'c.xml')})`;
    expect(t.calls.failed).toEqual([]);
    expect(t.calls.warnings).toEqual([`No test cases parsed from ${named}.`]);
    expect(t.calls.info).toContain(
      `No test cases were parsed from ${named}, so there is nothing to fail on. Gate passes.`
    );
    expect(t.calls.info.join('\n')).not.toMatch(/the result file\b(?!s)/);
  });

  test('a non-zero exit with several empty reports names them too', async () => {
    const t = setup({
      command: () => {
        write('target/surefire-reports/TEST-A.xml', EMPTY);
        write('target/surefire-reports/TEST-B.xml', EMPTY);
        return 2;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([
      'Gate failed: test command exited 2 but no test cases were parsed from the 2 result files ' +
        `(${rel('target', 'surefire-reports', 'TEST-A.xml')}, ${rel('target', 'surefire-reports', 'TEST-B.xml')}), ` +
        'so nothing in the results explains the failure. The command may have crashed, failed ' +
        'to build or been killed.',
    ]);
  });
});

describe('a result file too large to read', () => {
  /** Run the gate on a small report whose size is reported as `size` bytes. */
  async function runWithSize(size) {
    const t = setup({
      resultFile: 'junit.xml',
      command: () => {
        write('junit.xml', junit('A', { a: 'pass' }));
        return 0;
      },
    });
    const realStat = fs.statSync;
    jest.spyOn(fs, 'statSync').mockImplementation((target, ...rest) => {
      const stat = realStat(target, ...rest);
      if (String(target) === rel('junit.xml')) stat.size = size;
      return stat;
    });
    const read = jest.spyOn(fs, 'readFileSync');
    await t.go();
    const wasRead = read.mock.calls.some(([target]) => String(target) === rel('junit.xml'));
    jest.restoreAllMocks();
    return { ...t, wasRead };
  }

  test('the limit is 256 MiB', () => {
    expect(MAX_RESULT_FILE_BYTES).toBe(256 * 1024 * 1024);
  });

  test('a file over the limit is refused without being read', async () => {
    const t = await runWithSize(MAX_RESULT_FILE_BYTES + 1);

    expect(t.calls.failed).toEqual([
      `Result file "${rel('junit.xml')}" is too large to read (268435457 bytes; the limit is ` +
        '268435456 bytes).',
    ]);
    expect(t.wasRead).toBe(false);
    expect(t.calls.outputs['exit-code']).toBe(0);
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('a file of exactly the limit is read', async () => {
    const t = await runWithSize(MAX_RESULT_FILE_BYTES);

    expect(t.calls.failed).toEqual([]);
    expect(t.wasRead).toBe(true);
    expect(recorded(t.history)).toEqual({ 'A::a': 'P' });
  });
});

describe('a report that cannot be read in full', () => {
  const unusable = (file, reason) =>
    `Result file "${file}" is not a usable JUnit XML report: ${reason}. It may have been cut ` +
    'short or written in another format; the gate does not guess at results it cannot read in full.';

  test('a report cut short fails the gate, whatever the exit code', async () => {
    for (const exitCode of [0, 1]) {
      // Start each round without the report of the previous one: an identical
      // file rewritten within the same clock tick looks unchanged.
      fs.rmSync(rel('junit.xml'), { force: true });
      const t = setup({
        resultFile: 'junit.xml',
        command: () => {
          write(
            'junit.xml',
            '<testsuite><testcase classname="a" name="ok"/><testcase classname="a" name="b"><failure>x'
          );
          return exitCode;
        },
      });
      await t.go();

      expect(t.calls.failed).toEqual([
        unusable(
          rel('junit.xml'),
          'malformed XML: Unexpected end of file: <failure> (opened at line 1) is not closed ' +
            '(line 1, column 90)'
        ),
      ]);
      expect(t.calls.outputs['exit-code']).toBe(exitCode);
      expect(Object.keys(t.calls.outputs).sort()).toEqual([
        'deterministic-failures',
        'exit-code',
        'flaky-count',
        'quarantined-count',
      ]);
      expect(fs.existsSync(t.history)).toBe(false);
    }
  });

  test.each([
    ['JSON', '{"json":true}', /malformed XML: Unexpected text before the root element/],
    ['TAP', 'TAP version 13\n1..1\nok 1 - works\n', /malformed XML: /],
    ['an empty file', '', /: the file is empty\./],
    ['another kind of XML', '<coverage line-rate="1"/>', /the root element is <coverage>/],
    [
      'mismatched tags',
      '<testsuite><testcase name="a"></testsuite>',
      /malformed XML: Unexpected <\/testsuite>/,
    ],
  ])('%s is not taken for a report without tests', async (_name, content, reason) => {
    const t = setup({
      resultFile: 'junit.xml',
      command: () => {
        write('junit.xml', content);
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('is not a usable JUnit XML report');
    expect(t.calls.failed[0]).toMatch(reason);
    expect(t.calls.info.join('\n')).not.toMatch(/Gate passes/);
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('one bad file among several fails the run and nothing is recorded', async () => {
    const t = setup({
      resultFile: 'reports/*.xml',
      command: () => {
        write('reports/a.xml', junit('A', { a: 'pass' }));
        write('reports/b.xml', '<testsuite><testcase classname="B" name="b">');
        write('reports/c.xml', junit('C', { c: 'pass' }));
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain(`Result file "${rel('reports', 'b.xml')}" is not a usable`);
    expect(fs.existsSync(t.history)).toBe(false);
  });

  test('an auto-detected report that is malformed fails the run too', async () => {
    const t = setup({
      command: () => {
        write('junit.xml', '<testsuite><testcase name="a">');
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('is not a usable JUnit XML report');
  });

  test('a report in UTF-16 is read', async () => {
    const t = setup({
      resultFile: 'junit.xml',
      command: () => {
        const text = `<?xml version="1.0" encoding="UTF-16"?><testsuite><testcase classname="caf\u00e9" name="t"/></testsuite>`;
        write(
          'junit.xml',
          Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
        );
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(recorded(t.history)).toEqual({ 'caf\u00e9::t': 'P' });
  });
});

describe('failures a suite reports outside its test cases', () => {
  const HOOK_FAILED =
    '<testsuites errors="1"><testsuite name="s" tests="1" errors="1" failures="0">' +
    '<error message="beforeAll hook failed" type="Error">x</error>' +
    '<testcase name="a" classname="m" time="0"/></testsuite></testsuites>';

  test('a suite-level error gates the run', async () => {
    const t = setup({
      resultFile: 'junit.xml',
      command: () => {
        write('junit.xml', HOOK_FAILED);
        return 1;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.failed[0]).toContain('s::(suite error)');
    expect(t.calls.outputs['deterministic-failures']).toBe(1);
    expect(recorded(t.history)).toEqual({ 's::(suite error)': 'F', 'm::a': 'P' });
  });

  test('counters without a failing test case gate the run, even on exit 0', async () => {
    const t = setup({
      resultFile: 'junit.xml',
      command: () => {
        write(
          'junit.xml',
          '<testsuite name="s" tests="1" failures="1"><testcase classname="m" name="a"/></testsuite>'
        );
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toHaveLength(1);
    expect(t.calls.info.join('\n')).not.toMatch(/Gate passes/);
    expect(recorded(t.history)).toEqual({ 'm::a': 'P', 's::(suite failures)': 'F' });
  });
});

describe('tests the reporter re-ran within the run', () => {
  const RERUN =
    '<testsuite name="s"><testcase classname="a" name="flk">' +
    '<flakyFailure message="m" type="T">trace</flakyFailure></testcase>' +
    '<testcase classname="a" name="steady"/></testsuite>';

  test('a failure followed by a pass is recorded for the test, on this commit', async () => {
    const t = setup({
      resultFile: 'junit.xml',
      command: () => {
        write('junit.xml', RERUN);
        return 0;
      },
    });
    await t.go();

    expect(t.calls.failed).toEqual([]);
    expect(JSON.parse(fs.readFileSync(t.history, 'utf8')).tests['a::flk']).toEqual({
      lastRun: 1,
      outcomes: [
        { sha: 'abc123', outcome: 'fail' },
        { sha: 'abc123', outcome: 'pass' },
      ],
    });
    expect(recorded(t.history)['a::steady']).toBe('P');
    expect(t.calls.info).toContain(
      '1 test failed and then passed when re-run within this run; each is recorded as a ' +
        'failure followed by a pass: a::flk.'
    );
  });

  test('when the test then fails on another commit it is known to be flaky', async () => {
    const first = setup({
      resultFile: 'junit.xml',
      sha: 'commit1',
      command: () => {
        write('junit.xml', RERUN);
        return 0;
      },
    });
    await first.go();

    const second = setup({
      resultFile: 'junit.xml',
      sha: 'commit2',
      command: () => {
        write(
          'junit.xml',
          '<testsuite name="s"><testcase classname="a" name="flk"><failure message="m"/></testcase>' +
            '<testcase classname="a" name="steady"/></testsuite>'
        );
        return 1;
      },
    });
    await second.go();

    expect(recorded(second.history)['a::flk']).toBe('FPF');
    expect(second.calls.outputs['flaky-count']).toBe(1);
    expect(second.calls.outputs['deterministic-failures']).toBe(0);
    expect(second.calls.failed).toEqual([]);
  });

  test('without the re-run evidence the same failure gates the run', async () => {
    const first = setup({
      resultFile: 'junit.xml',
      sha: 'commit1',
      command: () => {
        write('junit.xml', junit('a', { flk: 'pass', steady: 'pass' }));
        return 0;
      },
    });
    await first.go();

    const second = setup({
      resultFile: 'junit.xml',
      sha: 'commit2',
      command: () => {
        write('junit.xml', junit('a', { flk: 'fail', steady: 'pass' }));
        return 1;
      },
    });
    await second.go();

    expect(recorded(second.history)['a::flk']).toBe('PF');
    expect(second.calls.outputs['deterministic-failures']).toBe(1);
    expect(second.calls.failed).toHaveLength(1);
  });
});
