// Valid files of a different engine can have the same ABI. The immutable URL and
// compressed variants have to agree with the engine before the switch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { tempDir } from '../lib/processes.mjs';

const root = tempDir('release');
let dir = path.join(root, 'engine');
const manifest = (...args) =>
  execFileSync(process.execPath, ['tools/engine-manifest.mjs', dir, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
const write = (file, value) => writeFileSync(path.join(dir, file), value);
mkdirSync(path.join(dir, 'lazy'), { recursive: true });
for (const file of [
  'engine.js',
  'engine.data',
  'engine.wasm',
  'engine.deferred-0.wasm',
  'lazy/font',
])
  write(file, file);
const target = path.join(root, manifest('--hash'));
renameSync(dir, target);
dir = target;
manifest();
write('engine.js.gz', gzipSync('engine.js'));
write('engine.wasm.br', brotliCompressSync('engine.wasm'));
manifest('--check');
for (const file of ['engine.js', 'engine.deferred-0.wasm', 'lazy/font']) {
  write(file, 'old bytes');
  assert.throws(() => manifest('--check'), /Wrong (engine folder hash|compressed contents)/);
  write(file, file);
}
write('engine.wasm.br', brotliCompressSync('different module'));
assert.throws(() => manifest('--check'), /Wrong compressed contents/);
write('engine.wasm.br', brotliCompressSync('engine.wasm'));
write('manifest.json', '{"files":{}}');
assert.throws(() => manifest('--check'), /Wrong engine manifest/);
console.log('ok   engine folder, manifest and precompressed files agree');
