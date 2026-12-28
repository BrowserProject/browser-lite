// Placed before the generated Emscripten code (--pre-js). Runs on the main
// thread AND in every worker. The host sets the Module hooks listed in
// engine/abi.json (onEngineReady, onEngineEvent, onEngineFrame, ...).
if (typeof Module === 'undefined')
  var Module = {};

// abiVersion of engine/abi.json: the host refuses an engine of another contract
Module.blAbiVersion = 63;

// The host is WebKit: Safari, on iPhone and iPad every browser
var blWebKitHost =
  typeof navigator !== 'undefined' &&
  /AppleWebKit/.test(navigator.userAgent) &&
  !/Chrom/.test(navigator.userAgent);

// A thread that traps or aborts ends the engine. The error event the main
// thread gets from a worker has only the message, so the worker writes the
// error with its stack (WebAssembly frames with function names when the name
// section is there, else wasm-function[index]:offset) into engine memory
// before the error leaves it. The host reads it with Module.blCrashReason()
// once the error arrives (bl__crash_reason in engine/src/Exports.cpp: capacity
// in bytes, then UTF-8 text).
if (ENVIRONMENT_IS_PTHREAD) {
  if (typeof self !== 'undefined') {
    Error.stackTraceLimit = 32;
    self.addEventListener('error', (event) => {
      const error = event.error;
      // Not an error: a thread went back to its event loop (engine/src/ThreadStop.cpp)
      if (error === 'unwind')
        return event.preventDefault();
      // Name and message, then the stack: only V8 starts the stack with both
      const head = String(error ?? event.message);
      const stack = (error && error.stack) || '';
      const text = stack.startsWith(head) ? stack : stack ? `${head}\n${stack}` : head;
      try {
        const reason = Module._bl__crash_reason() >>> 0;
        stringToUTF8(text, reason + 4, new DataView(wasmMemory.buffer).getUint32(reason, true));
      } catch {
        // Not loaded yet: the host keeps the message of the error
      }
    });
  }
} else {
  Module.blCrashReason = () => {
    try {
      return UTF8ToString((Module._bl__crash_reason() >>> 0) + 4);
    } catch {
      return '';
    }
  };
}

// malloc for the JS hosts: without ABORTING_MALLOC _malloc returns 0 when
// memory is full, the write would then go to the start of the WASM memory
Module.blAlloc = (size) => {
  const ptr = Module._malloc(Math.max(size, 1));
  if (!ptr)
    throw new RangeError('Out of memory');
  return ptr;
};

// The engine memory for the JS hosts. Module.HEAPU8 is the view from when the main thread last
// ran engine JS: after another thread grew the memory it ends at the old size, and a frame
// written above that end threw "offset is out of bounds". Emscripten turns this HEAPU8 into a
// check that renews the views first (growMemViews), like every access inside the module.
Module.blHeap = () => HEAPU8;

// ImageData cannot point into shared memory. putImageData copies synchronously,
// so all views on this thread can share the last upload until painting stops.
let blFrameImage = null;
let blFrameTimer;
function blReleaseFrame() {
  blFrameImage = null;
}
Module.blPutFrame = (context, pixels, width, height, x, y, w, h) => {
  const canvas = context.canvas;
  if (canvas.width !== width || canvas.height !== height) {
    if (canvas.width !== width)
      canvas.width = width;
    if (canvas.height !== height)
      canvas.height = height;
    x = y = 0;
    w = width;
    h = height;
  }
  if (w <= 0 || h <= 0)
    return;
  if (!blFrameImage || blFrameImage.width !== w || blFrameImage.height !== h)
    blFrameImage = new ImageData(w, h);
  clearTimeout(blFrameTimer);
  blFrameTimer = setTimeout(blReleaseFrame, 500);
  const heap = HEAPU8;
  const data = blFrameImage.data;
  let start = (pixels >>> 0) + (y * width + x) * 4;
  if (w === width)
    data.set(heap.subarray(start, start + data.length));
  else {
    for (let row = 0; row < h; row++) {
      data.set(heap.subarray(start, start + w * 4), row * w * 4);
      start += width * 4;
    }
  }
  context.putImageData(blFrameImage, x, y);
};

