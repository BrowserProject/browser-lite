// The end of the engine lets go of its memory, its code and its instances even while the page
// still holds one of its callbacks (Module.blShutdown, engine/js/engine-pre.js, #801). In the
// back-forward cache of Safari every callback that still waits stays, and with it the engine
// stayed: about 400 MB for each start in a tab. No host of Playwright has that cache, so the test
// keeps all callbacks of timers itself.
//
//   node tests/core/engine-release-test.mjs [engine-dir]
import {
  check,
  collect,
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
const page = await browser.newPage();
await page.addInitScript(() => {
  window.callbacks = [];
  const timer = window.setTimeout;
  window.setTimeout = (callback, ...rest) => {
    window.callbacks.push(callback);
    return timer(callback, ...rest);
  };
  const parts = [];
  const note = (name, part) => {
    parts.push([name, new WeakRef(part)]);
    return part;
  };
  window.engineParts = () => parts.filter(([, part]) => part.deref()).map(([name]) => name);
  WebAssembly.Memory = new Proxy(WebAssembly.Memory, {
    construct: (target, args) => note('memory', Reflect.construct(target, args)),
  });
  for (const [method, name] of [
    ['compileStreaming', 'module'],
    ['compile', 'module'],
    ['instantiate', 'instance'],
  ]) {
    const original = WebAssembly[method];
    WebAssembly[method] = async (...args) => note(name, await original.apply(WebAssembly, args));
  }
});
const results = collect(page);
check('browser starts', await openHost(page, stack.app({ url })));
check('page loaded', (await results.wait('loaded')) === '1');
const parts = () => page.evaluate(() => [...new Set(window.engineParts())].sort().join());
check('the engine runs', (await parts()) === 'instance,memory,module', await parts());
check(
  'a callback of the engine is kept',
  await page.evaluate(() => window.callbacks.some((callback) => /refill/.test(callback))),
);

await page.evaluate(() => window.blTest.browser.destroy());
let left = '';
for (let tries = 0; tries < 20; tries++) {
  await page.requestGC();
  left = await parts();
  if (!left) break;
  await page.waitForTimeout(250);
}
check('after its end nothing of the engine is left', left === '', left);

await browser.close();
finish();
