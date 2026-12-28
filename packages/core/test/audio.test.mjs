import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AudioService } from '../dist/services/audio.js';

test('the shared audio context sleeps only while all outputs are idle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  let suspends = 0;
  globalThis.AudioContext = class {
    audioWorklet = { addModule: async () => {} };
    state = 'running';
    async suspend() {
      suspends++;
      await pending.promise;
      this.state = 'suspended';
    }
    async resume() {
      this.state = 'running';
    }
  };
  globalThis.AudioWorkletNode = class {
    port = { postMessage() {} };
    connect() {}
    disconnect() {}
  };
  t.after(() => {
    delete globalThis.AudioContext;
    delete globalThis.AudioWorkletNode;
  });

  let gesture;
  let state;
  const module = { blHeap: () => new Uint8Array() };
  new AudioService().setup({
    module,
    signal: new AbortController().signal,
    onUserGesture: (fn) => {
      gesture = fn;
    },
    debugState: (_, fn) => {
      state = fn;
    },
  });

  gesture();
  t.mock.timers.tick(1000);
  assert.equal(suspends, 1, 'a click without sound let the host start already running');
  module.onEngineAudio('start', 1);
  await setImmediate();
  pending.resolve();
  await setImmediate();
  assert.equal(state().state, 'running', 'an output started during suspend');

  module.onEngineAudio('start', 2);
  await setImmediate();
  module.onEngineAudio('stop', 1);
  t.mock.timers.tick(1000);
  assert.equal(suspends, 1, 'another output still plays');
  module.onEngineAudio('stop', 2);
  module.onEngineAudio('start', 3);
  await setImmediate();
  t.mock.timers.tick(1000);
  assert.equal(suspends, 1, 'another output started before the timer');

  module.onEngineAudio('stop', 3);
  t.mock.timers.tick(1000);
  await setImmediate();
  gesture();
  assert.equal(state().state, 'suspended', 'later clicks without sound leave the host idle');
});
