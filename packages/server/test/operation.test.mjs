// What operators see: the readiness check with the profile store, the counters of the relay in
// Prometheus' text format on their own address, and logs without tokens and target hosts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  closedPort,
  dnsServer,
  request,
  sleep,
  startCli,
  startRelays,
  stopCli,
  tcpServer,
} from './helpers.mjs';
import { CLOSE, DATA, open, withToken } from './wisp-client.mjs';

const TOKEN = 'test-token-0123456789abcdef';

/** The samples of a text in Prometheus' format: { 'name{labels}': value }. */
function samples(text) {
  const values = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-z_]+(?:\{[a-z]+="[^"]*"\})?) ([\d.e+-]+)$/.exec(line);
    assert.ok(match, `not a sample: ${line}`);
    values[match[1].replace('browser_lite_relay_', '')] = Number(match[2]);
  }
  return values;
}

test('counters of connections, streams, bytes, refusals and lookups', async () => {
  const echo = await tcpServer((socket) => socket.on('error', () => {}).pipe(socket));
  const dns = await dnsServer((name, type) =>
    type === 'A' && name === 'known.test' ? [{ address: '127.0.0.1', ttl: 60 }] : [],
  );
  const stack = await startRelays([
    {
      authorize: (req) => req.headers['x-token'] === TOKEN,
      dnsServers: [dns.address],
      policy: { allowPrivateAddresses: true, ports: 'any', connectionsPerIp: 1 },
    },
  ]);
  const [relay] = stack.relays;
  const headers = { 'x-token': TOKEN };
  try {
    assert.equal(samples(relay.metrics()).connections, 0);
    assert.equal((await open(stack.url())).status, 4401);
    assert.equal((await open(stack.url(), { origin: 'https://evil.example' })).status, 403);
    const client = await open(stack.url(), { headers });
    assert.equal((await open(stack.url(), { headers })).status, 429);
    client.connectTCP(1, 'known.test', echo.port);
    client.send(DATA, 1, Buffer.from('hello'));
    assert.ok(await client.waitFor((p) => p.type === DATA && p.streamId === 1));
    client.connectTCP(2, 'unknown.test', echo.port);
    client.connectTCP(3, '127.0.0.1', await closedPort());
    // The question whether the connection lives is no stream
    client.connectTCP(4, '', 0);
    for (const id of [2, 3, 4]) assert.notEqual(await client.closeReason(id), null);
    const busy = samples(relay.metrics());
    assert.equal(busy.connections, 1);
    assert.equal(busy.connections_total, 1);
    assert.equal(busy.streams, 1);
    assert.equal(busy.streams_total, 3);
    assert.equal(busy['refused_connections_total{reason="unauthorized"}'], 1);
    assert.equal(busy['refused_connections_total{reason="origin"}'], 1);
    assert.equal(busy['refused_connections_total{reason="address-limit"}'], 1);
    assert.equal(busy['failed_streams_total{reason="name-not-resolved"}'], 1);
    assert.equal(busy['failed_streams_total{reason="refused"}'], 1);
    assert.equal(busy['failed_streams_total{reason="invalid"}'], undefined);
    assert.equal(busy['bytes_total{direction="to-target"}'], 5);
    assert.equal(busy['bytes_total{direction="to-client"}'], 5);
    assert.equal(busy.lookup_seconds_count, 2);
    assert.equal(busy['lookup_seconds_bucket{le="+Inf"}'], 2);
    assert.ok(busy.lookup_seconds_sum > 0);
    client.send(CLOSE, 1, Buffer.from([2]));
    await client.close();
    await sleep(100);
    const idle = samples(relay.metrics());
    assert.equal(idle.connections, 0);
    assert.equal(idle.streams, 0);
    assert.equal(idle.connections_total, 1);
  } finally {
    await stack.close();
    await dns.close();
    echo.server.close();
  }
});

test('METRICS_ADDRESS serves them apart from the site; logs name no target and no token', async () => {
  const port = await closedPort();
  const cli = await startCli({ RELAY_TOKEN: TOKEN, METRICS_ADDRESS: `127.0.0.1:${port}` });
  try {
    const client = await open(`ws://127.0.0.1:${cli.port}/wisp/`, { protocols: withToken(TOKEN) });
    client.connectTCP(1, 'private-target.invalid', 443);
    client.connectTCP(2, '127.0.0.1', 443);
    for (const id of [1, 2]) assert.notEqual(await client.closeReason(id, 12000), null);
    const metrics = await request(port, '/metrics');
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers['content-type'], /^text\/plain; version=0\.0\.4/);
    assert.equal(samples(metrics.body.toString()).connections, 1);
    assert.equal((await request(port, '/')).status, 404);
    assert.equal((await request(cli.port, '/metrics')).status, 404, 'not on the public port');
    await client.close();
    for (const secret of [TOKEN, 'private-target'])
      assert.ok(!(cli.log + metrics.body).includes(secret), secret);
  } finally {
    assert.equal((await stopCli(cli)).code, 0);
  }
  assert.equal((await startCli({ METRICS_ADDRESS: 'nonsense' })).code, 1);
});

test('/readyz: 200 while the profile can be written, else 503; /healthz stays 200', async () => {
  const plain = await startCli();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-ready-'));
  const cli = await startCli({ PROFILE_DIR: path.join(dir, 'profile') });
  const status = async (urlPath) => (await request(cli.port, urlPath)).status;
  try {
    assert.equal((await request(plain.port, '/readyz')).status, 200, 'without profile');
    assert.equal(await status('/readyz'), 200);
    fs.rmSync(path.join(dir, 'profile'), { recursive: true });
    // The answer is kept for a moment
    await sleep(2100);
    assert.equal(await status('/readyz'), 503);
    assert.equal(await status('/healthz'), 200);
  } finally {
    await stopCli(plain);
    await stopCli(cli);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
