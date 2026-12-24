// Deferred engine code (#238, tools/split-engine.mjs). The trampolines of a split engine.wasm
// call the import bl_load_deferred(chunk) (engine/src/main.cpp) for a function of chunk
// engine.deferred-<chunk>.wasm that the calling thread has not instantiated yet, and call the
// function after it returns.
//
// The host compiles the chunks after the start and hands each to Module.blSetDeferred: the main
// thread instantiates them right away, every worker gets the modules and instantiates a chunk at
// its first call into it. A thread that needs a chunk before it arrived reads it synchronously
// (from the HTTP cache once the host's download is through) and compiles it, as node always does;
// chunks stay below the 8 MB up to which Chrome compiles synchronously on the page main thread.
// A thread in a long task and one that lends its stack (lent-stacks.js) get no messages, so they
// read chunks the host handed out long before.
//
// In Safari the page main thread reads for such a thread, which waits for the shared bytes: a
// synchronous request of a worker takes a second longer there once a timer of the browser in that
// worker, like the one of its garbage collection, is due for more than a second
// (WorkerDedicatedRunLoop::runInMode of WebKit then runs the timers for a whole second). Its own
// request is left for when the main thread could not read the chunk.

var blDeferred = { modules: [], instances: [] };

// A thread that reads a chunk itself waits for it (the compositor and the scrolling thread then
// show no new frame): long reads are logged. Without calls into the engine here, they could need
// a chunk themselves.
const BL_CHUNK_READ_TIMEOUT_MS = 30000;
const BL_SLOW_CHUNK_READ_MS = 1000;
// The bytes a thread shares with the page main thread for a chunk: the state, then the chunk
const BL_CHUNK_STATE = { WAITING: 0, READ: 1, FAILED: 2 };
const BL_CHUNK_START = 4;
const BL_CHUNK_MAX_BYTES = 8 << 20;
// Safari ends a worker only between its waits
const BL_CHUNK_WAIT_MS = 200;

// Chrome can abort a synchronous request, for example while another request for the same file
// runs: a few tries
function blRetry(read) {
  for (let attempt = 1; ; attempt++) {
    try {
      return read();
    } catch (error) {
      if (attempt === 4) throw error;
      const until = performance.now() + 100 * attempt;
      if (ENVIRONMENT_IS_PTHREAD) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
      else while (performance.now() < until);
    }
  }
}

function blReadChunk(chunk) {
  if (ENVIRONMENT_IS_PTHREAD && !ENVIRONMENT_IS_NODE && blWebKitHost) {
    const bytes = blReadChunkOnMainThread(chunk);
    if (bytes) return bytes;
  }
  return blRetry(() => blReadChunkOnce(chunk));
}

// Null when the main thread could not read it
function blReadChunkOnMainThread(chunk) {
  const shared = new SharedArrayBuffer(BL_CHUNK_START, {
    maxByteLength: BL_CHUNK_START + BL_CHUNK_MAX_BYTES,
  });
  const state = new Int32Array(shared, 0, 1);
  self.postMessage({ blReadChunk: chunk, shared });
  const end = performance.now() + BL_CHUNK_READ_TIMEOUT_MS;
  while (Atomics.load(state, 0) === BL_CHUNK_STATE.WAITING && performance.now() < end)
    Atomics.wait(state, 0, BL_CHUNK_STATE.WAITING, BL_CHUNK_WAIT_MS);
  if (Atomics.load(state, 0) !== BL_CHUNK_STATE.READ) return null;
  // WebAssembly compiles no shared memory: a copy
  const bytes = new Uint8Array(shared, BL_CHUNK_START).slice();
  return blIsModule(bytes) ? bytes : null;
}

// A server can answer with an error page and status 200
const blIsModule = (bytes) =>
  bytes.length >= 8 && [0, 0x61, 0x73, 0x6d].every((byte, index) => bytes[index] === byte);

// Throws (a try of blRetry) for anything but a WebAssembly module: Emscripten's readBinary in a
// worker passes an error page or an empty answer on (Firefox: "CompileError ... magic number")
function blReadChunkOnce(chunk) {
  const url = locateFile(`engine.deferred-${chunk}.wasm`);
  let bytes;
  if (ENVIRONMENT_IS_NODE) bytes = readBinary(url);
  else if (ENVIRONMENT_IS_PTHREAD) {
    const request = new XMLHttpRequest();
    request.open('GET', url, false);
    request.responseType = 'arraybuffer';
    // A request that never ends would stop the thread for good (allowed in workers); blRetry tries
    // again
    request.timeout = BL_CHUNK_READ_TIMEOUT_MS;
    blSendSync(request);
    if (request.status !== 200) throw new Error(`${url}: HTTP ${request.status}`);
    bytes = new Uint8Array(request.response);
  } else {
    // On the page main thread a synchronous request cannot ask for an ArrayBuffer
    const request = new XMLHttpRequest();
    request.open('GET', url, false);
    request.overrideMimeType('text/plain; charset=x-user-defined');
    request.send();
    if (request.status !== 200) throw new Error(`${url}: HTTP ${request.status}`);
    const text = request.responseText;
    bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  }
  if (!blIsModule(bytes))
    throw new Error(`${url}: no WebAssembly module (${bytes.length} bytes)`);
  return bytes;
}

