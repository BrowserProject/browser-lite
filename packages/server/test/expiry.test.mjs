// A connection does not outlive its token for long: closed with 4401 once the token expired and
// no stream is open, at the latest after the grace time; static tokens never expire.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { authorizeToken, signToken } from '../dist/token.js';
import { sleep, startRelays, tcpServer, within } from './helpers.mjs';
import { CLOSE, DATA, open, withToken } from './wisp-client.mjs';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const STATIC = 'static-token-0123456789';

let echo;
let stack;
before(async () => {
  echo = await tcpServer((socket) => socket.on('error', () => {}).pipe(socket));
  const policy = { allowPrivateAddresses: true, ports: 'any' };
  stack = await startRelays([
    {
      authorize: authorizeToken({ token: STATIC, secret: SECRET, audience: 'relay' }),
      policy: { ...policy, expiryGraceMs: 4000 },
    },
    { path: '/expired/', authorize: () => ({ expires: Date.now() - 1 }) },
    { path: '/invalid/', authorize: () => ({ expires: 'tomorrow' }) },
    { path: '/subject/', authorize: () => ({ subject: 'user' }) },
  ]);
});
after(async () => {
  await stack.close();
  echo.server.close();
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

test('a grant that expired or is invalid is refused', async () => {
  assert.equal((await open(stack.url('/expired/'))).status, 4401);
  assert.equal((await open(stack.url('/invalid/'))).status, 4401);
  const client = await open(stack.url('/subject/'));
  assert.ok(client.ws, 'without expiry');
  await client.close();
});
