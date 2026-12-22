// Reading and small edits of WebAssembly binaries for the build tools (optimize-assets.mjs,
// split-engine.mjs): sections, function names, imports with their types, exports.

/** Unsigned LEB128 at `offset`: [value, offset after it]. */
export function readLEB(bytes, offset) {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (offset >= bytes.length) throw new Error('WebAssembly module is truncated');
    const byte = bytes[offset++];
    result += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (byte < 0x80) return [result, offset];
  }
}

/** Unsigned LEB128 of `value`. */
export function encodeLEB(value) {
  const out = [];
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value) byte |= 0x80;
    out.push(byte);
  } while (value);
  return Buffer.from(out);
}

/** Every section: id, name (custom sections only), start, payload start and end. */
export function* wasmSections(bytes) {
  let offset = 8;
  while (offset < bytes.length) {
    const start = offset;
    const id = bytes[offset++];
    const [size, payload] = readLEB(bytes, offset);
    const end = payload + size;
    if (end > bytes.length) throw new Error('WebAssembly module is truncated');
    let name;
    if (id === 0) {
      const [nameLength, nameStart] = readLEB(bytes, payload);
      name = bytes.subarray(nameStart, nameStart + nameLength).toString();
    }
    yield { id, name, start, payload, end };
    offset = end;
  }
}

function readString(bytes, offset) {
  const [length, start] = readLEB(bytes, offset);
  return [bytes.subarray(start, start + length).toString(), start + length];
}

function readLimits(bytes, offset) {
  const flags = bytes[offset++];
  let min;
  let max;
  [min, offset] = readLEB(bytes, offset);
  if (flags & 1) [max, offset] = readLEB(bytes, offset);
  return [{ min, max, shared: !!(flags & 2) }, offset];
}

const VALUE_TYPES = {
  127: 'i32',
  126: 'i64',
  125: 'f32',
  124: 'f64',
  123: 'v128',
  112: 'funcref',
  111: 'externref',
};

function valueType(byte) {
  const type = VALUE_TYPES[byte];
  if (!type) throw new Error(`Unsupported value type 0x${byte.toString(16)}`);
  return type;
}

/** Function types of the type section: [{ params, results }] (only plain function types). */
export function functionTypes(bytes) {
  const types = [];
  for (const section of wasmSections(bytes)) {
    if (section.id !== 1) continue;
    let [count, offset] = readLEB(bytes, section.payload);
    while (count--) {
      if (bytes[offset++] !== 0x60) throw new Error('Only function types are supported');
      let n;
      [n, offset] = readLEB(bytes, offset);
      const params = [...bytes.subarray(offset, offset + n)].map(valueType);
      offset += n;
      [n, offset] = readLEB(bytes, offset);
      const results = [...bytes.subarray(offset, offset + n)].map(valueType);
      offset += n;
      types.push({ params, results });
    }
  }
  return types;
}

/**
 * The imports: { module, name, kind, type } for functions (type index), { limits } for memories
 * and tables, { valueType, mutable } for globals.
 */
export function wasmImports(bytes) {
  const imports = [];
  for (const section of wasmSections(bytes)) {
    if (section.id !== 2) continue;
    let [count, offset] = readLEB(bytes, section.payload);
    while (count--) {
      const entry = {};
      [entry.module, offset] = readString(bytes, offset);
      [entry.name, offset] = readString(bytes, offset);
      const kind = bytes[offset++];
      if (kind === 0) {
        entry.kind = 'function';
        [entry.type, offset] = readLEB(bytes, offset);
      } else if (kind === 1) {
        entry.kind = 'table';
        entry.element = valueType(bytes[offset++]);
        [entry.limits, offset] = readLimits(bytes, offset);
      } else if (kind === 2) {
        entry.kind = 'memory';
        [entry.limits, offset] = readLimits(bytes, offset);
      } else if (kind === 3) {
        entry.kind = 'global';
        entry.valueType = valueType(bytes[offset++]);
        entry.mutable = bytes[offset++] === 1;
      } else throw new Error(`Unsupported import kind ${kind}`);
      imports.push(entry);
    }
  }
  return imports;
}

