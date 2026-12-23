
'use strict';

const fs = require('fs');
const path = require('path');

const { parseJunit } = require('./junit');
const { loadHistory, recordRun, saveHistory } = require('./history');
const { loadQuarantine, isQuarantined, addToQuarantine, recordDetection, saveQuarantine } = require('./quarantine');
const { detectFlaky } = require('./detect');
const { buildReport } = require('./report');

// The @actions/* toolkit packages are ESM-only, so they cannot be require()d
// from this CommonJS module. They are loaded with import() instead; the
// webpackMode hint makes ncc inline them so dist stays a single file.
let core;
let exec;
let github;

async function loadToolkit() {
  core = await import(/* webpackMode: "eager" */ '@actions/core');
  exec = await import(/* webpackMode: "eager" */ '@actions/exec');
  github = await import(/* webpackMode: "eager" */ '@actions/github');
}

function parseBool(v, def) {
  if (v === undefined || v === '') return def;
  return ['true', '1', 'yes'].includes(String(v).toLowerCase());
}

async function run() {
  const command = core.getInput('command', { required: true });
  const workdir = core.getInput('workdir') || '.';
  const historyPath = core.getInput('history-file') || '.flaky-gate-history.json';
  const quarantinePath = core.getInput('quarantine-file') || '.flaky-gate-quarantine.json';
  const resultFormat = (core.getInput('result-format') || 'junit').toLowerCase();
  const minRuns = parseInt(core.getInput('min-runs') || '3', 10);
  const quarantineThreshold = parseInt(core.getInput('quarantine-threshold') || '2', 10);
  const updateQuarantine = parseBool(core.getInput('update-quarantine'), true);
  const failOnFlaky = parseBool(core.getInput('fail-on-flaky'), false);

  // --- 1. Run the test command ---
  core.info(`Running: ${command} (workdir: ${workdir})`);

  let exitCode = 0;
  const outputLines = [];
  try {
    exitCode = await exec.getExecOutput(command, [], {
      cwd: workdir,
      ignoreLineBreaks: false,
      listeners: {
        stdout: (line) => outputLines.push(line.toString()),
        stderr: (line) => outputLines.push(line.toString()),
      },
      // Don't fail the action on test failure — we handle gating ourselves
      silent: false,
    }).then((r) => r.exitCode);
  } catch (e) {
    exitCode = e.status || 1;
  }

  // --- 2. Locate and parse result XML ---
  const resultFile = core.getInput('result-file') || findJUnitFile(workdir);
  if (!resultFile) {
    core.setFailed('No JUnit XML result file found. Set the "result-file" input.');
    return;
  }

  const xml = fs.readFileSync(resultFile, 'utf8');
  const { tests } = resultFormat === 'junit' ? parseJunit(xml) : { tests: [] };

  if (tests.length === 0) {
    core.warning('No test cases parsed from result file.');
  }

  core.info(`Parsed ${tests.length} tests from ${resultFile}`);

  // --- 3. Load history + quarantine ---
  const history = loadHistory(historyPath);
  const quarantine = loadQuarantine(quarantinePath);

  // --- 4. Record this run ---
  const commitSha = github.context.sha || 'local';
  recordRun(history, commitSha, tests);

  // --- 5. Detect flaky ---
  const detection = detectFlaky(history, { minRuns, quarantine, quarantineThreshold });

  // --- 6. Quarantine new candidates ---
  if (updateQuarantine && detection.newCandidates.length > 0) {
    for (const candidate of detection.newCandidates) {
      addToQuarantine(quarantine, candidate.testId, 'auto-detected flaky');
      recordDetection(quarantine, candidate.testId, {
        runs: candidate.runs,
        passes: candidate.passes,
        failures: candidate.failures,
      });
    }
    saveQuarantine(quarantinePath, quarantine);
    core.info(`Quarantined ${detection.newCandidates.length} flaky test(s).`);
  }

  // --- 7. Build + emit report ---
  const passed = tests.filter((t) => t.outcome === 'pass').length;
  const runStats = { total: tests.length, passed };

  const report = buildReport({ run: runStats, history, detection, quarantine });

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, report + '\n');
  }
  core.saveState('report', report);
  console.log(report);

  // --- 8. Set outputs ---
  core.setOutput('exit-code', exitCode);
  core.setOutput('flaky-count', detection.flaky.length);
  core.setOutput('deterministic-failures', detection.deterministicFailures.length);
  core.setOutput('quarantined-count', Object.keys(quarantine.quarantined).length);

  // --- 9. Save history ---
  saveHistory(historyPath, history);

  // --- 10. Gate decision ---
  // Fail if: the test command failed AND there are deterministic (non-flaky) failures,
  // or if fail-on-flaky is set and flaky tests exist.
  const gateFails =
    detection.deterministicFailures.length > 0 ||
    (failOnFlaky && detection.flaky.length > 0);

  if (gateFails) {
    core.setFailed(
      `Gate failed: ${detection.deterministicFailures.length} deterministic failure(s), ` +
      `${detection.flaky.length} flaky test(s).`
    );
  } else if (exitCode !== 0) {
    core.info(
      `Test command exited ${exitCode} but all failures are quarantined/flaky — gate passes.`
    );
  } else {
    core.info('All tests passed (or failures are quarantined). Gate passes.');
  }
}

function findJUnitFile(workdir) {
  const candidates = [
    'junit.xml',
    'test-results/junit.xml',
    'results.xml',
    'surefire-reports/TEST-*.xml',
  ];
  for (const pattern of candidates) {
    const dir = path.resolve(workdir, path.dirname(pattern));
    if (!fs.existsSync(dir)) continue;
    const base = path.basename(pattern);
    if (base.includes('*')) {
      const files = fs.readdirSync(dir).filter((f) => f.match(/^TEST-.*\.xml$/));
      if (files.length > 0) return path.join(dir, files[0]);
    } else if (fs.existsSync(path.join(dir, base))) {
      return path.join(dir, base);
    }
  }
  return null;
}

loadToolkit()
  .then(run)
  .catch((e) => {
    if (core) {
      core.setFailed(e.message);
    } else {
      console.error(e);
      process.exitCode = 1;
    }
  });
