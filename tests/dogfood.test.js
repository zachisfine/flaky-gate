'use strict';

/**
 * The cases the self-test workflow runs the built action on
 * (tests/fixtures/dogfood), run here on the source entry point in a child
 * process, with the same command, reports and prepared state. This is what
 * keeps the expectations in the workflow honest before they reach CI; the
 * workflow guards below keep the two in step.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'src', 'index.js');
const FIXTURES = path.join(__dirname, 'fixtures', 'dogfood');
const EMIT = path.join(FIXTURES, 'emit.js');
const CASES = require('./fixtures/dogfood/cases.json');
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'self-test.yml'), 'utf8');

const FLAKY_ID = 'dogfood.checkout::applies the discount';

jest.setTimeout(60000);

let tmp;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-dogfood-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function parseOutputs(file) {
  const outputs = {};
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const heredoc = lines[i].match(/^(.+?)<<(.+)$/);
    if (!heredoc) continue;
    const value = [];
    for (i += 1; i < lines.length && lines[i] !== heredoc[2]; i++) value.push(lines[i]);
    outputs[heredoc[1]] = value.join('\n');
  }
  return outputs;
}

/** Run one case the way the workflow does, with its state under `tmp/<id>`. */
function runCase({ id, report, exitCode, inputs }) {
  const dir = path.join(tmp, id);
  fs.mkdirSync(dir, { recursive: true });
  const seeded = path.join(FIXTURES, 'state', id);
  if (fs.existsSync(seeded)) fs.cpSync(seeded, dir, { recursive: true });

  const files = {
    report: path.join(dir, 'report.xml'),
    history: path.join(dir, 'history.json'),
    quarantine: path.join(dir, 'quarantine.json'),
    output: path.join(tmp, `${id}-output`),
    state: path.join(tmp, `${id}-state`),
    summary: path.join(tmp, `${id}-summary`),
  };
  for (const file of [files.output, files.state, files.summary]) fs.writeFileSync(file, '');

  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^INPUT_/i.test(name) && !/^GITHUB_(OUTPUT|STATE|STEP_SUMMARY|ENV|PATH)$/i.test(name)
    )
  );
  const destination = report === '-' ? '-' : `"${files.report}"`;
  const allInputs = {
    command: `node "${EMIT}" ${report} ${destination} ${exitCode}`,
    'result-file': files.report,
    'history-file': files.history,
    'quarantine-file': files.quarantine,
    ...inputs,
  };
  for (const [name, value] of Object.entries(allInputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  Object.assign(env, {
    GITHUB_OUTPUT: files.output,
    GITHUB_STATE: files.state,
    GITHUB_STEP_SUMMARY: files.summary,
  });

  const result = spawnSync(process.execPath, [ENTRY], {
    cwd: tmp,
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (result.error) throw result.error;
  return {
    step: {
      outcome: result.status === 0 ? 'success' : 'failure',
      ...parseOutputs(files.output),
    },
    log: `${result.stdout}\n${result.stderr}`,
    files,
  };
}

describe('dogfood cases', () => {
  test('cover a blocking failure, a flaky one, a quarantined one and a crash', () => {
    expect(CASES.map((c) => c.id)).toEqual([
      'deterministic',
      'flaky',
      'quarantined',
      'strict',
      'crash',
      'no-report',
    ]);
    // Both ways the gate can decide are exercised, so a gate that always
    // passes, or always fails, cannot get through.
    const outcomes = new Set(CASES.map((c) => c.expect.outcome));
    expect([...outcomes].sort()).toEqual(['failure', 'success']);
  });

  test.each(CASES.map((c) => [c.id, c.title, c]))('%s: %s', (_id, _title, testCase) => {
    const { step, log } = runCase(testCase);
    expect({ step, log }).toEqual({ step: testCase.expect, log });
  });

  test('the flaky case is decided by the prepared history, and adds the test to the quarantine', () => {
    const { files, log } = runCase(CASES.find((c) => c.id === 'flaky'));

    const quarantine = JSON.parse(fs.readFileSync(files.quarantine, 'utf8'));
    expect(Object.keys(quarantine.quarantined)).toEqual([FLAKY_ID]);
    expect(quarantine.quarantined[FLAKY_ID].reason).toMatch(/^auto-detected flaky: /);
    const history = JSON.parse(fs.readFileSync(files.history, 'utf8'));
    expect(history.runs).toBe(4);
    expect(history.tests[FLAKY_ID].outcomes.map((o) => o.outcome)).toEqual([
      'pass',
      'fail',
      'pass',
      'fail',
    ]);
    expect(log).toContain(FLAKY_ID);
  });

  test('the same failure without the prepared history blocks', () => {
    // The deterministic and the flaky case differ in their state only.
    const [deterministic, flaky] = ['deterministic', 'flaky'].map((id) =>
      CASES.find((c) => c.id === id)
    );
    expect({ ...deterministic, id: '', title: '', expect: null }).toEqual({
      ...flaky,
      id: '',
      title: '',
      expect: null,
    });
    expect(fs.existsSync(path.join(FIXTURES, 'state', 'deterministic'))).toBe(false);
    expect(fs.existsSync(path.join(FIXTURES, 'state', 'flaky', 'history.json'))).toBe(true);
  });
});

describe('self-test workflow runs the dogfood cases', () => {
  /** The steps of the workflow, each as its text from "- " to the next step. */
  const steps = WORKFLOW.split(/\n(?= {6}- )/);

  function gateStep(id) {
    return steps.find((step) => new RegExp(`^ {8}id: ${id}$`, 'm').test(step));
  }

  function stepIndex(step) {
    return steps.indexOf(step);
  }

  test('copies the prepared state to where the cases keep theirs', () => {
    const prepare = steps.find((step) => step.includes('tests/fixtures/dogfood/state/.'));
    expect(prepare).toBeDefined();
    expect(prepare).toContain('"$RUNNER_TEMP/dogfood"');
    for (const { id } of CASES) expect(stepIndex(prepare)).toBeLessThan(stepIndex(gateStep(id)));
  });

  test.each(CASES.map((c) => [c.id, c]))('%s: runs the built action on the case', (id, c) => {
    const step = gateStep(id);
    expect(step).toBeDefined();
    expect(step).toMatch(/^ {8}uses: \.\/$/m);

    const dir = `dogfood/${id}`;
    const destination = c.report === '-' ? '-' : `"$RUNNER_TEMP/${dir}/report.xml"`;
    expect(step).toContain(
      `command: node tests/fixtures/dogfood/emit.js ${c.report} ${destination} ${c.exitCode}\n`
    );
    expect(step).toContain(`result-file: \${{ runner.temp }}/${dir}/report.xml\n`);
    expect(step).toContain(`history-file: \${{ runner.temp }}/${dir}/history.json\n`);
    expect(step).toContain(`quarantine-file: \${{ runner.temp }}/${dir}/quarantine.json\n`);
    for (const [name, value] of Object.entries(c.inputs)) {
      expect(step).toContain(`${name}: '${value}'\n`);
    }
    const others = ['fail-on-flaky', 'update-quarantine', 'min-runs', 'quarantine-threshold'];
    for (const name of others.filter((input) => !(input in c.inputs))) {
      expect(step).not.toContain(`${name}:`);
    }
  });

  test.each(CASES.map((c) => [c.id, c]))(
    '%s: lets the job go on and asserts the outcome in the next step',
    (id, c) => {
      const step = gateStep(id);
      // Without it a case that must fail would end the job, and one that must
      // pass would end it before its outputs were checked.
      expect(step).toMatch(/^ {8}continue-on-error: true$/m);

      const assertion = steps[stepIndex(step) + 1];
      const expectations = Object.entries(c.expect)
        .map(([name, value]) => `${name}=${value}`)
        .join(' ');
      expect(assertion).toContain(`run: node scripts/assert-step.js ${expectations}\n`);
      expect(assertion).toContain(`STEP: \${{ toJSON(steps.${id}) }}`);
      expect(assertion).not.toMatch(/continue-on-error|^ {8}if:/m);
    }
  );

  test('asserts the outcome of the run against its own tests', () => {
    const step = gateStep('gate');
    expect(step).toMatch(/^ {8}uses: \.\/$/m);
    const assertions = steps.filter((s) => s.includes('STEP: ${{ toJSON(steps.gate) }}'));
    expect(assertions).toHaveLength(1);
    expect(assertions[0]).toContain(
      'run: node scripts/assert-step.js outcome=success exit-code=0 deterministic-failures=0\n'
    );
    expect(stepIndex(assertions[0])).toBeGreaterThan(stepIndex(step));
  });

  test('every step that may fail is followed by a step that checks it', () => {
    const tolerant = steps.filter((step) => /^ {8}continue-on-error:/m.test(step));
    expect(tolerant).toHaveLength(CASES.length);
    for (const step of tolerant) {
      const id = step.match(/^ {8}id: (\S+)$/m)[1];
      expect(steps[stepIndex(step) + 1]).toContain(`toJSON(steps.${id})`);
    }
  });
});
