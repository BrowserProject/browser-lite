// String constants and builtins must resolve in the host compiler, also in a worker.
import { source } from '../fixtures/wasm-bytes.mjs';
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
const script = `${source}
stringRun(WebAssembly).then(report, (e) => report(String(e).replace(/\\s+/g, '_')));`;
const { url } = await serve((req, res) => {
  if (req.url === '/worker.js')
    return res
      .writeHead(200, { 'Content-Type': 'text/javascript' })
      .end(`const report = (value) => postMessage(value);\n${script}`);
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><body><script>
    const worker = new Worker('/worker.js');
    worker.onmessage = (e) => console.log('RESULT worker=' + e.data);
    const report = (value) => console.log('RESULT page=' + value);
    ${script}
  </script>`);
});
const stack = await startStack();
const browser = await launch();
for (const native of [true, false]) {
  const page = await browser.newPage();
  const results = collect(page);
  if (native) await page.goto(url);
  else await openHost(page, stack.app({ url }));
  for (const key of ['page', 'worker']) {
    const result = await results.wait(key);
    check(`${native ? 'native' : 'engine'} string imports in the ${key}`, result === 'ok', result);
  }
  await page.close();
}
await browser.close();
finish();
