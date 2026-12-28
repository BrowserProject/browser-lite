# Building

The packages build in seconds; the engine (WebKit to WebAssembly) takes hours the first time.
Most work on the packages, the demo or the docs needs only an engine from CI.

## Packages and demo

```bash
npm ci && npm run build                 # tsc -b: every package to its dist/
npm run check                           # style, Biome, types, contract tests
npm test                                # unit tests of all workspaces
```

The demo runs against an engine folder from CI or built below
([apps/demo/README.md](../apps/demo/README.md)). Like in the container (packaged demo and relay
on one port):

```bash
tools/package-demo.sh build/webcore/bin build/demo
PORT=8080 SITE_DIR=build/demo node packages/server/dist/bin/browser-lite-server.js
```

An engine from CI: download the artifact `engine` of a green CI run into `build/webcore/bin/`.

## Requirements for the engine

- Linux (or WSL2) with `git` and `docker`.
- RAM: about 1.5 GB per compiler process (16 GB for 4 jobs), disk: 30 GB or more.

Versions live only in `versions.env`, those of the dependencies with SHA256 in
`deps/sources.txt`, npm packages in `package-lock.json`. Never put versions into scripts.

## Toolchain

```bash
tools/build-toolchain.sh   # image browser-lite-toolchain with the pins of versions.env
docker run --rm -v "$PWD:/src" browser-lite-toolchain tools/check-toolchain.sh   # emcc with pthreads works
```

If Docker Hub answers "429 Too Many Requests", take the same base image from a mirror:
`BASE_IMAGE=mirror.gcr.io/library/ubuntu:24.04@sha256:<digest> tools/build-toolchain.sh` (digest
from `versions.env`). Details: [toolchain/README.md](../toolchain/README.md). CI builds the image
once and pushes it to `ghcr.io` (tag: Emscripten version plus a hash of `toolchain/` and the pins).

## WebKit

```bash
tools/fetch-webkit.sh      # the pinned commit into third_party/WebKit (shallow, sparse, blobless, about 300 MB)
tools/apply-patches.sh     # reset, then apply engine/patches/*.patch
```

### Changing WebKit

1. `tools/apply-patches.sh` (puts the patched state into the git index of `third_party/WebKit`).
2. Edit files in `third_party/WebKit`.
3. `tools/export-patch.sh <next number>-short-description` saves the new changes as
   `engine/patches/<next number>-short-description.patch`.
4. `tools/apply-patches.sh --check` verifies that all patches apply in order and leaves WebKit
   unpatched; run step 1 again before the next build.

Rules: small patches, one topic each, the number gives the order. What does not have to be in
WebKit belongs in `engine/`. Mark changes in WebKit with `PLATFORM(WASM)` or `__EMSCRIPTEN__`;
fixes of WebKit bugs apply to every platform (for example patch 0022) and get a test, in
`tests/engine/wtf-tests.cpp` or `skia-tests.cpp` when no page reaches the bug deterministically.
Porting traps worth knowing: the `EmptyFrameLoaderClient` defaults block everything (policies
dropped, `canHandleRequest()` false), so the engine has a full client; `ENABLE_FTPDIR=ON` breaks
curl without FTP support (every protocol list fails); `Thread::suspend` cannot work without
signals (one thread per VM, no sampling profiler).

