'use strict';

/**
 * Guards for the documentation: what README.md and action.yml say is checked
 * against the code and against each other, so that an example that cannot work
 * or a table that has drifted fails the suite.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const YAML = require('yaml');

const { loadHistory, WINDOW_SIZE, STALE_AFTER_RUNS, MAX_TESTS } = require('../src/history');
const { loadQuarantine, EXPIRE_AFTER_MISSED_RUNS } = require('../src/quarantine');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const readme = read('README.md');
const action = YAML.parse(read('action.yml'));
const gateSource = read('src/gate.js');

/** The fenced code blocks of the README, as `{ lang, text, line }`. */
function codeBlocks() {
  const blocks = [];
  const fence = /^```(\w*)\n([\s\S]*?)^```$/gm;
  for (const match of readme.matchAll(fence)) {
    blocks.push({
      lang: match[1],
      text: match[2],
      line: readme.slice(0, match.index).split('\n').length,
    });
  }
  return blocks;
}

const blocks = codeBlocks();
const yamlBlocks = blocks.filter((block) => block.lang === 'yaml');

/** The text of the section under a `##` or `###` heading, up to the next heading of that level or above. */
function section(title) {
  const heading = new RegExp(`^(#{2,3}) ${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm');
  const match = heading.exec(readme);
  if (!match) throw new Error(`README has no section "${title}"`);
  const rest = readme.slice(match.index + match[0].length);
  const next = new RegExp(`^#{2,${match[1].length}} `, 'm').exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/** The rows of the first Markdown table in `text`, each as its cells, without the header. */
function tableRows(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith('|'));
  const rows = [];
  for (let i = start + 2; i < lines.length && lines[i].startsWith('|'); i++) {
    // A "|" inside a cell is written "\|".
    const cells = lines[i]
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim().replace(/\\\|/g, '|'));
    rows.push(cells);
  }
  return rows;
}

const unquote = (cell) => cell.replace(/^`|`$/g, '');

/** `text` without its fenced code blocks, which may hold anything. */
const withoutCode = (text) => text.replace(/^```[\s\S]*?^```$/gm, '');

const DELIMITER_ROW = /^\|( :?-+:? \|)+$/;

/**
 * The tables in `text`, each as its lines, and what is wrong with them: a
 * table needs a header and a delimiter row, and a row that has lost its
 * leading "|" (or the table its header) shows up as plain text.
 */
