// Received data of TLS connections reaches the page at once (patch 0340, decision 980). OpenSSL
// reads up to four records ahead, so a socket is silent while curl still holds a part of a
// message: every message here is the last thing its server sends for a while. Messages of
// many sizes, with the 101 answer, with a ping and a close frame behind them, compressed, on 40
// sockets at once, before an end without a close frame and before a reset; small messages while
// another socket floods; no socket waits for one that still connects. The same for the other
// ways to receive a stream: fetch() and server sent events over HTTP/1.1 and HTTP/2.
//
//   node tests/core/websocket-tls-test.mjs [engine-dir]
import crypto from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { createRelay } from '@browser-lite/server';
import { authorizeToken } from '@browser-lite/server/token';
import { WebSocketServer } from 'ws';
import { makeCerts } from '../fixtures/certs.mjs';
import {
  buildDir,
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const SIZES = [
  1, 125, 126, 5000, 16000, 16383, 16384, 16385, 20000, 40000, 65535, 65536, 100000, 300000,
];
const STREAM_SIZES = [10, 16384, 40000, 100000];
const FLOOD = 300;

const PAGE = (origins, silent) => `<!doctype html><title>TLS streams</title><body>tls<script>
const result = (key, value) => console.log('RESULT ' + key + '=' + encodeURIComponent(value));
// The text of size n that body() of the server makes
const right = (text) => { for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) !== 97 + ((i * 7 + (i >> 9)) % 26)) return false; return true; };
// Opens path and waits until enough(messages) or a close: messages as sizes, then how it ended
const session = (path, enough, ms = 8000) => new Promise((resolve) => {
  const socket = new WebSocket(${JSON.stringify(origins.ws)} + path);
  const messages = [];
  const done = (state) => { clearTimeout(timer); resolve([...messages, state].join(',')); socket.onclose = null; socket.close(); };
  const timer = setTimeout(() => done('timeout'), ms);
  socket.onmessage = ({ data }) => {
    messages.push(right(data) ? data.length : 'broken');
    if (path === '/reset') for (let i = 0; i < 20; i++) socket.send('more');
    if (enough?.(messages)) done('ok');
  };
  socket.onclose = (event) => done('close ' + event.code + (event.reason && ' ' + event.reason));
});
const one = (messages) => messages.length === 1;
const all = async (paths, enough) => (await Promise.all(paths.map((path) => session(path, enough)))).join(' ');
const stream = async (origin, size) => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8000);
  let text = '';
  try {
    const reader = (await fetch(origin + '/stream/' + size, { signal: abort.signal })).body.pipeThrough(new TextDecoderStream()).getReader();
    while (text.length < size) text += (await reader.read()).value;
  } catch { }
  clearTimeout(timer);
  abort.abort();
  return right(text) ? text.length : 'broken';
};
const events = (origin, size) => new Promise((resolve) => {
  const source = new EventSource(origin + '/events/' + size);
  const timer = setTimeout(() => done('timeout'), 8000);
  const done = (value) => { clearTimeout(timer); source.close(); resolve(value); };
  source.onmessage = ({ data }) => done(right(data) ? data.length : 'broken');
});
(async () => {
  const sizes = ${JSON.stringify(SIZES)};
  result('late', await all(sizes.map((n) => '/late/' + n), one));
  result('same', await all(sizes.map((n) => '/same/' + n), one));
  result('deflate', await all(sizes.map((n) => '/deflate/' + n), one));
  result('tail', await session('/tail'));
  result('end', await session('/end'));
  result('reset', await session('/reset'));
  result('many', await all(Array(40).fill('/late/50000'), one));

  // One message every 50 ms while another socket sends ${FLOOD} of 60000 bytes
  let flooded = 0;
  let ticks = 0;
  const flood = session('/flood', (messages) => (flooded = messages.length) === ${FLOOD}, 60000);
  const ticking = session('/ticks', () => { if (flooded && flooded < ${FLOOD}) ticks++; return flooded === ${FLOOD}; }, 60000);
  const floodEnd = (await flood).split(',').pop();
  await ticking;
  result('flood', floodEnd + ',' + ticks);

  // A server that takes the connection and never answers
  let gap = 0;
  let last = 0;
  let count = 0;
  const idle = new WebSocket(${JSON.stringify(silent)});
  await session('/ticks', () => { const now = performance.now(); if (last) gap = Math.max(gap, now - last); last = now; return ++count === 60; }, 20000);
  idle.close();
  result('connecting', count + ',' + Math.round(gap));

  const start = performance.now();
  await new Promise((resolve) => {
    const echo = new WebSocket(${JSON.stringify(origins.ws)} + '/echo');
    let left = 100;
    echo.onopen = echo.onmessage = () => left-- ? echo.send('x') : resolve(echo.close());
    setTimeout(resolve, 20000);
  });
  result('echo', Math.round(performance.now() - start));

  for (const [name, origin] of [['http1', ${JSON.stringify(origins.http1)}], ['http2', ${JSON.stringify(origins.http2)}]]) {
    result(name + '_fetch', (await Promise.all(${JSON.stringify(STREAM_SIZES)}.map((n) => stream(origin, n)))).join(' '));
    result(name + '_events', (await Promise.all(${JSON.stringify(STREAM_SIZES)}.map((n) => events(origin, n)))).join(' '));
  }
  result('done', 1);
})();
</script>`;

const body = (size) => {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = 97 + ((i * 7 + (i >> 9)) % 26);
  return bytes;
};
// Unmasked final frame
const frame = (opcode, payload) => {
  const size = payload.length;
  const head = Buffer.alloc(size < 126 ? 2 : size < 65536 ? 4 : 10);
  head[0] = 0x80 | opcode;
  head[1] = size < 126 ? size : size < 65536 ? 126 : 127;
  if (head.length === 4) head.writeUInt16BE(size, 2);
  if (head.length === 10) head.writeBigUInt64BE(BigInt(size), 2);
  return Buffer.concat([head, payload]);
};
const text = (size) => frame(1, body(size));
const PING = 9;
const PONG = 10;
const closeFrame = frame(8, Buffer.concat([Buffer.of(0x03, 0xe8), Buffer.from('bye')]));

const deflateServer = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 0 } });
// The TCP connections under TLS by remote port
const connections = new Map();
const peers = new Map();
let pongs = 0;
let closes = 0;

