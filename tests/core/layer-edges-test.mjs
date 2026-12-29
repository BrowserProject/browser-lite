// Edges of layers that are turned or skewed (#900): smoothed like in Chromium, for solid colors,
// tiles, images, canvases, video, clips, masks and layers in 3D, at several pixel ratios and with
// sizes that are no whole number of device pixels. Each edge is measured by itself: a jagged one
// has no pixels that are covered in part, and where two smoothed edges lie on each other they are
// covered by less than a half on average: only contents that end with a clip of another layer may be
// that faint (#901). Contents that cross a clip by a little show no further out than those that cross
// it by far. Inside no tile, clip or part of a layer lets the background through. Layers parallel to
// the pixels keep their hard edges, also at fractions of a pixel and after quarter turns.
//
//   node tests/core/layer-edges-test.mjs [engine-dir]
import {
  BROWSER,
  SWIFTSHADER,
  TIMEOUT,
  canvasOrigin,
  check,
  collect,
  finish,
  launch,
  openHost,
  recordClip,
  serve,
  serveBytes,
  shownScreenshot,
  startStack,
  timeLimit,
} from '../lib/index.mjs';
import { decodePNG } from '../lib/png.mjs';

timeLimit(TIMEOUT + 300000);

// Playwright's Firefox shows isolated pages at a ratio of 1 only
const RATIOS = BROWSER === 'firefox' ? [1] : [1, 1.25, 1.5, 2, 2.625];
const CELL = 200;
const BIG = 800;
const COLUMNS = 8;
const RADIUS = 30;
const TURN = 'transform: rotate(10deg)';
// At each of the ratios on a whole device pixel
const WHOLE = 'left: 40px; top: 40px';
const image = (style) => `<img class="box" style="${style}; ${TURN}">`;
const video = (style) =>
  `<video class="box" muted playsinline style="height: 90px; ${style}; ${TURN}"></video>`;
// A long clip that comes near at its lower end, where a pixel is much less of it than on average, on
// whole pixels too: a half would be rounded up or down with the row of the cell
const tilted = (inset) =>
  `<div class="box clip" style="left: 40px; top: -824px; height: 1000px; transform-origin: 50% 100%; transform: rotate(5deg) perspective(400px) rotateX(60deg)"><div class="tile layer side" style="inset: ${-inset}px"></div></div>`;

