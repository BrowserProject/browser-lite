// A tile whose painting stands still (#918): a frame waits for its tiles, so such a tile froze its
// view for good (in Safari on a Mac after aajtak.in, #917), and closing the view stopped the engine for
// all views. BL_SLOW_TILE_MS holds the first tile of each view before it is complete. When it never
// ends, the view has to show its page after five checks of 2 s, also a page that wants no other
// frame or that took its layers away meanwhile, and go on. When it only takes 16 s, the view
// must not wait for it either, nor paint more than once again, and its end must not disturb.
//
//   node tests/core/stuck-tile-test.mjs [engine-dir]
import {
  SWIFTSHADER,
  check,
  collect,
  evalPage,
  finish,
  launch,
  near,
  openHost,
  openView,
  screenPixel,
  selectView,
  serve,
  startStack,
  timeLimit,
  waitFor,
  watchErrors,
} from '../lib/index.mjs';

timeLimit();

const GREEN = [20, 140, 60];
const PAGE = `<!doctype html><title>Stuck tile</title>
<style>html { background: rgb(${GREEN}); } .layer { will-change: transform; height: 300px; }</style>
<div class="layer">A layer</div>
<script>
window.frames = () => {
  let count = 0;
  const frame = () => {
    document.documentElement.style.background = 'rgb(200, ' + (++count % 2) + ', 40)';
    if (count === 30) console.log('RESULT frames=' + count);
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
};
if (location.search === '?bare') setTimeout(() => {
  document.body.remove();
  console.log('RESULT bare=1');
}, 4000);
console.log('RESULT ready=' + location.search.slice(1));
</script>`;
const { url: siteURL } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack();
const browser = await launch({ args: SWIFTSHADER });

// A host page whose views have such a first tile, and how often one painted all of its tiles again
async function open(query, slowTileMs) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  watchErrors(page);
  const restarts = [];
  page.on('console', (message) => {
    if (/no tile painted for/.test(message.text())) restarts.push(message.text());
  });
  const results = collect(page);
  const env = `BL_SLOW_TILE_MS=${slowTileMs}`;
  const url = stack.app({ url: `${siteURL}?${query}`, compositing: '1', env });
  check(`${query}: host page starts`, await openHost(page, url));
  check(`${query}: page loaded`, (await results.wait('ready')) === query);
  return { page, results, restarts, loaded: Date.now() };
}
const shows = (page, color) =>
  waitFor(
    async () => {
      const { r, g, b } = await screenPixel(page, 400, 500);
      return near([r, g, b], color, 8);
    },
    40000,
    250,
  );
const secondsSince = (start) => ((Date.now() - start) / 1000).toFixed(1);
async function goesOn({ page, results, restarts }, query) {
  await evalPage(page, 'frames()');
  check(`${query}: the page gets frames`, (await results.wait('frames', 20000)) === '30');
  check(`${query}: and the view shows them`, await shows(page, [200, 0, 40]));
  check(`${query}: the painting started again once`, restarts.length === 1, restarts.join(' | '));
}

const NEVER = 1e9;
const stuck = await open('stuck', NEVER);
check(
  'stuck: the view shows its page although a tile never ends',
  await shows(stuck.page, GREEN),
  `${secondsSince(stuck.loaded)} s`,
);
await goesOn(stuck, 'stuck');

// Another view of the same engine, closed while such a tile paints
stuck.results.delete('ready');
await openView(stuck.page, `${siteURL}?second`);
check('second view loads', (await stuck.results.wait('ready')) === 'second');
await stuck.page.waitForTimeout(1500);
await stuck.page.evaluate(() => window.blTest.views().at(-1).close());
await selectView(stuck.page, 0);
const closed = Date.now();
await evalPage(stuck.page, "console.log('RESULT alive=1')");
const alive = await stuck.results.wait('alive', 20000);
check(
  'the engine answers after a view with such a tile closed',
  alive === '1',
  `${secondsSince(closed)} s`,
);
await stuck.page.close();

const bare = await open('bare', NEVER);
check('bare: the page took its layer away', (await bare.results.wait('bare', 20000)) === '1');
check(
  'bare: the view shows a page whose layers are gone',
  await shows(bare.page, GREEN),
  `${secondsSince(bare.loaded)} s`,
);
await goesOn(bare, 'bare');
await bare.page.close();

const slow = await open('slow', 16000);
check(
  'slow: the view does not wait for a tile that takes 16 s',
  (await shows(slow.page, GREEN)) && Date.now() - slow.loaded < 16000 + 20000,
  `${secondsSince(slow.loaded)} s`,
);
// The held tile ends meanwhile
await slow.page.waitForTimeout(8000);
await goesOn(slow, 'slow');
await slow.page.close();

await browser.close();
finish();
