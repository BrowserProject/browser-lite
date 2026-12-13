// The page side of downloads, including the interval between engine completion and the
// host accepting the attachment. Drive the worker and the deadlines independently.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { HostDownloads } from '../dist/download-stream.js';
import { Downloads } from '../dist/downloads.js';

function setup(t, pending = false, filename = 'file.dat') {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const serviceWorker = new EventTarget();
  const posted = [];
  const frames = new Set();
  const clicks = [];
  const terminal = [];
  const cancelled = [];
  const lifetime = new AbortController();
  const worker = {
    postMessage(message) {
      posted.push(message);
    },
  };
  const registration = { scope: 'https://site.example/', active: worker };
  let register;
  const ready = new Promise((resolve) => {
    register = () => resolve(registration);
  });
  if (!pending) register();
  const old = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  Object.defineProperty(navigator, 'serviceWorker', { value: serviceWorker, configurable: true });
  globalThis.document = {
    createElement: () => ({
      setAttribute() {},
      style: {},
      click() {
        clicks.push(this.download);
      },
      remove() {
        frames.delete(this);
      },
    }),
    body: {
      append(frame) {
        frames.add(frame);
      },
    },
  };
  t.after(() => {
    lifetime.abort();
    if (old) Object.defineProperty(navigator, 'serviceWorker', old);
    else delete navigator.serviceWorker;
    delete globalThis.document;
  });
  const host = new HostDownloads(() => ready, lifetime.signal);
  let file;
  const downloads = new Downloads(
    {
      ready: true,
      module: { _bl_download_cancel: (id) => cancelled.push(id) },
      announceDownload(download) {
        file = download;
        file.on('done', () => terminal.push('done'));
        file.on('error', () => terminal.push(file.error));
        return false;
      },
    },
    host,
  );
  downloads.start({ id: 1, filename });
  downloads.data(1, Uint8Array.of(1, 2));
  const message = (bl) => {
    const { instance, id } = posted[0];
    serviceWorker.dispatchEvent(new MessageEvent('message', { data: { bl, instance, id } }));
  };
  return {
    downloads,
    file,
    posted,
    frames,
    clicks,
    terminal,
    cancelled,
    lifetime,
    message,
    register,
    worker,
  };
}

test('shutdown while the completed file waits for the host cannot start a save', async (t) => {
  const s = setup(t);
  await settle();
  s.downloads.done({ id: 1 });
  s.downloads.abortAll();
  s.lifetime.abort();
  await settle();
  assert.deepEqual(s.terminal, ['Aborted']);
  assert.deepEqual(s.clicks, []);
  assert.equal(s.file.blob, null);
  assert.equal(s.posted.at(-1).bl, 'download-end');
});

test('the registration wait counts towards the deadline and a late worker gets no file', async (t) => {
  const s = setup(t, true);
  s.downloads.done({ id: 1 });
  t.mock.timers.tick(10000);
  await settle();
  assert.deepEqual(s.terminal, ['done']);
  assert.deepEqual(s.clicks, ['file.dat']);
  assert.deepEqual([...(await s.file.blob.bytes())], [1, 2]);
  s.register();
  await settle();
  assert.equal(s.posted.length, 0);
  t.mock.timers.tick(60000);
});

test('cancelling a download before the worker registers prevents a late open', async (t) => {
  const s = setup(t, true);
  s.file.cancel();
  s.register();
  await settle();
  assert.deepEqual(s.posted, []);
  assert.deepEqual(s.terminal, ['Cancelled']);
  assert.deepEqual(s.cancelled, [1]);
});

test('a failed download removes a pending frame and ignores a late start', async (t) => {
  const s = setup(t);
  await settle();
  s.message('download-opened');
  assert.equal(s.frames.size, 1);
  s.downloads.done({ id: 1, error: 'Network error' });
  await settle();
  assert.equal(s.frames.size, 0);
  assert.equal(s.posted.at(-1).bl, 'download-end');
  s.message('download-started');
  t.mock.timers.tick(30000);
  assert.deepEqual(
    s.posted.map((m) => m.bl),
    ['download-open', 'download-end'],
  );
  assert.deepEqual(s.terminal, ['Network error']);
});

test('a worker lost during transfer stops the engine and keepalive without saving a partial file', async (t) => {
  const s = setup(t);
  await settle();
  s.message('download-opened');
  s.message('download-started');
  await settle();
  assert.equal(s.posted.at(-1).bl, 'download-data');
  s.worker.postMessage = () => {
    throw new DOMException('Worker unavailable', 'InvalidStateError');
  };
  s.downloads.data(1, Uint8Array.of(3));
  s.downloads.done({ id: 1 });
  t.mock.timers.tick(30000);
  assert.deepEqual(s.terminal, ['Aborted']);
  assert.deepEqual(s.cancelled, [1]);
  assert.equal(s.frames.size, 0);
  assert.equal(s.file.blob, null);
  assert.deepEqual(s.clicks, []);
});

