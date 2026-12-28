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
// Equal callback counts. Compare lengths on the same machine, with the
// shortest of three runs so a scheduler pause cannot fail a single sample.
function walkRatio(bytes) {
  const strings = {
    length: (s) => s.length,
    substring: (s, a, b) => s.substring(a, b),
    charCodeAt: (s, i) => s.charCodeAt(i),
  };
  const { walk } = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    'wasm:js-string': strings,
  }).exports;
  function sample(s) {
    const start = performance.now();
    const sum = walk(s, 1024, 0);
    if (sum !== 65 * 1024) throw new Error('wrong sum');
    return performance.now() - start;
  }
  const small = 'A'.repeat(1024);
  const large = 'A'.repeat(65536);
  sample(small);
  const pairs = Array.from({ length: 3 }, () => [sample(small), sample(large)]);
  const best = (index) => Math.min(...pairs.map((pair) => pair[index]));
  return best(1) / best(0);
}

const script = `${source}
stringRun(WebAssembly).then(() => jsTagRun(WebAssembly)).then(report, (e) => report(String(e).replace(/\\s+/g, '_')));`;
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
    if (location.search === '?walk')
      console.log('RESULT ratio=' + (${walkRatio})(stringWalk()));
  </script>`);
});
const stack = await startStack();
const browser = await launch();
const tags = new Map();
for (const native of [true, false]) {
  const page = await browser.newPage();
  const results = collect(page);
  if (native) await page.goto(url);
  else await openHost(page, stack.app({ url: url + '?walk' }));
  for (const key of ['page', 'worker']) {
    const result = await results.wait(key);
    if (native) tags.set(key, result);
    const ok = (result === 'ok' || result === 'absent') && result === tags.get(key);
    check(`${native ? 'native' : 'engine'} string imports in the ${key}`, ok, result);
  }
  if (!native) {
    const ratio = Number(await results.wait('ratio'));
    check('cost of 1024 string callbacks at 64 KiB / 1 KiB', ratio > 0 && ratio < 8, ratio);
  }
  await page.close();
}
await browser.close();
finish();
