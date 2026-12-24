// Lets every recursive function of the linked engine look for machine stack (docs/architecture.md,
// "Deep trees"). A browser ends a WebAssembly thread whose machine stack is full with a RangeError
// in the middle of the engine, and a page decides how deep most recursions go: with its elements,
// styles, scripts and data. So this step, before tools/split-engine.mjs, picks functions that every
// recursion goes through (tools/recursion.mjs) and puts a guard at their start:
//
//   use += bytes; if (use > limit && !(change = look())) return more(arguments, function);
//   ...; use += change; use -= bytes; if (change) leave()
//
// `use` is the WebAssembly global of wtf/MachineStack.h, one per thread. `look` and `more` are
// lookForMachineStack and guardCallOnAddedStack (engine/jit/MachineStack.cpp): the first finds room on
// this stack for some more bytes, the second calls the function again on another one. Without any
// more room it runs on anyway. Functions that can leave out a part of their work then look themselves
// (MachineStackLevel).
// It also writes the function that a lent stack takes over the thread locals with (LentStack.cpp).
//
//   node tools/stack-guards.mjs <engine.wasm> <frequent-functions.txt> <bounded-recursions.txt>
import { readFileSync, writeFileSync } from 'node:fs';
import { readCallGraph } from './call-graph.mjs';
import { nameHash, readFrequentFunctions } from './hot-functions-file.mjs';
import { recursionCut } from './recursion.mjs';
import {
  encodeLEB,
  encodeSignedLEB,
  functionTypes,
  readLEB,
  skipInstruction,
  wasmFunctions,
  wasmSections,
} from './wasm-binary.mjs';

// WTF::machineStackLimit
const LIMIT = 16 * 1024;
// WTF::noMachineStack
const NO_ROOM = -(2 ** 31);
// A frame of Safari's interpreter, the largest of all browsers and tiers: 16 bytes for each local and
// each value on the operand stack (about ten), and what every frame has
const frameBytes = ({ locals }) => 16 * (locals + 10) + 112;
// Functions between two guards that count nothing themselves
const BETWEEN = 512;

