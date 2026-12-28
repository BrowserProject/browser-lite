// Clear-Site-Data (engine/src/SiteData.cpp): a response with it empties what its origin has stored.
// Cookies, also those scripts do not see and those of other hosts of the site, localStorage,
// sessionStorage, IndexedDB, the Cache API, the private file system, service workers and the HTTP cache.
// Another origin keeps its own, a value of the header clears only what it names, and the storage
// works on afterwards.
//
//   node tests/core/clear-site-data-test.mjs [engine-dir]
import {
  check,
  collect,
  evalPage,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const PAGE = `<!doctype html><title>Site data</title><script>
const report = (key, value) => console.log('RESULT ' + key + '=' + value);
const wait = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const open = async () => {
  const request = indexedDB.open('data', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('store');
  const database = await wait(request);
  // Whoever deletes the database closes it
  return database;
};
const fill = async () => {
  localStorage.setItem('local', '1');
  sessionStorage.setItem('session', '1');
  document.cookie = 'script=1; path=/';
  await fetch('/cookie');
  const database = await open();
  await wait(database.transaction('store', 'readwrite').objectStore('store').put('1', 'key'));
  database.close();
  await (await caches.open('cache')).put('/a', new Response('1'));
  const root = await navigator.storage.getDirectory();
  await root.getFileHandle('file', { create: true });
  await navigator.serviceWorker.register('/worker.js');
  await navigator.serviceWorker.ready;
};
// The file has the number of its request. It is stored a little after it came
const number = async () => (await fetch('/cached')).text();
const stored = async () => {
  for (let i = 0; i < 50; i++) {
    const first = await number();
    if (first === (await number())) return first;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return 'never';
};
const list = async () => {
  const names = [];
  if (localStorage.length) names.push('local');
  if (sessionStorage.length) names.push('session');
  names.push(...(await (await fetch('/cookies')).text()).split('; ').filter(Boolean).sort());
  const databases = await indexedDB.databases();
  if (databases.length) names.push('database');
  if ((await caches.keys()).length) names.push('caches');
  const root = await navigator.storage.getDirectory();
  for await (const name of root.keys()) names.push(name);
  if ((await navigator.serviceWorker.getRegistrations()).length) names.push('worker');
  return names.join() || 'nothing';
};
if (location.search === '?left')
  addEventListener('pageshow', ({ persisted }) => report('shown', persisted + ':' + Math.random()));
(async () => {
  if (location.search === '?left') return;
  if (location.search.startsWith('?signed')) {
    if (location.search === '?signed') await fetch('/signout?cache');
    return report('signed', Math.random());
  }
  if (location.search === '?other') {
    localStorage.setItem('local', '1');
    return report('other', 1);
  }
  if (location.search === '?still') return report('still', localStorage.length);
  await fill();
  report('before', await list());
  const first = await stored();
  await fetch('/signout?cookies');
  report('cookies', await list());
  await fetch('/signout?storage');
  report('storage', await list());
  await fetch('/signout?cache');
  report('cache', [first !== 'never', (await number()) === first, (await stored()) !== 'never'].join());
  await fill();
  report('again', await list());
})().catch((error) => report('broken', error));
</script>`;

let cached = 0;
const site = await serve((request, response) => {
  const { pathname, search } = new URL(request.url, 'http://x');
  if (pathname === '/cookie')
    response.setHeader('Set-Cookie', [
      'hidden=1; path=/; HttpOnly',
      'long=1; path=/; Max-Age=9000',
    ]);
  if (pathname === '/signout') response.setHeader('Clear-Site-Data', `"${search.slice(1)}"`);
  if (pathname === '/cached') {
    cached++;
    response.setHeader('Cache-Control', 'max-age=9000');
  }
  const type = { '/': 'text/html', '/worker.js': 'text/javascript' }[pathname] ?? 'text/plain';
  const body =
    { '/': PAGE, '/cached': `${cached}`, '/cookies': request.headers.cookie ?? '' }[pathname] ?? '';
  response.writeHead(200, { 'Content-Type': type }).end(body);
});

const stack = await startStack({ token: 'site-data-token-0123456789abcdef' });
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
const other = site.url.replace('127.0.0.1', 'localhost');
await openHost(page, stack.app({ url: `${other}?other`, persistent: '1' }));
await results.wait('other');
// The value of key once it is another one than before
const until = async (key, before) => {
  for (let i = 0; i < 100 && results.get(key) === before; i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  return `${results.get(key)}`;
};
const open = (url) => page.evaluate((url) => void window.blTest.open(url), url);
await open(site.url);

const ALL = 'local,session,hidden=1,long=1,script=1,database,caches,file,worker';
const equal = async (what, key, wanted) => {
  const value = await results.wait(key);
  check(what, value === wanted, value);
};
await equal('everything is stored', 'before', ALL);
await equal('"cookies": also those scripts do not see', 'cookies', ALL.replace(/\w+=1,/g, ''));
await equal('"storage": the rest', 'storage', 'nothing');
await equal('it can be filled again', 'again', ALL);
await equal('"cache": the HTTP cache, which goes on afterwards', 'cache', 'true,false,true');
const rejected = await page.evaluate(() => {
  const { storage } = window.blTest.browser;
  return ['data:,test', 'not a URL', 'file:///page', 'blob:https://example.org/id'].every((url) => {
    try {
      storage.clearSiteData(url);
      return false;
    } catch (error) {
      return error.code === 'invalid-options';
    }
  });
});
check('the host rejects invalid and non-HTTP addresses', rejected);
await evalPage(page, "stored().then(value => report('cachedBefore', value))");
const cachedBefore = await results.wait('cachedBefore');
await page.evaluate((url) => window.blTest.browser.storage.clearSiteData(url), site.url + 'path?q');
await evalPage(
  page,
  "list().then(value => report('host', value)); number().then(value => report('cachedAfter', value))",
);
await equal('the host clears storage, cookies and service workers', 'host', 'nothing');
const cachedAfter = await results.wait('cachedAfter');
check(
  'the host clears the HTTP cache',
  !!cachedAfter && cachedBefore !== 'never' && cachedAfter !== cachedBefore,
);
await open(`${other}?still`);
await equal('another origin keeps its storage', 'still', '1');
check('nothing broke', !results.get('broken'), results.get('broken'));

// Back to a page left before: from memory, but not once the user has signed out
const leave = async (query) => {
  await page.evaluate((url) => window.blTest.view().load(url), `${site.url}?left`);
  const before = await until('shown', results.get('shown'));
  await page.evaluate((url) => window.blTest.view().load(url), site.url + query);
  await until('signed', results.get('signed'));
  await page.evaluate(() => window.blTest.view().back());
  return (await until('shown', before)).split(':')[0];
};
await open(site.url + '?left');
const kept = await leave('?signed=no');
check('back shows a page that was left out of memory', kept === 'true', kept);
const signedOut = await leave('?signed');
check('but loads it again after "cache"', signedOut === 'false', signedOut);

await browser.close();
finish();
