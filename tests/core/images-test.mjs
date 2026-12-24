// Images drawn small decode small (patch 0054, #270): a 4000 x 3000 JPEG shown at 400 x 300
// decodes at 1/8 in the DCT instead of taking 48 MB at full size, a WebP of the same size at
// 200 x 150 decodes scaled by libwebp (patch 0058, #286), and the pictures match the
// full decoding (BL_IMAGE_SUBSAMPLING=0) at the shown size. Drawn larger later (page zoom, pinch
// zoom) it decodes again and its fine stripes come out sharp; canvas drawImage at full size gets
// every pixel. A progressive JPEG and one with EXIF orientation arrive in slow pieces (partial
// decoding) and show correctly. HTMLImageElement.decode() decodes beside the page: a task the page
// queues after the call runs before the image is decoded, and an image painted while it decodes
// does not hold the page (patch 0255). A large animated GIF keeps its first frame for the
// time the file says, also painted while it decodes.
// tests/fixtures/progressive.jpg: 1600 x 1200, the quadrants and stripes below, saved with Pillow
// (quality 85, progressive).
//
//   node tests/core/images-test.mjs [engine-dir]
import fs from 'node:fs';
import path from 'node:path';
import {
  BROWSER,
  chromiumOnly,
  SWIFTSHADER,
  canvasOrigin,
  check,
  collect,
  finish,
  launch,
  load,
  near,
  openHost,
  pagePixel,
  root,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();

const MB = 2 ** 20;
const RED = [220, 40, 40];
const GREEN = [40, 180, 60];
const BLUE = [40, 60, 200];
const YELLOW = [230, 200, 40];

// Quadrants red, green, blue, yellow; in the top left corner (a quarter wide, an eighth high)
// vertical stripes 4 px black, 4 px white: too fine for a decoding at 1/8, sharp at 1/2
function drawPicture([width, height, stripes, type]) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const fill = (color, x, y, w, h) => {
    context.fillStyle = `rgb(${color})`;
    context.fillRect(x, y, w, h);
  };
  fill('220,40,40', 0, 0, width / 2, height / 2);
  fill('40,180,60', width / 2, 0, width / 2, height / 2);
  fill('40,60,200', 0, height / 2, width / 2, height / 2);
  fill('230,200,40', width / 2, height / 2, width / 2, height / 2);
  if (stripes)
    for (let x = 0; x < width / 4; x += 8) {
      fill('0,0,0', x, 0, 4, height / 8);
      fill('255,255,255', x + 4, 0, 4, height / 8);
    }
  return new Promise((resolve) =>
    canvas.toBlob(
      (blob) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.readAsDataURL(blob);
      },
      type,
      0.9,
    ),
  );
}

// EXIF (APP1) with only the orientation, right after the start of the JPEG
function withOrientation(jpeg, orientation) {
  const tiff = Buffer.from([
    // big endian, first IFD at 8, one entry: orientation, SHORT, 1 value; no next IFD
    0x4d,
    0x4d,
    0,
    42,
    0,
    0,
    0,
    8,
    0,
    1,
    0x01,
    0x12,
    0,
    3,
    0,
    0,
    0,
    1,
    0,
    orientation,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const size = payload.length + 2;
  return Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from([0xff, 0xe1, size >> 8, size & 0xff]),
    payload,
    jpeg.subarray(2),
  ]);
}

