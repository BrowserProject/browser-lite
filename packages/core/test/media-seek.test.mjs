// Seeks before the host can do them, as Safari on iOS needs them (#914, #915), and host elements a
// gesture unlocked for sound (#916).
import assert from 'node:assert/strict';
import test from 'node:test';
import { Player } from '../dist/services/media.js';
import { MediaUnlock } from '../dist/services/media-unlock.js';

function replace(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

/** A host `<video>` that notes what is done to it, `gesture` like the user activation of iOS. */
class Video extends EventTarget {
  calls = [];
  time = 0;
  readyState = 0;
  networkState = 2;
  paused = true;
  ended = false;
  muted = false;
  ranges = [];
  style = { cssText: '' };
  gesture = false;
  allowed = false;
  videoWidth = 1;
  audioTracks = [1];
  buffered = Object.defineProperty(
    { start: (i) => this.ranges[i][0], end: (i) => this.ranges[i][1] },
    'length',
    { get: () => this.ranges.length },
  );
  get currentTime() {
    return this.time;
  }
  set currentTime(time) {
    this.time = time;
    this.calls.push(`${this.preload} seek ${time}`);
  }
  play() {
    this.calls.push('play');
    if (this.gesture) this.allowed = true;
    if (!this.allowed && !this.muted)
      return Promise.reject(new DOMException('No gesture', 'NotAllowedError'));
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  removeAttribute() {}
  load() {
    this.calls.push('load');
  }
  remove() {}
  state(readyState, networkState, type) {
    Object.assign(this, { readyState, networkState });
    this.dispatchEvent(new Event(type));
  }
}

/** Keeps the frame callback that waits. */
class Callbacks extends Video {
  callback;
  requestVideoFrameCallback(callback) {
    this.callback = callback;
    return 1;
  }
  cancelVideoFrameCallback() {
    this.callback = undefined;
  }
}

class Buffer extends EventTarget {
  updating = false;
  timestampOffset = 0;
  appendWindowStart = 0;
  appendWindowEnd = Infinity;
  appendBuffer() {
    this.updating = true;
  }
}

class Source extends EventTarget {
  readyState = 'open';
  buffer = new Buffer();
  addSourceBuffer() {
    return this.buffer;
  }
  removeSourceBuffer() {}
  endOfStream() {
    this.readyState = 'ended';
  }
}

function setup(t, options, unlock = new MediaUnlock()) {
  replace(t, 'requestAnimationFrame', () => 1);
  replace(t, 'cancelAnimationFrame', () => {});
  replace(t, 'HTMLMediaElement', {
    HAVE_METADATA: 1,
    HAVE_ENOUGH_DATA: 4,
    NETWORK_IDLE: 1,
    NETWORK_LOADING: 2,
  });
  replace(t, 'document', { visibilityState: 'visible', createElement: () => new Video() });
  const sources = [];
  replace(
    t,
    'MediaSource',
    class extends Source {
      constructor() {
        super();
        sources.push(this);
      }
    },
  );
  t.mock.method(URL, 'createObjectURL', () => 'blob:');
  const sent = [];
  const host = {
    ctx: {
      signal: new AbortController().signal,
      text: (json) => JSON.parse(json),
      module: { _bl_media_event: (_id, state) => sent.push(state) },
    },
    unlock,
    container: { append() {} },
    mediaUrl: () => '',
    stops: 0,
    frames: { release() {} },
  };
  const create = (options) => new Player(host, 1, options);
  const player = create(options);
  return { player, video: player.video, source: sources[0], sent, create, unlock, host };
}

test('media: reaching a provisional duration while still playing is not the end', (t) => {
  const { video, sent } = setup(t, {});
  Object.assign(video, { duration: 0.317, time: 0.317, paused: false, ended: true });
  video.state(4, 1, 'timeupdate');
  assert.equal(sent.at(-1).ended, false);
  Object.assign(video, { duration: 2.917, time: 2.917, paused: true });
  video.state(4, 1, 'ended');
  assert.equal(sent.at(-1).ended, true);
  assert.equal(sent.at(-1).time, 2.917);
});

test('media: a seek makes a file load that waits for play()', (t) => {
  const { player, video, sent } = setup(t, { preload: 'auto' });
  video.state(1, 1, 'loadedmetadata');
  assert.equal(sent.at(-1).readyState, 4);
  player.command('seek', { time: 3 }, null);
  assert.deepEqual(video.calls, ['metadata seek 3']);
  assert.equal(video.preload, 'auto');
  video.state(4, 1, 'seeked');
  player.command('seek', { time: 1 }, null);
  assert.equal(video.calls.at(-1), 'auto seek 1');
});

/** A player of Media Source whose host got data, `appended` ends that append with these ranges. */
function mediaSource(t) {
  const setupResult = setup(t, { mse: true });
  const { player, video, source } = setupResult;
  player.command('sb-add', { sb: 1, type: 'video/mp4' }, null);
  player.command(
    'sb-append',
    { sb: 1, offset: 0, windowStart: 0, windowEnd: -1 },
    new Uint8Array(1),
  );
  const appended = (...ranges) => {
    video.ranges = ranges;
    source.buffer.updating = false;
    source.buffer.dispatchEvent(new Event('updateend'));
  };
  return { ...setupResult, appended };
}

test('media: the first seek of Media Source waits for the data of the current time', (t) => {
  const { player, video, appended } = mediaSource(t);
  player.command('seek', { time: 2 }, null);
  player.command('seek', { time: 3 }, null);
  video.state(1, 2, 'loadedmetadata');
  assert.deepEqual(video.calls, [], 'data is on its way');
  appended([0, 6]);
  assert.deepEqual(video.calls, [], 'data for the current time comes');
  video.state(4, 1, 'loadeddata');
  assert.deepEqual(video.calls, ['auto seek 3'], 'the last one');
  video.state(4, 1, 'loadeddata');
  assert.equal(video.calls.length, 1, 'once');
});

test('media: a seek during a seek of Media Source does not wait', (t) => {
  const { player, video, appended } = mediaSource(t);
  appended([0, 6]);
  video.state(1, 2, 'loadedmetadata');
  video.state(4, 1, 'loadeddata');
  player.command('seek', { time: 1 }, null);
  // Chromium and Firefox have only the metadata while they seek
  Object.assign(video, { readyState: 1, seeking: true });
  player.command('seek', { time: 5 }, null);
  assert.deepEqual(video.calls, ['auto seek 1', 'auto seek 5']);
});

test('media: a seek to the only data of Media Source does not wait, nor one after it', (t) => {
  const { player, video, appended } = mediaSource(t);
  player.command('seek', { time: 40 }, null);
  video.state(1, 2, 'loadedmetadata');
  appended([38, 44]);
  assert.equal(video.calls.length, 1);
  video.seeking = true;
  player.command('seek', { time: 41 }, null);
  assert.equal(video.calls.length, 2);
});

test('media: a seek of Media Source that waits gets to the host without the first data', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wait = () => {
    const result = mediaSource(t);
    result.appended([0, 6]);
    result.video.state(1, 2, 'loadedmetadata');
    result.player.command('seek', { time: 3 }, null);
    assert.equal(result.video.calls.length, 0);
    return result;
  };
  const removed = wait();
  removed.video.ranges = [];
  removed.player.command('sb-remove-buffer', { sb: 1 }, null);
  assert.equal(removed.video.calls.length, 1, 'its SourceBuffer is removed');

  const ended = wait();
  ended.player.command('ms-eos', { error: '' }, null);
  t.mock.timers.tick(500);
  ended.player.command('seek', { time: 4 }, null);
  assert.equal(ended.video.calls.length, 0);
  t.mock.timers.tick(500);
  assert.deepEqual(ended.video.calls, ['auto seek 4'], 'no frame comes');
  t.mock.timers.tick(5000);
  assert.equal(ended.video.calls.length, 1, 'once');

  const gone = wait();
  gone.player.destroy();
  t.mock.timers.tick(5000);
  // The next player has the element and its data, the old SourceBuffer still ends its append
  gone.video.readyState = 4;
  gone.appended([0, 6]);
  assert.deepEqual(gone.video.calls, ['load'], 'its player is gone');
});

test('media: an element of a managed Media Source plays a file with AirPlay again', (t) => {
  const { create, unlock, player, video } = setup(t, {});
  replace(t, 'ManagedMediaSource', globalThis.MediaSource);
  replace(t, 'MediaSource', undefined);
  unlock.played(video, true);
  player.destroy();
  const managed = create({ mse: true });
  assert.equal(managed.video, video);
  assert.equal(video.disableRemotePlayback, true);
  managed.destroy();
  assert.equal(create({}).video, video);
  assert.equal(video.disableRemotePlayback, false);
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('media: the next sources of a page play in the elements a gesture unlocked', async (t) => {
  const { player, video, sent, create, unlock } = setup(t, {});
  const created = [];
  document.createElement = () => {
    const spare = Object.assign(new Video(), { gesture: true });
    created.push(spare);
    return spare;
  };
  video.gesture = true;
  unlock.gesture([video]);
  await settle();
  for (const element of [video, ...created]) element.gesture = false;
  let last = player;
  for (let i = 0; i < 6; i++) {
    const next = create({});
    last.destroy();
    next.command('play', { command: 1 }, null);
    assert.equal(next.video.paused, false, `source ${i + 2}`);
    last = next;
  }
  const count = sent.length;
  last.video.dispatchEvent(new Event('timeupdate'));
  assert.equal(sent.length, count + 1, 'only the last player listens');
});

test('media: the seek of play() at the end is not repeated', (t) => {
  const { player, video } = setup(t, {});
  video.state(4, 1, 'loadeddata');
  Object.assign(video, { time: 0, seeking: true });
  player.command('seek', { time: 0 }, null);
  assert.equal(video.calls.length, 0);
  player.command('seek', { time: 1 }, null);
  assert.equal(video.calls.length, 1);
});

test('media: in Safari no frame callback waits while the video is paused', (t) => {
  t.mock.getter(navigator, 'userAgent', () => 'AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15');
  const { create, host } = setup(t, {});
  document.createElement = () => new Callbacks();
  const presented = [];
  host.ctx.module._bl_media_presented = (_id, time) => presented.push(time);
  const { video } = create({ overlay: true });
  const event = (type) => video.dispatchEvent(new Event(type));
  event('loadeddata');
  assert.equal(video.callback, undefined);
  assert.deepEqual(presented, [0], 'the page still hears of the frame');
  video.paused = false;
  event('play');
  video.callback(0, { mediaTime: 0.5, presentedFrames: 1 });
  assert.ok(video.callback, 'the next frame');
  event('seeked');
  assert.deepEqual(presented, [0, 0.5]);
  video.paused = true;
  event('pause');
  assert.equal(video.callback, undefined);
  video.time = 3;
  event('seeked');
  assert.deepEqual(presented, [0, 0.5, 3]);
});
