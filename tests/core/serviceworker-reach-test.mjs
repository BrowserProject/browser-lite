// Which requests reach the service worker of a page, and what happens to the ones it leaves alone
// (engine/src/ServiceWorkerWasm.cpp, found with the web platform tests):
// - fetch(), a synchronous XMLHttpRequest and imports of a worker, of one made from a blob: URL in it and
//   of a shared worker; clients.matchAll() lists them
// - a navigation redirected into the scope, a redirect the worker answers with
// - a <video>: answered from the Cache API, refused by the worker
// - a request to another origin that needs a preflight and that the worker leaves alone: the
//   server gets the preflight first, and nothing after it refused
// - an answer the page's Cross-Origin-Embedder-Policy does not allow
// - the time of the worker in the navigation timing
// And of the Cache API: a deleted cache still serves the Cache objects that use it, Vary of a
// response the page cannot read does not count. And credentials of an address go along with the
// later requests of its directory (engine/src/HttpAuth.cpp).
//
//   node tests/core/serviceworker-reach-test.mjs [engine-dir]
import {
  check,
  collect,
  finish,
  launch,
  openHost,
  recordClip,
  serve,
  serveBytes,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const WORKER = `
const seen = [];
addEventListener('install', () => skipWaiting());
addEventListener('activate', (event) => event.waitUntil(clients.claim()));
addEventListener('message', (event) => event.waitUntil((async () => {
  const types = (await clients.matchAll({ type: 'all' })).map((client) => client.type).sort();
  event.source.postMessage({ seen, types });
})()));
addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const name = url.pathname.slice(1);
  seen.push(name);
  const answers = {
    answered: () => new Response('worker'),
    'module.js': () => new Response('export const from = "worker";', { headers: { 'Content-Type': 'text/javascript' } }),
    forward: () => Response.redirect('/answered', 302),
    'cached.webm': async () => (await (await caches.open('videos')).match('/clip.webm')),
    'refused.webm': () => Promise.reject(new Error('refused')),
    embedded: () => fetch('OTHERtext', { mode: 'no-cors' }),
  };
  if (answers[name]) event.respondWith((async () => answers[name]())());
});`;

const THREAD = `
import { from } from '/module.js';
const sync = () => {
  const request = new XMLHttpRequest();
  request.open('GET', '/answered', false);
  request.send();
  return request.responseText;
};
const nested = () => new Promise((resolve) => {
  const source = 'fetch("' + new URL('/answered', location) + '").then((answer) => answer.text()).then(postMessage)';
  new Worker(URL.createObjectURL(new Blob([source]))).onmessage = ({ data }) => resolve(data);
});
postMessage([from, await (await fetch('/answered')).text(), sync(), await nested()].join());`;

const SHARED = `onconnect = async ({ ports }) => ports[0].postMessage(await (await fetch('/answered')).text());`;

// In a frame that a redirect brought into the scope
const INNER = `<!doctype html><script>
const [entry] = performance.getEntriesByType('navigation');
parent.postMessage([!!navigator.serviceWorker.controller, entry.workerStart > 0].join());
</script>`;

const ISOLATED = `<!doctype html><script>
const attempt = (url) => fetch(url, { mode: 'no-cors' }).then((answer) => answer.type, (error) => error.name);
(async () => parent.postMessage([await attempt('/embedded'), await attempt('OTHERtext?policy')].join()))();
</script>`;

const PAGE = `<!doctype html><title>Reach of a service worker</title><body><script>
const report = (key, value) => console.log('RESULT ' + key + '=' + value);
const attempt = async (key, task) => report(key, await task().catch((error) => error.name));
const text = async (url, options) => (await fetch(url, options)).text();
const message = (target) => new Promise((resolve) => (target.onmessage = ({ data }) => resolve(data)));
const frame = (url) => {
  const inner = document.createElement('iframe');
  inner.src = url;
  document.body.append(inner);
  return message(window);
};
const video = (src) => new Promise((resolve) => {
  const element = document.createElement('video');
  element.muted = true;
  element.oncanplaythrough = () => resolve(element.videoWidth);
  element.onerror = () => resolve('error');
  element.src = src;
  document.body.append(element);
});
const login = (path, async) => new Promise((resolve) => {
  const request = new XMLHttpRequest();
  request.onload = () => resolve(request.responseText);
  request.open('GET', path + 'login', async, 'name', 'secret');
  request.send();
});
let shared;
(async () => {
  await (await caches.open('videos')).add('/clip.webm');
  await navigator.serviceWorker.register('/service-worker.js', { scope: '/' });
  if (!navigator.serviceWorker.controller)
    await new Promise((resolve) => (navigator.serviceWorker.oncontrollerchange = resolve));
  const thread = new Worker('/thread.js', { type: 'module' });
  await attempt('thread', () => message(thread));
  shared = new SharedWorker('/shared.js');
  await attempt('shared', () => message(shared.port));
  await attempt('forward', () => text('/forward'));
  await attempt('redirected', () => frame('/away?to=inner'));
  await attempt('cached', () => video('/cached.webm'));
  await attempt('refused', () => video('/refused.webm'));
  await attempt('allowed', () => text('OTHERallowed', { method: 'DELETE', headers: { 'X-Own': '1' } }));
  await attempt('denied', () => text('OTHERdenied', { method: 'DELETE', headers: { 'X-Own': '1' } }));
  await attempt('isolated', () => frame('/isolated'));
  await attempt('deleted', async () => {
    const cache = await caches.open('short');
    await cache.put('/a', new Response('kept'));
    await caches.delete('short');
    const other = await caches.open('short');
    return [await (await cache.match('/a')).text(), await other.match('/a'), (await caches.keys()).join()].join();
  });
  await attempt('vary', async () => {
    const cache = await caches.open('vary');
    await cache.put(new Request('OTHERtext', { mode: 'no-cors', headers: { 'Accept-Language': 'de' } }), await fetch('OTHERtext', { mode: 'no-cors' }));
    await cache.put(new Request('/text', { headers: { 'X-Own': '1' } }), await fetch('/text'));
    const found = async (request) => !!(await cache.match(request));
    return [await found('OTHERtext'), await found('/text'), await found(new Request('/text', { headers: { 'X-Own': '1' } }))].join();
  });
  await attempt('login', async () => [await login('/private/', true), await text('/private/inner'), await text('/public')].join());
  await attempt('waiting', async () => [await login('/office/', false), await text('/office/inner')].join());
  navigator.serviceWorker.controller.postMessage('');
  const { seen, types } = await message(navigator.serviceWorker);
  report('seen', [...new Set(seen)].join());
  report('types', types.join());
})().catch((error) => report('broken', error));
</script>`;

const browser = await launch();
const clip = await recordClip(browser, 1);
const requests = [];
const other = await serve((request, response) => {
  const { pathname, search } = new URL(request.url, 'http://x');
  requests.push(`${request.method} ${pathname}`);
  const allowed = pathname === '/allowed';
  response
    .writeHead(200, {
      'Content-Type': 'text/plain',
      Vary: 'Accept-Language, X-Own',
      ...(search ? { 'Cross-Origin-Resource-Policy': 'cross-origin' } : {}),
      ...(allowed || request.method !== 'OPTIONS' ? { 'Access-Control-Allow-Origin': '*' } : {}),
      ...(allowed
        ? { 'Access-Control-Allow-Methods': 'DELETE', 'Access-Control-Allow-Headers': 'X-Own' }
        : {}),
    })
    .end('other');
});
const otherUrl = other.url.replace('127.0.0.1', 'localhost');
const SCRIPTS = {
  '/service-worker.js': WORKER,
  '/thread.js': THREAD,
  '/shared.js': SHARED,
  '/module.js': 'export const from = "network";',
};
const PAGES = { '/': PAGE, '/inner': INNER, '/isolated': ISOLATED };
const site = await serve((request, response) => {
  const url = new URL(request.url, 'http://x');
  const body = (type, content, headers = {}) =>
    response
      .writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers })
      .end(content.replaceAll('OTHER', otherUrl));
  if (SCRIPTS[url.pathname]) return body('text/javascript', SCRIPTS[url.pathname]);
  if (PAGES[url.pathname])
    return body(
      'text/html',
      PAGES[url.pathname],
      url.pathname === '/isolated' ? { 'Cross-Origin-Embedder-Policy': 'require-corp' } : {},
    );
  if (url.pathname === '/away')
    return response.writeHead(302, { Location: `/${url.searchParams.get('to')}` }).end();
  if (url.pathname === '/clip.webm') return serveBytes(request, response, clip, 'video/webm');
  if (url.pathname === '/text') return body('text/plain', 'network', { Vary: 'X-Own' });
  if (/^\/(private|office)\/|^\/public$/.test(url.pathname))
    return body('text/plain', request.headers.authorization ? 'known' : 'unknown');
  response.writeHead(404, { 'Content-Type': 'text/plain' }).end('network');
});

