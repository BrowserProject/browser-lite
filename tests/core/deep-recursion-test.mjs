// Deep recursion of page scripts goes on in the interpreter when compiled code runs out of the
// host's machine stack (engine/jit/WasmJIT.cpp, #800): React's recursion over 5000 levels, plain
// recursion with many values, and recursion through C++. With the thread stack of an iPhone, which
// WebKit gets in all tests (lib/browser.mjs), these stopped with a RangeError.
import { readFileSync } from 'node:fs';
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
const html = readFileSync(new URL('../fixtures/deep-recursion.html', import.meta.url));
const { url } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
});

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url }));
check('the page ran to its end', (await results.wait('done')) === 'yes');
for (const name of ['react', 'wide', 'again'])
  check(`${name}: 5000 levels`, results.get(name) === '5000', results.get(name));
for (const name of ['sorting', 'getting'])
  check(`${name}: 40 levels through C++`, results.get(name) === '40', results.get(name));
await browser.close();
finish();
