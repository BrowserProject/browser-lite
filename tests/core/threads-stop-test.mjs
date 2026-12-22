// The end of the engine's threads (Module.blShutdown, engine/src/ThreadStop.cpp): before the core
// terminates the web workers, every thread that waits in WebAssembly returns to the event loop of
// its worker. Safari does not end a worker in such a wait, and the memory of each engine stayed.
// The test keeps the workers alive and asks each for an answer, which a waiting one cannot give.
//
//   node tests/core/threads-stop-test.mjs [engine-dir]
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
const { url: pageURL } = await serve((_req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end('<!doctype html><title>Page</title>Page<script>console.log("RESULT loaded=1")</script>'),
);
const stack = await startStack({ token: 'threads-stop-token-0123456789abcdef' });
const browser = await launch();
const page = await browser.newPage();
await page.addInitScript(() => {
  window.engineWorkers = [];
  window.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options);
      if (String(url).endsWith('/engine.js')) window.engineWorkers.push(this);
    }
    terminate() {}
  };
});
const results = collect(page);
check('browser starts', await openHost(page, stack.app({ url: pageURL })));
check('page loaded', (await results.wait('loaded')) === '1');

// Writing no files is the only request every engine worker answers. One after the other: a thread
// that waits for the lock of another one would not answer after the end
const answers = (ms) =>
  page.evaluate(async (ms) => {
    const list = [];
    for (const [index, worker] of window.engineWorkers.entries()) {
      const id = `test-${ms}-${index}`;
      list.push(
        await new Promise((resolve) => {
          worker.addEventListener('message', (event) => {
            if (event.data?.blFilesWritten === id) resolve(true);
          });
          worker.postMessage({ blWriteFiles: id, files: [] });
          setTimeout(resolve, ms, false);
        }),
      );
    }
    return list;
  }, ms);
const count = (list) => list.filter(Boolean).length;
const running = await answers(1000);
check(
  'while the engine runs, some of its threads wait and do not answer',
  count(running) < running.length,
  `${count(running)} of ${running.length} answer`,
);
const took = await page.evaluate(async () => {
  const start = performance.now();
  await window.blTest.browser.destroy();
  return performance.now() - start;
});
const stopped = await answers(10000);
check(
  'after the end of the engine no thread waits: every worker answers',
  count(stopped) === stopped.length,
  `${count(stopped)} of ${stopped.length} answer, destroy() took ${Math.round(took)} ms`,
);

await browser.close();
finish();
