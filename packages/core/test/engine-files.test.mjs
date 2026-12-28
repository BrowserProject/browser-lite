// Early loading of the engine files (engine.ts): every file is requested once and at once, before
// the start waits for anything, and Emscripten gets them through instantiateWasm and
// getPreloadedPackage instead of requesting them again.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  loadDeferredCode,
  loadEngineFactory,
  loadEngineFiles,
  provideEngineFiles,
} from '../dist/engine.js';
import { BrowserLiteError } from '../dist/index.js';

// Smallest module: one exported function f
const WASM = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 0x66, 0, 0, 0x0a, 4,
  1, 2, 0, 0x0b,
]);
const DATA = new Uint8Array([1, 2, 3]);

/**
 * fetch and the script element of engine.js, recording every request. `failures`: per file name
 * what its first requests get instead, an HTTP status or 'offline' (`fetch` rejects) or 'broken'
 * (the body breaks off).
 */
function fakeHost({
  wasmType = 'application/wasm',
  status = 200,
  manifest = null,
  failures = {},
} = {}) {
  const requests = [];
  const failure = (url) => failures[String(url).split('/').at(-1)]?.shift();
  globalThis.fetch = async (url, init) => {
    requests.push([String(url), init?.credentials]);
    const fails = failure(url);
    if (fails === 'offline') throw new TypeError('Failed to fetch');
    if (fails === 'broken')
      return new Response(
        new ReadableStream({
          start(body) {
            body.enqueue(new Uint8Array([0]));
            body.error(new TypeError('network error'));
          },
        }),
        { headers: { 'Content-Type': wasmType } },
      );
    if (fails || status !== 200) return new Response('', { status: fails ?? status });
    if (String(url).endsWith('manifest.json'))
      return manifest ? Response.json(manifest) : new Response('', { status: 404 });
    return String(url).endsWith('.wasm')
      ? new Response(WASM, { headers: { 'Content-Type': wasmType } })
      : new Response(DATA);
  };
  globalThis.document = {
    createElement: () => ({ remove() {} }),
    head: {
      append(script) {
        requests.push([script.src, 'script']);
        const failed = status !== 200 || failure(script.src);
        globalThis.createBrowserLiteEngine = async (module) => module;
        queueMicrotask(() => (failed ? script.onerror() : script.onload()));
      },
    },
  };
  return requests;
}

let site = 0;
const base = () => `https://site.example/engine-${++site}/`;

test('every engine file is requested once, before the start waits', async () => {
  const requests = fakeHost();
  const url = base();
  const files = loadEngineFiles(url);
  assert.deepEqual(requests.map(([name]) => name).sort(), [
    `${url}engine.data`,
    `${url}engine.js`,
    `${url}engine.wasm`,
  ]);
  assert.ok(requests.every(([, mode]) => mode === 'same-origin' || mode === 'script'));
  assert.equal(typeof (await files.factory), 'function');
  assert.ok((await files.wasm) instanceof WebAssembly.Module);
  assert.deepEqual(new Uint8Array(await files.data), DATA);
  assert.equal(requests.length, 3);
});

test('an empty engine.js cannot reuse another release on upgrade or rollback', async () => {
  const old = `${base()}engine.js`;
  const next = `${base()}engine.js`;
  fakeHost();
  const first = await loadEngineFactory(old);
  globalThis.document.head.append = (script) => script.onload();
  await assert.rejects(loadEngineFactory(next), { code: 'engine-load-failed' });
  assert.equal(await loadEngineFactory(old), first);
  fakeHost();
  assert.notEqual(await loadEngineFactory(next), first);
});

test('engine.wasm without application/wasm compiles after the download', async () => {
  const requests = fakeHost({ wasmType: 'application/octet-stream' });
  const files = loadEngineFiles(base());
  assert.ok((await files.wasm) instanceof WebAssembly.Module);
  assert.equal(requests.filter(([name]) => name.endsWith('engine.wasm')).length, 1);
});

