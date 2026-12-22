// Name resolution of the relay with a DNS server on loopback: independent of libuv's thread pool,
// deadline, cancellation, shared and cached lookups, the hosts file, the bound of pending lookups
// per connection, and private addresses in an answer (DNS rebinding).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { NameResolver } from '../dist/wisp/resolver.js';
import { dnsServer, sleep, startRelays, tcpServer } from './helpers.mjs';
import { CLOSE, CONTINUE, DATA, open } from './wisp-client.mjs';

const UNREACHABLE_HOST = 0x42;
const BLOCKED = 0x48;
const THROTTLED = 0x49;
const V6 = '20010db8000000000000000000000001';

const BOTH = [
  { address: '2001:db8::1', family: 6 },
  { address: '127.0.0.1', family: 4 },
];

let dns;
let echo;
let failing = true;
before(async () => {
  dns = await dnsServer(async (name, type) => {
    if (name.startsWith('silent')) return null;
    if (name === 'half.test' && type === 'AAAA') return null;
    if (name === 'missing.test') return [];
    if (type === 'AAAA') return name.startsWith('both') ? [{ address: V6, ttl: 60 }] : [];
    if (name === 'both-late.test') await sleep(800);
    if (name === 'both-lost.test' && asked(name, 'A') === 1) return null;
    if (name === 'both-silent.test') return null;
    if (name === 'both-failing.test' && failing) return 'failure';
    return [{ address: '127.0.0.1', ttl: name === 'short.test' ? 1 : 60 }];
  });
  echo = await tcpServer((socket) => socket.on('error', () => {}).pipe(socket));
});
after(async () => {
  await dns.close();
  echo.server.close();
});

const resolver = (options) =>
  new NameResolver({ servers: [dns.address], hostsFile: null, timeoutMs: 10000, ...options });
const resolve = (names, name, signal = new AbortController().signal) => names.resolve(name, signal);
const asked = (name, type = '') =>
  dns.queries.filter((query) => query.startsWith(type) && query.endsWith(` ${name}`)).length;
const relay = (policy) => ({
  authorize: () => true,
  dnsServers: [dns.address],
  policy: { allowPrivateAddresses: true, ports: 'any', ...policy },
});

test('names resolve while the thread pool is busy', async () => {
  const stack = await startRelays([relay()]);
  const client = await open(stack.url());
  let busy = 8;
  // What names whose DNS server never answers did to dns.lookup: every thread waits
  const blocked = Array.from(
    { length: busy },
    () =>
      new Promise((done) =>
        crypto.pbkdf2('x', 'y', 1000000, 64, 'sha512', () => {
          busy--;
          done();
        }),
      ),
  );
  try {
    client.connectTCP(1, 'localhost', echo.port);
    client.connectTCP(2, 'one.test', echo.port);
    for (const id of [1, 2]) {
      client.send(DATA, id, Buffer.from('hi'));
      assert.ok(await client.waitFor((p) => p.type === DATA && p.streamId === id), `stream ${id}`);
    }
    assert.ok(busy > 4, 'the pool was still full');
  } finally {
    await client.close();
    await stack.close();
    await Promise.all(blocked);
  }
});

test('both families, IPv6 first; a missing name has no addresses', async () => {
  const names = resolver();
  assert.deepEqual(await resolve(names, 'both.test'), BOTH);
  assert.deepEqual(await resolve(names, 'missing.test'), []);
});

