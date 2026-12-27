// Overlay scrollbars and taps (decision 413): on a mobile device the scrollbars of the page and of a
// scrolling box only show the position and take no hits, so a tap on a button at the right edge
// clicks it and elementFromPoint finds it, like in mobile Chrome and Safari. With a mouse on a
// desktop the scrollbar still takes the press and its thumb can be dragged. ::-webkit-scrollbar gives
// scrollbars a size and a look on a desktop; on a phone they stay overlays, and it only hides them, each
// axis by itself (patch 0283). Where the host's scrollbars are overlays they show while the content
// scrolls or the mouse is on them and fade a second later, and no frame follows (decision 984).
//
//   node tests/core/scrollbar-test.mjs [engine-dir]
import {
  BROWSER,
  canvasOrigin,
  check,
  collect,
  emulateTouchPoints,
  evalPage,
  finish,
  launch,
  near,
  openHost,
  serve,
  shownPixel,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();

// #b at the right edge of the page (fixed, the page scrolls), #c at the right edge of a fixed
// box that scrolls itself (like the modal of a paywall)
const PAGE = `<!doctype html><title>Scrollbar test</title>
<meta name="viewport" content="width=device-width">
<style>
  body { margin: 0; height: 3000px; }
  button { width: 60px; height: 60px; }
  #b { position: fixed; right: 0; top: 10px; }
  #o { position: fixed; left: 0; top: 100px; width: 100%; height: 200px; overflow-y: scroll; background: #eef; }
  #o div { height: 1000px; position: relative; }
  #c { position: absolute; right: 0; top: 10px; }
  #l { position: fixed; left: 0; top: 320px; width: 200px; }
</style>
<select id="l" multiple size="4" onchange="console.log('RESULT list=' + selectedIndex)">
  ${'<option>Option</option>'.repeat(12)}
</select>
<button id="b">B</button><div id="o"><div><button id="c">C</button></div></div>
<script>
  const clicks = { b: 0, c: 0 };
  for (const id of ['b', 'c'])
    document.getElementById(id).addEventListener('click', () => console.log('RESULT click' + id + '=' + ++clicks[id]));
  addEventListener('scroll', () => console.log('RESULT scrolled=' + Math.round(scrollY)));
  console.log('RESULT ready=' + innerWidth);
</script>`;

// Styled scrollbars: the page's and #s 12 px wide, #n hidden. The green box of each fills it where no
// scrollbar shows.
const STYLED = `<!doctype html><title>Styled scrollbars</title>
<meta name="viewport" content="width=device-width">
<style>
  body { margin: 0; height: 3000px; }
  .box { width: 200px; height: 100px; overflow-y: scroll; background: #00c000; }
  .box div { height: 1000px; }
  ::-webkit-scrollbar { width: 12px; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-track { background: #e00000; }
  #n::-webkit-scrollbar { display: none; }
</style>
<div class="box" id="s"><div></div></div><div class="box" id="n"><div></div></div>
<script>
  const room = [innerWidth - document.documentElement.clientWidth, s.offsetWidth - s.clientWidth, n.offsetWidth - n.clientWidth];
  console.log('RESULT room=' + room);
</script>`;

// Boxes of 200 x 60 px that scroll both ways, one below the other: rules of ::-webkit-scrollbar and which of the
// vertical and the horizontal scrollbar shows on a phone
const AXES = [
  ['', 'v h'],
  ['#ID::-webkit-scrollbar { width: 12px; height: 12px; }', 'v h'],
  ['#ID::-webkit-scrollbar { width: 8px; height: 0; }', 'v'],
  ['#ID::-webkit-scrollbar { width: 0; height: 8px; }', 'h'],
  ['#ID::-webkit-scrollbar { width: 0; }', 'h'],
  ['#ID::-webkit-scrollbar { height: 0; }', 'v'],
  ['#ID::-webkit-scrollbar { display: none; }', ''],
  [
    '#ID::-webkit-scrollbar { width: 8px; } #ID::-webkit-scrollbar:horizontal { display: none; }',
    'v',
  ],
];
const HTML_RULES = [
  '',
  '::-webkit-scrollbar { width: 14px; }',
  '::-webkit-scrollbar { width: 0; }',
];
const axesPage = (rule) => `<!doctype html><title>Scrollbars by axis</title>
<meta name="viewport" content="width=device-width">
<style>
  html { background: #00c000; }
  body { margin: 0; height: 3000px; }
  .box, textarea { display: block; box-sizing: border-box; width: 200px; height: 60px; margin: 0; padding: 0; border: 0;
    overflow: scroll; background: #00c000; color: #00c000; resize: none; }
  .box div { width: 1000px; height: 1000px; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-track { background: #e00000; }
  .late.on::-webkit-scrollbar { display: none; }
  textarea::-webkit-scrollbar { display: none; }
  ${rule && `html${rule}`}
  ${AXES.map(([rules], i) => rules.replaceAll('ID', `b${i}`)).join('\n')}
</style>
${AXES.map((_, i) => `<div class="box" id="b${i}"><div></div></div>`).join('')}
<div class="box late"><div></div></div>
<textarea>${'x\n'.repeat(50)}</textarea>
<script>
  // Scrollbars show while something scrolls
  setInterval(() => {
    for (const box of [document.scrollingElement, ...document.querySelectorAll('.box, textarea')]) box.scrollTop = box.scrollTop ? 0 : 1;
  }, 200);
  const taken = [...document.querySelectorAll('.box, textarea')].filter((box) => box.offsetWidth !== box.clientWidth || box.offsetHeight !== box.clientHeight);
  console.log('RESULT axes=' + (innerWidth - document.documentElement.clientWidth) + ',' + taken.length);
</script>`;

// The scrollbars of the page and of a box over it, at y 0 to 100 and 100 to 200
const FADING = `<!doctype html><title>Fading scrollbars</title>
<meta name="viewport" content="width=device-width">
<style>
  html { background: #00c000; }
  body { margin: 0; height: 1000px; }
  .box { position: fixed; top: 100px; width: 200px; height: 100px; overflow-y: scroll; background: #00c000; }
  .box div { height: 200px; }
</style>
<div class="box"><div></div></div>
<script>console.log('RESULT fading=' + innerWidth);</script>`;

const { url: siteURL } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      req.url === '/styled'
        ? STYLED
        : req.url === '/fading'
          ? FADING
          : req.url.startsWith('/axes')
            ? axesPage(HTML_RULES[req.url.slice(5)])
            : PAGE,
    ),
);
const styledURL = new URL('/styled', siteURL).href;
// Whether something shows at the right end of a row of the page or at the lower end of a column
async function showsScrollbar(page, x, y, dx, dy) {
  for (let i = 1; i < 16; i += 2)
    if (!near(await shownPixel(page, x - i * dx, y - i * dy), [0, 192, 0], 12)) return true;
  return false;
}
const shownAxes = async (page, top) =>
  [
    (await showsScrollbar(page, 200, top + 10, 1, 0)) && 'v',
    (await showsScrollbar(page, 10, top + 60, 0, 1)) && 'h',
  ]
    .filter(Boolean)
    .join(' ');
