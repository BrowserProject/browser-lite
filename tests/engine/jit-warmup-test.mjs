// The JIT's warm-up (engine/jit/WasmJIT.cpp warmUpFires, docs/jit.md): runs
// tests/engine/pages/jit-warmup.html in the engine (node) with BL_JIT=2 and reads the compiles in
// the JIT's log. A large function whose loop ran a few thousand times and a mid-sized one called a
// few thousand times stay interpreted, the same large function with millions of iterations and a
// small hot function compile, and so does a large function whose loop runs long iterations in the
// interpreter, although it fires seldom (its time in the interpreter counts, sampled at
// safepoints; by its fires alone it stayed interpreted). Before, a large function compiled after
// 2000 iterations (4 fires), whatever its size: React and Next.js code ran 1.5 times slower than
// without the JIT. Every function that compiled by its fires fired as often as warmUpFires below
// (the engine's, with its base); a small function called 1500 times compiles only where that
// base asks for less than that, one called 20 times never. The test runs once with the default
// base and once more with BL_JIT_WARMUP_BASE=16, which lets the small one compile.
//   node tests/engine/jit-warmup-test.mjs [engine-dir]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { enginePath, runEngine } from './engine-node.mjs';

// WasmJIT.cpp: defaultWarmUpBase, maximumWarmUpFires and warmUpFires
const DEFAULT_BASE = 64;
const MAXIMUM_FIRES = 512;
const base = Number(process.env.BL_JIT_WARMUP_BASE || DEFAULT_BASE);
const warmUpFires = (bytecodeSize) => Math.min(base + Math.floor(bytecodeSize / 6), MAXIMUM_FIRES);
// Calls of a function per fire of the interpreter's counter (JSC's thresholdForJITAfterWarmUp
// over the increments of an entry and a return)
const CALLS_PER_FIRE = 50;
const OFTEN_CALLS = 1500;
const OTHER_BASE = 16;

process.env.BL_JIT = '2';
const compiles = new Map();
const COLD = ['bigOnce', 'warmMid', 'smallRare'];
const HOT = ['bigHot', 'hot', 'driveHot', 'vmLoop'];

function expected() {
  let s = 0;
  for (let i = 0; i < 5000; i++) s = (s + i) | 0;
  let mid = 0;
  for (let i = 0; i < 3000; i++) mid = (mid + ((i + 1) | 0)) | 0;
  let big = 0;
  for (let i = 0; i < 3000000; i++) big = (big + i) | 0;
  let drive = 0;
  for (let i = 0; i < 500000; i++) drive = ((drive + i) * 3 + 1) | 0;
  let vm = 0;
  for (let i = 0; i < 40000; i++) {
    let v = i;
    for (let k = 0; k < 200; k++) v = ((v * 3 + 1) | 0) ^ 7;
    vm = (vm + v) | 0;
  }
  let often = 0;
  for (let i = 0; i < OFTEN_CALLS; i++) often = ((often + i) * 3 + 1) | 0;
  let rare = 0;
  for (let i = 0; i < 20; i++) rare = ((rare + i) * 3 + 1) | 0;
  return [s, s, s, mid, big, drive, vm, often, rare].join(',');
}

const timer = setTimeout(() => {
  console.log('ERROR: no result within 120 s');
  process.exit(1);
}, 120000);

function check() {
  const failures = [];
  for (const name of COLD)
    if (compiles.has(name)) failures.push(`${name} compiled although it ran only briefly`);
  for (const name of HOT)
    if (!compiles.has(name)) failures.push(`${name} stayed interpreted although it ran long`);
  for (const [name, { size, fires, interpreted }] of compiles) {
    // By its fires, not by its sampled time (vmLoop)
    if (interpreted === 0 && fires !== warmUpFires(size))
      failures.push(
        `${name} (${size} bytes) compiled after ${fires} fires, not ${warmUpFires(size)}`,
      );
  }
  // smallOften is the code of hot: whether 1500 calls reach its warm-up, with a margin
  const hot = compiles.get('hot');
  if (hot) {
    const calls = warmUpFires(hot.size) * CALLS_PER_FIRE;
    if (calls < OFTEN_CALLS * 0.8 && !compiles.has('smallOften'))
      failures.push(`smallOften stayed interpreted, its warm-up is about ${calls} calls`);
    if (calls > OFTEN_CALLS * 1.25 && compiles.has('smallOften'))
      failures.push(`smallOften compiled, its warm-up is about ${calls} calls`);
  }
  return failures;
}

await runEngine({
  enginePath: enginePath(process.argv[2]),
  html: readFileSync(new URL('pages/jit-warmup.html', import.meta.url), 'utf8'),
  url: 'file:///jit-warmup/',
  width: 200,
  height: 200,
  onPrintErr(text) {
    const match =
      /\[jit\] (\w+)#\w+:\[[^,]*, \w+, (\d+)[^\]]*\]: \d+ bytes, \d+ branch hints, function [1-9].*warm after (\d+) fires, \d+ general calls from compiled code and (\d+) ms interpreted/.exec(
        text,
      );
    if (match)
      compiles.set(match[1], {
        size: Number(match[2]),
        fires: Number(match[3]),
        interpreted: Number(match[4]),
      });
  },
  onConsole(message) {
    if (!message.startsWith('JIT-WARMUP done ')) return;
    clearTimeout(timer);
    // The log of the last compiles may come after the console message
    setTimeout(() => {
      const failures = check();
      const results = message.slice('JIT-WARMUP done '.length);
      if (results !== expected()) failures.push(`results ${results}, expected ${expected()}`);
      for (const failure of failures) console.log(`ERROR (base ${base}): ${failure}`);
      console.log(
        `Base ${base}, compiled: ${[...compiles.keys()].filter((name) => name !== 'eval').join(', ')}`,
      );
      if (!failures.length && !process.env.BL_JIT_WARMUP_BASE) {
        try {
          execFileSync(process.execPath, process.argv.slice(1), {
            stdio: 'inherit',
            env: { ...process.env, BL_JIT_WARMUP_BASE: String(OTHER_BASE) },
          });
        } catch {
          process.exit(1);
        }
      }
      process.exit(failures.length ? 1 : 0);
    }, 500);
  },
});
