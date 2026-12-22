// When the relay drops a client that answers no ping: a slow one lives while its data drains.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { RelayMetrics } from '../dist/metrics.js';
import { resolvePolicy } from '../dist/policy.js';
import { WispConnection } from '../dist/wisp/connection.js';

const PING_MS = 30000;

/** A WebSocket with a full buffer that answers nothing. */
class Silent extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 1000000;
  dropped = false;
  send() {}
  ping() {}
  terminate() {
    this.dropped = true;
  }
}

test('a silent client is dropped once nothing drains any more', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const ws = new Silent();
  new WispConnection(ws, {
    policy: resolvePolicy(),
    allowAddress: () => false,
    resolver: null,
    metrics: new RelayMetrics(),
    logger: console,
    expires: undefined,
  });
  for (let i = 0; i < 5; i++) {
    ws.bufferedAmount -= 100000;
    t.mock.timers.tick(PING_MS);
    assert.equal(ws.dropped, false, `drains (${i})`);
  }
  t.mock.timers.tick(PING_MS);
  assert.equal(ws.dropped, true);
});