function tablesOf(text) {
  const lines = withoutCode(text).split('\n');
  const tables = [];
  const problems = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('|')) {
      if (i > 0 && lines[i - 1].startsWith('|')) tables[tables.length - 1].push(line);
      else tables.push([line]);
    } else if (/^[-:]+ ?\|/.test(line) || /`\s*\|\s*$/.test(line)) {
      // The rest of a delimiter row, or of a row of cells.
      problems.push(`not part of a table: ${line}`);
    }
  }
  for (const table of tables) {
    if (table.length < 3 || DELIMITER_ROW.test(table[0]) || !DELIMITER_ROW.test(table[1])) {
      problems.push(`no header and delimiter row: ${table[0]}`);
    }
    const width = (row) => row.slice(1, -1).split(/(?<!\\)\|/).length;
    for (const row of table) {
      if (!row.endsWith('|') || width(row) !== width(table[0])) {
        problems.push(`not as wide as its header: ${row}`);
      }
    }
  }
  return { tables, problems };
}

/** Commands the README once recommended that write no JUnit XML, or hide the test output. */
function unusableCommands(text) {
  const found = [];
  for (const [index, line] of text.split('\n').entries()) {
    const at = (what) => found.push(`line ${index + 1}: ${what}`);
    // "-f j" and "--format j" pick RSpec's JSON formatter.
    if (/\brspec\b[^|\n]*(--format|-f) j(son)?\b/.test(line)) at('rspec with the JSON formatter');
    if (/cargo nextest run(?! --profile \w)/.test(line)) at('cargo nextest run without a profile');
    // jest-junit as the only reporter drops the output a person reads.
    if (/--reporters=jest-junit\b/.test(line) && !/--reporters=default\b/.test(line)) {
      at('jest-junit without the default reporter');
    }
    // Without a result file next to it, as the old table had it.
    if (/`mvn test` \(/.test(line)) at('mvn test without a result file');
  }
  return found;
}

/** Every step of the README examples that uses the action, with the line of its block. */
function gateSteps() {
  const found = [];
  for (const block of yamlBlocks) {
    const doc = YAML.parse(block.text);
    const lists = Array.isArray(doc)
      ? [doc]
      : Object.values((doc && doc.jobs) || {}).map((job) => job.steps || []);
    for (const step of lists.flat()) {
      if (typeof step.uses === 'string' && step.uses.startsWith('zachisfine/flaky-gate@')) {
        found.push({ step, line: block.line });
      }
    }
  }
  return found;
}

describe('README code blocks', () => {
  test('every block names its language', () => {
    // All but the two drawings: the pipeline and the sequences of outcomes.
    const unnamed = blocks.filter((block) => block.lang === '');
    expect(unnamed).toHaveLength(2);
    expect(unnamed[0].text).toContain('Parse JUnit XML');
    expect(unnamed[1].text).toContain('P F P F');
  });

  test.each(yamlBlocks.map((block) => [block.line, block]))(
    'the YAML block at line %i parses, without duplicate keys',
    (_line, block) => {
      const doc = YAML.parseDocument(block.text, { uniqueKeys: true });
      expect(doc.errors.map((e) => e.message)).toEqual([]);
      expect(doc.warnings.map((e) => e.message)).toEqual([]);
      expect(doc.toJS()).not.toBeNull();
    }
  );

  test.each(blocks.filter((block) => block.lang === 'json').map((block) => [block.line, block]))(
    'the JSON block at line %i parses',
    (_line, block) => {
      expect(() => JSON.parse(block.text)).not.toThrow();
    }
  );

  test('a whole workflow has a trigger, and its steps check out before they test', () => {
    const workflows = yamlBlocks.map((block) => YAML.parse(block.text)).filter((doc) => doc.jobs);
    expect(workflows.length).toBeGreaterThanOrEqual(2);
    for (const workflow of workflows) {
      expect(workflow.on).toBeDefined();
      for (const job of Object.values(workflow.jobs)) {
        expect(job['runs-on']).toBeDefined();
        const uses = job.steps.map((step) => step.uses || '');
        const checkout = uses.findIndex((name) => name.startsWith('actions/checkout@'));
        const gate = uses.findIndex((name) => name.startsWith('zachisfine/flaky-gate@'));
        expect(checkout).toBe(0);
        expect(gate).toBeGreaterThan(checkout);
      }
    }
  });
});

describe('README examples of the action', () => {
  const steps = gateSteps();

  test('there are examples to check', () => {
    expect(steps.length).toBeGreaterThanOrEqual(8);
  });

  test('all use the released major version', () => {
    for (const { step } of steps) expect(step.uses).toBe('zachisfine/flaky-gate@v1');
  });

  test('pass only inputs the action has, as text', () => {
    for (const { step, line } of steps) {
      for (const [name, value] of Object.entries(step.with)) {
        expect({ line, name, known: Object.hasOwn(action.inputs, name) }).toEqual({
          line,
          name,
          known: true,
        });
        // An unquoted true or 5 would still work, but the docs quote them.
        expect({ line, name, type: typeof value }).toEqual({ line, name, type: 'string' });
      }
      expect(typeof step.with.command).toBe('string');
    }
  });

  // What makes each command of the examples write JUnit XML, and where to.
  const REPORTERS = [
    { marker: /--reporters=jest-junit\b/, writes: 'junit.xml' },
    { marker: /--junitxml=(\S+)/ },
    { marker: /--junitfile (\S+)/ },
    { marker: /\| go-junit-report > (\S+)/ },
    { marker: /^mvn\b.* verify$/, writes: '-reports/TEST-' },
  ];

  function reportOf(command) {
    for (const { marker, writes } of REPORTERS) {
      const match = marker.exec(command);
      if (match) return writes || match[1];
    }
    return null;
  }

  test('the helper tells a command that writes a report from one that does not', () => {
    expect(reportOf('npm test')).toBeNull();
    expect(reportOf('go test ./...')).toBeNull();
    expect(reportOf('jest')).toBeNull();
    expect(reportOf('pytest --junitxml=results.xml')).toBe('results.xml');
    expect(reportOf('npx jest --reporters=default --reporters=jest-junit')).toBe('junit.xml');
  });

  test('every command writes a JUnit XML report', () => {
    const silent = steps
      .filter(({ step }) => reportOf(step.with.command) === null)
      .map(({ step, line }) => `line ${line}: ${step.with.command}`);
    expect(silent).toEqual([]);
  });

  test('result-file names the report the command writes, or is left to auto-detection', () => {
    const autoDetected = tableRows(section('Result files')).map((row) => unquote(row[0]));
    for (const { step, line } of steps) {
      const report = reportOf(step.with.command);
      const resultFile = step.with['result-file'];
      if (resultFile === undefined) {
        expect({ line, report, auto: autoDetected.includes(report) }).toEqual({
          line,
          report,
          auto: true,
        });
      } else {
        for (const entry of resultFile.trim().split('\n')) {
          expect({ line, entry, names: entry.includes(report) }).toEqual({
            line,
            entry,
            names: true,
          });
        }
      }
    }
  });
});

describe('README tables', () => {
  test('the inputs table lists every input of action.yml with its default', () => {
    const rows = tableRows(section('Inputs'));
    const documented = Object.fromEntries(
      rows.map(([name, required, fallback]) => [
        unquote(name),
        { required: required === '✅', default: fallback },
      ])
    );

    const expected = {};
    for (const [name, input] of Object.entries(action.inputs)) {
      let fallback;
      if (input.required) fallback = '—';
      else if (name === 'result-file') fallback = '(auto)';
      else if (input.default === '') fallback = "`''`";
      else fallback = `\`${input.default}\``;
      expected[name] = { required: input.required === true, default: fallback };
    }
    expect(documented).toEqual(expected);
  });

  test('action.yml gives every optional input a default, as text', () => {
    for (const [name, input] of Object.entries(action.inputs)) {
      expect({ name, description: typeof input.description }).toEqual({
        name,
        description: 'string',
      });
      if (input.required) continue;
      expect({ name, type: typeof input.default }).toEqual({ name, type: 'string' });
    }
  });

  test('the outputs table lists exactly the outputs of action.yml', () => {
    const rows = tableRows(section('Outputs'));
    expect(rows.map((row) => unquote(row[0])).sort()).toEqual(Object.keys(action.outputs).sort());
  });

  test('the auto-detected locations are the ones the gate looks at, in its order', () => {
    const source = gateSource.match(/const AUTO_DETECT_PATTERNS = \[([\s\S]*?)\];/)[1];
    const inCode = [...source.matchAll(/^\s*'([^']+)',$/gm)].map((m) => m[1]);
    expect(inCode.length).toBeGreaterThan(0);
    expect(tableRows(section('Result files')).map((row) => unquote(row[0]))).toEqual(inCode);
  });

  describe('language support', () => {
    const rows = tableRows(section('Language support')).map(
      ([language, framework, command, resultFile, needs]) => ({
        language,
        framework,
        command: unquote(command),
        resultFile,
        needs,
      })
    );
    const autoDetected = tableRows(section('Result files')).map((row) => unquote(row[0]));

    test('every row has a command and the result file it writes', () => {
      expect(rows.length).toBeGreaterThanOrEqual(8);
      for (const row of rows) {
        expect(row.command).not.toBe('');
        expect(row.resultFile).toMatch(/^`[^`]+`( \(auto\))?$/);
      }
    });

    test('a file marked "auto" is in an auto-detected location, and no other is', () => {
      for (const row of rows) {
        const [, file, auto] = row.resultFile.match(/^`([^`]+)`( \(auto\))?$/);
        // The cell is a value for the input, so it is the location itself:
        // the folder the reports are in is not something `result-file` takes.
        const detected = autoDetected.includes(file);
        expect({ framework: row.framework, file, detected }).toEqual({
          framework: row.framework,
          file,
          detected: Boolean(auto),
        });
      }
    });

    test('a command that names its report names the file in the result-file column', () => {
      for (const row of rows) {
        const named = row.command.match(/(?:--junitxml=|--junitfile |--log-junit |--out |> )(\S+)/);
        if (named) expect(row.resultFile).toContain(`\`${named[1]}\``);
      }
    });

    test('no row uses a format the gate cannot read', () => {
      for (const row of rows) {
        expect(row.command).not.toMatch(/--format j\b|--format json|-json\b/);
      }
      // The two rows that were wrong for a long time: neither wrote JUnit XML.
      const byFramework = Object.fromEntries(rows.map((row) => [row.framework, row]));
      expect(byFramework.RSpec.command).toContain('--format RspecJunitFormatter --out ');
      expect(byFramework['cargo-nextest'].command).toContain('--profile ci');
      expect(byFramework.Jest.command).toContain('--reporters=jest-junit');
      expect(readme).toContain('[profile.ci.junit]\npath = "junit.xml"');
    });

    test('the section has that one table and no remains of another', () => {
      const { tables, problems } = tablesOf(section('Language support'));
      expect(problems).toEqual([]);
      expect(tables).toHaveLength(1);
      // Header, delimiter row and the rows the other tests look at.
      expect(tables[0]).toHaveLength(rows.length + 2);
    });

    test('a result file is a file or a pattern for files, never the folder they are in', () => {
      for (const row of rows) {
        const file = row.resultFile.match(/^`([^`]+)`/)[1];
        expect({ framework: row.framework, file, named: /\.xml$/.test(file) }).toEqual({
          framework: row.framework,
          file,
          named: true,
        });
      }
      const byFramework = Object.fromEntries(rows.map((row) => [row.framework, row]));
      expect(byFramework.Maven.resultFile).toBe('`target/surefire-reports/TEST-*.xml` (auto)');
      expect(byFramework.Gradle.resultFile).toBe('`build/test-results/*/TEST-*.xml` (auto)');
    });
  });

  test('every table has a header and a delimiter row, and no row stands outside one', () => {
    const { tables, problems } = tablesOf(readme);
    expect(problems).toEqual([]);
    expect(tables.length).toBeGreaterThanOrEqual(5);
  });

  test('the helpers see a table that lost its header, and the commands that never worked', () => {
    const remains = [
      'Text.',
      '',
      '--------------------- | ------------- | ------------------- |',
      '| Ruby | RSpec | `rspec --format j` |',
      '| Rust | cargo-nextest | `cargo nextest run` |',
      '',
    ].join('\n');
    const { tables, problems } = tablesOf(remains);
    expect(tables).toHaveLength(1);
    expect(problems).toEqual([
      'not part of a table: --------------------- | ------------- | ------------------- |',
      'no header and delimiter row: | Ruby | RSpec | `rspec --format j` |',
    ]);
    expect(tablesOf('| a | b |\n| - | - |\n| 1 |\n').problems).toEqual([
      'not as wide as its header: | 1 |',
    ]);
    expect(tablesOf('```\n| not | a table |\n```\n')).toEqual({ tables: [], problems: [] });

    expect(unusableCommands(remains)).toEqual([
      'line 4: rspec with the JSON formatter',
      'line 5: cargo nextest run without a profile',
    ]);
    expect(unusableCommands('| Jest | `jest --reporters=jest-junit` |')).toEqual([
      'line 1: jest-junit without the default reporter',
    ]);
    expect(unusableCommands('| Maven | `mvn test` (auto-detected) |')).toEqual([
      'line 1: mvn test without a result file',
    ]);
    expect(
      unusableCommands(
        [
          'npx jest --reporters=default --reporters=jest-junit',
          'bundle exec rspec --format progress --format RspecJunitFormatter --out rspec.xml',
          'cargo nextest run --profile ci',
          "RSpec's `--format json` and `go test -json` are not read.",
        ].join('\n')
      )
    ).toEqual([]);
  });

  test('no command anywhere in the README is one that writes no JUnit XML', () => {
    expect(unusableCommands(readme)).toEqual([]);
  });
});

describe('README state file examples', () => {
  let tmp;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-gate-docs-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function jsonExample(title) {
    const text = section(title);
    const match = text.match(/^```json\n([\s\S]*?)^```$/m);
    if (!match) throw new Error(`section "${title}" has no JSON example`);
    return match[1];
  }

  test('the history example is a file the action reads without complaint', () => {
    const file = path.join(tmp, 'history.json');
    fs.writeFileSync(file, jsonExample('History file'));

    const { history, found, notice } = loadHistory(file);

    expect({ found, notice }).toEqual({ found: true, notice: null });
    expect(history.runs).toBe(42);
    expect({ ...history.tests }).toEqual(JSON.parse(jsonExample('History file')).tests);
  });

  test('the history section documents every field of the file', () => {
    const fields = tableRows(section('History file')).map((row) => unquote(row[0]));
    expect(fields).toEqual([
      'version',
      'runs',
      'tests',
      'lastRun',
      'outcomes',
      'outcomes[].sha',
      'outcomes[].outcome',
    ]);
  });

  test('the quarantine example is a file the action reads without complaint', () => {
    const file = path.join(tmp, 'quarantine.json');
    fs.writeFileSync(file, jsonExample('Quarantine file'));

    const { quarantine, notice, warning } = loadQuarantine(file);

    expect({ notice, warning }).toEqual({ notice: null, warning: null });
    expect(Object.keys(quarantine.quarantined)).toEqual([
      'user.test::login',
      'checkout.test::applies coupon',
    ]);
  });

  test('the limits in the text are the ones in the code', () => {
    expect([WINDOW_SIZE, STALE_AFTER_RUNS, MAX_TESTS, EXPIRE_AFTER_MISSED_RUNS]).toEqual([
      20, 50, 5000, 50,
    ]);
    const history = section('History file');
    expect(history).toContain('the last 20 outcomes');
    expect(history).toContain('for 50 recorded runs');
    expect(history).toContain('at most 5000 tests');
    expect(section('Quarantine file')).toContain('for 50 runs in a row');
  });
});

describe('README links', () => {
  function slug(heading) {
    return heading
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, '')
      .replace(/ /g, '-');
  }

  test('every link to a section leads to a heading', () => {
    const prose = readme.replace(/^```[\s\S]*?^```$/gm, '');
    const anchors = new Set([...prose.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));
    const targets = [...prose.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
    expect(targets.length).toBeGreaterThan(20);
    expect([...new Set(targets.filter((target) => !anchors.has(target)))]).toEqual([]);
  });

  test('the note on line endings is part of the paragraph about the committed bundle', () => {
    const paragraphs = section('Development').split('\n\n');
    const bundle = paragraphs.filter((text) => text.startsWith('`dist/` is committed'));
    expect(bundle).toHaveLength(1);
    expect(bundle[0]).toMatch(/fails when the bundle is stale\. `\.gitattributes` forces LF/);
    expect(paragraphs.filter((text) => text.includes('.gitattributes'))).toEqual(bundle);
  });

  test('the coverage figure in the text is the threshold in package.json', () => {
    const thresholds = JSON.parse(read('package.json')).jest.coverageThreshold.global;
    const values = [...new Set(Object.values(thresholds))];
    // "N% each" only makes sense while the four thresholds are the same.
    expect(Object.keys(thresholds).sort()).toEqual([
      'branches',
      'functions',
      'lines',
      'statements',
    ]);
    expect(values).toHaveLength(1);

    const coverage = section('Development')
      .split('\n\n')
      .filter((text) => text.includes('jest.coverageThreshold'));
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toContain(`(\`jest.coverageThreshold\`, ${values[0]}% each)`);
    expect(coverage[0].match(/\d+(?:\.\d+)?%/g)).toEqual([`${values[0]}%`]);
  });

  test('every file the README points into exists', () => {
    for (const file of [
      'LICENSE',
      'scripts/assert-step.js',
      'tests/dogfood.test.js',
      'tests/fixtures/dogfood',
      '.node-version',
    ]) {
      expect(readme).toContain(file);
      expect({ file, exists: fs.existsSync(path.join(ROOT, file)) }).toEqual({
        file,
        exists: true,
      });
    }
  });
});

describe('workflow and action metadata', () => {
  test('action.yml parses and runs the committed bundles', () => {
    expect(action.runs).toEqual({
      using: 'node24',
      main: 'dist/index.js',
      post: 'dist/post/index.js',
    });
  });

  test('the self-test workflow parses, without duplicate keys or step ids', () => {
    const doc = YAML.parseDocument(read('.github/workflows/self-test.yml'), { uniqueKeys: true });
    expect(doc.errors.map((e) => e.message)).toEqual([]);
    const ids = doc
      .toJS()
      .jobs.test.steps.map((step) => step.id)
      .filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(['gate', 'deterministic', 'flaky', 'crash']));
  });

  test('the self-test workflow passes the action only inputs it has', () => {
    const { steps } = YAML.parse(read('.github/workflows/self-test.yml')).jobs.test;
    const own = steps.filter((step) => step.uses === './');
    expect(own.length).toBeGreaterThanOrEqual(7);
    for (const step of own) {
      for (const name of Object.keys(step.with)) {
        expect({ name, known: Object.hasOwn(action.inputs, name) }).toEqual({ name, known: true });
      }
    }
  });
});