// What the styled scrollbars take of the width, and the colors at the right edge of both boxes
async function styledScrollbars(page, results) {
  await page.evaluate((url) => window.blTest.load(url), styledURL);
  const room = await results.wait('room');
  await waitFor(async () => near(await shownPixel(page, 100, 50), [0, 192, 0]));
  return {
    room,
    styled: await shownPixel(page, 194, 80),
    hidden: await shownPixel(page, 194, 180),
  };
}
// The page and the box: a scroll shows the scrollbar of what scrolled, then it fades, or stays where
// the host's do (stays). In the end no frame comes any more.
async function checkFading(page, results, name, { stays = false } = {}) {
  results.delete('fading');
  await page.evaluate((url) => window.blTest.load(url), new URL('/fading', siteURL).href);
  const width = Number(await results.wait('fading'));
  await waitFor(async () => near(await shownPixel(page, 100, 50), [0, 192, 0]));
  await page.waitForTimeout(500);
  const shown = async () =>
    [
      (await showsScrollbar(page, width, 10, 1, 0)) && 'page',
      (await showsScrollbar(page, 200, 110, 1, 0)) && 'box',
    ]
      .filter(Boolean)
      .join();
  const rest = stays ? 'page,box' : '';
  const atFirst = await shown();
  check(`${name}: before the first scroll`, atFirst === rest, atFirst || 'none');
  for (const [area, source] of [
    ['page', 'scrollTo(0, 5)'],
    ['box', `document.querySelector('.box').scrollTop = 5`],
  ]) {
    await evalPage(page, source);
    const appears = await waitFor(async () => (await shown()).includes(area), 5000, 30);
    check(`${name}: a scroll shows the scrollbar of the ${area}`, appears);
    await page.waitForTimeout(2500);
    const after = await shown();
    check(`${name}: two seconds after it`, after === rest, after || 'none');
  }
  const frames = () => page.evaluate(() => window.blTest.framesShown());
  const before = await frames();
  await page.waitForTimeout(1500);
  const more = (await frames()) - before;
  check(`${name}: no frame at rest`, more === 0, String(more));
  return { width, shown };
}

