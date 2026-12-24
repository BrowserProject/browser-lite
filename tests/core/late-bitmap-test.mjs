// WebKit copies the bitmap of a WebGL canvas later than transferToImageBitmap() returns, from one
// of the three buffers the canvas draws into in turn. A frame that filled more damage tiles than
// that showed in a tile what a later one drew: the consent dialog of google.com in Safari 26 lay in
// pieces beside its place. The engine's workers here get such a WebGL canvas and the user agent of
// Safari, in any browser: twelve cells on twelve tiles change their colors at once, and each has
// to show its own.
//
//   node tests/core/late-bitmap-test.mjs [engine-dir]
import {
  check,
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

const TILE = 128;
const COLUMNS = 6;
const CELLS = 12;
const color = (cell, step) => [20 + cell * 18, 40 * step, 255 - cell * 18];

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
  Object.defineProperty(navigator, 'userAgent', {
    value: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Safari/605.1.15',
  });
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
  OffscreenCanvasRenderingContext2D.prototype.drawImage = function (image, ...rest) {
    drawImage.call(this, image instanceof LateBitmap ? image.take() : image, ...rest);
  };
  const show = ImageBitmapRenderingContext.prototype.transferFromImageBitmap;
  ImageBitmapRenderingContext.prototype.transferFromImageBitmap = function (image) {
    if (!(image instanceof LateBitmap)) return show.call(this, image);
    // After the task that draws the frame
    this.late = image;
    setTimeout(() => {
      if (this.late === image) show.call(this, transfer.call(image.take()));
    });
  };
}

const { url } = await serve((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack({ token: 'late-bitmap-token-0123456789ab', allowLocal: true });
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 1280, height: 720 } });
let patched = 0;
await tab.route(/\/engine\.js(\?|$)/, async (route) => {
  const response = await route.fetch();
  patched++;
  await route.fulfill({ response, body: `(${copyLate})();\n${await response.text()}` });
});
check('host page starts', await openHost(tab, stack.app({ url })));
check('the engine got the late copies', patched > 0, `${patched} requests`);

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
// The first change asks the host for the tiles, the next ones go into them
await evalPage(tab, 'show(2)');
check(
  'every cell has a tile',
  await waitFor(async () => (await tiles()) >= CELLS),
  `${await tiles()} tiles`,
);
for (const step of [3, 4, 5]) {
  await evalPage(tab, `show(${step})`);
  await tab.waitForTimeout(600);
  const wrong = await wrongCells(step);
  check(`change ${step - 2}: every tile shows its own cell`, !wrong.length, wrong.join(' | '));
}

await browser.close();
finish();
