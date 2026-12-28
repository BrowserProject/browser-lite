// A nested import copies bytes through exports before JSC can collect again.
import { source } from '../fixtures/wasm-bytes.mjs';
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
const { url } = await serve((req, res) => {
  if (req.url === '/worker.js')
    return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`
      ${source}
      onmessage = () => {
        try {
          postMessage('done=' + indexedRun(WebAssembly, 250000));
        } catch (e) {
          postMessage('done=' + e);
        }
      };
      postMessage('ready=yes');
    `);
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><body><script>
    window.worker = new Worker('/worker.js');
    worker.onmessage = (event) => console.log('RESULT ' + event.data);
  </script>`);
});
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url }));
check('worker starts', (await results.wait('ready')) === 'yes');
const memory = () => page.evaluate(() => window.blTest.browser.debug.memory() / 1048576);
const before = await memory();
await evalPage(page, 'worker.postMessage(1)');
const done = await results.wait('done');
check('indexed reads, writes, coercion and trap', done === 'true', done);
const after = await memory();
check(
  'half a million nested calls use bounded memory',
  after - before < 128,
  `${before} to ${after} MiB`,
);
await browser.close();
finish();
