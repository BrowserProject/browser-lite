// Finished frames of the pages' WebGL canvases as ImageBitmaps, from the worker of the engine
// thread to the compositor's (engine/src/WebGLFrames.h). They never touch the engine memory: in a
// browser with a GPU a bitmap is only a reference to a texture there.
//
// blOpenFrameChannel, on the main thread, once both threads run: connects their workers. Only in
// Chromium: Firefox reads a WebGL canvas back for a bitmap, and WebKit copies it late, when a newer
// frame may be in it (blShowFrame in engine-pre.js).
if (!ENVIRONMENT_IS_PTHREAD) {
  Module.blOpenFrameChannel = () => {
    if (!/Chrom/.test(navigator.userAgent)) return;
    const { port1, port2 } = new MessageChannel();
    Module.blPresenterWorker()?.postMessage({ blFramesFrom: port2 }, [port2]);
    Module.blEngineWorker()?.postMessage({ blFramesTo: port1 }, [port1]);
  };
} else if (typeof self !== 'undefined') {
  let to = null;
  // Frames have numbers in the order they are sent, from 1
  let sent = 0;
  let arrived = 0;
  const bitmaps = new Map();
  // Dropped before they arrived
  const dropped = new Set();
  let waiting = [];
  Module.blFrames = {
    canSend: () => to !== null,
    send: (bitmap) => {
      to.postMessage({ frame: ++sent, bitmap }, [bitmap]);
      return sent;
    },
    lastSent: () => sent,
    // Whether this frame and all before it are here
    arrived: (frame) => frame <= arrived,
    whenArrived: (frame, callback) => {
      if (frame <= arrived) callback();
      else waiting.push({ frame, callback });
    },
    take: (frame) => {
      const bitmap = bitmaps.get(frame);
      bitmaps.delete(frame);
      return bitmap;
    },
    drop: (frame) => {
      if (frame > arrived) dropped.add(frame);
      else Module.blFrames.take(frame)?.close();
    },
  };
  self.addEventListener('message', ({ data }) => {
    if (data?.blFramesTo) to = data.blFramesTo;
    if (data?.blFramesFrom)
      data.blFramesFrom.onmessage = ({ data: { frame, bitmap } }) => {
        arrived = frame;
        if (dropped.delete(frame)) bitmap.close();
        else bitmaps.set(frame, bitmap);
        const ready = waiting.filter((entry) => entry.frame <= arrived);
        if (!ready.length) return;
        waiting = waiting.filter((entry) => entry.frame > arrived);
        for (const { callback } of ready) callback();
      };
  });
}
