// The engine's JS probe of the machine stack: how deep it recurses, and in Safari with frames of
// 32 KB, whose size no tier changes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const file = new URL('../../engine/jit/MachineStack.cpp', import.meta.url);
const body = readFileSync(file, 'utf8')
  .split('probeMachineStack, (int bytes, int safari), {')[1]
  .split('\n});')[0];
const reserve = 94 * 1024;
const jit = 214 * 1024;

// A worker whose stack has room for the calls up to the argument `depth`
function worker(depth, safari) {
  const calls = [];
  const probe = vm.runInNewContext(`(bytes) => ((bytes, safari) => {${body}})(bytes, ${safari})`, {
    ENVIRONMENT_IS_PTHREAD: true,
    performance,
    WebAssembly: {
      Module: WebAssembly.Module,
      Instance: class {
        constructor(module) {
          const { a } = new WebAssembly.Instance(module).exports;
          this.exports = {
            a: (n) => {
              calls.push(n);
              if (n > depth) throw new RangeError();
              return a(n);
            },
          };
        }
      },
      instantiate: () => Promise.reject(new Error('No frame probe')),
    },
  });
  return { probe, calls };
}

assert.equal(worker(308, false).probe(reserve), 1);
assert.equal(worker(307, false).probe(reserve), 0);
assert.equal(worker(308, false).probe(jit), 0);
assert.equal(worker(702, false).probe(jit), 1);
// 3 and 7 frames, the last call runs one frame too
const iphone = worker(6, true);
assert.equal(iphone.probe(reserve), 1);
assert.equal(iphone.probe(jit), 1);
assert.deepEqual(iphone.calls, [2, 6]);
assert.equal(worker(1, true).probe(reserve), 0);
assert.equal(worker(5, true).probe(jit), 0);
