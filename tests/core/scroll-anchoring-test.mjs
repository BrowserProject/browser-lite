// The user scrolls while content above the view grows (late images, rows that grow as the page
// scrolls, a busy page) and scroll anchoring moves the page along. As in Chromium 20 wheel steps of
// 100 px move the content by 2000 px, whatever grew, and at rest a click hits what the picture shows:
// the layout and the picture are at the same place. The same for a scrolling box, for keys and for
// a fling. A smooth scroll by a script ends at the place it asked for, so one to the top at the top.
// Before patch 0303 anchoring dropped the wheel steps the page had not taken yet, while the picture
// kept them. Before patch 0304 a running fling or smooth scroll took each adjustment back, or stopped.
//
//   node tests/core/scroll-anchoring-test.mjs [engine-dir]
//   ANCHORING_ROUNDS: page loads per case (default 1)
import {
  SWIFTSHADER,
  TIMEOUT,
  canvasOrigin,
  check,
  finish,
  launch,
  load,
  near,
  openHost,
  pageReader,
  serve,
  shownPixel,
  startStack,
  timeLimit,
  waitFor,
  workersHaveWebGL,
} from '../lib/index.mjs';

const ROUNDS = Number(process.env.ANCHORING_ROUNDS ?? 1);
timeLimit(TIMEOUT + 420000 * ROUNDS);

// Rows of 90 px in their own colors. `grow` makes one above the view 13 px higher
const PAGE = `<!doctype html><title>scroll anchoring</title>
<style>
  body { margin: 0; }
  main div { height: 90px; }
  .box { height: 500px; overflow: auto; outline: none; }
</style>
<main tabindex="0"></main>
<script>
  const [where, how] = location.search.slice(1).split('-');
  const main = document.querySelector('main');
  main.innerHTML = Array.from({ length: 700 }, (_, i) =>
    '<div style="background: rgb(' + [40 + (i * 37) % 200, 40 + (i * 91) % 200, 40 + (i * 151) % 200] + ')"></div>').join('');
  if (where === 'box') main.className = 'box';
  const scroller = where === 'box' ? main : document.scrollingElement;
  const START = 30000;
  scroller.scrollTop = START;
  main.focus({ preventScroll: true });
  let grown = 0;
  let row = 0;
  const grow = () => {
    if (row === 40) return;
    main.children[row++].style.height = '103px';
    grown += 13;
  };
  const start = () => {
    const events = where === 'box' ? main : window;
    if (how === 'late') setInterval(grow, 20);
    if (how === 'scroll') events.addEventListener('scroll', grow);
    if (how === 'busy') {
      setInterval(grow, 40);
      events.addEventListener('scroll', () => {
        const end = performance.now() + 45;
        while (performance.now() < end);
      });
    }
  };
  // How far the content moved, and what the layout has at points of the view
  const state = (points) => [
    Math.round(scroller.scrollTop) - grown - START,
    row,
    points.map((y) =>
      getComputedStyle(document.elementFromPoint(200, y)).backgroundColor.match(/\\d+/g).map(Number)),
  ];
</script>`;

const { url } = await serve((_req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE),
);
const stack = await startStack({ token: 'scroll-anchoring-token-0123456789' });
const browser = await launch({ args: SWIFTSHADER });
const tab = await browser.newPage({ viewport: { width: 800, height: 600 } });
check('host page starts', await openHost(tab, stack.app({ url })));
const read = pageReader(tab);
const origin = await canvasOrigin(tab);
const POINTS = [40, 130, 220, 310, 400, 480];

const repeat = async (times, pause, step) => {
  for (let i = 0; i < times; i++) {
    await step();
    await tab.waitForTimeout(pause);
  }
};
const INPUTS = {
  wheel: () => repeat(20, 16, () => tab.mouse.wheel(0, 100)),
  keys: () => repeat(4, 120, () => tab.keyboard.press('PageDown')),
  // A finger that lifts with a speed of 4000 px/s
  fling: () =>
    tab.evaluate(async () => {
      const { browser, view } = window.blTest;
      const touch = (phase, deltaY) =>
        browser.module._bl_touch_scroll(view().id, 200, 250, 0, deltaY, phase);
      const pause = () => new Promise((resolve) => setTimeout(resolve, 16));
      touch(0, 0);
      for (let i = 0; i < 6; i++) {
        await pause();
        touch(i ? 2 : 1, 50);
      }
      await pause();
      touch(3, 4000);
    }),
  smooth: () => read(`scroller.scrollBy({ top: 3000, behavior: 'smooth' })`),
  top: () => read(`scroller.scrollTo({ top: 0, behavior: 'smooth' })`),
};
// Where a scroll by a script ends, from its start. What grows after it moves the page along again, and
// at the top the last row that grew before the end can come after it
const PLACE = { smooth: [3000, 3000 + 40 * 13], top: [-30000, -30000 + 13] };

// A fling ends when it is slower than 60 px/s, about 15 px before its curve does
const TOLERANCE = { wheel: 0, keys: 3, fling: 15, smooth: 3, top: 0 };

// The distance and whether the picture shows the layout, once both stay
async function scroll(input, where, how, round) {
  const query = `${where}-${how}-${input}-${round}`;
  await load(tab, `${url}?${query}`);
  await waitFor(
    async () => (await read('document.readyState + location.search')) === `complete?${query}`,
    TIMEOUT,
  );
  await tab.mouse.click(origin.x + 200, origin.y + 250);
  await tab.waitForTimeout(300);
  await read('start()');
  await INPUTS[input]();
  let last = '';
  let layout;
  await waitFor(
    async () => {
      layout = await read(`state(${JSON.stringify(POINTS)})`);
      const now = JSON.stringify(layout);
      const still = now === last && (how === 'none' || layout[1] === 40 || input !== 'wheel');
      last = now;
      return still;
    },
    20000,
    700,
  );
  const shown = [];
  for (const y of POINTS) shown.push(await shownPixel(tab, 200, y));
  return {
    distance: layout?.[0] + (PLACE[input] ? 13 * layout[1] : 0),
    same: shown.filter((pixel, i) => near(pixel, layout[2][i], 12)).length,
  };
}

// Without WebGL there is no compositor, and growth ends a fling and a smooth scroll (docs/status.md)
const inputs = (await workersHaveWebGL(browser)) ? Object.keys(INPUTS) : ['wheel', 'keys'];
for (const where of ['page', 'box'])
  for (const input of inputs) {
    const { distance: expected } = await scroll(input, where, 'none', 0);
    const [least, most] = PLACE[input] ?? [expected, expected];
    const isPlace = (distance) =>
      distance >= least - TOLERANCE[input] && distance <= most + TOLERANCE[input];
    check(
      `${where}, ${input}: scrolls`,
      Math.abs(expected) > 300 && isPlace(expected),
      `${expected} px`,
    );
    for (const how of ['late', 'scroll', 'busy']) {
      const runs = [];
      for (let round = 0; round < ROUNDS; round++)
        runs.push(await scroll(input, where, how, round));
      check(
        `${where}, ${input}, ${how}: ends in its place`,
        runs.every(({ distance }) => isPlace(distance)),
        `${runs.map(({ distance }) => distance).join(', ')} of ${least} to ${most} px`,
      );
      check(
        `${where}, ${input}, ${how}: the picture shows the layout`,
        runs.every(({ same }) => same >= POINTS.length - 1),
        `${runs.map(({ same }) => same).join(', ')} of ${POINTS.length} points`,
      );
    }
  }

await browser.close();
finish();
