// Damage tracking in the compositor (#220): a frame without a change is neither composited nor
// shown. Every step of a page with animation, a moving blur filter (cached filtered layers of
// patch 0036), backdrop-filter, a fixed bar while scrolling, video, WebGL, a 2D canvas, text and
// input selection, a change while the view is hidden, a new view size and device pixel ratio, a
// repaint while wheel frames come (patch 0045: the damage goes with the tiles) and pinch zoom must
// look exactly like with every frame composited and shown (BL_DAMAGE=0): 0 different pixels in
// each of 3 runs, and while nothing visible changes (an animation off the view) no new frame is
// shown. The snapshots include the damage tiles over the view canvas (DamageTiles.h), which the
// reference never uses. What turns comes to rest at a right angle on whole pixels: SwiftShader rounds
// corners to 1/16 pixel, also where the edge of a tile cuts a box, so a slanted edge in a tile can
// miss that of the whole view by a pixel (#880). A slanted box is compared once it is as white as
// what lies under it (#900), or far from the change.
//
//   node tests/core/damage-test.mjs [engine-dir]
import fs from 'node:fs';
import path from 'node:path';
import {
  SWIFTSHADER,
  TIMEOUT,
  buildDir,
  canvasOrigin,
  check,
  chromiumOnly,
  collect,
  evalPage,
  finish,
  launch,
  near,
  openHost,
  openView,
  pagePixel,
  screenshot,
  selectView,
  serve,
  serveBytes,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

const RUNS = 3;

timeLimit(TIMEOUT + 600000);

// Top: a box with a paused CSS animation (a quarter turn after a quarter of it), a blurred box, stripes under a backdrop-filter, the
// video, a WebGL canvas and a box painted by a worklet. A box off the view spins all the time.
// The bar is fixed, the page is long enough to scroll, the rows have text.
const PAGE = `<!doctype html><title>Damage test</title>
<style>
  body { margin: 0; height: 3000px; background: #fff; font: 16px sans-serif; }
  #bar { position: fixed; top: 0; left: 0; right: 0; height: 40px; background: rgba(255, 128, 0, 0.8); z-index: 10; }
  #mover { position: absolute; top: 60px; left: 20px; width: 60px; height: 60px; background: rgb(0, 96, 192); animation: move 1s linear infinite alternate paused; }
  @keyframes move { to { transform: translateX(300px) rotate(360deg); } }
  #blur { position: absolute; top: 60px; left: 420px; width: 100px; height: 100px; background: rgb(192, 0, 192); filter: blur(8px); }
  #stripes { position: absolute; top: 200px; left: 20px; width: 300px; height: 120px; background: repeating-linear-gradient(90deg, #f00 0 20px, #0f0 20px 40px); }
  #glass { position: absolute; top: 220px; left: 60px; width: 200px; height: 80px; backdrop-filter: blur(6px); background: rgba(255, 255, 255, 0.2); }
  #spinner { position: absolute; top: 100px; left: -400px; width: 100px; height: 100px; background: #000; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  video { position: absolute; top: 200px; left: 420px; width: 160px; height: 120px; }
  #gl { position: absolute; top: 360px; left: 20px; }
  #flat { position: absolute; top: 500px; left: 20px; }
  #field { position: absolute; top: 500px; left: 220px; width: 160px; font: 16px sans-serif; }
  #slow { position: absolute; top: 360px; left: 220px; width: 100px; height: 100px; background-image: paint(slow); --color: rgb(200, 0, 0); }
  .row { margin: 0 0 8px 640px; height: 40px; background: #eee; }
</style>
<div id="bar"></div>
<div id="mover"></div>
<div id="blur"></div>
<div id="stripes"></div>
<div id="glass"></div>
<div id="spinner"></div>
<video id="video" src="/clip.webm" muted playsinline></video>
<canvas id="gl" width="160" height="120"></canvas>
<canvas id="flat" width="160" height="80"></canvas>
<input id="field" value="Damage tracking">
<div id="slow"></div>
${Array.from({ length: 60 }, (_, i) => `<div class="row">Row ${i}</div>`).join('')}
<script>
const result = (key, value) => console.log('RESULT ' + key + '=' + value);
const video = document.getElementById('video');
video.addEventListener('ended', () => result('ended', '1'));
video.play().catch((e) => result('ended', e.name));
const gl = document.getElementById('gl').getContext('webgl');
const shader = (type, source) => {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  return s;
};
const program = gl.createProgram();
gl.attachShader(program, shader(gl.VERTEX_SHADER, 'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }'));
gl.attachShader(program, shader(gl.FRAGMENT_SHADER, 'void main() { gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0); }'));
gl.linkProgram(program);
gl.useProgram(program);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, 0, 0.5]), gl.STATIC_DRAW);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
window.glDraw = (r, g, b) => {
  gl.clearColor(r, g, b, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
};
glDraw(0, 0, 0);
CSS.paintWorklet.addModule('/slow.js').then(() => result('ready', '1'), (e) => result('ready', e.name));
</script>`;

// Paints the box in --color and takes 600 ms for each new color: the rendering update then stays
// that long between the damage of the box and its tiles, on the engine thread
const SLOW_WORKLET = `let last = '';
registerPaint('slow', class {
  static get inputProperties() { return ['--color']; }
  paint(ctx, size, props) {
    const color = String(props.get('--color')).trim();
    if (color !== last) {
      last = color;
      for (const end = Date.now() + 600; Date.now() < end; );
    }
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, size.width, size.height);
  }
});`;

// WebM (VP8) of a canvas that turns red, green, blue and yellow, 0.5 s each: the last frame is
// yellow, so the frame shown after the end is the same in every run
async function colorClip(browser) {
  const recorder = await browser.newPage();
  await recorder.goto('about:blank');
  const bytes = await recorder.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const context = canvas.getContext('2d');
    const media = new MediaRecorder(canvas.captureStream(25), {
      mimeType: 'video/webm;codecs=vp8',
    });
    const chunks = [];
    media.ondataavailable = (e) => chunks.push(e.data);
    const colors = ['#e00000', '#00c000', '#0000e0', '#e0e000'];
    const start = performance.now();
    const paint = () => {
      const index = Math.min(3, Math.floor((performance.now() - start) / 500));
      context.fillStyle = colors[index];
      context.fillRect(0, 0, 160, 120);
    };
    paint();
    const timer = setInterval(paint, 40);
    media.start(500);
    await new Promise((resolve) => setTimeout(resolve, 2400));
    await new Promise((resolve) => {
      media.onstop = resolve;
      media.stop();
    });
    clearInterval(timer);
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  });
  await recorder.close();
  return Buffer.from(bytes);
}

