// What stays of a browser that ended: the commits kept in localStorage and files still locked.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { clearStorage, keepCommits, leftCommits } from '../dist/storage.js';

let items;
let room;
beforeEach(() => {
  items = new Map();
  room = Infinity;
  globalThis.localStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      if (value.length > room) throw new DOMException('full', 'QuotaExceededError');
      items.set(key, value);
    },
    removeItem: (key) => items.delete(key),
  };
});

function storageOf(removeEntry) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { storage: { getDirectory: async () => ({ removeEntry }) } },
    configurable: true,
  });
}

test('commits stay per namespace, false without room', () => {
  assert.equal(keepCommits('one', new Uint8Array([1, 2, 255])), true);
  assert.equal(leftCommits('one'), 'AQL/');
  assert.equal(leftCommits('two'), null);
  room = 3;
  assert.equal(keepCommits('two', new Uint8Array(9)), false);
});

test('clearStorage deletes the commits and waits for locked files', async () => {
  keepCommits('one', new Uint8Array([1]));
  let tries = 0;
  storageOf(async () => {
    if (++tries < 3) throw new DOMException('locked', 'NoModificationAllowedError');
  });
  await clearStorage('one');
  assert.equal(tries, 3);
  assert.equal(leftCommits('one'), null);
});

test('clearStorage passes other errors on, a missing directory is none', async () => {
  storageOf(async () => {
    throw new DOMException('no', 'NotFoundError');
  });
  await clearStorage('one');
  storageOf(async () => {
    throw new DOMException('no', 'SecurityError');
  });
  await assert.rejects(clearStorage('one'), { name: 'SecurityError' });
});
