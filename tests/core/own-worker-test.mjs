// A site with a service worker of its own that adds the isolation headers its server does not send,
// also to the engine files (docs/embedding.md): the page is isolated only through it, and its
// listener answers the engine files, not a part of the core (#771).
//
//   node tests/core/own-worker-test.mjs [engine-dir]
import {
  check,
  collect,
  finish,
  launchProfile,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
  watchErrors,
} from '../lib/index.mjs';

timeLimit();

const WORKER = `
importScripts('media-sw.js', 'download-sw.js');
addEventListener('install', () => skipWaiting());
addEventListener('activate', () => { clients.claim().catch(() => {}); });
addEventListener('fetch', (event) => {
  if (new URL(event.request.url).pathname.startsWith('/bl-')) return;
  event.respondWith(fetch(event.request).then(({ body, status, statusText, headers }) => {
    const own = new Headers(headers);
    own.set('Cross-Origin-Opener-Policy', 'same-origin');
    own.set('Cross-Origin-Embedder-Policy', 'require-corp');
    own.set('Cross-Origin-Resource-Policy', 'same-origin');
    own.set('X-Own-Worker', '1');
    return new Response(body, { status, statusText, headers: own });
  }));
});
importScripts('cache-sw.js');
`;
const { url: pageURL } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end('<!doctype html><title>Own</title><script>console.log("RESULT loaded=1")</script>'),
);
const stack = await startStack({
  token: 'own-worker-token-0123456789abcdef',
  front: {
    scripts: { '/sw.js': WORKER },
    without: [
      'cross-origin-opener-policy',
      'cross-origin-embedder-policy',
      'cross-origin-resource-policy',
    ],
  },
});

const context = await launchProfile();
const page = await context.newPage();
watchErrors(page);
const results = collect(page);

await page.goto(stack.app({ manual: '1' }));
check(
  'the server alone does not isolate the page',
  await page.evaluate(() => !crossOriginIsolated),
);
await page.evaluate(() => navigator.serviceWorker.register('sw.js'));
await waitFor(() => page.evaluate(() => !!navigator.serviceWorker.controller), 10000);

check('the engine starts', await openHost(page, stack.app({ url: pageURL })));
check('a page loads', (await results.wait('loaded')) === '1');
check('the worker isolates the page', await page.evaluate(() => crossOriginIsolated));
for (const file of ['engine.js', 'engine.wasm', 'engine.data'])
  check(
    `the site's worker answers ${file}`,
    await page.evaluate(
      async (url) => (await fetch(url)).headers.get('X-Own-Worker') === '1',
      `/engine/${file}`,
    ),
  );

await context.close();
finish();
