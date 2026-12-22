// When the requests of a long task leave (engine/src/HttpCacheIndex.cpp): a page starts requests in
// the middle of a task that goes on for seconds, the server records when they arrive.
// - A cacheable GET without an entry in the HTTP cache leaves at once like a POST or a no-store
//   request, however the script starts it: fetch, XMLHttpRequest, an image, a script element, a frame's
//   document, and a script of a cross-site frame. Before, each asked the main thread for its entry
//   and the answer waited for the end of the task.
// - An entry still answers: a fresh one without a request, a stale one with a conditional request, a
//   range from the stored pieces; also one stored a moment ago, and one of an earlier engine, whose
//   list is read again when the host page loads anew.
// - Responses do not wait for the task either: more requests to one HTTP/1.1 server than it gets
//   connections (6) all arrive during the task, each connection goes on to the next one. And
//   hundreds of small responses in pieces, whose last bytes arrive while the engine takes the
//   response, are whole.
// - After browser.storage.clearCaches() the same resource comes from the network, then from the
//   new cache.
//
//   node tests/core/request-start-test.mjs [engine-dir]
import {
  check,
  collect,
  evalPage,
  finish,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();

// How long the task goes on after it started the requests, and within which time they arrive
const TASK_MS = 3000;
const ARRIVAL_MS = 50;

const MANY = 20;
const MANY_BYTES = 20000;

const SCRIPT = `
const MANY = ${MANY};
const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A task that works, starts the requests and works on
const inTask = (start) => new Promise((resolve) => setTimeout(() => {
  busy(200);
  const at = Date.now();
  const done = start();
  busy(${TASK_MS});
  resolve([at, done]);
}));
const get = (kind) => '/cacheable?' + kind;
const kinds = {
  fetch: () => fetch(get('fetch')).then((r) => r.text()),
  xhr: () => new Promise((resolve) => {
    const request = new XMLHttpRequest();
    request.open('GET', get('xhr'));
    request.onload = () => resolve(request.responseText);
    request.send();
  }),
  image: () => new Promise((resolve) => { const image = new Image(); image.onerror = resolve; image.src = get('image'); }),
  script: () => new Promise((resolve) => {
    const script = document.createElement('script');
    script.onload = resolve;
    script.src = get('script');
    document.head.append(script);
  }),
  frame: () => new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.onload = resolve;
    frame.src = get('frame');
    document.body.append(frame);
  }),
  post: () => fetch('/cacheable?post', { method: 'POST', body: 'x' }),
  nostore: () => fetch(get('nostore'), { cache: 'no-store' }),
};
`;
const PAGE = `<!doctype html><title>Request start</title><body><script>${SCRIPT}
window.run = async () => {
  for (const [kind, start] of Object.entries(kinds)) {
    const [at, done] = await inTask(start);
    await done;
    console.log('RESULT ' + kind + '=' + at);
  }
  console.log('RESULT all=1');
};
window.many = async () => {
  const [at, done] = await inTask(() => Promise.all(Array.from({ length: MANY }, async (_, i) => {
    const response = await fetch('/many?' + i, { cache: 'no-store' });
    const text = await response.text();
    return response.status + ':' + text.length + ':' + text.slice(-2);
  })));
  console.log('RESULT many=' + at + '/' + [...new Set(await done)].join(','));
};
window.flood = async () => {
  let whole = 0;
  for (let round = 0; round < 40; round++) {
    const texts = await Promise.all(Array.from({ length: 24 }, async (_, i) =>
      (await fetch('/pieces?' + round + '-' + i, { cache: 'no-store' })).text()));
    whole += texts.filter((text) => text === 'one two three').length;
  }
  console.log('RESULT flood=' + whole);
};
// Fetched before the task; in the task again: fresh, stale with an ETag, a range of a stored file
window.cached = async (round) => {
  const read = async (url, init) => (await fetch(url, init)).text();
  const requests = () => Promise.all([
    read('/fresh'), read('/stale'), read('/file', { headers: { Range: 'bytes=2-4' } }),
  ]);
  await requests();
  await read('/file', { headers: { Range: 'bytes=0-' } });
  // Storing goes over the main thread to the host's Cache API
  await later(1000);
  console.log('RESULT stored' + round + '=1');
};
window.again = async (round) => {
  const read = async (url, init) => (await fetch(url, init)).text();
  const [, done] = await inTask(() => Promise.all([
    read('/fresh'), read('/stale'), read('/file', { headers: { Range: 'bytes=2-4' } }),
  ]));
  console.log('RESULT again' + round + '=' + (await done).join(','));
};
console.log('RESULT ready=1');
</script>
<iframe src="OTHER/inner"></iframe>`;
const INNER = `<!doctype html><script>${SCRIPT}
addEventListener('message', async () => {
  const [at, done] = await inTask(() => fetch(get('inner')).then((r) => r.text()));
  await done;
  console.log('RESULT inner=' + at);
});
</script>`;
const arrivals = new Map();
const manyArrivals = [];
const counts = { fresh: 0, stale: 0, notModified: 0, file: 0 };
const FILE = 'abcdefgh';
const { url: siteURL } = await serve((req, res) => {
  const url = new URL(req.url, 'http://test');
  const html = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  switch (url.pathname) {
    case '/':
      return res
        .writeHead(200, html)
        .end(PAGE.replace('OTHER', siteURL.replace('127.0.0.1', 'localhost').replace(/\/$/, '')));
    case '/inner':
      return res.writeHead(200, html).end(INNER);
    case '/cacheable':
      arrivals.set(url.search.slice(1), Date.now());
      req.resume();
      return res
        .writeHead(200, {
          'Content-Type': url.search === '?frame' ? 'text/html' : 'text/javascript',
          'Cache-Control': 'max-age=600',
        })
        .end('/* */');
    case '/many':
      manyArrivals.push(Date.now());
      return res
        .writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
        .end(`${'x'.repeat(MANY_BYTES - 1)}y`);
    case '/pieces':
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.write('one ');
      return setImmediate(() => {
        res.write('two ');
        setImmediate(() => res.end('three'));
      });
    case '/fresh':
      counts.fresh++;
      return res
        .writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'max-age=600' })
        .end('fresh');
    case '/stale':
      counts.stale++;
      if (req.headers['if-none-match'] === '"s"') {
        counts.notModified++;
        return res.writeHead(304, { ETag: '"s"', 'Cache-Control': 'no-cache' }).end();
      }
      return res
        .writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-cache', ETag: '"s"' })
        .end('stale');
    case '/file': {
      counts.file++;
      const [, first, last] = /bytes=(\d+)-(\d*)/.exec(req.headers.range);
      const end = last ? Number(last) : FILE.length - 1;
      return res
        .writeHead(206, {
          'Content-Type': 'text/plain',
          'Cache-Control': 'max-age=600',
          ETag: '"f"',
          'Content-Range': `bytes ${first}-${end}/${FILE.length}`,
          'Content-Length': end - Number(first) + 1,
        })
        .end(FILE.slice(Number(first), end + 1));
    }
  }
  res.writeHead(404).end();
});

