// The warm-up of the engine (engine/src/WarmUp.cpp) in a real browser and as it ships, next to a page,
// input and a slow network; tests/engine/warm-up-test.mjs looks at what it does. The debug log tells
// how it ended: "[warm-up] done: <n> steps, ..." or "[warm-up] a page is there: ...".
// - An empty view: every step runs, and no step makes a request.
// - A key pressed meanwhile is answered, and holds the steps back for a moment.
// - A page opened with the start or during the warm-up: it ends when the page is there, the
//   animation of the page loses no more frames than without it.
// - The chunks of a split engine held back: no step runs and no thread reads a chunk itself, so a
//   page opened meanwhile is there at once. The steps come with the chunks.
//
//   node tests/core/warm-up-test.mjs [engine-dir]
import {
  check,
  collect,
  engineDir,
  finish,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';
import fs from 'node:fs';

timeLimit();

const ANIMATION_MS = 6000;
// Chunks the host loads at once (loadDeferredCode in packages/core/src/engine.ts)
const HOST_REQUESTS = 1;
// The gaps over 50 ms between the frames of an animation, from half a second on
const PAGE = `<!doctype html><title>Animation</title>
<style>#mover { width: 50px; height: 50px; background: rgb(255, 0, 0); will-change: transform }</style>
<div id="mover"></div>
<script>
let frames = 0, last = 0, lost = 0, longest = 0;
const tick = (now) => {
  document.getElementById('mover').style.transform = 'translateX(' + (frames++ % 300) + 'px)';
  const gap = now - last;
  if (last > 500) {
    longest = Math.max(longest, gap);
    if (gap > 50) lost += gap;
  }
  last = now;
  if (now < ${ANIMATION_MS}) requestAnimationFrame(tick);
  else console.log('RESULT frames=' + [frames, Math.round(lost), Math.round(longest)].join());
};
requestAnimationFrame(tick);
requestAnimationFrame(() => requestAnimationFrame(() => console.log('RESULT shown=1')));
</script>`;
const { url: siteURL } = await serve((_req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    .end(PAGE),
);

const stack = await startStack({ front: {} });
const browser = await launch();
const END =
  /\[warm-up\] (done|failed|a page is there|not with[^:]*): (\d+) steps, (\d+) ms \(longest (\d+) ms\)/;

/** A new engine that shows `url`; its page, log and the end of the warm-up. */
async function start(url, warmUp, { servers = stack, idleLoad = true } = {}) {
  const page = await (await browser.newContext()).newPage();
  const results = collect(page);
  const env = `BL_WARM_UP=${warmUp}${idleLoad ? '' : ',BL_LAZY_IDLE=0'}`;
  const ready = await openHost(page, servers.app({ url, log: '1', env }));
  const end = () => results.logs.map((line) => END.exec(line)).find(Boolean);
  return {
    page,
    results,
    ready,
    end,
    started: () =>
      waitFor(() => results.logs.some((line) => /\[warm-up\] starts/.test(line)), 60000),
    ended: async () => {
      await waitFor(() => end(), 60000);
      return end()?.[0] ?? 'no end';
    },
    close: () => page.context().close(),
  };
}

const lazyFiles = () =>
  [...stack.engineRequests]
    .filter(([path]) => path.startsWith('/engine/lazy/'))
    .map(([path]) => path);

// Keep the independent idle loader out of both request counts. It can still be fetching
// fonts when the plain view closes, and its cache hits can hide requests by a step.
const plain = await start('about:blank', 0, { idleLoad: false });
await plain.page.waitForTimeout(4000);
const known = new Set(lazyFiles());
check('BL_WARM_UP=0 turns it off', plain.ready && !plain.end());
await plain.close();

{
  const engine = await start('about:blank', 1, { idleLoad: false });
  const ended = await engine.ended();
  check('next to an empty view every step runs', /done/.test(ended), ended);
  await engine.page.waitForTimeout(2000);
  const more = lazyFiles().filter((path) => !known.has(path));
  const read = engine.results.logs.filter((line) => /\[lazy\].*engine thread/.test(line));
  check('no step makes a request', !more.length && !read.length, [...more, ...read].join(', '));
  await engine.close();
}

{
  const engine = await start('about:blank', 1);
  await engine.started();
  const waits = [];
  for (let i = 0; i < 10 && !engine.end(); i++) {
    const begin = Date.now();
    await engine.page.keyboard.press('F3');
    const answered = await waitFor(
      async () =>
        (await engine.page.evaluate(
          () => window.blHost.events.filter((event) => /^unhandled-key:F3/.test(event)).length,
        )) > i,
      10000,
    );
    waits.push(answered ? Date.now() - begin : Number.POSITIVE_INFINITY);
    await engine.page.waitForTimeout(200);
  }
  const during = engine.end();
  check(
    'keys are answered during the warm-up',
    Math.max(...waits) < 1500,
    `${waits.join(', ')} ms`,
  );
  check('it waits while keys come', !during, during?.[0]);
  const ended = await engine.ended();
  check('and goes on after them', /done/.test(ended), ended);
  await engine.close();
}

for (const during of [false, true]) {
  const run = async (warmUp) => {
    const engine = await start(during ? 'about:blank' : siteURL, warmUp);
    if (during) {
      // Without the warm-up as long after the start as it takes there
      if (warmUp) await engine.started();
      else await engine.page.waitForTimeout(1500);
      await load(engine.page, siteURL);
    }
    const [frames, lost, longest] = ((await engine.results.wait('frames', 60000)) ?? '0,0,0')
      .split(',')
      .map(Number);
    const end = engine.end()?.[0];
    await engine.close();
    return { frames, lost, longest, end };
  };
  // In turn, twice each: a busy machine loses frames too
  const runs = { on: [], off: [] };
  for (let i = 0; i < 2; i++) {
    runs.off.push(await run(0));
    runs.on.push(await run(1));
  }
  const name = during ? 'a page opened during it' : 'a page opened with the start';
  check(
    `${name} ends it`,
    runs.on.every(({ end }) => /a page is there/.test(end)),
    runs.on.map(({ end }) => end).join(' | '),
  );
  const lost = (kind) => runs[kind].map((r) => r.lost);
  const text = (kind) =>
    runs[kind]
      .map((r) => `${r.frames} frames, ${r.lost} ms lost, longest ${r.longest} ms`)
      .join('; ');
  check(
    `${name} loses no frames to it`,
    runs.on.every(({ frames }) => frames > 0) &&
      Math.min(...lost('on')) <= Math.max(...lost('off')) + 500,
    `with it ${text('on')}, without ${text('off')}`,
  );
}

if (!fs.existsSync(`${engineDir}/engine.deferred-0.wasm`)) {
  console.log('skip: the engine is not split');
} else {
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const slow = await startStack({
    front: { hold: (path) => (/deferred-\d+\.wasm$/.test(path) ? released : null) },
  });
  const asked = () =>
    [...slow.engineRequests]
      .filter(([path]) => /deferred-\d+\.wasm$/.test(path))
      .reduce((sum, [, count]) => sum + count, 0);
  const engine = await start('about:blank', 1, { servers: slow });
  await engine.page.waitForTimeout(3000);
  check(
    'no thread reads a chunk while they are held back',
    asked() >= 1 && asked() <= HOST_REQUESTS,
    `${asked()} chunk requests waited`,
  );
  const begin = Date.now();
  await load(engine.page, siteURL);
  const shown = await engine.results.wait('shown', 20000);
  const time = Date.now() - begin;
  check('a page opened meanwhile is there at once', shown && time < 5000, `${time} ms`);
  const ended = await engine.ended();
  check('no step ran before them', / there: 0 steps/.test(ended), ended);
  release();
  await engine.close();
}

await browser.close();
finish();
