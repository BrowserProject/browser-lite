// What keeps a relay connection: only what comes from the client. The real relay and real sockets,
// with the clock of the relay in the hands of the test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startRelays, tcpServer } from './helpers.mjs';
import { DATA, open } from './wisp-client.mjs';

const LIMIT = 16;

/** A relay, and targets that answer with `response`, or with nothing and stay open. */
async function setup(t, response) {
  const targets = new Set();
  const target = await tcpServer((socket) => {
    targets.add(socket);
    socket.on('error', () => {}).on('close', () => targets.delete(socket));
    if (response) socket.end(response);
    else socket.resume();
  });
  const policy = { allowPrivateAddresses: true, ports: 'any', connectionsPerIp: LIMIT };
  const stack = await startRelays([{ authorize: () => true, policy }]);
  t.after(async () => {
    await stack.close();
    target.server.close();
  });
  // Before the connections: their intervals follow this clock
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  return { stack, target, targets };
}

/** Lets `seconds` pass for the relay, with time to send and receive in between. */
async function advance(t, seconds) {
  for (let i = 0; i < seconds; i++) {
    t.mock.timers.tick(1000);
    await pause(5);
  }
}

async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await pause(10);
  return condition();
}

test('vanished clients with open streams free their places and targets', async (t) => {
  const { stack, target, targets } = await setup(t);
  const clients = await Promise.all(Array.from({ length: LIMIT }, () => open(stack.url())));
  for (const client of clients) client.connectTCP(1, '127.0.0.1', target.port);
  assert.ok(await until(() => targets.size === LIMIT), 'streams are open');
  assert.equal((await open(stack.url())).status, 429);
  // No FIN, and what the relay sends still fits into the buffers of the operating system
  for (const client of clients) client.ws.pause();
  await advance(t, 61);
  assert.ok(await until(() => targets.size === 0), `${targets.size} targets held`);
  const next = await open(stack.url());
  assert.ok(next.ws, `refused with ${next.status}`);
  for (const client of clients) client.ws.terminate();
  await next.close();
});

test('a client that only answers pings stays', async (t) => {
  const { stack, target, targets } = await setup(t);
  const client = await open(stack.url());
  client.connectTCP(1, '127.0.0.1', target.port);
  assert.ok(await until(() => targets.size === 1));
  await advance(t, 200);
  assert.equal(client.closeCode, null);
  await client.close();
});

// About 60 KB/s: minutes of data wait in front of a ping sent after them
test('a slow client that acknowledges nothing receives everything', async (t) => {
  const response = Buffer.alloc(12 * 1024 * 1024, 'x');
  const { stack, target } = await setup(t, response);
  const client = await open(stack.url());
  client.ws.on('message', () => client.ws.pause());
  client.connectTCP(1, '127.0.0.1', target.port);
  const received = () =>
    client.packets.reduce((sum, p) => sum + (p.type === DATA ? p.payload.length : 0), 0);
  let seconds = 0;
  while (received() < response.length && client.closeCode === null && seconds < 1000) {
    await advance(t, 1);
    if (received() < seconds * 60000) client.ws.resume();
    seconds++;
  }
  assert.equal(received(), response.length, `after ${seconds} s, closed: ${client.closeCode}`);
  assert.ok(seconds > 180, `took ${seconds} s`);
  client.ws.resume();
  await client.close();
});
