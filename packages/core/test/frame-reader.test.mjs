// Host video readback failure modes that a real media element cannot reproduce on demand.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameReader } from '../dist/services/frame-reader.js';
import { Player } from '../dist/services/media.js';

function replace(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

function host(t) {
  const calls = { reads: [], closed: 0, terminated: 0 };
  replace(
    t,
    'Worker',
    class {
      constructor() {
        calls.worker = this;
      }
      postMessage(data) {
        if (calls.reject) throw new DOMException('Cannot transfer', 'DataCloneError');
        if (data.type === 'read') calls.reads.push(data.id);
      }
      terminate() {
        calls.terminated++;
      }
    },
  );
  replace(
    t,
    'VideoFrame',
    class {
      close() {
        calls.closed++;
      }
    },
  );
  replace(
    t,
    'OffscreenCanvas',
    class {
      constructor(width, height) {
        Object.assign(this, { width, height });
      }
      getContext() {
        return {
          canvas: this,
          drawImage(video) {
            if (video.gone) throw new DOMException('Detached', 'InvalidStateError');
          },
          getImageData: () => ({ data: Uint8ClampedArray.of(42, 0, 0, 255) }),
        };
      }
    },
  );
  calls.reader = new FrameReader();
  t.after(() => calls.reader.close());
  return calls;
}

test('video: rejected frame transfer closes the frame and reads pixels locally', async (t) => {
  const calls = host(t);
  calls.reject = true;
  assert.equal((await calls.reader.read(1, {}, 1, 1))[0], 42);
  assert.equal(calls.closed, 1);
  assert.equal(calls.terminated, 1);
  assert.equal((await calls.reader.read(1, {}, 1, 1))[0], 42);
  assert.equal(calls.closed, 1);
});

test('video: a detached element cannot break other players on worker failure', async (t) => {
  const calls = host(t);
  const gone = calls.reader.read(1, { gone: true }, 1, 1);
  const live = calls.reader.read(2, {}, 1, 1);
  calls.worker.onmessageerror();
  assert.equal(await gone, null);
  assert.equal((await live)[0], 42);
  assert.equal(await calls.reader.read(2, { gone: true }, 1, 1), null);
  assert.equal((await calls.reader.read(2, {}, 1, 1))[0], 42);
});

test('video: releasing a player forgets queued reads and ignores their late errors', async (t) => {
  const calls = host(t);
  const stale = calls.reader.read(1, {}, 1, 1);
  calls.reader.release(1);
  const fresh = calls.reader.read(1, {}, 1, 1);
  calls.worker.onmessage({ data: { id: calls.reads[0], error: 'stale' } });
  assert.equal(await stale, null);
  assert.equal(calls.terminated, 0);
  calls.worker.onmessage({
    data: { id: calls.reads[1], pixels: Uint8Array.of(88, 0, 0, 255).buffer },
  });
  assert.equal((await fresh)[0], 88);
});

function playerHost(t) {
  let callback;
  let presented;
  let frame = 0;
  let now = 0;
  const video = Object.assign(new EventTarget(), {
    currentTime: 0,
    videoWidth: 1,
    videoHeight: 1,
    readyState: 4,
    paused: false,
    buffered: [],
    requestVideoFrameCallback(fn) {
      presented = fn;
    },
  });
  replace(t, 'requestAnimationFrame', (fn) => {
    callback = fn;
    return 1;
  });
  replace(t, 'devicePixelRatio', 1);
  const pixels = Uint8Array.of(42, 0, 0, 255);
  // The stop numbers of the copied frames and the answers to reads of the engine
  const stops = [];
  const answers = [];
  const host = {
    ctx: {
      signal: new AbortController().signal,
      text: () => 0,
      module: {
        _malloc: () => 1,
        blHeap: () => new Uint8Array(5),
        _bl_media_event() {},
        _bl_media_frame(_id, _pixels, _width, _height, stop) {
          stops.push(stop);
          player.command('frame', {}, null);
        },
        _bl_media_read(...answer) {
          answers.push(answer);
        },
      },
    },
    unlock: { take: () => video, give() {} },
    container: { append() {} },
    mediaUrl: () => '',
    stops: 0,
    frames: { read: async () => pixels },
  };
  const player = new Player(host, 1, {});
  async function refresh(newFrame = false) {
    now += 1000 / 120;
    video.currentTime = now / 1000;
    if (newFrame) presented(now, { presentedFrames: ++frame });
    const fn = callback;
    callback = undefined;
    fn?.(now);
    await Promise.resolve();
  }
  return { player, host, video, refresh, stops, answers };
}

test('video: copy each presented frame once on a faster display and force a resize', async (t) => {
  const { player, refresh } = playerHost(t);
  for (let i = 0; i < 120; i++) await refresh(i % 5 === 0);
  assert.equal(player.frames, 24);
  player.command('size', { width: 1, height: 1 }, null);
  await refresh();
  assert.equal(player.frames, 25);
  for (let i = 0; i < 120; i++) await refresh();
  assert.ok(player.frames > 25, 'copies resume if presentation callbacks stop');
});

test('video: a slow unreadable frame does not stall the pump', async (t) => {
  const { player, host, refresh } = playerHost(t);
  let finish;
  const good = host.frames.read;
  host.frames.read = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  await refresh();
  await refresh();
  host.frames.read = good;
  finish(null);
  await Promise.resolve();
  await refresh();
  assert.equal(player.frames, 1);
});

test('video: a frame the host shows after the end is copied', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { player, video, refresh, stops } = playerHost(t);
  replace(t, 'HTMLMediaElement', { HAVE_METADATA: 1, NETWORK_IDLE: 1, NETWORK_LOADING: 2 });
  await refresh(true);
  video.paused = true;
  video.dispatchEvent(new Event('pause'));
  video.dispatchEvent(new Event('ended'));
  await refresh();
  const atEnd = player.frames;
  for (let i = 0; i < 10; i++) await refresh();
  assert.equal(player.frames, atEnd, 'a stopped video is not copied again');
  await refresh(true);
  assert.equal(player.frames, atEnd + 1);
  assert.ok(stops.at(-1) > stops[0], 'the frame belongs to the last stop');
  // Firefox changes the picture of a stopped video without a callback
  t.mock.timers.tick(200);
  await refresh();
  assert.equal(player.frames, atEnd + 2);
});

test('video: the engine reads the frame of a stopped video', async (t) => {
  const { player, video, answers } = playerHost(t);
  player.command('read', { request: 7 }, null);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(answers.pop().slice(0, 4), [7, 1, 1, 1]);
  video.readyState = 1;
  player.command('read', { request: 8 }, null);
  await Promise.resolve();
  assert.deepEqual(answers.pop().slice(0, 2), [8, 0], 'without a frame the engine goes on at once');
});
