// An engine that ends while its web workers still load engine.js (blEndOnceRunning in
// engine/js/workers.js, #890): Firefox's content process crashed when a debugger watched the page,
// which Playwright does. The start is ended by a failed download of engine.wasm shortly after it
// created the workers of its pool, at another moment each time.
//
//   node tests/core/worker-end-test.mjs [engine-dir]
import { check, finish, launch, startStack, timeLimit } from '../lib/index.mjs';

timeLimit();
const STARTS = 60;
// The script compiles sooner or later depending on the machine
const delayOf = (start) => (start % 20) * 10;
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
await page.goto(stack.app({ manual: '1' }));

/** Starts the engine and ends it `delay` ms after it made its last worker; the workers left. */
const endedStart = (delay) =>
  page.evaluate(async (delay) => {
    const { fetch, Worker } = window;
    const workers = [];
    let lastMade;
    const made = new Promise((resolve) => {
      window.Worker = class extends Worker {
        constructor(...options) {
          super(...options);
          workers.push(this);
          clearTimeout(lastMade);
          lastMade = setTimeout(resolve, delay);
        }
      };
    });
    window.fetch = (url, init) =>
      String(url).endsWith('engine.wasm')
        ? made.then(() => new Response('', { status: 404 }))
        : fetch(url, init);
    try {
      const code = await window.blHost.start().catch((error) => error.code);
      return { code, workers: workers.length };
    } finally {
      Object.assign(window, { fetch, Worker });
    }
  }, delay);

const ends = [];
let crash = '';
for (let start = 0; start < STARTS && !crash; start++)
  await endedStart(delayOf(start)).then(
    (end) => ends.push(end),
    (error) => {
      crash = `start ${start + 1}, ended after ${delayOf(start)} ms: ${error.message.split('\n')[0]}`;
    },
  );
check(`the page survives ${STARTS} starts that end while their workers load`, !crash, crash);
check(
  'each ended with its workers made',
  ends.every(({ code, workers }) => code === 'engine-missing' && workers > 0),
  JSON.stringify(ends[0]),
);
if (!crash)
  check(
    'and the next start works',
    await page.evaluate(() => window.blHost.start().catch((error) => error.message)),
  );
await browser.close();
finish();
