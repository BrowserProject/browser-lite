// What a server decides about the pages around its own (patch 0354):
// - Cross-Origin-Opener-Policy: a popup with it and the page that opened it do not reach each other,
//   also when only a later page or a redirect of the popup has it; without it they do
// - going back from another site to a page with it takes the page out of the back/forward cache, with
//   its window as before
// - Cross-Origin-Embedder-Policy: a page with it shows only frames and starts only workers that
//   have it too
//
//   node tests/core/opener-policy-test.mjs [engine-dir]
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

// Tells the page that opened it what it sees of it
const POPUP = `<!doctype html><title>Popup</title><script>
if (location.search === '?free') console.log('RESULT session=' + sessionStorage.getItem('opener'));
new BroadcastChannel('popup').postMessage([location.search, !!opener, name].join());
</script>`;
// Goes on to a page with the policy once its opener has seen it
const LEAVING = `<!doctype html><title>Leaving</title><script>
onmessage = () => (location.href = '/popup?later&policy');
opener.postMessage('ready');
</script>`;
const FRAME = `<!doctype html><script>parent.postMessage(location.search);</script>`;
const EMBEDDER = `<!doctype html><title>Embedder</title><body><script>
const outcome = (start) => new Promise((resolve) => {
  start(resolve);
  setTimeout(resolve, 3000, 'nothing');
});
const frame = (query) => outcome((resolve) => {
  onmessage = ({ data }) => resolve(data);
  const inner = document.createElement('iframe');
  inner.src = '/frame' + query;
  document.body.append(inner);
});
const worker = (query) => outcome((resolve) => {
  const inner = new Worker('/worker.js' + query);
  inner.onmessage = ({ data }) => resolve(data);
  inner.onerror = () => resolve('error');
});
(async () => {
  console.log('RESULT frames=' + [await frame('?with&embed'), await frame('?without')].join());
  console.log('RESULT workers=' + [await worker('?with&embed'), await worker('?without')].join());
})();
</script>`;
// The page with the policy that the view leaves and comes back to
const LEFT = `<!doctype html><title>Left</title><script>
const self0 = window;
let count = 0;
addEventListener('pageshow', ({ persisted }) =>
  console.log('RESULT shown' + ++count + '=' + [persisted, self0 === window, self0.count === undefined, typeof later].join()));
var later = 1;
</script>`;
const PAGE = `<!doctype html><title>Opener</title><script>
const report = (key, value) => console.log('RESULT ' + key + '=' + value);
const popups = new BroadcastChannel('popup');
const seen = async (url, leave) => {
  const heard = new Promise((resolve) => (popups.onmessage = ({ data }) => resolve(data)));
  const popup = window.open(url, 'popup' + Math.random().toString(36).slice(2, 4));
  if (leave) onmessage = () => popup.postMessage('go');
  const answer = (await heard).replace(/popup../, 'named');
  // The window closes for this side in a later task
  for (let i = 0; i < 40 && !popup.closed; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  report(new URLSearchParams(url.split('?')[1]).keys().next().value, answer + ',' + popup.closed);
};
(async () => {
  sessionStorage.setItem('opener', 1);
  await seen('/popup?free');
  await seen('/popup?own&policy');
  await seen('/leaving?later', true);
  await seen('/redirect?redirected&policy');
  report('done', 1);
})();
</script>`;

const PAGES = {
  '/': PAGE,
  '/popup': POPUP,
  '/leaving': LEAVING,
  '/frame': FRAME,
  '/embedder': EMBEDDER,
  '/left': LEFT,
};
const reports = [];
const site = await serve((request, response) => {
  if (request.url === '/reports' && request.method === 'POST') {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      reports.push(...JSON.parse(body));
      response.writeHead(204).end();
    });
    return;
  }
  const { pathname, searchParams } = new URL(request.url, 'http://x');
  if (searchParams.has('own')) {
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin; report-to="group"');
    response.setHeader('Reporting-Endpoints', 'group="/reports"');
  } else if (searchParams.has('policy') || pathname === '/left')
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (searchParams.has('embed') || pathname === '/embedder')
    response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  if (pathname === '/redirect')
    return response.writeHead(302, { Location: '/popup?redirected' }).end();
  if (pathname === '/worker.js')
    return response
      .writeHead(200, { 'Content-Type': 'text/javascript' })
      .end('postMessage(location.search)');
  response.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGES[pathname] ?? 'other');
});

const stack = await startStack({ token: 'opener-policy-token-0123456789abcdef' });
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const results = collect(page);
await openHost(page, stack.app({ url: 'about:blank' }));
await page.evaluate((origin) => {
  window.blTest.browser.setPermission(origin, 'popups', 'grant');
}, new URL(site.url).origin);
const open = (path) => page.evaluate((url) => void window.blTest.open(url), site.url + path);
const equal = async (what, key, wanted) => {
  const value = await results.wait(key);
  check(what, value === wanted, value);
};

await open('');
await equal('a popup and its opener reach each other', 'free', '?free,true,named,false');
await equal('and the popup starts with a copy of its sessionStorage', 'session', '1');
await equal('not with the policy', 'own', '?own&policy,false,,true');
await equal('nor when the popup goes on to such a page', 'later', '?later&policy,false,,true');
await equal('nor after a redirect with it', 'redirected', '?redirected,false,,true');
await results.wait('done');
for (let i = 0; i < 50 && !reports.length; i++) await page.waitForTimeout(100);
check(
  'a popup reports the switch to the endpoint of its own response',
  reports.some(
    ({ type, url, body }) =>
      type === 'coop' &&
      url === `${site.url}popup?own&policy` &&
      body.type === 'navigation-to-response' &&
      body.disposition === 'enforce' &&
      body.effectivePolicy === 'same-origin',
  ),
  JSON.stringify(reports),
);

await open('embedder');
await equal('only frames with the embedder policy', 'frames', '?with&embed,nothing');
await equal('only workers with it', 'workers', '?with&embed,error');

await open('left');
await equal('a page with the policy', 'shown1', 'false,true,true,number');
await page.evaluate((url) => window.blTest.view().load(url), `${site.url}elsewhere`);
await page.waitForFunction(() => window.blTest.view().url.endsWith('elsewhere'));
await page.evaluate(() => window.blTest.view().back());
await equal('comes back out of the cache as it was', 'shown2', 'true,true,true,number');

await browser.close();
finish();