test('a family whose query is never answered holds the other one up only briefly', async () => {
  const started = Date.now();
  assert.deepEqual(await resolve(resolver(), 'half.test'), [{ address: '127.0.0.1', family: 4 }]);
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

test('IPv6 addresses alone wait for IPv4: a late answer, a lost query, the deadline', async () => {
  const names = resolver();
  const silent = resolve(resolver({ timeoutMs: 1500 }), 'both-silent.test');
  assert.deepEqual(await resolve(names, 'both-late.test'), BOTH);
  assert.deepEqual(await resolve(names, 'both-lost.test'), BOTH);
  assert.deepEqual(await silent, BOTH.slice(0, 1));
});

test('IPv6 addresses alone are not remembered when the IPv4 query failed', async () => {
  const names = resolver();
  assert.deepEqual(await resolve(names, 'both-failing.test'), BOTH.slice(0, 1));
  failing = false;
  assert.deepEqual(await resolve(names, 'both-failing.test'), BOTH);
});

test('deadline for a name whose server never answers', async () => {
  const started = Date.now();
  assert.deepEqual(await resolve(resolver({ timeoutMs: 300 }), 'silent-deadline.test'), []);
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

test('lookups are shared, cached for the TTL of the records and bounded', async () => {
  const names = resolver();
  await Promise.all([resolve(names, 'cached.test'), resolve(names, 'cached.test')]);
  await resolve(names, 'cached.test');
  assert.equal(asked('cached.test'), 2, 'one query per family');
  await resolve(names, 'short.test');
  await sleep(1100);
  await resolve(names, 'short.test');
  assert.equal(asked('short.test'), 4, 'asked again after the TTL');
  for (let i = 0; i < 1000; i++) await resolve(names, `many${i}.test`);
  await resolve(names, 'cached.test');
  assert.equal(asked('cached.test'), 4, 'the oldest entry made room');
});

test('a cancelled lookup rejects at once and asks no more; others keep theirs', async () => {
  const names = resolver();
  const [first, second] = [new AbortController(), new AbortController()];
  const lookups = [first, second].map(({ signal }) => resolve(names, 'silent-abort.test', signal));
  await sleep(100);
  first.abort();
  await assert.rejects(lookups[0]);
  const state = await Promise.race([lookups[1], sleep(100).then(() => 'pending')]);
  assert.equal(state, 'pending', 'the other one still waits');
  second.abort();
  await assert.rejects(lookups[1]);
  const queries = asked('silent-abort.test');
  await sleep(3000);
  assert.equal(asked('silent-abort.test'), queries, 'no retry');
  await assert.rejects(resolve(names, 'one.test', first.signal), 'already aborted');
});

test('hosts file only when given; localhost never asks the DNS server', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-hosts-'));
  const hostsFile = path.join(dir, 'hosts');
  fs.writeFileSync(hostsFile, '# comment\n10.0.0.1  Box.test box # box2\n::1 box\nbad entry\n');
  try {
    const names = resolver({ hostsFile });
    assert.deepEqual(await resolve(names, 'box'), [
      { address: '10.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ]);
    assert.deepEqual(await resolve(names, 'box.test'), [{ address: '10.0.0.1', family: 4 }]);
    assert.equal(asked('box.test'), 0);
    assert.deepEqual(await resolve(resolver(), 'box.test'), [{ address: '127.0.0.1', family: 4 }]);
    const loopback = [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ];
    assert.deepEqual(await resolve(resolver(), 'localhost'), loopback);
    assert.deepEqual(await resolve(resolver(), 'app.localhost'), loopback);
    assert.equal(asked('localhost') + asked('app.localhost'), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a bound of names one connection may look up at a time', async () => {
  const stack = await startRelays([relay({ lookupsPerConnection: 2, lookupTimeoutMs: 1500 })]);
  const client = await open(stack.url());
  const other = await open(stack.url());
  try {
    client.connectTCP(1, 'silent1.test', 80);
    client.connectTCP(2, 'silent2.test', 80);
    client.connectTCP(3, 'Silent2.test.', 80);
    client.connectTCP(4, 'silent3.test', 80);
    assert.equal(await client.closeReason(4, 1000), THROTTLED);
    client.connectTCP(5, '127.0.0.1', echo.port);
    client.send(DATA, 5, Buffer.from('x'));
    assert.ok(await client.waitFor((p) => p.type === DATA && p.streamId === 5), 'addresses go on');
    other.connectTCP(1, 'one.test', echo.port);
    other.send(DATA, 1, Buffer.from('x'));
    assert.ok(await other.waitFor((p) => p.type === DATA && p.streamId === 1), 'others too');
    client.send(CLOSE, 1, Buffer.from([2]));
    client.connectTCP(6, 'one.test', echo.port);
    client.send(DATA, 6, Buffer.from('x'));
    assert.ok(await client.waitFor((p) => p.type === DATA && p.streamId === 6), 'place freed');
    for (const id of [2, 3]) assert.equal(await client.closeReason(id), UNREACHABLE_HOST);
  } finally {
    await client.close();
    await other.close();
    await stack.close();
  }
});

test('only names that need a DNS query count against that bound', async () => {
  const stack = await startRelays([relay({ lookupsPerConnection: 1 })]);
  const client = await open(stack.url());
  try {
    client.connectTCP(1, 'known.test', echo.port);
    client.send(DATA, 1, Buffer.from('x'));
    assert.ok(await client.waitFor((p) => p.type === DATA && p.streamId === 1));
    const targets = ['a.localhost', 'b.localhost', 'known.test', '127.0.0.1', 'two.test'];
    // One segment, so the relay reads all of them before the first one connects
    client.ws._socket.cork();
    for (const [i, name] of targets.entries()) {
      client.connectTCP(i + 2, name, echo.port);
      client.send(DATA, i + 2, Buffer.from('x'));
    }
    client.ws._socket.uncork();
    for (const [i, name] of targets.entries()) {
      const answer = await client.waitFor((p) => p.type !== CONTINUE && p.streamId === i + 2);
      assert.equal(answer?.type, DATA, name);
    }
  } finally {
    await client.close();
    await stack.close();
  }
});

test('a public name with a private address is blocked, also from the cache', async () => {
  const stack = await startRelays([relay({ allowPrivateAddresses: false })]);
  const client = await open(stack.url());
  try {
    for (const id of [1, 2]) {
      client.connectTCP(id, 'rebound.test', echo.port);
      assert.equal(await client.closeReason(id), BLOCKED);
    }
  } finally {
    await client.close();
    await stack.close();
  }
});