// Name, markup and radius of the corners. No shape has green: how much of the page's white is gone
// from the green of a pixel is how much of it is covered.
const SMOOTH = [
  ['solid color', `<div class="box fill" style="${TURN}"></div>`],
  ['tiles', `<div class="box tile" style="${TURN}"></div>`],
  ...[77, 99.5, 101, 123].map((size) => [
    `tiles of ${size} px`,
    `<div class="box tile" style="width: ${size}px; height: ${size}px; ${TURN}"></div>`,
  ]),
  [
    'tiles turned a little',
    '<div class="box tile" style="width: 111px; transform: rotate(-3deg)"></div>',
  ],
  ['skewed', '<div class="box tile" style="transform: skewX(20deg) rotate(5deg)"></div>'],
  ['image', image('')],
  ['cut image', image('object-fit: cover')],
  ['round image', image(`${WHOLE}; border-radius: ${RADIUS}px`), RADIUS],
  ['round cut image', image(`${WHOLE}; object-fit: cover; border-radius: ${RADIUS}px`), RADIUS],
  ['2D canvas', `<canvas class="box" width="120" height="120" style="${TURN}"></canvas>`],
  ['WebGL', `<canvas class="box gl" width="120" height="120" style="${TURN}"></canvas>`],
  ['video', video(WHOLE)],
  [
    'clip of larger content',
    `<div class="box clip" style="${TURN}"><div class="fill layer" style="margin: -20px; height: 200px"></div></div>`,
  ],
  [
    'round clip of larger content',
    `<div class="box clip" style="border-radius: ${RADIUS}px; ${TURN}"><div class="fill layer" style="margin: -20px; height: 200px"></div></div>`,
    RADIUS,
  ],
  [
    'mask',
    `<div class="box" style="mask-image: linear-gradient(#000, #000); ${TURN}"><div class="fill layer" style="margin: -20px; height: 200px"></div></div>`,
  ],
  [
    'perspective',
    '<div class="box tile" style="transform: perspective(300px) rotateY(40deg) rotate(10deg)"></div>',
  ],
  [
    'layers that cut each other',
    `<div class="box" style="transform-style: preserve-3d; ${TURN}"><div class="fill side"></div><div class="fill side" style="transform: rotateY(60deg)"></div></div>`,
  ],
  ['tilted clip of larger content', tilted(60)],
  [
    'group',
    `<div class="box fill" style="opacity: 0.99; ${TURN}"><div class="fill layer" style="margin: 10px; height: 50px"></div></div>`,
  ],
];
// Contents that end with the clip of another layer or, on fractions of a pixel, nearly with their own
// one, and holes for a video: both smooth the same edge
const FAINT = [
  ['video between pixels', video('')],
  [
    'scroller',
    `<div class="box scroller" style="${TURN}"><div class="fill" style="height: 400px"></div></div>`,
  ],
  ['round image between pixels', image(`border-radius: ${RADIUS}px`), RADIUS],
  [
    'round cut image between pixels',
    image(`object-fit: cover; border-radius: ${RADIUS}px`),
    RADIUS,
  ],
  ['cut video', video('height: 120px; object-fit: cover')],
  [
    'clip of content that ends with it',
    `<div class="box clip" style="${TURN}"><div class="fill layer" style="height: 60px"></div><div class="fill layer" style="margin-top: -10px; height: 200px"></div></div>`,
  ],
  [
    'round clip of content that ends with it',
    `<div class="box clip" style="border-radius: ${RADIUS}px; ${TURN}"><div class="tile layer" style="height: 120px"></div></div>`,
    RADIUS,
  ],
  [
    'round clip of content that ends with some of its edges',
    `<div class="box clip" style="border-radius: ${RADIUS}px 0 ${RADIUS}px 0; ${TURN}"><div class="tile layer" style="height: 200px"></div></div>`,
    RADIUS,
  ],
  [
    'clip of a scroller that ends with it',
    `<div class="box clip" style="${TURN}"><div class="scroller" style="height: 120px"><div class="fill" style="height: 400px"></div></div></div>`,
  ],
  [
    'mask of content that ends with it',
    `<div class="box" style="mask-image: linear-gradient(#000, #000); ${TURN}"><div class="fill layer" style="height: 120px"></div></div>`,
  ],
];
// Contents that cross a clip by a little, and the shape above whose contents cross the same clip by far
const crossing = (style, inset, more = '') =>
  `<div class="box clip" style="${style}; ${TURN}"><div class="tile layer side" style="inset: ${-inset}px; ${more}"></div></div>`;
const CROSSING = [
  ...[0, 0.5, 1, 1.5].map((px) => [
    `clip crossed by ${px} px`,
    crossing('', px),
    'clip of larger content',
  ]),
  ['clip crossed by zoomed content', crossing('', 0, 'scale: 1.02'), 'clip of larger content'],
  ...[0.5, 1, 1.5].map((px) => [
    `round clip crossed by ${px} px`,
    crossing(`border-radius: ${RADIUS}px`, px),
    'round clip of larger content',
  ]),
  [
    'scroller scrolled by 1 px',
    `<div class="box scroller" data-top="1" style="${TURN}"><div class="fill" style="height: 400px"></div></div>`,
    'scroller',
  ],
  ['tilted clip crossed by 9 px', tilted(9), 'tilted clip of larger content'],
];
const HARD = [
  [
    'between pixels',
    `<div class="box tile" style="${WHOLE}; transform: translate(0.4px, 0.6px)"></div>`,
  ],
  [
    'quarter turn between pixels',
    `<div class="box tile" style="${WHOLE}; transform: translate(0.4px, 0.6px) rotate(90deg)"></div>`,
  ],
  [
    'clip between pixels',
    `<div class="box clip" style="${WHOLE}; transform: translate(0.4px, 0.6px)"><div class="fill layer" style="margin: -20px; height: 200px"></div></div>`,
  ],
  [
    'round clip',
    `<div class="box clip" style="${WHOLE}; border-radius: ${RADIUS}px"><div class="tile layer" style="height: 120px"></div></div>`,
    RADIUS,
  ],
];
const radiusOf = (name) => [...SMOOTH, ...FAINT].find((cell) => cell[0] === name)[2];
const allCells = [
  ...SMOOTH.map(([name, html, radius = 0]) => ({ name, html, radius, edge: 'smooth' })),
  ...FAINT.map(([name, html, radius = 0]) => ({ name, html, radius, edge: 'faint' })),
  ...CROSSING.map(([name, html, like]) => ({
    name,
    html,
    radius: radiusOf(like) ?? 0,
    edge: 'clipped',
    like,
  })),
  ...HARD.map(([name, html, radius = 0]) => ({ name, html, radius, edge: 'hard' })),
].map((cell, i) => ({
  ...cell,
  x: (i % COLUMNS) * CELL,
  y: Math.floor(i / COLUMNS) * CELL,
  size: CELL,
}));
// Many tiles, on a background that would show between them
allCells.push({
  name: 'large layer of many tiles',
  html: '<div class="box tile" style="left: 100px; top: 100px; width: 601px; height: 599px; transform: rotate(7deg)"></div>',
  radius: 0,
  edge: 'smooth',
  x: COLUMNS * CELL,
  y: 0,
  size: BIG,
});

