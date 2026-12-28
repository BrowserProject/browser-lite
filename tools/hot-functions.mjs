// Records which engine functions run, for the split of engine.wasm (#238, tools/split-engine.mjs):
// starts the demo in Chromium with the unsplit engine (engine.full.wasm of a build, with function
// names) on a first visit and again after a restart, and the core's test host page, with a local
// page, then each site in a fresh Chromium, scrolled; V8 compiles each function at its first call.
// engine/hot-functions.txt gets what the start, MIN_SITES of the sites or the page main thread
// ran as hot, the other functions of the build as cold. Run it after changes that add or rename
// much engine code (a WebKit update), or when tests/core/deferred-test.mjs finds the start
// needing a chunk: functions newer than the list stay in engine.wasm. The start includes a page
// with text in Arial and other scripts whose fonts come late (#255: the text goes on without them)
// and a host with cameras, a microphone and a voice. Also a host without WebGL, which shows the frames
// of the CPU, and there the end of a page with a form. The desktop types on that page
// and returns to it with Back.
// Each part also runs on an emulated iPhone (touch, mobile pages, the demo's iPhone identity),
// whose code a desktop never runs: without it an iPhone's first start waited 1.3 s for a chunk (#342).
// The start also includes a page that runs the libraries of the network thread and the image
// decoders (#787), whatever the sites run: those threads never return to their event loop, so they
// cannot take the chunks the host loads and read and compile each one they need themselves. That page
// also runs painted on the CPU, like in a host without WebGL 2. It stores data and what sites store (a
// service worker, IndexedDB, a cache), which a restart reads again (#953), and every recording ends with
// leaving the host page: then no thread can load a chunk in Safari, and the page main thread nowhere
// (#907). Every part runs in a time zone other than UTC, the one of test machines, one of them without a
// name, and the phones in another language than English.
// It also reads every name of its window, as bot checks do: RTCPeerConnection alone waited 0.1 s for a chunk.
// --add runs only these two pages and the given urls and marks what ran as hot in the existing list.
//
//   node tools/hot-functions.mjs <engine-dir> [--seconds 25] [--out engine/hot-functions.txt] [--add] [url...]
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import http2 from 'node:http2';
import https from 'node:https';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { makeCerts } from '../tests/fixtures/certs.mjs';
import {
  launchProfile,
  NO_WEBGL,
  SWIFTSHADER,
  serve,
  startStack,
  TIMEOUT,
  tempDir,
  withHostDevices,
} from '../tests/lib/index.mjs';
import { nameHash, readHotList, writeHotList } from './hot-functions-file.mjs';
import { functionNames, wasmImports } from './wasm-binary.mjs';

// Sites that must have run a function for it to stay in engine.wasm. With 2 the start needed 1 MB
// less, but Wikipedia then waited for chunk after chunk: first paint at 5 Mbit/s after 44 instead
// of 24.5 s (#238). 12 sites were too few: others then needed 10 chunks and more for a first page
// (GIF, fonts of PostScript outlines, structuredClone, IndexedDB; #953)
const MIN_SITES = 1;

const SITES = [
  'https://en.wikipedia.org/wiki/Switzerland',
  'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
  'https://github.com/WebKit/WebKit',
  'https://www.bbc.com/news',
  'https://www.google.com/search?q=web+browser',
  'https://www.reddit.com/',
  'https://www.amazon.com/',
  'https://www.nytimes.com/',
  'https://www.20min.ch/',
  'https://developer.mozilla.org/en-US/docs/Web/JavaScript',
  'https://weather.com/',
  'https://www.openstreetmap.org/',
  'https://edition.cnn.com/',
  'https://www.spiegel.de/',
  'https://www.lemonde.fr/',
  'https://www.theguardian.com/international',
  'https://www.marca.com/',
  'https://www.globo.com/',
  'https://www.yahoo.co.jp/',
  'https://timesofindia.indiatimes.com/',
  'https://www.ebay.com/',
  'https://www.etsy.com/',
  'https://www.zalando.de/',
  'https://www.booking.com/',
  'https://www.airbnb.com/',
  'https://www.imdb.com/',
  'https://stackoverflow.com/questions',
  'https://wordpress.org/',
  'https://www.shopify.com/',
  'https://www.apple.com/',
  'https://www.microsoft.com/',
  'https://www.nasa.gov/',
  'https://vimeo.com/',
  'https://www.nike.com/',
  'https://www.figma.com/',
  'https://www.allrecipes.com/',
];

