// When a relay connection ends: once its grant has been expired for the grace time, whatever is
// open on it, and with everything delivered that is on the way. A client that acknowledges is
// asked for a fresh token before. Static tokens never expire.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { authorizeToken, signToken } from '../dist/token.js';
import { sleep, startRelays, tcpServer, waitUntil, within } from './helpers.mjs';
import { CONTINUE, DATA, open, withToken } from './wisp-client.mjs';

const TOKEN = 0x10;
const SECRET = 'test-secret-0123456789abcdef0123456789';
const NETWORK_ERROR = 0x03;
const STATIC = 'static-token-0123456789';
/** Mostly more than the operating system takes, less than what makes the relay hold the target. */
const RESPONSE = 8 * 1024 * 1024;

let echo;
let sender;
let stack;
/** What `authorize` of /renew/ was asked with, and what it answers from the second time on. */
const asked = [];
let answer = () => true;
/** Whether /session/ knows the user. */
let signedIn = true;
before(async () => {
  echo = await tcpServer((socket) => socket.on('error', () => {}).pipe(socket));
  sender = await tcpServer((socket) =>
    socket.on('error', () => {}).end(Buffer.alloc(RESPONSE, 'x')),
  );
  const policy = { allowPrivateAddresses: true, ports: 'any' };
  const signed = authorizeToken({ token: STATIC, secret: SECRET, audience: 'relay' });
  stack = await startRelays([
    { authorize: signed, policy: { ...policy, expiryGraceMs: 3000 } },
    {
      path: '/renew/',
      authorize: (req) => {
        asked.push(req.headers['sec-websocket-protocol']);
        return asked.length === 1 ? { expires: Date.now() + 1000 } : answer();
      },
      policy: { ...policy, expiryGraceMs: 4000 },
    },
    // Like a session middleware, which keeps what it found on the request
    {
      path: '/session/',
      authorize: (req) => {
        req.session ??= { user: signedIn };
        return req.session.user && { expires: Date.now() + 1000 };
      },
      policy: { ...policy, expiryGraceMs: 2000 },
    },
    // Time for the relay to read a whole response before
    {
      path: '/no-grace/',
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

const signed = (ttlSeconds) => signToken({ secret: SECRET, ttlSeconds, audience: 'relay' });
const connect = (token, urlPath) => open(stack.url(urlPath), { protocols: withToken(token) });

/** Tells the relay that the first packet arrived, as WispTransport does. */
function acknowledge(client) {
  const total = Buffer.alloc(4);
  total.writeUInt32LE(9);
  client.send(CONTINUE, 0, total);
}

const isQuestion = (p) => p.type === TOKEN && p.streamId === 0;
const questions = (client) => client.packets.filter(isQuestion).length;

async function echoes(client, streamId) {
  client.connectTCP(streamId, '127.0.0.1', echo.port);
  client.send(DATA, streamId, Buffer.from('x'));
  return (await client.waitFor((p) => p.type === DATA && p.streamId === streamId)) !== null;
}

test('a connection is served until the grace time is over, then its streams end', async () => {
  const [idle, busy, fixed] = [
    await connect(signed(3)),
    await connect(signed(3)),
    await connect(STATIC),
  ];
  assert.ok(await echoes(busy, 1));
  await sleep(3500);
  assert.ok(await echoes(busy, 2), 'still served');
  assert.equal(await within(busy.closed, 6000, 'open'), 4401);
  assert.equal(await busy.closeReason(1), NETWORK_ERROR);
  assert.equal(await within(idle.closed, 2000, 'open'), 4401);
  assert.equal(questions(idle) + questions(busy), 0, 'they acknowledge nothing: not asked');
  assert.equal(fixed.closeCode, null, 'a static token has no expiry');
  await fixed.close();
});

test('a fresh token renews the connection with its streams', async () => {
  asked.length = 0;
  answer = () => true;
  const client = await connect('first', '/renew/');
  acknowledge(client);
  assert.ok(await echoes(client, 1));
  client.send(TOKEN, 0, Buffer.from('unasked'));
  assert.ok(await client.waitFor(isQuestion), 'the relay asks');
  client.send(TOKEN, 0, Buffer.from('second'));
  client.send(TOKEN, 0, Buffer.from('third'));
  await sleep(6000);
  assert.equal(client.closeCode, null);
  assert.equal(await client.closeReason(1, 0), null);
  assert.equal(questions(client), 1);
  assert.deepEqual(asked, [withToken('first').join(','), withToken('second').join(', ')]);
  await client.close();
});

for (const [name, reply] of [
  ['a refused token', () => false],
  ['a token that expired', () => ({ expires: Date.now() - 1 })],
]) {
  test(`${name} renews nothing`, async () => {
    asked.length = 0;
    answer = reply;
    const client = await connect('first', '/renew/');
    acknowledge(client);
    assert.ok(await client.waitFor(isQuestion));
    client.send(TOKEN, 0, Buffer.from('second'));
    assert.ok(await waitUntil(() => asked.length === 2, 2000));
    assert.equal(await within(client.closed, 8000, 'open'), 4401);
  });
}

test('without a token of its own the first request is authorized again', async () => {
  asked.length = 0;
  answer = () => true;
  const client = await open(stack.url('/renew/'));
  acknowledge(client);
  assert.ok(await client.waitFor(isQuestion));
  client.send(TOKEN, 0);
  await sleep(5500);
  assert.equal(client.closeCode, null);
  assert.deepEqual(asked, [undefined, undefined]);
  await client.close();
});

test('a renewal does not see what authorize stored on the request before', async () => {
  const client = await connect('', '/session/');
  acknowledge(client);
  assert.ok(await echoes(client, 1));
  const renew = setInterval(() => client.send(TOKEN, 0, Buffer.alloc(0)), 500);
  await sleep(2500);
  assert.ok(await echoes(client, 2), 'renewed while signed in');
  signedIn = false;
  assert.equal(await within(client.closed, 8000), 4401);
  clearInterval(renew);
});

test('a short grace time leaves several questions', async () => {
  asked.length = 0;
  answer = () => false;
  const client = await connect('first', '/renew/');
  acknowledge(client);
  assert.ok(await waitUntil(() => questions(client) >= 2, 5000), `${questions(client)} questions`);
  await client.close();
});

test('new streams do not hold up the end', async () => {
  const client = await open(stack.url('/no-grace/'));
  let id = 1;
  const timer = setInterval(() => client.connectTCP(id++, '127.0.0.1', echo.port), 50);
  assert.equal(await within(client.closed, 9000, 'open'), 4401);
  clearInterval(timer);
});

// A client that reads nothing meanwhile: the response waits in the relay when the time is over
test('a response on its way still arrives', async () => {
  const client = await open(stack.url('/no-grace/'));
  client.connectTCP(1, '127.0.0.1', sender.port);
  client.ws.pause();
  await sleep(7000);
  client.ws.resume();
  assert.equal(await within(client.closed, 8000, 'open'), 4401);
  assert.equal(client.data(1).length, RESPONSE);
});

// About 400 KB/s, so the response takes longer than any timeout of a closing WebSocket. What it
// sends meanwhile must not meet a closed socket: the reset would discard what is on the way
test('a slow client that acknowledges nothing receives the whole response', async () => {
  const client = await open(stack.url('/no-grace/'));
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