const HEIGHT = Math.max(...allCells.map(({ y, size }) => y + size));

const PAGE = `<!doctype html><title>Layer edges</title>
<style>
  body { margin: 0; background: #fff; overflow: hidden; }
  .cell { position: absolute; }
  /* At several ratios on fractions of a device pixel, where layout rounds layers and clips by themselves */
  .box { position: absolute; left: 41px; top: 43px; width: 120px; height: 120px; will-change: transform; }
  .layer { will-change: transform; }
  .fill { background: rgb(0, 0, 100); }
  .tile { background: linear-gradient(90deg, rgb(0, 0, 100), rgb(0, 0, 160)); }
  .clip { overflow: hidden; }
  .scroller { overflow: auto; scrollbar-width: none; }
  .side { position: absolute; inset: 0; }
</style>
${allCells.map((c) => `<div class="cell" style="left: ${c.x}px; top: ${c.y}px; width: ${c.size}px; height: ${c.size}px">${c.html}</div>`).join('')}
<script>
const fill = (canvas) => {
  const context = canvas.getContext('2d');
  context.fillStyle = 'rgb(0, 0, 100)';
  context.fillRect(0, 0, canvas.width, canvas.height);
  return canvas;
};
const source = document.createElement('canvas');
source.width = 240;
source.height = 120;
const url = fill(source).toDataURL('image/png');
for (const canvas of document.querySelectorAll('canvas:not(.gl)')) fill(canvas);
const gl = document.querySelector('.gl').getContext('webgl', { preserveDrawingBuffer: true });
gl.clearColor(0, 0, 100 / 255, 1);
gl.clear(gl.COLOR_BUFFER_BIT);
for (const scroller of document.querySelectorAll('.scroller')) scroller.scrollTop = scroller.dataset.top ?? 100;
// The corners of each box in its cell
const corners = [...document.querySelectorAll('.box')].map((box) => {
  const style = getComputedStyle(box);
  const [left, top, width, height] = ['left', 'top', 'width', 'height'].map((name) =>
    parseFloat(style[name]),
  );
  const matrix = new DOMMatrix(style.transform);
  const [originX, originY] = style.transformOrigin.split(' ').map(parseFloat);
  return [[0, 0], [width, 0], [width, height], [0, height]].map(([x, y]) => {
    const point = matrix.transformPoint({ x: x - originX, y: y - originY });
    return [left + originX + point.x / point.w, top + originY + point.y / point.w];
  });
});
console.log('RESULT corners=' + JSON.stringify(corners));
const images = [...document.querySelectorAll('img')];
for (const image of images) image.src = url;
const played = [...document.querySelectorAll('video')].map((video) => new Promise((resolve) => {
  video.onended = resolve;
  video.src = '/clip.webm';
  video.play();
}));
Promise.all([...played, ...images.map((image) => image.decode())]).then(() =>
  requestAnimationFrame(() => requestAnimationFrame(() => console.log('RESULT ready=1'))),
);
</script>`;

