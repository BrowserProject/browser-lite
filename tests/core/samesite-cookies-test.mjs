// SameSite of cookies (patch 0193, engine/src/CookieJarWasm.cpp): a cookie with SameSite=Strict or Lax
// stays out of requests other sites start, one with Lax still goes along when the user follows a
// link (a top level GET). One with None or without the attribute goes along everywhere, like in
// Safari. The sites are 127.0.0.1 and localhost, both reach the same server.
//
//   node tests/core/samesite-cookies-test.mjs [engine-dir]
import { WebSocketServer } from 'ws';
import {
  TIMEOUT,
  check,
  evalPage,
  finish,
  launch,
  load,
  openHost,
  pageReader,
  serve,
  startStack,
  timeLimit,
  waitFor,
  wav,
} from '../lib/index.mjs';

timeLimit(3 * TIMEOUT);

const ATTRIBUTES = { strict: '; SameSite=Strict', lax: '; samesite=lax', none: '; SameSite=None' };
const cookies = (prefix) => [
  ...Object.entries(ATTRIBUTES).map(
    ([name, attribute]) => `${prefix}${name}=1; Path=/${attribute}`,
  ),
  `${prefix}plain=1; Path=/`,
];

// The names of the first cookies in each request, by the kind in its address (?kind)
const seen = new Map();
const names = (header, prefix = 'c-') =>
  (header ?? '')
    .split('; ')
    .map((cookie) => cookie.split('=')[0])
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .sort()
    .join('+');

const page = (body) => `<!doctype html><link rel="icon" href="data:,"><body>${body}`;
// Reports what scripts of a page read and may write, through a request without cookies
const REPORT = `
const report = (kind, value) =>
  fetch('/report?' + kind, { method: 'POST', body: value, credentials: 'omit' });
const attempt = async (call) => { try { return await call(); } catch (e) { return e.name; } };
const readCookies = async (kind) => {
  await report(kind, document.cookie);
  await report(kind + '-store', await attempt(async () =>
    (await cookieStore.getAll()).map((cookie) => cookie.name + '=').join('; ')));
};`;
// A shared worker of the page: its requests belong to the site of the page's top frame
const SHARED_WORKER = `
const shared = (kind) => new SharedWorker('/shared-worker.js?' + kind);`;
// What a page of another site can start
const REQUESTS = `
const target = (kind) => SITE + 'cookies?' + kind;
const noCors = { mode: 'no-cors', credentials: 'include' };
addEventListener('load', async () => {
  fetch(target('fetch'), noCors);
  fetch(target('post'), { ...noCors, method: 'POST', body: 'x' });
  new Image().src = target('image');
  navigator.sendBeacon(target('beacon'), 'x');
  const request = new XMLHttpRequest();
  request.open('GET', target('sync'), false);
  request.withCredentials = true;
  try { request.send(); } catch {}
  new WebSocket(target('socket').replace('http', 'ws'));
  new Audio(target('media')).load();
  const worker = new Worker(URL.createObjectURL(new Blob([
    'fetch(' + JSON.stringify(target('worker')) + ', ' + JSON.stringify(noCors) + ')'])));
  await fetch(SITE + 'set?x-', noCors);
  report('requests-done', '');
});`;

const { server, url: siteURL } = await serve((req, res) => {
  const url = new URL(req.url, 'http://test');
  const kind = url.search.slice(1);
  const html = (body, headers = {}) =>
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers }).end(page(body));
  switch (url.pathname) {
    // Sets cookies named after ?prefix
    case '/set':
      return html(`<script>${REPORT}readCookies('own')</script>`, {
        'Set-Cookie': cookies(kind),
      });
    case '/cookies':
      seen.set(kind, names(req.headers.cookie));
      seen.set(`${kind}:x`, names(req.headers.cookie, 'x-'));
      if (kind === 'media') return res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(wav(1));
      return html(
        `<script>${REPORT}readCookies('${kind}-dom');
        fetch('/cookies?${kind}-inner');
        new WebSocket(location.origin.replace('http', 'ws') + '/cookies?${kind}-socket');
        ${SHARED_WORKER}shared('${kind}-shared')</script>`,
        kind === 'link' ? { 'Set-Cookie': cookies('l-') } : {},
      );
    // In a frame of the other site: reads and writes cookies by script
    case '/frame':
      seen.set('frame', names(req.headers.cookie));
      return html(`<script>${REPORT}(async () => {
        for (const cookie of ${JSON.stringify(cookies('f-'))}) document.cookie = cookie;
        await attempt(() => cookieStore.set('f-store', '1'));
        await readCookies('frame-dom');
      })();${SHARED_WORKER}shared('frame-shared')</script>`);
    case '/shared-worker.js':
      return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`
        fetch('/cookies?${kind}', { credentials: 'include' });
        new WebSocket(location.origin.replace('http', 'ws') + '/cookies?${kind}-socket');`);
    case '/redirect':
      return res.writeHead(302, { Location: decodeURIComponent(kind) }).end();
    case '/requests':
      return html(
        `<script>const SITE = ${JSON.stringify(siteURL)};${REPORT}${REQUESTS}</script>
        <iframe src="${siteURL}frame"></iframe>`,
      );
    case '/leave':
      return html(`<a href="${siteURL}cookies?link">link</a>
        <form method="post" action="${siteURL}cookies?form"></form>`);
    case '/report': {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      return req.on('end', () => {
        seen.set(kind, names(body));
        for (const prefix of ['f-', 'x-', 'l-'])
          seen.set(`${kind}:${prefix[0]}`, names(body, prefix));
        res.writeHead(204).end();
      });
    }
    default:
      return res.writeHead(404).end();
  }
});
const sockets = new WebSocketServer({ server });
sockets.on('connection', (socket, req) =>
  seen.set(new URL(req.url, 'http://test').search.slice(1), names(req.headers.cookie)),
);
const otherURL = siteURL.replace('127.0.0.1', 'localhost');

