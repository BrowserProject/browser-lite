// Lazy fonts (#255 and #811 in docs/decisions.md, setLazyWaitLimit in engine/src/LazyFiles.cpp): a
// page whose text needs one that is still on the way does not wait for it longer than the wait
// limit; once the font arrives, the text that may take it is laid out again
// (engine/src/FontArrival.cpp), also in a page that waits in the back/forward cache meanwhile. With
// the fonts of Arial and Courier, which most pages use: requests without an answer and failed ones,
// which are not sent again at once, and the text of a canvas, which waits for one, but only once.
// The space of characters whose font is on the way stays blank; characters that no font has and
// those whose font cannot be loaded show boxes.
//
//   node tests/core/fonts-test.mjs [engine-dir]
import {
  canvasOrigin,
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  shownScreenshot,
  startStack,
  timeLimit,
  watchErrors,
} from '../lib/index.mjs';
import { decodePNG } from '../lib/png.mjs';

timeLimit();

// The width of the text tells which font it has: RESULT <name>first=, then <name>laidout= once
// it changes. Many paragraphs of Latin text around it, which no font arrival changes.
const latin = Array.from(
  { length: 300 },
  (_, i) => `<p>Paragraph ${i} of Latin text that keeps its fonts.</p>`,
).join('');
const page = (name, text) => `<!doctype html><title>${name}</title><body style="margin:20px">
${latin}<div style="font:40px sans-serif"><span id="text">${text}</span></div>${latin}
<script>
const text = document.getElementById('text');
const first = text.getBoundingClientRect().width;
console.log('RESULT ${name}first=' + first);
const timer = setInterval(() => {
  const width = text.getBoundingClientRect().width;
  if (width !== first) {
    clearInterval(timer);
    console.log('RESULT ${name}laidout=' + width);
    const copy = document.createElement('span');
    copy.textContent = text.textContent;
    text.after(copy);
    console.log('RESULT ${name}added=' + copy.getBoundingClientRect().width);
  }
}, 100);
addEventListener('pageshow', (event) => {
  if (event.persisted) console.log('RESULT ${name}restored=' + text.getBoundingClientRect().width);
});
</script>`;
// Thai and Georgian: not in the fonts of engine.data, from lazy/fonts/scripts
const PAGES = {
  '/': page('thai', 'สวัสดีครับ'),
  '/georgian': page('georgian', 'გამარჯობა'),
  // Regular, bold and italic text in Arial, widths on demand
  '/arial': `<!doctype html><title>Arial</title><body style="margin:20px;font:16px Arial">
<h1>Bold text</h1><p><i>Italic</i> <span id="text">The quick brown fox jumps over the lazy dog 0123456789</span></p>
<script>
const start = performance.now();
document.body.offsetHeight;
console.log('RESULT arialblocked=' + (performance.now() - start));
const width = () => document.getElementById('text').getBoundingClientRect().width;
console.log('RESULT arialfirst=' + width());
const timer = setInterval(() => {
  if (Math.abs(width() - 410.03) > 1) return;
  clearInterval(timer);
  console.log('RESULT ariallaidout=' + width());
}, 100);
</script>`,
  // Text of a canvas in Courier and of one in a worker in Times, measured again and again
  '/courier': `<!doctype html><title>Courier</title><script>
const context = document.createElement('canvas').getContext('2d');
const measure = (font) => {
  const start = performance.now();
  context.font = font;
  const { width } = context.measureText('iiiiiiiiii');
  return { width, ms: performance.now() - start };
};
const waited = ['20px "Courier New"', 'bold 20px "Courier New"', '30px "Courier New"'].map(measure);
console.log('RESULT couriertimes=' + JSON.stringify(waited.map(({ ms }) => Math.round(ms))));
const timer = setInterval(() => {
  const { width } = measure('20px "Courier New"');
  if (Math.abs(width - 120) > 1) return;
  clearInterval(timer);
  console.log('RESULT courierthere=' + width);
}, 100);
const worker = new Worker(URL.createObjectURL(new Blob([\`
const context = new OffscreenCanvas(10, 10).getContext('2d');
setInterval(() => {
  context.font = '20px "Times New Roman"';
  postMessage(context.measureText('iiiiiiiiii').width);
}, 100);\`])));
let first = true;
worker.onmessage = ({ data }) => {
  if (first) console.log('RESULT workerfirst=' + data);
  first = false;
  if (Math.abs(data - 55.6) > 0.5) return;
  worker.terminate();
  console.log('RESULT workerthere=' + data);
};
</script>`,
  // Khmer in the first line, an unassigned character that no font has in the second
  '/khmer': `<!doctype html><title>Khmer</title><body style="margin:0;font:40px/60px sans-serif">
<span id="text">ខ្មែរ</span><br>&#x378;&#x378;&#x378;
<script>
console.log('RESULT khmerfirst=' + document.getElementById('text').getBoundingClientRect().width);
</script>`,
  '/other': '<!doctype html><title>Other</title><script>console.log("RESULT other=1")</script>',
};
const { url: siteURL } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGES[req.url] ?? '');
});

