# engine/

The browser engine: WebCore, JavaScriptCore and our embedder compiled to `engine.js`,
`engine.wasm` and `engine.data`, plus `engine.deferred-<n>.wasm`, chunks of the code the start and
common pages do not run, which the host loads after the start, and `lazy/` with files it loads on
first use (ICU data, fonts, the dictionaries of the spell checker). A host (`@browser-lite/core`) loads it into a page, gives it a
transport for TCP connections and drives it through the C exports. What has to change inside
WebKit itself (port `PORT=Wasm`, platform code under `Source/WebCore/platform/wasm/`, the
generic code paths the port takes, for example formatting of UI strings or the focus a click
gives buttons, checkboxes and links and the Tab key gives color inputs like Chrome on Linux, and
what changes when all sites share one process, for example the microtasks of a site that was left, and WebKit bugs
that real sites hit, for example the hovered element a page from the back/forward cache forgot
or the CSP parser treating `manifest-src` as unknown without application manifests,
or the policy a typed `data:` address took over from the page before, or the missing tiles of
content more than 16.7 million px down a page, or the overlay scrollbars that took the taps at
the right edge of a phone, or the hover a scroll moved to the element under the last tap, or
an interpreter cache that took the missing export of one module for all modules, or the decoded
image a compositing layer still showed, which the memory cache dropped and the layer decoded again,
or extra transforms per moving image tile (#1193), or the text shadow a filtered layer cut off at its box, or the tiles a fling on a busy page
ran away from, or the boxes with percentage heights every layout of a container laid out again,
or repeated words with letter spacing that were shaped every time,
or DOM queries that ran the selector interpreter even on elements missing the requested attribute,
or nested grids that doubled the work of measuring their widths at every level,
or the writes of `navigator.clipboard`, which the pasteboard of the WPE port dropped, or its
reads, which WebKit only allows through a synchronous question to the embedder, or the
fullscreen video a page's `object-fit: cover` cropped, or the icons of the media controls, which
the Adwaita theme reads only from a GResource, or the link address that stayed in the status
when a cookie dialog appeared under a still mouse, or the cells at the edge of a table with
collapsed borders, each of which looked through its whole column while it painted, or the AVIF
images that decoded their whole picture to learn their size and were never freed, or every
decoded frame an AVIF animation kept for as long as it lived, or the GPU
WebGL named to pages, always Apple's instead of the host's, so Google Maps drew with WebGL on a
software renderer, or the buffers of an iframe's realm that compression streams refused, or the
tile jobs of a closed view that its painting threads ran after its layer tree host was freed, or
the stencil a WebGL drawing buffer with depth went without, or the whole document that every rule a CSS-in-JS
library inserted restyled and laid out again, and the rule set of all sheets it built anew for
each, or the abort signals of a closed page, whose
listeners kept the whole page alive, or the cookies of a host that is itself a public suffix,
which the cookie jar dropped, or the tree view of an XML file or feed without style
information, which WebKit shows only with developer extras, so its text ran together, or
`performance.timeOrigin`, which moved between two neighbouring milliseconds from one read to the
next, or the media controls, which had no keys and no double click to fullscreen like Chrome's,
or the body of a standalone media document, which kept the keys from the player,
or their fullscreen bar, which stuck out at both sides of a phone held upright, or their start
button, which dropped the focus of the page when playback moved it into the bar, or the
intersection observers, which computed every target again in every frame, also when nothing had
moved, or the muted videos with an audio track that hidden pages kept playing, so the host decoded
them for nobody, or the quota of localStorage, which counted bytes, so text outside Latin-1 had
half of Chrome's room, or the parts of a date or time field, which kept taking digits instead of
moving on to the next part once full and showed today's date in grey when empty, or gaps around
a part narrower than its placeholder, or the failed
or stopped navigation that waited for the page being left to finish its scripts, so a page paused
for the navigation never got its error page and Stop did nothing, or the web fonts, each of which
restyled the whole document from scratch when it loaded, or the transform a carousel
takes off each positioned slide to measure it, which laid out the whole page twice per slide,
or the page step of Space and PageDown, which was Safari's 80 % of the view instead of
Chrome's 87.5 %, or the native light button the theme drew over the background of a select the
page had styled, so its light text on a dark site was unreadable, or the load events of images,
which WebKit dispatched all in one task, so a carousel's listeners that lay the page out held the
engine thread for many seconds, or the form controls without author styles, which took the 16px
of the standard font, Adwaita's room and its borders of 1.6:1 contrast instead of Chrome's
13.333px, size and #767676, or the host's reduced motion and contrast preferences, which the
Adwaita theme reads only from GTK's settings, or a timer that came due during a long task, which
ran before the messages of ports and workers posted before its deadline) comes as patches from
`patches/`. This includes the [upright text metrics](../docs/architecture.md) of the Skia port (#1171).

Patch 0620 [generates module bytecode during analysis](../docs/jit.md#the-first-two-swiss-map-modules).
See the [build notes](../docs/build.md#engine) for the generated CSS setter groups (patch 0560).

## Folders

- `abi.json`: the contract with the host, machine readable (exports, module hooks, events,
  features, host calls, environment). `tests/contract/abi-test.mjs` checks it against the
  sources.
- `engine.cmake`: included by the WebKit build (patch 0006): sources, link options, data
  package, the split of the ICU data (`icu-core.txt` is linked, the rest goes to `lazy/icu`
  through `tools/icu-data.mjs`; its word break rules are Chrome's, `tools/icu-word-rules.cpp`).
  `BL_PRE_JS` is the only list of the `--pre-js` files. After the link `tools/stack-guards.mjs`
  guards the recursive functions (#815) and `tools/split-engine.mjs` splits `engine.wasm` (`BROWSER_LITE_SPLIT_ENGINE`, #238). Also
  builds the native tests of WTF, Skia and the commit logs (`tests/engine/*.cpp`, `wtf-tests.js`).
- `lazy-prefetch.txt`: files of `lazy/` the engine fetches in the background once it runs (data
  package, #240).
- `lazy-idle.txt`: files of `lazy/` that load into memory in idle time once the first page loaded,
  so canvas text and `Intl` names inside a long task read them without a request (data package,
  #703).
- `bounded-recursions.txt`: recursive functions that need no stack guard, with the reason
  ([docs/build.md](../docs/build.md#stack-guards)).
- `branch-hints.txt`: branches that nearly always go one way, written by `tools/branch-hints.mjs`
  ([docs/build.md](../docs/build.md#branch-hints)).
- `frequent-functions.txt`: the functions that common pages call most often, which get no stack guard
  where another one can have it, written by `tools/branch-hints.mjs` as well.
- `hot-functions.txt`: the functions that stay in `engine.wasm` when it is split, written by
  `tools/hot-functions.mjs` ([docs/build.md](../docs/build.md#split-engine)).
- `js/`: JavaScript parts of the engine
  - `engine-pre.js`: module hooks of the engine (canvases, file writes, crash reason, shutdown,
    after which the ended workers no longer hold the module and its memory)
  - `engine-memory.js` (`--js-library`): the engine's memory, with a maximum of 2 or 1 GB when
    4 GB of address space are not free (iOS Safari has room for three such memories per process);
    with the full 4 GB in a 64 bit address space it sets `BL_MEMORY_RESERVE=0`
  - `deferred.js`: loads the chunks `engine.deferred-<n>.wasm` into every thread (`Module.blSetDeferred`);
    in Safari the page main thread reads one for a thread that cannot wait for its message
  - `overdue-timers.js`, `thread-mailbox.js` (`--js-library`), `sync-requests.js`: what Safari's run loop
    of a worker needs after long tasks, for a wake-up by another thread and in synchronous requests
    (#886, #911, #748)
  - `thread-garbage.js`: makes WebKit hosts collect the garbage of the threads (#942)
  - `workers.js`: loaded web workers for new threads, a reserve refilled in the background, those
    beyond it end when no thread needs them (#943); a worker whose `engine.js` did not load is replaced, its thread moves to the replacement
  - `webgl-frames.js`: finished frames of WebGL canvases as bitmaps from the engine thread's worker to
    the compositor's (#920)
  - `compositor-frames.js`: when the compositor makes its next frame (#922)
  - `sockets.js`: TCP streams over `Module.blTransport`
  - `http-cache.js`: HTTP cache in the host's Cache API, and the index of its entries the engine
    thread reads. Each stored request carries the body size for cleanup with one key list.
    A clear invalidates pending reads and writes. Range lookups read each part at most once.
  - `webcodecs-host.js`, `mediarecorder-host.js`: WebCodecs and MediaRecorder with the host's
    codecs (WebM muxer)
  - `warm-up.js`: what the page of the warm-up runs, in JSC (data package, #932)
  - `wasm-rewrite.js`, `wasm-host.js`: WebAssembly of the pages in the browser's WASM engine;
    numeric modules release memory with the last guest wrapper when no reference escaped (#723).
    `wasm-guest.js` is the `WebAssembly` API for the pages and runs in JSC (data package).
    The [bridge](../docs/architecture.md#webassembly-of-the-pages) passes compilation options
    and string values to the host (#1290), caches long strings (#1291) and
    exposes the host JS exception tag (#1292). Indexed access through exports reuses
    its arguments for long byte copies (#1294).
  - `wasmfs-opfs.js` (`--js-library`): OPFS root of `/data` and `ENOSPC` for a full OPFS
- `src/`: C++ of the engine
  - Start and loop: `main.cpp`, `EngineConfig.cpp` (every `BL_*` value), `EngineLoop.cpp`
    (event loop: the host's calls and the compositor's answers before the page's work, due timers (patch 0590) and frames (#1271) can wait one pass for input, at most one RunLoop pump waiting, every step over 50 ms in the debug log with its kind (`RunLoop step took N ms (navigation)`), without the time of a nested event loop inside it, which the line names apart (`, N ms in a nested event loop`), the watchdog that stops a script once the host waited its limit for it, urgent work that brings a running script to its next safepoint, where the JIT also takes its samples of interpreted code, the nested event loop of dialogs and paused scripts), `UserNavigation.cpp` (a typed address, Back or Forward of the user stops the running script of the page it leaves), `ForcedUpdates.cpp` (with the debug log and `BL_FORCED_UPDATES=1` a line per logged step on the style and layout updates that script forced: their number and time, the invalidations that dirtied them, full style rebuilds and the layout roots, patch 0190), `Exports.cpp` (`bl_*`; hovering mouse moves that wait join into one move that lists
    them all as its coalesced events. The memory report counts JSC code blocks, also without a GC), `Host.cpp` (events to the host),
    `MemoryWatch.cpp` (releases caches above `BL_MEMORY_RELEASE_MB`, 192 MB or from the core 512 MB
    on hosts with 8 GB or more, the pages' compiled JS and the page left last in the
    back/forward cache only when memory is short (patch 0088), JSC's code cache at every release
    and when a view closes (patch 0102), weak references to live bytecode during the next
    load in the same HTTP cache partition (patch 0490), a full GC soon after views closed, a release
    is a task of its own after the next frame (`memory release` in the step log), one due within
    3 s of input waits until the user paused, only when memory is short it runs at once, finds the memory limit where it can be
    reached (`BL_MEMORY_RESERVE`), memory pressure
    `moderate` above the budget and `critical` when memory is still short after the release of the JS code),
    `HostRegExp.cpp` (expensive regular expressions in the host's RegExp)
  - Views: `WebView.cpp` (also Copy image and Save as of the context menu, the menu of the menu key and Shift+F10, the word selection of a long press, paint holding: the page
    left stays in view until the new one paints, live session offsets during provisional loads), `Clients.cpp` (WebCore's clients: loads, title, back/forward cache
    restore, Tab to links, the popup blocker: a gesture or 5 s of transient activation, the link
    address and tooltip of the mouse, none after a tap, the user agent of a site: WebKitGTK's,
    with its per site quirks while site specific quirks are on, patch 0188), `ScreenGeometry.cpp` (the host window as
    every page's window and each view's place on the screen, for `screenX` and `outerWidth` and the
    screen coordinates of input events), `Scrollbars.cpp` (when the pages' scrollbars show, and that
    they take no taps on a phone), `EditorClient.cpp` (the focused field's
    input mode and keyboard hints and the text before the caret for the host's IME field),
    `Spelling.cpp` (spell checking like Chrome: Hunspell with the dictionary of the first
    language from `lazy/dictionaries`, loaded on a thread of its own when a field first needs it;
    a field's text is checked in pieces once it has the focus, typed words through WebCore),
    `Hyphenation.cpp` (`hyphens: auto`: Liang's algorithm with the patterns of the text's language
    from `lazy/dictionaries/hyphenation`, patch 0285),
    `SpellingMenu.cpp` (a right click selects a misspelled word; its corrections and Add to
    dictionary of the context menu),
    `AccessibilityTree.cpp` (the page for screen readers, #960, #1170),
    `TouchSelection.cpp` (the edges of a long press selection for the host's selection handles,
    which move its ends; the menu of the selection after a drag),
    `BackForwardList.cpp`,
    `Choosers.cpp` (the host shows the `<select>` list, color and date pickers and the
    suggestions of `<input list>`; a tap on a date field and the iOS keyboard's field arrows open
    the picker of the focused field), `VisitedLinks.cpp` (`:visited`: the addresses the views
    loaded and those of the host's history), `Printing.cpp`, `PinchZoom.h`, `HiddenViews.cpp` (hidden views wait while
    the user works in, types in or waits for a visible one, also for the first frame of a tab
    switched to and until a page a visible one loads fired its load event; their style, layout and load events wait too, and a script of theirs that runs
    when input comes pauses at its next safepoint, patch 0149), `FramePause.cpp` (a long script
    of a cross-site frame, 100 ms and more, pauses there too while the user works in its page; input that reaches the
    frame (a touch: where a finger goes down, or the frame it went down in) waits for the script, patch 0152 keeps its rendering steps for later, patch 0191 queues the engine's events and `javascript:` URLs for it, loads and documents it gets meanwhile wait with it; a pause ends once the input is
    answered and shown, at most after 500 ms, and a slice as long as the pause follows, 100 to 500 ms)
  - Graphics: `GpuRaster.cpp` (Skia over WebGL 2), `LayerTreeHostWasm.cpp` and `Compositor.cpp`
    (layers on the compositor thread, which also shows the frames painted on the CPU without
    WebGL 2, the stall log's state; a closing view's host waits for its
    tile jobs and detaches every layer that names it; a view hidden for 10 s releases its tiles), `DamageTiles.cpp` (a frame with a
    small change goes only into the host canvases of the tiles it touches, none on a video hole
    of `VideoOverlay.cpp`, or of one of up to eight regions fitted to recurring damage; all drawn in
    one framebuffer size, `Gpu::FrameSize::SharedByTiles`, each in its top left corner; emptied with a
    transparent bitmap of the canvas's size, `Module.blEmptyCanvas` in `engine-pre.js`, since Safari
    18 keeps showing a canvas after `transferFromImageBitmap(null)` and Samsung Internet the pixels
    a smaller one does not cover; dropped canvases shrink first, `Module.blReleaseCanvas`; every
    frame goes to its canvas through `Module.blShowFrame`, which in Safari draws the frames of tiles
    and host layers into canvases that keep their size, before the next one is drawn, #865, #929), `HostLayers.cpp` (layers that only animate
    their opacity and transform get host canvases whose animation the host runs; plain layers
    drawn after one over it go into a cover canvas above it; patch 0132 starts the animations a
    layer gets in one commit on one clock reading, so they share a timeline), `ScrollingWasm.cpp`
    (scrolling thread: wheel, swipe and scroll animations on the compositor's ticks; the main
    frame's position after a wheel or swipe goes to the host from there at once;
    after commit `WebView.cpp` holds wheels for the new layout),
    `WebGLFrames.cpp` (how the frames of WebGL canvases get to the compositor),
    `WorkerGraphics.cpp` (WebGL in dedicated and shared workers, on the worker's own thread)
  - Network: `LoaderStrategy.cpp` (loads, pings, downloads: a navigation that becomes one
    keeps its request; favicons, `data:` and `blob:` ones without a request; named like in
    Chrome, patch 0155; responses carry curl's load timing for `performance.timing`, #644;
    after WebCore checks a redirect, the target goes through the HTTP cache in its own partition;
    when loading resumes, also starts local requests held by WebCore, #1093),
    `SyncLoad.cpp` (synchronous loads like a synchronous `XMLHttpRequest`:
    the page waits like below a dialog, the other views go on), `Sockets.cpp`, `HttpCache.cpp`
    (with `HttpCacheIndex.cpp`, which resources it may have, so a script's other requests leave at
    once, #708),
    `HttpAuth.cpp` (401 with Basic and Digest: stored credentials, the host's sign-in prompt),
    `ViewSource.cpp` (`view-source:` pages: the source of the address with numbered lines),
    `PlatformStrategies.cpp`, `ErrorPage.cpp`
  - Storage: `Storage.cpp`, `MemoryVFS.cpp` (SQLite in memory, written by a storage thread, its commit logs by another one; the commits of a page that is left, #906), `CommitLog.cpp` (the format of the logs and what a replay takes),
    `CookieJarWasm.cpp` (`document.cookie` and the Cookie Store API, which SameSite cookies a
    document may use, #785), `BroadcastChannels.cpp` (BroadcastChannel between the views and
    workers, #793), `CryptoKeys.cpp` (CryptoKeys in `structuredClone`,
    `postMessage` and IndexedDB of pages and workers),
    `CacheStorageWasm.cpp` (Cache API of pages and workers, only on the engine thread),
    `FileSystemStorageWasm.cpp` (OPFS of the pages), `FileAccessCache.cpp`, `LazyFiles.cpp`
    (files of `lazy/` mounted read only at `/lazy`, fetched on first read or into memory ahead of
    it), `CollationData.cpp` (ICU's collation data in memory once the first page loaded, #659),
    `LazyIdleLoad.cpp` (the files of `lazy-idle.txt` in memory one after the other while the
    pages' loads and the user are quiet, #703), `InterfaceObjects.cpp` (the interface objects of a
    window read ahead in a realm of the engine's own in idle time, #709), `WarmUp.cpp` (a page of the
    engine's own runs what most pages do before the first one is there, #932), `ThreadStop.cpp` (the
    threads leave their waits at the end of the engine, #770), `ThreadMailbox.cpp` (the states
    of the threads' mailboxes in Safari, #886, #911), `ThreadGarbage.cpp` (a sleeping thread goes
    on with its garbage collection in Safari, #942), `QueuedCalls.cpp` (calls queued for a
    thread never run inside its waits, #956),
    `FontPrefetch.cpp`
    (the fonts and dictionaries the rendered text outside Latin-1 needs, fetched side by side), `FontArrival.cpp`
    (when lazy fonts arrive, drop cached placeholders and lay out affected text again,
    [#1180](../docs/decisions.md)),
    `CanvasTextFonts.cpp` (the text of a 2D canvas waits for its lazy fonts like for local ones,
    patch 0171)
  - Platform: `ServiceWorkerWasm.cpp` (WebCore's service worker server, page and worker sides
    connected through the RunLoop in IPC order, also the replies; the unsandboxed pages the
    service and shared workers run in; a service worker that does not stop is given up, not
    the process), `WebPlatformExtras.cpp`
    (polyfills and host bridge),
    `UserContent.cpp` (scripts and CSS of the host's extensions, isolated worlds),
    `WebRTCPolyfill.cpp`, `DeviceClients.cpp`, `Permissions.cpp`, `Gamepad.cpp`, `Speech.cpp`,
    `PlatformStrategies.cpp` (clipboard writes with text alternatives, #724, #1100),
    `HostClipboard.cpp` (the host clipboard on the engine clipboard: a paste, and a page's
    `navigator.clipboard.read()` after the permission `clipboard-read`, patch 0150),
    `PlatformResources.cpp` (WebCore's own images: broken image icon, text area corner)
  - `media/`: `<video>`/`<audio>`, MSE, MediaStream (as many cameras and microphones as the host
    has, its device opened before `getUserMedia` resolves, #647), MediaRecorder, WebCodecs, VideoFrame,
    `VideoOverlay.cpp` (holes of videos the host shows behind the canvas, punched by the compositor
    or, without WebGL, by the painting on the CPU, only once the host's video has a frame), `MediaMenu.cpp` (the video and audio of the context menu and its
    Loop, Show controls, the host player for Copy video frame and Picture in picture through the
    polyfill's window), frame counts of
    `getVideoPlaybackQuality()` from the host element,
    `MediaCapabilitiesWasm.cpp` (`navigator.mediaCapabilities` of pages and workers with the
    host's answers); no HLS or DASH manifest as a file, so pages stream them through MSE (one
    set as `src` fails at once and never reaches the host `<video>`); muted
    autoplay only in the view and sound (media, Web Audio) only after a user activation of the
    page are WebCore settings in `WebView.cpp` (with patch 0147)
  - `wasm/WasmBridge.cpp`: bridge between JSC and the pages' WebAssembly
  - `websocket/`: WebSockets of the pages over curl (from WebKitLegacy, WebKit license),
    `WebSocketPerMessageDeflate.cpp` (compression like Chrome, permessage-deflate)

## Contract

The full list is `abi.json`; the rules behind it:

- Prefixes: `bl_*` exports are for the host. `bl__*` exports are internal, called only from
  `engine/js` or `engine/src`. The host never calls them.
- Strings into exports are UTF-8 allocated with `malloc` (`stringToNewUTF8`), the engine frees
  them. Strings and buffers handed to hooks are copies the host owns, except where `abi.json`
  says the host frees them (`_free`).
- Pointers in JS are unsigned numbers: the memory grows up to 4 GB, and above 2 GB a pointer
  arrives as a negative `i32` where Emscripten does not convert it. Every `EM_JS` function
  starts with `p >>>= 0;` for each pointer parameter (`tests/contract/pointers-test.mjs`, #465).
- Threads: `main()` runs on its own pthread, the engine thread (`-sPROXY_TO_PTHREAD`). Exports
  may be called from any thread and run asynchronously on the engine thread, unless
  `abi.json` marks them synchronous. Hooks run on the main thread of the page.
  `engineDialog` returns at once; only the asking page waits for `bl_dialog_answer`, the
  engine thread runs the other views meanwhile (#258). For `resubmit` (a form sent again) only
  the navigation waits; `dialog-cancel` withdraws it (#369).
- Frames: the host transfers each view canvas with `transferControlToOffscreen` to
  `Module.blPresenterWorker()` (`{ blCanvas, viewId }`); the engine shows its frames there on the
  compositor thread, also without WebGL 2 (only `compositing: false` leaves them to the engine
  thread, #635). The engine worker uses a canvas only after `WebView::canvasAttached` has
  chosen the painting mode (#1080). Without that canvas, `onEngineFrame` hands
  RGBA pixels in shared memory and `bl_frame_presented` returns the buffer. `onEngineNeedsFrame`
  asks for `bl_frame` at the next animation frame. Both presenters use `blPutFrame` for CPU frames.
  It reuses one `ImageData` per thread while the damage size stays the same, drops it after
  half a second idle and copies full-width damage in one pass.
- Audio: `onEngineAudio('start', id, ring, capacityFrames, channels, sampleRate)` hands a ring
  buffer in shared memory: a 32 byte header (uint32 write frame, read frame, capacity, channels,
  heartbeat counter of the reader) followed by interleaved float samples. The engine renders
  ahead and advances the write frame, the host's AudioWorklet reads, advances the read frame
  and the heartbeat. After `'close'` the host frees the ring with `_free`.
- Network: every TCP connection is `Module.blTransport.openTCP(host, port)`, TLS happens inside
  the engine. `onclose(reason)` gets a `CloseReason` string; `Sockets.cpp` maps it to the
  socket error that picks the error page. A request whose pooled connection closes before any
  response byte goes again on a new connection (patch 0078).
- Configuration: the environment (`Module.ENV` in `preRun`) is read once at the start of
  `main()` (`EngineConfig.cpp`). `BL_FEATURES` lists the host services a page may reach;
  a disabled feature looks like a browser without it, and no `__bl*` global is ever visible to
  page scripts. `BL_STORAGE_NAMESPACE` selects the OPFS directory of `/data` and the prefix of
  the Cache API names. `BL_ERROR_PAGE` replaces the error page template (below).
- `bl_load_url` puts `https://` in front of an address without a scheme; an address that is
  still invalid (a port above 65535, a space in the host) loads nothing, like in Chrome.
- Inline PDF: with `BL_PDF_VIEWER`, `Clients.cpp` commits an empty document, sends the original
  response to the host and tracks the bounds and clip of subframes (#1060).
- Error page: shown under the failed address when a main frame navigation does not arrive:
  a web address that curl cannot load, a `file:` address without a file in the engine file
  system (`ERR_FILE_NOT_FOUND`), an `about:` address WebCore does not load (`ERR_INVALID_URL`),
  or an address WebCore refuses before the request, also as a redirect target: a restricted
  port (`ERR_UNSAFE_PORT`) or an address of only zeros (`ERR_ADDRESS_INVALID`). The engine's
  own requests (favicon, preconnect) never connect there; the error page loads no favicon.
  Redirects the engine stops get it under the address that redirected: more than 20
  (`ERR_TOO_MANY_REDIRECTS`) or one to a `file:` address (`ERR_UNSAFE_REDIRECT`).
  Like in Chrome, an answer with an HTTP error status (400 or more) and an empty body gets it
  too, kind `http` (`HTTP ERROR 500`, patch 0083); an error answer with a body shows that body.
  A `BL_ERROR_PAGE` template gets these placeholders, all HTML-escaped (unknown ones stay):
  `{{lang}}`, `{{kind}}` (`network`, `certificate` or `http`), `{{title}}` (the host),
  `{{heading}}`, `{{message}}`, `{{code}}` (e.g. `ERR_NAME_NOT_RESOLVED`), `{{url}}` and
  `{{retryLabel}}`. Title and message name an internationalized host in Unicode when WebKit's
  rules for showing one let it (`URLHelpers`), `{{url}}` stays the ASCII address.
  The engine inserts `<meta http-equiv="Content-Security-Policy" content="default-src 'none';
  style-src 'unsafe-inline'; img-src data:">` at the start, after a leading doctype: no scripts
  and no external resources, inline styles and `data:` images only. A click on any
  `[data-bl-retry]` element retries (a listener the engine installs, the page needs no script).
  The `commit` event reports `errorPage: '<kind>'`.
- Crashes: a thread that traps or aborts writes its error with the stack into engine memory
  before the error event reaches the main thread; `Module.blCrashReason()` returns it.
- Shutdown: `Module.blShutdown()` closes all transport streams, lets the engine threads leave
  their waits (`src/ThreadStop.cpp`: Safari does not end a worker inside one, #770), terminates
  them and ends the main thread's wait for their messages, so the host can drop the module (a pending
  wait keeps the page alive in Firefox, #291). Last it clears the module's own variables: a callback
  that still waits would keep the memory and the compiled code (#801). In WebKit hosts it then has
  them collected (`blCollectEngine` in `js/thread-garbage.js`, #973).

Building: `tools/build-webcore.sh` ([docs/build.md](../docs/build.md)). Threads, storage, media
and GC in context: [docs/architecture.md](../docs/architecture.md).
