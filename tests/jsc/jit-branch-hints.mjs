// Checks the branch hints of the JIT's largest module among the given files (BL_JIT=3 writes every
// module as jit-<index>.wasm and the thread's runtime module of helpers as jit-runtime.wasm, which
// is checked too): a custom section "metadata.code.branch_hint" before the code
// section, functions and offsets in increasing order, every offset on an `if` or `br_if` of its
// function, and at least one hint per 100 bytes of the compiled function's code (function indexes
// count the imported helpers first). V8 ignores the
// whole section when one entry is wrong, and with it the layout that keeps the code of large
// functions dense in the instruction cache (docs/jit.md).
//   node tests/jsc/jit-branch-hints.mjs jit-*.wasm
import fs from 'node:fs';

const files = process.argv.slice(2);
if (!files.length) {
  console.log('FAIL no modules');
  process.exit(1);
}
const runtime = files.find((file) => file.endsWith('jit-runtime.wasm'));
const modules = files.filter((file) => file !== runtime);
if (!modules.length) {
  console.log('FAIL no compiled modules');
  process.exit(1);
}
const largest = modules.map((file) => [file, fs.statSync(file).size]).sort((a, b) => b[1] - a[1])[0][0];

// The hints of a module: [function index, offset] (indexes count the imported functions first),
// its function bodies and the number of its imported functions
function read(file) {
  const bytes = fs.readFileSync(file);
  let at = 8;
  const u32 = () => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = bytes[at++];
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(byte & 0x80)) return result;
    }
  };
  const fail = (message) => {
    console.log(`FAIL ${file}: ${message}`);
    process.exit(1);
  };
  const skipName = () => {
    const length = u32();
    at += length;
  };
  let hints = null;
  let bodies = null;
  let imported = 0;
  while (at < bytes.length) {
    const id = bytes[at++];
    const size = u32();
    const end = at + size;
    if (id === 0) {
      const nameLength = u32();
      const name = bytes.subarray(at, at + nameLength).toString();
      at += nameLength;
      if (name === 'metadata.code.branch_hint') {
        if (bodies) fail('branch hints after the code section');
        hints = [];
        let lastFunction = -1;
        for (let count = u32(); count--; ) {
          const index = u32();
          if (index <= lastFunction) fail(`function ${index} out of order`);
          lastFunction = index;
          let lastOffset = -1;
          for (let n = u32(); n--; ) {
            const offset = u32();
            if (offset <= lastOffset) fail(`offset ${offset} of function ${index} out of order`);
            lastOffset = offset;
            if (u32() !== 1) fail('hint size not 1');
            const value = bytes[at++];
            if (value > 1) fail(`hint value ${value}`);
            hints.push([index, offset]);
          }
        }
      }
    } else if (id === 2) {
      for (let count = u32(); count--; ) {
        skipName();
        skipName();
        const kind = bytes[at++];
        if (kind === 0) {
          imported++;
          u32();
        } else if (kind === 1) {
          at++;
          const flags = u32();
          u32();
          if (flags & 1) u32();
        } else if (kind === 2) {
          const flags = u32();
          u32();
          if (flags & 1) u32();
        } else if (kind === 3) at += 2;
        else fail(`import kind ${kind}`);
      }
    } else if (id === 10) {
      bodies = [];
      for (let count = u32(); count--; ) {
        const size = u32();
        bodies.push(bytes.subarray(at, at + size));
        at += size;
      }
    }
    at = end;
  }
  if (!hints) fail('no branch hint section');
  if (!bodies) fail('no code section');
  for (const [index, offset] of hints) {
    const opcode = bodies[index - imported]?.[offset];
    if (opcode !== 0x04 && opcode !== 0x0d) fail(`hint of function ${index} at ${offset} on opcode ${opcode}`);
  }
  return { hints, bodies, imported, fail };
}

// The compiled function is the module's first own function, after the imported helpers
const compiled = read(largest);
const mainHints = compiled.hints.filter(([index]) => index === compiled.imported).length;
const mainSize = compiled.bodies[0].length;
if (mainHints * 100 < mainSize) compiled.fail(`${mainHints} hints for ${mainSize} bytes of the compiled function`);
let helpers = '';
if (runtime) helpers = `, ${read(runtime).hints.length} in the runtime module's helpers`;
console.log(`OK ${compiled.hints.length} branch hints, ${mainHints} in ${mainSize} bytes of the compiled function${helpers}`);
