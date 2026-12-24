// Counts how often every `if` and `br_if` of a module runs and is taken, and how often every function
// is called (tools/branch-hints.mjs). The counters, two uint32 per branch (taken, run) and behind them
// one per function, lie in the
// module's memory between its static data and stack and the heap, whose start moves behind them.
// Threads count without atomics: a lost count does not matter.
import {
  encodeLEB,
  encodeSignedLEB,
  functionBranches,
  readLEB,
  wasmSections,
} from './wasm-binary.mjs';

const PAGE = 16;
const align = (value) => Math.ceil(value / PAGE) * PAGE;

/** The first value of the module's first global: the stack pointer, where the heap starts. */
function heapStart(bytes) {
  for (const section of wasmSections(bytes)) {
    if (section.id !== 6) continue;
    const [, first] = readLEB(bytes, section.payload);
    if (bytes[first] === 0x7f && bytes[first + 2] === 0x41) return readLEB(bytes, first + 3)[0];
  }
  throw new Error('The first global is no stack pointer');
}

/** Instructions that add 1 to the uint32 at `address`. */
function increment(address) {
  const at = Buffer.concat([Buffer.from([0x41]), encodeSignedLEB(address)]);
  return [at, at, Buffer.from([0x28, 2, 0, 0x41, 1, 0x6a, 0x36, 2, 0])];
}

/**
 * `bytes` with counters: { bytes, base, branches, functions }. The counters of branch n (in the order
 * of functionBranches()) are at base + 8 * n, that of function n at base + 8 * branches + 4 * n.
 */
export function withBranchCounts(bytes) {
  const heap = heapStart(bytes);
  const base = align(heap);
  const functions = [...functionBranches(bytes)];
  const calls = base + 8 * functions.reduce((sum, entry) => sum + entry.branches.length, 0);
  let branches = 0;
  const bodies = [];
  for (const [number, entry] of functions.entries()) {
    const { params, locals, start, code, end, branches: offsets } = entry;
    const [groups, declarations] = readLEB(bytes, start);
    const condition = encodeLEB(params + locals);
    const parts = [
      encodeLEB(groups + 1),
      bytes.subarray(declarations, code),
      Buffer.from([1, 0x7f]), // one more i32
      ...increment(calls + 4 * number),
    ];
    let from = code;
    for (const offset of offsets) {
      const taken = encodeSignedLEB(base + 8 * branches);
      parts.push(
        bytes.subarray(from, offset),
        Buffer.from([0x21]), // local.set condition
        condition,
        Buffer.from([0x41]), // taken += condition != 0
        taken,
        Buffer.from([0x41]),
        taken,
        Buffer.from([0x28, 2, 0, 0x20]),
        condition,
        Buffer.from([0x45, 0x45, 0x6a, 0x36, 2, 0]),
        ...increment(base + 8 * branches + 4),
        Buffer.from([0x20]), // local.get condition
        condition,
      );
      branches++;
      from = offset;
    }
    parts.push(bytes.subarray(from, end));
    const body = Buffer.concat(parts);
    bodies.push(encodeLEB(body.length), body);
  }

  // sbrk's variable starts with the address of the heap; no other data holds that value
  const value = Buffer.alloc(4);
  value.writeUInt32LE(heap);
  const parts = [bytes.subarray(0, 8)];
  let found = 0;
  for (const { id, start, payload, end } of wasmSections(bytes)) {
    if (id === 10) {
      const section = Buffer.concat([encodeLEB(bodies.length / 2), ...bodies]);
      parts.push(Buffer.from([10]), encodeLEB(section.length), section);
      continue;
    }
    const section = Buffer.from(bytes.subarray(start, end));
    if (id === 11)
      for (
        let at = section.indexOf(value, payload - start);
        at >= 0;
        at = section.indexOf(value, at + 4)
      ) {
        section.writeUInt32LE(align(calls + 4 * functions.length), at);
        found++;
      }
    parts.push(section);
  }
  if (found !== 1) throw new Error(`The start of the heap is ${found} times in the data`);
  return { bytes: Buffer.concat(parts), base, branches, functions: functions.length };
}