// Frames are painted directly in the engine worker: the host hands the canvas
// of every view to the worker of the presenting thread with
// transferControlToOffscreen. The engine then paints into it itself
// (engine/src/Host.cpp), the main thread copies no pixels and does not wait
// for the compositor. The Emscripten worker ignores messages without "cmd".
if (ENVIRONMENT_IS_PTHREAD) {
  Module.blCanvases = new Map();
  // Empties a canvas and lets go of its last frame. One of a bitmaprenderer context gets a transparent
  // bitmap of the canvas's own size: after transferFromImageBitmap(null) Safari 18 reads the canvas
  // back empty but keeps showing its last frame on screen, and Samsung Internet replaces only the
  // pixels a new bitmap covers (damage tiles, DamageTiles.h).
  let blankCanvas = null;
  Module.blEmptyCanvas = ({ canvas, ctx, bitmapContext }) => {
    const { width, height } = canvas;
    if (ctx)
      return ctx.clearRect(0, 0, width, height);
    if (!bitmapContext)
      return;
    if (!blankCanvas) {
      blankCanvas = new OffscreenCanvas(width, height);
      blankCanvas.getContext('2d');
    } else if (blankCanvas.width !== width || blankCanvas.height !== height) {
      blankCanvas.width = width;
      blankCanvas.height = height;
    }
    // A new transparent bitmap each time: the transfer takes it
    bitmapContext.transferFromImageBitmap(blankCanvas.transferToImageBitmap());
  };
  // Shows the finished frame of the WebGL canvas: the `whole` frame of a view, or that of a damage
  // tile or host layer. The bitmap goes into the canvas as it is, and the canvas takes its size.
  // Not for tiles and layers in WebKit, which has two problems with that:
  // - It shows a bitmap at once, but the page main thread has to lay the canvas out in its new size:
  //   until then a frame of another size (tiles share one, GpuRaster.h) is squeezed or stretched. So
  //   they keep their size, and the frame is drawn into them.
  // - It copies a bitmap later than transferToImageBitmap() returns, from one of the three buffers the
  //   WebGL canvas draws into in turn, and by then the third next frame may be in it: a damage tile
  //   then showed the picture of another place and kept it. Reading a pixel makes the copy at once,
  //   but waits for the GPU, so a whole frame is only read once the frame of another canvas goes into
  //   the same buffers: until then a late copy shows a newer frame of the same view. Another size
  //   gives new buffers.
  const drawFrame = (target, image) => {
    if (!target.ctx) {
      target.ctx = target.canvas.getContext('2d');
      target.ctx.globalCompositeOperation = 'copy';
    }
    target.ctx.drawImage(image, 0, 0);
    target.ctx.getImageData(0, 0, 1, 1);
    image.close();
  };
  let reader = null;
  let lastWhole = null;
  const readLastWhole = (canvas, { width, height }) => {
    if (!lastWhole || lastWhole === canvas || lastWhole.width !== width || lastWhole.height !== height)
      return;
    reader ??= new OffscreenCanvas(1, 1).getContext('2d');
    reader.drawImage(lastWhole, 0, 0);
    reader.getImageData(0, 0, 1, 1);
  };
  // false: a view that paints on the CPU has another context
  Module.blShowFrame = (target, whole) => {
    const { canvas } = target;
    const draws = blWebKitHost && !whole;
    if (!draws) {
      target.bitmapContext ??= canvas.getContext('bitmaprenderer');
      if (!target.bitmapContext)
        return false;
    }
    const image = Module.blGpuCanvas.transferToImageBitmap();
    if (blWebKitHost) {
      readLastWhole(canvas, image);
      lastWhole = whole ? canvas : null;
    }
    if (draws) {
      drawFrame(target, image);
      return true;
    }
    if (canvas.width !== image.width || canvas.height !== image.height) {
      canvas.width = image.width;
      canvas.height = image.height;
    }
    target.bitmapContext.transferFromImageBitmap(image);
    return true;
  };
  // Lets go of a canvas that shows nothing of the engine any more: its last frame has 1x1 pixels. The
  // frame before stays in this worker and in the GPU process until the canvas is garbage collected,
  // and this mostly idle worker rarely collects (about 15 MB per closed view of 1000x700 pixels).
  Module.blReleaseCanvas = (target) => {
    target.canvas.width = 1;
    target.canvas.height = 1;
    // Clearing an empty canvas may send no frame, and a colored one covers a tile until it is gone
    if (target.ctx)
      target.ctx.putImageData(new ImageData(1, 1), 0, 0);
    else
      Module.blEmptyCanvas(target);
  };
  // node (engine tests) has no self and no OffscreenCanvas
  if (typeof self !== 'undefined')
    self.addEventListener('message', (event) => {
      const data = event.data;
      // The canvas of a damage tile (engine/src/DamageTiles.h), only for its current size
      if (data && data.blTile) {
        const target = Module.blCanvases.get(data.viewId);
        const tiles = target && target.tiles;
        if (tiles && tiles.size === data.size)
          tiles.canvases.set(data.key, { canvas: data.blTile });
        return;
      }
      // The canvas of a host layer (engine/src/HostLayers.h), only while the engine wants it
      if (data && data.blLayer) {
        const target = Module.blCanvases.get(data.viewId);
        const layers = target && target.layers;
        if (layers && layers.wanted.has(data.key))
          layers.canvases.set(data.key, { canvas: data.blLayer });
        return;
      }
      if (!data || !data.blCanvas)
        return;
      // The first frame creates the context: 2d (CPU) or bitmaprenderer (GPU)
      Module.blCanvases.set(data.viewId, { canvas: data.blCanvas });
      Module._bl__canvas_attached(data.viewId);
    });
} else {
  // Worker of the engine thread (null while the engine is not running)
  Module.blEngineWorker = () => {
    const thread = Module._bl__engine_thread();
    return thread ? PThread.pthreads[thread] || null : null;
  };
  // Worker that receives the canvases of the views: the compositor thread
  // (engine/src/Compositor.h), without it the engine thread
  Module.blPresenterWorker = () => {
    const thread = Module._bl__presenter_thread();
    return thread ? PThread.pthreads[thread] || null : null;
  };
  // Stops all engine threads so the host can drop the module. The module is
  // unusable afterwards. The main thread waits for messages of its threads
  // with Atomics.waitAsync (once the module is instantiated); Firefox roots a
  // pending wait until it is notified, and with it the page and its engine
  // after the page is left (#291). ABORT keeps the woken mailbox check
  // (checkMailbox) from waiting again.
  // The threads leave their waits first: Safari does not end a worker inside one, and it kept
  // the engine memory (engine/src/ThreadStop.cpp).
  // The ended workers keep Emscripten's handlers, closures of this module that
  // hold its memory: without them the memory goes with the next garbage
  // collection, also while the host still holds a worker (the canvases of its
  // views belong to one) or the page waits in the back-forward cache.
  // There Safari also keeps every callback that still waits (Atomics.waitAsync, timers) until the
  // page comes back or goes, and each is a closure of this module: so its variables let go of the
  // memory, the code and the instances, about 400 MB in Safari. Safari has to be brought to collect
  // them (thread-garbage.js): in a microtask, as no timer runs in a page that was left, and with a
  // timer for a page that goes on, where the code that ended the engine still holds a part of it.
  Module.blShutdown = () => {
    Module.blTransport = null;
    if (typeof blSockets !== 'undefined')
      blSockets.closeAll();
    const workers = [...PThread.unusedWorkers, ...Object.values(PThread.pthreads)];
    // Not before the module is instantiated: then no thread runs
    if (typeof _pthread_self === 'function')
      Module._bl__stop_threads();
    PThread.terminateAllThreads();
    for (const worker of workers) {
      worker.onmessage = null;
      worker.onerror = null;
    }
    ABORT = true;
    if (typeof _pthread_self === 'function')
      PThread.clearMailboxAwait(_pthread_self());
    releaseWasm();
    if (blWebKitHost) {
      queueMicrotask(blCollectEngine);
      setTimeout(blCollectEngine);
    }
  };

  // What a late callback still calls does nothing
  const releaseWasm = () => {
    assignWasmExports(new Proxy({}, { get: () => () => 0 }));
    wasmExports = wasmModule = wasmTable = null;
    wasmTableMirror = [];
    wasmImports = {};
    PThread.tlsInitFunctions = [];
    blDeferred.modules = [];
    blDeferred.instances = [];
    wasmMemory = { buffer: new ArrayBuffer(0) };
    updateMemoryViews();
  };
}

