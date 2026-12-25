'use strict';

/**
 * Checks what a workflow step did against what it was expected to do.
 *
 * The self-test workflow runs the built action on prepared reports, some of
 * which must fail the gate. Those steps carry `continue-on-error`, so the job
 * goes on whatever they do; this script is the step after each of them, and it
 * is what fails the job when the gate decided wrongly.
 *
 * Usage, in a workflow step:
 *
 *   run: node scripts/assert-step.js outcome=failure exit-code=1
 *   env:
 *     STEP: ${{ toJSON(steps.<id>) }}
 *
 * `outcome` and `conclusion` are the step's own (outcome is the result before
 * continue-on-error is applied); every other name is an output of the step.
 * `name=` expects the output to be empty or not set. Exits with 1 when an
 * expectation is not met, with 2 when it cannot check at all.
 */

const STEP_FIELDS = ['outcome', 'conclusion'];

class UsageError extends Error {}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `["outcome=failure", ...]` as `[{ name: "outcome", expected: "failure" }, ...]`. */
function parseExpectations(args) {
  if (args.length === 0) throw new UsageError('no expectations given (name=value ...)');
  const seen = new Set();
  return args.map((arg) => {
    const at = arg.indexOf('=');
    const name = at > 0 ? arg.slice(0, at).trim() : '';
    if (name === '') throw new UsageError(`"${arg}" is not of the form name=value`);
    if (seen.has(name)) throw new UsageError(`"${name}" is given more than once`);
    seen.add(name);
    return { name, expected: arg.slice(at + 1) };
  });
}

/** The step context (`toJSON(steps.<id>)`) parsed, or a UsageError saying what is wrong with it. */
function parseStep(json) {
  if (typeof json !== 'string' || json.trim() === '') {
    throw new UsageError('STEP is not set; pass it as STEP: ${{ toJSON(steps.<id>) }}');
  }
  let step;
  try {
    step = JSON.parse(json);
  } catch (e) {
    throw new UsageError(`STEP is not valid JSON: ${e.message}`);
  }
  // A step id that does not exist gives "null": nothing ran under that id.
  if (!isPlainObject(step) || typeof step.outcome !== 'string') {
    throw new UsageError(
      'STEP is not a step context (no "outcome"); is the id that of a step that ran before this one?'
    );
  }
  return step;
}

function actualValue(step, name) {
  if (STEP_FIELDS.includes(name)) return step[name];
  const outputs = isPlainObject(step.outputs) ? step.outputs : {};
  return Object.hasOwn(outputs, name) ? outputs[name] : undefined;
}

/**
 * Compare a step with the expectations.
 *
 * @returns {{ok: boolean, lines: string[]}} one line per expectation
 */
function checkStep(step, expectations) {
  let ok = true;
  const lines = expectations.map(({ name, expected }) => {
    const actual = actualValue(step, name);
    const met = String(actual ?? '') === expected;
    if (!met) ok = false;
    const shown = actual === undefined ? '(not set)' : JSON.stringify(String(actual));
    return met
      ? `ok    ${name} is ${JSON.stringify(expected)}`
      : `FAIL  ${name} is ${shown}, expected ${JSON.stringify(expected)}`;
  });
  return { ok, lines };
}

/**
 * @param {object} [deps]
 * @param {string[]} [deps.args]  the expectations; defaults to the command line
 * @param {object} [deps.env]     holds STEP; defaults to process.env
 * @param {{log: Function, error: Function}} [deps.console]
 * @returns {number} the exit code
 */
function main({ args = process.argv.slice(2), env = process.env, console: logger = console } = {}) {
  let result;
  try {
    result = checkStep(parseStep(env.STEP), parseExpectations(args));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    logger.error(`assert-step: ${e.message}`);
    return 2;
  }
  for (const line of result.lines) logger.log(line);
  if (!result.ok) logger.error('assert-step: the step did not do what was expected');
  return result.ok ? 0 : 1;
}

if (require.main === module) process.exitCode = main();

module.exports = { main, checkStep, parseExpectations, parseStep };