Changes to `toolchain/`, `deps/` or `engine/patches/` rebuild large parts of WebKit; the rules
for them are in [AGENTS.md](../AGENTS.md#expensive-changes).

## Dependencies

```bash
docker run --rm -v "$PWD:/src" -w /src browser-lite-toolchain deps/build-all.sh   # about 30 to 45 min
docker run --rm -v "$PWD:/src" -w /src browser-lite-toolchain deps/test.sh        # smoke test
```

Output: `sysroot/` (headers, static libraries) and `sysroot/runtime/` (fonts, fontconfig, CA
certificates), which becomes `engine.data`. Recipes and stamps: [deps/README.md](../deps/README.md).

### Release review of 2026-12-28

The [update targets](security.md#security-updates) apply to the paths the engine uses.
Upstream speed claims below describe candidates for measurement. None of the codec releases
announces a new Wasm SIMD path.

| Library | What changes for this build |
|---|---|
| [WOFF2 1.0.3](https://github.com/google/woff2/releases/tag/v1.0.3) | Web fonts reach the 32-bit buffer, contour endpoint and glyph overflow fixes. The decoder also reads the overlap bitmap. WebKit supplies its own output buffer. |
| [zstd 1.6.0](https://github.com/facebook/zstd/blob/v1.6.0/CHANGELOG) | Streaming a malformed HTTP response could expose uninitialized memory (#5023). curl decodes an explicit zstd response even though it does not advertise zstd. The dictionary and encoder fixes and Arm speedups do not apply. |
| [HarfBuzz 15.2.0](https://github.com/harfbuzz/harfbuzz/blob/15.2.0/NEWS) | Web fonts reach shaping. 14.6 fixes out-of-range glyph IDs, 15.0 malformed fonts, 15.1 and 15.2 crashes, hangs and excess memory use. 15.2 also speeds up GSUB and GPOS and fixes mark positioning and vertical kerning. The experimental Wasm shaper stays off. |
| [dav1d 1.6.0](https://downloads.videolan.org/pub/videolan/dav1d/1.6.0/) | AVIF gains checks of dimensions and tile groups, error reporting for missing tiles and less loop filtering. libavif uses one thread and no assembly. The stride fixes concern special picture buffers. |
| [zlib 1.4](https://github.com/madler/zlib/blob/v1.4/ChangeLog) | 1.3.2 initializes inflate state and 1.4 improves stream accounting. The gzip file, dictionary, sync, prime and inflateBack fixes concern other APIs (#761). Build only static zlib. |
| [libjpeg-turbo 3.2.2](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/3.2.2/ChangeLog.md) | Maintenance. The 3.2.1 crop and 3.2.2 scaling fixes need merged upsampling. WebKit decodes whole images with fancy upsampling. TurboJPEG, tools and native assembly are off. |
| [SQLite 3.55.0](https://sqlite.org/changes.html) | 3.54.1 fixes a 32-bit heap overflow. The notes do not establish exposure through bound values. 3.55 adds SQL limits and planner improvements. Pages supply data for storage, cookies and IndexedDB, while the engine supplies SQL. |
| [Hunspell 1.7.6](https://github.com/hunspell/hunspell/blob/v1.7.6/NEWS) | Page text reaches spelling and suggestions. 1.7.3 bounds UTF-8 reads and limits recursion, 1.7.4 improves suggestions and dictionary memory use, 1.7.5 and 1.7.6 add fuzz fixes. The compressed and Hungarian dictionary issues do not apply to plain en_US. |
| [FontTools 4.69.1](https://github.com/fonttools/fonttools/blob/4.69.1/NEWS.rst) and [Noto Sans Mono 2.015](https://github.com/notofonts/latin-greek-cyrillic/compare/NotoSansMono-v2.014...NotoSansMono-v2.015) | Pages cannot supply the build inputs. The slicer gains layout and color glyph fixes. The 4.60.2 varLib fix concerns a command we do not run. Mono gains combining mark anchors and geometric shapes that take one cell instead of two. |
| [ICU 79.1](https://github.com/unicode-org/icu/releases/tag/release-79.1) | Keep 78.3. Faster backward line breaking comes with Unicode 18 and CLDR 49. Move the JSC case table (0452), ICU data and break rules, emoji groups and fonts together. |
| [Fontconfig 2.19](https://gitlab.freedesktop.org/fontconfig/fontconfig/-/blob/2.19.0/NEWS) | Keep 2.17.1. 2.18.4 hardens cache validation and 2.19 bounds font scans and changes family matching and case folding. The cache and scanned fonts come from our build. Web fonts go through WebKit and Skia. |
| [Meson 1.13.1](https://mesonbuild.com/Release-notes-for-1-13-0.html) | Passed the SDK 7 build. The new compiler cache and freestanding options are unused. Wait for the next toolchain rebuild. |
| [Tailscale 1.106.8](https://github.com/tailscale/tailscale/compare/v1.106.7...v1.106.8) | Server setup only. The tag adds machine key types. The stable apt indexes for Ubuntu Noble and Debian Bookworm stop at 1.106.6. |
| [Emscripten 7.0.5](https://github.com/emscripten-core/emscripten/blob/7.0.5/ChangeLog.md) | 6.0.13 changes export wrapping above 2 GB, 7 changes libc++ headers and OPFS handles, 7.0.1 changes JS constants and fixes the Safari pthread clock. Keep 6.0.10 after the [trial](status.md#emscripten-7-trial-of-2026-12-28). |

## JavaScriptCore alone

```bash
docker run --rm -v "$PWD:/src" -w /src browser-lite-toolchain tools/build-jsc.sh
docker run --rm -v "$PWD:/src" -w /src browser-lite-toolchain tests/jsc/run.sh
```

## Engine

```bash
source versions.env
docker run --rm -v "$PWD:/src" -w /src -e BL_JOBS=4 \
  -e CCACHE_DIR=/src/build/ccache -e CCACHE_COMPILERCHECK="string:emsdk-$EMSDK_VERSION" \
  browser-lite-toolchain tools/build-webcore.sh
```

Output: `build/webcore/bin/engine.js`, `engine.wasm`, `engine.deferred-<n>.wasm`, `engine.data`
(and `engine.full.wasm`, the unsplit module, see below). The same sources at the
same paths give the same files and so the same content hash of the packaged engine
(`engine/<hash>/`), which keeps the host browser's HTTP and code cache valid; no step may embed a
date (OpenSSL gets a fixed `SOURCE_DATE_EPOCH`).

`ccache` is in the image; with `CCACHE_DIR` inside the repository the cache survives the
container, and `CCACHE_COMPILERCHECK` keeps it valid for a new toolchain image with the same
Emscripten (#161 in [decisions.md](decisions.md)). Same for `tools/build-jsc.sh`. Quick check in
node:

```bash
node tests/engine/render.mjs build/webcore/bin tests/engine/pages/basic.html build/basic.ppm
node tests/engine/check-basic.mjs build/basic.ppm
```

More suites: [tests/README.md](../tests/README.md).

After the link Emscripten runs binaryen's `wasm-opt`, which also inlines functions. A function with a
single caller goes into it only up to 600 bytes (`--one-caller-inline-max-function-size` in
`engine.cmake`, by default without a limit, #931): otherwise functions of up to 345 KB come out, which
V8 compiles whole although most calls run a small part of them.

The CSS style builder uses an array of functions for groups of eight consecutive
property IDs (patch 0560). A call compiles just the requested group in a lazy
host. Taking their addresses keeps both Clang and wasm-opt from merging them
into one large switch. The [style builder test](../tests/core/style-builder-test.mjs)
checks body sizes after the link and the three kinds of CSS assignment.

### Split engine

After the link `tools/split-engine.mjs` (binaryen's `wasm-split`, `wasm-merge`, `wasm-as` of the
image) splits `engine.wasm` in two (#238 in [decisions.md](decisions.md)): `engine.wasm` keeps
the functions of `engine/hot-functions.txt` and what the `bl_` exports and the functions the page
main thread ran reach through direct calls, the rest goes into chunks `engine.deferred-<n>.wasm` of about 1 MB
of code, sorted by class, that load after the start (`engine/js/deferred.js`). The linked module stays as `engine.full.wasm` (not delivered).
`-DBROWSER_LITE_SPLIT_ENGINE=OFF` keeps one module.

`engine/hot-functions.txt` comes from a run of the demo over common sites with the unsplit
engine: every function of that build, the ones that did not run marked cold. Only cold functions
are deferred, so newer code stays in `engine.wasm` until the list is renewed. Renew it after
changes that add or rename much engine code (a WebKit update), or when
`tests/core/deferred-test.mjs` finds the start needing a chunk (it runs, like the recording, with a time
zone, a voice and devices like those of a user, #953); a deferred function still works,
a thread only waits for its chunk when it needs one
before that download is through. Whatever the sites run, OpenSSL, curl, nghttp2, SQLite and the
JPEG, PNG and WebP decoders and the painting on the CPU of hosts without WebGL 2 count as part of the
start: a local page of the tool uses them (#787). The desktop also sends the first keys to a
page, edits a field and returns from another page with Back (#1089). Leaving the host page
counts too, as no chunk can load then (#907).
Functions no larger than a trampoline (24 bytes) always stay. `--add` only marks what a scenario
ran as hot in the existing list (the page with text in other scripts whose fonts are held back,
the page of the libraries, and given addresses):

```bash
npm run build
node tools/hot-functions.mjs build/webcore/bin   # writes engine/hot-functions.txt
node tools/hot-functions.mjs build/webcore/bin --add https://example.com/   # only adds
```

### Stack guards

Before the split `tools/stack-guards.mjs` makes the recursive functions of the engine look for
machine stack ([deep trees](architecture.md#deep-trees), #815), half a minute. Nothing has to be
declared for new code. Where it can choose, it guards what pages call least:
`engine/frequent-functions.txt`, written with the branch hints, has the functions they call most. A
recursion that cannot get deep and runs very often may go into `engine/bounded-recursions.txt`, a
pattern for the name and the reason. A function that can leave out a part of its work where the
stack ends looks itself with `MachineStackLevel` (`wtf/MachineStack.h`) and gets no guard. What a
page can chain without end needs a loop, `wtf/BoundedRecursion.h` or a limit as well: also added
stacks end. `BL_STACK_GUARDS=<file>` writes the names of the guarded functions:

```bash
cp build/webcore/bin/engine.wasm /tmp/engine.wasm   # as linked, before this step
BL_STACK_GUARDS=/tmp/guards.txt node tools/stack-guards.mjs /tmp/engine.wasm engine/frequent-functions.txt engine/bounded-recursions.txt
```

### Branch hints

The split also writes `engine/branch-hints.txt` into the modules (WebAssembly branch hinting,
section `metadata.code.branch_hint`): for each `if` and `br_if` that nearly always goes one way,
as counted on common pages, V8 moves the unlikely code out of the way and keeps the register
spills there. A hint never changes what the code does, a function whose number of branches changed
goes without hints until the list is renewed (after a WebKit update, about 10 minutes):

```bash
node tools/branch-hints.mjs build/webcore/bin   # writes engine/branch-hints.txt and engine/frequent-functions.txt, then link again
```

## Packaging

- `tools/package-engine.sh [--no-notices] <engine-dir> <out>` packs an engine folder for
  delivery: `<out>/engine/<hash>/` with `.br`/`.gz`, `manifest.json` and
  `THIRD_PARTY_NOTICES.txt` (`tools/gen-notices.mjs`, inside the toolchain image). CI uploads it
  as the artifact `engine-dist`.
- `tools/build-images.sh <demo-site-dir|-> <revision>` builds and tests the images of the
  `Dockerfile` (targets `server` and `demo`), including the image health check with a custom
  `PORT` on the server and the default on the demo.
- A tag `v<version>` runs `.github/workflows/release.yml`: it takes `engine-dist` of the green CI
  run of that commit and publishes `browser-lite-engine-<version>.tar.gz`, the package tarballs
  (`npm pack`), `SHA256SUMS` and the server image `SERVER_IMAGE:<version>`, each with a build
  provenance attestation. Check a download with
  `gh attestation verify <file> -R BrowserProject/browser-lite` and the image with
  `gh attestation verify oci://<image>:<version> -R BrowserProject/browser-lite`.
  `tests/contract/packages-test.mjs` checks what `npm pack` puts into the tarballs. To rehearse a
  release install them into a new project (`npm pack --pack-destination <dir> -w packages/core`, the
  same for the others) and follow [README, Install](../README.md#install). For a local test
  with a built engine and no toolchain image, make the archive like this from the repo root:

  ```bash
  mkdir -p build/rehearsal
  tools/package-engine.sh --no-notices build/webcore/bin build/rehearsal
  version="$(node -p "require('./package.json').version")"
  (cd build/rehearsal/engine && tar -czf "../browser-lite-engine-$version.tar.gz" *)
  ```

  This archive lacks the license notices. Use it only for local tests.
- `tools/package-demo.sh <engine-dir> <out>` builds the demo with Vite, puts the engine into
  `engine/<hash>/` and precompresses everything (`tools/optimize-assets.mjs`); the result is
  `SITE_DIR` of `browser-lite-server` and of the container image (`Dockerfile`). Deploy:
  [apps/demo/deploy/README.md](../apps/demo/deploy/README.md).
  Before publishing, the script checks the folder hash (including lazy resources), the
  manifest file list, sizes and SHA256 values, and decodes the Brotli and gzip variants to
  compare their bytes. To check an unpacked release separately, run
  `node tools/engine-manifest.mjs engine/<hash> --check`. Verify provenance separately.

## CI

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests; the job list with
names is in the file. In short: lint and style, the JavaScript job (`npm run check`, unit
tests, engine JS parts in node, demo build), the toolchain image, WebKit fetch and patch check,
dependencies, JSC with its tests, the engine with node tests, browser suites in Chromium and
Firefox (the core suites, the DOM tests of the packages, the examples, the demo suites; Firefox
reports without blocking), and the informational compatibility job with real sites
([compatibility.md](compatibility.md)). After a green run on `main`,
`.github/workflows/deploy.yml` builds and tests the images and publishes the one of the demo; the
server fetches it itself ([apps/demo/deploy/README.md](../apps/demo/deploy/README.md)).

`.github/workflows/upstream.yml` runs once a week: `npm audit` and `tools/check-upstream.mjs`,
which compares `versions.env` and `deps/sources.txt` with the newest upstream releases. A red run
is a list of what to look at (its summary), it changes and blocks nothing.

Costs and caches:

- The engine and the jsc shell are cached by a hash of everything that goes into them: their
  files, the `WEBKIT_*` pins of `versions.env` and the toolchain image tag (Emscripten); an
  unchanged engine or jsc skips its build, other pins do not rebuild them. The sysroot is
  cached by `deps/` and the toolchain image.
- Both dependency builds and engine packaging populate the archive cache keyed by
  `deps/sources.txt`. A sysroot hit can skip the downloads after eviction, so packaging
  saves the archives it fetched and checked for license notices (#743).
- A cold WebKit build takes longer than GitHub's 6 hour job limit. The jsc and engine jobs stop
  themselves before it (`timeout 320m`) and save ccache under a key with `github.run_attempt`, so
  **re-running the failed job** continues from the saved cache. The job `ccache-prune` keeps only
  the newest jsc and engine ccache entry (10 GB cache limit per repository).
- Node comes from `NODE_VERSION` in `versions.env`; jobs inside the toolchain image use the Node
  of emsdk.
