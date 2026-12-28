// Drive the transport clock without racing real network or browser timers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { WispTransport } from '../dist/index.js';
import { connectionLog } from './helpers.mjs';

const handshake = Uint8Array.of(3, 0, 0, 0, 0, 128, 0, 0, 0).buffer;
/** The relay asks for a fresh token. */
const tokenRequest = Uint8Array.of(16, 0, 0, 0, 0).buffer;

function setup(t, token, connections = 1) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sockets = [];
  class Socket {
    readyState = 1;
    bufferedAmount = 0;
    packets = [];
    constructor() {
      sockets.push(this);
    }
    receive(data) {
      this.onmessage({ data });
    }
    send(packet) {
      this.packets.push(packet);
    }
    close() {
      // A real WebSocket may take some time before reporting close.
      this.readyState = 2;
    }
  }
  const native = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  try {
    const transport = new WispTransport({ connections, url: 'ws://relay.invalid/', token });
    t.after(() => transport.close());
    return { transport, sockets };
  } finally {
    globalThis.WebSocket = native;
  }
}

test('a reply to an earlier send does not suppress the next dead connection probe', async (t) => {
  const { transport, sockets } = setup(t);
  const stream = transport.openTCP('example.org', 443);
  const closed = [];
  stream.onclose = (reason) => closed.push(reason);
  await settle();
  const [socket] = sockets;
  socket.receive(handshake);
  await settle();
  t.mock.timers.tick(5000);
  socket.receive(Uint8Array.of(2, 1, 0, 0, 0, 42).buffer);
  stream.send(Uint8Array.of(1));
  t.mock.timers.tick(9999);
  const probes = () => socket.packets.filter((p) => p[0] === 1 && !p[6] && !p[7]).length;
  assert.equal(probes(), 0);
  t.mock.timers.tick(1);
  assert.equal(probes(), 1);
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual(closed, ['transport-down']);
  assert.equal(sockets.length, 2);
});

test('stalled token lookup releases waiting streams and a late result cannot start another socket', async (t) => {
  let release;
  let attempts = 0;
  const slow = new Promise((resolve) => {
    release = resolve;
  });
  const { transport, sockets } = setup(t, () => (++attempts === 1 ? slow : 'fresh'));
  const closed = [];
  for (const port of [80, 443]) {
    const stream = transport.openTCP('example.org', port);
    stream.onclose = (reason) => closed.push(reason);
  }
  await settle();
  assert.equal(attempts, 1);
  t.mock.timers.tick(15000);
  await settle();
  assert.deepEqual(closed, ['transport-down', 'transport-down']);
  assert.equal(transport.connected, false);
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(attempts, 2);
  assert.equal(sockets.length, 1);
  sockets[0].receive(handshake);
  release('late');
  await settle();
  assert.equal(transport.connected, true);
  assert.equal(sockets.length, 1);
});

test('shutdown during handshake ignores late packets and authentication errors', async (t) => {
  const { transport, sockets } = setup(t);
  const errors = [];
  transport.addEventListener('error', (event) => errors.push(event.reason));
  transport.preconnect();
  await settle();
  const [socket] = sockets;
  transport.close();
  socket.receive(handshake);
  assert.equal(transport.connected, false);
  socket.onclose({ code: 4401 });
  assert.deepEqual(errors, []);
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(sockets.length, 1);
});

test('unexpected text from a proxy fails the handshake without an uncaught exception', async (t) => {
  const { transport, sockets } = setup(t);
  const stream = transport.openTCP('example.org', 443);
  const closed = [];
  stream.onclose = (reason) => closed.push(reason);
  await settle();
  sockets[0].receive('not a Wisp packet');
  assert.deepEqual(closed, ['transport-down']);
  assert.equal(transport.connected, false);
  assert.equal(sockets[0].readyState, 2);
});

test('a socket closing before CONNECT cannot announce an open stream', async (t) => {
  const { transport, sockets } = setup(t);
  transport.preconnect();
  await settle();
  sockets[0].receive(handshake);
  await settle();
  const stream = transport.openTCP('example.org', 443);
  const events = [];
  stream.onopen = () => events.push('open');
  stream.onclose = (reason) => events.push(reason);
  sockets[0].close();
  await settle();
  sockets[0].onclose();
  assert.deepEqual(events, ['transport-down']);
});

