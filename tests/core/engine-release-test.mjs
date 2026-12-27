// The end of the engine lets go of its memory, its code and its instances even while the page
// still holds one of its callbacks (Module.blShutdown, engine/js/engine-pre.js, #801). In the
// back-forward cache of Safari every callback that still waits stays, and with it the engine
// stayed: about 400 MB for each start in a tab. No host of Playwright has that cache, so the test
// keeps all callbacks of timers itself. The same with an end while the page main thread
// instantiates a chunk of deferred code (engine/js/deferred.js): it must not keep the instance.
// WebKit collects the engine without being asked, as nothing does there in a page that was left
// (blCollectEngine in engine/js/thread-garbage.js).
//
//   node tests/core/engine-release-test.mjs [engine-dir]
import fs from 'node:fs';
import path from 'node:path';
import {
  BROWSER,
  check,
  collect,
  engineDir,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();
const { url } = await serve((_req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end('<!doctype html><title>Page</title>Page<script>console.log("RESULT loaded=1")</script>'),
);
const stack = await startStack();
const browser = await launch();
// Runs in the host page before its scripts: keeps the callbacks and notes the parts of the engine.
// With holdChunks the instances of the deferred chunks arrive only after window.releaseChunks().
function watchEngine(holdChunks) {
  window.callbacks = [];
  const timer = window.setTimeout;
  window.setTimeout = (callback, ...rest) => {
    window.callbacks.push(callback);
    return timer(callback, ...rest);
  };
  const parts = [];
  window.heldChunks = 0;
  const released = new Promise((resolve) => {
    window.releaseChunks = resolve;
  });
  const note = (name, part) => {
    parts.push([name, new WeakRef(part)]);
    return part;
  };
  window.engineParts = () => parts.filter(([, part]) => part.deref()).map(([name]) => name);
  WebAssembly.Memory = new Proxy(WebAssembly.Memory, {
    // The shared one: the engine makes others to have itself collected
    construct: (target, args) => {
      const memory = Reflect.construct(target, args);
      return args[0].shared ? note('memory', memory) : memory;
    },
  });
  for (const [method, name] of [
    ['compileStreaming', 'module'],
    ['compile', 'module'],
    ['instantiate', 'instance'],
  ]) {
    const original = WebAssembly[method];
    WebAssembly[method] = async (...args) => {
      const part = note(name, await original.apply(WebAssembly, args));
      if (holdChunks && args[1]?.bl_primary) {
        window.heldChunks++;
        await released;
      }
      return part;
    };
  }
}

const parts = (page) => page.evaluate(() => [...new Set(window.engineParts())].sort().join());

async function run(name, holdChunks, end) {
  const page = await browser.newPage();
  await page.addInitScript(watchEngine, holdChunks);
  const results = collect(page);
  check(`${name}: browser starts`, await openHost(page, stack.app({ url })));
  check(`${name}: page loaded`, (await results.wait('loaded')) === '1');
  check(
    `${name}: the engine runs`,
    (await parts(page)) === 'instance,memory,module',
    await parts(page),
  );
  check(
    `${name}: a callback of the engine is kept`,
    await page.evaluate(() => window.callbacks.some((callback) => /refill/.test(callback))),
  );
  await end(page);
  let left = '';
  for (let tries = 0; tries < 20; tries++) {
    if (BROWSER !== 'webkit') await page.requestGC();
    left = await parts(page);
    if (!left) break;
    await page.waitForTimeout(250);
  }
  check(`${name}: nothing of the engine is left`, left === '', left);
  await page.close();
}

await run('end', false, (page) => page.evaluate(() => window.blTest.browser.destroy()));
if (fs.existsSync(path.join(engineDir, 'engine.deferred-0.wasm')))
  await run('end while a chunk is instantiated', true, async (page) => {
    await page.waitForFunction(() => window.heldChunks > 0);
    await page.evaluate(() => {
      window.blTest.browser.destroy();
      window.releaseChunks();
    });
  });
await browser.close();
finish();
