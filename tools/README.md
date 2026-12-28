# tools/

Scripts for build, packaging and release. The shell scripts load `env.sh` (paths,
`versions.env`, `bl_log`/`bl_die`). Builds run in the toolchain image
([docs/build.md](../docs/build.md)).

| File | Purpose |
| --- | --- |
| `env.sh` | shared paths and versions, loaded with `source` |
| `build-toolchain.sh` | builds the toolchain image with the pins of `versions.env` |
| `check-toolchain.sh` | checks the toolchain image (emcc with pthreads, Meson version) |
| `check-style.sh` | mechanical rules of `AGENTS.md` (CI lint), exceptions in `check-style.allow` |
| `check-packages.mjs` | part of `check-style.sh`: exact npm pins, one version for all packages, what npm needs of the published ones (public access, links, source maps with their sources) |
| `check-upstream.mjs` | compares the pins of `versions.env` and `deps/sources.txt` with the newest upstream releases (weekly workflow `upstream.yml`) |
| `releases.mjs` | shared helper: the newest release among the tags of a repository |
| `fetch-webkit.sh` | fetches the pinned WebKit commit into `third_party/WebKit` (shallow, sparse) |
| `apply-patches.sh` | resets WebKit and applies `engine/patches/`, `--check` only checks and leaves WebKit unpatched |
| `export-patch.sh` | saves new changes in `third_party/WebKit` as a patch |
| `gen-angle-shim.py` | generates the ANGLE replacement for WebGL (output in patch 0016, later changes in their own patches, 0092) |
| `build-jsc.sh` | JavaScriptCore and the `jsc` shell into `build/jsc/bin/` |
| `build-webcore.sh` | WebCore, the engine and its native tests (`tests/engine/*.cpp`) into `build/webcore/bin/` |
| `package-engine.sh` | engine for delivery: `engine/<hash>/` with .br/.gz, `manifest.json`, notices |
| `engine-manifest.mjs` | computes the engine folder name, writes `manifest.json` and [checks the package](../docs/build.md#packaging) |
| `gen-notices.mjs` | writes `THIRD_PARTY_NOTICES.txt` (runs in the toolchain image) |
| `licenses.txt` | SPDX and license files of every dependency in `deps/sources.txt` |
| `package-demo.sh` | demo site (`apps/demo`) with the packaged engine for the server; with the previous site its engine stays and the new one gets deltas against it |
| `engine-deltas.mjs` | `.dcz` deltas of an engine against the previous one (Compression Dictionary Transport, #244) |
| `build-images.sh` | builds and tests the images `server` and `demo` of the `Dockerfile` |
| `optimize-assets.mjs` | smaller delivered files (no "name" section in .wasm, .br/.gz) |
| `icu-data.mjs` | splits the ICU data of the sysroot into the part linked into the engine and the files of `lazy/icu` (build step, #228) |
| `icu-word-rules.cpp` | ICU's word break rules with Chromium's change, compiled for the engine's ICU data (build step, run in node, #572) |
| `stack-guards.mjs` | puts a guard into every recursive function of the linked engine that looks for machine stack (build step, #815), with `call-graph.mjs` (calls and vtables of a module) and `recursion.mjs` (functions that every cycle goes through) |
| `split-engine.mjs` | splits the linked `engine.wasm` into `engine.wasm` and chunks `engine.deferred-<n>.wasm` (build step, #238) |
| `hot-functions.mjs` | records the engine functions of common pages, including the first keystrokes and Back, into `engine/hot-functions.txt` |
| `hot-functions-file.mjs` | reads and writes `engine/hot-functions.txt` and `engine/frequent-functions.txt` |
| `branch-hints.mjs` | counts the engine's branches on common pages (`branch-counts.mjs`) and the calls of its functions into `engine/branch-hints.txt` and `engine/frequent-functions.txt` |
| `branch-hints-file.mjs` | reads, writes and applies `engine/branch-hints.txt` |
| `wasm-binary.mjs` | shared helper: sections, names, imports and exports of WebAssembly binaries |
| `pins.mjs` | shared helper of the node tools: `versions.env`, `deps/sources.txt`, the product version |
| `update-tlds.mjs` | writes the top level domains of the address bar (`apps/demo/src/tlds.ts`) from IANA's list; run it now and then |
