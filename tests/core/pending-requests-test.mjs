// Requests that wait for a connection (6 per HTTP/1.1 server; a new HTTP/2 connection takes more
// only once the server announced its stream limit) go on when theirs can take them, however many
// others still wait. curl woke one waiting request per event, whichever was next: with a server
// whose six connections are busy for long (long polls) and more requests behind them, the
// requests to another server stayed until enough other loads had ended, or for good.
// Since deps/patches/curl/0006 each event tries the first waiting request of every host.
// And requests that wait to learn whether a new connection can be shared (HTTP/2) open their own ones
// once it cannot: they waited until its response ended, for good when it stays open (0007).
//
//   node tests/core/pending-requests-test.mjs [engine-dir]
import http2 from 'node:http2';
import https from 'node:https';
import path from 'node:path';
import { makeCerts } from '../fixtures/certs.mjs';
import {
  TIMEOUT,
  buildDir,
  check,
  collect,
  finish,
  launch,
  load,
  openHost,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 60000);

const POLLS = 30;
const REQUESTS = 12;
const POLL_MS = 20000;
const LIMIT_MS = 5000;
const CONNECTIONS = 6;
const ALONE_MS = 4000;

const certs = makeCerts(path.join(buildDir, 'e2e-certs'));
const page = `<!doctype html><title>Waiting requests</title><script>
let open = 0;
// Alone, after the load: every other connection makes curl try the waiting requests again
setTimeout(() => {
  for (let i = 0; i < ${CONNECTIONS}; i++) fetch('OPEN' + i).then(() => open++);
}, 1000);
setTimeout(() => console.log('RESULT open=' + open), ${ALONE_MS});
setTimeout(() => {
  for (let i = 0; i < ${POLLS}; i++) fetch('POLL' + i, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
setTimeout(async () => {
  const start = performance.now();
  await Promise.all(Array.from({ length: ${REQUESTS} }, (_, i) => fetch('OTHER' + i, { cache: 'no-store' }).then((r) => r.text())));
  console.log('RESULT done=' + Math.round(performance.now() - start));
}, 1000);
}, ${ALONE_MS});
</script>`;
const listen = (server) =>
  new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`https://127.0.0.1:${server.address().port}/`)),
  );
const polls = https.createServer(certs.good, (_req, res) =>
  setTimeout(() => res.end('x'), POLL_MS),
);
const other = http2.createSecureServer(certs.good, (_req, res) =>
  setTimeout(() => res.writeHead(200, { 'Access-Control-Allow-Origin': '*' }).end('ok'), 50),
);
// Its answers begin and stay open, like those of a stream
const open = https.createServer(certs.good, (_req, res) =>
  res.writeHead(200, { 'Access-Control-Allow-Origin': '*' }).write('x'),
);
const [pollURL, otherURL] = [await listen(polls), await listen(other)];
const openURL = await listen(open);
const site = https.createServer(certs.good, (_req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    .end(page.replace('POLL', pollURL).replace('OTHER', otherURL).replace('OPEN', openURL)),
);
const siteURL = await listen(site);

const stack = await startStack({ token: 'pending-token-0123456789abcdef' });
const browser = await launch();
const tab = await browser.newPage();
await tab.addInitScript((pem) => {
  window.blTestOptions = { engine: { extraCA: pem } };
}, certs.ca);
const results = collect(tab);
check('host page starts', await openHost(tab, stack.app({ url: 'about:blank' })));
await load(tab, siteURL);
const done = await results.wait('done', POLL_MS + 10000);
check(
  `${REQUESTS} requests to one server while ${POLLS} wait for another`,
  Number(done) < LIMIT_MS,
  `${done} ms`,
);
const opened = results.get('open');
check(
  `${CONNECTIONS} requests at once to an HTTP/1.1 server whose answers stay open`,
  Number(opened) === CONNECTIONS,
  `${opened} answered in ${ALONE_MS - 1000} ms`,
);

await browser.close();
for (const server of [site, other]) server.close();
finish();
