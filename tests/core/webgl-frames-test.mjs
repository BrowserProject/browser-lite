// Finished frames of WebGL canvases on both ways to the compositor (BL_WEBGL_FRAMES): read back with
// readPixels and as bitmaps of the host browser. The same pictures on both: orientation, alpha,
// premultipliedAlpha, antialiasing, preserveDrawingBuffer, canvases of different and changing sizes on
// the shared host context, the GL state of the page between frames, reads of the canvas, captureStream,
// a hidden view, a lost WebGL and a lost compositor. Without the option WebGL on the CPU reads. A bitmap
// always has the size of its frame, also with several canvases, another view and the page after it.
// Without WebGL (Playwright's WebKit) there is nothing to check.
//
//   node tests/core/webgl-frames-test.mjs [engine-dir]
import {
  BROWSER,
  SWIFTSHADER,
  check,
  collect,
  finish,
  launch,
  openHost,
  selectView,
  serve,
  startStack,
  timeLimit,
  workersHaveWebGL,
} from '../lib/index.mjs';

timeLimit();

// The page's background, under what is transparent
const BACKGROUND = [0, 100, 200];
const PAGE = `<!doctype html><title>WebGL frames</title><style>
body { margin: 0; background: rgb(${BACKGROUND}); } canvas, video { position: absolute; }</style><body><script>
const result = (key, value) => console.log('RESULT ' + key + '=' + value);
const frame = () => new Promise(requestAnimationFrame);
function canvas(version, x, y, width, height, attributes) {
  const element = document.createElement('canvas');
  element.width = width;
  element.height = height;
  element.style.left = x + 'px';
  element.style.top = y + 'px';
  document.body.append(element);
  return element.getContext(version === 2 ? 'webgl2' : 'webgl', attributes);
}
function fill(gl, x, y, width, height, color) {
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(x, y, width, height);
  gl.clearColor(...color);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.disable(gl.SCISSOR_TEST);
}
// Red bottom left, green bottom right, blue top left, white top right
function corners(gl) {
  const w = gl.canvas.width / 2, h = gl.canvas.height / 2;
  fill(gl, 0, 0, w, h, [1, 0, 0, 1]);
  fill(gl, w, 0, w, h, [0, 1, 0, 1]);
  fill(gl, 0, h, w, h, [0, 0, 1, 1]);
  fill(gl, w, h, w, h, [1, 1, 1, 1]);
}
function program(gl, vertex, fragment) {
  const p = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(p, shader);
  }
  gl.bindAttribLocation(p, 0, 'p');
  gl.linkProgram(p);
  return p;
}

// State a page sets once and relies on in every frame
const NAMES = ['CURRENT_PROGRAM', 'ARRAY_BUFFER_BINDING', 'TEXTURE_BINDING_2D', 'ACTIVE_TEXTURE', 'VIEWPORT', 'SCISSOR_BOX',
  'SCISSOR_TEST', 'BLEND', 'CULL_FACE', 'DEPTH_TEST', 'STENCIL_TEST', 'DITHER', 'SAMPLE_COVERAGE', 'SAMPLE_ALPHA_TO_COVERAGE',
  'COLOR_WRITEMASK', 'FRAMEBUFFER_BINDING', 'BLEND_SRC_RGB', 'FRONT_FACE', 'DEPTH_WRITEMASK', 'COLOR_CLEAR_VALUE'];
const state = (gl) => NAMES.map((name) => { const v = gl.getParameter(gl[name]); return v && v.length !== undefined ? Array.from(v).join('.') : v; });
async function keepsState(version, x, y) {
  const gl = canvas(version, x, y, 40, 40, { antialias: version === 2 });
  const p = program(gl, 'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }',
    'precision mediump float; uniform sampler2D s; uniform vec4 c; void main() { gl_FragColor = texture2D(s, vec2(0.5)) * c; }');
  gl.useProgram(p);
  gl.uniform1i(gl.getUniformLocation(p, 's'), 3);
  // Bound once for all frames, in WebGL 1 with the extension
  const arrays = version === 2 ? null : gl.getExtension('OES_vertex_array_object');
  if (arrays) arrays.bindVertexArrayOES(arrays.createVertexArrayOES());
  else gl.bindVertexArray(gl.createVertexArray());
  const array = () => gl.getParameter(arrays ? arrays.VERTEX_ARRAY_BINDING_OES : gl.VERTEX_ARRAY_BINDING), bound = array();
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  // Clockwise: gone if the state did not keep frontFace
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 3, 3, -1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 128, 0, 255]));
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.enable(gl.CULL_FACE);
  gl.frontFace(gl.CW);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ZERO);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(0, 0, 40, 20);
  gl.viewport(0, 0, 40, 30);
  gl.colorMask(true, true, false, true);
  gl.sampleCoverage(1, false);
  gl.enable(gl.SAMPLE_COVERAGE);
  gl.clearColor(0, 0, 0, 0);
  const extra = gl.createFramebuffer();
  if (version === 2) gl.bindFramebuffer(gl.READ_FRAMEBUFFER, extra);
  const before = state(gl), location = gl.getUniformLocation(p, 'c');
  for (let i = 0; i < 8; i++) {
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniform4f(location, i / 7, 1, 1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    await frame();
  }
  const after = state(gl);
  const changed = NAMES.filter((name, i) => before[i] !== after[i]);
  if (version === 2 && gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) !== extra) changed.push('READ_FRAMEBUFFER');
  if (!bound || array() !== bound) changed.push('VERTEX_ARRAY');
  result('state', changed.join('+') || 'error' + gl.getError());
}

// Reads of a canvas: in the task that drew it, after it was shown (empty without preserveDrawingBuffer)
async function reads(version, x, y) {
  const gl = canvas(version, x, y, 40, 40);
  const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const read = () => { probe.clearRect(0, 0, 40, 40); probe.drawImage(gl.canvas, 0, 0); return [[5, 5], [35, 5], [5, 35], [35, 35]].map(([a, b]) => Array.from(probe.getImageData(a, b, 1, 1).data).join('.')).join('/'); };
  await frame();
  corners(gl);
  const drawn = read(), url = gl.canvas.toDataURL();
  const image = new Image();
  image.src = url;
  await image.decode();
  probe.clearRect(0, 0, 40, 40);
  probe.drawImage(image, 0, 0);
  const encoded = Array.from(probe.getImageData(5, 35, 1, 1).data).join('.');
  await frame();
  await frame();
  const shown = read();
  await frame();
  result('reads', [drawn, encoded, shown, gl.getError()].join('|'));
}

async function stream(version, x, y) {
  const gl = canvas(version, x, y, 40, 40, { preserveDrawingBuffer: true });
  const video = document.createElement('video');
  video.muted = true;
  video.style.cssText = 'left:' + x + 'px;top:' + (y + 50) + 'px;width:40px;height:40px';
  document.body.append(video);
  video.srcObject = gl.canvas.captureStream(20);
  const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  let pixel = '';
  video.play().catch((error) => result('play', String(error).replace(/\\s+/g, '_')));
  for (let i = 0; i < 200; i++) {
    corners(gl);
    await frame();
    if (video.videoWidth) {
      probe.drawImage(video, 0, 0);
      pixel = Array.from(probe.getImageData(5, 35, 1, 1).data).join('.');
      if (pixel.startsWith('2')) break;
    }
  }
  result('stream', pixel || 'none-' + video.readyState + '-' + video.videoWidth);
}

// WebKit keeps 16 contexts per page alive: a page per version
async function run(version) {
  corners(canvas(version, 0, 0, 40, 40));
  corners(canvas(version, 50, 0, 40, 40, { antialias: false }));
  corners(canvas(version, 100, 0, 40, 40, { preserveDrawingBuffer: true, antialias: false }));
  fill(canvas(version, 150, 0, 40, 40), 0, 0, 40, 40, [0.5, 0, 0, 0.5]);
  fill(canvas(version, 200, 0, 40, 40, { premultipliedAlpha: false }), 0, 0, 40, 40, [1, 0, 0, 0.5]);
  fill(canvas(version, 250, 0, 40, 40, { alpha: false }), 0, 0, 40, 40, [0, 1, 0, 0]);
  const kept = [false, true].map((antialias) => canvas(version, antialias ? 350 : 300, 0, 40, 40, { preserveDrawingBuffer: true, antialias }));
  const cleared = canvas(version, 400, 0, 40, 40);
  for (const gl of [...kept, cleared]) fill(gl, 0, 0, 20, 40, [1, 0, 0, 1]);
  await frame();
  await frame();
  for (const gl of [...kept, cleared]) fill(gl, 20, 0, 20, 40, [0, 0, 1, 1]);
  await keepsState(version, 450, 0);
  await reads(version, 500, 0);
  // Different sizes in every frame, one grows
  const grows = canvas(version, 0, 50, 30, 30);
  const moving = [canvas(version, 100, 50, 200, 140), canvas(version, 310, 50, 40, 100), grows];
  await frame();
  grows.canvas.width = 80;
  grows.canvas.height = 60;
  grows.viewport(0, 0, 80, 60);
  const loop = () => {
    for (const gl of moving) if (!gl.isContextLost()) corners(gl);
    requestAnimationFrame(loop);
  };
  for (const gl of moving) gl.canvas.addEventListener('webglcontextlost', (event) => event.preventDefault());
  loop();
  await stream(version, 550, 0);
  for (let i = 0; i < 5; i++) await frame();
  result('done', 1);
}
// One canvas that shows its corners in every frame
function single(version, width, height) {
  const gl = canvas(version, 0, 0, width, height);
  const loop = () => {
    corners(gl);
    requestAnimationFrame(loop);
  };
  loop();
  result('done', width + 'x' + height);
}
const [version, width, height] = location.search.slice(1).split(',').map(Number);
if (width) single(version, width, height);
else run(version).catch((error) => result('done', String(error.stack).replace(/\\s+/g, '_')));
</script>`;

