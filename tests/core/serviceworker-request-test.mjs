// What a service worker sees of a request of its page, and what the servers get when it passes
// the request on with fetch(event.request) (decision 982): the page's headers without the ones the
// engine adds for the network (Origin, Referer, User-Agent, Sec-Fetch-*), as in WebKit and
// Chromium. A worker cannot send those without a preflight, which most servers refuse: scripts,
// images, styles, fonts and fetches with CORS from another origin failed.
//
//   node tests/core/serviceworker-request-test.mjs [engine-dir]
import {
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

const WORKER = `
addEventListener('install', () => skipWaiting());
addEventListener('activate', (event) => event.waitUntil(clients.claim()));
addEventListener('fetch', (event) => {
  const { request } = event;
  const kind = new URL(request.url).searchParams.get('kind');
  if (!kind) return;
  const seen = [request.mode, request.credentials, request.redirect, request.referrer && 'referrer', ...[...request.headers].map(([name, value]) => name + ':' + value)];
  event.respondWith(fetch(request).then((response) => response, () => Response.error()));
  event.waitUntil(clients.get(event.clientId).then((client) => client?.postMessage([kind, seen])));
});`;

// kind: [how the page asks, mode, credentials, headers of the page itself]
const KINDS = {
  script: ['script', 'no-cors', 'include'],
  scriptAnonymous: ['script', 'cors', 'same-origin', { crossorigin: 'anonymous' }],
  module: ['script', 'cors', 'same-origin', { type: 'module' }],
  image: ['img', 'cors', 'same-origin', { crossorigin: '' }],
  style: ['link', 'cors', 'include', { rel: 'stylesheet', crossorigin: 'use-credentials' }],
  font: ['link', 'cors', 'same-origin', { rel: 'preload', as: 'font', crossorigin: '' }],
  fetch: ['fetch', 'cors', 'same-origin', {}],
  include: ['fetch', 'cors', 'include', { credentials: 'include' }],
  omit: ['fetch', 'cors', 'omit', { credentials: 'omit' }],
  opaque: ['fetch', 'no-cors', 'same-origin', { mode: 'no-cors' }],
  range: ['fetch', 'cors', 'same-origin', { headers: { Range: 'bytes=0-9' } }, 'range:bytes=0-9'],
  post: ['fetch', 'cors', 'same-origin', { method: 'POST', body: 'a' }, 'content-type:text/plain'],
  json: [
    'fetch',
    'cors',
    'same-origin',
    { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'X-Own': '1' } },
    'content-type:application/json',
    'x-own:1',
  ],
};

const PAGE = `<!doctype html><title>Requests through a service worker</title><body><script>
const kinds = ${JSON.stringify(KINDS)};
const seen = {};
const load = (tag, attributes, url) => new Promise((resolve) => {
  const element = document.createElement(tag);
  for (const name in attributes) element.setAttribute(name, attributes[name]);
  element.onload = () => resolve('ok');
  element.onerror = () => resolve('failed');
  element[tag === 'link' ? 'href' : 'src'] = url;
  document.head.append(element);
});
(async () => {
  navigator.serviceWorker.onmessage = ({ data: [kind, headers] }) => (seen[kind] = headers);
  await navigator.serviceWorker.register('/worker.js');
  if (!navigator.serviceWorker.controller)
    await new Promise((resolve) => (navigator.serviceWorker.oncontrollerchange = resolve));
  const outcome = {};
  for (const [kind, [how, , , options]] of Object.entries(kinds)) {
    const url = 'OTHER?kind=' + kind;
    outcome[kind] = how === 'fetch'
      ? await fetch(url, options).then(() => 'ok', () => 'failed')
      : await load(how, options, url);
  }
  while (Object.keys(seen).length < Object.keys(kinds).length) await new Promise((resolve) => setTimeout(resolve, 50));
  console.log('RESULT outcome=' + encodeURIComponent(JSON.stringify({ outcome, seen })));
})();
</script>`;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const requests = [];
const other = await serve((request, response) => {
  const kind = new URL(request.url, 'http://x').searchParams.get('kind');
  requests.push({ kind, method: request.method, headers: request.headers });
  const type = { image: 'image/png', style: 'text/css', font: 'font/woff2' }[kind];
  // Like most servers: a preflight only passes for the headers it knows
  const headers = {
    'Access-Control-Allow-Origin': request.headers.origin ?? '*',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'content-type, x-own',
    'Cache-Control': 'no-store',
    'Content-Type': type ?? 'text/javascript',
  };
  response.writeHead(200, headers).end(kind === 'image' ? PNG : '');
});
const site = await serve((request, response) => {
  const worker = request.url === '/worker.js';
  response
    .writeHead(200, { 'Content-Type': worker ? 'text/javascript' : 'text/html' })
    .end(worker ? WORKER : PAGE.replace('OTHER', other.url.replace('127.0.0.1', 'localhost')));
});

const stack = await startStack({ token: 'worker-request-token-0123456789abcdef' });
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const results = collect(page);
await openHost(page, stack.app({ url: site.url }));
const answer = await results.wait('outcome', 60000);
check('every request went through the worker', !!answer);
const { outcome, seen } = JSON.parse(
  decodeURIComponent(answer ?? '%7B%22outcome%22:{},%22seen%22:{}%7D'),
);

const NETWORK = /^(origin|referer|user-agent|cookie|sec-fetch-)/;
for (const [kind, [, mode, credentials, , ...own]] of Object.entries(KINDS)) {
  const [sawMode, sawCredentials, redirect, referrer, ...headers] = seen[kind] ?? [];
  check(
    `${kind}: loads, the worker sees the page's request`,
    outcome[kind] === 'ok' &&
      sawMode === mode &&
      sawCredentials === credentials &&
      redirect === 'follow' &&
      referrer === 'referrer' &&
      headers.some((header) => header.startsWith('accept:')) &&
      own.every((header) => headers.some((seenHeader) => seenHeader.startsWith(header))) &&
      !headers.some((header) => NETWORK.test(header)),
    `${outcome[kind]}, ${(seen[kind] ?? []).join(' | ')}`,
  );
  const sent = requests.filter((request) => request.kind === kind);
  const { headers: last = {} } = sent.at(-1) ?? {};
  const methods = sent.map((request) => request.method).join();
  const wanted = kind === 'json' ? 'OPTIONS,POST' : kind === 'post' ? 'POST' : 'GET';
  check(
    `${kind}: the server gets the request with the headers of the network`,
    methods === wanted &&
      last.referer === site.url &&
      !!last['user-agent'] &&
      last['sec-fetch-mode'] === mode &&
      last['sec-fetch-site'] === 'cross-site' &&
      (mode === 'no-cors' || last.origin === new URL(site.url).origin),
    `${methods}, origin ${last.origin}, referer ${last.referer}, mode ${last['sec-fetch-mode']}, site ${last['sec-fetch-site']}`,
  );
}

await browser.close();
finish();