const stack = await startStack({ token: 'scrollbar-token-0123456789abcdef' });
const browser = await launch();

// Phone: a phone host (coarse pointer, touch)
const phone = await browser.newContext({
  viewport: { width: 393, height: 700 },
  hasTouch: true,
  ...(BROWSER === 'chromium' ? { isMobile: true } : {}),
});
await emulateTouchPoints(phone);
const page = await phone.newPage();
const results = collect(page);
check('phone: page opens', await openHost(page, stack.app({ url: siteURL })));
const width = Number(await results.wait('ready'));
check('phone: the page is as wide as the device', width === 393, String(width));
const origin = await canvasOrigin(page);
// Inside the 21 px of the scrollbars, right of the thin thumb and on it
const xs = [width - 18, width - 10, width - 3];
for (const [id, y] of [
  ['b', 40],
  ['c', 140],
]) {
  for (const x of xs) {
    const before = Number(results.get(`click${id}`) ?? 0);
    await page.touchscreen.tap(origin.x + x, origin.y + y);
    const clicked = await waitFor(() => Number(results.get(`click${id}`) ?? 0) > before, 5000);
    check(`phone: a tap at x=${x} clicks #${id} under the scrollbar`, clicked);
  }
}
await page.touchscreen.tap(origin.x + 190, origin.y + 332);
const option = await results.wait('list', 5000);
check('phone: a tap at the edge of a list box chooses the option there', option === '0', option);
await evalPage(
  page,
  `console.log('RESULT hits=' + [${xs.map((x) => `document.elementFromPoint(${x}, 40).id, document.elementFromPoint(${x}, 140).id`).join(', ')}].join(','))`,
);
const hits = await results.wait('hits');
check(
  'phone: elementFromPoint finds the buttons under the scrollbars',
  hits === xs.map(() => 'b,c').join(','),
  String(hits),
);
check('phone: the taps did not scroll the page', !results.has('scrolled'), results.get('scrolled'));
const onPhone = await styledScrollbars(page, results);
check('phone: styled scrollbars take no room', onPhone.room === '0,0,0', onPhone.room);
check(
  'phone: a styled scrollbar does not show its colors',
  !near(onPhone.styled, [224, 0, 0]),
  String(onPhone.styled),
);
check(
  'phone: a hidden scrollbar does not show',
  near(onPhone.hidden, [0, 192, 0]),
  String(onPhone.hidden),
);
for (const [i, rule] of HTML_RULES.entries()) {
  await page.evaluate((url) => window.blTest.load(url), new URL(`/axes${i}`, siteURL).href);
  results.delete('axes');
  const taken = await results.wait('axes');
  const name = `phone: ${rule || 'no rule for the page'}`;
  check(`${name}: neither the page nor a box loses room`, taken === '0,0', taken);
  await waitFor(async () => near(await shownPixel(page, 100, 30), [0, 192, 0]));
  const shows = i !== 2;
  check(
    `${name}: the page ${shows ? 'shows' : 'hides'} its scrollbar`,
    await waitFor(async () => (await showsScrollbar(page, width, 20, 1, 0)) === shows, 5000),
  );
  if (i) continue;
  for (const [row, [rules, wanted]] of AXES.entries()) {
    let found;
    const right = await waitFor(
      async () => (found = await shownAxes(page, row * 60)) === wanted,
      5000,
    );
    check(`phone: scrollbars with "${rules}"`, right, `${found || 'none'} show`);
  }
  const late = AXES.length * 60;
  const toggle = `document.querySelector('.late').classList.toggle('on')`;
  await evalPage(page, toggle);
  check(
    'phone: a class hides both scrollbars later',
    await waitFor(async () => (await shownAxes(page, late)) === '', 5000),
  );
  await evalPage(page, toggle);
  check(
    'phone: and shows them again',
    await waitFor(async () => (await shownAxes(page, late)) === 'v h', 5000),
  );
  check('phone: hidden in a textarea', (await shownAxes(page, late + 60)) === '');
}
await checkFading(page, results, 'phone');
await phone.close();