// A looping GIF whose frames have one color of the palette each, shown for `seconds`
function animation(width, height, colors, seconds) {
  const word = (n) => [n & 0xff, n >> 8];
  // LZW of one color: each code stands for one pixel more than the code before
  const pixels = () => {
    const [CLEAR, END, WIDTH] = [4, 5, 3];
    const bytes = [];
    let bits = 0;
    let count = 0;
    const emit = (code, size) => {
      bits |= code << count;
      for (count += size; count >= 8; count -= 8, bits >>= 8) bytes.push(bits & 0xff);
    };
    let size = WIDTH;
    emit(CLEAR, size);
    for (let left = width * height, next = END + 1, run = 1; left > 0; run++) {
      run = Math.min(run, left);
      emit(run === 1 ? 1 : END + run - 1, size);
      left -= run;
      if (next === 4095) {
        emit(CLEAR, size);
        [size, next, run] = [WIDTH, END + 1, 0];
      } else if (next++ >= 1 << size) size++;
    }
    emit(END, size);
    if (count) bytes.push(bits & 0xff);
    const blocks = [];
    for (let i = 0; i < bytes.length; i += 255)
      blocks.push(Math.min(255, bytes.length - i), ...bytes.slice(i, i + 255));
    return [2, ...blocks, 0];
  };
  const frame = pixels();
  const frames = colors.flatMap((color) => [
    ...[0x21, 0xf9, 4, 0, ...word(seconds * 100), 0, 0],
    // A palette of four colors of its own, the second is the frame's
    ...[0x2c, 0, 0, 0, 0, ...word(width), ...word(height), 0x81],
    ...[0, 0, 0, ...color, 0, 0, 0, 0, 0, 0],
    ...frame,
  ]);
  return Buffer.from([
    ...Buffer.from('GIF89a'),
    ...[...word(width), ...word(height), 0, 0, 0],
    ...[0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0],
    ...frames,
    0x3b,
  ]);
}

const browser = await launch({ args: SWIFTSHADER });
const maker = await browser.newPage();
const picture = async (width, height, stripes, type = 'image/jpeg') =>
  Buffer.from(await maker.evaluate(drawPicture, [width, height, stripes, type]), 'base64');
const IMAGES = {
  'photo.jpg': await picture(4000, 3000, true),
  // Stored 2000 x 1000, shown turned a quarter clockwise (1000 x 2000)
  'exif.jpg': withOrientation(await picture(2000, 1000, false), 6),
  'photo.webp': await picture(4000, 3000, true, 'image/webp'),
  'animation.gif': animation(4000, 3000, [RED, BLUE], 3),
  'progressive.jpg': fs.readFileSync(path.join(root, 'tests/fixtures/progressive.jpg')),
};
await maker.close();

