// In Safari a canvas shows the picture its worker gives it at once, but the page main thread has to
// lay the canvas out before it has the size of that picture. The damage tiles got pictures of a
// shared size that grows and shrinks (GpuRaster.h), so a busy page showed them squeezed or stretched
// for a moment: parts of a consent dialog lay small over it. The canvases of tiles, regions and host
// layers therefore keep their size there. The engine takes any browser for Safari here; a spinner,
// boxes whose regions grow and a pulsing dot change the shared size, and every canvas has the
// size of its box in every frame and (Chromium) shows its place.
//
//   node tests/core/tile-size-test.mjs [engine-dir]
import {
  BROWSER,
  check,
  collect,
  engineForSafari,
  evalPage,
  finish,
  launch,
  near,
  openHost,
  pagePixel,
  serve,
  startStack,
  timeLimit,
  waitFor,
  watchErrors,
} from '../lib/index.mjs';

timeLimit();

const BOXES = [
  { left: 60, top: 40, width: 200, height: 40, color: [200, 40, 40] },
  { left: 60, top: 200, width: 420, height: 60, color: [40, 160, 40] },
  { left: 60, top: 360, width: 660, height: 90, color: [40, 40, 200] },
];

const PAGE = `<!doctype html><title>Sizes</title>
<style>
  body { margin: 0; }
  .box { position: absolute; }
  #spinner { position: absolute; left: 700px; top: 100px; width: 40px; height: 40px; background: #888;
    animation: spin 1s linear infinite; }
  #dot { position: absolute; left: 600px; top: 500px; width: 40px; height: 40px; background: #f80;
    animation: fade 1s linear infinite alternate; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes fade { to { opacity: 0.4; } }
</style>
<div id="spinner"></div><div id="dot"></div>
<script>
const boxes = ${JSON.stringify(BOXES)}.map(({ left, top, width, height, color }) => {
  const box = document.body.appendChild(document.createElement('div'));
  box.className = 'box';
  box.style.cssText = 'left:' + left + 'px;top:' + top + 'px;width:' + width + 'px;height:' + height + 'px';
  return { box, color };
});
let frame = 0;
let pulsing = -1;
const paint = () => {
  frame++;
  boxes.forEach(({ box, color }, index) => {
    const light = (index === pulsing || pulsing === boxes.length) && frame % 2 ? 40 : 0;
    box.style.background = 'rgb(' + color.map((value) => value + light) + ')';
  });
  requestAnimationFrame(paint);
};
paint();
window.pulse = (index) => { pulsing = index; };
console.log('RESULT ready=1');
</script>`;

const { url } = await serve((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack({ allowLocal: true, engine: engineForSafari() });
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
watchErrors(page);
const results = collect(page);
check('page loaded', await openHost(page, stack.app({ url })));
await results.wait('ready');

// Every canvas over the view in every frame: how often one has another size than its box
await page.evaluate(() => {
  const seen = { frames: 0, canvases: new Set(), wrong: [] };
  window.blSizes = seen;
  const look = () => {
    seen.frames++;
    for (const canvas of document.querySelectorAll('[data-bl-tiles] canvas')) {
      seen.canvases.add(canvas);
      const box = `${Number.parseFloat(canvas.style.width)}x${Number.parseFloat(canvas.style.height)}`;
      const size = `${canvas.width}x${canvas.height}`;
      // 1x1: let go of, the core takes it out
      if (size !== box && size !== '1x1') seen.wrong.push(`${size} in ${box}`);
    }
    requestAnimationFrame(look);
  };
  look();
});
const regions = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-bl-tiles] canvas:not([data-bl-layer])')]
      .filter((canvas) => canvas.style.width !== canvas.style.height)
      .map((canvas) => Number.parseFloat(canvas.style.width)),
  );

for (const [index, { width }] of BOXES.entries()) {
  await evalPage(page, `pulse(${index})`);
  check(
    `box ${index + 1} gets its region`,
    await waitFor(async () => (await regions()).some((region) => region >= width), 20000, 100),
    `regions ${await regions()} px wide`,
  );
}
check(
  'the fading dot gets a host layer',
  await waitFor(
    () => page.evaluate(() => !!document.querySelector('canvas[data-bl-layer]')),
    20000,
    200,
  ),
);
// All at once, then none: the shared size shrinks
await evalPage(page, `pulse(${BOXES.length})`);
await page.waitForTimeout(1000);
await evalPage(page, 'pulse(-1)');
await page.waitForTimeout(6000);
// Not in Firefox: with the parts of the engine for Safari it neither answers reads of the canvases
// nor shows them in every screenshot
for (const [index, { left, top, width, height, color }] of BOXES.entries()) {
  if (BROWSER !== 'chromium') break;
  const pixels = [
    await pagePixel(page, left + 4, top + 4),
    await pagePixel(page, left + width - 4, top + height - 4),
    await pagePixel(page, left + width + 6, top + height / 2),
  ];
  check(
    `box ${index + 1} shows at its place in its size`,
    [color, color, [255, 255, 255]].every((rgb, i) => near(pixels[i], rgb, 6)),
    pixels.join(' | '),
  );
}
const { frames, canvases, wrong } = await page.evaluate(() => ({
  frames: window.blSizes.frames,
  canvases: window.blSizes.canvases.size,
  wrong: window.blSizes.wrong,
}));
check(
  'every canvas keeps the size of its box',
  frames > 100 && canvases > BOXES.length && !wrong.length,
  `${wrong.length} wrong sizes of ${canvases} canvases in ${frames} frames: ${[...new Set(wrong)].slice(0, 5).join(', ')}`,
);

await browser.close();
finish();
