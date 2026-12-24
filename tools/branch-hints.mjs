// Records which branches of the engine nearly always go one way (engine/branch-hints.txt,
// tools/branch-hints-file.mjs): the core's test host page in Chromium loads local benchmarks and
// real sites with an engine.wasm that counts its branches (tools/branch-counts.mjs), scrolls them
// and reads the counters. Also which functions run most often (engine/frequent-functions.txt), where
// tools/stack-guards.mjs should rather not put a guard. Run it when much of the engine changed (a WebKit update); until then
// changed functions only miss their hints. Needs a build with function names, not a package.
//
//   node tools/branch-hints.mjs <engine-dir> [--out engine/branch-hints.txt]
//        [--frequent engine/frequent-functions.txt] [url...]
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { launch, root, SWIFTSHADER, serve, startStack, tempDir } from '../tests/lib/index.mjs';
import { withBranchCounts } from './branch-counts.mjs';
import { writeBranchHints } from './branch-hints-file.mjs';
import { writeFrequentFunctions } from './hot-functions-file.mjs';
import { functionBranches } from './wasm-binary.mjs';

// A branch gets a hint when it ran often enough and at most this share went the other way
const RARE = 0.02;
const MIN_RUNS = 32;

const BENCHMARKS = ['jsbench.html', 'paintbench.html'];
const SITES = [
  'https://en.wikipedia.org/wiki/Switzerland',
  'https://www.20min.ch/',
  'https://github.com/WebKit/WebKit',
  'https://www.youtube.com/',
  'https://www.spiegel.de/',
  'https://developer.mozilla.org/de/docs/Web/HTML',
  'https://www.reddit.com/',
];

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: path.join(root, 'engine', 'branch-hints.txt') },
    frequent: { type: 'string', default: path.join(root, 'engine', 'frequent-functions.txt') },
  },
});
const [engineDir, ...urls] = positionals;
if (!engineDir) {
  console.error('Usage: branch-hints.mjs <engine-dir> [--out file] [url...]');
  process.exit(2);
}

const original = readFileSync(path.join(engineDir, 'engine.wasm'));
const counted = withBranchCounts(original);
const engine = path.join(tempDir('branch-engine'), 'engine');
mkdirSync(engine);
for (const name of readdirSync(engineDir))
  if (/^(engine\.(js|data|deferred-\d+\.wasm)|lazy)$/.test(name))
    symlinkSync(path.resolve(engineDir, name), path.join(engine, name));
writeFileSync(path.join(engine, 'engine.wasm'), counted.bytes);

const bench = await serve((req, res) => {
  const name = BENCHMARKS.find((file) => req.url === `/${file}`);
  res.writeHead(name ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(name && readFileSync(path.join(root, 'tests', 'bench', name)));
});
const stack = await startStack({ engine });
const taken = new Float64Array(counted.branches);
const run = new Float64Array(counted.branches);
const calls = new Float64Array(counted.functions);

async function record(url) {
  const browser = await launch({ args: SWIFTSHADER });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(stack.app({ url }));
    if (!(await page.evaluate(() => window.blHost.ready))) throw new Error('engine did not start');
    await page
      .waitForFunction(() => window.blTest.flags.loaded, null, { timeout: 120000 })
      .catch(() => {});
    await page.waitForTimeout(url.startsWith(bench.url) ? 20000 : 8000);
    await page.mouse.move(640, 400);
    for (let step = 0; step < 40; step++) {
      await page.mouse.wheel(0, step < 25 ? 120 : -200);
      await page.waitForTimeout(60);
    }
    const text = await page.evaluate(
      async ({ base, size }) => {
        const { module } = window.blTest.browser.debug;
        const counts = new Uint8Array(module.blHeap().buffer, base, size).slice();
        return new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
          reader.readAsDataURL(new Blob([counts]));
        });
      },
      { base: counted.base, size: 8 * counted.branches + 4 * counted.functions },
    );
    const data = Buffer.from(text, 'base64');
    for (let i = 0; i < counted.branches; i++) {
      taken[i] += data.readUInt32LE(8 * i);
      run[i] += data.readUInt32LE(8 * i + 4);
    }
    for (let i = 0; i < counted.functions; i++)
      calls[i] += data.readUInt32LE(8 * counted.branches + 4 * i);
    console.log(`${url}: counted`);
  } catch (error) {
    console.log(`${url}: skipped, ${error.message.split('\n')[0]}`);
  } finally {
    await browser.close();
  }
}
for (const url of urls.length ? urls : [...BENCHMARKS.map((name) => bench.url + name), ...SITES])
  await record(url);

let next = 0;
const functions = [];
const called = [];
for (const [number, { name, branches }] of [...functionBranches(original)].entries()) {
  if (name) called.push({ name, calls: calls[number] });
  const hints = [];
  for (let branch = 0; branch < branches.length; branch++, next++) {
    if (run[next] < MIN_RUNS) continue;
    const share = taken[next] / run[next];
    if (share <= RARE || share >= 1 - RARE) hints.push({ branch, likely: share > 0.5 });
  }
  if (name && hints.length) functions.push({ name, branches: branches.length, hints });
}
writeBranchHints(options.out, functions);
writeFrequentFunctions(options.frequent, called);
console.log(`${functions.length} functions in ${options.out}`);
process.exit(0);