if (BROWSER === 'webkit') {
  console.log('skip smoothed edges of layers (Playwright has no WebGL in WebKit on Linux)');
} else {
  const browser = await launch({ args: SWIFTSHADER });
  const clip = await recordClip(browser, 1);
  const { url } = await serve((req, res) => {
    if (req.url === '/clip.webm') serveBytes(req, res, clip, 'video/webm');
    else res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
  });
  const stack = await startStack({ token: 'edges-token-0123456789abcdef' });

  /** Loads the page and checks the edges of its cells in a screenshot. */
  async function checkCells(cells, ratio, env = '') {
    const context = await browser.newContext({
      viewport: { width: COLUMNS * CELL + BIG, height: HEIGHT },
      deviceScaleFactor: ratio,
    });
    const page = await context.newPage();
    const results = collect(page);
    await openHost(page, stack.app({ url, compositing: '1', env }));
    const label = ` (ratio ${ratio}${env && `, ${env}`})`;
    check(`page ready${label}`, (await results.wait('ready', 60000)) === '1');
    const corners = JSON.parse(await results.wait('corners'));
    await page.waitForTimeout(1500);
    const origin = await canvasOrigin(page);
    const shot = decodePNG(await shownScreenshot(page));
    await context.close();
    const reaches = new Map();
    for (const cell of cells)
      checkCell(shot, origin, cell, corners[allCells.indexOf(cell)], ratio, label, reaches);
  }

  function checkCell(shot, origin, cell, corners, ratio, label, reaches) {
    const size = cell.size * ratio;
    const [left, top] = [(origin.x + cell.x) * ratio, (origin.y + cell.y) * ratio];
    const missing = (x, y) => 255 - shot.pixel(left + x, top + y)[1];
    const inside = missing(Math.round(size / 2), Math.round(size / 2));
    const covered = (x, y) => missing(x, y) / inside;
    let partial = 0;
    let holes = 0;
    for (let y = 1; y < size - 1; y++) {
      for (let x = 1; x < size - 1; x++) {
        const value = covered(x, y);
        if (value <= 0.03 || value >= 0.97) continue;
        partial++;
        // Inside of the shape and covered more on both sides in one direction: a seam, not an edge
        const beside = [covered(x - 1, y), covered(x + 1, y)];
        const above = [covered(x, y - 1), covered(x, y + 1)];
        if (
          Math.min(...beside, ...above) > 0.03 &&
          Math.max(Math.min(...beside), Math.min(...above)) > value + 0.03
        )
          holes++;
      }
    }
    check(`no seams: ${cell.name}${label}`, holes === 0, `${holes} of ${partial} pixels`);
    for (const [i, side] of ['top', 'right', 'bottom', 'left'].entries()) {
      const ends = [corners[i], corners[(i + 1) % 4]].map((point) => point.map((v) => v * ratio));
      const { fraction, mean, reach } = measureEdge(covered, ends, (cell.radius + 2) * ratio);
      reaches.set(cell.name + side, reach);
      if (cell.like) {
        // Contents and clips are rounded by themselves, so contents may also end before the clip
        const further = reach - reaches.get(cell.like + side);
        check(
          `${cell.edge}: ${cell.name}, ${side} edge${label}`,
          further < 0.1 && further > -1.5,
          `shows ${further.toFixed(2)} pixels further than larger contents`,
        );
        continue;
      }
      const [least, most] = cell.edge === 'faint' ? [0.3, 0.65] : [0.45, 0.65];
      check(
        `${cell.edge}: ${cell.name}, ${side} edge${label}`,
        cell.edge === 'hard' ? fraction === 0 : fraction > 0.6 && mean > least && mean < most,
        `${fraction.toFixed(2)} partly covered pixels per row, by ${mean.toFixed(3)}`,
      );
    }
  }

  /**
   * The pixels covered in part along an edge: how many there are per row (or column) that crosses
   * it, and how much of them is covered on average. That is a half, and somewhat more where the
   * last device pixel of the contents is covered in part itself. And how far the shape reaches on
   * average, in pixels from the first one measured.
   */
  function measureEdge(covered, [from, to], margin) {
    const along = Math.abs(to[0] - from[0]) > Math.abs(to[1] - from[1]) ? 0 : 1;
    const [start, end] = from[along] < to[along] ? [from, to] : [to, from];
    const slope = (end[1 - along] - start[1 - along]) / (end[along] - start[along]);
    let rows = 0;
    let partial = 0;
    let sum = 0;
    let reach = 0;
    for (let a = Math.ceil(start[along] + margin); a < end[along] - margin; a++) {
      const middle = Math.round(start[1 - along] + (a + 0.5 - start[along]) * slope);
      rows++;
      // The engine rounds the place and the size of a layer, by up to three device pixels
      for (let b = middle - 6; b <= middle + 6; b++) {
        const value = along ? covered(b, a) : covered(a, b);
        reach += value;
        if (value <= 0.03 || value >= 0.97) continue;
        partial++;
        sum += value;
      }
    }
    return { fraction: partial / rows, mean: partial ? sum / partial : 0, reach: reach / rows };
  }

  for (const ratio of RATIOS) await checkCells(allCells, ratio);
  // The videos above lie behind holes in the view, here their frames are copied into layers
  await checkCells(
    allCells.filter(({ name }) => name.includes('video')),
    1,
    'BL_VIDEO_OVERLAY=0',
  );
  await browser.close();
}
finish();
