// Subtests that pass in native WebKit and not in the engine: a table per directory, and next to
// the results differences.json (every such test with its subtests) and differences.txt (the names
// of the tests, for `run.mjs --list` to run them again).
//
//   node tests/wpt/compare.mjs [results folder] [--depth=1]
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compareTest, readResults } from './results.mjs';

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { depth: { type: 'string', default: '1' } },
});
const folder = path.resolve(positionals[0] ?? 'build/wpt/results');
const read = (name) => {
  const file = path.join(folder, `${name}.jsonl`);
  if (!existsSync(file)) throw new Error(`${file} is missing (run.mjs --in=${name})`);
  return readResults([file]);
};
const native = read('webkit');
const engine = read('engine');

const COLUMNS = ['tests', 'passing', 'fail', 'hang', 'crash', 'unsteady', 'in tests'];
const rows = new Map();
const add = (group, column, count) => {
  for (const name of [group, 'all']) {
    const row = rows.get(name) ?? Object.fromEntries(COLUMNS.map((name) => [name, 0]));
    row[column] += count;
    rows.set(name, row);
  }
};

// Of page/testdriver-vendor.js and driver.mjs
const UNSUPPORTED = /not implemented by testdriver-vendor|testdriver: .* is not supported/;
const differences = {};
let unsupported = 0;
for (const [test, runs] of engine) {
  const reference = native.get(test);
  if (!reference) continue;
  const group = test
    .split('/')
    .slice(1, 1 + Number(options.depth))
    .join('/');
  const { passing, missing, unsteady, kind, status } = compareTest(reference, runs);
  add(group, 'tests', 1);
  add(group, 'passing', passing.length);
  add(group, kind, missing.length);
  add(group, 'unsteady', unsteady.length);
  const failures = reference.flatMap((run) => [run.message, ...run.fail.map(([, , text]) => text)]);
  if (failures.some((text) => UNSUPPORTED.test(text))) unsupported++;
  if (!missing.length) continue;
  add(group, 'in tests', 1);
  differences[test] = { kind, status, passing: passing.length, missing };
}

const print = (name, cells) =>
  console.log(name.padEnd(34) + cells.map((cell) => String(cell).padStart(10)).join(''));
print('', COLUMNS);
for (const [name, row] of [...rows].sort(([a], [b]) => (a === 'all') - (b === 'all')))
  print(name, Object.values(row));
console.log(
  `\n${unsupported} tests need a function of testdriver.js that the runner has not and count only with their other subtests`,
);
const names = Object.keys(differences).sort();
writeFileSync(path.join(folder, 'differences.json'), `${JSON.stringify(differences, null, 1)}\n`);
writeFileSync(path.join(folder, 'differences.txt'), names.map((name) => `${name}\n`).join(''));
