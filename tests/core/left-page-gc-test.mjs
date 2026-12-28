// A page left while load events of its images still wait goes away with the back/forward cache: the
// events wait for the page to come back, and each keeps its image alive, which keeps the document.
// They waited on for a page the cache had dropped, so one of about 15 pages left right after
// img.decode() stayed for good.
//
//   node tests/core/left-page-gc-test.mjs [engine-dir]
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
} from '../lib/index.mjs';

timeLimit();

const IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const COUNT = 60;
const pages = {
  // Every load event takes 50 ms, so most of them wait when the page is left
  '/images': `<!doctype html><title>images</title><p>images<script>
let events = 0;
function start() {
  for (let i = 0; i < ${COUNT}; i++) {
    const image = new Image();
    image.onload = () => {
      for (const end = performance.now() + 50; performance.now() < end; );
      if (++events === 1 || events === ${COUNT}) console.log('RESULT events' + events + '=1');
    };
    image.src = '${IMAGE}#' + i;
    document.body.append(image);
  }
}
addEventListener('pageshow', (event) => console.log('RESULT images=' + event.persisted));
addEventListener('pagehide', (event) =>
  console.log('RESULT left=' + event.persisted + '/' + (events < ${COUNT})));
</script>`,
  '/empty': `<!doctype html><title>empty</title><p>empty<script>
addEventListener('pageshow', () => console.log('RESULT empty=1'));
</script>`,
};
const { url: siteURL } = await serve((req, res) => {
  if (!pages[req.url]) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pages[req.url]);
});

const stack = await startStack();
const browser = await launch();
const tab = await browser.newPage();
const results = collect(tab);

/** The documents after everything releasable went, also the cached pages, and a full GC. */
async function documents() {
  const report = tab.waitForEvent('console', {
    predicate: (message) => /malloc used \d+ MB/.test(message.text()),
    timeout: 60000,
  });
  await tab.evaluate(() => window.blTest.memory(3));
  return Number(/documents (\d+)/.exec((await report).text())[1]);
}

/** Loads the page with the images and leaves it in the middle of their load events. */
async function leaveImages() {
  results.clear();
  await load(tab, `${siteURL}images`);
  await results.wait('images');
  await evalPage(tab, 'start()');
  await results.wait('events1');
  await load(tab, `${siteURL}empty`);
  await results.wait('empty');
}

// The idle reader of interface objects can create its own document between the two counts.
check(
  'host page starts',
  await openHost(tab, stack.app({ url: `${siteURL}empty`, env: 'BL_IDLE_INTERFACES=0' })),
);
await results.wait('empty');
const base = await documents();
check('only the current document is live', base === 1, String(base));

await leaveImages();
check(
  'the page goes into the back/forward cache with load events waiting',
  results.get('left') === 'true/true',
  results.get('left'),
);
await tab.evaluate(() => window.blTest.view().back());
check('back: from the cache, the other events arrive', !!(await results.wait(`events${COUNT}`)));

for (let i = 0; i < 3; i++) {
  await leaveImages();
  await documents();
}
// The events of the last page dropped take a timer
await tab.waitForTimeout(500);
const left = await documents();
check('no document of the pages left stays', left <= base, `${base} -> ${left} documents`);

await browser.close();
finish();