const stack = await startStack();
const browser = await launch();
// A service worker would take the engine files past the routes in WebKit (cache-sw.js)
const context = await browser.newContext({ serviceWorkers: 'block' });
const tab = await context.newPage();
watchErrors(tab);
const results = collect(tab);
// "Lazy fonts arrived: text of <n> elements laid out again" (engine log)
const arrivals = () =>
  results.logs
    .map((line) => /Lazy fonts arrived: text of (\d+) elements/.exec(line)?.[1])
    .filter((blocks) => blocks !== undefined)
    .map(Number);

// The requests of a font (its files in lazy/fonts) wait until released, or fail until then: from the
// start or once broken off
const HOLD_MS = 5000;
function holdFont(files, { fail = false } = {}) {
  const font = { requests: 0, releasedAt: 0, release: () => {}, breakOff: () => {} };
  const brokenOff = new Promise((resolve) => {
    font.breakOff = resolve;
  }).then(() => {
    fail = true;
  });
  const released = new Promise((resolve) => {
    font.release = resolve;
  }).then(() => {
    font.releasedAt = Date.now();
  });
  context.route(`**/lazy/fonts/${files}`, async (route) => {
    font.requests++;
    if (!fail) await Promise.race([released, brokenOff]);
    if (fail && !font.releasedAt) return route.fulfill({ status: 503 });
    await released;
    await route.continue();
  });
  return font;
}