test('close releases streams even when the token resolves after shutdown', async (t) => {
  let release;
  const { transport, sockets } = setup(
    t,
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const closed = [];
  const stream = transport.openTCP('example.org', 80);
  stream.onclose = (reason) => closed.push(reason);
  await settle();
  transport.close();
  assert.deepEqual(closed, ['transport-down']);
  release('late');
  await settle();
  t.mock.timers.tick(60000);
  await settle();
  assert.deepEqual(closed, ['transport-down']);
  assert.equal(sockets.length, 0);
});

test('a late refusal from a timed out handshake cannot invalidate a replacement', async (t) => {
  const { transport, sockets } = setup(t);
  const errors = [];
  transport.addEventListener('error', (event) => errors.push(event.reason));
  transport.preconnect();
  await settle();
  t.mock.timers.tick(15000);
  await settle();
  assert.equal(transport.connected, false);
  t.mock.timers.tick(2000);
  await settle();
  sockets[1].receive(handshake);
  sockets[0].onclose({ code: 4401 });
  assert.deepEqual(errors, []);
  assert.equal(transport.connected, true);
});

test('a stream opened by a token provider shares the pending connection', async (t) => {
  let attempts = 0;
  const { transport, sockets } = setup(t, () => {
    if (++attempts === 1) transport.openTCP('example.org', 443);
    return 'fresh';
  });
  transport.preconnect();
  await settle();
  assert.equal(attempts, 1);
  assert.equal(sockets.length, 1);
  sockets[0].receive(handshake);
  await settle();
  assert.equal(sockets[0].packets.filter((packet) => packet[0] === 1).length, 1);
});

const tokensSent = (socket) =>
  socket.packets.filter((p) => p[0] === 16).map((p) => Buffer.from(p.subarray(5)).toString());

test('a fresh token goes over the WebSocket that asked for it, not over a later one', async (t) => {
  let calls = 0;
  let release;
  const late = new Promise((resolve) => {
    release = resolve;
  });
  const { transport, sockets } = setup(t, () => (++calls === 3 ? late : `token ${calls}`));
  transport.preconnect();
  await settle();
  sockets[0].receive(handshake);
  sockets[0].receive(tokenRequest);
  await settle();
  assert.deepEqual(tokensSent(sockets[0]), ['token 2']);
  sockets[0].receive(tokenRequest);
  await settle();
  // Long after the last drop: reconnects at once
  t.mock.timers.tick(5000);
  sockets[0].onclose();
  await settle();
  sockets[1].receive(handshake);
  release('late');
  await settle();
  assert.deepEqual(sockets.map(tokensSent), [['token 2'], []]);
});

test('without a token the answer is empty, a provider that fails gives none', async (t) => {
  const { transport, sockets } = setup(t);
  transport.preconnect();
  await settle();
  sockets[0].receive(handshake);
  sockets[0].receive(tokenRequest);
  await settle();
  assert.deepEqual(tokensSent(sockets[0]), ['']);
  t.mock.timers.reset();
  let calls = 0;
  const failing = setup(t, () => {
    if (++calls > 1) throw new Error('no token');
    return 'first';
  });
  failing.transport.preconnect();
  await settle();
  failing.sockets[0].receive(handshake);
  failing.sockets[0].receive(tokenRequest);
  await settle();
  assert.equal(calls, 2);
  assert.deepEqual(tokensSent(failing.sockets[0]), []);
  assert.equal(failing.transport.connected, true);
});

/** A transport with several open WebSockets, long after their last drop. */
async function severalOpen(t, connections) {
  const { transport, sockets } = setup(t, undefined, connections);
  transport.preconnect();
  await settle();
  for (const socket of sockets) socket.receive(handshake);
  await settle();
  t.mock.timers.tick(5000);
  return { transport, sockets, states: connectionLog(transport) };
}

// Firefox tries one WebSocket to a host at a time and delays the others after a failure: the relay
// may be back before they had their turn
test('all WebSockets lost: offline with the first attempt that fails, online with the first that opens', async (t) => {
  const { transport, sockets, states } = await severalOpen(t, 3);
  for (const socket of sockets.slice()) socket.onclose();
  await settle();
  assert.equal(sockets.length, 6, 'each reconnects at once');
  assert.deepEqual(states, [], 'no attempt has failed yet');
  const closed = [];
  transport.openTCP('example.org', 443).onclose = (reason) => closed.push(reason);
  sockets[3].onclose();
  await settle();
  assert.deepEqual(closed, ['transport-down']);
  assert.deepEqual(states, [false]);
  sockets[4].receive(handshake);
  assert.deepEqual(states, [false, true]);
  sockets[5].receive(handshake);
  assert.deepEqual(states, [false, true]);
});

test('one WebSocket out of reach: a short drop of the other is no loss of the network', async (t) => {
  const { sockets, states } = await severalOpen(t, 2);
  sockets[0].onclose();
  await settle();
  sockets[2].onclose();
  sockets[1].onclose();
  await settle();
  sockets[3].receive(handshake);
  assert.deepEqual(states, []);
});

test('a stream takes an open WebSocket before one that still connects', async (t) => {
  const { transport, sockets } = await severalOpen(t, 2);
  sockets[0].onclose();
  await settle();
  const events = [];
  for (const port of [80, 443]) {
    const stream = transport.openTCP('example.org', port);
    stream.onopen = () => events.push('open');
    stream.onclose = (reason) => events.push(reason);
  }
  await settle();
  sockets[2].onclose();
  await settle();
  assert.deepEqual(events, ['open', 'open']);
});

test('host offline probes open links at once and keeps the ones that answer', async (t) => {
  const host = new EventTarget();
  globalThis.addEventListener = host.addEventListener.bind(host);
  globalThis.removeEventListener = host.removeEventListener.bind(host);
  try {
    const { transport, sockets } = await severalOpen(t, 2);
    const closed = [];
    for (const port of [80, 443])
      transport.openTCP('example.org', port).onclose = (reason) => closed.push([port, reason]);
    await settle();
    host.dispatchEvent(new Event('offline'));
    for (const socket of sockets)
      assert.deepEqual([...socket.packets.at(-1)], [1, 2, 0, 0, 0, 1, 0, 0]);
    sockets[1].receive(Uint8Array.of(4, 2, 0, 0, 0, 0x41).buffer);
    t.mock.timers.tick(4999);
    assert.deepEqual(closed, []);
    t.mock.timers.tick(1);
    assert.deepEqual(closed, [[80, 'transport-down']]);
    assert.equal(transport.connected, true);
    transport.close();
  } finally {
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
  }
});