const stack = await startStack({ token: 'worker-reach-token-0123456789abcdef' });
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const results = collect(page);
await openHost(page, stack.app({ url: site.url }));

const EXPECTED = {
  thread: [
    'worker,worker,worker,worker',
    'a worker of the page: import, fetch, XMLHttpRequest, a worker in it',
  ],
  shared: ['worker', 'a shared worker'],
  forward: ['worker', 'a redirect the service worker answered with comes back to it'],
  redirected: ['true,true', 'a redirected navigation is controlled, with the time of the worker'],
  cached: [undefined, 'a video from the Cache API plays'],
  refused: ['error', 'a video the service worker refuses fails'],
  allowed: ['other', 'a request with a preflight the service worker leaves alone'],
  denied: ['TypeError', 'the same to a server that does not allow it'],
  isolated: [
    'TypeError,opaque',
    'Cross-Origin-Embedder-Policy holds for the answers of the worker',
  ],
  deleted: ['kept,,videos,short', 'a deleted cache stays until its Cache objects are gone'],
  vary: ['true,false,true', 'Vary counts only for responses the page can read'],
  login: ['known,known,unknown', 'credentials of an address hold for its directory'],
  waiting: ['known,known', 'also those of a synchronous XMLHttpRequest'],
  types: [
    'sharedworker,window,window,window,worker,worker',
    'clients.matchAll() lists the workers',
  ],
};
await results.wait('types', 60000);
for (const [key, [expected, title]] of Object.entries(EXPECTED)) {
  const value = await results.wait(key, 1000);
  check(title, expected === undefined ? Number(value) > 0 : value === expected, value);
}
const methods = requests.filter((request) => /allowed|denied/.test(request)).join();
check(
  'the servers get the preflight first, the one that refuses nothing else',
  methods === 'OPTIONS /allowed,DELETE /allowed,OPTIONS /denied',
  methods,
);
check('nothing broke', !(await results.wait('broken', 100)), await results.wait('broken', 100));

await browser.close();
finish();