// Host files (upload, drop, paste) into the engine file system: the engine
// thread reads them itself in chunks (FileReaderSync) and writes them with
// bl__write_file, so a whole file is never in WASM memory. The engine keeps
// working between the chunks.
// Module.blWriteFiles([{ file, path }]) resolves to true (written) or false per file.
const BL_FILE_CHUNK = 4 << 20;
if (ENVIRONMENT_IS_PTHREAD) {
  const writeFiles = async (id, files) => {
    const written = [];
    const buffer = Module._malloc(BL_FILE_CHUNK);
    for (const { file, path } of files) {
      const name = stringToNewUTF8(path);
      let ok = !!buffer && !!name;
      try {
        const reader = new FileReaderSync();
        for (let offset = 0; ok && (offset < file.size || !offset); offset += BL_FILE_CHUNK) {
          const bytes = new Uint8Array(reader.readAsArrayBuffer(file.slice(offset, offset + BL_FILE_CHUNK)));
          new Uint8Array(wasmMemory.buffer, buffer, bytes.length).set(bytes);
          ok = !!Module._bl__write_file(name, buffer, bytes.length, offset);
          await new Promise((resolve) => setTimeout(resolve));
        }
      } catch (error) {
        ok = false; // file gone meanwhile or not readable
      }
      Module._free(name);
      written.push(ok);
    }
    Module._free(buffer);
    self.postMessage({ blFilesWritten: id, written });
  };
  if (typeof self !== 'undefined')
    self.addEventListener('message', (event) => {
      if (event.data && event.data.blWriteFiles)
        writeFiles(event.data.blWriteFiles, event.data.files);
    });
} else {
  let fileWrites = 0;
  Module.blWriteFiles = (files) => new Promise((resolve) => {
    const worker = Module.blEngineWorker();
    if (!worker)
      return resolve(files.map(() => false));
    const id = ++fileWrites;
    const listener = (event) => {
      if (!event.data || event.data.blFilesWritten !== id)
        return;
      worker.removeEventListener('message', listener);
      resolve(event.data.written);
    };
    worker.addEventListener('message', listener);
    worker.postMessage({ blWriteFiles: id, files });
  });
}

// Storage namespace of this engine (BL_STORAGE_NAMESPACE): prefix of the Cache
// API names of the HTTP cache. Read from the engine once main()
// loaded the configuration. The export is a dependency of wasmfs-opfs.js and as
// such only a local of the module, not a Module field.
function blStorageNamespace() {
  return UTF8ToString(_bl__storage_namespace());
}