const EXPORT_KINDS = ['function', 'table', 'memory', 'global', 'tag'];

/** The exports: { name, kind, index }. */
export function wasmExports(bytes) {
  const exports = [];
  for (const section of wasmSections(bytes)) {
    if (section.id !== 7) continue;
    let [count, offset] = readLEB(bytes, section.payload);
    while (count--) {
      const entry = {};
      [entry.name, offset] = readString(bytes, offset);
      entry.kind = EXPORT_KINDS[bytes[offset++]];
      [entry.index, offset] = readLEB(bytes, offset);
      exports.push(entry);
    }
  }
  return exports;
}

/** Names of the functions (index -> name) from the "name" section; empty without one. */
export function functionNames(bytes) {
  const names = new Map();
  for (const section of wasmSections(bytes)) {
    if (section.name !== 'name') continue;
    let [, offset] = readLEB(bytes, section.payload);
    offset += Buffer.byteLength('name');
    while (offset < section.end) {
      const subsection = bytes[offset++];
      let size;
      [size, offset] = readLEB(bytes, offset);
      if (subsection === 1) {
        let [count, at] = readLEB(bytes, offset);
        while (count--) {
          let index;
          let name;
          [index, at] = readLEB(bytes, at);
          [name, at] = readString(bytes, at);
          names.set(index, name);
        }
      }
      offset += size;
    }
  }
  return names;
}

/** The module without the sections for which `drop(section)` is true. */
export function withoutSections(bytes, drop) {
  const parts = [bytes.subarray(0, 8)];
  for (const section of wasmSections(bytes))
    if (!drop(section)) parts.push(bytes.subarray(section.start, section.end));
  return Buffer.concat(parts);
}

/** The module with only the exports for which `keep(exportEntry)` is true. */
export function withExports(bytes, keep) {
  const parts = [bytes.subarray(0, 8)];
  for (const section of wasmSections(bytes)) {
    if (section.id !== 7) {
      parts.push(bytes.subarray(section.start, section.end));
      continue;
    }
    let [count, offset] = readLEB(bytes, section.payload);
    const kept = [];
    while (count--) {
      const start = offset;
      let name;
      [name, offset] = readString(bytes, offset);
      const kind = EXPORT_KINDS[bytes[offset++]];
      let index;
      [index, offset] = readLEB(bytes, offset);
      if (keep({ name, kind, index })) kept.push(bytes.subarray(start, offset));
    }
    const payload = Buffer.concat([encodeLEB(kept.length), ...kept]);
    parts.push(Buffer.from([7]), encodeLEB(payload.length), payload);
  }
  return Buffer.concat(parts);
}

/** Size in bytes of every function body of the code section, in order of the defined functions. */
export function functionSizes(bytes) {
  const sizes = [];
  for (const section of wasmSections(bytes)) {
    if (section.id !== 10) continue;
    let [count, offset] = readLEB(bytes, section.payload);
    while (count--) {
      const [size, body] = readLEB(bytes, offset);
      sizes.push(body + size - offset);
      offset = body + size;
    }
  }
  return sizes;
}

function skipLEB(bytes, offset) {
  while (bytes[offset] & 0x80) offset++;
  return offset + 1;
}

function skipMemoryArgument(bytes, offset) {
  const [align, at] = readLEB(bytes, offset);
  return skipLEB(bytes, align & 0x40 ? skipLEB(bytes, at) : at);
}

