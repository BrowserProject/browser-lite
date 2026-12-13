// The host's cameras and microphones as the engine gets them (bl_set_capture_devices) and the
// errors of a host device that does not open (bl_capture_opened).
import assert from 'node:assert/strict';
import test from 'node:test';
import { CaptureService, hostCaptureDevices, openError } from '../dist/services/capture.js';

const device = (kind, deviceId) => ({ kind, deviceId, label: '', groupId: '' });

test('a host without devices has no cameras and microphones', () => {
  assert.deepEqual(hostCaptureDevices([]), { cameras: [], microphones: [] });
});

test('before the host permission one device of a kind without id counts', () => {
  const list = [device('audioinput', ''), device('videoinput', ''), device('audiooutput', '')];
  assert.deepEqual(hostCaptureDevices(list), { cameras: [''], microphones: [''] });
});

test("Chrome's default and communications entries repeat a microphone and do not count", () => {
  const list = [
    device('audioinput', 'default'),
    device('audioinput', 'communications'),
    device('audioinput', 'mic-1'),
    device('audioinput', 'mic-2'),
    device('videoinput', 'front'),
    device('videoinput', 'back'),
    device('audiooutput', 'default'),
  ];
  assert.deepEqual(hostCaptureDevices(list), {
    cameras: ['front', 'back'],
    microphones: ['mic-1', 'mic-2'],
  });
});

test('a host device that does not open: not found, not allowed or not readable', () => {
  assert.equal(openError(new DOMException('', 'NotFoundError')), 1);
  assert.equal(openError({ name: 'OverconstrainedError' }), 1);
  assert.equal(openError(new DOMException('', 'NotAllowedError')), 2);
  assert.equal(openError(new DOMException('', 'SecurityError')), 2);
  assert.equal(openError(new DOMException('', 'NotReadableError')), 3);
  assert.equal(openError(new DOMException('', 'AbortError')), 3);
  assert.equal(openError(new TypeError('x')), 3);
  assert.equal(openError(null), 3);
});

function pendingCapture(t) {
  const requests = [];
  const handlers = new Map();
  const replies = [];
  const detached = [];
  const lifetime = new AbortController();
  const mediaDevices = {
    getUserMedia() {
      const request = Promise.withResolvers();
      requests.push(request);
      return request.promise;
    },
    enumerateDevices: async () => [],
  };
  const desc = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mediaDevices });
  t.after(() => {
    lifetime.abort();
    if (desc) Object.defineProperty(navigator, 'mediaDevices', desc);
    else delete navigator.mediaDevices;
  });
  let api;
  new CaptureService().setup({
    signal: lifetime.signal,
    on: (name, handler) => handlers.set(name, handler),
    provide: (_, value) => {
      api = value;
    },
    engineWorker: () => ({ postMessage: (message) => detached.push(message.blCapture.id) }),
    module: {
      _bl_capture_opened: (_, error) => replies.push(error),
      _bl_capture_ended: () => replies.push('ended'),
      _bl_capture_failed: () => replies.push('failed'),
      _bl_set_capture_devices() {},
    },
  });
  return {
    requests,
    replies,
    detached,
    lifetime,
    track: () => api.track(42),
    send: (type) => handlers.get(`capture-${type}`)({ id: 42, kind: 'camera' }),
  };
}

function deviceStream() {
  const track = Object.assign(new EventTarget(), {
    stopped: false,
    stop() {
      this.stopped = true;
    },
  });
  return { track, getTracks: () => [track], getVideoTracks: () => [track] };
}

for (const end of ['stop', 'abort']) {
  test(`capture: ${end} settles track waiters before a permission prompt answers`, async (t) => {
    const capture = pendingCapture(t);
    const opening = capture.send('open');
    const waiting = capture.track();
    if (end === 'stop') capture.send('stop');
    else capture.lifetime.abort();
    // Do not resolve the prompt until the next turn.
    const result = await Promise.race([
      waiting,
      new Promise((resolve) => setImmediate(() => resolve('stuck'))),
    ]);
    const stream = deviceStream();
    capture.requests[0].resolve(stream);
    await opening;
    assert.equal(stream.track.stopped, true);
    assert.equal(result, null);
    assert.deepEqual(capture.replies, []);
  });
}

test('capture: a late rejection does not fail a replacement with the same id', async (t) => {
  const capture = pendingCapture(t);
  const obsolete = capture.send('start');
  capture.send('stop');
  const replacement = capture.send('open');
  const stream = deviceStream();
  capture.requests[1].resolve(stream);
  await replacement;
  capture.requests[0].reject(new DOMException('Dismissed', 'NotAllowedError'));
  await obsolete;
  assert.deepEqual(capture.replies, [0]);
  assert.equal(await capture.track(), stream.track);
  assert.equal(stream.track.stopped, false);
});

test('capture: an ended host track detaches its source and notifies the engine once', async (t) => {
  const capture = pendingCapture(t);
  const opening = capture.send('open');
  const stream = deviceStream();
  capture.requests[0].resolve(stream);
  await opening;
  stream.track.dispatchEvent(new Event('ended'));
  capture.send('stop');
  assert.deepEqual(capture.detached, [42]);
  assert.deepEqual(capture.replies, [0, 'ended']);
  assert.equal(await capture.track(), null);
});

test('capture: stop between receiving and forwarding a device wins', async (t) => {
  const capture = pendingCapture(t);
  const opening = capture.send('open');
  const waiting = capture.track();
  const stream = deviceStream();
  capture.requests[0].resolve(stream);
  queueMicrotask(() => capture.send('stop'));
  await opening;
  assert.equal(stream.track.stopped, true);
  assert.equal(await waiting, null);
  assert.deepEqual(capture.replies, []);
});
