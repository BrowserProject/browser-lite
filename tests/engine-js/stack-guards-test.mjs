// The build step that lets every recursive function look for machine stack (tools/stack-guards.mjs):
// in a small module it finds a recursion through direct calls and one through virtual functions of
// two classes, and leaves the other functions alone. The guarded functions compute the
// same, with early returns, 64 bit and floating point values, look for room only once they are deep,
// go on where the engine finds some, and run on when there is none. The branch hints know the guards.
//   node tests/engine-js/stack-guards-test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBranchHints } from '../../tools/branch-hints-file.mjs';
import { nameHash } from '../../tools/hot-functions-file.mjs';
import {
  customSection,
  encodeLEB,
  encodeSignedLEB,
  functionBranches,
  readLEB,
  wasmSections,
} from '../../tools/wasm-binary.mjs';

const I32 = 0x7f;
const I64 = 0x7e;
const F64 = 0x7c;
const VTABLES = 2048;
const OBJECTS = 4096;
const con = (value) => [0x41, ...encodeSignedLEB(value)];
const vector = (items) => [...encodeLEB(items.length), ...items.flat()];
const section = (id, items) => {
  const payload = vector(items);
  return [id, ...encodeLEB(payload.length), ...payload];
};
const get = (index) => [0x20, index];
const word = (value) => [0, 8, 16, 24].map((shift) => (value >> shift) & 255);

const types = [
  [[I32], [I32]], // 0
  [[I32, I32], [I32]], // 1
  [[I32, I64, F64], [F64]], // 2
  [[], [I32]], // 3
  [[], []], // 4
  [[I32], []], // 5
  [[I32, I32], []], // 6
];
// Index 0 is the import more(function, argument), also the look for room, whose result is a global
const LOOK = -1;
const LEAVE = -2;
const functions = [
  ['machineStackUseGlobal', 3, [0x23, 1]],
  ['lookForMachineStack', 3, [...con(LOOK), ...con(0), 0x10, 0, 0x23, 4]],
  ['guardCallOnAddedStack', 6, [...get(0), ...get(1), 0x10, 0]],
  ['__wasm_init_memory', 4, [...con(VTABLES - 8), ...con(0), ...con(24), 0xfc, 8, 0, 0]],
  // The objects at OBJECTS and OBJECTS + 4 with the vtables of two classes
  [
    'Shape::Shape()',
    4,
    [
      ...[...con(OBJECTS), ...con(VTABLES), 0x36, 2, 0],
      ...[...con(OBJECTS + 4), ...con(VTABLES + 12), 0x36, 2, 0],
    ],
  ],
  // depth(n) = n < 1 ? 0 : depth(n - 1) + 1
  [
    'depth(int)',
    0,
    [
      ...[...get(0), ...con(1), 0x48, 0x04, 0x40, ...con(0), 0x0f, 0x0b],
      ...[...get(0), ...con(1), 0x6b, 0x10, 6, ...con(1), 0x6a],
    ],
  ],
  // Circle::sum(this, n, x): n == 0 ? x : the other object's sum(n - 1, x + 0.5), and Square's
  // the same with 0.25
  ...[0.5, 0.25].map((step, index) => [
    `${['Circle', 'Square'][index]}::sum(long long, double)`,
    2,
    [
      ...[...get(1), 0x50, 0x04, 0x40, ...get(2), 0x0f, 0x0b],
      ...[...con(OBJECTS + 4 * (1 - index)), ...get(1), 0x42, 1, 0x7d],
      ...[...get(2), 0x44, ...Buffer.from(new Float64Array([step]).buffer), 0xa0],
      ...[...con(OBJECTS + 4 * (1 - index)), 0x28, 2, 0, 0x28, 2, 0, 0x11, 2, 0],
    ],
  ]),
  ['twice(int)', 0, [...get(0), 0x10, 6, 0x41, 2, 0x6c]],
  // Sets two globals and copies eight bytes between that
  [
    '__wasm_init_tls',
    5,
    [
      ...[...get(0), 0x24, 2, ...get(0), ...con(0), ...con(8), 0xfc, 8, 0, 0],
      ...[...get(0), ...con(4), 0x6a, 0x24, 3],
    ],
  ],
  ['useThreadLocalsOf', 5, []],
  ['leaveMachineStackBudget', 4, [...con(LEAVE), ...con(0), 0x10, 0]],
  // Recursive, but nothing after a call of it runs: libpng jumps out of it
  ['png_error', 5, [...get(0), 0x04, 0x40, ...get(0), ...con(1), 0x6b, 0x10, 13, 0x0b]],
];
const text = (value) => vector([...Buffer.from(value)]);
const names = customSection(
  'name',
  Buffer.from([
    1,
    ...(() => {
      const list = vector(functions.map(([name], index) => [index + 1, ...text(name)]));
      return [...encodeLEB(list.length), ...list];
    })(),
  ]),
);
const table = [0, 7, 8]; // table index 1: Circle::sum, 2: Square::sum
const module = Buffer.concat([
  Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
  Buffer.from(
    [
      section(
        1,
        types.map(([params, results]) => [0x60, ...vector(params), ...vector(results)]),
      ),
      section(2, [[...text('env'), ...text('more'), 0, 6]]),
      section(
        3,
        functions.map(([, type]) => [type]),
      ),
      section(4, [[0x70, 0, 3]]),
      section(5, [[0, 1]]),
      section(6, [
        [I32, 1, ...con(60000), 0x0b],
        ...[1, 2, 3, 4].map(() => [I32, 1, ...con(0), 0x0b]),
      ]),
      section(7, [
        [...text('memory'), 2, 0],
        [...text('table'), 1, 0],
        [...text('stack'), 3, 0],
        [...text('use'), 3, 1],
        [...text('tls'), 3, 2],
        [...text('change'), 3, 4],
        [...text('tls4'), 3, 3],
        ...[4, 5, 6, 7, 9, 11].map((index) => [...text(`f${index}`), 0, index]),
      ]),
      section(9, [[0, ...con(1), 0x0b, ...vector(table.slice(1).map((index) => [index]))]]),
      [12, 1, 1],
      section(
        10,
        functions.map(([, , code]) => [...encodeLEB(code.length + 2), 0, ...code, 0x0b]),
      ),
      section(11, [
        [
          1,
          // The second one is of a second base class: its object begins 4 bytes before
          ...vector([word(0), word(0), word(1), word(-4), word(0), word(2)].flat()),
        ],
      ]),
    ].flat(),
  ),
  names,
]);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-guards-'));
const file = (name, contents) => {
  fs.writeFileSync(path.join(dir, name), contents);
  return path.join(dir, name);
};
const engine = file('engine.wasm', module);
const list = path.join(dir, 'guards.txt');
execFileSync(
  process.execPath,
  [
    path.join(import.meta.dirname, '../../tools/stack-guards.mjs'),
    engine,
    file('frequent.txt', ''),
    file('bounded.txt', '# none\n'),
  ],
  { env: { ...process.env, BL_STACK_GUARDS: list } },
);
const guarded = fs.readFileSync(list, 'utf8').split('\n');
assert.deepEqual(guarded.sort(), [
  'Circle::sum(long long, double)',
  'Square::sum(long long, double)',
  'depth(int)',
]);

