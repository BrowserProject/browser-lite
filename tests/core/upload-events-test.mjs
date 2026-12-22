// Events of an XMLHttpRequest upload when the server answers before it has everything (HTTP/2:
// the headers and the first bytes of the response while the request body still arrives) and
// the page is busy meanwhile: progress up to the full size, load and loadend of the upload all
// come, before load of the request.
//
//   node tests/core/upload-events-test.mjs [engine-dir]
import http2 from 'node:http2';
import path from 'node:path';
import { makeCerts } from '../fixtures/certs.mjs';
import {
  buildDir,
  check,
  collect,
  evalPage,
  finish,
  launch,
  load,
  openHost,
  startStack,
  TIMEOUT,
  timeLimit,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 240000);

const ROUNDS = 10;
const SIZES = [300_000, 500_000, 700_000, 1_000_000];
const BUSY_MS = 400;

const PAGE = `<!doctype html><title>Uploads</title><script>
const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };
const upload = (size, how) => new Promise((resolve) => {
  const events = [];
  const xhr = new XMLHttpRequest();
  let sent = 0;
  xhr.upload.onprogress = (event) => { sent = event.loaded; };
  xhr.upload.onload = () => events.push('upload.load:' + (sent === size));
  xhr.upload.onloadend = () => events.push('upload.loadend');
  xhr.onload = () => events.push('load:' + xhr.status + ':' + xhr.responseText);
  xhr.onloadend = () => resolve(events.join(' '));
  xhr.open('POST', '/' + how);
  xhr.send(new Uint8Array(size));
});
window.uploads = async (how) => {
  const seen = {};
  for (let round = 0; round < ${ROUNDS}; round++) {
    const all = ${JSON.stringify(SIZES)}.map((size) => upload(size, how));
    setTimeout(() => busy(${BUSY_MS}), 10);
    for (const events of await Promise.all(all)) seen[events] = (seen[events] || 0) + 1;
  }
  console.log('RESULT ' + how + '=' + encodeURIComponent(JSON.stringify(seen)));
};
console.log('RESULT ready=1');
</script>`;

const certs = makeCerts(path.join(buildDir, 'e2e-certs'));
const server = http2.createSecureServer(certs.good);
server.on('stream', (stream, headers) => {
  stream.on('error', () => {});
  if (headers[':method'] !== 'POST') {
    stream.respond({ ':status': 200, 'content-type': 'text/html' });
    return stream.end(PAGE);
  }
  const early = headers[':path'] === '/early';
  if (early) {
    stream.respond({ ':status': 200, 'content-type': 'text/plain' });
    stream.write('an');
  }
  stream.resume();
  stream.on('end', () => {
    if (stream.destroyed) return;
    if (!early) stream.respond({ ':status': 200, 'content-type': 'text/plain' });
    stream.end(early ? 'swer' : 'answer');
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
await page.addInitScript((pem) => {
  window.blTestOptions = { engine: { extraCA: pem } };
}, certs.ca);
const results = collect(page);
check('host page starts', await openHost(page, stack.app({ url: 'about:blank' })));
await load(page, `https://127.0.0.1:${server.address().port}/`);
await results.wait('ready');

const COMPLETE = JSON.stringify({
  'upload.load:true upload.loadend load:200:answer': ROUNDS * SIZES.length,
});
for (const how of ['early', 'late']) {
  await evalPage(page, `uploads('${how}')`);
  const seen = decodeURIComponent(await results.wait(how, 120000));
  check(`all events of uploads with an ${how} answer`, seen === COMPLETE, String(seen));
}

await browser.close();
server.close();
finish();