function upgrade(request, socket, head) {
  socket.on('error', () => {});
  const [, kind, size] = request.url.split('/');
  if (kind === 'deflate') {
    // Not compressible: as many records as without compression
    deflateServer.handleUpgrade(request, socket, head, (ws) =>
      setTimeout(() => ws.send(body(Number(size)).toString()), 300),
    );
    return;
  }
  const key = `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
  const accept = crypto.createHash('sha1').update(key).digest('base64');
  const answer = Buffer.from(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  if (kind === 'same') return socket.write(Buffer.concat([answer, text(Number(size))]));
  if (kind === 'tail') {
    socket.on('data', (data) => {
      if ((data[0] & 15) === PONG) pongs++;
      if (data.includes(Buffer.of(0x88)) && ++closes) socket.end();
    });
    const ping = frame(PING, Buffer.from('p'));
    return socket.write(Buffer.concat([answer, text(40000), ping, text(30000), closeFrame]));
  }
  socket.write(answer);
  if (kind === 'late') setTimeout(() => socket.write(text(Number(size))), 300);
  if (kind === 'end') socket.end(Buffer.concat([text(100000), text(50000)]));
  if (kind === 'reset') {
    const tcp = connections.get(socket.remotePort);
    const peer = peers.get(socket.remotePort);
    socket.write(Buffer.concat(Array(20).fill(text(10000))), () => {
      // A completed write only put the bytes into the sender's buffer. Reset as soon as
      // the relay has read them, without waiting for the page to process any message.
      const reset = () => {
        if (peer.bytesRead < tcp.bytesWritten) peer.once('data', reset);
        else tcp.resetAndDestroy();
      };
      reset();
    });
  }
  if (kind === 'flood') {
    let left = FLOOD;
    const more = () => {
      while (left && left--) if (!socket.write(text(60000))) return socket.once('drain', more);
    };
    more();
  }
  if (kind === 'ticks') {
    const timer = setInterval(() => socket.write(text(10)), 50);
    socket.on('close', () => clearInterval(timer));
  }
  if (kind === 'echo') socket.on('data', () => socket.write(text(1)));
}

// A piece of the size, then silence: the response stays open
function respond(request, response) {
  const [, kind, size] = request.url.split('/');
  const type = { stream: 'text/plain', events: 'text/event-stream' }[kind] ?? 'text/html';
  response.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
  if (kind === 'stream') response.write(body(Number(size)));
  else if (kind === 'events') response.write(`data: ${body(Number(size))}\n\n`);
  else response.end(PAGE(origins, silentURL));
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const certs = makeCerts(path.join(buildDir, 'e2e-certs-streams'));
const http1Server = https.createServer(certs.good, respond).on('upgrade', upgrade);
http1Server.on('connection', (socket) => connections.set(socket.remotePort, socket));
const http2Server = http2.createSecureServer(certs.good, respond);
const silentServer = net.createServer((socket) => socket.on('error', () => {}));
const port1 = await listen(http1Server);
const origins = {
  http1: `https://127.0.0.1:${port1}`,
  ws: `wss://127.0.0.1:${port1}`,
  http2: `https://127.0.0.1:${await listen(http2Server)}`,
};
const silentURL = `wss://127.0.0.1:${await listen(silentServer)}/`;

