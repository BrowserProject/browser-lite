import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const part = (name) => fs.readFileSync(new URL(`../dist/sw/${name}`, import.meta.url), 'utf8');

const SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1';
const CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0';
const SITE = 'https://site.example/app/';
const ENGINE = 'https://site.example/engine/0123456789ab/';
const ENGINE_FILES = [
  'engine.js',
  'engine.wasm',
  'engine.data',
  'engine.deferred-12.wasm',
  'lazy/icu/icudt78l/coll/de.res',
];

/** A service worker of `source`, with the parts of the core for importScripts. */
function worker(source, userAgent) {
  const listeners = [];
  const requested = [];
  const globals = vm.createContext({
    registration: { scope: SITE },
    location: { origin: new URL(SITE).origin },
    navigator: { userAgent },
    addEventListener: (type, listener) => {
      if (type === 'fetch') listeners.push(listener);
    },
    importScripts: (...names) => {
      for (const name of names) vm.runInContext(part(name), globals);
    },
    fetch: (url, init) => {
      requested.push({ url, ...init });
      return Promise.resolve(new Response('file'));
    },
    URL,
    Response,
  });
  globals.self = globals;
  vm.runInContext(source, globals);
  const fetch = (url, init = {}) => {
    let response = null;
    const request = new Request(url, init);
    if (init.destination)
      Object.defineProperty(request, 'destination', { value: init.destination });
    const event = {
      request,
      respondWith(promise) {
        response = promise;
      },
    };
    // The first answer ends the event
    for (const listener of listeners) if (!response) listener(event);
    return response;
  };
  return { fetch, requested };
}

test('sw.js answers the engine files in Safari with a request of its own', async () => {
  const sw = worker(part('sw.js'), SAFARI);
  for (const file of ENGINE_FILES) {
    assert.equal((await sw.fetch(ENGINE + file)).status, 200, file);
    // The end of the page's request ends it too
    const { signal, ...request } = sw.requested.pop();
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(request, { url: ENGINE + file, mode: 'cors', credentials: 'same-origin' });
  }
});

test('sw.js answers the files of the site in Safari and nothing else', () => {
  const sw = worker(part('sw.js'), SAFARI);
  assert.ok(sw.fetch(`${SITE}main.js`, { destination: 'script' }));
  assert.equal(sw.fetch(SITE, { destination: 'document' }), null);
  assert.equal(sw.fetch(`${SITE}session`), null);
  assert.equal(sw.fetch(`${SITE}main.js`, { destination: 'script', method: 'POST' }), null);
  assert.equal(sw.fetch('https://other.example/a.js', { destination: 'script' }), null);
});

test('other browsers get the engine files without the worker', () => {
  for (const userAgent of [CHROME, FIREFOX]) {
    const sw = worker(part('sw.js'), userAgent);
    assert.equal(sw.fetch(`${ENGINE}engine.wasm`), null);
  }
});

test('the media and download parts leave the engine files to the worker of the site', () => {
  const sw = worker("importScripts('media-sw.js', 'download-sw.js')", SAFARI);
  for (const file of ENGINE_FILES) assert.equal(sw.fetch(ENGINE + file), null, file);
});

test("the site's own listener wins over the cache part", async () => {
  const sw = worker(
    `importScripts('media-sw.js', 'download-sw.js');
    addEventListener('fetch', (event) => {
      if (event.request.url.endsWith('.wasm')) event.respondWith(new Response('own'));
    });
    importScripts('cache-sw.js');`,
    SAFARI,
  );
  assert.equal(await (await sw.fetch(`${ENGINE}engine.wasm`)).text(), 'own');
  assert.equal(await (await sw.fetch(`${ENGINE}engine.data`)).text(), 'file');
});
