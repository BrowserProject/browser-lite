// A server that answers an upload with 4xx or 5xx before it has everything, over HTTP/1.1 and
// HTTP/2, for fetch, XMLHttpRequest and a form: like in Chromium the page always gets the answer.
// - the server reads on: it gets the whole upload, and the upload's load event comes. Also when the
//   rest of the answer waits for the rest of the upload
// - the server closes the connection or the stream instead: only the rest of the upload is lost
// And an upload on a kept connection that the server closes when it comes goes out again.
//
//   node tests/core/early-answer-test.mjs [engine-dir]
import http2 from 'node:http2';
import path from 'node:path';
import tls from 'node:tls';
import { makeCerts } from '../fixtures/certs.mjs';
import {
  buildDir,
  check,
  collect,
  finish,
  launch,
  load,
  openHost,
  startStack,
  TIMEOUT,
  timeLimit,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 240000);

const SIZE = 3_000_000;
const ANSWER = 'answer';
// What the server does with an upload:
// read: answers in full and reads on. wait: the end of the answer follows the end of the upload.
// end: answers in full, ends its side of the connection at once and reads on (HTTP/1.1, like nginx)
// close: answers in full, then the connection (HTTP/1.1) or stream (HTTP/2) ends, without reading
const MODES = { 'HTTP/1.1': ['read', 'wait', 'end', 'close'], 'HTTP/2': ['read', 'wait', 'close'] };
const STATUSES = [413, 503];
// The server can be gone while curl still sends the first bytes: 1 in 25 lost its answer
const ROUNDS = 100;

const page = (
  protocol,
) => `<!doctype html><title>Uploads</title><iframe name="frame"></iframe><script>
const send = {
  fetch: async (url) => {
    const response = await fetch(url, { method: 'POST', body: new Uint8Array(${SIZE}) });
    return response.status + ' ' + await response.text();
  },
  xhr: (url) => new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let sent = 'not all sent';
    xhr.upload.onload = () => { sent = 'all sent'; };
    xhr.onload = () => resolve(xhr.status + ' ' + xhr.responseText + ', ' + sent);
    xhr.onerror = () => resolve('error');
    xhr.open('POST', url);
    xhr.send(new Uint8Array(${SIZE}));
  }),
  form: (url) => new Promise((resolve) => {
    const form = document.createElement('form');
    const field = document.createElement('textarea');
    const frame = document.querySelector('iframe');
    Object.assign(form, { method: 'post', enctype: 'multipart/form-data', action: url, target: 'frame' });
    Object.assign(field, { name: 'text', value: 'x'.repeat(${SIZE}) });
    form.append(field);
    document.body.append(form);
    frame.onload = () => resolve(frame.contentDocument.body.textContent);
    form.submit();
    form.remove();
  }),
};
const run = async (kind, url) => {
  const late = new Promise((resolve) => setTimeout(resolve, 20000, 'no answer in 20 s'));
  return Promise.race([send[kind](url).catch((error) => error.name), late]);
};
(async () => {
  const results = {};
  for (const kind of Object.keys(send))
    for (const mode of ${JSON.stringify(MODES[protocol])})
      for (const status of ${JSON.stringify(STATUSES)})
        results[[kind, mode, status].join(' ')] = await run(kind, '/' + [mode, status, kind].join('/'));
  if (location.hash === '#kept') {
    results.lost = 0;
    for (let i = 0; i < ${ROUNDS}; i++)
      if (!(await run('xhr', '/end/503/again')).startsWith('503 ')) results.lost++;
    results.kept = [];
    for (const size of [10, ${SIZE}]) {
      await fetch('/kept');
      const response = await fetch('/kept', { method: 'POST', body: new Uint8Array(size) })
        .catch((error) => ({ text: () => error.name }));
      results.kept.push(await response.text());
    }
  }
  console.log('RESULT done=' + encodeURIComponent(JSON.stringify(results)));
})();
</script>`;

const certs = makeCerts(path.join(buildDir, 'e2e-certs'));
/** Bytes the server got per upload, by its path. */
const received = new Map();
let keptUploads = 0;

