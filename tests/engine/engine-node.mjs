// Starts the engine in node with one view and an HTML page, through the same
// contract as a host (engine/abi.json). For render.mjs, gc-test.mjs, error-page-test.mjs and
// jit-warmup-test.mjs.
//
// Environment: JSC_* (JSC options, e.g. JSC_useLLIntICs=false) and BL_* (engine
// switches, e.g. BL_DEBUG=1) go into the environment of the engine. Without
// BL_FEATURES the engine enables all features.
import { createRequire } from 'node:module';
import path from 'node:path';

/** engine.js from an engine folder or the path of engine.js itself (default build/webcore/bin). */
export function enginePath(arg) {
  const target = path.resolve(
    arg || path.join(import.meta.dirname, '..', '..', 'build', 'webcore', 'bin'),
  );
  return target.endsWith('.js') ? target : path.join(target, 'engine.js');
}

// onConsole(message): console of the page. onLoad({ engine, viewId }): page loaded.
// onFrame({ engine, viewId, ptr, width, height }): finished frame (RGBA in engine
// memory); without onFrame every frame is reported as presented right away.
// onEvent({ engine, viewId, type, payload }): every engine event. onPrint(text): stdout of the
// engine. onPrintErr(text): its stderr (the JIT's log with BL_JIT=2). Without html the view loads
// url like an address typed by the user (bl_load_url).
// hostWaits: the host waits for the page from the start (bl_host_wait_address), so the script
// watchdog stops a script that runs longer than BL_SCRIPT_TIMEOUT. onDialog({ engine, dialogId,
// type, message }): a dialog of the page, which it answers with bl_dialog_answer (by default
// OK at once).
export async function runEngine({
  enginePath,
  html,
  url,
  width,
  height,
  onConsole = () => {},
  onLoad = () => {},
  onFrame = null,
  onEvent = () => {},
  onPrint = () => {},
  onPrintErr = () => {},
  hostWaits = false,
  onDialog = ({ engine, dialogId }) => engine._bl_dialog_answer(dialogId, 0, 0),
}) {
  const createEngine = createRequire(import.meta.url)(path.resolve(enginePath));
  // Emscripten (MODULARIZE) uses exactly this object as Module, so the exports
  // (_bl_...) are available on it in the callbacks already.
  const engine = {
    // engine.wasm and engine.data are next to engine.js
    locateFile: (file) => path.join(path.dirname(path.resolve(enginePath)), file),
    preRun: [
      (module) => {
        // Not next to what a test looks at (warm-up-test.mjs turns it on)
        module.ENV.BL_WARM_UP = '0';
        for (const [key, value] of Object.entries(process.env)) {
          if (key.startsWith('JSC_') || key.startsWith('BL_')) module.ENV[key] = value;
        }
      },
    ],
    onEngineReady() {
      console.log('Engine ready');
      if (hostWaits) {
        const heap = new Int32Array(engine.HEAPU8.buffer);
        Atomics.store(heap, engine._bl_host_wait_address() >> 2, 1);
      }
      engine._bl_create_view(1, width, height, 1);
      if (html === undefined) engine._bl_load_url(1, engine.stringToNewUTF8(url));
      else engine._bl_load_html(1, engine.stringToNewUTF8(html), engine.stringToNewUTF8(url));
    },
    onEngineEvent(viewId, type, payload) {
      onEvent({ engine, viewId, type, payload });
      if (type === 'console') {
        const { message } = JSON.parse(payload);
        console.log('[page]', message);
        onConsole(message);
      } else if (type === 'load') {
        onLoad({ engine, viewId });
      } else if (type === 'error') {
        console.error('[error]', payload);
      }
    },
    // node has no requestAnimationFrame
    onEngineNeedsFrame(viewId) {
      setTimeout(() => engine._bl_frame(viewId), 16);
    },
    onEngineFrame(viewId, ptr, frameWidth, frameHeight) {
      if (onFrame) onFrame({ engine, viewId, ptr, width: frameWidth, height: frameHeight });
      else engine._bl_frame_presented(viewId);
    },
    engineDialog(dialogId, viewId, type, origin, message) {
      console.log('[dialog]', type, origin, message);
      onDialog({ engine, dialogId, type, message });
    },
    print: (text) => {
      console.log(text);
      onPrint(text);
    },
    printErr: (text) => {
      console.error(text);
      onPrintErr(text);
    },
  };
  await createEngine(engine);
  return engine;
}
