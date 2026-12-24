// View transitions (document.startViewTransition), in a page and in a frame: while the callback
// changes the page, the view keeps showing it as it was before, also when the callback removes
// its layers and also layers that came right before the transition; then the changed page shows.
// Before, an area whose layers went turned empty at once, and a frame that changed meanwhile
// never showed another change (a YouTube page in a frame stayed white while its video played on).
// Without WebGL the changes show as they come, but the engine goes on (it ended before), also when
// the page gets or loses a scrollbar in a transition because the view changes its size, and after
// the compositor lost its GPU.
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

const { url: siteURL } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(req.url === '/frame' ? FRAME : PAGE),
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

await run('compositor', {}, true);
await run('without WebGL', { gpu: '0' }, false);
await runResized('compositor', {}, true);
await runResized('without WebGL', { gpu: '0' }, false);
await runResized('GPU lost', {}, false, loseGpu);
// Without WebGL there is no old picture to keep: headless Firefox and Playwright's WebKit
const probe = await browser.newPage();
const composites =
  BROWSER !== 'webkit' &&
  (await probe.evaluate(() => !!new OffscreenCanvas(1, 1).getContext('webgl2')));
await probe.close();
if (composites) await runGpuLostMeanwhile();
else console.log('skip GPU lost while the callback runs (no compositor)');

await browser.close();
finish();
