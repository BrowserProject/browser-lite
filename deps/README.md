# deps/

The engine's libraries (zlib, ICU, freetype, harfbuzz, fontconfig, libxml2, sqlite, OpenSSL,
nghttp2, libcurl, libavif with dav1d, Hunspell, ...) built for WASM, plus runtime files (fonts,
fontconfig config and cache, CA certificates) and the spell checker's dictionaries. Skia
comes with WebKit.

- `sources.txt`: source of each lib with version and SHA256 (or git commit). The only place
  where their versions live.
- `recipes/<name>.sh`: how a lib is built (function `build`).
- `build-all.sh`: build order and stamps.
- `lib.sh`: shared recipe helpers (flags, download with checksum, cmake, meson, autotools).
- `relocate-pc.sh`: rewrites the pkg-config files to the current sysroot path.
- `test.sh`: smoke test against the finished sysroot (`tests/smoke.cpp`).
- `tools/fc-precache.c`: generates the fontconfig cache at build time.
- `patches/<name>/`: our patches of a lib. curl: preconnected connections stay in the pool, also
  after the server's TLS session tickets arrived on them (0001), WebKitGTK's HTTP/2 settings (0002),
  a new HTTP/2 connection takes more requests only once the server announced its stream limit
  (0003), a Content-Encoding with a coding curl cannot decode leaves the body as it is, like in
  browsers (0004), as does a coded body that ends before its stream does (0005: curl 8.24 fails it).
  Each event tries the first waiting request of every host, not one of all (0006).
  Requests that waited for a connection open their own ones once it cannot be shared (0007).
  With `CURLOPT_KEEP_SENDING_ON_ERROR` an upload also goes on over HTTP/2 and next to `Connection:
  close`, and when it cannot be sent any more the server's answer counts (0008).

Output: `sysroot/` (headers, static libs, pkg-config), `sysroot/runtime/` (fonts,
fontconfig, CA certificates), which becomes `engine.data` when the engine is linked, and
`sysroot/lazy/fonts/` (recipe `lazyfonts`: fonts the engine loads on demand, cut with
`tools/slice-fonts.py`) and `sysroot/lazy/dictionaries/` (recipe `dictionaries`: the Hunspell
dictionaries of the `dict-*` lines, `<language>.aff` and `.dic` in UTF-8, en_US of SCOWL for
now, and the hyphenation patterns of the `hyph-*` lines, `hyphenation/<language>.txt`, made from
TeX's files by `tools/hyphenation-patterns.py`), which the engine build copies to `lazy/fonts/` and `lazy/dictionaries/`. Both are
gitignored. Hunspell (recipe `hunspell`) is compiled from its sources directly: the configure
script of the release does not know Emscripten. Run inside the toolchain image, see [docs/build.md](../docs/build.md).

## Building

```bash
deps/build-all.sh               # everything that changed
deps/build-all.sh --force       # rebuild everything
deps/build-all.sh --only icu    # one lib only, ignores stamps
deps/test.sh                    # smoke test
```

Each lib has a stamp in `sysroot/.stamps/`: a hash of its `sources.txt` line, recipe, the files
in `DEP_FILES`, patches in `patches/<name>/`, `lib.sh`, `build-all.sh`, compiler flags and the
stamp of the previous lib. Everything from the first changed lib onwards is rebuilt.

The smoke test compares the Unicode version of ICU with the emoji groups. Keep the JSC case
table in sync too. See the [release review](../docs/build.md#release-review-of-2026-12-28).

## Adding a dependency

1. Line in `sources.txt` (`name type version url sha256`, type `tar`, `zip`, `file`, `git`
   with commit, or `none`).
   A recipe may fetch more lines with `dep_fetch <name>` (`lazyfonts` takes every `font-*`
   line, `notoserif` and `notosansmono`); such lines have no recipe of their own and no entry in
   `ORDER`.
2. `recipes/<name>.sh` with a `build` function, usually `dep_cmake`, `dep_meson` or
   `dep_autotools "$SRC" ...`. Extra files the recipe reads go into `DEP_FILES`.
3. Add the name to `ORDER` in `build-all.sh` after its dependencies, and to `pkgs` plus a
   check in `tests/smoke.cpp` / `test.sh` if it is a library.

Update OpenSSL, curl and the CA certificates (`cacert`) regularly: they process data from
arbitrary servers, and the certificate bundle is baked into the engine. When security releases
have to be in: [docs/security.md](../docs/security.md#security-updates).
