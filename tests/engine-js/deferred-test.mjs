// Threads that need a chunk of deferred engine code before it reached them (engine/js/deferred.js):
// in Safari the page main thread reads it for them, with one request for all threads that wait for
// the same chunk, and a thread sends its own request only when the main thread could not. Other
// browsers always send it. The threads are threads of node here, so they really block.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const SAFARI =
  'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/604.1';
const CHROME =
  'Mozilla/5.0 (X11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
// The smallest module
const MODULE = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

const code = ['engine-pre.js', 'overdue-timers.js', 'sync-requests.js', 'deferred.js']
  .map((name) => readFileSync(new URL(`../../engine/js/${name}`, import.meta.url), 'utf8'))
  .join('\n');

function engine(userAgent, pthread, globals) {
  const context = vm.createContext({
    ABORT: false,
    ENVIRONMENT_IS_NODE: false,
    ENVIRONMENT_IS_PTHREAD: pthread,
    AbortSignal,
    WebAssembly,
    SharedArrayBuffer,
    Int32Array,
    Uint8Array,
    navigator: { userAgent },
    performance,
    err() {},
    locateFile: (name) => name,
    ...globals,
  });
  vm.runInContext(code, context);
  return context;
}

if (!isMainThread) {
  const { userAgent, chunk } = workerData;
  let own = 0;
  const self = {
    addEventListener() {},
    postMessage: (message) => parentPort.postMessage(message),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  class XMLHttpRequest {
    open() {}
    send() {
      own++;
      this.status = 200;
      this.response = MODULE.slice().buffer;
    }
  }
  const context = engine(userAgent, true, { self, XMLHttpRequest });
  const module = context.blDeferredModule(chunk);
  parentPort.postMessage({ own, compiled: module instanceof WebAssembly.Module });
} else {
  // The main thread of an engine with a thread per chunk of the list. Its fetch answers as told once
  // all threads wait
  const read = async (userAgent, chunks, respond) => {
    const fetched = [];
    let asked = 0;
    let startAnswers;
    const allAsked = new Promise((resolve) => {
      startAnswers = resolve;
    });
    const PThread = {
      unusedWorkers: [],
      allocateUnusedWorker() {
        const chunk = chunks[PThread.unusedWorkers.length];
        const worker = new Worker(new URL(import.meta.url), { workerData: { userAgent, chunk } });
        // The events of a web worker
        worker.addEventListener = (type, listener) => worker.on(type, (data) => listener({ data }));
        PThread.unusedWorkers.push(worker);
        return worker;
      },
    };
    const context = engine(userAgent, false, {
      PThread,
      fetch: async (url) => {
        fetched.push(url);
        await allAsked;
        return respond();
      },
    });
    for (const run of [context.Module.preInit ?? []].flat()) run();
    const results = await Promise.all(
      chunks.map(() => {
        const worker = PThread.allocateUnusedWorker();
        return new Promise((resolve, reject) => {
          worker.on('message', (data) => {
            if ('blReadChunk' in data && ++asked === chunks.length) startAnswers();
            if ('own' in data) resolve(data);
          });
          worker.on('error', reject);
        });
      }),
    );
    for (const { compiled } of results) assert.equal(compiled, true);
    return { fetched: fetched.sort(), own: results.map(({ own }) => own) };
  };
  const found = (bytes) => () => ({ ok: true, arrayBuffer: async () => bytes.slice().buffer });

  // Three threads that wait together, two of them for the same chunk
  assert.deepEqual(await read(SAFARI, [3, 3, 4], found(MODULE)), {
    fetched: ['engine.deferred-3.wasm', 'engine.deferred-4.wasm'],
    own: [0, 0, 0],
  });
  // The network, the server or an error page with status 200: the thread asks itself
  for (const respond of [
    () => Promise.reject(new Error('offline')),
    () => ({ ok: false }),
    found(new TextEncoder().encode('<!doctype html>')),
  ])
    assert.deepEqual(await read(SAFARI, [3], respond), {
      fetched: ['engine.deferred-3.wasm'],
      own: [1],
    });
  assert.deepEqual(await read(CHROME, [3], found(MODULE)), { fetched: [], own: [1] });
}
