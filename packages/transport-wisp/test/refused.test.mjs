// A relay that answers but refuses the WebSocket (too many connections of one address) is told
// apart from one that cannot be reached: the page learns that it is not offline.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WispTransport } from '../dist/index.js';
import { closedPort, sleep, startRelay, waitUntil } from './helpers.mjs';

/** Reasons of the `error` events of a transport. */
function errorLog(transport) {
  const reasons = [];
  transport.addEventListener('error', (event) => reasons.push(event.reason));
  return reasons;
}

test('a relay at its connection limit: error event refused, connected once there is room', async () => {
  const relay = await startRelay({ policy: { connectionsPerIp: 1 } });
  const first = new WispTransport({ connections: 1, url: relay.url });
  const second = new WispTransport({ connections: 1, url: relay.url });
  const errors = errorLog(second);
  let connected = false;
  try {
    first.preconnect();
    await sleep(500);
    second.preconnect();
    assert.ok(await waitUntil(() => errors.length > 0, 10000), 'error event');
    assert.deepEqual(errors, ['refused']);
    assert.equal(second.connected, false);
    second.addEventListener('connectedchange', () => {
      connected = second.connected;
    });
    first.close();
    assert.ok(await waitUntil(() => connected, 15000), 'connects once there is room');
  } finally {
    first.close();
    second.close();
    await relay.stop();
  }
});

test('refused extra WebSockets of a connected transport are no error', async () => {
  const relay = await startRelay({ policy: { connectionsPerIp: 1 } });
  const transport = new WispTransport({ connections: 3, url: relay.url });
  const errors = errorLog(transport);
  try {
    transport.preconnect();
    await sleep(3500);
    assert.deepEqual(errors, []);
    assert.equal(transport.connected, true);
  } finally {
    transport.close();
    await relay.stop();
  }
});

test('a relay out of reach stays offline without an error', async () => {
  const transport = new WispTransport({
    connections: 1,
    url: `ws://127.0.0.1:${await closedPort()}/wisp/`,
  });
  const errors = errorLog(transport);
  try {
    transport.preconnect();
    await sleep(3500);
    assert.deepEqual(errors, []);
    assert.equal(transport.connected, false);
  } finally {
    transport.close();
  }
});
