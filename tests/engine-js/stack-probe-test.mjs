// The engine's JS probe of the machine stack: how deep it recurses, and in Safari one frame for
// each size, whose prologue alone checks it and which makes no memory (#912).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const file = new URL('../../engine/jit/MachineStack.cpp', import.meta.url);
const body = readFileSync(file, 'utf8')
  .split('probeMachineStack, (int bytes, int safari), {')[1]
  .split('\n});')[0];
const reserve = 94 * 1024;
const jit = 214 * 1024;
const wasmMemory = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });

// A worker whose stack has room for `room` nested frames of the recursion, in Safari for a frame
// of `room` bytes. calls: the argument of each probe, modules: the bytes of each module.
function worker(room, safari) {
  const calls = [];
  const modules = [];
  const probe = vm.runInNewContext(`(bytes) => ((bytes, safari) => {${body}})(bytes, ${safari})`, {
    ENVIRONMENT_IS_PTHREAD: true,
    performance,
    wasmMemory,
    WebAssembly: {
      Module: class {
        constructor(bytes) {
          modules.push(bytes);
          this.module = new WebAssembly.Module(bytes);
        }
      },
      Instance: class {
        constructor({ module }, imports) {
          const { a, m } = new WebAssembly.Instance(module, imports).exports;
          assert.equal(m === wasmMemory, safari, 'only elsewhere a memory of its own');
          // The frame loads a vector of 16 bytes (0xfd 0 4 0) for each 16 bytes of its size
          const frame =
            safari &&
            16 * Buffer.from(modules.at(-1)).toString('hex').split('fd000400').length - 16;
          this.exports = {
            a: (n) => {
              calls.push(n);
              if ((safari ? frame : n) > room) throw new RangeError();
              return a(n);
            },
          };
        }
      },
      instantiate: () => Promise.reject(new Error('No frame probe')),
    },
  });
  return { probe, calls, modules };
}

assert.equal(worker(308, false).probe(reserve), 1);
assert.equal(worker(307, false).probe(reserve), 0);
assert.equal(worker(308, false).probe(jit), 0);
assert.equal(worker(702, false).probe(jit), 1);
const iphone = worker(jit, true);
for (const bytes of [reserve, jit, reserve, jit]) assert.equal(iphone.probe(bytes), 2);
// The argument 0 only runs the prologue. A module for each size, each function over the 100000
// bytes up to which Safari's optimizing tier compiles it for seconds
assert.deepEqual(iphone.calls, [0, 0, 0, 0]);
assert.equal(iphone.modules.length, 2);
for (const { length } of iphone.modules) assert.ok(length > 100_100, `${length} bytes`);
assert.equal(worker(reserve - 1, true).probe(reserve), 0);
assert.equal(worker(reserve, true).probe(jit), 0);