// Hot also when no recording ran them, because the start does only when something comes late: the
// wait for the compositor thread (Compositor::start), and a storage file that is replaced while it
// is still in memory only
const LATE_START = new Set(['usleep', 'wasmfs::MemoryDataFile::~MemoryDataFile()']);

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    seconds: { type: 'string', default: '25' },
    out: {
      type: 'string',
      default: path.join(import.meta.dirname, '..', 'engine', 'hot-functions.txt'),
    },
    add: { type: 'boolean', default: false },
  },
});
const [engineDir, ...urls] = positionals;
if (!engineDir) {
  console.error(
    'Usage: hot-functions.mjs <engine-dir> [--seconds 25] [--out file] [--add] [url...]',
  );
  process.exit(2);
}
const sites = urls.length || options.add ? urls : SITES;

// The demo with the unsplit engine: links to the build, engine.full.wasm as engine.wasm
const fullWasm = ['engine.full.wasm', 'engine.wasm']
  .map((name) => path.resolve(engineDir, name))
  .find((file) => existsSync(file));
const names = functionNames(readFileSync(fullWasm));
if (!names.size) throw new Error(`${fullWasm} has no function names`);
const engine = path.join(tempDir('hot-engine'), 'engine');
mkdirSync(engine);
for (const name of ['engine.js', 'engine.data', 'lazy'])
  symlinkSync(path.resolve(engineDir, name), path.join(engine, name));
symlinkSync(fullWasm, path.join(engine, 'engine.wasm'));

// A small local page: text, an SVG image, a form and a table
const LOCAL = `<!doctype html><title>Local</title><style>body{font:16px sans-serif;margin:40px}</style>
<h1>Local page</h1><p>${'Some text for the first paint of a simple page. '.repeat(30)}</p>
<img src="image.svg" width="200" height="100"><form><input name="q" value="text"><select><option>a</option></select><button>Go</button></form>
<table><tr><th>a</th><td>1</td></tr></table>
<iframe srcdoc="<p>Frame</p>"></iframe>
<script>
document.addEventListener('keydown', e => {
  if (e.key === 'a') document.querySelector('input').focus();
});
document.querySelector('input').oninput = e => {
  if (e.target.value.includes('b')) console.log('Local input received');
};
addEventListener('pageshow', e => {
  if (e.persisted) console.log('Local page restored');
});
console.log('Local page %s', 'ready', 1, { a: 1 });
</script>`;
// Text in a family and in scripts whose fonts are lazy, in a grid (measured more than once)
const FONTS = `<!doctype html><title>Scripts</title><style>body{font:16px sans-serif;margin:40px}
h1{font-family:Arial}ul{display:grid;grid-template-columns:repeat(4,auto)}</style><h1>Scripts</h1><ul>
<li lang="th">ภาษาไทย</li><li lang="hi">हिन्दी</li><li lang="ar">العربية</li><li lang="bn">বাংলা</li>
<li lang="ko">한국어</li><li lang="ja">日本語</li><li lang="zh">中文</li><li lang="am">አማርኛ</li>
<li lang="my">မြန်မာ</li><li lang="ta">தமிழ்</li><li>😀 🚀</li><li lang="si">සිංහල</li></ul>`;
const local = await serve((req, res) => {
  const image = req.url === '/image.svg';
  res.writeHead(200, { 'Content-Type': image ? 'image/svg+xml' : 'text/html; charset=utf-8' });
  res.end(
    image
      ? '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="teal"/></svg>'
      : req.url === '/fonts'
        ? FONTS
        : req.url === '/away'
          ? '<!doctype html><script>onpageshow = () => console.log("Local page away")</script>'
          : LOCAL,
  );
});
const fontsPage = new URL('fonts', local.url).href;