const browser = await launch({ args: SWIFTSHADER, classicScrollbars: true });
const CLIP = await colorClip(browser);
const { url: siteURL } = await serve((req, res) => {
  // With ranges: without them the video cannot seek to its last frame when the host missed it (#937)
  if (req.url === '/clip.webm') serveBytes(req, res, CLIP, 'video/webm');
  else if (req.url === '/other')
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end('<!doctype html><title>Other</title><p>Another view</p>');
  else if (req.url === '/slow.js')
    res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(SLOW_WORKLET);
  else res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack({ token: 'damage-token-0123456789abcdef' });

/** All pixels of the active view (RGBA), like debug.pagePixel reads them. */
const snapshot = (page) =>
  page.evaluate(() => {
    const canvas = [...document.querySelectorAll('canvas[data-bl-view]')].find(
      (c) => c.style.display !== 'none',
    );
    const rect = canvas.getBoundingClientRect();
    const probe = document.createElement('canvas');
    probe.width = Math.ceil(rect.width);
    probe.height = Math.ceil(rect.height);
    const context = probe.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingEnabled = false;
    context.drawImage(canvas, 0, 0, probe.width, probe.height);
    // Damage tiles over the canvas show the frames that changed little (DamageTiles.h), each the
    // top left corner of its frame
    const scale = probe.width / canvas.width;
    const layer = canvas.parentElement.querySelector(`[data-bl-tiles="${canvas.dataset.blView}"]`);
    for (const tile of layer ? layer.querySelectorAll('canvas') : []) {
      const width = Math.min(tile.width, Number.parseFloat(tile.style.width));
      const height = Math.min(tile.height, Number.parseFloat(tile.style.height));
      context.drawImage(
        tile,
        0,
        0,
        width,
        height,
        Number.parseFloat(tile.style.left) * scale,
        Number.parseFloat(tile.style.top) * scale,
        width * scale,
        height * scale,
      );
    }
    const data = context.getImageData(0, 0, probe.width, probe.height).data;
    let text = '';
    for (let i = 0; i < data.length; i += 0x8000)
      text += String.fromCharCode.apply(null, data.subarray(i, i + 0x8000));
    return { width: probe.width, height: probe.height, data: btoa(text) };
  });

/** The view once two snapshots 300 ms apart are equal (tiles painted, filters settled). */
async function settled(page) {
  await page.waitForTimeout(400);
  let last = await snapshot(page);
  for (const end = Date.now() + 10000; Date.now() < end; ) {
    await page.waitForTimeout(300);
    const next = await snapshot(page);
    if (next.data === last.data) return next;
    last = next;
  }
  return last;
}

/** A snapshot as PNG in build/ (CI artifact), drawn by the browser. */
async function savePng(shot, name) {
  const page = await browser.newPage();
  const png = await page.evaluate((shot) => {
    const canvas = document.createElement('canvas');
    canvas.width = shot.width;
    canvas.height = shot.height;
    const bytes = Uint8ClampedArray.from(atob(shot.data), (c) => c.charCodeAt(0));
    canvas.getContext('2d').putImageData(new ImageData(bytes, shot.width, shot.height), 0, 0);
    return canvas.toDataURL('image/png').split(',')[1];
  }, shot);
  await page.close();
  fs.writeFileSync(path.join(buildDir, `e2e-${name}.png`), Buffer.from(png, 'base64'));
}

/** Number of pixels that differ and their bounding box. */
function difference(a, b) {
  if (a.width !== b.width || a.height !== b.height) return { pixels: -1 };
  const x = Buffer.from(a.data, 'base64');
  const y = Buffer.from(b.data, 'base64');
  let pixels = 0;
  const box = { left: a.width, top: a.height, right: -1, bottom: -1 };
  for (let i = 0; i < x.length; i += 4) {
    if (x[i] === y[i] && x[i + 1] === y[i + 1] && x[i + 2] === y[i + 2]) continue;
    pixels++;
    const px = (i / 4) % a.width;
    const py = Math.floor(i / 4 / a.width);
    box.left = Math.min(box.left, px);
    box.top = Math.min(box.top, py);
    box.right = Math.max(box.right, px);
    box.bottom = Math.max(box.bottom, py);
  }
  return pixels ? { pixels, box } : { pixels };
}

// The steps after the load, each shown and then read once settled
const STEPS = [
  [
    'animation',
    async ({ page, result }) => {
      await evalPage(
        page,
        `(() => {
          const mover = document.getElementById('mover');
          mover.style.animationPlayState = 'running';
          setTimeout(() => {
            const animation = mover.getAnimations()[0];
            animation.pause();
            animation.currentTime = 250;
            result('animated', '1');
          }, 1000);
        })()`,
      );
      await result('animated');
    },
  ],
  [
    'turning boxes',
    // Each leaves its place and the tiles it crossed at another time
    async ({ page, result }) => {
      await evalPage(
        page,
        `(() => {
          const stops = [700, 850, 900, 1100].map((stop, i) => {
            const box = document.createElement('div');
            box.className = 'turning';
            box.style.cssText = 'position: absolute; width: 40px; height: 40px; background: rgb(' + 60 * i + ', 0, 90); left: ' + (660 + 170 * (i % 2)) + 'px; top: ' + (400 + 130 * (i >> 1)) + 'px';
            document.body.append(box);
            const animation = box.animate([{ transform: 'translateX(0) rotate(0)' }, { transform: 'translateX(80px) rotate(360deg)' }], { duration: 1000, iterations: Infinity, direction: 'alternate' });
            return new Promise((resolve) => setTimeout(() => {
              animation.pause();
              animation.currentTime = 250 * (i + 1);
              resolve();
            }, stop));
          });
          Promise.all(stops).then(() => result('turned', '1'));
        })()`,
      );
      await result('turned');
    },
  ],
  [
    'turning boxes gone',
    ({ page }) =>
      evalPage(page, `document.querySelectorAll('.turning').forEach((box) => box.remove())`),
  ],
  [
    'slanted box turned white',
    // The corner of a turned box ends just before a damage tile (at 768 px), and its smoothed edge
    // reaches a pixel into it (#900). The first change asks for the canvas of the tile before, the
    // next ones are shown in tiles: white on white nothing of the edge may stay
    async ({ page, result }) => {
      await evalPage(
        page,
        `(async () => {
          const add = (css) => {
            const box = document.createElement('div');
            box.style.cssText = 'position: absolute; ' + css;
            document.body.append(box);
            return box;
          };
          add('left: 680px; top: 360px; width: 120px; height: 120px; background: #fff');
          const box = add('left: 719px; top: 400px; width: 40px; height: 40px; will-change: transform; transform: translate(0.666px, 0.5px) rotate(45deg)');
          for (const color of ['#000', '#111', '#000', '#fff']) {
            box.style.background = color;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          result('slanted', '1');
        })()`,
      );
      await result('slanted');
    },
  ],
  [
    'box moves over the edge of a slanted clip',
    // Another box ends a pixel outside of the same clip, 250 px away in other damage tiles. What a
    // clip cuts off of it may not depend on the box that moves (#901), which is white on white.
    // A change of the whole page before draws the view without tiles
    async ({ page, result }) => {
      await evalPage(
        page,
        `(async () => {
          const wait = () => new Promise((resolve) => setTimeout(resolve, 500));
          document.body.insertAdjacentHTML('beforeend', '<div class="slanted" style="position: absolute; left: 640px; top: 380px; width: 360px; height: 200px; background: #fff"></div><div class="slanted" style="position: absolute; left: 660px; top: 440px; width: 320px; height: 80px; overflow: hidden; will-change: transform; transform: rotate(-10deg)"><div style="position: absolute; left: 10px; bottom: -1px; width: 40px; height: 50px; background: #006; will-change: transform"></div><div id="crossing" style="position: absolute; left: 270px; bottom: 20px; width: 40px; height: 40px; background: #fff; will-change: transform"></div></div>');
          await wait();
          document.body.style.background = '#eef';
          await wait();
          document.body.style.background = '#fff';
          await wait();
          for (const y of [10, 21, 30, 50]) {
            document.getElementById('crossing').style.transform = 'translateY(' + y + 'px)';
            await wait();
          }
          result('crossed', '1');
        })()`,
      );
      await result('crossed');
    },
  ],
  [
    'box over the edge of a slanted clip gone',
    ({ page }) => evalPage(page, `document.getElementById('crossing').remove()`),
  ],
  [
    'slanted clip gone',
    ({ page }) =>
      evalPage(page, `document.querySelectorAll('.slanted').forEach((box) => box.remove())`),
  ],
  [
    'filter moves',
    async ({ page, result }) => {
      await evalPage(
        page,
        `document.getElementById('blur').animate([{ transform: 'translateX(0)' }, { transform: 'translateX(200px)' }], { duration: 600, fill: 'forwards' }).finished.then(() => result('filtered', '1'))`,
      );
      await result('filtered');
    },
  ],
  [
    'filter between pixels',
    ({ page }) =>
      evalPage(
        page,
        `(() => {
          const blur = document.getElementById('blur');
          blur.getAnimations().forEach((animation) => animation.cancel());
          blur.style.transform = 'translateX(37.5px)';
        })()`,
      ),
  ],
  [
    'backdrop changes',
    ({ page }) =>
      evalPage(
        page,
        `document.getElementById('stripes').style.background = 'repeating-linear-gradient(90deg, #00f 0 20px, #ff0 20px 40px)'`,
      ),
  ],
  [
    'backdrop moves',
    ({ page }) =>
      evalPage(page, `document.getElementById('glass').style.transform = 'translate(40px, 10px)'`),
  ],
  ['webgl', ({ page }) => evalPage(page, 'glDraw(0.2, 0.6, 0.9)')],
  ['webgl again', ({ page }) => evalPage(page, 'glDraw(0.9, 0.3, 0.1)')],
  ['scroll', ({ page }) => evalPage(page, 'scrollTo(0, 500)')],
  ['scroll a bit', ({ page }) => evalPage(page, 'scrollBy(0, 123)')],
  [
    'wheel',
    async ({ page, origin }) => {
      await page.mouse.move(origin.x + 500, origin.y + 400);
      await page.mouse.wheel(0, 300);
    },
  ],
  ['scroll back', ({ page }) => evalPage(page, 'scrollTo(0, 0)')],
  [
    '2d canvas',
    ({ page }) =>
      evalPage(
        page,
        `(() => {
          const context = document.getElementById('flat').getContext('2d');
          context.fillStyle = 'rgb(0, 128, 255)';
          context.fillRect(10, 10, 80, 40);
        })()`,
      ),
  ],
  [
    '2d canvas again',
    ({ page }) =>
      evalPage(
        page,
        `(() => {
          const context = document.getElementById('flat').getContext('2d');
          context.fillStyle = 'rgb(255, 64, 0)';
          context.fillRect(60, 30, 60, 30);
        })()`,
      ),
  ],
  [
    'text selected',
    ({ page }) =>
      evalPage(page, `getSelection().selectAllChildren(document.querySelectorAll('.row')[2])`),
  ],
  // A selection that is not collapsed: no caret, which blinks
  [
    'input selected',
    ({ page }) =>
      evalPage(
        page,
        `(() => {
          const field = document.getElementById('field');
          field.focus();
          field.setSelectionRange(0, 6);
        })()`,
      ),
  ],
  [
    'changed while hidden',
    // The change comes while another view is in front, then the view is shown again. The field
    // loses its focus first: the focus ring it gets back is not repainted whole (status.md), and
    // which part stays old depends on the timing of other paints in its tiles
    async ({ page }) => {
      await evalPage(
        page,
        `document.getElementById('field').blur(); setTimeout(() => { document.getElementById('stripes').style.background = 'rgb(0, 160, 80)'; }, 200)`,
      );
      await openView(page, `${siteURL}other`);
      await page.waitForTimeout(2500);
      await selectView(page, 0);
    },
  ],
  ['resized', ({ page }) => page.setViewportSize({ width: 900, height: 640 })],
  ['size back', ({ page }) => page.setViewportSize({ width: 1000, height: 700 })],
  [
    'device pixel ratio 2',
    ({ cdp }) =>
      cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1000,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
      }),
  ],
  [
    'device pixel ratio back',
    ({ cdp }) =>
      cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1000,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      }),
  ],
  [
    'repaint while wheel frames come',
    // Wheel frames of the scrolling thread before and while the rendering update paints the box
    // (the scrolling tree is out of sync with the engine thread then): the frame that brings its
    // tiles afterwards must still have their damage
    async ({ page, origin }) => {
      await page.mouse.move(origin.x + 700, origin.y + 600);
      for (let i = 0; i < 12; i++) {
        if (i === 3)
          await evalPage(
            page,
            `document.getElementById('slow').style.setProperty('--color', 'rgb(0, 160, 80)')`,
          );
        await page.mouse.wheel(0, 2);
        await page.waitForTimeout(40);
      }
    },
  ],
  // The pinch starts from the top: the fixed bar after a zoom from elsewhere depends on timing
  ['scroll back again', ({ page }) => evalPage(page, 'scrollTo(0, 0)')],
  [
    'pinch',
    // Touchpad pinch (Ctrl + fractional wheel deltas) to scale 2 around the top left corner, in
    // fixed steps: the gesture of CDP depends on timing
    async ({ page, origin }) => {
      await page.mouse.move(origin.x, origin.y);
      await page.keyboard.down('Control');
      for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -25 * Math.LN2);
      await page.keyboard.up('Control');
    },
  ],
  [
    'wheel while zoomed',
    async ({ page, origin }) => {
      await page.mouse.move(origin.x + 500, origin.y + 400);
      await page.mouse.wheel(0, 200);
    },
  ],
];
// Steps that change the device pixel ratio need CDP (Emulation.setDeviceMetricsOverride)
const withCDP = chromiumOnly('device pixel ratio steps (CDP Emulation.setDeviceMetricsOverride)');
const steps = withCDP ? STEPS : STEPS.filter(([name]) => !name.startsWith('device pixel ratio'));