// The photo at 400 x 300, the progressive image at 200 x 150 (x 420), the turned one 100 x 200
// (x 640), the WebP at 200 x 150 (x 760). canvasRow() draws the photo at full size into a canvas and reports the first stripes;
// decodeTime() draws a fresh copy of the photo small into a canvas (a synchronous decoding).
const PAGE = `<!doctype html><title>Images</title>
<style>body { margin: 0; background: #fff } img { position: absolute; top: 0 }</style>
<img id="photo" src="/photo.jpg" style="left:0;width:400px;height:300px">
<img src="/progressive.jpg" style="left:420px;width:200px;height:150px">
<img src="/exif.jpg" style="left:640px;width:100px">
<img src="/photo.webp" style="left:760px;width:200px;height:150px">
<script>
let pending = document.images.length;
for (const img of document.images)
  img.onload = () => {
    if (!--pending) console.log('RESULT loaded=' + [...document.images].map((i) => i.naturalWidth + 'x' + i.naturalHeight).join(','));
  };
window.canvasRow = () => {
  const img = document.getElementById('photo');
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const context = canvas.getContext('2d');
  context.drawImage(img, 0, 0);
  const data = context.getImageData(0, 10, 64, 1).data;
  const row = [];
  for (let i = 0; i < data.length; i += 4) row.push(data[i]);
  console.log('RESULT canvas=' + row.join(','));
};
window.decodeTime = () => {
  const img = new Image();
  img.onload = () => {
    const context = Object.assign(document.createElement('canvas'), { width: 400, height: 300 }).getContext('2d');
    const start = performance.now();
    context.drawImage(img, 0, 0, 400, 300);
    context.getImageData(0, 0, 1, 1);
    console.log('RESULT decodeMs=' + Math.round(performance.now() - start));
  };
  img.src = '/photo.jpg?fresh';
};
window.decodeCall = async () => {
  const img = new Image();
  img.src = '/photo.jpg?decode';
  await new Promise((resolve) => (img.onload = resolve));
  const start = performance.now();
  const decoded = img.decode();
  await new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = resolve;
    port2.postMessage(0);
  });
  const next = performance.now() - start;
  await decoded;
  console.log('RESULT decodeCall=' + Math.round(next) + '/' + Math.round(performance.now() - start));
};
// Paints a large image again in every frame while it decodes: the longest time the page's next task
// waited (the median of three images), and how long the decode takes
window.paintWhileDecoding = async () => {
  const loaded = async (query) => {
    const img = new Image();
    img.src = '/photo.webp?' + query;
    await new Promise((resolve) => (img.onload = resolve));
    return img;
  };
  const timed = await loaded('timed');
  let start = performance.now();
  await timed.decode();
  const decode = performance.now() - start;
  const waits = [];
  for (let round = 0; round < 3; round++) {
    const img = await loaded('painted' + round);
    img.style.cssText = 'left:0;top:320px;width:4000px;height:3000px;outline:2px solid red';
    document.body.append(img);
    start = performance.now();
    const end = start + 3 * decode + 200;
    let last = start;
    let longest = 0;
    const { port1, port2 } = new MessageChannel();
    const repaint = () => {
      img.style.outlineColor = img.style.outlineColor === 'red' ? 'green' : 'red';
      if (performance.now() < end) requestAnimationFrame(repaint);
    };
    repaint();
    await new Promise((resolve) => {
      port1.onmessage = () => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
        if (now < end) port2.postMessage(0);
        else resolve();
      };
      port2.postMessage(0);
    });
    img.remove();
    waits.push(longest);
  }
  const longest = waits.sort((a, b) => a - b)[1];
  console.log('RESULT paintWhileDecoding=' + Math.round(longest) + '/' + Math.round(decode));
};
// The animation, first also while decode() works on its first frame
window.animate = async (decodes) => {
  document.getElementById('animation')?.remove();
  const img = Object.assign(new Image(), { id: 'animation', src: '/animation.gif?' + decodes });
  await new Promise((resolve) => (img.onload = resolve));
  img.style.cssText = 'left:0;top:320px;width:400px;height:300px';
  if (decodes) void img.decode();
  document.body.append(img);
  console.log('RESULT animate' + decodes + '=1');
};
</script>`;

// The JPEGs of exif and progressive arrive in four pieces 250 ms apart
const { url: siteURL } = await serve((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1);
  if (name === 'blank') {
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html><title>blank</title><script>console.log("RESULT blank=1")</script>');
    return;
  }
  const image = IMAGES[name];
  if (!image) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
    return;
  }
  const type = `image/${path.extname(name).slice(1).replace('jpg', 'jpeg')}`;
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  if (!/^(exif|progressive)/.test(name)) {
    res.end(image);
    return;
  }
  const piece = Math.ceil(image.length / 4);
  let offset = 0;
  const next = () => {
    res.write(image.subarray(offset, offset + piece));
    offset += piece;
    if (offset < image.length) setTimeout(next, 250);
    else res.end();
  };
  next();
});

const stack = await startStack({ token: 'images-token-0123456789abcdef' });

// Where the colors of the three pictures are, at zoom 1
const SPOTS = [
  [300, 75, GREEN],
  [100, 225, BLUE],
  [300, 225, YELLOW],
  [150, 50, RED],
  [470, 110, BLUE],
  [570, 40, GREEN],
  [665, 50, BLUE],
  [715, 50, RED],
  [665, 150, YELLOW],
  [715, 150, GREEN],
  [790, 60, RED],
  [910, 40, GREEN],
  [810, 110, BLUE],
  [910, 110, YELLOW],
];
// Rows of the pictures compared between both runs: [y, from x, to x]
const ROWS = [
  [75, 0, 400],
  [150, 0, 400],
  [225, 0, 400],
  [40, 420, 620],
  [110, 420, 620],
  [50, 640, 740],
  [100, 640, 740],
  [150, 640, 740],
  [40, 760, 960],
  [110, 760, 960],
];
const luma = ([r, g, b]) => 0.3 * r + 0.59 * g + 0.11 * b;
// Contrast of the stripes: spread of the brightness along a row
const contrast = (row) => {
  const values = row.map(luma);
  return Math.round(Math.max(...values) - Math.min(...values));
};

