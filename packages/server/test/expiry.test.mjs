// A connection does not outlive its token for long: closed with 4401 once the token expired and
// no stream is open and everything is delivered, at the latest after the grace time. A client that
// acknowledges is asked to leave by itself. Static tokens never expire.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { authorizeToken, signToken } from '../dist/token.js';
import { sleep, startRelays, tcpServer, within } from './helpers.mjs';
import { CLOSE, CONTINUE, DATA, open, withToken } from './wisp-client.mjs';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const NETWORK_ERROR = 0x03;
const STATIC = 'static-token-0123456789';
/** Mostly more than the operating system takes, less than what makes the relay hold the target. */
const RESPONSE = 8 * 1024 * 1024;

let echo;
let sender;
let stack;
before(async () => {
  echo = await tcpServer((socket) => socket.on('error', () => {}).pipe(socket));
  sender = await tcpServer((socket) =>
    socket.on('error', () => {}).end(Buffer.alloc(RESPONSE, 'x')),
  );
  const policy = { allowPrivateAddresses: true, ports: 'any' };
  const soon = () => ({ expires: Date.now() + 1000 });
  stack = await startRelays([
    {
      authorize: authorizeToken({ token: STATIC, secret: SECRET, audience: 'relay' }),
      policy: { ...policy, expiryGraceMs: 4000 },
    },
    { path: '/soon/', authorize: soon, policy },
    { path: '/no-grace/', authorize: soon, policy: { ...policy, expiryGraceMs: 0 } },
    // Time for the relay to read a whole response before
    {
      path: '/no-grace-later/',
      authorize: () => ({ expires: Date.now() + 5000 }),
      policy: { ...policy, expiryGraceMs: 0 },
    },
    { path: '/expired/', authorize: () => ({ expires: Date.now() - 1 }) },
    { path: '/invalid/', authorize: () => ({ expires: 'tomorrow' }) },
    { path: '/subject/', authorize: () => ({ subject: 'user' }) },
  ]);
});
after(async () => {
  await stack.close();
  echo.server.close();
  sender.server.close();
});

const connect = (ttlSeconds) =>
  open(stack.url(), {
    protocols: withToken(
      ttlSeconds ? signToken({ secret: SECRET, ttlSeconds, audience: 'relay' }) : STATIC,
    ),
  });

test('without open streams the connection ends soon after the token', async () => {
  const client = await connect(3);
  const fixed = await connect();
  assert.ok(client.ws && fixed.ws);
  assert.equal(await within(client.closed, 6000, 'open'), 4401);
  assert.equal(fixed.closeCode, null, 'a static token has no expiry');
  await fixed.close();
});

test('an open stream keeps it until it closes, or until the grace time is over', async () => {
  const [short, long] = [await connect(3), await connect(3)];
  const started = Date.now();
  for (const client of [short, long]) client.connectTCP(1, '127.0.0.1', echo.port);
  await sleep(3500);
  long.connectTCP(2, '127.0.0.1', echo.port);
  long.send(DATA, 2, Buffer.from('still served'));
  assert.ok(await long.waitFor((p) => p.type === DATA && p.streamId === 2));
  assert.equal(short.closeCode, null);
  short.send(CLOSE, 1, Buffer.from([2]));
  assert.equal(await within(short.closed, 2500, 'open'), 4401);
  assert.equal(await within(long.closed, 8000, 'open'), 4401);
  assert.ok(Date.now() - started > 4000, 'not before the grace time');
});

// A client that reads nothing meanwhile: the response waits in the relay when its stream is closed
for (const [name, urlPath, ms] of [
  ['before the grace time ends', '/soon/', 4000],
  ['after the grace time', '/no-grace-later/', 7000],
]) {
  test(`a response on its way still arrives, ${name}`, async () => {
    const client = await open(stack.url(urlPath));
    client.connectTCP(1, '127.0.0.1', sender.port);
    client.ws.pause();
    await sleep(ms);
    client.ws.resume();
    assert.equal(await within(client.closed, 8000, 'open'), 4401);
    assert.equal(client.data(1).length, RESPONSE);
  });
}

/** A client that acknowledges what it received when told to, with a stream to the echo server. */
async function acknowledging(urlPath) {
  const client = await open(stack.url(urlPath));
  let received = 9;
  client.ws.on('message', (data) => {
    received += data.length;
  });
  const acknowledge = () => {
    const total = Buffer.alloc(4);
    total.writeUInt32LE(received);
    client.send(CONTINUE, 0, total);
  };
  acknowledge();
  client.connectTCP(1, '127.0.0.1', echo.port);
  client.send(DATA, 1, Buffer.from('x'));
  assert.ok(await client.waitFor((p) => p.type === DATA && p.streamId === 1));
  return { client, acknowledge };
}

const leave = (p) => p.type === CONTINUE && p.streamId === 0 && p.payload.readUInt32LE(0) === 0;

test('a client that acknowledges is asked to move and served until it leaves', async () => {
  const { client } = await acknowledging('/soon/');
  assert.ok(await client.waitFor(leave), 'no room for new streams');
  client.send(CLOSE, 1, Buffer.from([2]));
  await sleep(2500);
  assert.equal(client.closeCode, null, 'the client closes it');
  client.connectTCP(2, '127.0.0.1', echo.port);
  client.send(DATA, 2, Buffer.from('x'));
  assert.ok(await client.waitFor((p) => p.type === DATA && p.streamId === 2));
  await client.close();
});

test('other clients are not told', async () => {
  const client = await open(stack.url('/soon/'));
  client.connectTCP(1, '127.0.0.1', echo.port);
  assert.equal(await client.waitFor(leave, 5000), null);
  await client.close();
});

test('new streams do not hold up the end after the grace time', async () => {
  const { client } = await acknowledging('/no-grace/');
  assert.equal(await client.closeReason(1), NETWORK_ERROR);
  let id = 2;
  const timer = setInterval(() => client.connectTCP(id++, '127.0.0.1', echo.port), 50);
  assert.equal(await within(client.closed, 5000, 'open'), 4401);
  clearInterval(timer);
});

// About 400 KB/s, so the response takes longer than any timeout of a closing WebSocket. What it
// sends meanwhile must not meet a closed socket: the reset would discard what is on the way
test('a slow client that acknowledges nothing receives the whole response', async () => {
  const client = await open(stack.url('/no-grace-later/'));
  client.ws.on('message', (data) => {
    client.ws.pause();
    setTimeout(() => client.ws.resume(), data.length / 400);
  });
  const timer = setInterval(() => client.send(DATA, 99, Buffer.from('x')), 200);
  client.connectTCP(1, '127.0.0.1', sender.port);
  assert.equal(await within(client.closed, 60000, 'open'), 4401);
  clearInterval(timer);
  assert.equal(client.data(1).length, RESPONSE);
});

test('a grant that expired or is invalid is refused', async () => {
  assert.equal((await open(stack.url('/expired/'))).status, 4401);
  assert.equal((await open(stack.url('/invalid/'))).status, 4401);
  const client = await open(stack.url('/subject/'));
  assert.ok(client.ws, 'without expiry');
  await client.close();
});