test('a stalled frame falls back once even if the worker can no longer accept messages', async (t) => {
  const s = setup(t);
  await settle();
  s.message('download-opened');
  s.downloads.done({ id: 1 });
  s.worker.postMessage = () => {
    throw new DOMException('Worker unavailable', 'InvalidStateError');
  };
  t.mock.timers.tick(10000);
  await settle();
  s.message('download-started');
  s.message('download-cancel');
  assert.deepEqual(s.terminal, ['done']);
  assert.deepEqual(s.clicks, ['file.dat']);
  assert.equal(s.frames.size, 0);
  t.mock.timers.tick(60000);
});

test('a worker lost as the download ends cannot report success or cancel the finished engine', async (t) => {
  const s = setup(t);
  await settle();
  s.message('download-opened');
  s.message('download-started');
  await settle();
  let sends = 0;
  s.worker.postMessage = () => {
    sends++;
    throw new DOMException('Worker unavailable', 'InvalidStateError');
  };
  s.downloads.done({ id: 1 });
  t.mock.timers.tick(30000);
  assert.deepEqual(s.terminal, ['Aborted']);
  assert.deepEqual(s.cancelled, []);
  assert.equal(sends, 1);
  assert.equal(s.frames.size, 0);
});

test('a failed fallback click releases the link and reports one error', async (t) => {
  const s = setup(t, true);
  s.downloads.done({ id: 1 });
  document.body.append = () => {
    throw new Error('No body');
  };
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(revoked.mock.callCount(), 1);
  assert.deepEqual(s.terminal, ['Aborted']);
  assert.equal(s.file.blob, null);
});

test('a file too large for the fallback Blob reports an error', async (t) => {
  const s = setup(t, true);
  s.downloads.done({ id: 1 });
  t.mock.method(globalThis, 'Blob', () => {
    throw new RangeError('Too large');
  });
  t.mock.timers.tick(10000);
  await settle();
  assert.deepEqual(s.terminal, ['Aborted']);
  assert.deepEqual(s.clicks, []);
  assert.equal(s.file.blob, null);
});

test('a dot segment filename cannot remove the download id from the attachment URL', async (t) => {
  const s = setup(t, false, '..');
  await settle();
  s.message('download-opened');
  const [frame] = s.frames;
  assert.equal(new URL(frame.src).pathname, `/bl-download/${s.posted[0].instance}/1/download`);
  assert.equal(s.posted[0].filename, '..');
  s.file.cancel();
  await settle();
});

async function streaming(t) {
  const s = setup(t);
  await settle();
  s.message('download-opened');
  s.message('download-started');
  await settle();
  s.downloads.data(1, Uint8Array.of(3));
  return s;
}

test('a burst of small chunks crosses the worker boundary in order in bounded batches', async (t) => {
  const s = await streaming(t);
  const packets = () =>
    s.posted.filter((m) => m.bl === 'download-data').map((m) => new Uint8Array(m.bytes));
  for (let n = 0; n < 80; n++) s.downloads.data(1, new Uint8Array(16384).fill(n));
  assert.equal(packets().length, 12);
  for (let n = 0; n < 10; n++) {
    const packet = packets()[n + 2];
    assert.equal(packet.length, 131072);
    for (let i = 0; i < 8; i++) assert.equal(packet[i * 16384], n * 8 + i);
  }
  s.downloads.data(1, Uint8Array.of(9, 10, 11).subarray(1));
  t.mock.timers.tick(16);
  assert.deepEqual([...packets().at(-1)], [10, 11]);
  s.downloads.data(1, Uint8Array.of(12));
  s.downloads.data(1, new Uint8Array(200000));
  s.downloads.data(1, Uint8Array.of(13, 14));
  s.downloads.done({ id: 1 });
  assert.deepEqual(
    packets()
      .slice(-3)
      .map((p) => p.length),
    [1, 200000, 2],
  );
  assert.deepEqual([...packets().at(-1)], [13, 14]);
  assert.equal(s.posted.at(-1).bl, 'download-end');
  assert.deepEqual(s.terminal, ['done']);
});

test('cancellation drops buffered bytes and cancels the flush', async (t) => {
  const s = await streaming(t);
  s.downloads.data(1, Uint8Array.of(4));
  const count = s.posted.length;
  s.file.cancel();
  t.mock.timers.tick(30000);
  assert.equal(s.posted.length, count + 1);
  assert.equal(s.posted.at(-1).bl, 'download-end');
  assert.deepEqual(s.terminal, ['Cancelled']);
});

test('a failed final batch cannot acknowledge an incomplete download', async (t) => {
  const s = await streaming(t);
  s.downloads.data(1, Uint8Array.of(4));
  s.worker.postMessage = (message) => {
    if (message.bl === 'download-data') throw new Error('lost worker');
    s.posted.push(message);
  };
  s.downloads.done({ id: 1 });
  t.mock.timers.tick(30000);
  assert.equal(s.posted.at(-1).error, 'Aborted');
  assert.deepEqual(s.terminal, ['Aborted']);
  assert.deepEqual(s.cancelled, []);
});