// One engine with env; returns what the comparison needs
async function run(env) {
  const context = await browser.newContext({
    viewport: { width: 1000, height: 700 },
    hasTouch: true,
  });
  const page = await context.newPage();
  const results = collect(page);
  const label = env || 'default';
  const started = await openHost(
    page,
    stack.app({ url: `${siteURL}blank`, ...(env ? { env } : {}) }),
  );
  check(`${label}: host page starts`, started && (await results.wait('blank')) === '1');
  const used = () => page.evaluate(() => window.blTest.browser.debug.memoryUsed());
  const before = await used();

  await load(page, siteURL);
  const loaded = await results.wait('loaded');
  const shown = await waitFor(async () => {
    for (const [x, y, color] of SPOTS)
      if (!near(await pagePixel(page, x, y), color, 30)) return false;
    return true;
  }, 30000);
  const missing = [];
  for (const [x, y, color] of SPOTS) {
    const pixel = await pagePixel(page, x, y);
    if (!near(pixel, color, 30)) missing.push(`${x},${y}: ${pixel} instead of ${color}`);
  }
  check(
    `${label}: the pictures show right (quadrants, EXIF orientation, progressive in pieces, WebP)`,
    loaded === '4000x3000,1600x1200,1000x2000,4000x3000' && shown,
    `${loaded} ${missing.join('; ')}`,
  );
  await page.waitForTimeout(500);
  const memory = (await used()) - before;
  const rows = [];
  for (const [y, from, to] of ROWS)
    rows.push((await page.evaluate((y) => window.blTest.pageRow(y), y)).slice(from, to));

  const value = async (key, source) => {
    await page.evaluate((source) => window.blTest.eval(source), source);
    return results.wait(key, 30000);
  };
  const decodeMs = Number(await value('decodeMs', 'decodeTime()'));
  return { page, context, results, memory, rows, decodeMs, value };
}

// 1) Default: decoded small
const small = await run('');
const { page } = small;
check(
  'the photos shown at 400 x 300 (JPEG) and 200 x 150 (WebP) take little memory',
  small.memory < 16 * MB,
  `${(small.memory / MB).toFixed(1)} MB more than the blank page`,
);

const decodeCall = await small.value('decodeCall', 'void decodeCall()');
const [nextTask, decoded] = decodeCall.split('/').map(Number);
check(
  'decode() leaves the page free while the image decodes',
  nextTask < decoded / 2,
  `the next task ran after ${nextTask} ms, the image was decoded after ${decoded} ms`,
);

// Without layers a paint decodes itself: no WebGL in Playwright's WebKit and without a display
const composites =
  BROWSER !== 'webkit' &&
  (await page.evaluate(() => !!new OffscreenCanvas(1, 1).getContext('webgl2')));
if (composites) {
  const painted = await small.value('paintWhileDecoding', 'void paintWhileDecoding()');
  const [longestWait, decodeTime] = painted.split('/').map(Number);
  check(
    'painting an image does not wait for its decode',
    longestWait < 0.7 * decodeTime,
    `a task waited ${longestWait} ms at most, the decode takes ${decodeTime} ms`,
  );
} else console.log('skip painting while an image decodes (no WebGL)');

const frameShown = (color) =>
  waitFor(async () => near(await pagePixel(page, 200, 470), color, 30), 5000);
