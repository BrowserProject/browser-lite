// Makes a folder of delivered files smaller:
//  1. removes the "name" section of the .wasm files (function names, only for stack traces,
//     about 10% of the size)
//  2. puts .br and .gz next to files of 1 KB and more; the server delivers them directly
//     (serveStatic of packages/server)
//
//   node tools/optimize-assets.mjs [--strip-only] <folder>
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { withoutSections } from './wasm-binary.mjs';

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

const args = process.argv.slice(2);
const stripOnly = args[0] === '--strip-only';
const dir = stripOnly ? args[1] : args[0];
if (!dir) {
  console.error('Usage: optimize-assets.mjs [--strip-only] <folder>');
  process.exit(2);
}

function stripNameSection(bytes) {
  let removed = 0;
  const stripped = withoutSections(bytes, (section) => {
    if (section.name !== 'name') return false;
    removed += section.end - section.start;
    return true;
  });
  return [stripped, removed];
}

function* files(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) yield* files(full);
    else yield full;
  }
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

// Returns the data to compress, null for files that only get their name section removed
function strip(file) {
  let data = readFileSync(file);
  if (file.endsWith('.wasm')) {
    const [stripped, removed] = stripNameSection(data);
    if (removed) {
      writeFileSync(file, stripped);
      console.log(`${file}: name section removed (${mb(removed)})`);
      data = stripped;
    }
  }
  return stripOnly || data.length < 1024 ? null : data;
}

async function compress(file) {
  const data = strip(file);
  if (!data) return;
  const [br, gz] = await Promise.all([
    brotli(data, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
      },
    }),
    gzip(data, { level: 9 }),
  ]);
  writeFileSync(`${file}.br`, br);
  writeFileSync(`${file}.gz`, gz);
  console.log(`${file}: ${mb(data.length)} -> br ${mb(br.length)}, gz ${mb(gz.length)}`);
}

// zlib runs in the four threads of Node's pool. The largest file takes as long as all others
// together, so it starts first
const queue = [...files(dir)]
  .filter((file) => !file.endsWith('.br') && !file.endsWith('.gz'))
  .sort((a, b) => statSync(b).size - statSync(a).size);
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) await compress(file);
  }),
);
