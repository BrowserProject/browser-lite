// Compiled code shared between CodeBlocks of the same code (engine/jit/WasmJIT.cpp wasmJITInstall,
// docs/jit.md): runs tests/engine/pages/jit-shared-code.html in the engine (node) with BL_JIT=2.
// The same script runs in two same-origin frames, one after the other: each frame gets the results
// of its own globals, constants and arrays, and the second frame's compiles of the script's
// functions reuse the modules of the first (the JIT logs "module reused").
//   node tests/engine/jit-shared-code-test.mjs [engine-dir]
import { readFileSync } from 'node:fs';
import { enginePath, runEngine } from './engine-node.mjs';

process.env.BL_JIT = '2';
// Compiles of the script's functions (shared*, SharedPoint) by frame order, and their reuses
const compiles = [];

function expected(tag) {
  let r = 0;
  for (let k = 0; k < 60; k++) {
    let s = 0;
    for (let i = 0; i < 2000; i++) s = (s + ((i * 3 + tag + i + tag) | 0)) | 0;
    r = (r + s) | 0;
  }
  return `${r}:${60 * 2000}`;
}

const timer = setTimeout(() => {
  console.log('ERROR: no result within 120 s');
  process.exit(1);
}, 120000);

await runEngine({
  enginePath: enginePath(process.argv[2]),
  html: readFileSync(new URL('pages/jit-shared-code.html', import.meta.url), 'utf8'),
  url: 'file:///jit-shared-code/',
  width: 200,
  height: 200,
  onPrintErr(text) {
    const match =
      /\[jit\] ([Ss]hared\w*)#\w+:.*: \d+ bytes, \d+ branch hints, function [1-9]\d*(, module reused)?/.exec(
        text,
      );
    if (match) compiles.push({ name: match[1], reused: Boolean(match[2]) });
  },
  onConsole(message) {
    if (!message.startsWith('JIT-SHARED done ')) return;
    clearTimeout(timer);
    // The log of the last compiles may come after the console message
    setTimeout(() => {
      let failed = false;
      const results = message.slice('JIT-SHARED done '.length);
      const want = `${expected(1)};${expected(2)}`;
      if (results !== want) {
        console.log(`ERROR: results ${results}, expected ${want}`);
        failed = true;
      }
      // Every function compiles in each frame; the second frame's compiles of the same bytes
      // reuse the first frame's modules
      const reused = compiles.filter((compile) => compile.reused).map((compile) => compile.name);
      for (const name of ['sharedStep', 'sharedLoop', 'SharedPoint'])
        if (!reused.includes(name)) {
          console.log(`ERROR: ${name} did not reuse the first frame's module`);
          failed = true;
        }
      console.log(
        `Compiles: ${compiles.length}, modules reused: ${reused.length} (${reused.join(', ')})`,
      );
      process.exit(failed ? 1 : 0);
    }, 500);
  },
});
