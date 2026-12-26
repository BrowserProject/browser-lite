// What a thread reports as allocated in WebKit hosts, so that they collect its garbage
// (engine/js/thread-garbage.js): a quarter of the engine memory in 1024 turns, next to nothing for
// a step of a collection, and nothing stays. The end of a thread counts as many turns. After the end
// of the engine more memories than WebKit has room for start the collection that takes it.
//   node tests/engine-js/thread-garbage-test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../engine/js/thread-garbage.js', import.meta.url), 'utf8');
const MB = 1 << 20;

function thread(memoryBytes, resize, allocate) {
  const buffers = [];
  const memories = [];
  class FakeBuffer {
    byteLength = 0;
    reported = 0;
    constructor(_length, { maxByteLength }) {
      this.maxByteLength = maxByteLength;
      buffers.push(this);
    }
    resize(bytes) {
      resize?.();
      assert.ok(bytes <= this.maxByteLength);
      this.reported += Math.max(0, bytes - this.byteLength);
      this.byteLength = bytes;
    }
  }
  const context = vm.createContext({
    ArrayBuffer: FakeBuffer,
    wasmMemory: { buffer: { byteLength: memoryBytes } },
    WebAssembly: {
      Memory: class {
        constructor({ initial }) {
          allocate?.();
          memories.push(initial);
        }
      },
    },
  });
  vm.runInContext(source, context);
  return {
    buffers,
    memories,
    collectEngine: () => vm.runInContext('blCollectEngine()', context),
    end: () => vm.runInContext('blCountTurns(BL_TURNS_OF_AN_END)', context),
    step: () => vm.runInContext('blStepCollection()', context),
    turns: (count) =>
      vm.runInContext(`for (let i = 0; i < ${count}; i++) blCountTurns(1)`, context),
  };
}

// A little each 16 turns, in a buffer of at most 1 MB, which older WebKit fills and keeps
for (const size of [256, 1024, 3840]) {
  const { buffers, turns } = thread(size * MB);
  turns(15);
  assert.equal(buffers.length, 0);
  turns(1);
  assert.equal(buffers[0].reported, (size / 256) * MB);
  turns(1024 - 16);
  assert.equal(buffers[0].reported, (size / 4) * MB);
  turns(4096);
  assert.equal(buffers.length, 1);
  assert.equal(buffers[0].maxByteLength, MB);
  assert.equal(buffers[0].reported, 5 * (size / 4) * MB);
  assert.equal(buffers[0].byteLength, 0);
}

{
  const { buffers, end } = thread(256 * MB);
  end();
  assert.equal(buffers[0].reported, 256 * MB);
}

// Enough for WebKit to look for a collection, which it does from 256 bytes on
{
  const { buffers, step } = thread(256 * MB);
  step();
  assert.ok(buffers[0].reported > 256 && buffers[0].reported < 65536);
  assert.equal(buffers[0].byteLength, 0);
}

// Without resizable buffers, or when the browser has no memory left, the thread goes on
{
  const { turns } = thread(256 * MB, () => {
    throw new RangeError('Out of memory');
  });
  turns(4096);
}

// One more than the eight that have room, and none is large
{
  const { memories, collectEngine } = thread(256 * MB);
  collectEngine();
  assert.deepEqual(memories, Array(9).fill(1));
}
thread(256 * MB, null, () => {
  throw new RangeError('Out of memory');
}).collectEngine();
console.log('ok   thread garbage');
