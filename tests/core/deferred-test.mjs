// Split engine (#238, tools/split-engine.mjs, engine/js/deferred.js): the chunks
// engine.deferred-<n>.wasm load after the start. The start and a simple page need none of them,
// even with HTTP/2 over TLS, the first keys and Back
// (otherwise engine/hot-functions.txt is out of date: tools/hot-functions.mjs). A page that needs
// deferred code (XSLT) while they are held back still works: the engine thread reads its chunk
// itself, in WebKit through the page main thread, and waits for it.
// Once the host has all chunks they reach all threads, and another page with deferred code
// (MathML, SVG filters) needs no further request. An unsplit engine skips the test.
//
//   node tests/core/deferred-test.mjs [engine-dir]
import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import { makeCerts } from '../fixtures/certs.mjs';
import {
  BROWSER,
  buildDir,
  check,
  chromiumOnly,
  collect,
  engineDir,
  finish,
  launch,
  load,
  NO_WEBGL,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
  watchErrors,
  withHostDevices,
} from '../lib/index.mjs';

timeLimit();

const chunks = fs
  .readdirSync(engineDir)
  .filter((name) => /^engine\.deferred-\d+\.wasm$/.test(name));
if (!chunks.length) {
  console.log('skip: the engine is not split');
  process.exit(0);
}