const stack = await startStack({ token: 'request-start-0123456789abcdef' });
const browser = await launch();
// The HTTP cache needs a persistent origin: one context for all visits
const context = await browser.newContext();
const page = await context.newPage();
const results = collect(page);
const open = () => openHost(page, stack.app({ url: siteURL, persistent: '1' }));

check('page loaded', await open());
await results.wait('ready');
await evalPage(page, 'run()');
await results.wait('all', 120000);
const names = {
  fetch: 'fetch',
  xhr: 'XMLHttpRequest',
  image: 'an image',
  script: 'a script element',
  frame: "a frame's document",
  post: 'a POST request',
  nostore: 'a no-store request',
  inner: 'fetch in a cross-site frame',
};
await evalPage(page, "frames[0].postMessage('go', '*')");
await results.wait('inner', 60000);
for (const [kind, name] of Object.entries(names)) {
  const waited = arrivals.get(kind) - Number(results.get(kind));
  check(
    `${name} in a long task arrives within ${ARRIVAL_MS} ms`,
    waited <= ARRIVAL_MS,
    `${waited} ms, the task went on for ${TASK_MS} ms`,
  );
}

await evalPage(page, 'many()');
const [manyAt, manyAnswers] = (await results.wait('many', 60000)).split('/');
const inTime = manyArrivals.filter((at) => at - Number(manyAt) < TASK_MS / 2).length;
check(
  `${MANY} requests to one server arrive during the long task`,
  inTime === MANY,
  `${inTime} arrived`,
);
check('their responses are whole', manyAnswers === `200:${MANY_BYTES}:xy`, manyAnswers);

await evalPage(page, 'flood()');
const whole = await results.wait('flood', 90000);
check('960 small responses in pieces are whole', whole === '960', String(whole));

// Entries answer, whoever stored them
const expected = 'fresh,stale,cde';
const visit = async (round, note) => {
  const before = { ...counts };
  await evalPage(page, `again(${round})`);
  const answer = await results.wait(`again${round}`, 60000);
  check(`${note}: right contents`, answer === expected, String(answer));
  return {
    fresh: counts.fresh - before.fresh,
    stale: counts.stale - before.stale,
    notModified: counts.notModified - before.notModified,
    file: counts.file - before.file,
  };
};
const fromCache = (seen) =>
  seen.fresh === 0 && seen.stale === 1 && seen.notModified === 1 && seen.file === 0;
await evalPage(page, 'cached(1)');
await results.wait('stored1', 60000);
let seen = await visit(1, 'stored a moment ago');
check(
  'stored a moment ago: no request for the fresh one and the range, a 304 for the stale one',
  fromCache(seen),
  JSON.stringify(seen),
);

// A new engine: WebKit's memory cache is empty, the first lookups come while the list is read
results.delete('ready');
check('page loaded again', await open());
await results.wait('ready');
seen = await visit(2, 'stored by an earlier engine');
check('stored by an earlier engine: from the cache', fromCache(seen), JSON.stringify(seen));

await page.evaluate(() => window.blTest.browser.storage.clearCaches());
results.delete('ready');
await load(page, siteURL);
await waitFor(() => results.has('ready'), 30000);
await evalPage(page, 'cached(3)');
await results.wait('stored3', 60000);
seen = await visit(3, 'stored after clearCaches()');
check('stored after clearCaches(): from the new cache', fromCache(seen), JSON.stringify(seen));

await browser.close();
finish();