const { url: siteURL } = await serve((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack({ token: 'webgl-frames-token-0123456789' });
const browser = await launch({ args: SWIFTSHADER });

if (!(await workersHaveWebGL(browser))) {
  console.log(`skip webgl-frames (no WebGL in the workers of ${BROWSER})`);
  await browser.close();
  finish();
}
// Only Chromium's bitmaps of a WebGL canvas stay on the GPU
const HAS_BITMAPS = BROWSER === 'chromium';

// How the engine's workers moved frames: bitmaps put into a texture, pixels read back (of frames
// larger than a pixel) and parts of a larger bitmap put into a texture, which leaves the GPU. The
// first call installs the counters.
function countFrames() {
  if (typeof WebGL2RenderingContext === 'undefined') return [0, 0, 0];
  if (!self.blFrameCounts) {
    self.blFrameCounts = [0, 0, 0];
    for (const { prototype } of [WebGLRenderingContext, WebGL2RenderingContext]) {
      const { texSubImage2D, readPixels } = prototype;
      prototype.texSubImage2D = function (...args) {
        const bitmap = args.at(-1);
        if (bitmap instanceof ImageBitmap) {
          self.blFrameCounts[0]++;
          if (args.length > 7 && (args[4] !== bitmap.width || args[5] !== bitmap.height))
            self.blFrameCounts[2]++;
        }
        return texSubImage2D.apply(this, args);
      };
      prototype.readPixels = function (...args) {
        if (args[2] > 1) self.blFrameCounts[1]++;
        return readPixels.apply(this, args);
      };
    }
  }
  return self.blFrameCounts;
}
async function frameCounts(page) {
  const counts = await Promise.all(
    page
      .workers()
      .map((worker) =>
        Promise.race([
          worker.evaluate(countFrames).catch(() => [0, 0, 0]),
          new Promise((resolve) => setTimeout(() => resolve([0, 0, 0]), 3000)),
        ]),
      ),
  );
  return counts.reduce((sum, count) => sum.map((value, i) => value + count[i]), [0, 0, 0]);
}

const isNear = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 3);
const CORNERS = { bl: [255, 0, 0], br: [0, 255, 0], tl: [0, 0, 255], tr: [255, 255, 255] };
/** Waits until every point [x, y, color] of the page has its color; the ones that do not. */
async function wrongPoints(page, points) {
  let wrong = [];
  for (const end = Date.now() + 15000; Date.now() < end; await page.waitForTimeout(250)) {
    // One snapshot per row
    const pixels = await page.evaluate((points) => {
      const rows = new Map();
      return points.map(([x, y]) => {
        if (!rows.has(y)) rows.set(y, window.blTest.pageRow(y));
        return rows.get(y)[x] ?? [0, 0, 0];
      });
    }, points);
    wrong = points
      .map(([x, y, color], i) =>
        isNear(pixels[i], color) ? '' : `${x},${y}: ${pixels[i]} instead of ${color}`,
      )
      .filter(Boolean);
    if (!wrong.length) break;
  }
  return wrong;
}
const cornerPoints = (x, y, width, height) => [
  [x + 4, y + height - 4, CORNERS.bl],
  [x + width - 4, y + height - 4, CORNERS.br],
  [x + 4, y + 4, CORNERS.tl],
  [x + width - 4, y + 4, CORNERS.tr],
];
const solid = (x, y, color) => [[x + 20, y + 20, color]];
const HALF_RED = [128, 50, 100];

const movingPoints = [
  ...cornerPoints(100, 50, 200, 140),
  ...cornerPoints(310, 50, 40, 100),
  ...cornerPoints(0, 50, 80, 60),
];

async function testWay(way, version) {
  const context = await browser.newContext({ viewport: { width: 800, height: 500 } });
  const page = await context.newPage();
  const results = collect(page);
  const result = (key) => results.wait(key);
  const env = way ? `BL_WEBGL_FRAMES=${way}` : '';
  await openHost(page, stack.app({ url: `${siteURL}?${version}`, env }));
  const name = `${way || 'auto'}, WebGL ${version}`;
  const expect = async (what, points) => {
    const wrong = await wrongPoints(page, points);
    check(`${name}: ${what}`, !wrong.length, wrong.join('; '));
  };
  const done = await result('done');
  check(`${name}: the page ran`, done === '1', done);
  if (way) {
    await expect('upright', cornerPoints(0, 0, 40, 40));
    await expect('without antialiasing', cornerPoints(50, 0, 40, 40));
    await expect('with preserveDrawingBuffer', cornerPoints(100, 0, 40, 40));
    await expect('premultiplied alpha', solid(150, 0, HALF_RED));
    await expect('alpha that is not premultiplied', solid(200, 0, HALF_RED));
    await expect('alpha: false is opaque', solid(250, 0, [0, 255, 0]));
    const halves = (x, left) => [
      [x + 10, 20, left],
      [x + 30, 20, [0, 0, 255]],
    ];
    await expect('a frame adds to the preserved one', [
      ...halves(300, [255, 0, 0]),
      ...halves(350, [255, 0, 0]),
    ]);
    await expect('a frame starts empty else', halves(400, BACKGROUND));
    await expect('drawn with the state of the first frame', [
      [470, 35, [255, 128, 0]],
      [470, 5, BACKGROUND],
    ]);
    const state = await result('state');
    check(`${name}: the page's state stays`, state === 'error0', state);
    const reads = await result('reads');
    const drawn = '0.0.255.255/255.255.255.255/255.0.0.255/0.255.0.255';
    const empty = Array(4).fill('0.0.0.0').join('/');
    check(`${name}: drawImage and toDataURL`, reads === `${drawn}|255.0.0.255|${empty}|0`, reads);
    await expect('canvases of different sizes', cornerPoints(100, 50, 200, 140));
    await expect('a narrow one among them', cornerPoints(310, 50, 40, 100));
    await expect('a canvas that grew', cornerPoints(0, 50, 80, 60));
    const stream = (await result('stream')).split('.').map(Number);
    check(
      `${name}: captureStream`,
      stream[0] > 200 && stream[1] < 60 && stream[2] < 60,
      stream.join('.'),
    );
  }

  // On a loaded machine a worker answers late: until a frame is counted
  await frameCounts(page);
  let [bitmaps, reads, parts] = [0, 0, 0];
  for (const end = Date.now() + 20000; !bitmaps && !reads && Date.now() < end; ) {
    await page.waitForTimeout(1500);
    [bitmaps, reads, parts] = await frameCounts(page);
  }
  // Three animated canvases of different sizes share the canvas behind them, whose size one of them has
  const asBitmaps = way === 'bitmap' && HAS_BITMAPS;
  check(
    `${name}: frames come ${asBitmaps ? 'as bitmaps or, of other sizes,' : ''} through readPixels`,
    reads > 0 && bitmaps > 0 === asBitmaps,
    `${bitmaps} bitmaps, ${reads} reads`,
  );
  check(`${name}: no part of a larger bitmap`, !parts, `${parts} parts`);

  if (way) {
    // Firefox draws WebGL on the CPU here and takes over 1 GB more for the second view
    if (BROWSER !== 'firefox') {
      await page.evaluate(() => window.blTest.open('about:blank'));
      await page.waitForTimeout(1500);
      await selectView(page, 0);
      await expect('shown again after another view', movingPoints);
    }

    // New host contexts for the page
    await page.evaluate(() => window.blTest.browser.debug.gpu('lose-webgl'));
    await page.waitForTimeout(500);
    await expect('after a lost WebGL', movingPoints);

    // Without the compositor the engine paints the canvases into the page
    await page.evaluate(() => window.blTest.browser.debug.gpu('lose'));
    await page.waitForTimeout(500);
    await expect('painted without the compositor', movingPoints);
  }
  await context.close();
}

// Single canvases: every frame is a bitmap once the canvas behind them has its size, also with
// another view that holds a larger one and in the page after it
async function testSizes(version) {
  const context = await browser.newContext({ viewport: { width: 800, height: 500 } });
  const page = await context.newPage();
  const results = collect(page);
  const address = (width, height) => `${siteURL}?${version},${width},${height}`;
  const onlyBitmaps = async (what, width, height) => {
    const wrong = await wrongPoints(page, cornerPoints(0, 0, width, height));
    let counts = [];
    for (const end = Date.now() + 20000; Date.now() < end; ) {
      const before = await frameCounts(page);
      await page.waitForTimeout(1000);
      counts = (await frameCounts(page)).map((count, i) => count - before[i]);
      if (counts[0] && !counts[1]) break;
    }
    check(
      `WebGL ${version}, ${what}: only whole bitmaps`,
      !wrong.length && counts[0] > 0 && !counts[1] && !counts[2],
      `${counts[0]} bitmaps, ${counts[1]} reads, ${counts[2]} parts ${wrong.join('; ')}`,
    );
  };
  await openHost(page, stack.app({ url: address(120, 90), env: 'BL_WEBGL_FRAMES=bitmap' }));
  await results.wait('done');
  await onlyBitmaps('one canvas', 120, 90);
  results.delete('done');
  await page.evaluate((url) => window.blTest.open(url), address(400, 300));
  await results.wait('done');
  await onlyBitmaps('a larger one in another view', 400, 300);
  await selectView(page, 0);
  await onlyBitmaps('the first view again', 120, 90);
  results.delete('done');
  await page.evaluate((url) => window.blTest.load(url), address(90, 200));
  await results.wait('done');
  await onlyBitmaps('the page after it', 90, 200);
  await context.close();
}

for (const way of ['read', 'bitmap', '']) for (const version of [1, 2]) await testWay(way, version);
if (HAS_BITMAPS) for (const version of [1, 2]) await testSizes(version);
await browser.close();
finish();
