// View transitions (document.startViewTransition), in a page and in a frame: while the callback
// changes the page, the view keeps showing it as it was before, also when the callback removes
// its layers and also layers that came right before the transition; then the changed page shows.
// Before, an area whose layers went turned empty at once, and a frame that changed meanwhile
// never showed another change (a YouTube page in a frame stayed white while its video played on).
// While the animations run the old and the new state add up (mix-blend-mode: plus-lighter), also
// without WebGL, where the pseudo-elements are painted into the picture of the page.
// Without WebGL the changes show as they come, but the engine goes on (it ended before), also when
// the page gets or loses a scrollbar in a transition because the view changes its size, and after
// the compositor lost its GPU.
// A transition that ends early (skipped, replaced, hidden, its element or its frame removed) leaves
// nothing of its half blended picture in view and does not end the engine.
//
//   node tests/core/view-transition-test.mjs [engine-dir]
import {
  BROWSER,
  TIMEOUT,
  check,
  collect,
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

timeLimit(TIMEOUT + 300000);

const RED = [224, 0, 0];
const BLUE = [0, 0, 224];
const GREEN = [0, 192, 0];
const YELLOW = [224, 224, 0];
const WHITE = [255, 255, 255];

// A layer over the whole page. `change` replaces it in a transition whose callback ends with
// `finish`; `renew-and-change` puts another layer there right before.
const PAGE = `<!doctype html><title>Transitions</title>
<style>
  body { margin: 0; height: 2000px }
  div { position: absolute; inset: 0; will-change: transform }
</style>
<body><div style="background:#e00000"></div>
<script>
const result = (key, value) => console.log('RESULT ' + key + '=' + value);
const cover = (color) => {
  const layer = document.createElement('div');
  layer.style.background = color;
  document.querySelector('div').replaceWith(layer);
};
let finish;
addEventListener('message', ({ data }) => {
  if (data === 'finish') return finish();
  if (data === 'cover') return cover('#0000e0');
  if (data === 'hidden') {
    const { scrollWidth, clientWidth } = document.documentElement;
    return result('hidden', scrollWidth - clientWidth);
  }
  if (data === 'wide') return void (document.body.style.width = '750px');
  if (data === 'renew-and-change') cover('#0000e0');
  const transition = document.startViewTransition(() => {
    cover('#00c000');
    document.body.offsetHeight;
    result('changed', data);
    return new Promise((resolve) => { finish = resolve; });
  });
  transition.finished.then(() => result('finished', data));
});
</script>`;
const FRAME = `<!doctype html><body style="margin:0">
<iframe src="/page" style="position:fixed;left:0;top:0;width:100vw;height:100vh;border:0"></iframe>`;

// The page turns from red to green and its blue box moves to the right, half way for minutes
const HALF = `<!doctype html><title>Half way</title>
<style>
  html { background: #e00000 }
  html.new { background: #00c000 }
  body { margin: 0; height: 1500px }
  #box { position: absolute; left: 100px; top: 100px; width: 100px; height: 100px;
    background: #0000e0; view-transition-name: box }
  .new #box { left: 600px }
  ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) {
    animation-duration: 600s; animation-delay: -300s; animation-timing-function: linear }
  .quick::view-transition-group(*), .quick::view-transition-old(*),
  .quick::view-transition-new(*) { animation-duration: 0.1s; animation-delay: 0s }
</style>
<body><div id="box"></div>
<script>
const result = (key, value) => console.log('RESULT ' + key + '=' + value);
const change = () => { document.documentElement.classList.add('new'); };
const start = (callback = change) => {
  window.transition = document.startViewTransition(callback);
  transition.ready.then(() => result('ready', 1), (error) => result('ready', error.name));
  transition.finished.then(() => result('finished', 1));
};
</script>`;
const HALF_FRAME = `<!doctype html><body style="margin:0;background:#e0e000">
<iframe src="/half" style="position:fixed;left:0;top:0;width:100vw;height:100vh;border:0"></iframe>`;

const pages = { '/frame': FRAME, '/half': HALF, '/half-frame': HALF_FRAME };
const { url: siteURL } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pages[req.url] ?? PAGE),
);
const at = (path) => new URL(path, siteURL).href;
const stack = await startStack();
const browser = await launch();

// A view of 800x600 with what the cases below need
async function open(params) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const results = collect(page);
  const pixel = () => shownPixel(page, 400, 300);
  const shows = (color) => waitFor(async () => near(await pixel(), color), 20000);
  const post = (message) =>
    page.evaluate(
      (message) =>
        window.blTest.eval(`(document.querySelector('iframe')?.contentWindow ?? window)
          .postMessage('${message}', '*')`),
      message,
    );
  await openHost(page, stack.app({ url: at('/page'), log: '1', ...params }));
  return { page, results, pixel, shows, post };
}