// TLS with an RSA certificate over HTTP/2 and a P-256 one over HTTP/1.1, compressed bodies, an
// upload, cookies (SQLite) and JPEG, progressive JPEG, PNG and WebP
const certs = makeCerts(tempDir('hot-certs'));
const progressive = readFileSync(
  path.join(import.meta.dirname, '..', 'tests', 'fixtures', 'progressive.jpg'),
);

/** Pictures the host Chromium encodes: path -> { type, body }. */
async function encodedImages() {
  const context = await launchProfile({ dir: tempDir('hot-profile') });
  const urls = await (await context.newPage()).evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 300;
    const paint = canvas.getContext('2d');
    const gradient = paint.createLinearGradient(0, 0, 300, 300);
    gradient.addColorStop(0, 'teal');
    gradient.addColorStop(1, 'rgba(255, 160, 0, 0.3)');
    paint.fillStyle = gradient;
    paint.fillRect(0, 0, 300, 300);
    paint.strokeText('Picture', 20, 150);
    return {
      '/baseline.jpg': canvas.toDataURL('image/jpeg', 0.8),
      '/image.png': canvas.toDataURL('image/png'),
      '/lossy.webp': canvas.toDataURL('image/webp', 0.8),
      '/lossless.webp': canvas.toDataURL('image/webp', 1),
    };
  });
  await context.close();
  return Object.fromEntries(
    Object.entries(urls).map(([name, url]) => [
      name,
      { type: url.slice(5, url.indexOf(';')), body: Buffer.from(url.split(',')[1], 'base64') },
    ]),
  );
}

// What sites leave behind
const STORE = `document.cookie = 'script=1; max-age=3600';
localStorage.setItem('visits', '1');
navigator.serviceWorker.register('worker.js');
caches.open('files').then((cache) => cache.add('style.css'));
const request = indexedDB.open('store', 1);
request.onupgradeneeded = () => request.result.createObjectStore('items', { keyPath: 'id' }).createIndex('name', 'name');
request.onsuccess = () => {
  const store = request.result.transaction('items', 'readwrite').objectStore('items');
  for (let id = 0; id < 20; id++) store.put({ id, name: 'item ' + id, time: new Date() });
  store.index('name').getAll().onsuccess = ({ target }) => {
    console.log(target.result.length, new Date().toLocaleString());
    request.result.close();
  };
};`;

/** Starts the servers of the page of the libraries, resolves its address. */
async function serveLibraries() {
  const files = {
    ...(await encodedImages()),
    '/progressive.jpg': { type: 'image/jpeg', body: progressive },
    '/style.css': { type: 'text/css', body: gzipSync('img { width: 200px }'), encoding: 'gzip' },
    '/script.js': {
      type: 'text/javascript',
      body: brotliCompressSync(STORE),
      encoding: 'br',
    },
    '/worker.js': { type: 'text/javascript', body: "addEventListener('fetch', () => {});" },
  };
  const answer = (req, res) => {
    const { type, body, encoding } = files[req.url] ?? { type: 'text/plain', body: 'ok' };
    req.resume();
    res.writeHead(200, {
      'Content-Type': type,
      'Set-Cookie': `server${req.url.length}=1; Max-Age=3600`,
      ...(encoding ? { 'Content-Encoding': encoding } : {}),
    });
    res.end(body);
  };
  const listen = (server) =>
    new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`https://127.0.0.1:${server.address().port}`));
    });
  const origins = [
    await listen(http2.createSecureServer(certs.good, answer)),
    await listen(https.createServer(certs.p256, answer)),
  ];
  const images = Object.keys(files).filter((name) => files[name].type.startsWith('image/'));
  files['/'] = {
    type: 'text/html',
    body: `<!doctype html><title>Libraries</title><link rel="stylesheet" href="style.css">
<script src="script.js"></script>
${origins.flatMap((origin) => images.map((name) => `<img src="${origin}${name}">`)).join('')}
<script>
for (const name of Object.getOwnPropertyNames(window)) typeof window[name];
fetch('upload', { method: 'POST', body: 'x'.repeat(200000) }).then((r) => r.text());
const open = indexedDB.open('libraries', 1);
open.onupgradeneeded = () => open.result.createObjectStore('values');
open.onsuccess = () => setInterval(() => {
  localStorage.setItem('value', Date.now());
  open.result.transaction('values', 'readwrite').objectStore('values').put(Date.now(), 'value');
}, 50);
</script>`,
  };
  return `${origins[0]}/`;
}
const librariesPage = await serveLibraries();

