// A packaged engine has compressed scripts beside engine.js. Firefox must get
// the worker hooks even when the server prefers a compressed response.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { tempDir } from '../lib/processes.mjs';

process.env.BL_BROWSER = 'firefox';
const { engineForWorkerCalls } = await import('../lib/workers.mjs');
const engine = tempDir('worker-engine');
const script = 'self.test = true;';
fs.writeFileSync(path.join(engine, 'engine.js'), script);
fs.writeFileSync(path.join(engine, 'engine.js.br'), brotliCompressSync(script));
fs.writeFileSync(path.join(engine, 'engine.js.gz'), gzipSync(script));
fs.writeFileSync(path.join(engine, 'engine.wasm.gz'), gzipSync('module'));

const site = engineForWorkerCalls(engine, path.join(tempDir('worker-site'), 'engine'));
const instrumented = fs.readFileSync(path.join(site, 'engine.js'), 'utf8');
assert.ok(instrumented.startsWith(script) && instrumented.includes('bl-test-workers'));
assert.deepEqual(fs.readdirSync(site).sort(), ['engine.js', 'engine.wasm.gz']);
console.log('ok   compressed engine scripts cannot bypass the Firefox worker hooks');
