// The wheel turns while pages change. The compositor thread looks up the wheel listeners below the
// pointer in the scrolling tree (ScrollingTree::determineWheelEventProcessing) while the engine
// thread puts the next page into it. Before patch 0231 it could find that page without its layers,
// and the engine ended with all tabs: in half of the runs within 300 pages, about 45 s.
//
//   node tests/core/wheel-navigation-test.mjs [engine-dir]
//   WHEEL_NAVIGATIONS: pages opened (default 400)
//   WHEEL_LAYERS: composited layers per page (default 4: quick pages, so the threads meet often)
import {
  BROWSER,
  TIMEOUT,
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

const NAVIGATIONS = Number(process.env.WHEEL_NAVIGATIONS ?? 400);
const LAYERS = Number(process.env.WHEEL_LAYERS ?? 4);
timeLimit(TIMEOUT + NAVIGATIONS * 1000);

const BLOCKS = Array.from({ length: LAYERS }, (_, i) => `<div class="block">${i}</div>`).join('');
// Every page opens the next one as soon as it had a frame
const PAGE = `<!doctype html><title>Wheel</title>
<style>
body { margin: 0; height: 5000px }
.block { will-change: transform; height: ${5000 / LAYERS}px; background: rgb(0 120 200) }
</style>${BLOCKS}
<script>
const next = Number(location.search.slice(1)) + 1;
if (next <= ${NAVIGATIONS})
  addEventListener('load', () => requestAnimationFrame(() => setTimeout(() => location.replace('?' + next))));
else console.log('RESULT last=' + next);
</script>`;
let pages = 0;
const { url: siteURL } = await serve((req, res) => {
  if (!req.url.startsWith('/?')) return res.writeHead(404).end();
  pages++;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const results = collect(page);
check('host page starts', await openHost(page, stack.app({ url: `${siteURL}?0` })));

// Far more events than a user makes, so that few pages are enough. On a slow machine an engine in
// Firefox does nothing else with 10000 per second; 1000 are what the fastest mice send.
await page.evaluate(
  (pause) => {
    const canvas = document.querySelector('canvas[data-bl-view]');
    const { left, top } = canvas.getBoundingClientRect();
    let deltaY = 30;
    setInterval(() => {
      deltaY = -deltaY;
      const event = {
        clientX: left + 100,
        clientY: top + 100,
        deltaY,
        bubbles: true,
        cancelable: true,
      };
      for (let i = 0; i < 40; i++) canvas.dispatchEvent(new WheelEvent('wheel', event));
    }, pause);
  },
  BROWSER === 'firefox' ? 40 : 4,
);

const started = Date.now();
const seconds = () => Math.round((Date.now() - started) / 1000);
const state = () => page.evaluate(() => window.blTest.browser?.state);
while (!results.has('last') && (await state()) === 'ready' && seconds() < NAVIGATIONS)
  await page.waitForTimeout(500);
check(
  'the engine runs on while the wheel turns and pages change',
  results.has('last') && (await state()) === 'ready',
  `state ${await state()}, ${pages} pages in ${seconds()} s`,
);

await browser.close();
finish();