async function run(label, params, composited) {
  const { page, results, pixel, shows, post } = await open(params);
  for (const [where, path] of [
    ['page', '/page'],
    ['frame', '/frame'],
  ]) {
    for (const [message, before, what] of [
      ['change', RED, 'layers'],
      ['renew-and-change', BLUE, 'layers that came right before'],
    ]) {
      await page.evaluate((url) => window.blTest.load(url), at(path));
      check(`${label}: ${where}: shows`, await shows(RED), JSON.stringify(await pixel()));

      results.clear();
      await post(message);
      await results.wait('changed');
      // The frame that brings the state before the transition may still be on its way
      if (before !== RED) await waitFor(async () => !near(await pixel(), RED), 2000, 50);
      const seen = [];
      for (let i = 0; i < 4; i++) {
        seen.push(await pixel());
        await page.waitForTimeout(150);
      }
      if (composited)
        check(
          `${label}: ${where}: ${what} stay in view while the callback replaces them`,
          seen.every((color) => near(color, before)),
          JSON.stringify(seen),
        );

      await post('finish');
      await results.wait('finished');
      check(
        `${label}: ${where}: then the changed page shows (${what})`,
        await shows(GREEN),
        JSON.stringify(await pixel()),
      );
    }
  }
  await page.close();
}

// The page is 750 px wide: a view of 700 px needs a horizontal scrollbar, one of 800 px does not
async function runResized(label, params, composited, prepare = () => {}) {
  const { page, results, pixel, shows, post } = await open(params);
  await prepare(page, results, shows);
  // How much of the width only a scrollbar reaches; null when the engine has ended
  const hidden = async () => {
    results.clear();
    await post('hidden').catch(() => {});
    const width = await results.wait('hidden', 5000);
    return width === null ? null : Number(width);
  };
  for (const [where, path] of [
    ['page', '/page'],
    ['frame', '/frame'],
  ]) {
    for (const [when, during] of [
      ['while the callback runs', true],
      ['after it', false],
    ]) {
      await page.setViewportSize({ width: 800, height: 600 });
      await page.evaluate((url) => window.blTest.load(url), at(path));
      const name = `${label}: ${where}: narrower ${when}`;
      check(`${name}: shows`, await shows(RED), JSON.stringify(await pixel()));
      await post('wide');
      check(`${name}: no horizontal scrollbar at first`, (await hidden()) === 0);

      results.clear();
      await post('change');
      await results.wait('changed');
      if (!during) await post('finish');
      await page.setViewportSize({ width: 700, height: 600 });
      const narrower = await waitFor(async () => (await hidden()) > 0);
      check(`${name}: gets a horizontal scrollbar`, narrower);
      // The engine has ended
      if (!narrower) return page.close();
      if (during) await post('finish');
      check(`${name}: the changed page shows`, await shows(GREEN), JSON.stringify(await pixel()));
      await page.setViewportSize({ width: 800, height: 600 });
      check(`${name}: and loses it again`, await waitFor(async () => (await hidden()) === 0));
      await post('cover');
      check(`${name}: later changes show`, await shows(BLUE), JSON.stringify(await pixel()));
    }
  }
  if (!composited)
    check(
      `${label}: the transitions made no layers`,
      !results.logs.some((line) => line.includes('layers without the compositor')),
    );
  await page.close();
}

const loseGpu = async (page, results, shows) => {
  await shows(RED);
  await page.evaluate(() => window.blTest.browser.debug.gpu('lose'));
  await waitFor(() => results.logs.some((line) => line.includes('compositing off')), 10000);
};

// The compositor loses its GPU while the callback runs
async function runGpuLostMeanwhile() {
  const { page, results, pixel, shows, post } = await open({});
  await shows(RED);
  await post('wide');
  await post('change');
  await results.wait('changed');
  await loseGpu(page, results, shows);
  await page.setViewportSize({ width: 700, height: 600 });
  await post('finish').catch(() => {});
  check(
    'GPU lost while the callback runs: the changed page shows',
    await shows(GREEN),
    JSON.stringify(await pixel()),
  );
  await post('cover').catch(() => {});
  check(
    'GPU lost while the callback runs: later changes show',
    await shows(BLUE),
    JSON.stringify(await pixel()),
  );
  await page.close();
}

