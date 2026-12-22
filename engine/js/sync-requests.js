// Synchronous requests of the engine threads: a chunk of deferred code (deferred.js) or a lazy
// file (engine/src/LazyFiles.cpp), often in the middle of a layout. Safari runs timers and
// animation frames of the worker while such a request waits (iOS 27), other browsers do not. A
// timer of the page then changed the render tree under the layout, which ended the engine. In
// Safari the calls wait until the request is over.

var blSendSync = (request) => request.send();

// Inside a function: Chromium keeps its own timers, and so does the page main thread
function blHoldTimers() {
  const held = new Map();
  const { setTimeout } = self;
  let waiting = false;
  // One call per task, like the browser: it may start the next request
  const run = () => {
    if (waiting || !held.size) return;
    const [[key, call]] = held;
    held.delete(key);
    if (held.size) setTimeout(run);
    call();
  };
  for (const [set, clear, kind] of [
    ['setTimeout', 'clearTimeout', 'timer'],
    ['setInterval', 'clearInterval', 'timer'],
    ['requestAnimationFrame', 'cancelAnimationFrame', 'frame'],
  ]) {
    const start = self[set];
    const stop = self[clear];
    if (!start) continue;
    self[set] = (callback, ...rest) => {
      const id = start((...args) => {
        if (waiting) held.set(kind + id, () => callback(...args));
        else callback(...args);
      }, ...rest);
      return id;
    };
    self[clear] = (id) => {
      held.delete(kind + id);
      stop(id);
    };
  }
  blSendSync = (request) => {
    waiting = true;
    try {
      request.send();
    } finally {
      waiting = false;
      if (held.size) setTimeout(run);
    }
  };
}

if (
  ENVIRONMENT_IS_PTHREAD &&
  !ENVIRONMENT_IS_NODE &&
  /AppleWebKit/.test(navigator.userAgent) &&
  !/Chrom/.test(navigator.userAgent)
)
  blHoldTimers();
