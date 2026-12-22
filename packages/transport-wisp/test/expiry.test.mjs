// The tokens of a transport expire while pages load: the relay gets fresh ones over the same
// WebSockets, so no stream notices and the transport never holds more than its connections.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { authorizeToken, signToken } from '@browser-lite/server/token';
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

const SECRET = 'test-secret-0123456789abcdef0123456789';
const sign = (ttlSeconds) => signToken({ secret: SECRET, ttlSeconds, audience: 'relay' });

let echo;
before(async () => {
  echo = await tcpServer((socket) => socket.on('error', () => {}).pipe(socket));
});
after(() => echo.server.close());

/** Patience for an answer: a stream must not end, how fast it answers depends on the machine. */
const ANSWER_MS = 30000;

/** What happens to a stream: how it ended, and whether it still answers. */
function watchStream(stream) {
  const state = { stream, ended: null };
  stream.onclose = (reason) => {
    state.ended = reason;
  };
  state.answers = () => {
    const answered = new Promise((resolve) => {
      stream.ondata = () => resolve(true);
    });
    stream.send(new Uint8Array([2]));
    return within(answered, ANSWER_MS, false);
  };
  return state;
}

// Permissions of 2 s, a grace time of 5 s and new long-lived streams all the time: with a WebSocket
// per permission the old ones would pile up to the limit per address
test('short tokens: every stream lives on, over the same WebSockets', async () => {
  let tokens = 0;
  const authorize = () => {
    tokens++;
    return { expires: Date.now() + 2000 };
  };
  const relay = await startRelay({ authorize, policy: { expiryGraceMs: 5000 } });
  const proxy = await startProxy(relay.port, { delayMs: 150 });
  const transport = new WispTransport({ url: proxy.url });
  const states = connectionLog(transport);
  const errors = [];
  transport.addEventListener('error', (event) => errors.push(event.reason));
  const held = [];
  const failed = [];
  let most = 0;
  const request = async () => {
    const stream = await echoStream(transport, '127.0.0.1', echo.port, ANSWER_MS);
    if (!stream) failed.push('request');
    stream?.close();
  };
  const hold = async () => {
    const stream = await echoStream(transport, '127.0.0.1', echo.port, ANSWER_MS);
    if (stream) held.push(watchStream(stream));
    else failed.push('held stream');
  };
  try {
    transport.preconnect();
    const running = [];
    const end = Date.now() + 15000;
    for (let i = 0; Date.now() < end; i++) {
      running.push(request());
      if (i % 20 === 0) running.push(hold());
      most = Math.max(most, proxy.connections());
      await sleep(50);
    }
    await Promise.all(running);
    assert.deepEqual(failed, []);
    assert.equal(most, 3, 'WebSockets of the transport');
    assert.ok(held.length > 6);
    assert.deepEqual(
      held.map(({ ended }) => ended).filter((reason) => reason !== null),
      [],
      'no held stream ended',
    );
    assert.ok((await Promise.all(held.map((state) => state.answers()))).every(Boolean));
    assert.deepEqual([states, errors], [[], []]);
    assert.ok(tokens > 9, `${tokens} tokens`);
  } finally {
    transport.close();
    proxy.close();
    await relay.stop();
  }
});

// The user was signed out: what is open goes on for the grace time, then the page hears why
test('a token that is not renewed ends the connection after the grace time', async () => {
  let checks = 0;
  const authorize = () => ++checks === 1 && { expires: Date.now() + 2000 };
  const relay = await startRelay({ authorize, policy: { expiryGraceMs: 4000 } });
  const transport = new WispTransport({ url: relay.url, connections: 1, token: () => 'old' });
  const errors = [];
  transport.addEventListener('error', (event) => errors.push(event.reason));
  try {
    const state = watchStream(await echoStream(transport, '127.0.0.1', echo.port));
    await sleep(3000);
    assert.ok(await state.answers(), 'served meanwhile');
    assert.deepEqual(errors, []);
    assert.ok(await waitUntil(() => state.ended !== null, 6000));
    assert.equal(state.ended, 'reset');
    assert.ok(await waitUntil(() => errors.length > 0, 3000));
    assert.deepEqual(errors, ['unauthorized']);
  } finally {
    transport.close();
    await relay.stop();
  }
});

test('the relay asks again when a token could not be fetched', async () => {
  const authorize = authorizeToken({ secret: SECRET, audience: 'relay' });
  const relay = await startRelay({ authorize, policy: { expiryGraceMs: 25000 } });
  let calls = 0;
  const token = async () => {
    if (++calls === 2) throw new Error('offline for a moment');
    return sign(calls === 1 ? 4 : 60);
  };
  const transport = new WispTransport({ url: relay.url, connections: 1, token });
  try {
    const state = watchStream(await echoStream(transport, '127.0.0.1', echo.port));
    assert.ok(await waitUntil(() => calls === 3, 30000), `${calls} calls`);
    await sleep(12000);
    assert.equal(state.ended, null);
    assert.ok(await state.answers());
    assert.equal(calls, 3);
  } finally {
    transport.close();
    await relay.stop();
  }
});