// Where the box was, where it was half way, where it is, and the page
const PLACES = [
  [150, 150],
  [400, 150],
  [650, 150],
  [400, 400],
];
const CHANGED = [GREEN, GREEN, BLUE, GREEN];
// Half red and half green added up; the box is the same before and after, so it stays opaque
const BOTH = [112, 96, 0];
const HALF_WAY = [BOTH, BLUE, BOTH, BOTH];
const all = (color) => PLACES.map(() => color);
// What a page (in a frame with `frame`) does, once its transition is half way with `half`; `hide`:
// the view is hidden for a moment then. `colors`: what the places show afterwards. The promise
// `finished` settles unless the frame is gone.
const ENDS = [
  { name: 'skipped', half: true, script: 'transition.skipTransition()', colors: CHANGED },
  {
    name: 'skipped in a frame',
    frame: true,
    half: true,
    script: 'transition.skipTransition()',
    colors: CHANGED,
  },
  {
    name: 'replaced by a second one',
    half: true,
    script: `document.documentElement.classList.add('quick');
      start(() => { document.documentElement.style.background = '#e0e000'; })`,
    colors: [YELLOW, YELLOW, BLUE, YELLOW],
  },
  { name: 'the view is hidden', half: true, hide: true, colors: CHANGED },
  {
    name: 'started while the view is hidden',
    script: `document.addEventListener('visibilitychange', () => start(), { once: true })`,
    hide: true,
    colors: CHANGED,
  },
  {
    name: 'its element is removed',
    half: true,
    script: `document.getElementById('box').remove()`,
    colors: all(GREEN),
  },
  {
    // No script holds the box
    name: 'its element is destroyed',
    half: true,
    script: `document.body.innerHTML = ''`,
    colors: all(GREEN),
  },
  {
    name: 'the root is removed',
    half: true,
    script: 'document.documentElement.remove()',
    colors: all(WHITE),
  },
  {
    name: 'the callback removes the root',
    script: 'start(() => { document.documentElement.remove(); })',
    colors: all(WHITE),
  },
  {
    name: 'its frame is removed',
    frame: true,
    half: true,
    script: 'frameElement.remove()',
    colors: all(YELLOW),
    gone: true,
  },
  {
    name: 'its frame is removed at once',
    frame: true,
    script: 'start(); frameElement.remove()',
    colors: all(YELLOW),
    gone: true,
  },
  {
    name: 'its frame is removed while the callback runs',
    frame: true,
    script: 'start(() => new Promise(() => setTimeout(() => frameElement.remove(), 500)))',
    colors: all(YELLOW),
    gone: true,
  },
  {
    name: 'the callback removes its frame',
    frame: true,
    script: 'start(() => { frameElement.remove(); })',
    colors: all(YELLOW),
    gone: true,
  },
];

async function runEnded(label, params) {
  const { page, results } = await open(params);
  const seen = async () => {
    const colors = [];
    for (const place of PLACES) colors.push(await shownPixel(page, ...place));
    return colors;
  };
  const shows = (expected, ms) =>
    waitFor(async () => (await seen()).every((color, i) => near(color, expected[i])), ms);
  const evaluate = (source) => page.evaluate((source) => window.blTest.eval(source), source);
  const setVisible = (visible) =>
    page.evaluate((visible) => window.blTest.view().setVisible(visible), visible);

  for (const { name: end, frame, half, script, hide, colors, gone } of ENDS) {
    const name = `${label}: ends early, ${end}`;
    const evaluateThere = (source) =>
      evaluate(
        frame
          ? `document.querySelector('iframe').contentWindow.eval(${JSON.stringify(source)}); 0`
          : `${source}; 0`,
      );
    await page.evaluate((url) => window.blTest.load(url), at(frame ? '/half-frame' : '/half'));
    check(`${name}: shows`, await shows([BLUE, RED, RED, RED]), JSON.stringify(await seen()));

    results.clear();
    if (half) {
      await evaluateThere('start()');
      await results.wait('ready');
      check(
        `${name}: shows half of each state`,
        await shows(HALF_WAY),
        JSON.stringify(await seen()),
      );
    }
    if (script) await evaluateThere(script);
    if (hide) await setVisible(false);
    // Time for the callback, and for a picture that should not come
    await page.waitForTimeout(1500);
    if (hide) await setVisible(true);

    if (!gone) check(`${name}: finishes`, (await results.wait('finished', 10000)) === '1');
    await evaluate(`console.log('RESULT alive=1')`).catch(() => {});
    const alive = (await results.wait('alive', 10000)) === '1';
    check(`${name}: the engine goes on`, alive);
    check(`${name}: nothing stays`, await shows(colors, 5000), JSON.stringify(await seen()));
    if (!alive) break;
  }
  await page.close();
}

// Without WebGL there is no old picture to keep: headless Firefox and Playwright's WebKit
const probe = await browser.newPage();
const composites =
  BROWSER !== 'webkit' &&
  (await probe.evaluate(() => !!new OffscreenCanvas(1, 1).getContext('webgl2')));
await probe.close();
await run('compositor', {}, composites);
await run('without WebGL', { gpu: '0' }, false);
await runResized('compositor', {}, true);
await runResized('without WebGL', { gpu: '0' }, false);
await runResized('GPU lost', {}, false, loseGpu);
await runEnded('compositor', {});
await runEnded('without WebGL', { gpu: '0' });
if (composites) await runGpuLostMeanwhile();
else console.log('skip GPU lost while the callback runs (no compositor)');

await browser.close();
finish();
