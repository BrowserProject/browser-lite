// The lock of a namespace: given up only when another tab holds it, not when the grant is slow.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { holdStorageLock } from '../dist/storage.js';

let held;
let grant;
beforeEach(() => {
  held = [];
  mock.timers.enable({ apis: ['setInterval'] });
  const locks = {
    query: async () => ({ held: held.map((name) => ({ name })), pending: [] }),
    request: (name, { signal }, callback) =>
      new Promise((resolve, reject) => {
        const abort = () => reject(new DOMException('aborted', 'AbortError'));
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort);
        grant = () => {
          signal.removeEventListener('abort', abort);
          held.push(name);
          resolve(callback({ name }));
        };
      }),
  };
  // Node has a navigator of its own, a getter
  Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true });
});
afterEach(() => {
  mock.timers.reset();
});

const settled = async (promise) => {
  let state = 'waiting';
  promise.then((release) => {
    state = release ? 'held' : 'given up';
  });
  await new Promise((resolve) => setImmediate(resolve));
  return state;
};

test('a slow grant is waited for', async () => {
  const lock = holdStorageLock('demo', new AbortController().signal);
  mock.timers.tick(9000);
  assert.equal(await settled(lock), 'waiting');
  grant();
  assert.equal(await settled(lock), 'held');
  mock.timers.tick(9000);
  assert.equal(await settled(lock), 'held');
});

test('a lock of another tab is given up after 3 s', async () => {
  held.push('demo-data', 'other-data');
  const lock = holdStorageLock('demo', new AbortController().signal);
  mock.timers.tick(2900);
  assert.equal(await settled(lock), 'waiting');
  mock.timers.tick(100);
  assert.equal(await settled(lock), 'given up');
});

test('the lock of another namespace does not count', async () => {
  held.push('other-data');
  const lock = holdStorageLock('demo', new AbortController().signal);
  mock.timers.tick(6000);
  assert.equal(await settled(lock), 'waiting');
});

test('a cancelled start stops waiting', async () => {
  const lifetime = new AbortController();
  const lock = holdStorageLock('demo', lifetime.signal);
  assert.equal(await settled(lock), 'waiting');
  lifetime.abort();
  assert.equal(await settled(lock), 'given up');
});