// They look for room themselves (WTF::MachineStackLevel, and JSC's own recursion checks)
const LOOKS =
  /^(lookForMachineStack|leaveMachineStackBudget|guardCallOnAddedStack)$|^(bool )?WTF::(callWith(More|Added)|withMoreMachineStack<)|^JSC::machineStackAllowsRecursion|(^|::)isSafeToRecurse(Soft)?\(/;

const [input, frequentFile, boundedFile] = process.argv.slice(2);
if (!boundedFile) {
  console.error(
    'Usage: stack-guards.mjs <engine.wasm> <frequent-functions.txt> <bounded-recursions.txt>',
  );
  process.exit(2);
}

/** The recursions that need no guard: a pattern per line, the reason behind a "#". */
function readBounded(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.replace(/\s*#.*$/, ''))
    .filter(Boolean)
    .map((pattern) => new RegExp(pattern));
}

const I32 = 0x7f;
const VALUE_BYTES = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b };
// Instructions that load and store a value of a type, with the alignment they may ask for
const LOAD = { i32: [0x28, 2], i64: [0x29, 3], f32: [0x2a, 2], f64: [0x2b, 3], v128: [0xfd, 0, 4] };
const STORE = {
  i32: [0x36, 2],
  i64: [0x37, 3],
  f32: [0x38, 2],
  f64: [0x39, 3],
  v128: [0xfd, 11, 4],
};
const localGet = (index) => [0x20, ...encodeLEB(index)];
const constant = (value) => [0x41, ...encodeSignedLEB(value)];
const load = (type, offset) => [...LOAD[type], ...encodeLEB(offset)];
const store = (type, offset) => [...STORE[type], ...encodeLEB(offset)];
const vector = (items) => Buffer.concat([encodeLEB(items.length), ...items]);
const sized = (bytes) => Buffer.concat([encodeLEB(bytes.length), bytes]);

const module = readFileSync(input);
const types = functionTypes(module);
const graph = readCallGraph(module);
const { functions } = graph;
const imported = functions.findIndex(Boolean);

function functionNamed(pattern) {
  const index = functions.findIndex((entry) => entry && pattern.test(entry.name));
  if (index < 0) throw new Error(`${input} has no function ${pattern}`);
  return index;
}
/** The global that a function returns and nothing else. */
function returnedGlobal(name) {
  const index = functionNamed(name);
  for (const entry of wasmFunctions(module)) {
    if (entry.index !== index) continue;
    const [global, end] = readLEB(module, entry.code + 1);
    if (module[entry.code] === 0x23 && module[end] === 0x0b) return global;
  }
  throw new Error(`${name} returns no global`);
}
const use = encodeLEB(returnedGlobal(/^machineStackUseGlobal$/));
// The linker puts it first
const stackPointer = encodeLEB(0);
const look = functionNamed(/^lookForMachineStack$/);
const leaveBudget = functionNamed(/^leaveMachineStackBudget$/);
const callOnAddedStack = functionNamed(/^guardCallOnAddedStack$/);

// 1. The functions
const bounded = readBounded(boundedFile);
const looks = new Set(functions.keys().filter((index) => LOOKS.test(functions[index]?.name)));
// setjmp and longjmp of the C libraries: what jumps out of a stack would leave its budget
const jumps = new Set();
const callers = new Map();
for (const [index, entry] of functions.entries())
  for (const callee of entry?.calls ?? [])
    callers.set(callee, [...(callers.get(callee) ?? []), index]);
// libpng gets there through a function pointer
const jumping = [...functions.keys()].filter((index) =>
  /^(emscripten_longjmp|png_error)$/.test(functions[index]?.name),
);
while (jumping.length) {
  const index = jumping.pop();
  if (jumps.has(index) || (functions[index] && /[(:]/.test(functions[index].name))) continue;
  jumps.add(index);
  jumping.push(...(callers.get(index) ?? []));
}
const frequent = readFrequentFunctions(frequentFile);
const isBounded = (index) => {
  const { name, calls } = functions[index];
  return (
    looks.has(index) ||
    jumps.has(index) ||
    calls.some((callee) => looks.has(callee)) ||
    bounded.some((pattern) => pattern.test(name))
  );
};
const guarded = recursionCut(graph, {
  bounded: isBounded,
  cost: (index) => 1 + (frequent.get(nameHash(functions[index].name)) ?? 0) / 64,
});

// 2. `more` for each signature: stores the arguments and the function on the shadow stack and calls
// guardCallOnAddedStack with a function that calls it from there
const newTypes = [];
const typeIndex = (params, results) => {
  const same = (type) =>
    type.params.join() === params.join() && type.results.join() === results.join();
  const all = [...types, ...newTypes];
  const known = all.findIndex(same);
  if (known >= 0) return known;
  newTypes.push({ params, results });
  return all.length;
};
const table = [];
const tableStart = graph.tableSize;
const inTable = (index) => tableStart + table.push(index) - 1;
const added = []; // { type, body }
const addFunction = (type, locals, code) => {
  added.push({ type, body: Buffer.from([...vector(locals), ...code, 0x0b]) });
  return functions.length + added.length - 1;
};
const SLOT = 16;
const mores = new Map();
function moreFor(type) {
  const { params, results } = types[type];
  const key = `${params.join()}>${results.join()}`;
  if (mores.has(key)) return mores.get(key);
  if (results.length > 1) throw new Error('A guarded function returns several values');
  const resultAt = SLOT * (params.length + 1);
  const call = [
    ...(results.length ? localGet(0) : []),
    ...params.flatMap((param, index) => [...localGet(0), ...load(param, SLOT * (index + 1))]),
    ...localGet(0),
    ...load('i32', 0),
    0x11,
    ...encodeLEB(type),
    0,
    ...results.flatMap((result) => store(result, resultAt)),
  ];
  const thunk = inTable(addFunction(typeIndex(['i32'], []), [], call));
  const target = params.length;
  const frame = params.length + 1;
  const size = SLOT * (params.length + 1 + results.length);
  const more = addFunction(
    typeIndex([...params, 'i32'], results),
    [Buffer.from([1, I32])],
    [
      ...[0x23, ...stackPointer, ...constant(size), 0x6b, 0x22, ...encodeLEB(frame)],
      ...[0x24, ...stackPointer],
      ...[...localGet(frame), ...localGet(target), ...store('i32', 0)],
      ...params.flatMap((param, index) => [
        ...localGet(frame),
        ...localGet(index),
        ...store(param, SLOT * (index + 1)),
      ]),
      ...[...constant(thunk), ...localGet(frame), 0x10, ...encodeLEB(callOnAddedStack)],
      ...[...localGet(frame), ...constant(size), 0x6a, 0x24, ...stackPointer],
      ...results.flatMap((result) => [...localGet(frame), ...load(result, resultAt)]),
    ],
  );
  mores.set(key, more);
  return more;
}

/** The body of a function with its guard. */
function withGuard({ index, type, start, code, end, params }) {
  const { results } = types[type];
  const bytes = Math.round(frameBytes(functions[index]) + BETWEEN);
  const more = moreFor(type);
  const [groups, declarations] = readLEB(module, start);
  // One more local, zero until a look for room
  const change = encodeLEB(functions[index].locals);
  const parts = [
    encodeLEB(groups + 1),
    module.subarray(declarations, code),
    Buffer.from([
      ...[1, I32],
      ...[0x23, ...use, ...constant(bytes), 0x6a, 0x24, ...use],
      ...[0x23, ...use, ...constant(LIMIT), 0x4a, 0x04, 0x40],
      ...[0x10, ...encodeLEB(look), 0x22, ...change, ...constant(NO_ROOM), 0x46, 0x04, 0x40],
      ...[0x23, ...use, ...constant(bytes), 0x6b, 0x24, ...use],
      ...Array.from({ length: params }, (_, param) => localGet(param)).flat(),
      ...[...constant(inTable(index)), 0x10, ...encodeLEB(more), 0x0f, 0x0b, 0x0b],
      ...[0x02, results.length ? VALUE_BYTES[results[0]] : 0x40],
    ]),
  ];
  // A return becomes a branch to the end of that block
  let depth = 0;
  let from = code;
  for (let at = code; at < end; at = skipInstruction(module, at)) {
    const opcode = module[at];
    if (opcode >= 0x02 && opcode <= 0x04) depth++;
    else if (opcode === 0x0b) depth--;
    else if (opcode === 0x12 || opcode === 0x13)
      throw new Error('A guarded function has a tail call');
    else if (opcode === 0x0f) {
      parts.push(module.subarray(from, at), Buffer.from([0x0c, ...encodeLEB(depth)]));
      from = at + 1;
    }
  }
  parts.push(
    module.subarray(from, end),
    Buffer.from([
      ...[0x23, ...use, ...constant(bytes), 0x6b, 0x20, ...change, 0x6a],
      ...[0x24, ...use],
      ...[0x20, ...change, 0x04, 0x40, 0x10, ...encodeLEB(leaveBudget), 0x0b, 0x0b],
    ]),
  );
  return Buffer.concat(parts);
}

/** The body of __wasm_init_tls without the copy of the initial values (LentStack.cpp). */
function threadLocalsOnly() {
  const index = functionNamed(/^__wasm_init_tls$/);
  const { start, code, end } = wasmFunctions(module).find((entry) => entry.index === index);
  for (let at = code; at < end; at = skipInstruction(module, at)) {
    if (module[at] !== 0xfc || module[at + 1] !== 8) continue;
    // memory.init(base, 0, size): three operands of the kind local.get, i32.const, i32.const
    const operands = [code];
    while (operands.at(-1) < at) operands.push(skipInstruction(module, operands.at(-1)));
    const from = operands.at(-4);
    if (module[from] !== 0x20 || module[operands.at(-3)] !== 0x41) break;
    return Buffer.concat([
      module.subarray(start, from),
      module.subarray(skipInstruction(module, at), end),
    ]);
  }
  throw new Error('__wasm_init_tls does not copy the initial values as expected');
}

// 3. The module again, with the new functions behind the others
const guards = new Set(guarded);
const threadLocals = functionNamed(/^useThreadLocalsOf$/);
const bodies = [];
for (const entry of wasmFunctions(module)) {
  if (entry.index === threadLocals) bodies.push(threadLocalsOnly());
  else if (guards.has(entry.index)) bodies.push(withGuard(entry));
  else bodies.push(module.subarray(entry.start, entry.end));
}
bodies.push(...added.map(({ body }) => body));

/** The section with more entries: its count, then its entries. */
function withEntries({ payload, end }, entries) {
  const [count, first] = readLEB(module, payload);
  return Buffer.concat([
    encodeLEB(count + entries.length),
    module.subarray(first, end),
    ...entries,
  ]);
}
/** The name section with names for the added functions (its second part lists the functions). */
function withNames(section) {
  const [, name] = readLEB(module, section.payload);
  const start = name + 4;
  const subsections = [];
  for (let at = start; at < section.end; ) {
    const id = module[at];
    const [size, contents] = readLEB(module, at + 1);
    const end = contents + size;
    const names = added.map((_, index) => {
      const text = Buffer.from(`stack-guards:${index}`);
      return Buffer.concat([encodeLEB(functions.length + index), sized(text)]);
    });
    subsections.push(
      id === 1
        ? Buffer.concat([Buffer.from([1]), sized(withEntries({ payload: contents, end }, names))])
        : module.subarray(at, end),
    );
    at = end;
  }
  return Buffer.concat([module.subarray(section.payload, start), ...subsections]);
}
const typeEntry = ({ params, results }) =>
  Buffer.from([
    0x60,
    ...vector(params.map((type) => Buffer.from([VALUE_BYTES[type]]))),
    ...vector(results.map((type) => Buffer.from([VALUE_BYTES[type]]))),
  ]);
/** The table section with a larger table: the engine has one, with its size as minimum. */
function largerTable({ payload, end }) {
  const [count, entry] = readLEB(module, payload);
  if (count !== 1 || module[entry] !== 0x70) throw new Error('The engine has one function table');
  const [minimum, rest] = readLEB(module, entry + 2);
  if (minimum < tableStart || module[entry + 1] & 1) throw new Error('The table cannot grow');
  return Buffer.concat([
    module.subarray(payload, entry + 2),
    encodeLEB(minimum + table.length),
    module.subarray(rest, end),
  ]);
}
const parts = [module.subarray(0, 8)];
for (const section of wasmSections(module)) {
  const contents = {
    1: () => withEntries(section, newTypes.map(typeEntry)),
    3: () =>
      withEntries(
        section,
        added.map(({ type }) => encodeLEB(type)),
      ),
    4: () => largerTable(section),
    9: () =>
      withEntries(section, [
        Buffer.from([0, ...constant(tableStart), 0x0b, ...vector(table.map(encodeLEB))]),
      ]),
    10: () => vector(bodies.map(sized)),
    0: section.name === 'name' ? () => withNames(section) : undefined,
  }[section.id];
  parts.push(
    contents
      ? Buffer.concat([Buffer.from([section.id]), sized(contents())])
      : module.subarray(section.start, section.end),
  );
}
const output = Buffer.concat(parts);
writeFileSync(input, output);
console.log(
  `stack-guards: ${guarded.length} of ${functions.length - imported} functions guarded, ` +
    `${mores.size} signatures (${((output.length - module.length) / 1e6).toFixed(1)} MB)`,
);
if (process.env.BL_STACK_GUARDS)
  writeFileSync(
    process.env.BL_STACK_GUARDS,
    guarded.map((index) => functions[index].name).join('\n'),
  );