const bytes = fs.readFileSync(engine);
function instance(bytes, more) {
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    env: { more: (call, argument) => more(exports, call, argument) },
  });
  exports.f4();
  exports.f5();
  return exports;
}
const results = ({ f6, f7, f9 }) => [
  f6(0),
  f6(500),
  f9(300),
  f7(OBJECTS, 0n, 1.5),
  f7(OBJECTS, 501n, 1),
];
const expected = results(instance(module, () => assert.fail('no guards')));
assert.deepEqual(expected, [0, 500, 600, 1.5, 1 + 251 * 0.5 + 250 * 0.25]);

const NO_ROOM = -(2 ** 31);
// Room on this stack at every look, only on another one, or nowhere
for (const room of ['here', 'added', 'none']) {
  let looks = 0;
  let budgets = 0;
  let added = 0;
  const exports = instance(bytes, (exports, call, argument) => {
    const use = exports.use.value;
    if (call === LOOK) {
      looks++;
      exports.change.value = room === 'here' ? use : NO_ROOM;
      if (room !== 'here') return;
      budgets++;
      exports.use.value = 0;
      return;
    }
    if (call === LEAVE) {
      budgets--;
      return;
    }
    added++;
    exports.use.value = room === 'added' ? 0 : -(1 << 30);
    exports.table.get(call)(argument);
    exports.use.value = use;
  });
  assert.equal(exports.f6(5), 5);
  assert.equal(looks, 0, 'a shallow recursion has room');
  assert.deepEqual(results(exports), expected);
  // It looks again after each budget, without any stack once
  assert.ok(room === 'none' ? looks === 3 : looks > 10, `${looks} looks`);
  assert.equal(added, room === 'here' ? 0 : looks);
  assert.equal(budgets, 0, 'every budget is left');
  assert.equal(exports.use.value, 0, 'everything it took is given back');
  assert.equal(exports.stack.value, 60000);
}

// A lent stack takes over the thread locals, not their initial values
const lender = instance(bytes, () => assert.fail('nothing is deep'));
const before = Buffer.from(lender.memory.buffer).toString('hex');
lender.f11(3000);
assert.deepEqual([lender.tls.value, lender.tls4.value], [3000, 3004]);
assert.equal(Buffer.from(lender.memory.buffer).toString('hex'), before);

const guards = [...functionBranches(bytes)].filter(({ guards }) => guards.length);
assert.deepEqual(guards.map(({ name }) => name).sort(), guarded);
for (const { branches } of guards) assert.equal(branches.length, 1, 'the guard is no branch');
const own = [{ branch: 0, likely: false }];
const hinted = withBranchHints(bytes, new Map([[`${nameHash('depth(int)')} 1`, own]]));
assert.equal(hinted.hints, 10, 'three branches of each guard are unlikely, and one more');
assert.ok(WebAssembly.validate(hinted.bytes));
// In the order of their offsets, else V8 drops all of them
const hintSection = [...wasmSections(hinted.bytes)].find(({ name }) =>
  name?.endsWith('branch_hint'),
);
let [functionsLeft, at] = readLEB(hinted.bytes, hintSection.payload + 1 + hintSection.name.length);
while (functionsLeft--) {
  let count;
  [count, at] = readLEB(hinted.bytes, readLEB(hinted.bytes, at)[1]);
  for (let last = -1; count--; at += 2) {
    let offset;
    [offset, at] = readLEB(hinted.bytes, at);
    assert.ok(offset > last, 'hints in order');
    last = offset;
  }
}
console.log('ok   stack guards');
