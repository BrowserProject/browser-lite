// The permission of a relay connection ends while pages load: the transport moves to a new
// WebSocket before the relay ends the old one, so no request notices.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WispTransport } from '../dist/index.js';
import {
  connectionLog,
  echoStream,
  sleep,
  startProxy,
  startRelay,
  tcpServer,
  waitUntil,
  within,
} from './helpers.mjs';

const TTL_MS = 3000;
const GRACE_MS = 4000;

const echoServer = () =>
  tcpServer((socket) => {
    socket.on('error', () => {});
    socket.pipe(socket);
  });

/** Relay whose first `count` connections expire. */
function expiringRelay(count, policy) {
  let accepted = 0;
  return startRelay({
    authorize: () => ++accepted > count || { expires: Date.now() + TTL_MS },
    policy: { expiryGraceMs: GRACE_MS, ...policy },
  });
}

test('requests across the end of three connections over a slow link all succeed', async () => {
  const echo = await echoServer();
  const relay = await expiringRelay(3);
  const proxy = await startProxy(relay.port, { delayMs: 150 });
  const transport = new WispTransport({ url: proxy.url });
  const states = connectionLog(transport);
  const errors = [];
  transport.addEventListener('error', (event) => errors.push(event.reason));
  const results = { done: 0, failed: [] };
  const request = async (started) => {
    const stream = transport.openTCP('127.0.0.1', echo.port);
    const result = await within(
      new Promise((resolve) => {
        stream.ondata = () => resolve('answered');
        stream.onclose = resolve;
        stream.onopen = () => stream.send(new Uint8Array([1]));
      }),
      20000,
      'no answer',
    );
    stream.close();
    results.done++;
    if (result !== 'answered') results.failed.push(`${Date.now() - started} ms: ${result}`);
  };
  try {
    transport.preconnect();
    // Hold every connection until its grace time is over
    const held = await Promise.all(
      Array.from({ length: 6 }, () => echoStream(transport, '127.0.0.1', echo.port)),
    );
    const ends = held.map((stream) => new Promise((resolve) => (stream.onclose = resolve)));
    const started = Date.now();
    const requests = [];
    while (Date.now() - started < TTL_MS + GRACE_MS + 5000) {
      requests.push(request(started));
      await sleep(25);
    }
    await Promise.all(requests);
    assert.deepEqual(results.failed, [], `${results.failed.length} of ${results.done} failed`);
    assert.deepEqual(await within(Promise.all(ends), 1000, 'open'), Array(6).fill('reset'));
    assert.deepEqual([states, errors], [[], []]);
    assert.ok(await waitUntil(() => proxy.connections() === 3, 3000), 'the old ones are closed');
  } finally {
    transport.close();
    proxy.close();
    await relay.stop();
    echo.server.close();
  }
});

/** A connected transport with one WebSocket, a stream it holds and how that one ended. */
async function holding(url, echoPort) {
  const transport = new WispTransport({ url, connections: 1 });
  const stream = await echoStream(transport, '127.0.0.1', echoPort);
  assert.ok(stream);
  const state = { transport, stream, ended: null };
  stream.onclose = (reason) => {
    state.ended = reason;
  };
  return state;
}

test('the old WebSocket closes with its last stream', async () => {
  const echo = await echoServer();
  const relay = await expiringRelay(1, { expiryGraceMs: 60000 });
  const proxy = await startProxy(relay.port);
  const state = await holding(proxy.url, echo.port);
  try {
    assert.ok(await waitUntil(() => proxy.connections() === 2, 8000), 'a second WebSocket');
    await sleep(500);
    assert.equal(proxy.connections(), 2);
    const echoed = new Promise((resolve) => {
      state.stream.ondata = resolve;
    });
    state.stream.send(new Uint8Array([2]));
    assert.deepEqual(await within(echoed, 5000, null), new Uint8Array([2]), 'still served');
    state.stream.close();
    assert.ok(await waitUntil(() => proxy.connections() === 1, 5000));
    assert.ok(await echoStream(state.transport, '127.0.0.1', echo.port));
    state.transport.close();
    assert.ok(await waitUntil(() => proxy.connections() === 0, 5000));
  } finally {
    state.transport.close();
    proxy.close();
    await relay.stop();
    echo.server.close();
  }
});

// The relay has no room for a second WebSocket: the old one serves until the relay ends it
test('a replacement that is refused takes over when the old WebSocket ends', async () => {
  const echo = await echoServer();
  const relay = await expiringRelay(1, { connectionsPerIp: 1 });
  const state = await holding(relay.url, echo.port);
  const states = connectionLog(state.transport);
  try {
    await sleep(TTL_MS + 2000);
    assert.equal(state.ended, null);
    assert.ok(await echoStream(state.transport, '127.0.0.1', echo.port), 'still in use');
    assert.ok(await waitUntil(() => state.ended === 'reset', 12000), 'the relay ended it');
    await sleep(1500);
    assert.ok(await echoStream(state.transport, '127.0.0.1', echo.port), 'on the next one');
    assert.deepEqual(states, [], 'never offline');
  } finally {
    state.transport.close();
    await relay.stop();
    echo.server.close();
  }
});

test('close() during a replacement ends both WebSockets', async () => {
  const echo = await echoServer();
  const relay = await expiringRelay(1, { expiryGraceMs: 60000 });
  const proxy = await startProxy(relay.port, { delayMs: 300 });
  const { transport } = await holding(proxy.url, echo.port);
  try {
    assert.ok(await waitUntil(() => proxy.connections() === 2, 8000));
    transport.close();
    assert.equal(transport.connected, false);
    assert.ok(await waitUntil(() => proxy.connections() === 0, 5000));
    await sleep(3000);
    assert.equal(proxy.connections(), 0, 'no new one');
  } finally {
    transport.close();
    proxy.close();
    await relay.stop();
    echo.server.close();
  }
});
