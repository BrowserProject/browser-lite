# tests/

| Suite | What | Needs | CI job |
|---|---|---|---|
| `contract/` | `engine/abi.json` against the engine sources, unsigned pointers in the `EM_JS` glue (`pointers-test.mjs`), dependency direction of the packages, what npm would publish of them (`packages-test.mjs`), the newest release among tags (`releases-test.mjs`, for `tools/check-upstream.mjs`) | node | js |
| `engine-js/` | JS parts of the engine in node: WebAssembly rewrite and API over a simulated bridge, stack probe, stack guards, which workers stay for the next thread, what threads report as garbage, mail between the threads in Safari, who reads a deferred chunk for a waiting thread, timers during synchronous requests, WebM muxer, CPU frame uploads, HTTP cache keys, cache names, cleanup and ranges | node | js (`npm test`) |
| `engine/` | the engine in node without a browser: test pages (`pages/`), error page, the policy of a typed `data:` or `about:` address, GC stress (also in a generic call of compiled code, with a bound on the memory growth), the engine's warm-up after the start (`warm-up-test.mjs`: every step runs, the page does not notice it, no document is left, the first work of a page takes at most 85 % of the time, it waits for the user and ends when a view has a page; the other suites run without it), the JIT's warm-up (`jit-warmup-test.mjs`: briefly run code stays interpreted, hot code compiles, also a large function that fires seldom but runs long in the interpreter; the fires of each compile follow the base of the warm-up, also with `BL_JIT_WARMUP_BASE=16`), compiled code shared between frames (`jit-shared-code-test.mjs`: the same script in two same-origin frames, each with its own results, the second reusing the first one's modules), tail calls after tier-up (`pages/tail-calls.html`: the incumbent realm of `postMessage` through `call`, `apply`, `Reflect.apply` and bound functions, `Error.stack`), console calls that run page code only for their first argument like Safari (`pages/console-arguments.html`, `expect` checks the engine's log line), the engine's polyfills and WebAssembly API that print as `[native code]` and `navigator.hardwareConcurrency` from the host's processors (`pages/native-functions.html`), text of 12 scripts against the same page in Chromium with the same font files, also decorated, selected, in a canvas and in vertical text (`pages/complex-text.html`, `check-complex-text.mjs`; `complex-text-reference.mjs` renders the reference again), text drawn or measured into a 2D canvas that waits for its lazy fonts, also late in a long task whose layout went on without them (`pages/canvas-text-fonts.html`), word widths with spacing and the cost of repeated words in a layout (`pages/word-widths.html`), HTML script and raw text at SIMD boundaries (`pages/html-raw-text.html`), the width of nested grids and the cost of measuring them (`pages/grid-widths.html`), finding content-sized rows in long grids (`pages/grid-tracks.html`), what a route change of a page styled like Tailwind restyles: pseudo-elements without `content`, removed sheets, font faces, fonts across a new style resolver and an SVG text (`pages/route-styles.html`: the same style as a fresh one, costs against a restyle of all), `:hover` and `:active` of touches that the page asks `render.mjs` for (`RENDER_TOUCH`) on descendant, sibling, `:is()`, `:not()` and `:has()` rules (`pages/hover-states.html`: the same style as a fresh one after each press, cancel, release and tap, a touch on 15000 more elements less than 3 ms slower with the rules than without), where a finger's pointer events go (`pages/touch-targets.html`: its moves, release and cancel to the element it pressed, which captures the pointer, also when another one came under it), what an animation frame restyles next to `box-sizing: inherit` on every element, selectors on the style attribute and Lottie-like attribute changes of what `<use>` clones (`pages/frame-restyles.html`: the same style as a fresh one, `check-frame-restyles.mjs`: clones updated in place paint like new ones, a transform next to 3000 children and attributes of cloned paths cost a fraction of restyling or cloning them), animation frames of a `::before` or `::after` (`pages/pseudo-animations.html`: the same style as a fresh one, also with an animation of the element, after the animation ended and after a class change, a frame of 200 pulsing `::after` a fraction of restyling their elements), `::before`, `::after`, `::marker` and `::backdrop` of elements that get a new renderer (`pages/pseudo-renderers.html`: about 1350 changes of the element, its parent, one in between and the pseudo-element give the geometry and style of a fresh copy and run the animations of every pseudo-element with a box and no other), where `hyphens: auto` divides words of 17 languages (`pages/hyphenation.html`), the fallback font of Chinese, Japanese and Korean text by its language (`pages/cjk-fonts.html`), a root element inserted after the old one was removed (`pages/new-root.html`), the order of a timer that came due during a long task and the messages posted before its deadline (`pages/task-order.html`: to the window, also behind other tasks of the event loop, of ports, workers, a worker's port and a frame's port, the messages first like in Chromium), `window[name]` of the page's own window, interpreted and compiled (`pages/window-names.html`: interface objects as data properties, also written and deleted, named frames and elements, names defined later, a frame that navigated, a SecurityError for a frame of another origin; with the JIT and without), reading `navigator.onLine` in a page, a frame and a worker without an `online` or `offline` event (`pages/online-events.html`), a script the user's navigation stops in a promise reaction or a `FinalizationRegistry` callback that calls guest WebAssembly ends alone (`script-stop-test.mjs`: the promise reactions of other views still run), the debug log's steps of the engine thread without the time of a nested event loop (`step-log-test.mjs`: a script's step around an alert of 1.5 s), a memory release as a step of its own after the long task that made it due (`memory-release-step-test.mjs`), the debug log's count of style and layout that script forces (`forced-updates-test.mjs`, `BL_FORCED_UPDATES=1`: the updates of a task, what dirtied them and the layout roots), the lazy files of `engine/lazy-idle.txt` loaded in idle time (`lazy-idle-test.mjs`: canvas text with emoji and Thai, a `FontFace` load and `Intl.DisplayNames` read synchronously before the load and none after it, Save-Data stops the load), the interface objects read ahead in idle time (`interface-objects-test.mjs`: once, every name, the page's own window untouched, no document left, the page's first walk over its names then takes less than half the time, not while the user works), random selectors on random trees against a plain matcher in the page (`pages/selector-matching.html`: the DOM functions, style sheets, restyles after one change and after several at once, those also with `:has()` and `:nth-child(n of S)`, `:not()` with a combinator in a rule for `::before`, shadow trees), the UTF-8 decoder with ASCII runs of every length between other characters and broken bytes (`pages/utf8-decoder.html`), native tests of WTF, Skia and the commit logs (`wtf-tests.cpp`, `skia-tests.cpp` and `commit-log-tests.cpp`, built with the engine as `wtf-tests.js`: fills that stay inside their path, the schedule of RunLoop timers, a `MonotonicTime` finer than 1 ms, the bit, string and vector paths of `CPU(WASM_SIMD128)` against plain loops) | engine build | engine |
| `jsc/` | JS tests with the `jsc` shell in node (`run.sh`), also with the JIT (`BL_JIT=1`; `llint-two-shapes.js` in both: a property read that sees two shapes right after changes, deletes, dictionaries and GCs, and at most 1.4 times one shape, `jit-hash.js` only there: its fast paths against int32 twins; `jit-recompile.js` counts the compiles in the JIT's log, `jit-tierup.js` times one long call against many short ones, `jit-calls.js` many callees at one site against one (and ns per call of compiled and host callees), `jit-keyed.js` holes, reads past the end and compiled and host getters of the megamorphic cache against the interpreter's results, `jit-size.js` the module of a large VM-like function at most 12 times its bytecode and that of a tiny function at most 800 bytes, `jit-branch-hints.mjs` the branch hints of that module and of the runtime module valid (each on an `if` or `br_if`) and at least one per 100 bytes, `jit-runtime.js` in both: functions of several modules and realms that call the same helpers of the runtime module, each with its own context, through GCs and after all compiled code went away, `jit-warmup-map.js` calls with 8000 warm functions against 500, `jit-shared-code.js` one script in several realms whose `CodeBlock`s share modules, each realm with its own constants, globals and caches, also through a full GC and code thrown away (run.sh counts the reuses), `jit-host-realm.js` in both: host functions of another realm, its builtin constructors among them, give objects of that realm, and `new` of those that are no constructors throws that realm's TypeError, `jit-host-calls.js` in both (also with the GC every few allocations): host functions (also the constant callees of builtins and object spread, and those a call site computes by its call link: `charCodeAt`, `push`, `fromCharCode`, `Math` functions through keys and variables), compiled callees with too few arguments, `apply` and spread from compiled code against the language's results, exceptions, callbacks, other realms, deep recursion and `Error.stack`, `jit-out-of-memory.js` warm functions with the heap about full stay interpreted instead of ending the process, `jit-literals.js` array literals and getters against the interpreter, also with the GC collecting continuously, `jit-literal-speed.js` an array literal against element writes and a getter against a method call, `jit-scope.js` globals and closure variables against local variables (also writes), `jit-intrinsics.js` in both: `Math.imul`, `charCodeAt`, DataView getters and typed array elements of sites that saw one type against the host functions and the interpreter, `jit-intrinsic-speed.js` those against an int32 array's elements, `jit-elements.js` element reads and writes against the same arithmetic without them, `jit-dead-stores.js` in both (also while the GC collects continuously): registers written right before exceptions, calls, tail calls, generator yields and loop exits read afterwards, its digest of all results the same with the JIT off, on and with `BL_JIT=4`; `jit-unsigned-compare.js`, `jit-instanceof.js` (also with the GC every few allocations) and `jit-typeof.js` in both: comparisons of uint32 values, `instanceof` and `typeof` against references without them, with the side effects of getters, traps and custom `Symbol.hasInstance`; `keyed-access.js` in both (also with the GC every few allocations): keyed reads, writes and `in` at sites of many shapes against the language's results after getters, setters and read-only properties were added, prototypes changed and objects frozen, with proxies, symbols, index-like strings, the global object through its proxy and another realm's; `instanceof-speed.js` in both: `instanceof` against a comparison, its cache of `Symbol.hasInstance`, patch 0187; `json-parse-cache.js` in both (also with the GC every few allocations and continuously): `JSON.parse` of a string parsed before against a fresh parse, new objects each time, other realms, setters on `Object.prototype`, `__proto__` keys, a realm having a bad time and deep nesting, patch 0189; `json-parse-cache-ropes.js` in both, also with the GC every few allocations: slices, substrings and concatenations parsed again, the cache keeps its own copy of a substring's text) | JSC build | jsc |
| `engine/` | the engine in node without a browser: test pages (`pages/`), error page, the policy of a typed `data:` or `about:` address, GC stress (also in a generic call of compiled code, with a bound on the memory growth), the engine's warm-up after the start (`warm-up-test.mjs`: every step runs, the page does not notice it, no document is left, the first work of a page takes at most 85 % of the time, it waits for the user and ends when a view has a page; the other suites run without it), the JIT's warm-up (`jit-warmup-test.mjs`: briefly run code stays interpreted, hot code compiles, also a large function that fires seldom but runs long in the interpreter; the fires of each compile follow the base of the warm-up, also with `BL_JIT_WARMUP_BASE=16`), compiled code shared between frames (`jit-shared-code-test.mjs`: the same script in two same-origin frames, each with its own results, the second reusing the first one's modules), tail calls after tier-up (`pages/tail-calls.html`: the incumbent realm of `postMessage` through `call`, `apply`, `Reflect.apply` and bound functions, `Error.stack`), console calls that run page code only for their first argument like Safari (`pages/console-arguments.html`, `expect` checks the engine's log line), the engine's polyfills and WebAssembly API that print as `[native code]` and `navigator.hardwareConcurrency` from the host's processors (`pages/native-functions.html`), text of 12 scripts against the same page in Chromium with the same font files, also decorated, selected, in a canvas and in vertical text (`pages/complex-text.html`, `check-complex-text.mjs`; `complex-text-reference.mjs` renders the reference again), text drawn or measured into a 2D canvas that waits for its lazy fonts, also late in a long task whose layout went on without them (`pages/canvas-text-fonts.html`), what a route change of a page styled like Tailwind restyles: pseudo-elements without `content`, removed sheets, font faces, fonts across a new style resolver and an SVG text (`pages/route-styles.html`: the same style as a fresh one, costs against a restyle of all), `:hover` and `:active` of touches that the page asks `render.mjs` for (`RENDER_TOUCH`) on descendant, sibling, `:is()`, `:not()` and `:has()` rules (`pages/hover-states.html`: the same style as a fresh one after each press, cancel, release and tap, a touch on 15000 more elements less than 3 ms slower with the rules than without), where a finger's pointer events go (`pages/touch-targets.html`: its moves, release and cancel to the element it pressed, which captures the pointer, also when another one came under it), what an animation frame restyles next to `box-sizing: inherit` on every element, selectors on the style attribute and Lottie-like attribute changes of what `<use>` clones (`pages/frame-restyles.html`: the same style as a fresh one, `check-frame-restyles.mjs`: clones updated in place paint like new ones, a transform next to 3000 children and attributes of cloned paths cost a fraction of restyling or cloning them), animation frames of a `::before` or `::after` (`pages/pseudo-animations.html`: the same style as a fresh one, also with an animation of the element, after the animation ended and after a class change, a frame of 200 pulsing `::after` a fraction of restyling their elements), `::before`, `::after`, `::marker` and `::backdrop` of elements that get a new renderer (`pages/pseudo-renderers.html`: about 1350 changes of the element, its parent, one in between and the pseudo-element give the geometry and style of a fresh copy and run the animations of every pseudo-element with a box and no other), where `hyphens: auto` divides words of 17 languages (`pages/hyphenation.html`), the fallback font of Chinese, Japanese and Korean text by its language (`pages/cjk-fonts.html`), a root element inserted after the old one was removed (`pages/new-root.html`), the order of a timer that came due during a long task and the messages posted before its deadline (`pages/task-order.html`: to the window, also behind other tasks of the event loop, of ports, workers, a worker's port and a frame's port, the messages first like in Chromium), `window[name]` of the page's own window, interpreted and compiled (`pages/window-names.html`: interface objects as data properties, also written and deleted, named frames and elements, names defined later, a frame that navigated, a SecurityError for a frame of another origin; with the JIT and without), reading `navigator.onLine` in a page, a frame and a worker without an `online` or `offline` event (`pages/online-events.html`), a script the user's navigation stops in a promise reaction or a `FinalizationRegistry` callback that calls guest WebAssembly ends alone (`script-stop-test.mjs`: the promise reactions of other views still run), the debug log's steps of the engine thread without the time of a nested event loop (`step-log-test.mjs`: a script's step around an alert of 1.5 s), a memory release as a step of its own after the long task that made it due (`memory-release-step-test.mjs`), the debug log's count of style and layout that script forces (`forced-updates-test.mjs`, `BL_FORCED_UPDATES=1`: the updates of a task, what dirtied them and the layout roots), the lazy files of `engine/lazy-idle.txt` loaded in idle time (`lazy-idle-test.mjs`: canvas text with emoji and Thai, a `FontFace` load and `Intl.DisplayNames` read synchronously before the load and none after it, Save-Data stops the load), the interface objects read ahead in idle time (`interface-objects-test.mjs`: once, every name, the page's own window untouched, no document left, the page's first walk over its names then takes less than half the time, not while the user works), random selectors on random trees against a plain matcher in the page (`pages/selector-matching.html`: the DOM functions, style sheets, restyles after one change and after several at once, those also with `:has()` and `:nth-child(n of S)`, `:not()` with a combinator in a rule for `::before`, shadow trees), the UTF-8 decoder with ASCII runs of every length between other characters and broken bytes (`pages/utf8-decoder.html`), native tests of WTF, Skia and the commit logs (`wtf-tests.cpp`, `skia-tests.cpp` and `commit-log-tests.cpp`, built with the engine as `wtf-tests.js`: fills that stay inside their path, the schedule of RunLoop timers, a `MonotonicTime` finer than 1 ms, the bit, string and vector paths of `CPU(WASM_SIMD128)` against plain loops) | engine build | engine |
| `jsc/` | JS tests with the `jsc` shell in node (`run.sh`), also with the JIT (`BL_JIT=1`; `module-analysis.js` checks one parse through module linking and a live binding after top-level await, `primary-expression.js` checks parsing of single tokens, captures, early errors and the cost of a list of identifiers, `llint-branches.js` checks branch conditions against booleans, `llint-two-shapes.js` in both: a property read that sees two shapes right after changes, deletes, dictionaries and GCs, and at most 1.4 times one shape, `jit-hash.js` only there: its fast paths against int32 twins; `jit-recompile.js` counts the compiles in the JIT's log, `jit-tierup.js` times one long call against many short ones, `jit-calls.js` many callees at one site against one (and ns per call of compiled and host callees), `jit-keyed.js` holes, reads past the end and compiled and host getters of the megamorphic cache against the interpreter's results, `jit-size.js` the module of a large VM-like function at most 12 times its bytecode and that of a tiny function at most 800 bytes, `jit-branch-hints.mjs` the branch hints of that module and of the runtime module valid (each on an `if` or `br_if`) and at least one per 100 bytes, `jit-runtime.js` in both: functions of several modules and realms that call the same helpers of the runtime module, each with its own context, through GCs and after all compiled code went away, `jit-cold-copies.js` and `jit-cold-callers.js` only two busy copies of a shared function compile, `jit-warmup-map.js` calls with 8000 warm functions against 500, `jit-shared-code.js` one script in several realms whose `CodeBlock`s share modules, each realm with its own constants, globals and caches, also through a full GC and code thrown away (run.sh counts the reuses), `jit-host-realm.js` in both: host functions of another realm, its builtin constructors among them, give objects of that realm, and `new` of those that are no constructors throws that realm's TypeError, `jit-host-calls.js` in both (also with the GC every few allocations): host functions (also the constant callees of builtins and object spread, and those a call site computes by its call link: `charCodeAt`, `push`, `fromCharCode`, `Math` functions through keys and variables), compiled callees with too few arguments, `apply` and spread from compiled code against the language's results, exceptions, callbacks, other realms, deep recursion and `Error.stack`, `jit-out-of-memory.js` warm functions with the heap about full stay interpreted instead of ending the process, `jit-literals.js` array literals and getters against the interpreter, also with the GC collecting continuously, `jit-literal-speed.js` an array literal against element writes and a getter against a method call, `jit-scope.js` globals and closure variables against local variables (also writes), `jit-intrinsics.js` in both: `Math.imul`, `charCodeAt`, DataView getters and typed array elements of sites that saw one type against the host functions and the interpreter, `jit-intrinsic-speed.js` those against an int32 array's elements, `jit-elements.js` element reads and writes against the same arithmetic without them, `jit-dead-stores.js` in both (also while the GC collects continuously): registers written right before exceptions, calls, tail calls, generator yields and loop exits read afterwards, its digest of all results the same with the JIT off, on and with `BL_JIT=4`; `jit-unsigned-compare.js`, `jit-instanceof.js` (also with the GC every few allocations) and `jit-typeof.js` in both: comparisons of uint32 values, `instanceof` and `typeof` against references without them, with the side effects of getters, traps and custom `Symbol.hasInstance`; `keyed-access.js` in both (also with the GC every few allocations): keyed reads, writes and `in` at sites of many shapes against the language's results after getters, setters and read-only properties were added, prototypes changed and objects frozen, with proxies, symbols, index-like strings, the global object through its proxy and another realm's; `instanceof-speed.js` in both: `instanceof` against a comparison, its cache of `Symbol.hasInstance`, patch 0187; `json-parse-cache.js` in both (also with the GC every few allocations and continuously): `JSON.parse` of a string parsed before against a fresh parse, new objects each time, other realms, setters on `Object.prototype`, `__proto__` keys, a realm having a bad time and deep nesting, patch 0189; `json-parse-cache-ropes.js` in both, also with the GC every few allocations: slices, substrings and concatenations parsed again, the cache keeps its own copy of a substring's text) | JSC build | jsc |
| `packages` | DOM tests of the packages in Chromium and Firefox (`packages/*/test/browser.mjs`: ui popups, prompts and dialogs, profile sync with the real OPFS, engine deltas of the server) | packages, Playwright | e2e-core |
| `core/` | `@browser-lite/core` in Chromium and Firefox through the test host page `core/host/`: every engine feature, including reuse of live bytecode across navigations within an HTTP cache partition (`navigation-code-test.mjs`), memory after closing a view and with many workers, fullscreen video on wide and narrow screens, SameSite cookies in every kind of request, also of shared workers (`samesite-cookies-test.mjs`) and BroadcastChannel between tabs and workers | engine build, packages, Playwright | e2e-core |
| `demo/` | the demo UI (`apps/demo`) in Chromium and Firefox: tabs (also the icons of narrow tabs, the remembered icon of each page in the history and the restored tabs, a click in the middle of a narrow tab and the menu of the tab strip, the lists of Back and Forward, single entries removed from the history panel, links dragged out of the page onto the strip and the address bar), cards of the phone layout's tab overview swiped away, the find bar on a long page, Tab and F6 between the toolbar and the page, the context menu from the menu key and Shift+F10, Copy image and Copy video frame at natural size on the host clipboard, spell checking of text fields with its menu items, keys typed right after Ctrl+L or Ctrl+F on a busy page, prompts, dialogs, settings, profile, the host's back and forward, code cache after a restart, an update notice and retry, restoring without loading, Reload, + and a typed address after an engine crash, a page's fullscreen on a host without element fullscreen like iPhone Safari, downloads that stream into the host browser's downloads, inline PDF and the sandbox (`pdf-test.mjs`, set `BL_PDF_LARGE=1` to also open a 50 MiB file), a start that fails (Try again with the progress of the download, a missing engine folder, a server that accepts no connection), the demo under the documented Content Security Policy | engine build, packages, Playwright | e2e-demo |
| `examples/` | both [examples](../examples/README.md) in Chromium and Firefox: rendering, relay tokens, own service worker, iframe, strict CSP, Vite build, `npm run relay` | engine build, packages, Playwright | e2e-core |
| `compat/` | real sites of `sites.txt` (`site-test.mjs`, the check of one site in `site-check.mjs`), informational; `host-crash-test.mjs`: the run goes on after its host browser died; `site-check-test.mjs`: the verdicts of the check and notices for challenges, blocks, site errors and consent screens, also for a page that replaced its console and for a failed host page | engine build, internet | compat |
| `bench/` | benchmarks to run by hand: `tiles.html` (280 separately transformed images, optional `?min=` median fps), `cache-size.html` in the host over HTTPS or localhost (count bytes via keys or individual response lookups), pages for `engine/render.mjs`, `slow-start.mjs` (first and second start of the packaged demo behind a slow link, `shaper.mjs`), `hosts.mjs` (the same work in Chromium, Firefox and WebKit on Linux, [measurements](../docs/status.md#host-browsers-on-linux-2026-12-28)) | engine build, Playwright | none |
| `wpt/` | the web platform tests in the engine against native WebKit, by hand ([wpt/README.md](wpt/README.md)) | engine build, Playwright, checkout of WPT | none |

`lib/` is the shared harness of the browser suites, `fixtures/` holds shared test data (WebAssembly
modules with `wasm/build.sh`, `wasm-bytes.mjs`, `certs.mjs`, `features.html` for the parity test,
`device.html` for a tap and guest APIs, `scroll-list.html` for animation callback intervals
([device checks](../docs/compatibility.md#device-checks-2026-12-13)),
`scroll-cards.html` for generation, insertion, layout and scrolling of 300 cards on phones,
`nested-layout.html` for deep block layout on load and reload and `deep-recursion.html` for deep
recursion of page scripts (both also Safari device checks),
`deep-trees.html` for trees and nested sources deeper than any stack (`core/nested-layout-test.mjs`,
`core/stack-test.mjs`),
the `avif-*.avif` pictures of `core/avif-test.mjs`).

For a [screen reader check](../docs/status.md#screen-reader-checks-2026-12-28), open
`fixtures/accessibility.html` directly and through the core test host with `accessibility: 'on'`.
Run the headed browser and Orca in one D-Bus session under Xvfb with AT-SPI enabled. Use
`--force-renderer-accessibility` in Chromium. Speech Dispatcher can use its dummy module
with ALSA device `null`. Compare the `SPEECH OUTPUT` lines of Orca's `--debug-file`.
Use desktop keys (xdotool), since Playwright keys miss Orca. After the last heading press Tab.
Check that the Far button has focus both in the host and in the page.

`jsc/basics.js` and `core/regexp-test.mjs` check Unicode matches at a `lastIndex` inside a surrogate pair.

`core/speculation-rules-test.mjs` checks prefetch requests and their tags after a rule change.

To rehearse a demo update, package two different engines with their matching demos.
Pass the first site as `<previous>` to `tools/package-demo.sh` for the second.
Run `node tests/bench/demo-update.mjs build/old build/new` with each `BL_BROWSER`.
It switches folders on one origin, rolls back and reopens a persistent profile.
It uses a manual reload for builds from before the restart notice.

The core suite includes `start-cancel-test.mjs` (failed downloads while waiting for the
storage lock or writing a profile, corrupt Wasm and retry on the same page). The demo address
bar test covers history reuse and invalidation. The profile and transport suites include
fragmented responses, stale writes, interrupted handshakes and silent connections.

`deep-recursion-test.mjs` gives WebKit's threads the 512 KB stack of an iPhone (`ulimit -s`). Only
there it fails without #800, so CI relies on `jsc/jit-stack-probe.mjs`: when the JIT probes the machine
stack, in Safari and elsewhere.

`storage-leave-test.mjs` checks that what a page stored right before the host page was left is there
at the next start, and that leaving does not wait. `storage-integrity-test.mjs` leaves pages that
store all the time and checks that their databases stay whole (`LEAVES=100` for a long run).
`storage-silent-test.mjs` leaves without an event for the core while a big database is written to a
slow disk: at most the last second is missing. It also counts the commits of `localStorage.clear()` with new
values in the log: one.

`serviceworker-restart-test.mjs` leaves the host page right after a page registered its service worker or
deleted what it stored, and looks at the first page of the next start.

`input-order-test.mjs` sends a click during a network callback with a timer already due
and a key during a script with an animation frame waiting.

`queued-calls-test.mjs` counts events of the engine that come inside a call into it while fingers,
wheel and changing layers make the threads wait for each other,
`threads-stop-test.mjs` checks that every engine thread leaves its waits at the end of the
engine, `engine-release-test.mjs` that nothing of it stays, in WebKit without asking for a collection, while a callback of it is still held or a
deferred chunk is on its way, `warm-up-test.mjs` that the engine's warm-up makes no request
(with idle file loading off in both runs of that comparison), waits for keys, takes no frame from a page opened with the start or during it and waits for chunks held back,
`engine-cache-test.mjs` that later starts download no engine file again
and report no download, and `lazy-files-test.mjs` that each lazy file is requested once. Both count the requests
with the proxy of `lib/front-proxy.mjs` (`front` option of `startStack`). `own-worker-test.mjs`
starts the engine on a site whose own service worker adds the isolation headers.

The HTTP cache tests simulate clearing during a read, store, open or cleanup, a 304
racing a replacement and a delayed or failed deletion. Range tests count host reads.

Use `openView` from `lib/host.mjs` to open a tab in a browser test. Returning the view itself
through Playwright can copy the engine heap (#1082).

The demo session suite checks unchanged snapshots, damaged history and quota pressure.
Core package tests cover worker handoff and cancellation, video frame pacing, transfer
failures and capture shutdown before a device opens.

`early-answer-test.mjs` lets servers answer uploads with 4xx and 5xx before they have everything, read on,
half close, close or reset, over HTTP/1.1 and HTTP/2.

The [attribute query test](core/attribute-queries-test.mjs) covers HTML case folding, SVG, namespaces,
lazy style changes and the cost of missing attributes.
The [style builder test](core/style-builder-test.mjs) also checks the sizes of the generated CSS setters in a build with function names.

## Run

```bash
npm ci && npm run build && npx playwright install chromium
npm test                                  # package unit tests and engine-js
node tests/run.mjs contract
node tests/run.mjs engine  [filter] [--engine=<dir>]
node tests/run.mjs packages [package]
node tests/run.mjs core    [filter] [--engine=<dir>] [--part=1/2]   # every second test, CI uses two machines
node tests/run.mjs demo    [filter] [--engine=<dir>]
node tests/run.mjs examples [filter] [--engine=<dir>]
node tests/core/input-test.mjs [engine-dir]   # a single test
```

The browser suites run in Chromium; `BL_BROWSER=firefox` runs them in Firefox (CI runs both).
Firefox needs a display for WebGL (headless it has none, `lib/` starts it headed when `DISPLAY`
is set) and an audio output for Web Audio (PulseAudio, a null sink is enough):

```bash
npx playwright install firefox
pulseaudio --start --exit-idle-time=-1
xvfb-run -a env BL_BROWSER=firefox node tests/run.mjs core
```

`BL_BROWSER=webkit` runs them in Playwright's WebKit, the engine of Safari (not in CI). On Linux it
needs the libraries of Playwright's Docker image of the same version, for example:

```bash
docker run --rm --network host --ipc=host -e BL_BROWSER=webkit -v "$PWD:$PWD" -w "$PWD" \
  mcr.microsoft.com/playwright:v1.66.1-noble node tests/run.mjs core --engine=<dir>
```

There WebKit has no WebGL in workers (`core/webgl-frames-test.mjs` says so and ends), `MediaRecorder`,
fake camera or clipboard permission, two peer connections of a page do not reach each other, and Playwright does not route requests of workers. A context of
`newContext()` has no OPFS and loses the Cache API on a reload, one of `launchProfile()` keeps both. Mouse
events have the screen position 0,0. So the tests of those fail. The last frame of a worker canvas shows
only from the second screenshot on, on an iPhone 15 at once: take them with `shownScreenshot()`. On
2026-12-29 126 of the 169 core suites passed. The others failed on one of these limits, except
`core/storage-integrity-test.mjs`: the page crashed in one of four runs, cause unknown.

Checks that need a Chromium-only API (CDP, V8 tracing) print `skip <name> (skipped in firefox)`
instead (`chromiumOnly()` of `lib/browser.mjs`); `permissions()` drops permissions that Firefox
cannot grant, and Chromium switches of a test become Firefox preferences there (fake camera and
microphone, autoplay).

`inWorkers(page, fn)` and `inNewWorkers(page, fn)` of `lib/workers.mjs` run a function in the web workers
of a page. Not with Playwright's `worker.evaluate`: Firefox 162 crashes when the thread of the worker
waits, so there the host page gets an `engine.js` that listens for the functions (#974). Its test
folder omits compressed copies of the original script (#1320).

`tests/run.mjs` runs every `*-test.mjs` of the suite one after the other and prints a summary
(GitHub groups in CI, exit code 1 on a failure). The engine folder is `--engine`, `BL_ENGINE_DIR`
or `build/webcore/bin`. The demo suite builds the demo once (Vite, `engine/` links to the engine);
`E2E_SITE_DIR` uses a folder of `tools/package-demo.sh` instead (CI tests the deployable demo).

Environment: `E2E_TIMEOUT` (ms per wait, default 180000), `E2E_VERBOSE=1` (console of the pages
and the servers, engine log), `BL_BROWSER`, `CHROMIUM_PATH`, `FIREFOX_PATH`. Browser tests start
several processes and need a few GB of memory: run one browser test at a time and switch off core
dumps (`ulimit -c 0`), a crashed headless Chromium can write a huge one. Chromium keeps its profile (with the OPFS of the
pages) and, under Playwright, its shared memory in `TMPDIR`: with less than about 1 GB free there,
uploads fail, pages stop loading and renderers crash. In a container without Chromium run them on a
host that has it. `PARITY_UPDATE=1` writes `core/parity-baseline.txt` again, `SITE_*` switches of
`compat/site-test.mjs` are in its head, `SOAK_ROUNDS`/`SOAK_TABS` shorten the two soak tests
(`core/` and `demo/`, shared pages and procedure in `fixtures/soak.mjs`).

To load the [200 URL sample](compat/sample-2026-12-28.txt) from the comparison of next73
and next79 with one engine, run from the repository root (online, outside CI):

```bash
grep '^https://' tests/compat/sample-2026-12-28.txt | SITE_TIMEOUT=60000 xargs -d '\n' node tests/compat/site-test.mjs build/webcore/bin
```

For navigation and scrolling, `core/wheel-commit-test.mjs` holds the stylesheet across
a wheel and compares the host, page and pixels. `core/scroll-restore-test.mjs` holds
part of the document and an image separately to check restoration before load.

`core/wasm-strings-test.mjs` checks WebAssembly string imports in the host and in the
engine, on a page and in a worker, including JS exceptions caught by a module.
`engine-js/api-test.mjs` runs the same cases in Node. The browser test also compares
the time for 1024 imported character reads on strings of 1024 and 65536 code units.
`core/wasm-indexed-test.mjs` measures memory growth when a worker copies bytes
through WebAssembly exports from inside an import.

`core/stress.mjs` is not part of a suite: it uses several views at random (navigation, gestures,
forms, find, dialogs, fullscreen, printing, opening and closing) on the changing pages of
`fixtures/stress-pages.mjs` until the engine ends, and prints the last actions and the stack. Run it
after changes to navigation, scrolling or a WebKit update, for example
`STRESS_MINUTES=30 STRESS_SEED=7 node tests/core/stress.mjs`; its other switches are in its head.
Each end becomes a small case in `core/stress-cases-test.mjs` (#848).

## Harness

`core/favicon-test.mjs` counts the host's SVG icon URLs through changes, Back and a broken
image. The temporary URL for each decode must be revoked on either outcome.

`core/left-page-gc-test.mjs` and `core/abort-signal-gc-test.mjs` turn off the idle
interface reader while counting documents. Its own document lasts through several tasks.

`lib/cpu.mjs` reads Linux thread clocks for `bench/hosts.mjs` and the fixed patterns
in `core/regexp-test.mjs`. The latter checks the busiest browser thread during the
first scan, using the page's elapsed time if the clocks are unavailable.

Every browser test starts its own servers with `startStack()` of `lib/`: the page under test
(`app: 'core'` the host page, `app: 'demo'` the demo with the profile store) and a relay, both
`browser-lite-server` on free ports (ready when `/healthz` answers), plus local test servers.
`stack.app(params)` is the address of the page with relay, token and parameters.

The host page and the demo (with `?debug=1`) expose `window.blTest` (browser, active view,
`open`, `load`, `eval`, `pagePixel`, debug hooks). The host page also has `window.blHost`: recorded
events (`navigation:`, `title:`, `commit:`, `icon-image:`, `permission:`, `external-url:`, ...),
answers of the request handlers (`selectAnswer`, with 'wait' `answerSelect(index)`, `permissionAnswer`, `authAnswers`, `fileAnswer`,
`dialogMode`, ...), `start(options)`, `stop()`, `select(index)`. `answerPageDialogs(page, respond)` of `lib/`
records and answers the in-page dialogs of `@browser-lite/ui` like `page.on('dialog')` the native
ones. `window.blTestOptions`, set before the start
with `page.addInitScript`, is merged into the `BrowserOptions`. Parameters of the host page are
listed at the top of `core/host/host.js` (`persistent`, `namespace`, `device`, `services`, `env`,
engine switches).

## Add a test

Put a `<name>-test.mjs` into the suite folder: engine features into `core/` (only the public core
API through the host page), UI behaviour into `demo/`. Use `check()` per check and `finish()` at
the end, pages report with `console.log('RESULT key=value')` (`collect()`). A page the test leaves
and comes back to reports from its `pageshow`: a script that leaves it before its load event
replaces its history entry, and left before its first layout it is not in the back/forward cache
(#820). Comments, labels and messages in English; a test needs no CI change, `tests/run.mjs` picks it up.
