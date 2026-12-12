// Run the engine's JS probe against both cold and permanently small worker stacks.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const file = new URL('../../engine/jit/MachineStack.cpp', import.meta.url);
const body = readFileSync(file, 'utf8')
  .split('probeMachineStack, (int bytes), {')[1]
  .split('\n});')[0];
const reserve = 94 * 1024;

function worker(depth, tierAfter = Infinity, tick = 0) {
  let calls = 0;
  let now = 0;
  const recursion = (n) => {
    if (++calls >= tierAfter) depth = 1600;
    if (n > depth) throw new RangeError();
  };
  const probe = vm.runInNewContext(`(bytes) => {${body}}`, {
    ENVIRONMENT_IS_PTHREAD: true,
    performance: { now: () => (now += tick) },
    WebAssembly: {
      Module: WebAssembly.Module,
      Instance: class {
        exports = { a: recursion };
      },
      instantiate: () => Promise.reject(new Error('No frame probe')),
    },
  });
  return { probe, calls: () => calls };
}

const ready = worker(1600);
assert.equal(ready.probe(reserve), 1);
assert.equal(ready.calls(), 2);
const cold = worker(280, 150);
assert.equal(cold.probe(reserve), 1);
const warmed = cold.calls();
assert.equal(cold.probe(214 * 1024), 1);
assert.equal(cold.calls(), warmed + 1);
const small = worker(307);
assert.equal(small.probe(reserve), 0);
assert.ok(small.calls() < 1100);
const slow = worker(100, Infinity, 15);
assert.equal(slow.probe(reserve), 0);
assert.ok(slow.calls() < 40);
assert.equal(worker(308).probe(reserve), 1);
assert.equal(worker(308).probe(214 * 1024), 0);