const stack = await startStack({ token: 'websocket-tls-token-0123456789abcdef' });
// Run the relay here to observe the receiving ends of the test server's TCP connections.
const relay = createRelay({
  authorize: authorizeToken({ token: stack.token }),
  allowedOrigins: [stack.origin],
  policy: { allowPrivateAddresses: true, ports: 'any' },
});
const { server, url } = await serve((_req, res) => res.writeHead(404).end());
server.on('upgrade', (req, socket, head) => {
  if (!relay.handleUpgrade(req, socket, head)) socket.destroy();
});
subscribe('net.client.socket', ({ socket }) => {
  socket.once('connect', () => {
    if (socket.remotePort === port1) peers.set(socket.localPort, socket);
  });
});
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
await page.addInitScript((pem) => {
  window.blTestOptions = { engine: { extraCA: pem } };
}, certs.ca);
const results = collect(page);
const result = async (key) => decodeURIComponent((await results.wait(key)) ?? 'none');
await openHost(
  page,
  stack.app({ url: `${origins.http1}/`, relay: `${url.replace('http:', 'ws:')}wisp/` }),
);

const everySize = SIZES.map((size) => `${size},ok`).join(' ');
for (const [key, name] of [
  ['late', 'one message per socket, 14 sockets at once'],
  ['same', 'a message in the same write as the 101 answer'],
  ['deflate', 'compressed messages'],
]) {
  const value = await result(key);
  check(`${name}: all arrive`, value === everySize, value);
}
const tail = await result('tail');
check(
  'a message, a ping, a message and a close frame in the write of the answer: in order',
  tail === '40000,30000,close 1000 bye' && pongs === 1 && closes === 1,
  `${tail}, ${pongs} pong, ${closes} close`,
);
const end = await result('end');
check('messages before an end without a close frame', end === '100000,50000,close 1006', end);
const reset = await result('reset');
check(
  'messages before a reset, also while the page sends',
  reset === `${'10000,'.repeat(20)}close 1006`,
  reset,
);
const many = await result('many');
check('40 sockets at once', many === Array(40).fill('50000,ok').join(' '), many);
const [flood, ticks] = (await result('flood')).split(',');
check('small messages of a socket next to a flood', flood === 'ok' && ticks >= 3, `${ticks} ticks`);
const [count, gap] = (await result('connecting')).split(',');
check(
  'no socket waits for one that connects to a silent server',
  count === '60' && gap < 1000,
  `longest pause ${gap} ms`,
);
const echo = await result('echo');
check('100 messages back and forth', echo < 20000, `${echo} ms`);
for (const key of ['http1_fetch', 'http1_events', 'http2_fetch', 'http2_events']) {
  const value = await result(key);
  check(`${key}: a piece before a pause arrives whole`, value === STREAM_SIZES.join(' '), value);
}

await browser.close();
finish();
