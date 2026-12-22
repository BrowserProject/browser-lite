// Drive the transport clock without racing real network or browser timers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { WispTransport } from '../dist/index.js';

const handshake = Uint8Array.of(3, 0, 0, 0, 0, 128, 0, 0, 0).buffer;
/** No room for new streams: the relay asks to move to another WebSocket. */
const leave = Uint8Array.of(3, 0, 0, 0, 0, 0, 0, 0, 0).buffer;

function setup(t, token) {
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
    const transport = new WispTransport({ connections: 1, url: 'ws://relay.invalid/', token });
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

/** Streams opened on a socket. */
const connects = (socket) => socket.packets.filter((packet) => packet[0] === 1).length;

test('streams move to the next WebSocket once it is ready, the old one ends with its last', async (t) => {
  const { transport, sockets } = setup(t);
  const first = transport.openTCP('example.org', 443);
  await settle();
  sockets[0].receive(handshake);
  await settle();
  sockets[0].receive(leave);
  sockets[0].receive(leave);
  await settle();
  assert.equal(sockets.length, 2, 'one replacement');
  transport.openTCP('example.org', 443).close();
  await settle();
  const second = transport.openTCP('example.org', 443);
  await settle();
  assert.deepEqual(sockets.map(connects), [2, 0], 'nobody waits for the new one');
  sockets[1].receive(handshake);
  transport.openTCP('example.org', 443);
  await settle();
  assert.deepEqual(sockets.map(connects), [2, 1]);
  first.close();
  assert.equal(sockets[0].readyState, 1);
  second.close();
  assert.equal(sockets[0].readyState, 2);
  assert.equal(transport.connected, true);
});

test('an old WebSocket that breaks before the next is ready: new streams wait for it', async (t) => {
  const { transport, sockets } = setup(t);
  const states = [];
  transport.addEventListener('connectedchange', () => states.push(transport.connected));
  const events = [];
  transport.openTCP('example.org', 443).onclose = (reason) => {
    events.push(reason);
    const next = transport.openTCP('example.org', 443);
    next.onopen = () => events.push('open');
    next.onclose = (ended) => events.push(ended);
  };
  await settle();
  sockets[0].receive(handshake);
  await settle();
  sockets[0].receive(leave);
  await settle();
  sockets[0].onclose();
  await settle();
  assert.equal(sockets.length, 2);
  sockets[1].receive(handshake);
  await settle();
  assert.deepEqual(events, ['transport-down', 'open']);
  assert.deepEqual(states, []);
});
