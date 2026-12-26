// Pages that use many web workers, as PDF viewers, maps, image editors and ads do:
// - one that starts and ends workers all the time reaches a flat line. The engine memory never
//   shrinks, so what an ended worker leaves has to fit the next one: its stacks (patch 0298), its
//   WebAssembly memories (WasmBridge.cpp), and nothing of its VM stays (patch 0299)
// - workers that only exchange messages with their page do not make the browser grow: WebKit is told
//   of the garbage of the threads (engine/js/thread-garbage.js)
//
//   node tests/core/many-workers-test.mjs [engine-dir]
//   MANY_WORKERS_ROUNDS (default 40) rounds after the first ones
import { readFileSync, readdirSync } from 'node:fs';
import {
  check,
  collect,
  evalPage,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const FIRST_ROUNDS = 60;
const ROUNDS = Number(process.env.MANY_WORKERS_ROUNDS) || 40;
const WORKERS = 10;
const MB = 1 << 20;
// How long the workers of the second part exchange messages before and while the browser is measured
const WARM_UP_MS = 10000;
const MEASURED_MS = 20000;

// Each worker computes a little, with a WebAssembly memory of 4 MB, and answers. Every second one
// ends itself, the page ends the others
const WORKER = `onmessage = async ({ data }) => {
  if (data === 'ping') return postMessage(data);
  const memory = new WebAssembly.Memory({ initial: 64, maximum: 128 });
  new Uint8Array(memory.buffer).fill(data);
  const items = Array.from({ length: 2000 }, (_, i) => ({ i, name: 'item ' + i }));
  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(items)));
  postMessage(data);
  if (data % 2) close();
};`;
const PAGE = `<!doctype html><title>Workers</title><body>Workers<script>
const source = URL.createObjectURL(new Blob([${JSON.stringify(WORKER)}]));
const job = (n) => new Promise((resolve) => {
  const worker = new Worker(source);
  worker.onmessage = () => {
    if (n % 2 === 0) worker.terminate();
    resolve();
  };
  worker.postMessage(n);
});
window.run = async (name, rounds) => {
  for (let round = 0; round < rounds; round++)
    await Promise.all(Array.from({ length: ${WORKERS} }, (_, n) => job(n)));
  console.log('RESULT ' + name + '=done');
};
let messages = 0;
window.exchange = () => {
  for (let n = 0; n < ${WORKERS}; n++) {
    const worker = new Worker(source);
    worker.onmessage = () => {
      messages++;
      worker.postMessage('ping');
    };
    worker.postMessage('ping');
  }
};
window.report = (name) => console.log('RESULT ' + name + '=' + messages);
</script>`;
const { url } = await serve((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});

// Private memory in MB of the browser's process with the most of it, the one with the page
function browserMemory() {
  let most = 0;
  for (const id of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const status = readFileSync(`/proc/${id}/status`, 'utf8');
      if (Number(id) === process.pid) continue;
      most = Math.max(most, Number(/^RssAnon:\s+(\d+)/m.exec(status)?.[1] ?? 0) / 1024);
    } catch {
      // It ended meanwhile
    }
  }
  return Math.round(most);
}

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
check('host page starts', await openHost(page, stack.app({ url })));

const run = async (name, rounds) => {
  await evalPage(page, `run('${name}', ${rounds})`);
  const done = await results.wait(name, 120000);
  // The threads of the last round end, and a full GC takes what the page left of its workers
  await page.waitForTimeout(1000);
  await page.evaluate(() => window.blTest.memory(1));
  await page.waitForTimeout(1000);
  const { engine, used } = await page.evaluate(() => {
    const { debug } = window.blTest.browser;
    return { engine: debug.memory(), used: debug.memoryUsed() };
  });
  return { done, engine: engine / MB, used: used / MB };
};
await page.waitForTimeout(3000);
const first = await run('first', FIRST_ROUNDS);
const last = await run('last', ROUNDS);
check('every worker answers', first.done === 'done' && last.done === 'done');
const count = ROUNDS * WORKERS;
check(
  `${count} more workers need no more engine memory`,
  last.engine - first.engine <= 48,
  `${first.engine.toFixed(0)} -> ${last.engine.toFixed(0)} MB after ${FIRST_ROUNDS} rounds of ${WORKERS}`,
);
check(
  'ended workers leave nothing behind',
  last.used - first.used <= 2,
  `${first.used.toFixed(1)} -> ${last.used.toFixed(1)} MB allocated`,
);

if (process.platform === 'linux') {
  await evalPage(page, 'exchange()');
  await page.waitForTimeout(WARM_UP_MS);
  const before = browserMemory();
  await evalPage(page, `report('before')`);
  await page.waitForTimeout(MEASURED_MS);
  const after = browserMemory();
  await evalPage(page, `report('after')`);
  const messages = Number(await results.wait('after')) - Number(await results.wait('before'));
  check('the workers go on', messages > 1000, `${messages} messages in ${MEASURED_MS / 1000} s`);
  check(
    'messages do not make the browser grow',
    after - before <= 120,
    `${before} -> ${after} MB in ${MEASURED_MS / 1000} s`,
  );
}

await browser.close();
finish();
