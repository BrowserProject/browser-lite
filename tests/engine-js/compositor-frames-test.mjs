// When the compositor makes its frames (engine/js/compositor-frames.js): at once when the view had none
// since the last display frame, else at the next one, never two in one but for the first after a pause;
// with the bitmap of a WebGL frame when it arrives (engine/js/webgl-frames.js), with the last tile it
// waits for or at the next display frame; in Safari always at a display frame; from a timer when no
// display frame comes. Never inside the request, which can come in the middle of another frame.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = (name) =>
  readFileSync(new URL(`../../engine/js/${name}.js`, import.meta.url), 'utf8');

function worker({ safari = false } = {}) {
  let callbacks = [];
  const timers = [];
  const listeners = [];
  const tasks = [];
  const frames = [];
  // Views whose frames find unfinished tiles
  const unpainted = new Set();
  const context = vm.createContext({
    ENVIRONMENT_IS_PTHREAD: true,
    blWebKitHost: safari,
    Module: {
      _bl__compositor_frame: (scene, late) => {
        if (unpainted.has(scene)) return 0;
        frames.push(late ? `${scene} late` : scene);
        return 1;
      },
    },
    requestAnimationFrame: (callback) => callbacks.push(callback),
    setTimeout: (callback, ms) => timers.push({ callback, ms }),
    addEventListener: (_type, listener) => listeners.push(listener),
    MessageChannel: class {
      port1 = {};
      port2 = { postMessage: () => tasks.push(() => this.port1.onmessage()) };
    },
  });
  context.self = context;
  vm.runInContext(source('webgl-frames'), context);
  vm.runInContext(source('compositor-frames'), context);
  const port = {};
  for (const listener of listeners) listener({ data: { blFramesFrom: port } });
  return {
    request: (scene, awaited = 0) =>
      vm.runInContext(`blCompositorFrames.request(${scene}, ${awaited})`, context),
    displayFrame: () => {
      const now = callbacks;
      callbacks = [];
      for (const callback of now) callback();
      return now.length;
    },
    bitmap: (frame) => port.onmessage({ data: { frame, bitmap: { close() {} } } }),
    unpainted,
    tilesPainted: (scene) => {
      unpainted.delete(scene);
      vm.runInContext(`blCompositorFrames.tilesPainted(${scene})`, context);
    },
    // The frames before the next task, and after the waiting ones, since the last call
    framesAtOnce: () => frames.splice(0),
    frames: () => {
      while (tasks.length) tasks.shift()();
      return frames.splice(0);
    },
    timers,
  };
}

const chrome = worker();
chrome.request(1);
assert.deepEqual(chrome.framesAtOnce(), [], 'not inside the request');
assert.deepEqual(chrome.frames(), [1], 'the first in the next task');
chrome.request(1);
chrome.request(2);
assert.deepEqual(chrome.frames(), [2], 'a second one waits, another view does not');
chrome.displayFrame();
assert.deepEqual(chrome.frames(), [1], 'at the display frame');
chrome.request(1);
assert.deepEqual(chrome.frames(), [], 'which had its frame');
chrome.displayFrame();
assert.deepEqual(chrome.frames(), [1]);
chrome.displayFrame();
chrome.request(1);
assert.deepEqual(chrome.frames(), [1], 'one display frame later at once again');
while (chrome.displayFrame());
assert.deepEqual(chrome.frames(), [], 'no display frames are asked for without frames');

// The timer of a request whose display frame came does nothing
for (const { callback, ms } of chrome.timers) {
  assert.equal(ms, 500);
  callback();
}
assert.deepEqual(chrome.frames(), []);
chrome.request(1);
assert.deepEqual(chrome.frames(), [1]);
chrome.request(1);
chrome.timers.at(-1).callback();
assert.deepEqual(chrome.frames(), ['1 late'], 'no display frame comes');

const webgl = worker();
webgl.request(1);
assert.deepEqual(webgl.frames(), [1]);
webgl.request(1, 3);
webgl.displayFrame();
webgl.bitmap(1);
webgl.bitmap(2);
assert.deepEqual(webgl.frames(), [], 'waits for the bitmap');
webgl.bitmap(3);
assert.deepEqual(webgl.framesAtOnce(), []);
assert.deepEqual(webgl.frames(), [1], 'the bitmap brings the frame');
webgl.request(1, 2);
assert.deepEqual(webgl.frames(), [1], 'it was there');

const tiles = worker();
tiles.unpainted.add(1);
tiles.request(1);
assert.deepEqual(tiles.frames(), []);
tiles.request(1, -1);
tiles.displayFrame();
tiles.request(1, -1);
assert.deepEqual(tiles.frames(), [], 'waits for the tiles');
tiles.tilesPainted(1);
assert.deepEqual(tiles.frames(), [1], 'the last tile brings the frame');
tiles.displayFrame();
assert.deepEqual(tiles.frames(), [], 'once');
tiles.request(1);
assert.deepEqual(tiles.frames(), [1]);
tiles.unpainted.add(1);
tiles.request(1, -1);
tiles.tilesPainted(1);
assert.deepEqual(tiles.frames(), [], 'not a second one in a display frame');
tiles.displayFrame();
assert.deepEqual(tiles.frames(), [1]);

const safari = worker({ safari: true });
safari.request(1);
assert.deepEqual(safari.frames(), []);
safari.displayFrame();
assert.deepEqual(safari.frames(), [1], 'Safari: at the display frame');
assert.equal(safari.displayFrame(), 0, 'and asks for no other one');
console.log('ok compositor-frames');