test('a missing file fails with engine-missing at once', async () => {
  const requests = fakeHost({ status: 404 });
  const files = loadEngineFiles(base());
  for (const file of ['data', 'wasm', 'factory'])
    await assert.rejects(files[file], (error) => {
      assert.ok(error instanceof BrowserLiteError);
      assert.equal(error.code, 'engine-missing', file);
      return true;
    });
  // engine.js: the element does not tell why it failed, a request does
  assert.equal(requests.length, 4);
});

test('a refused file fails with engine-load-failed at once', async () => {
  const requests = fakeHost({ failures: { 'engine.wasm': [403] } });
  const files = loadEngineFiles(base());
  await assert.rejects(files.wasm, (error) => error.code === 'engine-load-failed');
  assert.equal(requests.filter(([name]) => name.endsWith('engine.wasm')).length, 1);
});

test('downloads that break off are tried again', async () => {
  const failures = {
    'engine.wasm': ['broken', 'offline'],
    'engine.data': [502],
    'engine.js': ['offline', 'offline'],
  };
  const requests = fakeHost({ failures });
  const files = loadEngineFiles(base());
  assert.ok((await files.wasm) instanceof WebAssembly.Module);
  assert.deepEqual(new Uint8Array(await files.data), DATA);
  assert.equal(typeof (await files.factory), 'function');
  assert.equal(requests.filter(([name]) => name.endsWith('engine.wasm')).length, 3);
});

test('a network that stays away ends the tries', async () => {
  const requests = fakeHost({ failures: { 'engine.data': Array(9).fill('offline') } });
  const files = loadEngineFiles(base());
  await assert.rejects(files.data, (error) => error.code === 'engine-load-failed');
  assert.equal(requests.filter(([name]) => name.endsWith('engine.data')).length, 3);
});

