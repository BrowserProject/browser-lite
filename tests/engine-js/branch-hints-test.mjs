// Branch hints of the engine (tools/branch-hints-file.mjs) from counted branches
// (tools/branch-counts.mjs): a small module counts what its branches did, the module with hints
// is valid, computes the same and names the right instructions.
//   node tests/engine-js/branch-hints-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBranchCounts } from '../../tools/branch-counts.mjs';
import {
  readBranchHints,
  withBranchHints,
  writeBranchHints,
} from '../../tools/branch-hints-file.mjs';
import { customSection, functionBranches, wasmSections } from '../../tools/wasm-binary.mjs';

const HEAP = 70000; // like the engine's: the first global (stack pointer) and sbrk's variable
const leb = (value) => {
  const out = [];
  for (; value > 127; value >>= 7) out.push((value & 127) | 128);
  return [...out, value];
};
const section = (id, ...payload) => [id, ...leb(payload.flat().length), ...payload.flat()];
const heapBytes = [HEAP & 255, (HEAP >> 8) & 255, HEAP >> 16, 0];
// f(n): sums i = 0 .. n-1, adds 1000 more when i == 7 (an if), the loop goes on by a br_if
const body = [
  1, 2, 0x7f, 0x03, 0x40, 0x20, 1, 0x41, 7, 0x46, 0x04, 0x40, 0x20, 2, 0x41, 0xe8, 7, 0x6a, 0x21, 2,
  0x0b, 0x20, 2, 0x20, 1, 0x6a, 0x21, 2, 0x20, 1, 0x41, 1, 0x6a, 0x22, 1, 0x20, 0, 0x48, 0x0d, 0,
  0x0b, 0x20, 2, 0x0b,
];
const module = Buffer.concat([
  Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
  Buffer.from(
    [
      section(1, 1, 0x60, 1, 0x7f, 1, 0x7f),
      section(3, 1, 0),
      section(5, 1, 0, 4),
      section(6, 1, 0x7f, 1, 0x41, 0xf0, 0xa2, 4, 0x0b),
      section(7, 2, 1, 0x66, 0, 0, 1, 0x6d, 2, 0),
      section(10, 1, ...leb(body.length), body),
      section(11, 1, 0, 0x41, 16, 0x0b, 4, heapBytes),
    ].flat(),
  ),
  customSection('name', Buffer.from([1, 4, 1, 0, 1, 0x66])),
]);
const run = (bytes) => new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
const expected = run(module).f(100);
assert.equal(expected, 4950 + 1000);

const counted = withBranchCounts(module);
assert.equal(counted.branches, 2);
const { f, m } = run(counted.bytes);
assert.equal(f(100), expected);
const counts = [...new Uint32Array(m.buffer, counted.base, 5)];
assert.deepEqual(counts, [1, 100, 99, 100, 1], 'both branches, then the calls of f');
assert.ok(new Uint32Array(m.buffer, 16, 1)[0] >= counted.base + 20, 'the heap starts behind them');

const [{ name, start, branches }] = functionBranches(module);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bl-hints-')), 'hints.txt');
const hints = [
  { branch: 0, likely: false },
  { branch: 1, likely: true },
];
writeBranchHints(file, [{ name, branches: branches.length, hints }]);
const list = readBranchHints(file);
const hinted = withBranchHints(module, list);
assert.deepEqual([hinted.functions, hinted.hints], [1, 2]);
assert.equal(run(hinted.bytes).f(100), expected);
const sections = [...wasmSections(hinted.bytes)];
const at = sections.findIndex((entry) => entry.name === 'metadata.code.branch_hint');
assert.equal(sections[at + 1].id, 10);
assert.deepEqual(
  [...hinted.bytes.subarray(sections[at].end - 9, sections[at].end)],
  [1, 0, 2, branches[0] - start, 1, 0, branches[1] - start, 1, 1],
);
assert.deepEqual([module[branches[0]], module[branches[1]]], [0x04, 0x0d]);
// Again: replaced, not added
assert.ok(withBranchHints(hinted.bytes, list).bytes.equals(hinted.bytes));

// Functions with the same key keep what they agree on, one with other branches gets no hints
writeBranchHints(file, [
  { name: 'f', branches: 2, hints },
  { name: 'f_12', branches: 2, hints: [hints[1], { branch: 0, likely: true }] },
]);
assert.deepEqual([...readBranchHints(file).values()], [[hints[1]]]);
writeBranchHints(file, [{ name: 'f', branches: 3, hints }]);
assert.equal(withBranchHints(module, readBranchHints(file)).bytes, module);
fs.rmSync(path.dirname(file), { recursive: true });
console.log('ok branch hints');