const seconds = Number(options.seconds) * 1000;

// An iPhone 15 with Safari: the demo takes the iPhone as its device (settings.ts)
const PHONE = {
  viewport: { width: 393, height: 852 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
  timezoneId: 'Europe/Berlin',
  locale: 'de-DE',
};
const DESKTOP = {
  viewport: { width: 1280, height: 860 },
  timezoneId: 'America/New_York',
  locale: 'en-US',
};

/**
 * One start of Chromium with the app, then the pages one after the other; resolves what ran
 * (function index -> ran on the page main thread). lateFonts: the lazy fonts arrive after the
 * text went on without them. phone: an emulated iPhone that scrolls with touch gestures.
 * webGL: false for a host without it, which shows the frames of the CPU painter. timeZone: another one
 * than the browser's.
 */
async function scenario(stack, profile, pages, options = {}) {
  const context = await launchProfile({
    dir: profile,
    args: options.webGL === false ? NO_WEBGL : SWIFTSHADER,
    ...(options.phone ? PHONE : DESKTOP),
  });
  await context.addInitScript(
    (options) => {
      window.blTestOptions = options;
    },
    { engine: { extraCA: certs.ca }, ...(options.timeZone && { timeZone: options.timeZone }) },
  );
  try {
    return await record(context, stack, pages, options);
  } finally {
    await context.close().catch(() => {});
  }
}

async function record(context, stack, pages, { lateFonts = false, phone = false }) {
  await withHostDevices(context);
  if (lateFonts)
    await context.route('**/lazy/fonts/**', async (route) => {
      await setTimeout(seconds / 4);
      await route.continue();
    });
  const page = context.pages()[0] || (await context.newPage());
  const cdp = await context.newCDPSession(page);
  const threads = new Map();
  const ran = new Map();
  cdp.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) {
      if (event.ph === 'M' && event.name === 'thread_name') threads.set(event.tid, event.args.name);
      if (event.name !== 'wasm.CompileLazy' || event.args?.func_index === undefined) continue;
      const tids = ran.get(event.args.func_index) ?? new Set();
      ran.set(event.args.func_index, tids.add(event.tid));
    }
  });
  await cdp.send('Tracing.start', {
    traceConfig: { includedCategories: ['v8.wasm', 'disabled-by-default-v8.wasm.detailed'] },
    transferMode: 'ReportEvents',
  });
  // The engine's own warm-up (#932) is no part of the start: it waits for all chunks
  await page.goto(stack.app({ url: pages[0], env: 'BL_WARM_UP=0' }));
  await page.waitForFunction(() => window.blTest?.browser?.ready, null, { timeout: TIMEOUT });
  for (const [index, url] of pages.entries()) {
    if (index) await page.evaluate((address) => window.blTest.load(address), url);
    await page.waitForTimeout(seconds / 2);
    if (!phone && url === local.url) {
      // The first key reaches the page, the second edits a field. Both have to work
      // before the host has downloaded the deferred chunks.
      await page.evaluate(() => window.blTest.view().focus());
      const reported = (text) =>
        page.waitForEvent('console', {
          predicate: (msg) => msg.text().includes(text),
          timeout: TIMEOUT,
        });
      const typed = reported('Local input received');
      await page.keyboard.press('a');
      await page.keyboard.press('b');
      await typed;
      // Back can come before deferred code too. Exercise the cache with a child frame.
      const away = reported('Local page away');
      await page.evaluate((url) => window.blTest.load(url), new URL('away', local.url).href);
      await away;
      const restored = reported('Local page restored');
      await page.evaluate(() => window.blTest.view().back());
      await restored;
    }
    // Scrolling runs the code of lazy content and of the scrolling thread; a tap the touch code
    if (phone) {
      await page.touchscreen.tap(196, 500);
      for (let step = 0; step < 6; step++) {
        await cdp.send('Input.synthesizeScrollGesture', {
          x: 196,
          y: 600,
          yDistance: -500,
          gestureSourceType: 'touch',
        });
        await page.waitForTimeout(seconds / 12);
      }
    } else {
      await page.mouse.move(640, 500);
      for (let step = 0; step < 6; step++) {
        await page.mouse.wheel(0, 600);
        await page.waitForTimeout(seconds / 12);
      }
    }
    console.log(`${url}: ${await page.evaluate(() => document.title)}`);
  }
  await page.goto('about:blank');
  const complete = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
  await cdp.send('Tracing.end');
  await complete;
  return new Map(
    [...ran].map(([index, tids]) => [
      index,
      [...tids].some((tid) => threads.get(tid) === 'CrRendererMain'),
    ]),
  );
}

