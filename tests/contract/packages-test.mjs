// What npm would publish of each package: every file its exports, types and bin name is packed, no
// test or build state, all packages have the version of the repository, and the core is an exact
// peer dependency, as engine and packages of one release belong together.
//
//   node tests/contract/packages-test.mjs     (needs npm run build)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const { version } = JSON.parse(readFileSync(new URL('package.json', root)));

/** The files an entry of exports, types or bin names. */
const targets = (entry) =>
  typeof entry === 'string' ? [entry] : Object.values(entry ?? {}).flatMap(targets);

const packed = JSON.parse(
  execFileSync(
    'npm',
    [
      'pack',
      '--dry-run',
      '--json',
      '--workspace',
      'packages/core',
      '--workspace',
      'packages/transport-wisp',
      '--workspace',
      'packages/ui',
      '--workspace',
      'packages/profile',
      '--workspace',
      'packages/server',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  ),
);
const packages = Array.isArray(packed) ? packed : Object.values(packed);
assert.equal(packages.length, 5);
for (const { name, files } of packages) {
  const folder = `packages/${name.split('/')[1]}/`;
  const manifest = JSON.parse(readFileSync(new URL(`${folder}package.json`, root)));
  const paths = new Set(files.map((file) => file.path));
  for (const target of targets([manifest.exports, manifest.types, manifest.bin].filter(Boolean)))
    assert.ok(paths.has(target.replace(/^\.\//, '')), `${name} packs no ${target}`);
  // Bundlers resolve these workers relative to their modules, outside package exports.
  if (name === '@browser-lite/core') assert.ok(paths.has('dist/services/frame-reader-worker.js'));
  if (name === '@browser-lite/profile') assert.ok(paths.has('dist/opfs-writer.js'));
  assert.ok(paths.has('README.md'), `${name} packs no README.md`);
  const strange = [...paths].filter((path) => /\.tsbuildinfo$|(^|\/)test\//.test(path));
  assert.deepEqual(strange, [], `${name} packs more than it needs`);
  assert.equal(manifest.version, version, `${name} has another version`);
  const core = manifest.peerDependencies?.['@browser-lite/core'];
  assert.ok(core === undefined || core === version, `${name} takes @browser-lite/core ${core}`);
}
console.log('ok   packages');