// Desktop: the mouse takes the scrollbar of the page over #b, its thumb drags the page
const desktop = await browser.newPage({ viewport: { width: 800, height: 600 } });
const desktopResults = collect(desktop);
check('desktop: page opens', await openHost(desktop, stack.app({ url: siteURL })));
const desktopWidth = Number(await desktopResults.wait('ready'));
const desktopOrigin = await canvasOrigin(desktop);
const thumbX = desktopOrigin.x + desktopWidth - 5;
await desktop.mouse.move(thumbX, desktopOrigin.y + 40);
await desktop.mouse.down();
await desktop.mouse.move(thumbX, desktopOrigin.y + 90, { steps: 5 });
await desktop.mouse.up();
const scrolled = await desktopResults.wait('scrolled', 10000);
check('desktop: dragging the thumb scrolls the page', Number(scrolled) > 0, String(scrolled));
check(
  'desktop: the press on the scrollbar does not click the button below',
  !desktopResults.has('clickb'),
  String(desktopResults.get('clickb')),
);

const onDesktop = await styledScrollbars(desktop, desktopResults);
check('desktop: styled scrollbars have their width', onDesktop.room === '12,12,0', onDesktop.room);
check(
  'desktop: a styled scrollbar shows its colors',
  near(onDesktop.styled, [224, 0, 0]),
  String(onDesktop.styled),
);

// The mouse on a scrollbar keeps it, also when it does not move (headless browsers hide their own
// scrollbars, which counts as overlays)
const { width: fadingWidth, shown } = await checkFading(
  desktop,
  desktopResults,
  'desktop, overlays',
);
await desktop.mouse.move(desktopOrigin.x + fadingWidth - 5, desktopOrigin.y + 60);
check(
  'desktop, overlays: the mouse on the edge shows the scrollbar',
  await waitFor(async () => (await shown()) === 'page', 5000),
);
await desktop.waitForTimeout(2500);
check('desktop, overlays: and keeps it', (await shown()) === 'page');
await desktop.mouse.move(desktopOrigin.x + 300, desktopOrigin.y + 60);
check(
  'desktop, overlays: without the mouse it fades',
  await waitFor(async () => (await shown()) === '', 5000),
);
await browser.close();

if (BROWSER !== 'webkit') {
  const classic = await launch({ classicScrollbars: true });
  const host = await classic.newPage({ viewport: { width: 800, height: 600 } });
  const hostResults = collect(host);
  await openHost(host, stack.app({ url: siteURL }));
  await hostResults.wait('ready');
  await checkFading(host, hostResults, 'desktop, classic', { stays: true });
  await classic.close();
}
finish();