/** One engine through all steps: snapshots by step and frames shown while nothing changed. */
async function scenario(env, run) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await context.newPage();
  const results = collect(page);
  const result = (key) => results.wait(key, 30000);
  // The ended video counts as painted frames of the page: without the overlay (#232)
  const overlayOff = 'BL_VIDEO_OVERLAY=0';
  await openHost(
    page,
    stack.app({ url: siteURL, compositing: '1', env: env ? `${env},${overlayOff}` : overlayOff }),
  );
  const shots = new Map();
  const info = { ready: (await result('ready')) === '1' };
  info.ended = (await result('ended')) === '1';
  shots.set('load', await settled(page));
  info.video = await pagePixel(page, 500, 260);
  // The spinner off the view keeps the compositor busy, nothing visible changes
  const shown = () => page.evaluate(() => window.blTest.framesShown());
  const before = await shown();
  await page.waitForTimeout(1500);
  info.idleFrames = (await shown()) - before;
  const origin = await canvasOrigin(page);
  const cdp = withCDP ? await context.newCDPSession(page) : null;
  info.states = {};
  for (const [index, [name, step]] of steps.entries()) {
    await step({ page, result, origin, cdp });
    shots.set(name, await settled(page));
    await evalPage(
      page,
      `result('state${index}', [visualViewport.scale, visualViewport.pageLeft, visualViewport.pageTop].join())`,
    );
    info.states[name] = await result(`state${index}`);
  }
  info.tiles = await page.evaluate(
    () => document.querySelectorAll('[data-bl-tiles] canvas').length,
  );
  await screenshot(page, `damage-${env || 'skip'}-${run}`.replace('BL_DAMAGE=', ''));
  await context.close();
  return { shots, info };
}

