// WebKit copies the bitmap of a WebGL canvas later than transferToImageBitmap() returns, from one
// of the three buffers the canvas draws into in turn. A frame that filled more damage tiles than
// that showed in a tile what a later one drew: the consent dialog of google.com in Safari 26 lay in
// pieces beside its place. The engine's workers here get such a WebGL canvas, and the engine takes
// any browser for Safari: twelve cells on twelve tiles change their colors at once, and each has
// to show its own. Whole frames are not read one by one, so four views as large as a tile change
// with them: none may show another view or a tile.
//
//   node tests/core/late-bitmap-test.mjs [engine-dir]
import {
  check,
  engineForSafari,
  evalPage,
  finish,
  launch,
  near,
  openHost,
  screenPixel,
  serve,
  shownPixel,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();

const TILE = 128;
const COLUMNS = 6;
const CELLS = 12;
const VIEWS = 4;
const color = (cell, step) => [20 + cell * 18, 40 * step, 255 - cell * 18];

const viewColor = (view, step) => [40 * step, 60 * view, 200 - 60 * view];

const PAGE = `<!doctype html><title>Cells</title>
<style>body { margin: 0; } i { position: absolute; width: ${TILE}px; height: ${TILE}px; }</style>
<body><script>
const cells = Array.from({ length: ${CELLS} }, (_, cell) => {
  const element = document.body.appendChild(document.createElement('i'));
  element.style.left = cell % ${COLUMNS} * ${TILE} + 'px';
  element.style.top = Math.floor(cell / ${COLUMNS}) * ${TILE} + 'px';
  return element;
});
const color = ${color};
window.show = (step) => cells.forEach((element, cell) => {
  element.style.background = 'rgb(' + color(cell, step) + ')';
});
show(1);
</script>`;

// In the engine's workers before the engine: a WebGL canvas that copies late
function copyLate() {
  if (typeof WorkerGlobalScope === 'undefined' || typeof OffscreenCanvas === 'undefined') return;
  const BUFFERS = 3;
  const webGL = new WeakMap();
  const getContext = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function (type, ...rest) {
    const context = getContext.call(this, type, ...rest);
    if (context && type === 'webgl2') webGL.set(this, { buffers: [], next: 0 });
    return context;
  };
  const transfer = OffscreenCanvas.prototype.transferToImageBitmap;
  const plainCanvas = (width, height) => {
    const canvas = new OffscreenCanvas(width, height);
    getContext.call(canvas, '2d');
    return canvas;
  };
  const drawImage = OffscreenCanvasRenderingContext2D.prototype.drawImage;
  // The bitmaps the canvases show that are not copied yet
  const shown = new WeakMap();
  const copy = (from, to) => {
    const context = getContext.call(to, '2d');
    context.globalCompositeOperation = 'copy';
    drawImage.call(context, from, 0, 0);
  };
  class LateBitmap {
    constructor(buffer) {
      this.buffer = buffer;
      this.width = buffer.width;
      this.height = buffer.height;
    }
    // What the buffer holds now
    take() {
      if (!this.copied) {
        this.copied = plainCanvas(this.width, this.height);
        copy(this.buffer, this.copied);
      }
      return this.copied;
    }
    close() {}
  }
  OffscreenCanvas.prototype.transferToImageBitmap = function () {
    const image = transfer.call(this);
    const ring = webGL.get(this);
    if (!ring) return image;
    const slot = ring.next++ % BUFFERS;
    let buffer = ring.buffers[slot];
    // Another size: new buffers
    if (buffer?.width !== image.width || buffer?.height !== image.height)
      buffer = ring.buffers[slot] = plainCanvas(image.width, image.height);
    copy(image, buffer);
    image.close();
    return new LateBitmap(buffer);
  };
  // A bitmap drawn into a 2D canvas is copied late too, unless a pixel of the canvas is read
  const draws = new WeakMap();
  const drawNow = (context) => {
    for (const draw of draws.get(context) ?? []) draw();
    draws.delete(context);
  };
  OffscreenCanvasRenderingContext2D.prototype.drawImage = function (image, ...rest) {
    const late = image instanceof LateBitmap ? image : shown.get(image);
    if (!late) return drawImage.call(this, image, ...rest);
    if (!draws.has(this)) draws.set(this, []);
    draws.get(this).push(() => drawImage.call(this, late.take(), ...rest));
    setTimeout(drawNow, 100, this);
  };
  const { getImageData } = OffscreenCanvasRenderingContext2D.prototype;
  OffscreenCanvasRenderingContext2D.prototype.getImageData = function (...args) {
    drawNow(this);
    return getImageData.apply(this, args);
  };
  const show = ImageBitmapRenderingContext.prototype.transferFromImageBitmap;
  ImageBitmapRenderingContext.prototype.transferFromImageBitmap = function (image) {
    if (!(image instanceof LateBitmap)) return show.call(this, image);
    // Later than the frames of the other views
    shown.set(this.canvas, image);
    setTimeout(() => {
      if (shown.get(this.canvas) === image) shown.delete(this.canvas);
      show.call(this, transfer.call(image.take()));
    }, 100);
  };
}

const { url } = await serve((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack({
  token: 'late-bitmap-token-0123456789ab',
  allowLocal: true,
  engine: engineForSafari(copyLate),
});
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 1280, height: 720 } });
check('host page starts', await openHost(tab, stack.app({ url })));

