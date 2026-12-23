// Deep recursion of page scripts goes on in the interpreter when compiled code runs out of the
// host's machine stack (engine/jit/WasmJIT.cpp, #800): React's recursion over 5000 levels, plain
// recursion with many values, and recursion through C++. WebKit gets the thread stack of an
// iPhone (512 KB, on Linux it takes the process's limit), where these stopped with a RangeError.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { webkit } from 'playwright';
import {
  BROWSER,
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  tempDir,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();
const html = readFileSync(new URL('../fixtures/deep-recursion.html', import.meta.url));
const { url } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
});

function smallStacks() {
  const script = path.join(tempDir('webkit'), 'webkit.sh');
  const executable = process.env.WEBKIT_PATH || webkit.executablePath();
  writeFileSync(script, `#!/bin/sh\nulimit -s 512\nexec '${executable}' "$@"\n`, { mode: 0o755 });
  return { executablePath: script };
}

const stack = await startStack();
const browser = await launch(BROWSER === 'webkit' ? smallStacks() : {});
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