const khmer = holdFont('scripts/NotoSansKhmer-*');
const thai = holdFont('scripts/NotoSansThai-*');
const arimo = holdFont('text/Arimo-*');
const cousine = holdFont('text/Cousine-Bold.*');
const tinos = holdFont('text/Tinos-*');
const failing = holdFont('text/Cousine-Regular.*', { fail: true });
check('browser starts', await openHost(tab, stack.app({ url: siteURL, log: '1' })));
const first = await results.wait('thaifirst', HOLD_MS + 10000);
check(
  'the text is laid out while its font is held back',
  first !== null && !thai.releasedAt,
  first,
);
check('the font was requested', thai.requests >= 1, `${thai.requests} requests`);
setTimeout(thai.release, HOLD_MS);
{
  const laidOut = await results.wait('thailaidout', 20000);
  check(
    'once the font is there the text is laid out again with it',
    laidOut !== null && thai.releasedAt > 0,
    `${first} -> ${laidOut}`,
  );
  check(
    'only the element with that text is laid out again, not the Latin paragraphs',
    arrivals().length === 1 && arrivals()[0] === 1,
    `elements per arrival: ${arrivals().join(', ')}`,
  );
  const added = await results.wait('thaiadded', 5000);
  check(
    'text added after arrival uses the real font through the original parent style',
    added !== null && added === laidOut,
    `laid out ${laidOut}, added ${added}`,
  );

  // A page left for another one before its font arrives comes back from the back/forward cache
  // with its text laid out with the font
  const georgian = holdFont('scripts/NotoSansGeorgian-*');
  await tab.evaluate((url) => window.blTest.load(url), `${siteURL}georgian`);
  const before = await results.wait('georgianfirst', HOLD_MS + 10000);
  check(
    'the second page goes on without its font',
    before !== null && !georgian.releasedAt,
    before,
  );
  await tab.evaluate((url) => window.blTest.load(url), `${siteURL}other`);
  check('another page loads', (await results.wait('other', 20000)) !== null);
  georgian.release();
  const end = Date.now() + 20000;
  while (arrivals().length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  check('the font arrives while the page is in the cache', arrivals().length === 2, arrivals());
  await tab.evaluate(() => window.blTest.view().back());
  const restored = await results.wait('georgianrestored', 20000);
  check(
    'back from the cache its text is laid out with the font',
    restored !== null && restored !== before,
    `${before} -> ${restored}`,
  );
}

// Blank while its font is on the way, boxes once the request failed, the text when it came after all
await tab.evaluate((url) => window.blTest.load(url), `${siteURL}khmer`);
{
  const { x, y } = await canvasOrigin(tab);
  // Dark pixels per line of the page
  const ink = async () => {
    const image = decodePNG(
      await shownScreenshot(tab, { clip: { x, y, width: 300, height: 120 } }),
    );
    const lines = [0, 0];
    for (let row = 0; row < image.height; row++)
      for (let column = 0; column < image.width; column++)
        if (image.pixel(column, row)[0] < 128) lines[Math.floor((2 * row) / image.height)]++;
    return lines;
  };
  const inkUntil = async (done) => {
    let lines = await ink();
    for (const end = Date.now() + 30000; !done(lines) && Date.now() < end; lines = await ink())
      await tab.waitForTimeout(200);
    return lines;
  };
  await results.wait('khmerfirst', 20000);
  // The picture of the page before can still be there
  const held = await inkUntil(([text, missing]) => text === 0 && missing > 0);
  check(
    'the space of text whose font is on the way stays blank, a character without a font is a box',
    held[0] === 0 && held[1] > 0 && !khmer.releasedAt,
    `dark pixels: ${held.join(', ')}`,
  );
  khmer.breakOff();
  const failed = await inkUntil(([text]) => text > 0);
  check('once the font cannot be loaded there are boxes', failed[0] > 0, `${failed[0]}`);
  const { requests } = khmer;
  khmer.release();
  const shown = await inkUntil(([text]) => text > 0 && text !== failed[0]);
  check(
    'it shows once the font came after all',
    khmer.requests > requests && shown[0] !== failed[0],
    `${failed[0]} -> ${shown[0]}`,
  );
}

// Fonts of a family: the text shows with Noto Sans until they are there
await tab.evaluate((url) => window.blTest.load(url), `${siteURL}arial`);
{
  const blocked = await results.wait('arialblocked', 60000);
  check(
    'text in Arial does not wait for requests without an answer',
    Number(blocked) < 4000,
    `${blocked} ms`,
  );
  const width = Number(await results.wait('arialfirst', 5000));
  check('it shows with a font that is there', width > 420, `${width} px`);
  await tab.waitForTimeout(2000);
  check(
    'every file is requested once',
    arimo.requests === 3,
    `${arimo.requests} requests for regular, bold and italic`,
  );
  arimo.release();
  const laidOut = await results.wait('ariallaidout', 20000);
  check('once the font is there the text is laid out again with it', laidOut !== null, laidOut);
}

// The text of a canvas waits, the page reads its width at once
await tab.evaluate((url) => window.blTest.load(url), `${siteURL}courier`);
{
  const times = JSON.parse(await results.wait('couriertimes', 60000));
  check(
    'the text of a canvas waits once for a font without an answer, not for one that failed',
    times[0] < 4000 && times[1] > 6000 && times[2] < 4000,
    `${times.join(', ')} ms`,
  );
  const inWorker = await results.wait('workerfirst', 60000);
  check('the text of a worker goes on too', Number(inWorker) > 0, `${inWorker} px`);
  const before = failing.requests;
  check('a failed font is not requested again at once', before <= 2, `${before} requests`);
  failing.release();
  cousine.release();
  tinos.release();
  const width = await results.wait('courierthere', 60000);
  check('a failed font is fetched again after a while', width !== null, width);
  const later = await results.wait('workerthere', 60000);
  check('the worker has its font once it is there', later !== null, later);
}

await browser.close();
finish();