const ALL = 'lax+none+plain+strict';
const TOP_LEVEL = 'lax+none+plain';
const CROSS_SITE = 'none+plain';
const expectCookies = async (name, kind, expected) => {
  const arrived = await waitFor(() => seen.has(kind), TIMEOUT / 2);
  check(name, seen.get(kind) === expected, arrived ? `${seen.get(kind)} (${expected})` : 'missing');
};

const stack = await startStack();
const browser = await launch();
const host = await browser.newPage();
check('host page starts', await openHost(host, stack.app({ url: 'about:blank' })));

// The site itself
await load(host, `${siteURL}set?c-`);
await expectCookies('document.cookie of the site has every cookie', 'own', ALL);
await expectCookies('cookieStore of the site has every cookie', 'own-store', ALL);
await load(host, `${siteURL}cookies?own-page`);
await expectCookies('a typed address gets every cookie', 'own-page', ALL);
await expectCookies('a request of the site gets every cookie', 'own-page-inner', ALL);
await expectCookies('a WebSocket of the site gets every cookie', 'own-page-socket', ALL);
await expectCookies('a shared worker of the site gets every cookie', 'own-page-shared', ALL);
await expectCookies(
  'a WebSocket of a shared worker gets every cookie',
  'own-page-shared-socket',
  ALL,
);

// Another site
await load(host, `${otherURL}requests`);
for (const kind of [
  'fetch',
  'post',
  'image',
  'beacon',
  'sync',
  'socket',
  'media',
  'worker',
  'frame',
])
  await expectCookies(`cross-site ${kind}: no Strict and no Lax cookie`, kind, CROSS_SITE);
await expectCookies('document.cookie in a cross-site frame', 'frame-dom', CROSS_SITE);
await expectCookies('cookieStore in a cross-site frame', 'frame-dom-store', CROSS_SITE);
await expectCookies('a cross-site frame writes no Strict or Lax cookie', 'frame-dom:f', CROSS_SITE);
await expectCookies('a shared worker of a cross-site frame', 'frame-shared', CROSS_SITE);
await expectCookies(
  'a WebSocket of a shared worker of a cross-site frame',
  'frame-shared-socket',
  CROSS_SITE,
);
await waitFor(() => seen.has('requests-done'), 30000);

// The host opens a link in a new view, then restores that entry in a fresh one.
await host.evaluate((url) => {
  const { browser, view } = window.blTest;
  window.linkTab = browser.createView({ url, linkSource: view() });
}, `${siteURL}cookies?new-tab`);
await expectCookies('a link opened by the host on another site', 'new-tab', TOP_LEVEL);
await waitFor(() => seen.has('new-tab-dom'), 30000);
await host.evaluate((url) => {
  const { browser } = window.blTest;
  const { history } = window.linkTab;
  browser.createView({ url, linkSource: window.linkTab });
  const copy = structuredClone(history);
  copy.entries[copy.index].url += '-restored';
  browser.createView({ history: copy });
}, `${siteURL}cookies?same-tab-site`);
await expectCookies('a link of the same site opened by the host', 'same-tab-site', ALL);
await expectCookies('a restored cross-site link', 'new-tab-restored', TOP_LEVEL);

// The user leaves the other site by a link and by a form
await load(host, `${otherURL}leave`);
await waitFor(() => evalPage(host, 'document.links.length'), 30000);
await evalPage(host, 'document.links[0].click()');
await expectCookies('a link of another site: Lax, but no Strict cookie', 'link', TOP_LEVEL);
await expectCookies('document.cookie of the page behind the link', 'link-dom', ALL);
await expectCookies('cookieStore of the page behind the link', 'link-dom-store', ALL);
await expectCookies('the page behind the link may set every cookie', 'link-dom:l', ALL);
await expectCookies('a request of the page behind the link', 'link-inner', ALL);
await expectCookies('a WebSocket of the page behind the link', 'link-socket', ALL);
await expectCookies('a cross-site response set no Strict or Lax cookie', 'link-dom:x', CROSS_SITE);
await load(host, `${otherURL}leave`);
await waitFor(() => evalPage(host, 'document.forms.length'), 30000);
await evalPage(host, 'document.forms[0].submit()');
await expectCookies('a form POST of another site: no Strict and no Lax cookie', 'form', CROSS_SITE);

// A redirect over another site counts as cross-site
await load(host, `${siteURL}cookies?before-redirect`);
await expectCookies('typed address again', 'before-redirect', ALL);
// The page before it is still there until the answer comes
const read = pageReader(host);
await waitFor(() => read(`location.search === '?before-redirect'`), 30000);
const over = (kind) => `${otherURL}redirect?${encodeURIComponent(`${siteURL}cookies?${kind}`)}`;
await evalPage(host, `fetch('${over('redirect')}', { mode: 'no-cors', credentials: 'include' })`);
await expectCookies('a request redirected by another site', 'redirect', CROSS_SITE);

// Restored history and going back from another site repeat the navigation the user made
await host.evaluate(
  ([site, other]) => {
    const entry = (url) => ({ url, title: '', scrollX: 0, scrollY: 0 });
    window.restored = window.blTest.browser.createView({
      container: document.getElementById('view'),
      history: {
        index: 1,
        entries: [entry(`${site}cookies?back`), entry(`${other}cookies?shown`)],
      },
    });
  },
  [siteURL, otherURL],
);
await waitFor(() => seen.has('shown-dom'), 30000);
await host.evaluate(() => window.restored.back());
await expectCookies('back from another site gets every cookie', 'back', ALL);

await browser.close();
finish();
