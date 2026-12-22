// Part of tools/check-style.sh: every package.json pins dependencies exactly, all workspace
// packages carry the product version of the root package.json, and what npm needs of the
// packages it gets (not private): public access, links to the repository, and source maps whose
// sources are in the package (checked in dist/ once it is built).
// Prints one line per violation.

import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';

const files = execFileSync('git', ['ls-files', '*package.json', 'package.json'], {
  encoding: 'utf8',
})
  .split('\n')
  .filter((f) => f && !f.includes('node_modules/'));
const root = JSON.parse(readFileSync('package.json', 'utf8'));
const exact = /^(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?|file:.*|workspace:.*)$/;

const REPOSITORY = 'https://github.com/BrowserProject/browser-lite';

/** What is missing in a package for npm, folder relative to the repository. */
function* publishErrors(pkg, folder) {
  if (pkg.publishConfig?.access !== 'public') yield 'publishConfig.access is not public';
  if (pkg.repository?.url !== `git+${REPOSITORY}.git` || pkg.repository.directory !== folder)
    yield `repository is not ${REPOSITORY} with the directory ${folder}`;
  if (pkg.homepage !== `${REPOSITORY}/tree/main/${folder}#readme`)
    yield 'homepage is not the README of the package';
  if (pkg.bugs?.url !== `${REPOSITORY}/issues`) yield 'bugs is not the issue list';
  if (!pkg.license) yield 'license is missing';
  if (!pkg.description) yield 'description is missing';
  for (const name of ['dist', 'src', 'README.md'])
    if (!pkg.files?.includes(name)) yield `files does not contain ${name}`;
  for (const map of globSync('dist/**/*.map', { cwd: folder })) {
    const { sources, sourceRoot = '' } = JSON.parse(readFileSync(path.join(folder, map), 'utf8'));
    for (const source of sources) {
      const target = path.posix.join(path.posix.dirname(map), sourceRoot, source);
      if (!target.startsWith('src/') || !existsSync(path.join(folder, target)))
        yield `${map} names ${source}, which the package does not contain`;
    }
  }
}

for (const file of files) {
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    for (const [name, range] of Object.entries(pkg[field] ?? {})) {
      if (!exact.test(range))
        console.log(`${file}: ${field}.${name} is not pinned exactly (${range})`);
    }
  }
  if (file !== 'package.json' && pkg.version !== undefined && pkg.version !== root.version) {
    console.log(`${file}: version ${pkg.version} differs from the root version ${root.version}`);
  }
  if (!pkg.private)
    for (const error of publishErrors(pkg, path.posix.dirname(file)))
      console.log(`${file}: ${error}`);
}
