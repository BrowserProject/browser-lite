// The call graph of the linked engine, read from the module itself: direct calls, and virtual calls
// by the slot they load from a vtable. LLVM leaves no classes in a module, but every constructor
// stores the addresses of its vtables, and a vtable lies in the data behind two words: how far the
// object begins before the pointer to it (0, less than that for a second base class) and the type
// info (0 with -fno-rtti).
import {
  readLEB,
  readSignedLEB,
  skipInstruction,
  wasmFunctions,
  wasmImports,
  wasmSections,
} from './wasm-binary.mjs';

/** Smallest size of the function table. */
function tableSize(bytes) {
  for (const section of wasmSections(bytes))
    if (section.id === 4) return readLEB(bytes, readLEB(bytes, section.payload)[1] + 2)[0];
  return 0;
}

/** Table index -> function index of the function table. */
function tableFunctions(bytes) {
  const table = [];
  for (const section of wasmSections(bytes)) {
    if (section.id !== 9) continue;
    let [count, offset] = readLEB(bytes, section.payload);
    while (count--) {
      if (bytes[offset++] !== 0 || bytes[offset++] !== 0x41)
        throw new Error('Only active element segments of table 0 are supported');
      let index;
      [index, offset] = readSignedLEB(bytes, offset);
      let size;
      [size, offset] = readLEB(bytes, offset + 1);
      while (size--) [table[index++], offset] = readLEB(bytes, offset);
    }
  }
  return table;
}

/** Start and length of every data segment in the file. */
function dataSegments(bytes) {
  const segments = [];
  for (const section of wasmSections(bytes)) {
    if (section.id !== 11) continue;
    let [count, offset] = readLEB(bytes, section.payload);
    while (count--) {
      if (bytes[offset++] !== 1) throw new Error('Only passive data segments are supported');
      let size;
      [size, offset] = readLEB(bytes, offset);
      segments.push({ offset, size, address: undefined });
      offset += size;
    }
  }
  return segments;
}

/** Calls and constants of one function. */
function readBody(bytes, { code, end }, constants, segments) {
  const calls = new Set();
  const indirect = new Set();
  // The offsets of the loads whose results wait on the stack or in a local
  let loaded;
  const loadedLocals = new Map();
  const recent = [];
  for (let at = code; at < end; ) {
    const opcode = bytes[at];
    const next = skipInstruction(bytes, at);
    let result;
    if (opcode === 0x10) calls.add(readLEB(bytes, at + 1)[0]);
    else if (opcode === 0x11) {
      const [type] = readLEB(bytes, at + 1);
      if (loaded !== undefined) indirect.add(`${type}:${loaded}`);
    } else if (opcode === 0x28) {
      const [, offset] = readLEB(bytes, at + 1);
      [result] = readLEB(bytes, offset);
    } else if (opcode === 0x21 || opcode === 0x22) {
      loadedLocals.set(readLEB(bytes, at + 1)[0], loaded);
      result = opcode === 0x22 ? loaded : undefined;
    } else if (opcode === 0x20) result = loadedLocals.get(readLEB(bytes, at + 1)[0]);
    else if (opcode === 0x41) {
      const value = readSignedLEB(bytes, at + 1)[0] >>> 0;
      constants.add(value);
      recent.push(value);
      if (recent.length > 3) recent.shift();
    } else if (opcode === 0xfc && bytes[at + 1] === 8) {
      // memory.init(address, 0, size) of __wasm_init_memory
      const segment = segments[readLEB(bytes, at + 2)[0]];
      if (recent[1] === 0 && recent[2] === segment.size) segment.address = recent[0];
    }
    loaded = result;
    at = next;
  }
  return { calls: [...calls], indirect: [...indirect] };
}

/** The vtables in the data: lists of function indices, undefined for a slot without one. */
function readVtables(bytes, constants, segments, table) {
  const placed = segments
    .filter(({ address }) => address !== undefined)
    .sort((a, b) => a.address - b.address);
  const word = (address) => {
    let low = 0;
    let high = placed.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (placed[middle].address <= address) low = middle;
      else high = middle - 1;
    }
    const segment = placed[low];
    const offset = address - segment.address;
    return offset >= 0 && offset + 4 <= segment.size
      ? bytes.readUInt32LE(segment.offset + offset)
      : 0;
  };
  // Far less than 1 MB before
  const isOffsetToTop = (value) => value === 0 || (value >= 0xfff00000 && !(value & 3));
  const isVtable = (address) =>
    constants.has(address) &&
    word(address - 4) === 0 &&
    isOffsetToTop(word(address - 8)) &&
    table[word(address)] !== undefined;
  const vtables = [];
  for (const start of constants) {
    if (start < 1024 || start & 3 || !isVtable(start)) continue;
    const slots = [];
    for (let address = start; address === start || !isVtable(address); address += 4) {
      const target = table[word(address)];
      // A pure virtual function that was optimized away is a zero word
      if (target === undefined && (word(address) || table[word(address + 4)] === undefined)) break;
      slots.push(target);
    }
    vtables.push(slots);
  }
  return vtables;
}

/**
 * The functions of the module by their index: { name, type, locals (with parameters), calls (indices
 * of the callees), indirect ("type:offset" for every call of a function pointer that was loaded from
 * that offset of an object, as from a vtable) }, undefined for imports; the size of its function table
 * and its vtables.
 */
export function readCallGraph(bytes) {
  const constants = new Set();
  const segments = dataSegments(bytes);
  const functions = new Array(wasmImports(bytes).filter(({ kind }) => kind === 'function').length);
  for (const entry of wasmFunctions(bytes))
    functions[entry.index] = {
      name: entry.name ?? '',
      type: entry.type,
      locals: entry.params + entry.locals,
      size: entry.end - entry.start,
      ...readBody(bytes, entry, constants, segments),
    };
  const table = tableFunctions(bytes);
  return {
    functions,
    tableSize: tableSize(bytes),
    vtables: readVtables(bytes, constants, segments, table),
  };
}
