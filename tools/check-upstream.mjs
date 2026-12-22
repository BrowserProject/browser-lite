// Compares the pins of versions.env and deps/sources.txt with the newest upstream releases and
// prints a Markdown table (weekly workflow upstream.yml). Exit code 1 when a pin is behind or its
// upstream could not be read. Files pinned by commit (fonts, dictionaries) have no releases and
// are left out, as is the digest of the toolchain's base image: a new one alone rebuilds WebKit
// for hours and reaches no user.
//
//   node tools/check-upstream.mjs
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pins, sources } from './pins.mjs';
import { compareVersions, newestRelease } from './releases.mjs';

const run = promisify(execFile);
const PARALLEL = 6;

// Repositories of the archives that do not come from GitHub
const REPOSITORIES = {
  libpng: 'https://github.com/pnggroup/libpng',
  libwebp: 'https://github.com/webmproject/libwebp',
  libxml2: 'https://gitlab.gnome.org/GNOME/libxml2.git',
  libxslt: 'https://gitlab.gnome.org/GNOME/libxslt.git',
  sqlite: 'https://github.com/sqlite/sqlite',
  freetype: 'https://github.com/freetype/freetype',
  fontconfig: 'https://gitlab.freedesktop.org/fontconfig/fontconfig.git',
  curl: 'https://github.com/curl/curl',
  dav1d: 'https://github.com/videolan/dav1d',
  fonttools: 'https://github.com/fonttools/fonttools',
};
// OpenSSL 3.5 has long term support
const DEPENDENCY_TRACKS = { openssl: 'minor' };

/** Newest release of a git repository, by its tags. */
async function gitRelease(repository, pin, track, pattern = '*') {
  const { stdout } = await run(
    'git',
    ['ls-remote', '--tags', '--refs', repository, `refs/tags/${pattern}`],
    { timeout: 120000, maxBuffer: 64 * 1024 * 1024 },
  );
  const tags = stdout.split('\n').map((line) => line.split('refs/tags/')[1] ?? '');
  const newest = newestRelease(tags, pin, track);
  if (!newest) throw new Error(`no tag for ${pin}`);
  return newest;
}

async function get(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000), ...options });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

/** Digest a tag of an official image points to now. */
async function imageDigest(image) {
  const [name, tag] = image.split('@')[0].split(':');
  const scope = `repository:library/${name}:pull`;
  const { token } = await get(
    `https://auth.docker.io/token?service=registry.docker.io&scope=${scope}`,
  ).then((response) => response.json());
  const response = await get(`https://registry-1.docker.io/v2/library/${name}/manifests/${tag}`, {
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept:
        'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
    },
  });
  return response.headers.get('docker-content-digest') ?? '';
}

/** A pin compared by version. */
const release = (name, repository, pin, track, pattern) => ({
  name,
  pin,
  find: () => gitRelease(repository, pin, track, pattern),
  behind: (newest) => compareVersions(newest, pin.replace(/^\D+/, '')) > 0,
});
/** A pin compared by the hash of what is there now. */
const content = (name, pin, hash, find) => ({
  name,
  pin,
  find: async () => {
    const now = await find();
    return now === hash ? 'same file' : `new file, SHA256 ${now.replace(/^sha256:/, '')}`;
  },
  behind: (now) => now !== 'same file',
});

function dependency({ name, type, version, url, hash }) {
  if (name === 'cacert')
    return content(name, version, hash, async () => {
      const response = await get('https://curl.se/ca/cacert.pem.sha256');
      return (await response.text()).split(/\s/)[0];
    });
  if (!['tar', 'zip', 'git'].includes(type)) return null;
  const github = /^https:\/\/github\.com\/[^/]+\/[^/]+?(?=\.git$|\/)/.exec(url)?.[0];
  const tag = /\/releases\/download\/([^/]+)\//.exec(url)?.[1];
  return release(
    name,
    REPOSITORIES[name] ?? github ?? url,
    tag ?? version,
    DEPENDENCY_TRACKS[name],
  );
}

const checks = [
  release('WebKit', pins.WEBKIT_REPO, pins.WEBKIT_TAG, 'even', 'wpewebkit-*'),
  release('Emscripten', 'https://github.com/emscripten-core/emsdk', pins.EMSDK_VERSION),
  release('Meson', 'https://github.com/mesonbuild/meson', pins.MESON_VERSION),
  release('Node', 'https://github.com/nodejs/node', pins.NODE_VERSION, 'major', 'v*'),
  content('Node image', pins.NODE_IMAGE.split('@')[0], pins.NODE_IMAGE.split('@')[1], () =>
    imageDigest(pins.NODE_IMAGE),
  ),
  release('Tailscale', 'https://github.com/tailscale/tailscale', pins.TAILSCALE_VERSION, 'even'),
  ...sources.map(dependency).filter(Boolean),
];

const results = [];
const queue = [...checks.entries()];
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [index, { name, pin, find, behind }] = next;
      results[index] = await find().then(
        (newest) => ({ name, pin, newest, state: behind(newest) ? 'behind' : 'ok' }),
        (error) => ({ name, pin, newest: error.message.split('\n')[0], state: 'not checked' }),
      );
    }
  }),
);

const open = results.filter(({ state }) => state !== 'ok');
console.log('## Pins against upstream releases\n');
console.log(
  open.length
    ? `${open.length} of ${results.length} pins need a look (versions.env, deps/sources.txt).\n`
    : `All ${results.length} pins are the newest releases.\n`,
);
console.log('| | Pinned | Upstream | |\n|---|---|---|---|');
for (const { name, pin, newest, state } of [...open, ...results.filter((r) => r.state === 'ok')])
  console.log(`| ${name} | ${pin} | ${newest} | ${state === 'ok' ? '' : `**${state}**`} |`);
if (open.length) process.exitCode = 1;