/** The compiled chunk, read now when it has not arrived. */
function blDeferredModule(chunk) {
  if (!blDeferred.modules[chunk]) {
    const start = performance.now();
    blDeferred.modules[chunk] = new WebAssembly.Module(blReadChunk(chunk));
    const ms = Math.round(performance.now() - start);
    if (ms > BL_SLOW_CHUNK_READ_MS)
      err(`[deferred] ${ENVIRONMENT_IS_PTHREAD ? 'a thread' : 'the main thread'} waited ${ms} ms for chunk ${chunk}`);
  }
  return blDeferred.modules[chunk];
}

function blLoadDeferred(chunk) {
  blDeferred.instances[chunk] ??= new WebAssembly.Instance(blDeferredModule(chunk), {
    bl_primary: wasmExports,
  });
}

// Whether a call into deferred code waits for no request in this thread: it has the modules of all
// chunks (engine.wasm holds their number); node reads them from the disk
function blDeferredArrived() {
  if (ENVIRONMENT_IS_NODE) return true;
  const [section] = WebAssembly.Module.customSections(wasmModule, 'bl.deferred');
  const count = section ? Number(new TextDecoder().decode(section)) : 0;
  for (let chunk = 0; chunk < count; chunk++) if (!blDeferred.modules[chunk]) return false;
  return true;
}

if (ENVIRONMENT_IS_PTHREAD) {
  // The Emscripten worker ignores messages without "cmd"; node has no self
  if (typeof self !== 'undefined')
    self.addEventListener('message', (event) => {
      const chunk = event.data?.blDeferredChunk;
      if (chunk !== undefined) blDeferred.modules[chunk] ??= event.data.module;
    });
} else {
  // The chunks threads wait for, each with the memory they share: one request for all of them
  const waiting = new Map();
  const answer = (chunk, bytes) => {
    const threads = waiting.get(chunk);
    waiting.delete(chunk);
    for (const shared of threads) {
      let result = BL_CHUNK_STATE.FAILED;
      try {
        if (bytes) {
          shared.grow(BL_CHUNK_START + bytes.byteLength);
          new Uint8Array(shared, BL_CHUNK_START).set(new Uint8Array(bytes));
          result = BL_CHUNK_STATE.READ;
        }
      } catch {
        // No growable shared memory (Safari before 16.4): the thread reads the chunk itself
      }
      const state = new Int32Array(shared, 0, 1);
      Atomics.store(state, 0, result);
      Atomics.notify(state, 0);
    }
  };
  const readFor = ({ data }) => {
    const chunk = data?.blReadChunk;
    if (chunk === undefined || ABORT) return;
    const threads = waiting.get(chunk);
    if (threads) {
      threads.push(data.shared);
      return;
    }
    waiting.set(chunk, [data.shared]);
    fetch(locateFile(`engine.deferred-${chunk}.wasm`), {
      priority: 'high',
      signal: AbortSignal.timeout(BL_CHUNK_READ_TIMEOUT_MS),
    })
      .then((response) => (response.ok ? response.arrayBuffer() : null))
      .catch(() => null)
      .then((bytes) => answer(chunk, bytes));
  };
  // After Emscripten created the pool
  if (blWebKitHost)
    Module.preInit = [Module.preInit ?? []].flat().concat(() => {
      for (const worker of PThread.unusedWorkers) worker.addEventListener('message', readFor);
      const allocate = PThread.allocateUnusedWorker;
      PThread.allocateUnusedWorker = () => {
        const worker = allocate();
        worker.addEventListener('message', readFor);
        return worker;
      };
    });

  const send = (worker, chunk) =>
    worker.postMessage({ blDeferredChunk: chunk, module: blDeferred.modules[chunk] });
  let workersPatched = false;
  Module.blSetDeferred = (chunk, module) => {
    blDeferred.modules[chunk] = module;
    for (const worker of PThread.unusedWorkers) send(worker, chunk);
    for (const worker of Object.values(PThread.pthreads)) send(worker, chunk);
    // Workers loaded later get the chunks right after engine.wasm
    if (!workersPatched) {
      workersPatched = true;
      const load = PThread.loadWasmModuleToWorker;
      PThread.loadWasmModuleToWorker = (worker) => {
        const loaded = load(worker);
        blDeferred.modules.forEach((_, index) => send(worker, index));
        return loaded;
      };
    }
    // Not an async function: as one it kept a chunk's module after the end of the engine in WebKit
    // and Firefox (tests/core/engine-release-test.mjs)
    return WebAssembly.instantiate(module, { bl_primary: wasmExports }).then((instance) => {
      // The engine may have ended meanwhile: the instance would keep its memory and code
      if (!ABORT) blDeferred.instances[chunk] ??= instance;
    });
  };
}