const center = (cell) => [
  (cell % COLUMNS) * TILE + TILE / 2,
  Math.floor(cell / COLUMNS) * TILE + TILE / 2,
];
const wrongCells = async (step) => {
  const wrong = [];
  for (let cell = 0; cell < CELLS; cell++) {
    const pixel = await shownPixel(tab, ...center(cell));
    if (!near(pixel, color(cell, step), 6)) wrong.push(`${cell}: ${pixel}`);
  }
  return wrong;
};
const tiles = () => tab.evaluate(() => document.querySelectorAll('[data-bl-tiles] canvas').length);

check('the page shows', await waitFor(async () => !(await wrongCells(1)).length));
// A change asks the host for the tiles, the next ones go into them
let change = 0;
check(
  'every cell has a tile',
  await waitFor(
    async () => {
      await evalPage(tab, `show(${1 + (++change % 2)})`);
      return (await tiles()) >= CELLS;
    },
    20000,
    500,
  ),
  `${await tiles()} tiles`,
);
for (const step of [3, 4, 5]) {
  await evalPage(tab, `show(${step})`);
  await tab.waitForTimeout(600);
  const wrong = await wrongCells(step);
  check(`change ${step - 2}: every tile shows its own cell`, !wrong.length, wrong.join(' | '));
}

// Views of the size the tiles are drawn in
const viewPlace = (view) => [900, 50 + view * (TILE + 20)];
await tab.evaluate(
  ([places, size]) => {
    window.blTestViews = places.map(([left, top]) => {
      const container = document.body.appendChild(document.createElement('div'));
      container.style.cssText = `position:fixed;left:${left}px;top:${top}px;width:${size}px;height:${size}px`;
      return window.blTest.browser.createView({
        container,
        url: 'data:text/html,<body style="margin:0;background:rgb(1,2,3)">',
      });
    });
  },
  [Array.from({ length: VIEWS }, (_, view) => viewPlace(view)), TILE],
);
const wrongViews = async (colorOf) => {
  const wrong = [];
  for (let view = 0; view < VIEWS; view++) {
    const [x, y] = viewPlace(view);
    const { r, g, b } = await screenPixel(tab, x + TILE / 2, y + TILE / 2);
    if (!near([r, g, b], colorOf(view), 6)) wrong.push(`view ${view}: ${[r, g, b]}`);
  }
  return wrong;
};
// A screenshot in Firefox takes 10 to 30 s while the canvases of new views come
await tab.waitForTimeout(3000);
const viewsShow = await waitFor(async () => !(await wrongViews(() => [1, 2, 3])).length, 30000);
check('the small views show', viewsShow, (await wrongViews(() => [1, 2, 3])).join(' | '));
for (const step of [2, 3, 4]) {
  await tab.evaluate(
    ([colors, step]) => {
      const { debug } = window.blTest.browser;
      window.blTest.eval(`show(${step})`);
      for (const [index, view] of window.blTestViews.entries())
        debug.eval(view, `document.body.style.background = 'rgb(${colors[index]})'`);
    },
    [Array.from({ length: VIEWS }, (_, view) => viewColor(view, step)), step],
  );
  await tab.waitForTimeout(800);
  const wrong = [
    ...(await wrongViews((view) => viewColor(view, step))),
    ...(await wrongCells(step)),
  ];
  check(`change ${step - 1} with views: each shows its own`, !wrong.length, wrong.join(' | '));
}

await browser.close();
finish();