for (const decodes of [true, false]) {
  await small.value(`animate${decodes}`, `void animate(${decodes})`);
  const start = Date.now();
  const firstFrame = await frameShown(RED);
  await page.waitForTimeout(Math.max(0, 1500 - (Date.now() - start)));
  const pixel = await pagePixel(page, 200, 470);
  check(
    `the first frame of an animation stays for its time${decodes ? ', painted while it decodes' : ''}`,
    firstFrame && near(pixel, RED, 30) && (await frameShown(BLUE)),
    `after 1.5 of 3 s: ${pixel}`,
  );
}

// 2) Touchpad pinch to 4 at the top left corner: the compositor scales the tiles of the photo
// decoded at 1/8 (gray stripes), then the engine paints them again at the new scale and decodes
// the photo at 1/2 (sharp stripes)
const stripesRow = async (y) =>
  (await page.evaluate((y) => window.blTest.pageRow(y), y)).slice(8, 360);
// The pinch gesture comes from CDP
if (chromiumOnly('pinch zoom 4 decodes the photo again (CDP pinch gesture)')) {
  const smallSpread = contrast(await stripesRow(20));
  const cdp = await small.context.newCDPSession(page);
  const origin = await canvasOrigin(page);
  await cdp.send('Input.synthesizePinchGesture', {
    x: origin.x + 1,
    y: origin.y + 1,
    scaleFactor: 4,
    relativeSpeed: 3000,
    gestureSourceType: 'mouse',
  });
  let pinched = 0;
  const pinchSharp = await waitFor(async () => {
    pinched = contrast(await stripesRow(60));
    return pinched > 120;
  }, 20000);
  check(
    'pinch zoom 4 decodes the photo again: sharp stripes',
    smallSpread < 80 && pinchSharp,
    `brightness spread ${smallSpread} at 400 x 300, ${pinched} after the pinch`,
  );
}

// 3) The page again (scale 1, decoded at 1/8), then page zoom 4: the photo is 1600 x 1200
small.results.delete('loaded');
await load(page, siteURL);
await small.results.wait('loaded');
await waitFor(async () => near(await pagePixel(page, 300, 225), YELLOW, 30), 20000);
await page.evaluate(() => window.blTest.view().setZoom(4));
let zoomed = 0;
const sharp = await waitFor(async () => {
  zoomed = contrast(await stripesRow(60));
  return zoomed > 120;
}, 20000);
check('page zoom 4 decodes the photo again: sharp stripes', sharp, `brightness spread ${zoomed}`);

// 4) canvas drawImage at full size: the stripes of 4 px at full resolution
const canvasRow = (await small.value('canvas', 'canvasRow()'))?.split(',').map(Number) ?? [];
const stripesExact =
  canvasRow.length === 64 &&
  canvasRow.every((v, x) =>
    x % 8 === 0 || x % 8 === 3 || x % 8 === 4 || x % 8 === 7 ? true : x % 8 < 4 ? v < 60 : v > 195,
  );
check('canvas drawImage at full size gets every pixel', stripesExact, canvasRow.join(','));
await small.context.close();

// 5) Reference: every image decoded at full size
const full = await run('BL_IMAGE_SUBSAMPLING=0');
await full.context.close();
check(
  'decoded at full size the same photos take about 96 MB more',
  full.memory > 80 * MB,
  `${(full.memory / MB).toFixed(1)} MB more than the blank page`,
);
// Mean difference per channel of the shown pictures
let sum = 0;
let count = 0;
small.rows.forEach((row, i) =>
  row.forEach((pixel, x) => {
    for (let c = 0; c < 3; c++) sum += Math.abs(pixel[c] - full.rows[i][x][c]);
    count += 3;
  }),
);
const difference = sum / count;
check(
  'the pictures look like the full decoding at the shown size',
  difference < 6,
  `mean difference ${difference.toFixed(2)} per channel over ${count / 3} pixels`,
);
console.log(
  `   decoding into a 400 x 300 canvas: ${small.decodeMs} ms small, ${full.decodeMs} ms at full size`,
);

await browser.close();
finish();
