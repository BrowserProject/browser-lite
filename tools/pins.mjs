// Pins of versions.env and deps/sources.txt and the product version of the root package.json, for
// the node tools.
import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Repository root. */
export const root = path.resolve(import.meta.dirname, '..');

/** KEY=VALUE pins of versions.env. */
export const pins = Object.fromEntries(
  readFileSync(path.join(root, 'versions.env'), 'utf8')
    .split('\n')
    .filter((line) => /^[A-Z0-9_]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
);

/** Rows of a file with columns separated by spaces, without comments. */
export const readTable = (file) =>
  readFileSync(path.join(root, file), 'utf8')
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.trim().split(/\s+/));

/** Dependencies of deps/sources.txt. */
export const sources = readTable('deps/sources.txt').map(([name, type, version, url, hash]) => ({
  name,
  type,
  version,
  url,
  hash,
}));

/** Product version (root package.json, all packages share it). */
export const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