test('progress starts over with a file that is loaded again', async () => {
  fakeHost({ failures: { 'engine.wasm': ['broken'] } });
  const events = [];
  const files = loadEngineFiles(base(), (progress) => events.push(progress));
  await Promise.all([files.wasm, files.data]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(events.at(-1).loaded, WASM.length + DATA.length);
});

test('Emscripten takes the files instead of requesting them', async () => {
  fakeHost();
  const files = loadEngineFiles(base());
  const module = {};
  const failures = [];
  provideEngineFiles(module, files.wasm, await files.data, (error) => failures.push(error));
  assert.deepEqual(new Uint8Array(module.getPreloadedPackage('engine.data', 3)), DATA);
  assert.equal(module.getPreloadedPackage('engine.data', 3), null, 'handed over once');
  const received = await new Promise((resolve) =>
    module.instantiateWasm({}, (instance, compiled) => resolve({ instance, compiled })),
  );
  assert.equal(typeof received.instance.exports.f, 'function');
  assert.equal(received.compiled, await files.wasm, 'the workers get the compiled module');
  assert.deepEqual(failures, []);
});

test('a failed instantiation reaches the start', async () => {
  fakeHost();
  const files = loadEngineFiles(base());
  const module = {};
  const failed = new Promise((resolve) =>
    provideEngineFiles(module, Promise.reject(new Error('broken')), new ArrayBuffer(0), resolve),
  );
  module.instantiateWasm({}, () => assert.fail('no instance'));
  assert.equal((await failed).message, 'broken');
  await files.wasm;
});

test('onProgress counts a download and ends with the start phase', async () => {
  const total = WASM.length + DATA.length;
  const manifest = {
    files: { 'engine.wasm': { size: WASM.length }, 'engine.data': { size: DATA.length } },
  };
  const requests = fakeHost({ manifest });
  const events = [];
  const files = loadEngineFiles(base(), (progress) => events.push(progress));
  await Promise.all([files.wasm, files.data]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(requests.some(([name]) => name.endsWith('manifest.json')));
  assert.deepEqual(events.at(-1), { phase: 'start', loaded: total, total });
  assert.ok(events.slice(0, -1).every((event) => event.phase === 'download'));
});

test('onProgress without a manifest reports an unknown total', async () => {
  fakeHost();
  const events = [];
  const files = loadEngineFiles(base(), (progress) => events.push(progress));
  await Promise.all([files.wasm, files.data]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(events.at(-1).phase, 'start');
  assert.equal(events.at(-1).total, 0);
});

// Resource timing of engine.js as the browsers report it
const LOADED = { transferSize: 1200, encodedBodySize: 900 };
const FAILED = { transferSize: 0, encodedBodySize: 0 };
const CACHED = { transferSize: 0, encodedBodySize: 900 };
/** In Safari, answered by the service worker before the cache wrote the file to the disk. */
const CACHED_BY_WORKER = { transferSize: 300, encodedBodySize: 0 };

/** `entries`: the timing of the requests for engine.js so far. */
function fakeTiming(t, entries) {
  t.mock.method(performance, 'getEntriesByName', (name) =>
    name.endsWith('/engine.js') ? entries : [],
  );
}

/** Loads the files of `url` and returns the phases onProgress reported. */
async function phases(url) {
  const events = [];
  const files = loadEngineFiles(url, (progress) => events.push(progress.phase));
  await Promise.allSettled([files.wasm, files.data]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { files, events };
}

test('files from the cache are not counted', async (t) => {
  for (const entry of [CACHED, CACHED_BY_WORKER]) {
    fakeHost();
    fakeTiming(t, [entry]);
    const { files, events } = await phases(base());
    assert.deepEqual(events, ['start']);
    assert.equal(await files.downloaded, false);
  }
});

test('engine.js loaded by a retry counts as downloaded', async (t) => {
  // The element failed, the request loaded it, the second element took it from the cache
  for (const last of [CACHED, CACHED_BY_WORKER]) {
    fakeHost({ failures: { 'engine.js': ['offline'] } });
    fakeTiming(t, [FAILED, LOADED, last]);
    const { files, events } = await phases(base());
    assert.ok(events.includes('download'));
    assert.equal(await files.downloaded, true);
  }
});

test('a start after a failed download counts the bytes again', async (t) => {
  const failures = { 'engine.wasm': [403] };
  fakeHost({ failures });
  fakeTiming(t, [LOADED]);
  const url = base();
  await assert.rejects((await phases(url)).files.wasm);
  const second = await phases(url);
  assert.ok(second.events.includes('download'));
  assert.equal(await second.files.downloaded, true);
  const third = await phases(url);
  assert.deepEqual(third.events, ['start'], 'now the files are in the cache');
  assert.equal(await third.files.downloaded, false);
});

test('a file that failed is counted also when engine.js came from the cache', async (t) => {
  fakeHost({ failures: { 'engine.data': [403] } });
  fakeTiming(t, [CACHED]);
  const url = base();
  await assert.rejects((await phases(url)).files.data);
  assert.ok((await phases(url)).events.includes('download'));
});

test('a start after a cancelled download counts the bytes again', async (t) => {
  fakeHost();
  fakeTiming(t, [LOADED]);
  const url = base();
  const answer = globalThis.fetch;
  const stop = new AbortController();
  globalThis.fetch = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  const files = loadEngineFiles(url, () => {}, stop.signal);
  await files.factory;
  stop.abort();
  await Promise.allSettled([files.wasm, files.data]);
  globalThis.fetch = answer;
  assert.ok((await phases(url)).events.includes('download'));
});

// A split engine.wasm (#238): the smallest module with the custom section bl.deferred, 2 chunks
const SPLIT_WASM = new Uint8Array([
  0,
  0x61,
  0x73,
  0x6d,
  1,
  0,
  0,
  0,
  0,
  13,
  11,
  ...Buffer.from('bl.deferred'),
  0x32,
]);

const split = (downloaded) => ({
  wasm: Promise.resolve(new WebAssembly.Module(SPLIT_WASM)),
  downloaded: Promise.resolve(downloaded),
});

test('a downloaded split engine gets its chunks one after the other at once', async () => {
  const requests = fakeHost();
  const url = base();
  const handed = [];
  const running = Promise.resolve({
    blSetDeferred: async (chunk, module) => handed.push([chunk, module]),
  });
  await loadDeferredCode(url, split(true), running);
  assert.deepEqual(requests, [
    [`${url}engine.deferred-0.wasm`, 'same-origin'],
    [`${url}engine.deferred-1.wasm`, 'same-origin'],
  ]);
  assert.deepEqual(
    handed.map(([chunk]) => chunk),
    [0, 1],
  );
  assert.ok(handed.every(([, module]) => module instanceof WebAssembly.Module));
});

test('a cached split engine loads its chunks only after the delay', async () => {
  const requests = fakeHost();
  const running = Promise.resolve({ blSetDeferred: async () => {} });
  const loading = loadDeferredCode(base(), split(false), running, { delayMs: 100 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(requests.length, 0);
  await loading;
  assert.equal(requests.length, 2);
});

test('an unsplit engine requests no chunks', async () => {
  const requests = fakeHost();
  const running = Promise.resolve({ blSetDeferred: async () => assert.fail('not split') });
  const files = {
    wasm: Promise.resolve(new WebAssembly.Module(WASM)),
    downloaded: Promise.resolve(true),
  };
  await loadDeferredCode(base(), files, running);
  assert.equal(requests.length, 0);
});

test('a server adding a charset still delivers working main and deferred modules', async () => {
  fakeHost({ wasmType: 'application/wasm; charset=utf-8' });
  const files = loadEngineFiles(base());
  assert.ok((await files.wasm) instanceof WebAssembly.Module);
  const received = [];
  const running = Promise.resolve({ blSetDeferred: async (chunk) => received.push(chunk) });
  await loadDeferredCode(base(), split(true), running);
  assert.deepEqual(received, [0, 1]);
});

test('a stopped cached engine cancels the delay and requests no chunks', {
  timeout: 2000,
}, async () => {
  const requests = fakeHost();
  const stop = new AbortController();
  const loading = loadDeferredCode(base(), split(false), Promise.resolve({}), {
    signal: stop.signal,
    delayMs: 30000,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  stop.abort();
  await loading;
  assert.deepEqual(requests, []);
});

test('stopping while a chunk is in transit aborts it and skips the remaining chunks', async () => {
  const stop = new AbortController();
  let requests = 0;
  globalThis.fetch = async (_url, init) => {
    requests++;
    assert.equal(init.signal, stop.signal);
    stop.abort();
    throw init.signal.reason;
  };
  const running = Promise.resolve({ blSetDeferred: async () => assert.fail('engine stopped') });
  await assert.rejects(loadDeferredCode(base(), split(true), running, { signal: stop.signal }), {
    name: 'AbortError',
  });
  assert.equal(requests, 1);
});

test('a compiled chunk waiting for the engine is discarded on shutdown', async () => {
  const requests = fakeHost();
  const stop = new AbortController();
  let start;
  const running = new Promise((resolve) => {
    start = resolve;
  });
  const loading = loadDeferredCode(base(), split(true), running, { signal: stop.signal });
  await new Promise((resolve) => setTimeout(resolve, 0));
  stop.abort();
  start({ blSetDeferred: async () => assert.fail('engine stopped') });
  await loading;
  assert.equal(requests.length, 1);
});

test('a stopped engine never reports late download progress to its replacement', async () => {
  fakeHost();
  const stop = new AbortController();
  const events = [];
  const files = loadEngineFiles(base(), (progress) => events.push(progress), stop.signal);
  stop.abort();
  await Promise.all([files.wasm, files.data]);
  assert.deepEqual(events, []);
});
