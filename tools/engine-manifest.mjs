// The folder name covers engine files and lazy resources. The manifest lists the files
// for the start and deferred code. Check both before a demo publishes immutable URLs.
//
//   node tools/engine-manifest.mjs <engine-folder> [--hash|--check]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { pins, version } from './pins.mjs';

const [dir, mode = '--write'] = process.argv.slice(2);
if (!dir || !['--hash', '--check', '--write'].includes(mode)) {
  console.error('Usage: engine-manifest.mjs <engine-folder> [--hash|--check]');
  process.exit(2);
}

const chunks = readdirSync(dir)
  .filter((name) => /^engine\.deferred-\d+\.wasm$/.test(name))
  .sort((a, b) => Number(a.match(/\d+/)) - Number(b.match(/\d+/)));
const files = {};
const hash = createHash('sha256');
const names = ['engine.js', 'engine.wasm', ...chunks, 'engine.data'];
if (mode !== '--write') {
  for (const entry of readdirSync(path.join(dir, 'lazy'), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile() && !/\.(br|gz|dcz)$/.test(entry.name))
      names.push(path.relative(dir, path.join(entry.parentPath, entry.name)));
  }
  names.sort();
}
for (const name of names) {
  const file = path.join(dir, name);
  const data = readFileSync(file);
  const sha256 = createHash('sha256').update(data).digest('hex');
  if (!name.startsWith('lazy/')) files[name] = { sha256, size: data.length };
  hash.update(`${sha256}  ./${name}\n`);
  if (mode === '--check') {
    for (const [suffix, decode] of [
      ['.br', brotliDecompressSync],
      ['.gz', gunzipSync],
    ]) {
      if (existsSync(file + suffix) && !decode(readFileSync(file + suffix)).equals(data))
        throw new Error(`Wrong compressed contents of ${file}${suffix}`);
    }
  }
}

const id = hash.digest('hex').slice(0, 12);
const manifestPath = path.join(dir, 'manifest.json');
if (mode === '--hash') console.log(id);
else if (mode === '--check') {
  assert.equal(path.basename(dir), id, 'Wrong engine folder hash');
  assert.deepEqual(
    JSON.parse(readFileSync(manifestPath, 'utf8')).files,
    files,
    'Wrong engine manifest',
  );
} else {
  const manifest = {
    name: 'browser-lite-engine',
    version,
    webkit: { tag: pins.WEBKIT_TAG, commit: pins.WEBKIT_COMMIT },
    emsdk: pins.EMSDK_VERSION,
    files,
    requires: { crossOriginIsolated: true, sameOriginScript: true },
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