for (let run = 1; run <= RUNS; run++) {
  const full = await scenario('BL_DAMAGE=0', run);
  const on = await scenario('', run);
  const label = `run ${run}`;
  check(
    `${label}: pages ready, video played to its end`,
    on.info.ready && full.info.ready && on.info.ended && full.info.ended,
    JSON.stringify({ on: on.info, full: full.info }),
  );
  check(
    `${label}: last video frame shown (yellow)`,
    near(on.info.video, [224, 224, 0], 60) && near(full.info.video, [224, 224, 0], 60),
    JSON.stringify([on.info.video, full.info.video]),
  );
  // The reference shows a frame for every tick of the animation
  check(
    `${label}: no new frame while nothing visible changes`,
    on.info.idleFrames <= 2 && full.info.idleFrames >= 10,
    `${on.info.idleFrames} frames in 1.5 s, the reference ${full.info.idleFrames}`,
  );
  // Small changes (the canvases, the selections) go into damage tiles, never in the reference
  check(
    `${label}: small changes shown in damage tiles`,
    on.info.tiles > 0 && full.info.tiles === 0,
    `${on.info.tiles} tiles, the reference ${full.info.tiles}`,
  );
  for (const [name, shot] of on.shots) {
    const diff = difference(shot, full.shots.get(name));
    check(
      `${label}: ${name} like the whole view`,
      diff.pixels === 0,
      JSON.stringify({ ...diff, on: on.info.states[name], full: full.info.states[name] }),
    );
    if (diff.pixels) {
      const file = `damage-${run}-${name.replaceAll(' ', '-')}`;
      await savePng(shot, `${file}-on`);
      await savePng(full.shots.get(name), `${file}-full`);
    }
  }
}

await browser.close();
finish();