/** Offset after the instruction at `offset` (MVP, threads, SIMD, bulk memory, tail calls). */
function skipInstruction(bytes, offset) {
  const opcode = bytes[offset++];
  const lebs = (count) => {
    while (count--) offset = skipLEB(bytes, offset);
    return offset;
  };
  if (opcode >= 0x28 && opcode <= 0x3e) return skipMemoryArgument(bytes, offset);
  if (opcode === 0x43) return offset + 4;
  if (opcode === 0x44) return offset + 8;
  if (opcode === 0x0e || opcode === 0x1c) {
    const [count, at] = readLEB(bytes, offset);
    offset = at;
    return lebs(opcode === 0x0e ? count + 1 : count);
  }
  if (opcode === 0x11 || opcode === 0x13) return lebs(2);
  if (
    (opcode >= 0x02 && opcode <= 0x04) ||
    [0x0c, 0x0d, 0x10, 0x12, 0x14, 0x15, 0x3f, 0x40, 0x41, 0x42, 0xd0, 0xd2].includes(opcode) ||
    (opcode >= 0x20 && opcode <= 0x26)
  )
    return lebs(1);
  if (opcode === 0xfc || opcode === 0xfd || opcode === 0xfe) {
    let code;
    [code, offset] = readLEB(bytes, offset);
    if (opcode === 0xfe) return code === 3 ? offset + 1 : skipMemoryArgument(bytes, offset);
    if (opcode === 0xfc) {
      if (code > 17) throw new Error(`Unknown instruction 0xfc ${code}`);
      return lebs(code < 8 ? 0 : [8, 10, 12, 14].includes(code) ? 2 : 1);
    }
    if (code <= 11 || code === 92 || code === 93) return skipMemoryArgument(bytes, offset);
    if (code === 12 || code === 13) return offset + 16;
    if (code >= 21 && code <= 34) return offset + 1;
    if (code >= 84 && code <= 91) return skipMemoryArgument(bytes, offset) + 1;
    return offset;
  }
  if (
    [0x00, 0x01, 0x05, 0x0b, 0x0f, 0x1a, 0x1b, 0xd1].includes(opcode) ||
    (opcode >= 0x45 && opcode <= 0xc4)
  )
    return offset;
  throw new Error(`Unknown instruction 0x${opcode.toString(16)}`);
}

/**
 * The defined functions with their conditional branches: { index, name, params (count), locals
 * (count), start (of the body, its local declarations), code (first instruction), end, branches
 * (offsets of every `if` and `br_if`) }.
 */
export function* functionBranches(bytes) {
  const names = functionNames(bytes);
  const types = functionTypes(bytes);
  const imported = wasmImports(bytes).filter((entry) => entry.kind === 'function').length;
  const typeOf = [];
  for (const section of wasmSections(bytes)) {
    if (section.id !== 3 && section.id !== 10) continue;
    let [count, offset] = readLEB(bytes, section.payload);
    if (section.id === 3) {
      while (count--) {
        let type;
        [type, offset] = readLEB(bytes, offset);
        typeOf.push(type);
      }
      continue;
    }
    for (let i = 0; i < count; i++) {
      const [size, start] = readLEB(bytes, offset);
      const end = start + size;
      let [groups, code] = readLEB(bytes, start);
      let locals = 0;
      while (groups--) {
        let n;
        [n, code] = readLEB(bytes, code);
        locals += n;
        code++;
      }
      const branches = [];
      for (let at = code; at < end; at = skipInstruction(bytes, at))
        if (bytes[at] === 0x04 || bytes[at] === 0x0d) branches.push(at);
      yield {
        index: imported + i,
        name: names.get(imported + i),
        params: types[typeOf[i]].params.length,
        locals,
        start,
        code,
        end,
        branches,
      };
      offset = end;
    }
  }
}

/** A custom section (id 0) with `payload` (Buffer or string). */
export function customSection(name, payload) {
  const body = Buffer.concat([
    encodeLEB(Buffer.byteLength(name)),
    Buffer.from(name),
    Buffer.from(payload),
  ]);
  return Buffer.concat([Buffer.from([0]), encodeLEB(body.length), body]);
}
