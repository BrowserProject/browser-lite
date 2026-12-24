// engine/branch-hints.txt: which conditional branches of the engine nearly always go one way, as
// counted by tools/branch-hints.mjs. tools/split-engine.mjs writes them into the modules as the
// custom section "metadata.code.branch_hint" (WebAssembly branch hinting): V8 puts the code of an
// unlikely branch behind the rest of the function and keeps its register spills there, like for
// the JIT's modules (#643). Hints never change what the code does.
// One line per function: the FNV-1a hash of its name (hot-functions-file.mjs), the number of its
// branches, then the position of each hinted `if` or `br_if` with "-" (hardly ever taken) or "+"
// (nearly always). A function whose number of branches changed gets no hints until a new profile.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { nameHash } from './hot-functions-file.mjs';
import { customSection, encodeLEB, functionBranches, wasmSections } from './wasm-binary.mjs';

const SECTION = 'metadata.code.branch_hint';

const keyOf = (name, branches) => `${nameHash(name)} ${branches}`;

/** "<hash> <branches>" -> [{ branch, likely }] of a list file; empty when there is none. */
export function readBranchHints(file) {
  const list = new Map();
  if (!existsSync(file)) return list;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    if (!/^[0-9a-f]{8} \d+( \d+[+-])+$/.test(line)) throw new Error(`${file}: bad line "${line}"`);
    const [hash, branches, ...hints] = line.split(' ');
    list.set(
      `${hash} ${branches}`,
      hints.map((hint) => ({ branch: Number.parseInt(hint, 10), likely: hint.endsWith('+') })),
    );
  }
  return list;
}

/**
 * Writes the hints of `functions` ([{ name, branches, hints }]). Functions that share a key (the
 * number behind a duplicate name is not part of it) only keep the hints they agree on.
 */
export function writeBranchHints(file, functions) {
  const list = new Map();
  for (const { name, branches, hints } of functions) {
    const key = keyOf(name, branches);
    const own = hints.map(({ branch, likely }) => `${branch}${likely ? '+' : '-'}`);
    const known = list.get(key);
    list.set(key, known ? known.filter((hint) => own.includes(hint)) : own);
  }
  const lines = [...list]
    .filter(([, hints]) => hints.length)
    .map(([key, hints]) => `${key} ${hints.join(' ')}`)
    .sort();
  const header = [
    '# Branches of the engine that nearly always go one way (tools/branch-hints-file.mjs):',
    '# hash of the function name, number of its branches, position and "-" (hardly ever taken) or',
    '# "+" (nearly always). Written by tools/branch-hints.mjs.',
  ];
  writeFileSync(file, `${[...header, ...lines].join('\n')}\n`);
}

/** `bytes` with the hints of `list` for the functions it names: { bytes, functions, hints }. */
export function withBranchHints(bytes, list) {
  const entries = [];
  let hints = 0;
  for (const { index, name, start, guards, branches } of functionBranches(bytes)) {
    const own = name === undefined ? undefined : list.get(keyOf(name, branches.length));
    // A stack guard (tools/stack-guards.mjs) hardly ever finds the stack full
    const all = guards.map((offset) => ({ offset, likely: false }));
    for (const { branch, likely } of own ?? []) all.push({ offset: branches[branch], likely });
    if (!all.length) continue;
    // V8 drops the whole section when one hint is out of order
    all.sort((a, b) => a.offset - b.offset);
    const offsets = all.map(({ offset, likely }) =>
      Buffer.concat([encodeLEB(offset - start), Buffer.from([1, likely ? 1 : 0])]),
    );
    entries.push(Buffer.concat([encodeLEB(index), encodeLEB(all.length), ...offsets]));
    hints += all.length;
  }
  if (!entries.length) return { bytes, functions: 0, hints };
  // The section has to come before the code section
  const section = customSection(SECTION, Buffer.concat([encodeLEB(entries.length), ...entries]));
  const parts = [bytes.subarray(0, 8)];
  for (const { id, name, start, end } of wasmSections(bytes)) {
    if (name === SECTION) continue;
    if (id === 10) parts.push(section);
    parts.push(bytes.subarray(start, end));
  }
  return { bytes: Buffer.concat(parts), functions: entries.length, hints };
}
