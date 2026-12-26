// When the compositor makes its next frame, in its worker (engine/src/LayerTreeHostWasm.cpp): at once
// when the view had none since the last display frame, else at the next one. So the browser shows a
// rendering update at the next display frame after it, and the engine thread, which waits for the
// compositor's answer, starts the next update without waiting for a display frame first: a page whose
// updates take a little longer than one display frame no longer shows only every second.
var blCompositorFrames = (() => {
  // Views with a frame since the last display frame
  const shown = new Set();
  // The frames of views that wait for their tiles
  const waiting = new Map();
  // Frames for the next task. Requests come from calls of other threads, which this one also takes while
  // a frame waits for a lock: a frame made inside another one waited for that lock forever.
  const next = [];
  let tasks = null;
  const soon = (run) => {
    if (!tasks) {
      tasks = new MessageChannel();
      tasks.port1.onmessage = () => next.shift()();
    }
    next.push(run);
    tasks.port2.postMessage(0);
  };
  let ticking = false;
  const displayFrame = () => {
    ticking = false;
    shown.clear();
  };
  return {
    // awaited: the WebGL frame that has to arrive first (webgl-frames.js), 0 for none, -1 for the
    // tiles of the view (tilesPainted)
    request: (scene, awaited) => {
      let done = false;
      const run = (late) => {
        if (done) return;
        done = true;
        waiting.delete(scene);
        // It only found something to wait for
        if (!Module._bl__compositor_frame(scene, late) || blWebKitHost) return;
        shown.add(scene);
        if (ticking || typeof requestAnimationFrame !== 'function') return;
        ticking = true;
        requestAnimationFrame(displayFrame);
      };
      if (typeof requestAnimationFrame !== 'function') {
        setTimeout(() => run(0), 16);
        return;
      }
      const now = () => soon(() => run(0));
      if (awaited < 0) waiting.set(scene, now);
      if (awaited > 0) Module.blFrames.whenArrived(awaited, now);
      // Not measured in WebKit hosts, which copy the picture of a canvas late (blShowFrame)
      else if (!awaited && !blWebKitHost && !shown.has(scene)) now();
      else requestAnimationFrame(() => run(0));
      // No animation frame comes: a timer brings it (logged once, bl__compositor_frame)
      setTimeout(() => run(1), 500);
    },
    // The last tile the view waited for is painted
    tilesPainted: (scene) => {
      if (!blWebKitHost && !shown.has(scene)) waiting.get(scene)?.();
    },
  };
})();
