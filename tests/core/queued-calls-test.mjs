// No call that is queued for a thread runs inside a wait of that thread (engine/src/QueuedCalls.cpp).
// The wheel turns and two fingers come down again and again on boxes of a page that takes them itself,
// while its layers change in every frame, so the threads meet at the same locks. Before, a wheel event
// ran in the compositor while it waited with the lock of a layer that the event wanted too: the view
// stood still for good. And the page's answer to the fingers ended a pinch while the page main thread
// waited for the lock of another call: the engine ended with all tabs, or that thread never came back.
// A wait of the page main thread for an answer runs the calls that came before it: a scroll position the
// host asks for while a tab closes is there when the call returns.
//
//   node tests/core/queued-calls-test.mjs [engine-dir]
//   STRESS_SECONDS: how long (default 20)
import {
  SWIFTSHADER,
  check,
  finish,
  launch,
  load,
  openHost,
  pageReader,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

const SECONDS = Number(process.env.STRESS_SECONDS ?? 20);
timeLimit(120000 + SECONDS * 1000);

// Left: preventDefault on touchmove, so the pinch begins and is cancelled. Right: touch-action none
const PAGE = `<!doctype html><title>Queued calls</title>
<style>
  body { margin: 0; height: 3000px; }
  .box { position: absolute; top: 0; width: 400px; height: 600px; }
  .layer { position: absolute; width: 20px; height: 20px; will-change: transform; background: rgb(0 120 200); }
</style>
<div class="box" id="grab" style="left: 0"></div>
<div class="box" style="left: 400px; touch-action: none"></div>
<script>
  let grabbed = 0;
  document.getElementById('grab').addEventListener('touchmove', (e) => {
    if (e.touches.length === 2) grabbed++;
    e.preventDefault();
  }, { passive: false });
  const layers = Array.from({ length: 300 }, (_, i) => {
    const layer = document.body.appendChild(document.createElement('div'));
    layer.className = 'layer';
    layer.style.cssText = 'pointer-events: none; left: ' + (i % 30) * 25 + 'px; top: ' + Math.floor(i / 30) * 55 + 'px';
    return layer;
  });
  let frames = 0;
  const frame = () => {
    frames++;
    layers.forEach((layer, i) => (layer.style.transform = 'translateX(' + ((frames + i) % 20) + 'px)'));
    requestAnimationFrame(frame);
  };
  frame();
</script>`;
const TALL = '<!doctype html><title>Tall</title><body style="height: 9000px">';
const { url } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(req.url === '/tall' ? TALL : PAGE),
);
const stack = await startStack();
const browser = await launch({ args: SWIFTSHADER });
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
check('host page starts', await openHost(page, stack.app({ url: `${url}tall` })));
const read = pageReader(page);
await waitFor(async () => (await read('document.body.clientHeight')) === 9000, 30000);

// The engine reports a scroll position at most once a second by itself
const late = await page.evaluate(async (rounds) => {
  const view = window.blTest.view();
  let onScroll;
  view.on('scroll', ({ y }) => onScroll?.(y));
  const late = [];
  for (let round = 0; round < rounds; round++) {
    const target = 100 + round * 10;
    const scrolled = new Promise((resolve) => {
      onScroll = (y) => y === target && resolve();
    });
    window.blTest.eval(`scrollTo(0, ${target})`);
    await scrolled;
    window.blTest.browser.syncHistory(1000);
    const { entries, index } = view.history;
    if (entries[index].scrollY !== target) late.push(`${entries[index].scrollY} of ${target}`);
  }
  return late;
}, 400);
check(
  'the scroll position is there when the host asked for it',
  !late.length,
  `late ${late.length} of 400 times: ${late.slice(0, 5).join(', ')}`,
);

await load(page, url);
await waitFor(async () => (await read('frames')) > 5, 30000);

// Fingers and wheel as events of the host page, far more than a user makes
await page.evaluate(() => {
  // Events of the engine that came inside a call of the host into the engine, and how long calls took
  const { module } = window.blTest.browser;
  let calls = 0;
  const { onEngineEvent } = module;
  window.calls = { total: 0, eventsInside: 0, longest: 0, slow: 0 };
  module.onEngineEvent = (...event) => {
    if (calls) window.calls.eventsInside++;
    onEngineEvent(...event);
  };
  for (const name of ['_bl_wheel', '_bl_pinch', '_bl_touch', '_bl_touch_scroll']) {
    const call = module[name];
    module[name] = (...values) => {
      const start = performance.now();
      calls++;
      try {
        return call(...values);
      } finally {
        calls--;
        const took = performance.now() - start;
        window.calls.total++;
        if (took > 1) window.calls.slow++;
        window.calls.longest = Math.max(window.calls.longest, took);
      }
    };
  }
  const canvas = document.querySelector('canvas[data-bl-view]');
  const { left, top } = canvas.getBoundingClientRect();
  canvas.setPointerCapture = () => {};
  const at = (x, y) => ({ clientX: left + x, clientY: top + y, bubbles: true, cancelable: true });
  const finger = (type, id, x) =>
    canvas.dispatchEvent(
      new PointerEvent(type, { pointerId: id, pointerType: 'touch', ...at(x, 300) }),
    );
  // The next turn of the wheel when the engine reports the last one, in its event, like a host that
  // calls the engine from there. After a pause without an answer too
  let deltaY = 1;
  let turned = 0;
  const turn = () => {
    if (window.stopStress) return;
    turned = performance.now();
    deltaY = -deltaY;
    for (let i = 0; i < 25; i++)
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY, ...at(700, 500) }));
  };
  window.blTest.view().on('scroll', ({ y }) => y % 25 === 0 && turn());
  const wheel = setInterval(() => performance.now() - turned > 50 && turn(), 10);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let pinches = 0;
  (async () => {
    for (let id = 100; !window.stopStress; id += 2) {
      const x = pinches % 4 ? 100 : 500;
      finger('pointerdown', id, x);
      finger('pointerdown', id + 1, x + 100);
      for (let step = 1; step < 3; step++) {
        await pause(4);
        finger('pointermove', id, x - step * 5);
        finger('pointermove', id + 1, x + 100 + step * 5);
      }
      finger('pointerup', id, x);
      finger('pointerup', id + 1, x + 100);
      pinches++;
    }
    clearInterval(wheel);
  })();
});

const started = Date.now();
const seconds = () => (Date.now() - started) / 1000;
// The page main thread can also wait for good
const state = () =>
  Promise.race([
    page.evaluate(() => window.blTest.browser?.state),
    new Promise((resolve) => setTimeout(resolve, 10000, 'no answer')),
  ]);
while (seconds() < SECONDS && (await state()) === 'ready') await page.waitForTimeout(500);
const end = await state();
check(
  'the engine runs on while a page refuses pinches',
  end === 'ready',
  `state ${end} after ${Math.round(seconds())} s`,
);
if (end !== 'ready') finish();
const calls = await page.evaluate(() => {
  window.stopStress = true;
  return window.calls;
});
check(
  'no event of the engine comes inside a call into it',
  calls.total > 0 && !calls.eventsInside,
  JSON.stringify(calls),
);
// The view still makes frames once it caught up
let before;
let after;
await waitFor(async () => {
  before = await read('frames');
  await page.waitForTimeout(500);
  after = await read('frames');
  return after > before;
}, 30000);
check('the view goes on afterwards', after > before, `${after - before} frames in 0.5 s`);
check('the page got the fingers', (await read('grabbed')) > 0);

await browser.close();
finish();