// HTTP/1.1 by hand: the moments of the answer and of the end of the connection are the test
const http1 = tls.createServer(certs.good, (socket) => {
  socket.on('error', () => {});
  let data = Buffer.alloc(0);
  let upload = null;
  let served = 0;
  const answer = (status, body, sent = body) =>
    socket.write(
      `HTTP/1.1 ${status} Answer\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${sent}`,
    );
  const request = () => {
    const end = data.indexOf('\r\n\r\n');
    if (end < 0) return false;
    const head = data.subarray(0, end).toString('latin1');
    data = data.subarray(end + 4);
    const [, method, target] = /^(\S+) (\S+)/.exec(head);
    const length = Number(/^content-length: (\d+)/im.exec(head)?.[1] ?? 0);
    const [, mode, status] = target.split('/');
    if (target === '/kept' && method === 'POST' && served++) {
      keptUploads++;
      socket.destroy();
      return false;
    }
    served++;
    if (method === 'GET' || mode === 'kept') {
      answer(200, target === '/' ? page('HTTP/1.1') : ANSWER);
      upload = { left: length, done: () => {} };
      return true;
    }
    received.set(`HTTP/1.1${target}`, 0);
    upload = { path: `HTTP/1.1${target}`, left: length, done: () => {} };
    if (mode === 'wait') {
      answer(status, ANSWER, ANSWER.slice(0, 3));
      upload.done = () => socket.write(ANSWER.slice(3));
    } else {
      answer(status, ANSWER);
    }
    if (mode === 'end') socket.end();
    if (mode === 'close') {
      socket.pause();
      setTimeout(() => socket.destroy(), 100);
    }
    return true;
  };
  socket.on('data', (chunk) => {
    data = Buffer.concat([data, chunk]);
    while (upload || request()) {
      const bytes = Math.min(upload.left, data.length);
      if (upload.path) received.set(upload.path, received.get(upload.path) + bytes);
      data = data.subarray(bytes);
      upload.left -= bytes;
      if (upload.left) return;
      upload.done();
      upload = null;
    }
  });
});

const http2Server = http2.createSecureServer(certs.good);
http2Server.on('stream', (stream, headers) => {
  stream.on('error', () => {});
  const target = headers[':path'];
  if (headers[':method'] === 'GET') {
    stream.respond({ ':status': 200, 'content-type': 'text/html' });
    return stream.end(target === '/' ? page('HTTP/2') : ANSWER);
  }
  const [, mode, status] = target.split('/');
  received.set(`HTTP/2${target}`, 0);
  stream.respond({ ':status': Number(status), 'content-type': 'text/html' });
  if (mode === 'wait') stream.write(ANSWER.slice(0, 3));
  else stream.end(ANSWER);
  // RST_STREAM NO_ERROR after the answer, as RFC 9113 asks of a server that wants no more
  if (mode === 'close')
    return setTimeout(() => stream.close(http2.constants.NGHTTP2_NO_ERROR), 100);
  stream.on('data', (chunk) => {
    received.set(`HTTP/2${target}`, received.get(`HTTP/2${target}`) + chunk.length);
  });
  stream.on('end', () => mode === 'wait' && stream.end(ANSWER.slice(3)));
});

const stack = await startStack();
const browser = await launch();
for (const [protocol, server] of [
  ['HTTP/1.1', http1],
  ['HTTP/2', http2Server],
]) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = await browser.newPage();
  await host.addInitScript((pem) => {
    window.blTestOptions = { engine: { extraCA: pem } };
  }, certs.ca);
  const results = collect(host);
  check(`${protocol}: host page starts`, await openHost(host, stack.app({ url: 'about:blank' })));
  const kept = protocol === 'HTTP/1.1';
  await load(host, `https://127.0.0.1:${server.address().port}/${kept ? '#kept' : ''}`);
  const done = await results.wait('done', 200000);
  const answers = JSON.parse(decodeURIComponent(done ?? '{}'));
  for (const kind of ['fetch', 'xhr', 'form'])
    for (const mode of MODES[protocol])
      for (const status of STATUSES) {
        const got = answers[`${kind} ${mode} ${status}`];
        const all = mode === 'read' || mode === 'wait';
        const expected = {
          fetch: `${status} ${ANSWER}`,
          xhr: `${status} ${ANSWER}, all sent`,
          form: ANSWER,
        }[kind];
        // Without a reader the load event depends on how much the connection took before it closed
        const right = all ? got === expected : got?.replace('not all', 'all') === expected;
        const bytes = received.get(`${protocol}/${mode}/${status}/${kind}`);
        check(
          `${protocol}, ${kind}, ${status}, server ${mode}s: answer${all ? ' and the whole upload' : ''}`,
          right && (!all || bytes >= SIZE),
          `${got}, ${bytes} bytes`,
        );
      }
  if (kept) {
    check(
      `the answer comes in all of ${ROUNDS} uploads`,
      answers.lost === 0,
      `${answers.lost} lost`,
    );
    const [small, large] = answers.kept ?? [];
    check('a small upload goes out again when its kept connection closes', small === ANSWER, small);
    check('a large upload goes out again when its kept connection closes', large === ANSWER, large);
    check('the server closed both connections', keptUploads === 2, String(keptUploads));
  }
  await host.close();
  server.close();
}

await browser.close();
finish();
