// The next document may reuse unlinked bytecode, with fresh globals, within the HTTP cache
// partition. The script always comes from the same URL, also on the other top site.
import {
  check,
  collect,
  finish,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();

let version = 1;
// Modules can run after load. Hold the document open until the module has run.
let gate = Promise.withResolvers();
const { url } = await serve((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/hold') {
    gate.promise.then(() => res.writeHead(204).end());
    return;
  }
  if (req.url === '/done') {
    gate.resolve();
    res.writeHead(204).end();
    return;
  }
  if (req.url === '/script.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(`/*${'x'.repeat(4096)}*/
      function run() { return window.input + ${version}; }
      if (self === top) console.log('RESULT script=' + run());
      else parent.postMessage(run(), '*');`);
    return;
  }
  res.setHeader('Content-Type', 'text/html');
  if (req.url === '/8') {
    res.end(`<!doctype html><title>Frame</title>
      <script>addEventListener('message', e => console.log('RESULT script=' + e.data))</script>
      <iframe src="${url}child"></iframe>`);
    return;
  }
  const n = req.url === '/child' ? 8 : Number(req.url.slice(1));
  const module = n >= 6 ? `type="module" onload="fetch('/done')"` : '';
  res.end(`<!doctype html><title>Page ${n}</title>
    ${module ? '<img src="/hold">' : ''}
    <script>window.input = ${n}</script>
    <script ${module} src="${url}script.js"></script>`);
});

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
check('host starts', await openHost(page, stack.app({ url: `${url}1`, log: '1' })));

async function visit(n, site, hit) {
  if (n > 1) {
    gate = Promise.withResolvers();
    results.clear();
    results.logs.length = 0;
    await load(page, `${site}${n}`);
  }
  const value = await results.wait('script');
  const done = await waitFor(() => results.logs.some((line) => line.includes('finished loading')));
  const reused = results.logs.some((line) => line.includes('Reused bytecode for 1 script'));
  check(`page ${n} runs in its own global`, done && value === String(n + version), String(value));
  check(`page ${n} ${hit ? 'reuses' : 'compiles'} the script`, reused === hit);
}

await visit(1, url, false);
await visit(2, url, true);
version++;
await visit(3, url, false);
const other = url.replace('127.0.0.1', 'localhost');
await visit(4, other, false);
await visit(5, other, true);
// Same bytes as a module, then the same module under a different frame site.
await visit(6, other, false);
await visit(7, other, true);
await visit(8, other, false);

await browser.close();
finish();
