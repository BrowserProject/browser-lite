// Two packaged sites, the second built with the first as previous. Switch the folder at one
// origin, including a rollback to a server without the newer engine.
//   node tests/bench/demo-update.mjs build/old build/new
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BROWSER,
  check,
  evalPage,
  finish,
  launchProfile,
  pageReader,
  serve,
  serveBytes,
  startStack,
  tempDir,
  timeLimit,
  waitFor,
  watchErrors,
  wav,
} from '../lib/index.mjs';

timeLimit(600000);
function release(directory) {
  const dir = path.resolve(directory);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const engine = html.match(/engine\/[a-f0-9]{12}\//)?.[0];
  if (!engine) throw Error('Expected a packaged demo');
  return { dir, engine, notice: html.includes('id="update-notice"') };
}
const old = release(process.argv[2]);
const next = release(process.argv[3]);
if (old.engine === next.engine) throw Error('Expected two different builds');
const root = tempDir('deployment');
process.env.E2E_SITE_DIR = path.join(root, 'site');
function deploy({ dir, engine }) {
  console.log(BROWSER, 'serving', engine);
  fs.symlinkSync(dir, path.join(root, 'incoming'));
  fs.renameSync(path.join(root, 'incoming'), process.env.E2E_SITE_DIR);
}
deploy(old);
const stack = await startStack({ app: 'demo', token: randomBytes(24).toString('hex') });
const audio = wav(45);
let pending;
const { url } = await serve((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/sound.wav') return serveBytes(req, res, audio, 'audio/wav');
  if (req.url === '/file') {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': 131072,
      'Content-Disposition': 'attachment; filename="sample.bin"',
    });
    res.write(Buffer.alloc(65536, 1));
    pending = res;
    return;
  }
  if (req.url === '/sw.js')
    return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`
    onactivate = e => e.waitUntil(clients.claim());
    onfetch = e => { if (new URL(e.request.url).pathname === '/probe') e.respondWith(new Response('controlled')); };`);
  if (req.url === '/worker.js')
    return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end("postMessage('working')");
  res
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(`<!doctype html><title>${req.url.slice(1)}</title>
    <form><input id="draft"><input></form><audio id="music" src="/sound.wav" loop preload="none"></audio>
    <script>
    if(location.pathname==='/write'){
      document.cookie='login=yes; Max-Age=3600';
      document.cookie='session=valid';
      localStorage.saved='yes';
      window.registration=navigator.serviceWorker.register('/sw.js').then(()=>navigator.serviceWorker.ready);
    }
    if(['/write','/read'].includes(location.pathname)){
      const open=indexedDB.open('notes',1);
      open.onupgradeneeded=()=>open.result.createObjectStore('entries');
      open.onsuccess=()=>{
        const tx=open.result.transaction('entries','readwrite');
        const store=tx.objectStore('entries');
        if(location.pathname==='/write') store.put('saved',1);
        const get=store.get(1);
        tx.oncomplete=async()=>{
          open.result.close();
          await window.registration;
          const worker=await fetch('/probe').then(r=>r.text());
          document.title=location.pathname==='/write'?'written':
            [get.result,localStorage.saved,document.cookie.includes('login=yes'),document.cookie.includes('session=valid'),worker==='controlled'].join('/');
        };
      };
    }
    </script>`);
});
const dir = tempDir('updated-profile');
const launch = () => launchProfile({ dir, args: ['--autoplay-policy=no-user-gesture-required'] });
let context = await launch();
const ready = 'saved/yes/true/true/true';
async function open(name) {
  const page = await context.newPage();
  page.setDefaultTimeout(45000);
  watchErrors(page);
  await page.goto(stack.app(name ? { url: url + name } : {}));
  return page;
}
async function title(page, expected, path = expected) {
  await page
    .waitForFunction(
      ([want, address]) => {
        const view = window.blTest?.view();
        return (
          view?.url === address &&
          view.title === want &&
          !view.loading &&
          window.blTest.flags.firstPaint
        );
      },
      [expected, url + path],
      { timeout: 45000 },
    )
    .catch(async (error) => {
      console.log(
        await page.evaluate(() => [
          window.blTest?.view()?.title,
          document.querySelector('#boot')?.textContent,
          window.blTest?.profile?.status,
        ]),
      );
      throw error;
    });
}
const page = await open('first');
await title(page, 'first');
await page.evaluate((url) => {
  window.blTest.open(url);
}, url + 'write');
await title(page, 'written', 'write');
await page.evaluate((url) => window.blTest.load(url), url + 'read');
await title(page, ready, 'read');
const read = pageReader(page);
let tabCount = 2;
await page.evaluate(() => {
  const { profile, view } = window.blTest;
  profile.savePrefs('settings', { homePage: view().url });
  profile.savePrefs('bookmarks', [{ url: view().url, title: 'Notes', time: Date.now() }]);
});
async function active(from, to) {
  await evalPage(
    page,
    "draft.value='unfinished'; music.muted=true; music.play().catch(e=>console.log(e.name))",
  );
  const playing = await waitFor(async () => (await read('music.currentTime')) > 0, 8000);
  const download = page.waitForEvent('download', { timeout: 45000 }).catch(() => null);
  pending = null;
  await page.evaluate((url) => {
    window.blTest.view().download(url);
  }, url + 'file');
  if (!(await waitFor(() => !!pending, 10000))) throw Error('No download request');
  const before = await read('music.currentTime');
  deploy(to);
  pending.end(Buffer.alloc(65536, 2));
  const file = await download;
  const data = file && !(await file.failure()) && fs.readFileSync(await file.path());
  check(
    'download across switch',
    data && data.equals(Buffer.concat([Buffer.alloc(65536, 1), Buffer.alloc(65536, 2)])),
  );
  await evalPage(page, "new Worker('/worker.js').onmessage=e=>window.answer=e.data");
  check(
    'new worker',
    await waitFor(async () => (await read('window.answer')) === 'working', 10000),
  );
  let after;
  const advanced = await waitFor(async () => {
    after = await read('music.currentTime');
    return after > before;
  }, 5000);
  check('media advances', playing && advanced, `${before} to ${after}`);
  check('draft stays', (await read('draft.value')) === 'unfinished');
  await page.evaluate((url) => {
    window.blTest.open(url);
  }, url + 'another');
  await title(page, 'another');
  tabCount++;
  await page.locator('#tab-list .tab').nth(1).click();
  await title(page, ready, 'read');
  check(
    'new view on original engine',
    await page.evaluate(
      (engine) => window.blTest.options.engineUrl.pathname.endsWith(engine),
      from.engine,
    ),
  );
  await evalPage(page, 'music.pause()');
}
async function restored(page, target, start) {
  await title(page, ready, 'read');
  console.log('restored ms', Date.now() - start);
  const state = await page.evaluate((url) => {
    const { settings, profile, view, views, options } = window.blTest;
    return [
      options.engineUrl.pathname,
      views().length,
      view().history?.entries.some((e) => e.url === url + 'write'),
      profile.prefs('bookmarks')?.[0]?.url === url + 'read',
      settings().homePage === url + 'read',
      JSON.parse(localStorage.getItem('bl-history')).some((e) => e.url === url + 'first'),
    ];
  }, url);
  check(
    'engine, tabs, Back, bookmark, preference and visits',
    state[0].endsWith(target.engine) && state[1] === tabCount && state.slice(2).every(Boolean),
    JSON.stringify(state),
  );
}
async function accept(from, to) {
  await page.bringToFront();
  if (from.notice) {
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.locator('#update-restart').waitFor();
  }
  const start = Date.now();
  if (from.notice)
    await Promise.all([page.waitForEvent('domcontentloaded'), page.click('#update-restart')]);
  else await page.reload();
  await restored(page, to, start);
}
await active(old, next);
const second = await open('second');
await title(second, 'second');
check(
  'new window uses current engine',
  await second.evaluate(
    (engine) => window.blTest.options.engineUrl.pathname.endsWith(engine),
    next.engine,
  ),
);
await accept(old, next);
await title(second, 'second');
await active(next, old);
await accept(next, old);
await title(second, 'second');
check(
  'the second window stays on its engine through rollback',
  await second.evaluate(
    (engine) => window.blTest.options.engineUrl.pathname.endsWith(engine),
    next.engine,
  ),
);
await second.close();
deploy(next);
await context.close();
const start = Date.now();
context = await launch();
await restored(await open(), next, start);
await context.close();
finish();
