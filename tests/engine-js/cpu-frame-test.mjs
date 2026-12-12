// CPU frames on the compositor worker and the host. A canvas takes a copy on each upload.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../engine/js/engine-pre.js', import.meta.url), 'utf8');
const width = 6;
const height = 4;
const ptr = 12;
const frame = (seed) => {
  const heap = new Uint8Array(new SharedArrayBuffer(ptr + width * height * 4));
  for (let i = ptr; i < heap.length; i++) heap[i] = (seed + i) % 256;
  return heap;
};
for (const worker of [true, false]) {
  let timer;
  let allocations = 0;
  let copies = 0;
  const scope = {
    ENVIRONMENT_IS_PTHREAD: worker,
    HEAPU8: frame(0),
    ImageData: class {
      constructor(w, h) {
        allocations++;
        this.width = w;
        this.height = h;
        this.data = new Uint8ClampedArray(w * h * 4);
        this.data.set = (...args) => {
          copies++;
          Uint8ClampedArray.prototype.set.apply(this.data, args);
        };
      }
    },
    clearTimeout(id) {
      assert.equal(id, timer);
      timer = undefined;
    },
    setTimeout(callback) {
      assert.equal(timer, undefined);
      timer = callback;
      return timer;
    },
  };
  vm.runInNewContext(source, scope);
  const uploads = [];
  const canvas = { width: 1, height: 1 };
  const context = {
    canvas,
    putImageData(image, x, y) {
      uploads.push([x, y, image.width, image.height, [...image.data]]);
    },
  };
  const paint = (...rect) => scope.Module.blPutFrame(context, ptr, width, height, ...rect);
  const pixels = (x, y, n) => {
    const offset = ptr + (y * width + x) * 4;
    return [...scope.HEAPU8.slice(offset, offset + n * 4)];
  };

  // Resize repaints everything, then no damage puts nothing.
  paint(1, 1, 3, 2);
  paint(0, 0, 0, 0);
  assert.deepEqual(canvas, { width, height });
  assert.deepEqual(uploads, [[0, 0, width, height, pixels(0, 0, width * height)]]);
  assert.equal(copies, 1);

  // Another thread grew the heap. A new frame must read the current view.
  scope.HEAPU8 = frame(128);
  paint(0, 0, width, height);
  assert.deepEqual(uploads.at(-1), [0, 0, width, height, pixels(0, 0, width * height)]);
  assert.equal(allocations, 1);
  assert.equal(copies, 2);

  paint(0, 1, width, 2);
  assert.deepEqual(uploads.at(-1), [0, 1, width, 2, pixels(0, 1, width * 2)]);
  assert.equal(copies, 3);
  assert.equal(allocations, 2);

  for (const x of [1, 2]) {
    paint(x, 2, 3, 2);
    assert.deepEqual(uploads.at(-1), [x, 2, 3, 2, [...pixels(x, 2, 3), ...pixels(x, 3, 3)]]);
  }
  assert.equal(allocations, 3);
  assert.equal(copies, 7);

  timer();
  paint(1, 1, 3, 2);
  assert.equal(allocations, 4);
  console.log('ok   CPU frame damage, resize, copy count, reuse and idle release', { worker });
}
