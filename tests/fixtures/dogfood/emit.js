'use strict';

// Stand-in for a test command in the self-test workflow and in
// tests/dogfood.test.js: writes one of the reports next to this file to the
// place the gate is told to read, then exits with the given code.
//
//   node tests/fixtures/dogfood/emit.js <report> <destination> <exit code>
//   node tests/fixtures/dogfood/emit.js - - <exit code>    (writes no report)

const fs = require('fs');
const path = require('path');

const [report, destination, exitCode] = process.argv.slice(2);

if (!/^\d+$/.test(exitCode || '')) {
  console.error('usage: emit.js <report|-> <destination|-> <exit code>');
  process.exit(64);
}

if (report !== '-') {
  fs.mkdirSync(path.dirname(path.resolve(destination)), { recursive: true });
  // Written, not copied: a copy can keep the modification time of the original,
  // and the gate refuses a report that is older than the command.
  fs.writeFileSync(destination, fs.readFileSync(path.join(__dirname, report)));
  console.log(`wrote ${report} to ${destination}`);
}

process.exit(Number(exitCode));
