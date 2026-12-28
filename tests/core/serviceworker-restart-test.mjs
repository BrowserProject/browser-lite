// The host page is left and loaded again, right after a page registered its service worker and after
// waits around the moment its database is written as a whole: the worker controls the first page of
// every start. Also what a page deleted stays deleted: a localStorage that was emptied and a database of
// IndexedDB.
// - With the registrations only in the log of commits (engine/src/MemoryVFS.cpp) WebKit did not find
//   them, as it looked for the file of the database.
// - The first navigation sometimes came before the engine had read which origins have a worker.
//
//   node tests/core/serviceworker-restart-test.mjs [engine-dir]
//   ROUNDS: profiles (default 2)
import {
  SWIFTSHADER,
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

const ROUNDS = Number(process.env.ROUNDS ?? 2);
timeLimit(180000 + ROUNDS * 120000);

const PAGE = `<!doctype html><title>Restart</title><script>
const log = (key, value) => console.log('RESULT ' + key + '=' + value);
const request = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
(async () => {
  const controlled = !!navigator.serviceWorker.controller;
  // The host page is left right after a registration and a change of localStorage, both not on disk
  if (location.search === '?early') {
    log('start', controlled);
    if (!controlled) {
      const changed = new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
      await navigator.serviceWorker.register('/sw.js');
      await changed;
    }
    localStorage.setItem('early', Date.now());
    return log('done', 1);
  }
  const starts = Number(localStorage.getItem('starts')) + 1;
  log('start', [controlled, starts, (await indexedDB.databases()).length, (await navigator.serviceWorker.getRegistrations()).length].join());
  if (location.search === '?delete') {
    localStorage.clear();
    await request(indexedDB.deleteDatabase('values'));
  } else {
    localStorage.setItem('starts', starts);
    const open = indexedDB.open('values', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('values');
    (await request(open)).close();
    await navigator.serviceWorker.register('/sw.js');
    if (!navigator.serviceWorker.controller)
      await Promise.race([new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })), new Promise((resolve) => setTimeout(resolve, 10000))]);
  }
  log('done', 1);
})().catch((error) => log('start', error));
</script>`;
const WORKER = `addEventListener('install', () => skipWaiting());
addEventListener('activate', (event) => event.waitUntil(clients.claim()));
addEventListener('fetch', () => {});`;
const { url: siteURL } = await serve((req, res) => {
  const script = req.url === '/sw.js';
  res
    .writeHead(200, { 'Content-Type': script ? 'text/javascript' : 'text/html; charset=utf-8' })
    .end(script ? WORKER : PAGE);
});
const stack = await startStack({ token: 'worker-restart-token-0123456789' });
const browser = await launch({ args: SWIFTSHADER });

// Left this long after the page was done (ms). The whole database is written about 1 s after a change
const WAITS = [0, 100, 1100, 1300, 1700, 2500];
const wrong = [];
const kept = [];
for (let round = 0; round < ROUNDS; round++) {
  const context = await browser.newContext({ viewport: { width: 400, height: 300 } });
  const page = await context.newPage();
  const results = collect(page);
  const start = async (query, wait) => {
    results.clear();
    await openHost(page, stack.app({ url: siteURL + query, persistent: '1' }));
    const state = await results.wait('start', 60000);
    await results.wait('done', 60000);
    await page.waitForTimeout(wait);
    return state;
  };
  await start('?early', 100);
  const early = await start('?early', 0);
  if (early !== 'true') wrong.push(`${early} instead of true 100 ms after the registration`);
  for (const [i, wait] of WAITS.entries()) {
    const state = await start('', wait);
    const expected = `true,${i + 1},${i ? 1 : 0},1`;
    if (state !== expected)
      wrong.push(`${state} instead of ${expected} after ${WAITS[i - 1] ?? 0} ms`);
  }
  // Deleted right after a start, and looked at in the next one
  const wait = round % 2 ? 1300 : 0;
  await start('?delete', wait);
  const state = await start('', 0);
  if (!state?.startsWith('true,1,0,')) kept.push(`${state} ${wait} ms after the deletion`);
  await context.close();
}
check('the worker controls the first page after a start', !wrong.length, wrong.join(' | '));
check('what a page deleted stays deleted', !kept.length, kept.join(' | '));
await browser.close();
finish();