const merge = (into, ran) => {
  for (const [index, main] of ran) into.set(index, main || !!into.get(index));
};

// What the start needs: the demo on a first visit and again after a restart (stored data), the
// core's test host page (storage in memory), each with the local page; text whose fonts come late;
// the libraries, again with the cookies stored
const start = new Map();
const demo = await startStack({ app: 'demo', engine });
const core = options.add ? null : await startStack({ engine });
for (const phone of [false, true]) {
  merge(
    start,
    await scenario(demo, tempDir('hot-profile'), [fontsPage], {
      lateFonts: true,
      phone,
      timeZone: phone ? '+05:30' : '+00:00',
    }),
  );
  const libraries = tempDir('hot-profile');
  merge(start, await scenario(demo, libraries, [librariesPage], { phone }));
  merge(start, await scenario(demo, libraries, [librariesPage], { phone }));
  merge(start, await scenario(demo, libraries, [librariesPage], { phone, webGL: false }));
  merge(
    start,
    await scenario(demo, tempDir('hot-profile'), [local.url, fontsPage], { webGL: false, phone }),
  );
  if (options.add) continue;
  const profile = tempDir('hot-profile');
  merge(start, await scenario(demo, profile, [local.url], { phone }));
  merge(start, await scenario(demo, profile, [local.url], { phone }));
  merge(start, await scenario(core, tempDir('hot-profile'), [local.url], { phone }));
}

// Each site in a fresh Chromium (V8 compiles a function once per process), to count the sites
const counts = new Map();
const main = new Map(start);
for (const phone of [false, true])
  for (const url of sites) {
    // A renderer that crashes (memory of the unsplit engine with tracing) gets one more try
    const attempt = () => scenario(demo, tempDir('hot-profile'), [url], { phone });
    const ran = await attempt()
      .catch(attempt)
      .catch((error) => {
        console.log(`${url}${phone ? ' (phone)' : ''}: skipped, ${error.message.split('\n')[0]}`);
        return new Map();
      });
    for (const index of ran.keys()) counts.set(index, (counts.get(index) ?? 0) + 1);
    merge(main, ran);
  }

// Hot: what the start or MIN_SITES sites ran, and what ran on the page main thread; the other
// functions of this build are cold. Names that share a hash: hot wins.
const importedFunctions = wasmImports(readFileSync(fullWasm)).filter(
  (entry) => entry.kind === 'function',
).length;
const list = options.add ? readHotList(options.out) : new Map();
for (const [index, name] of names) {
  if (index < importedFunctions) continue;
  const hash = nameHash(name);
  const hot =
    LATE_START.has(name) ||
    start.has(index) ||
    main.get(index) ||
    (counts.get(index) ?? 0) >= MIN_SITES;
  if (hot) list.set(hash, { main: !!main.get(index) || !!list.get(hash)?.main, cold: false });
  else if (!list.has(hash) && !options.add) list.set(hash, { main: false, cold: true });
}
writeHotList(options.out, list);
const cold = [...list.values()].filter((entry) => entry.cold).length;
console.log(`${list.size - cold} hot and ${cold} cold in ${options.out}`);
process.exit(0);