const PAGES = {
  // Text, an image, a form: what the start and common pages run
  simple: `<!doctype html><title>Simple</title><style>body{font:16px sans-serif;margin:40px}</style>
<h1>Simple</h1><p>${'Some text of a simple page. '.repeat(30)}</p>
<img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='20' height='20'/%3E">
<form><input value="text"><button>Go</button></form>
<script>
addEventListener('pageshow', e => {
  if (e.persisted) console.log('RESULT restored=1');
});
document.addEventListener('keydown', e => {
  if (e.key === 'a') document.querySelector('input').focus();
});
document.querySelector('input').oninput = e => {
  if (e.target.value.includes('b')) console.log('RESULT typed=' + e.target.value);
};
requestAnimationFrame(() => requestAnimationFrame(() => console.log('RESULT simple=1')));
</script>`,
  away: '<!doctype html><script>onpageshow = () => console.log("RESULT away=1")</script>',
  // XSLTProcessor: code the common pages of engine/hot-functions.txt do not run
  xslt: `<!doctype html><title>XSLT</title><script>
const parse = (text) => new DOMParser().parseFromString(text, 'application/xml');
const xsl = parse('<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:template match="/"><b><xsl:value-of select="count(//item)"/></b></xsl:template></xsl:stylesheet>');
const processor = new XSLTProcessor();
processor.importStylesheet(xsl);
const result = processor.transformToFragment(parse('<list><item/><item/><item/></list>'), document);
console.log('RESULT xslt=' + result.textContent);
</script>`,
  math: `<!doctype html><title>Math</title><body>
<math><mfrac><mi>a</mi><mi>b</mi></mfrac></math>
<svg width="60" height="60"><filter id="f"><feTurbulence baseFrequency="0.05"/><feGaussianBlur stdDeviation="2"/></filter><rect width="60" height="60" filter="url(#f)"/></svg>
<script>requestAnimationFrame(() => requestAnimationFrame(() => console.log('RESULT math=' + Math.round(document.querySelector('mfrac').getBoundingClientRect().height > 0))));</script>`,
};
const { url: siteURL } = await serve((req, res) => {
  const page = PAGES[req.url.slice(1)];
  res.writeHead(page ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' }).end(page ?? '');
});

const certs = makeCerts(path.join(buildDir, 'e2e-certs'));
const secure = http2.createSecureServer(certs.good, (_req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGES.simple),
);
await new Promise((resolve) => secure.listen(0, '127.0.0.1', resolve));

const stack = await startStack();
const browser = await launch();
// Like nearly every user: not in UTC, the time zone of the test machines
const context = await browser.newContext({ timezoneId: 'Europe/Berlin' });
const page = await context.newPage();
await withHostDevices(page);
await page.addInitScript((pem) => {
  window.blTestOptions = { engine: { extraCA: pem } };
}, certs.ca);
watchErrors(page);
const results = collect(page);

// The chunks: every request waits until released (the host's fetches and a thread's own)
const HOLD_MS = 4000;
const fetched = new Set();
// All requests for chunks by type: a thread sends 'xhr', the page main thread 'fetch'
const sent = [];
context.on('request', (request) => {
  if (/engine\.deferred-\d+\.wasm$/.test(request.url())) sent.push(request.resourceType());
});
context.on('requestfinished', (request) => {
  if (request.resourceType() !== 'fetch') return;
  const name = new URL(request.url()).pathname.split('/').pop();
  if (chunks.includes(name)) fetched.add(name);
});
let requests = 0;
let released = false;
let heldBack = 0;
let sentWhileHeld = [];
let startRelease = () => {};
const release = new Promise((resolve) => {
  startRelease = () => setTimeout(resolve, HOLD_MS);
  // A start that needs a chunk would wait for it: it gets it later and the check below fails
  setTimeout(resolve, 30000);
}).then(() => {
  released = true;
  heldBack = requests;
  sentWhileHeld = [...sent];
});
await context.route('**/engine.deferred-*.wasm', async (route) => {
  requests++;
  await release;
  await route.continue();
});

check(
  'starts while the chunks are held back',
  await openHost(page, stack.app({ url: `https://127.0.0.1:${secure.address().port}/` })),
);
check('a simple page loads', (await results.wait('simple')) === '1');
await page.keyboard.press('a');
await page.keyboard.press('b');
check(
  'the first keys reach the page while the chunks are held back',
  (await results.wait('typed'))?.includes('b') && !released,
  results.get('typed'),
);
await page.waitForTimeout(1000);
// The host asks for one chunk at a time
check(
  'the start and a simple page need no deferred code',
  !released && requests === 1,
  `${requests} chunk requests`,
);

await load(page, new URL('away', siteURL).href);
check('next page loads', (await results.wait('away')) === '1');
await page.evaluate(() => window.blTest.view().back());
check(
  'Back restores the page without deferred code',
  (await results.wait('restored')) === '1' && !released && requests === 1,
  `${requests} chunk requests`,
);

startRelease();
await load(page, new URL('xslt', siteURL).href);
check('a page with deferred code works', (await results.wait('xslt')) === '3', results.get('xslt'));
// Playwright holds back only the first request there, the one of the host
if (BROWSER === 'webkit') {
  await release;
  check(
    'the page main thread requested the chunks of the engine thread',
    sentWhileHeld.length >= 2 && sentWhileHeld.every((type) => type === 'fetch'),
    sentWhileHeld.join(', '),
  );
}
// Playwright holds back the synchronous request of the engine thread only in Chromium
if (chromiumOnly('the engine thread waits for its chunk (route of a synchronous request)')) {
  check('it waited for its chunk', released);
  // The host asks for one chunk at a time, so a second waiting request came from the engine
  // thread
  check(
    'the engine thread requested it itself',
    heldBack >= 2,
    `${heldBack} chunk requests waited`,
  );
}

// A thread can read several chunks while the host fetches its list. Wait for the
// host's own downloads before checking that another page needs no more requests.
check(
  'the host fetched all chunks',
  await waitFor(() => fetched.size === chunks.length, 30000),
  `${fetched.size} of ${chunks.length}`,
);
// The host may still ask for a chunk that a thread read
let before;
do {
  before = sent.length;
  await page.waitForTimeout(1000);
} while (sent.length !== before);
await load(page, new URL('math', siteURL).href);
check('another page with deferred code works', (await results.wait('math')) === '1');
await page.waitForTimeout(1000);
check('no further request for it', sent.length === before, `${before} -> ${sent.length}`);

await browser.close();
// A host without WebGL shows the frames of the CPU painter, other code from the first frame on
if (chromiumOnly('a start without WebGL')) {
  const plain = await launch({ args: NO_WEBGL });
  const host = await plain.newPage();
  const shown = collect(host);
  let asked = 0;
  await host.route('**/engine.deferred-*.wasm', () => {
    asked++;
  });
  await openHost(host, stack.app({ url: new URL('simple', siteURL).href }));
  const loaded = await shown.wait('simple', 60000);
  await host.waitForTimeout(1000);
  check(
    'without WebGL the start and a simple page need no deferred code either',
    loaded === '1' && asked === 1,
    `${asked} chunk requests`,
  );
  await plain.close();
}
secure.close();
finish();
