// Clients the relay refuses: a refused token (upgrade completed, close code 4401) with a client
// that sends garbage or never answers, and the limit per client address (IPv6 by /64, refused
// clients do not count).
import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { sleep, startCli, startRelays, stopCli, waitUntil, within } from './helpers.mjs';
import { open, withToken } from './wisp-client.mjs';

const TOKEN = 'test-token-0123456789abcdef';

/** A client that upgrades without a WebSocket library and then does nothing by itself. */
async function silentClient(port, path = '/wisp/') {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  const closed = new Promise((resolve) => socket.once('close', resolve));
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
  );
  const answer = await new Promise((resolve) => socket.once('data', resolve));
  assert.match(answer.toString('latin1'), /^HTTP\/1\.1 101 /);
  return { socket, closed };
}

const byToken = (req) => req.headers['x-token'] === TOKEN;

test('a refused client that sends a malformed frame does not end the process', async () => {
  const stack = await startRelays([{ authorize: byToken }]);
  const uncaught = [];
  const record = (error) => uncaught.push(error);
  process.on('uncaughtException', record);
  try {
    const { socket, closed } = await silentClient(stack.port);
    socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    assert.notEqual(await within(closed, 3000, 'open'), 'open');
    assert.deepEqual(uncaught, []);
    const client = await open(stack.url(), { headers: { 'x-token': TOKEN } });
    assert.ok(client.ws, 'the relay still accepts');
    await client.close();
  } finally {
    process.off('uncaughtException', record);
    await stack.close();
  }
});

test('a refused client that never answers is disconnected soon', async () => {
  const stack = await startRelays([{ authorize: () => false }]);
  try {
    const { closed } = await silentClient(stack.port);
    assert.notEqual(await within(closed, 3000, 'open'), 'open');
  } finally {
    await stack.close();
  }
});

test('SIGTERM does not wait for a refused client that never answers', async () => {
  const cli = await startCli({ RELAY_TOKEN: TOKEN });
  await silentClient(cli.port);
  const started = Date.now();
  assert.equal((await stopCli(cli)).code, 0);
  assert.ok(Date.now() - started < 900, `${Date.now() - started} ms`);
});

test('close() ends a client whose authorization is still pending', async () => {
  const stack = await startRelays([{ authorize: () => new Promise(() => {}) }]);
  const socket = net.connect(stack.port, '127.0.0.1');
  const closed = new Promise((resolve) => socket.once('close', resolve));
  socket.on('error', () => {});
  socket.write(
    'GET /wisp/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
  );
  await sleep(200);
  assert.notEqual(await within(stack.close(), 2000, 'hangs'), 'hangs');
  await closed;
});

test('refused clients leave the places of their address to accepted ones', async () => {
  const stack = await startRelays([{ authorize: byToken, policy: { connectionsPerIp: 2 } }]);
  const accepted = () => open(stack.url(), { headers: { 'x-token': TOKEN } });
  try {
    for (let i = 0; i < 4; i++) await silentClient(stack.port);
    const clients = await Promise.all([accepted(), accepted()]);
    assert.ok(
      clients.every((client) => client.ws),
      'two places are free',
    );
    assert.equal((await accepted()).status, 429, 'the limit still holds');
    for (const client of clients) await client.close();
  } finally {
    await stack.close();
  }
});

test('the limit holds when authorizations overlap', async () => {
  const stack = await startRelays([
    { authorize: () => sleep(100).then(() => true), policy: { connectionsPerIp: 2 } },
  ]);
  try {
    const clients = await Promise.all(Array.from({ length: 4 }, () => open(stack.url())));
    assert.equal(clients.filter((client) => client.ws).length, 2);
    assert.equal(clients.filter((client) => client.status === 429).length, 2);
    for (const client of clients) if (client.ws) await client.close();
  } finally {
    await stack.close();
  }
});

test('IPv6 addresses of one /64 share the limit', async () => {
  const stack = await startRelays([
    {
      authorize: () => true,
      policy: { connectionsPerIp: 1 },
      clientAddress: (req) => req.headers['x-client'],
    },
  ]);
  const as = (address) => open(stack.url(), { headers: { 'x-client': address } });
  try {
    const first = await as('2001:db8:1:2::1');
    assert.ok(first.ws);
    assert.equal((await as('2001:db8:1:2:ffff:1:2:3')).status, 429, 'same /64');
    const other = await as('2001:db8:1:3::1');
    assert.ok(other.ws, 'another /64');
    await Promise.all([first.close(), other.close()]);
    assert.ok(
      await waitUntil(async () => {
        const again = await as('2001:db8:1:2::9');
        if (again.ws) await again.close();
        return Boolean(again.ws);
      }, 2000),
      'the place is free again',
    );
  } finally {
    await stack.close();
  }
});

test('RELAY_CONNECTIONS_PER_IP and the other limits come from the environment', async () => {
  const cli = await startCli({
    RELAY_TOKEN: TOKEN,
    RELAY_ALLOW_LOCAL: '1',
    RELAY_CONNECTIONS_PER_IP: '1',
    RELAY_STREAMS_PER_HOST: '1',
  });
  const connect = () => open(`ws://127.0.0.1:${cli.port}/wisp/`, { protocols: withToken(TOKEN) });
  const target = net.createServer((socket) => socket.on('error', () => {}));
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  try {
    const client = await connect();
    assert.equal((await connect()).status, 429);
    client.connectTCP(1, '127.0.0.1', target.address().port);
    client.connectTCP(2, '127.0.0.1', target.address().port);
    assert.equal(await client.closeReason(2), 0x49);
    await client.close();
  } finally {
    await stopCli(cli);
    target.close();
  }
  for (const name of ['CONNECTIONS_PER_IP', 'STREAMS_PER_CONNECTION', 'STREAMS_PER_HOST'])
    assert.equal((await startCli({ [`RELAY_${name}`]: '0' })).code, 1, name);
});
