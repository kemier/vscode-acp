#!/usr/bin/env node
/**
 * Programmatic mocha runner for `npm run test:unit`.
 *
 * Why not `mocha ...`:
 *
 * mocha 10.8.2 pulls a NESTED yargs 16.2.0, whose package.json declares
 * "type": "module" while still exposing an EXTENSIONLESS entry in its exports
 * map ("./yargs" -> yargs/yargs, a CommonJS file). Under Node 26 an
 * extensionless file is classified by the nearest package.json "type", so that
 * file loads as ESM and its own `require('./build/index.cjs')` throws
 *
 *     ReferenceError: require is not defined in ES module scope
 *
 * before mocha prints anything — the whole suite is unreachable, not just one
 * test. --no-experimental-detect-module does not help: the misclassification
 * comes from the explicit "type": "module", not from syntax detection.
 *
 * The CLI is the only consumer of that entry (mocha's own arg parser reaches
 * for yargs/yargs), so driving mocha through its library API sidesteps it
 * entirely. No dependency change, no node_modules patch, nothing to re-apply
 * after `npm install`.
 *
 * Usage: node scripts/run-unit-tests.cjs [test files...]
 *        With no arguments it runs the list in scripts/unit-tests.json, which is
 *        a deliberate SUBSET of out/test — that directory also holds tests that
 *        need the real vscode harness (npm test), which must not run here.
 */
'use strict';

const path = require('path');
const fs = require('fs');

const repoRoot = path.resolve(__dirname, '..');
const LIST_FILE = path.join(__dirname, 'unit-tests.json');

/**
 * The suite list lives in scripts/unit-tests.json rather than in package.json:
 * test:unit now delegates here, so keeping the list in the npm script would make
 * the runner read its own arguments back out of the command that invokes it.
 */
function suiteList() {
  const spec = JSON.parse(fs.readFileSync(LIST_FILE, 'utf8'));
  const files = spec.files || [];
  if (files.length === 0) {
    throw new Error('no test files listed in ' + LIST_FILE);
  }
  return files.map((f) => path.join(repoRoot, f));
}

function main() {
  // mocha is required by absolute path so this works whether it is invoked from
  // the repo root or from an npm script's cwd.
  const Mocha = require(path.join(repoRoot, 'node_modules', 'mocha'));

  // Load the vscode stub HERE, not via mocha's `require` option: that option is
  // implemented by the mocha CLI (bin/_mocha), not by the library, so passing it
  // to the constructor silently does nothing. Without this, any test that
  // transitively imports vscode (SessionUpdateHandler -> Logger) dies with
  // "Cannot find module 'vscode'" before a single test runs.
  require(path.join(repoRoot, 'src', 'test', 'vscode-shim.cjs'));

  const requested = process.argv.slice(2);
  const files = requested.length > 0 ? requested : suiteList();

  const missing = files.filter((f) => !fs.existsSync(f));
  if (missing.length > 0) {
    console.error(
      `${missing.length} test file(s) not found — run \`npm run compile-tests\` first:\n` +
        missing.slice(0, 5).map((f) => '  ' + path.relative(repoRoot, f)).join('\n'),
    );
    process.exit(1);
  }

  const mocha = new Mocha({
    ui: 'tdd',
  });
  files.forEach((f) => mocha.addFile(f));

  mocha.run((failures) => {
    process.exitCode = failures > 0 ? 1 : 0;
  });
}

main();