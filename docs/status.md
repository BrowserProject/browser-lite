# Status (2026-12-24)

Where the project stands, what was measured, what is open. Numbers like #142 refer to
[decisions.md](decisions.md); real sites are in [compatibility.md](compatibility.md).

## Comparing next79 and next90 (2026-12-29)

The same 200 URLs as below, each in both engines one after the other in alternating
order, with the packages and test host of next90 in Chromium. All 200 verdicts agreed:
187 loaded without a notice, 11 showed a challenge or consent, two failed (certificate,
redirects). On 185 loads with matching titles the median first paint was 3.4 and 3.3 s,
CPU of the busiest worker 2.97 and 2.79 s. Paired changes had a median of 0 and -1.1 %
(10th to 90th percentile -20 to +23 % and -17 to +16 %). 17 URLs whose text length or
CPU differed most ran three more times with 9 s after the load: none differed
consistently. Screenshots were not compared.

## Comparing next73 and next79 (2026-12-28)

[200 public URLs](../tests/compat/sample-2026-12-28.txt) on 197 hosts, 120 URLs
from the earlier 310 and 80 more. Fresh Chromium contexts at 1280 by 800,
matching packages, alternating order on two shared machines. Each pair ran on
one machine. Also loaded directly in Playwright WebKit and Chromium.

| [Site check](../tests/compat/site-check.mjs) | next73 | next79 |
| --- | ---: | ---: |
| Loaded without a notice | 187 | 184 |
| Challenge or consent | 9 | 9 |
| 60 s limit | 2 | 5 |
| Navigation error | 2 | 2 |
| Median first paint on 180 matching loads | 7.93 s | 7.44 s |
| Median CPU to load on 181 matching loads | 2.77 s | 2.63 s |

195 verdicts agreed. Dropbox, SoundCloud and ANA missed the limit only on
next79 but loaded on both on repeat. Two challenges also differed. Repeated
38 URLs including all five differences and found no consistent regression.
161 of 398 screenshot pairs matched exactly before or after two 800 px wheels.
Consent, changing content and late images varied. Some visual changes and slow
loads were only sampled once. CHECK24 screenshots needed a repeat.
Some native captures needed retries after media library errors or timeouts.

On loads without a notice and with matching titles, the median paired change to
first paint was -0.8 % (10th to 90th percentile -29 to +40 %). CPU of the busiest
renderer worker from host navigation to load changed -1.2 % (-17 to +20 %).
Eight warm profiles on next79 took 2.6 to 17.5 s to first paint. Parsing JS,
generating bytecode and interpreting JS took 31 to 64 % of busy samples on that
worker, painting 2 to 8 %. Angular Material, MudBlazor and Swift Forums came
within 1 % of native WebKit text length after another 7 s on repeat.

- Eight attribute queries agreed with `matches` on 195 initial pages with fewer
  than 12000 nodes per build. Two controlled runs per build also passed 1372
  query checks and 50000 branch checks each (#1231, #1240).
- WebGPU Report and Hello Triangle showed missing WebGPU in both builds and
  WebKit. Chromium exposed the API but had no adapter. The three.js particle
  demo drew with the fallback. WebGPU Fundamentals showed a warning.
- Challenges in browser-lite: Canva, Revolut, Stack Overflow, CodePen, Rome2Rio,
  npm, ScienceDirect, Lufthansa and phpBB. Both builds and WebKit rejected the
  Hextris certificate and hit the redirect limit on Typography.com.

### WebAssembly in DartPad

Twice both builds stopped at an imported global where native WebKit and Chromium
showed the editor. #1290 to #1293 let the editor start. Its worker then ran out of
memory at 4 GiB. During 3.7 million calls malloc use grew from 249 to 3046 MiB,
with 19 host references, 282 guest tokens and 28908 cached string units throughout.
The reported 4 to 8 MiB JS heap covers the main VM only.

A JS import wrote each byte through a module export before JSC could collect
temporary wrappers and arrays. With #1294 engine memory stayed below 308 MiB
through 88 million calls. The Flutter counter preview appeared in both runs,
still minutes after load. Engine memory peaked at 1307 and 1391 MiB during
preview startup including downloads and text decoding. In the longer observation
malloc use fell from 1268 to 732 MiB. Native runs showed the preview within
about 50 s. Whole web process peak RSS was 3274 MiB in WebKit and 1825 MiB in
Chromium (worker heap sampled up to 945 MiB). RSS includes other memory too.

On devices the editor started on a Pixel 9, and Run was enabled about two minutes
later. On an iPhone 15 (iOS 27) only the cookie bar showed because Safari threw while
listing the imports. With #1330 the editor showed within 50 s there, on 2026-12-29.
Run stayed disabled. In a second session iOS ended the page after 61 and 58 s, when the
engine's memory had grown to 1135 and 1101 MB, then the demo opened its start page
instead of restoring DartPad a third time. Its compiler worker needs more memory than
an iPhone 15 gives a page. Open.

Two alternating warm Chromium runs walked 1, 64 and 1024 KiB of ASCII via
`length`, `substring` and one `charCodeAt` per character. All sums matched.

| Elapsed ms | next79 | With #1290 to #1293 |
| --- | --- | --- |
| Page callbacks | 10 to 14, 362 to 443, 4205 to 5247 | 6 to 13, 593 to 708, 5996 to 6070 |
| Requests js-string | 5, 269 to 293, 4684 to 4889 (still callbacks) | below 1, 7 to 10, 73 to 77 (builtins) |

The cache avoids copying the whole string per call. The 1 MiB callback walk
still took up to 44 % longer. Builtins ran about 60 times as fast.

## Release rehearsal of 2026-12-28

- An empty engine script after a successful start now rejects instead of taking the previous
  factory (#1260). Packaging checks for mixed files (#1280).
- The container health check follows `PORT` (#1261). It needs IPv4 loopback.
- The examples close the Wisp transport even on a failed start (#1262).
- A worker that never takes control leaves no listener after timeout or destroy (#1263).
- Local tarballs and a packaged next75 engine without notices (#1264): the copied examples passed
  in Chromium and Firefox, including strict CSP. Chromium also ran webpack 5.114.4 under a
  custom engine path and Next.js 16.5.3 (App Router, production). Two tabs on one origin
  held distinct namespace locks.
  The same build served from two paths does not test storage compatibility across releases.
- Three local runs of the Node 24 CLI with a reverse proxy, signed tokens and the address
  limit raised to 1200: 1000 idle WebSockets used 99 to 104 MiB RSS in the relay
  (61 MiB at start), 120 ms CPU in each 5 s sample starting 0.5 s after connecting.
  With a 2 s idle timeout, a stalled target and a paused client counted as two timeouts.
  SIGTERM with a stream open exited cleanly in 0.73 to 0.91 s. Reconnect after restart worked.
  Measure again with your traffic before setting capacity limits.
- The [threat model](security.md) distinguishes TLS to the target from TLS to the relay (#1265).

## Demo updates on Linux (2026-12-28)

[Rehearsal](../tests/README.md) on one origin with the relay left running. Packaged
c5561d22 with next73 and 5724e625 with next79 and deltas. Neither original page offered
a restart. Manual reload worked in Chromium and Firefox. In Playwright WebKit it lost
localStorage and IndexedDB even with one window. Each file held all three databases
(#1282). Same-size cookie changes could also disappear within a second (#1283).

Seconds until first paint and the active page confirmed cookies, storage and service
worker control. One run per cell on shared machines over localhost. The last row includes
browser launch. After the first row both sites had the fixes. The folder switch kept the
draft, playing audio and a 128 KiB download intact. New views and workers worked. Only
the accepting window restarted. Tabs, Back, visits, bookmarks and settings returned.

| Case | Chromium | Firefox | WebKit |
| --- | ---: | ---: | ---: |
| Manual reload from original next73 into fixed next79 | 3.9 | 12.1 | 7.8 |
| Accept next79 | 6.7 | 8.3 | 9.2 |
| Accept rollback to next73 | 6.4 | 8.0 | 10.7 |
| Close without accepting and reopen | 7.2 | 12.2 | 19.5 |

- All three hosts kept a form through a failed update check and reminded again after
  Later (clock advanced 61 min). With the original builds, Try again recovered the session
  after failed Wasm requests in 3.8 to 8.6 s and after half a module in 1.8 to 7.7 s
  (one run per host). The old core got `engine-missing` for a removed URL. Pointed at the
  new folder it started too (both ABI 63). [Packaging](build.md#packaging) rejected
  next73 JavaScript in the next79 folder. When the server served the whole next73
  engine under the next79 URL after packaging, all three browsers loaded it.
- No persistent JSC bytecode (#215). In Chromium each engine missed V8's cache on first
  start, then hit its own URL (#237). Across 16 browser launches with these two builds
  the reported site usage settled at 46466 bytes but the Wasm code cache files grew
  from 56 to 390 MB in total. The host controls eviction. No immediate cleanup.

## Demo on short screens (2026-12-28)

In Chromium, Firefox and Playwright WebKit at 360 by 300 the buttons of a long prompt
ended at y=356 before and y=236 after #1251. At 360 by 220 the bookmark editor started
9 px above the window before and 8 px inside after. These are emulated window sizes.
The test also doubles the demo text sizes for permission and sign-in prompts.
At 320 by 200, History, Bookmarks and Downloads opened from the address field by shortcut
now take focus and Escape returns to the menu button (#1252).

In Playwright WebKit a simulated keyboard could close before the first resize was
delivered. Observing the root in the demo missed the same change. Waiting for layout
in the test instead let both events through (#1253). The phone suite still needs
verification of screen orientation and toolbar hiding during scroll in WebKit.

## Compatibility checks of 2026-12-28

- In Chromium, next53 and next67 with their matching packages gave the same
  [site check](../tests/compat/site-check.mjs) verdict on 304 of 310 live URLs
  (271 hosts, alternating order, median 12 s between starts). Neither crashed.
  Next53 had 291 loads without a notice and next67 had 287. Four more URLs
  showed a challenge on next67. Each missed the 60 s limit on three URLs.
  The `manifest-src` warning disappeared on 28 URLs (#1130).
- On 281 loads without a notice and with matching titles, median paired CPU
  change to load was -0.1 % (10th to 90th percentile -18 to +27 %). This counts
  the busiest renderer worker from host navigation. Of 620 screenshot pairs
  after load or timeout and after two 800 px wheels, 231 matched exactly.
  Consent, changing content and late images also changed the pictures.
  Of 50 URLs that looked different, loaded three more times per engine in turn, none differed
  steadily. The challenges and time limits came and went with both engines.
- Firefox scroll restoration (#1133). Under load the former test on next61 passed the
  first Back check in 37 of 37 runs. In the 36 with request logs the second request
  for the page came 0.34 to 15.36 s after the request for the other page (median 2.16 s).
  One run hit the 300 s limit later in the separate cache check. The other 36 passed.
  In three controlled runs, missing the link left no Back entry and took 60.3 s from
  click to timeout. Skipping eviction restored the page from cache and took 20.5 s.
  Skipping Back left the other page in view and took 20.4 s. Only the first fits the
  64 s CI run including startup. CI recorded no intermediate state, so the original
  cause remains an inference.
- [AG Grid](flows.md#reading-the-flows) scrolled by the requested 625 px in the unchanged
  engine and Chromium when the wheel targeted a visible data cell.
- A wheel after commit waits for the new layout (#1132). The early wheel and the comparison
  of left and right origins are in [flows.md](flows.md#confirmed-differences-and-retests).
- The CSP parser recognizes `manifest-src` (#1130). Application manifest loading stays off.
- [Library review](build.md#release-review-of-2026-12-28) for compressed responses, images,
  fonts and storage (#1160). The 694 font slices grew by 13,432 bytes.
  Complex text, canvas text, CJK, font stacks, symbols and WOFF2
  gave identical pixels. In the font metrics test only the Cyrillic line changed (1,562 pixels
  with the revised outlines in Noto Sans Mono). Four geometric shapes now take four cells
  instead of eight, in regular and bold. ICU and the emoji data stay on Unicode 17.
- A Unicode regexp matches from the start of a surrogate pair even when `lastIndex` points at
  its second code unit (#1120). Legacy case-insensitive regexps recognize the eight pairs added
  in Unicode 16 and 17 (#1122).
- Pressing a link uses the current prefetch rules even after the page replaces a set of rules
  that included an immediate one (#1121).

## Emscripten 7 trial of 2026-12-28

WebKit 2.54.6, same list of hot functions. Six starts each in rotating order, fresh Chromium
to host ready on a blank page. Median and range in ms. CPU counts the whole test container.

| Build | First Wasm bytes | All Wasm bytes | Start CPU | Start elapsed |
| --- | ---: | ---: | ---: | ---: |
| next61, SDK 6.0.10 | 64,079,656 | 101,424,323 | 3119 (2688 to 3423) | 1317 (1041 to 2623) |
| #1160, SDK 6.0.10 | 64,216,527 | 101,328,360 | 3154 (3015 to 3328) | 1160.5 (1047 to 2006) |
| #1160, SDK 7.0.5 | 65,392,389 | 101,207,657 | 3209 (2851 to 3353) | 1199 (1024 to 2055) |

In five rotating rounds of `bin/bench`, the geometric mean of the nine median CPU times
relative to next61 was 1.018 for #1160 with SDK 6 and 1.004 with SDK 7. The geometric
means per round ranged from 0.858 to 1.248 and 0.665 to 1.222 respectively. With the
same libraries the SDK 7 to SDK 6 ratio was 0.987 (rounds from 0.535 to 1.107).

Octane v9 in the JSC shell with the JIT and #1160 scored 3289 (2232 to 3922) on SDK 6
and 2529 (2208 to 4245) on SDK 7. Three runs each in order 6, 7, 7, 6, 6, 7. The score
depends on elapsed time and varied widely under load.

Both builds with #1160 passed core smoke in Chromium and Firefox. With SDK 6 the image,
AVIF, font, vertical text, cookie, storage, compression and spelling checks passed in both.
The engine suite passed except for the limits page, killed at the 4 GiB container limit
with both next61 and #1160.

Keep SDK 6 (#1163). SDK 7 saved 120,703 Wasm bytes overall but added 1,175,862 to
the first module. Equal speed is unproven. The trial (#1161, #1162) needed a Clang
attribute fix and changes to the mailbox and OPFS glue. The linker still warned
about dependencies on internal SDK constants.

## Security update of 2026-12-22

- WebKit 2.54.5 (#760, since 2026-12-28 2.54.6, #1031), the libraries with security fixes (#761, #762), SameSite cookies (#785) and
  BroadcastChannel (#793). The first engine with them sent only one header per request, because curl
  8.24 copies the list WebKit appends to (#784, fixed). The measurements below are from the engines
  before it.
- `engine/hot-functions.txt` and `engine/branch-hints.txt` are renewed for WebKit 2.54.5 with the
  loading and style work: 46 MB `engine.wasm`, 25 chunks.
- A start without WebGL waited for a chunk with the renewed list of hot functions, main's did not.
  The recorder now starts such a host too, and knows what only a slow start runs (#814).
- The update drops the stored cookies once: the cookie database has a new schema (#785).
- The update targets in [security.md](security.md#security-updates) are confirmed (#763). Open: the
  gaps of SameSite cookies [below](#open-features).

## Device checks of 2026-12-24

The engine of 37312d3 (the first with the security update) on BrowserStack: iPhone 15, iPad 10,
Moto G71, Galaxy S25, Pixel 9, macOS Safari, Windows Firefox, Chrome and Edge. It never ended.

- iPhone and iPad: 12 of 12 starts in one tab each, no `RangeError` on GitHub, BBC News, 20min.ch
  and galaxus.ch. Later starts show the page after about 2 s on the iPhone, 4 to 5 s on the iPad.
- YouTube at 720p60 drops no frame in Safari and Firefox. Arial and Times have the widths and line
  heights of the host browser.
- Open, found there: Arabic words sit at different heights and the dots of a final yeh touch the
  letter, in every browser, also before the update. Safari painted one of 8 loads of
  Google's consent dialog from misplaced tiles. On the Moto the picture of a page being left once
  lost its lower part. 20min.ch still blocks the Moto for 3 to 4 s at a time while it loads.
- Fixed since: the misplaced tiles in Safari. A tile showed its new picture before the page main thread
  had given its canvas the new size, so a busy page showed it squeezed or stretched (#929). With a
  test page 119 of 119 dialogs before and 0 of 116 after on the iPhone 15, 65 of 86 and 0 of 94 in
  macOS Safari. Of the sites only one load each of aajtak.in and trivago.de on the iPhone was looked
  at since; both dialogs were right.
- Fixed since: in Chrome and Edge a YouTube page in a frame turned white. YouTube starts a view
  transition once its app is there, and after one a frame could miss every further change (#860).
  Windows Chrome stayed white in 6 of 35 loads of that page before and in 0 of 38 after, Chromium
  locally in 11 of 138 before and in 0 of 75 after.
- Fixed since: without WebGL, or after the compositor lost its GPU, the engine ended when the view
  got narrower in a view transition and the page then needed a horizontal scrollbar (#863). Found
  with a test page in Chromium, Firefox and WebKit, not on a device.
- Fixed since: without WebGL a view transition that was skipped, or whose view was hidden, while it
  animated left its half blended picture in view (#909). A callback of a transition that removes its own
  frame ended the engine (#910). Found with test pages in Chromium, Firefox and WebKit, not on a device.

## PDF files on devices (2026-12-28)

With the engine of #1031 and the viewer of #1061, https://arxiv.org/pdf/1706.03762 (15 pages) opened on
an iPhone 15 (Safari), a Pixel 9 (Chrome) and macOS (Safari) with sharp text, its links and the controls of the
viewer in reach. Printing was not tried on a device.
The desktop test requests Print before a password retry and checks the pages prepared after unlock (#1172).

On next67 with #1190 a scripted pinch on page 19 of a generated 500 page file took the Moto
from 54% to 62%, and on page 17 the iPhone from 51% to 59%. Both stayed at the starting scale
before. The test dispatched 24 one pixel moves inside the viewer, not a physical gesture.

BrowserStack, next67, one run per file with #1190. The generated PDFs had 500 text pages,
64 pages with different JPEGs (46,287,201 bytes) and four encrypted pages (AES-256).
All three devices scrolled, rejected a wrong password, accepted the right one and highlighted
the only match on the last page of each file. Find includes the PDF.js delay, sampled every
100 ms. Memory is the sum of width times height times four bytes of attached canvases after
scrolling and WebAssembly memory in use (MiB). Neither counts the host PDF.js heap or total
process memory.

| Device | Find ms, text / JPEG / locked | Canvas MiB, same order | Engine MiB | Pinch on text |
|---|---|---|---|---|
| Moto G71 Chrome | 567 / 328 / 306 | 48 / 48 / 19 | 51 / 94 / 50 | 54% to 62% |
| iPhone 15 Safari | 362 / 369 / 360 | 57 / 57 / 23 | 49 / 94 / 49 | 51% to 59% |
| iPad 10 Safari | 360 / 412 / 360 | 123 / 123 / 49 | 59 / 102 / 58 | 113% to 129% |

Hiding the view for two seconds and showing it again kept the last page on both Apple
devices. The Moto returned to page 1 on both long documents. Ignoring empty resize reports
(#1191) kept page 500 on a repeat. This tests view visibility, not suspension by the OS.
Save through `view.savePage()` opened the original PDF in Safari on both devices. Chrome
stayed in the reader. The device tests could not verify files on disk. The Chromium and
Firefox demo tests compare the bytes and name after a click on Download.

## Animation and scrolling on phones (2026-12-28)

On BrowserStack we ran the spinner with a shadow beside a blur (`filters` in
`tests/core/damage-tiles-test.mjs`, #1028). The demo counted compositor frames with
`framesShown`, which can run ahead of the display. The table gives the median fps and range of
three 8 s runs per build, alternating after one pair to warm up.

| Device | Before #1028 | After #1028 |
| --- | --- | --- |
| Moto G71 | 59.7 (59.7 to 59.9) | 59.9 (59.7 to 59.9) |
| iPhone 15 | 62.5 (61.5 to 63.0) | 61.8 (61.5 to 62.0) |

The demo had one tile canvas before and five after. Neither phone showed a clear gain in fps.
Two builds that both included the filter change gave similar results, 59.9 and 59.7 on the Moto,
62.1 and 61.9 on the iPhone.

A separate page without network requests (see [scroll-cards.html](../tests/fixtures/scroll-cards.html))
made 300 cards with a heading and 120 words each, read the body height,
then scrolled 30 px per animation frame for 4 s. Three loads in the same engine after a restart.
The page timed generation of the HTML, insertion and the forced layout in ms on the first load.
The demo counted compositor frames from the start of scrolling until the page reported the end.

| Device | Generate | Insert | Layout, first / second / third | Scrolling fps, first / second / third |
| --- | --- | --- | --- | --- |
| Moto G71 | 215 | 26 | 666 / 361 / 219 | 52.0 / 59.1 / 58.5 |
| iPhone 15 | 64 | 7 | 168 / 34 / 48 | 58.2 / 59.6 / 59.6 |

The first read of the body height cost most. In Safari itself the first load took 2, 1 and
12 ms and got 60.2 animation callbacks per second. In another Moto G71 session in Chrome it took 15, 5
and 58 ms and got 59.8. The longest interval between callbacks on the first scroll was 24 ms
in Safari and 20 ms in Chrome, 57 and 187 ms in the engine. One series each.

On the live English Wikipedia article on WebKit the demo measured these times from the
request to navigate in ms. Our script scrolled as above starting 450 ms after load. It timed
callbacks also after reaching the end. First visit per device, with different donation banners.

| Device | Commit | First layout | First paint | Load | Callbacks/s | Longest gap (ms) |
| --- | --- | --- | --- | --- | --- | --- |
| Moto G71 | 3438 | 6362 | 6753 | 8464 | 2.5 | 1962 |
| iPhone 15 | 294 | 845 | 1067 | 1897 | 57.1 | 63 |
| iPad 10 | 433 | 1575 | 1870 | 3817 | 26.1 | 376 |

On two later visits the Moto loaded in 2602 and 1731 ms with 19.9 and 22.4 callbacks/s.
On that last page a second scroll 10.5 s after the first started got 47.9 callbacks/s,
the longest gap down from 350 to 69 ms. The trace did not identify which script or rendering
step cost most during the first scroll.

On iPhone 15 and iPad 10 a second `data:` tab opened right after the first page loaded
stayed blank. New foreground tabs now start visible (#1092). Views created hidden also resume
their local requests (#1093). Of two started while the front page loaded, one shown right away
and one left hidden, neither loaded in 5.5 s before. After, measured from the start of the front
page, they loaded in 0.45 to 1.30 s and 1.46 to 2.32 s on the iPhone (two runs), 1.61 and 2.62 s
on the iPad (one run). The Moto also went from neither to both, in 1.31 to 5.24 s and
2.32 to 6.25 s (two runs). A third closed right away never loaded.

On all three devices a reload with the demo's running mark left in place, as after an unexpected
end, brought both tabs back. Simulated memory pressure discarded a background web page and
kept the active tab. A real OS eviction is still untested.

## Page loads on phones (2026-12-26)

Recorded copies of pages, answered by a server behind the same relay and tunnel, as a first visit; the
numbers are in decisions 931 to 933, 953, 954 and 966 to 969.

- V8's code cache works: on a later start the Moto makes the first view in 0.1 instead of 0.9 to 1.6 s, and
  a page opened with it paints after a third of the time.
- Open: a first start. On the Moto 2.4 to 3 s pass from the view to the commit of a page that the
  network answers in 0.3 s. The engine thread works all that time: about 0.8 to 1.3 s for the first view
  (style of the empty document, its layers), 0.4 to 0.8 s for its frames, 0.3 s for the WebGL contexts,
  0.6 s for the page extensions. Nothing there waits for the network, and an earlier commit alone
  brings the first paint hardly forward (#967). Not worth it either: the WebGL contexts later (#968),
  a start with fewer workers (#969).
- V8 writes its code cache anew for each MB of code it has optimized, up to 29 MB each time (Chromium on
  a desktop). One engine keeps it (12 later starts on the Moto over 8 sites). But phones that load two
  engines in turn lose it now and then, the next start is then as slow as a first one. So comparisons
  of two engines there need a first round that does not count, and leave out later starts whose page
  commits after more than 1 s.
- Open: a page opened with the start gains nothing from the warm-up (#932), which leaves about 12 MB more
  in the engine memory until the next collections.
- Open: the gap to native, load events of 0.4 to 2.9 s on the Pixel. In a warm engine the profile of a
  load is flat: parsing scripts and making bytecode 15 to 45 %, running them 10 to 50 %, style 5 to 35 %,
  parsing style sheets 5 to 20 %. Checking the syntax of scripts on another thread gained nothing on
  phones (#966). The larger part is on the first call of each function, when it is parsed again and
  gets its bytecode: 0.9 to 1.6 s per page on the Moto, 0.26 to 0.46 s on the Pixel (3 sites with much
  script, up to the last one, some of it after the load event). Only keeping bytecode between loads
  would save that; a cache of it brought nothing on GitHub's runners (#215) and was never measured on a
  phone.
- Fixed since: with the warm-up on and `engine.compositing: false`, the first CPU frame could
  take the view canvas before GPU setup and keep it on the CPU until the view closed (#1080).
  Chromium fell back in 5 of 12 starts and then none of 12, Firefox in neither set. With an
  800 ms delay before attachment both took the 2D context in all three starts and after the
  fix the bitmap renderer in all three.

## Host browsers on Linux (2026-12-28)

`tests/bench/hosts.mjs` (#1088), three rounds of Chromium, Firefox and Playwright's WebKit in
turn on the same shared machine, 3 CPUs, 4 GB, Xvfb. Median ms of CPU time on the busiest
browser thread still there at the end of each step. Each run starts a fresh browser, without
a cached engine. Software graphics, no Apple devices.

| Work | Chromium | Firefox | WebKit |
|---|---:|---:|---:|
| Start to engine ready | 549 | 1300 | 938 |
| First page, 500 rows, to first paint | 532 | 263 | 301 |
| 30 animation frames scrolling 50 px each | 87 | 100 | 104 |
| 30000 canvas fills and a read | 87 | 125 | 106 |
| WebGL 2 context, 3000 scissored clears and a read | 19 | 95 | unavailable |
| Same again on that context | 10 | 59 | unavailable |
| A 3 s VP8 clip to the end | 154 | 91 | 168 |
| Warm JS loop, 3 million integer steps | 68 | 71 | 63 |

- A control without the engine running, three rounds on another Linux machine: reading the
  64 MB Wasm file on localhost took 300, 685 and 1165 ms of CPU time, then compiling its bytes
  took 156, 470 and 150 ms. The engine streams the compilation. Wall times on both machines
  moved with load (Firefox start 2.7 to 5.4 s on the first machine).
- Firefox spent the WebGL time on its CanvasRenderer thread. In one control the same clears on
  the host page with the context already made took 70 ms there and 10 in Chromium. WebKit has
  WebGL on that page but none in the engine worker. The clip reached 74 frames in WebKit after
  #1084. Before it stopped too early in all five runs.
- Host keydown to page keydown, median of 15, wall ms at 1 ms resolution. Right after first
  paint 1, 885 and 178 ms (Firefox 167 to 1197). A second burst after 1.2 s, 50 ms apart,
  took 0, 1 and 1 ms. The first keys could wait for deferred code (#1089). In a further
  three rounds alternating the original split with one including the keyboard recording, the
  first burst in Firefox went from 292 to 388 ms to 1 ms in each run, WebKit from 183 to
  399 ms to 0 or 1 ms. Chromium stayed at 0 or 1 ms.
- Back to the first page in Firefox also waited for chunks (#1089). Three alternating runs
  of `hover-history` on the same machine, from the call to the first persisted `pageshow`,
  took 782, 229 and 11 ms with the keyboard recording alone. Including Back took 8, 13 and
  16 ms. The second Back in each run took 6 to 10 ms.

## Firefox sweeps on Linux (2026-12-28)

The core host now installs the Firefox worker listener also for packaged engines (#1320).

A partial sweep with next84 in 4 GB containers without a sound output passed 119 of 124
core scripts. Three failures were missing sound, `heap-above-2gib` passed with 9 GB and
`frame-pause` on repeat. Open: `serviceworker-restart` failed once in CI on 3a8df8c0,
where data a page deleted right before it was left came back. 275 such deletions in
Playwright Firefox with 2 CPUs did not repeat it. The test now names the round.

Three runs under Xvfb of each of 155 core and 48 demo scripts, including their usual skips.
The runs used shared machines, with different builds as fixes landed. Of 609 runs,
57 failed in 41 scripts. The counts below include failures before a fix.

- Demo failed once in `download-stream`, `find`, `input`, `keyboard-menu`, `shortcut-keys`, `tab-swipe`,
  `toolbar-focus`, `ui`.
- Core failed three times in `background`, `host-layers`.
- Core failed twice in `accessibility-pointer`, `audio`, `hover-history`, `images`, `media`,
  `memory-release`, `navigation-stops-script`, `network`, `paint-holding`, `request-start`, `smoke`,
  `websocket-tls`.
- Core failed once in `abort-signal-gc`, `capture-devices`, `clipboard`, `compositing`, `damage`,
  `dialogs`, `frame-pause`, `hidden-page-paint`, `images-layers`, `left-page-gc`, `regexp`,
  `scroll-anchoring`, `scrollbar`, `stack`, `stuck-tile`, `warm-up`, `webgl-frames`, `webrtc`,
  `worker-load`.

The focused runs of the corrected demo tests and of `accessibility-pointer`, `clipboard`,
`compositing`, `media`, `network`, `paint-holding`, `smoke` and `websocket-tls` passed in Firefox.
A container without sound failed `audio`, `webrtc` and one `smoke`. All passed with a sound
output. One `warm-up` counted two emoji shards. Delaying one idle font download in the
control reproduced the failure with three shards in Firefox. With idle loading off on both
sides the same 993 steps added no request (#1201).

The local load average reached 117 on ten CPUs. In one run a 3 s image animation took 20 s.
In `hover-history` the first restore came after the 10 s limit twice. On a quieter machine
with the trial split, `background`, `host-layers`, `hover-history`, `memory-release`,
`navigation-stops-script` and `request-start` passed. Requests arrived in 2 to 6 ms (limit 50).
The runs do not establish the cause of every failure. In `damage` one comparison after wheel
input differed from the full frame in the blurred box by at most two levels per channel
(4420 pixels).

Under load in Firefox, 3000 calls after a normal release took 56 ms (warm 13 ms,
cold 1874 ms). The old check failed above 46 ms. Counting linked code blocks (#1202)
in Chromium and Firefox gave 3014 both before and after the calls. Under pressure
both went from zero to 3001.

One of 12 Firefox traces of `left-page-gc` under load counted two documents.
They were the current page and `interfaces.invalid`, the idle reader. With the
reader off, all eight repeats gave one document (#1204).

Two of eight Firefox scans of 1400 fixed patterns took 251 and 282 ms with
contention. Their busiest browser threads used 53 and 54 ms of CPU. The 200 ms
CPU check (#1205) passed in both hosts with and without contention. Adding a
redundant lookahead before the fixed prefix to bypass #1023 failed the check
at 2252 ms in Chromium and 2952 ms in Firefox.

Of 24 core scripts repeated with audio output, all passed without added load.
Under load, `memory-release`, `left-page-gc` and `regexp` failed as above and
passed on focused reruns after the changes. The first six scripts ran with load
averages of 81 to 91 on ten CPUs. The other 18 shared two CPUs with a task busy
half the time on one. Requests arrived in 3 to 29 ms. All 87 exact frame
comparisons in `damage` passed in each sweep. Another 12 repaints during wheel
input and 16 wheels while zoomed matched too. The earlier difference remains
unexplained.

`threads-stop` failed once in Chromium in CI (13 of 14 workers answered after the end of the
engine). It passed 24 of 24 repeats on the server and the rerun in CI. The cause is unknown.

## Long sessions on Linux (2026-12-28)

One next67 engine per host ran for two hours on different shared machines. Ten views
at a time mixed eight public sites and local fixtures, links, Back, reload, forms,
downloads, PDF handoff, background timers, animation, video, audio, WebGL, workers
and sockets. Stopping and restarting the relays restored connectivity. Switching
host tabs did not hide the page under automation, so the host sent visibility changes
as in `core/background-test.mjs`. No engine crashed.

| Measurement | Chromium | Firefox |
| --- | ---: | ---: |
| Ten-view cycles, including a 20 minute stretch without forced collection | 79 | 77 |
| Key delivery, median / p95 / max in ms | 6 / 30 / 88 | 13 / 53 / 128 |
| Click delivery, median / p95 / max in ms | 7 / 23 / 38 | 32.5 / 84 / 370 |
| Navigation away from an endless script, 39 times, ms | 25 to 145 | 70 to 171 |
| Peak sampled malloc / JS heap / GPU layer textures, MB | 261 / 11 / 21 | 266 / 11 / 21 |
| Documents at peak / after closing and GC / after cache release | 85 / 0 to 65 / 0 | 84 / 0 to 64 / 0 |
| Final malloc in use / WASM memory, MB | 74 / 324 | 73 / 326 |
| CPU seconds of the whole container in four idle waits of 65 s each | 3.2 to 4.7 | 2.3 to 6.3 |

Input times include Playwright and the console reply (100 and 98 clicks, five keys
each). Two early Chromium cycles missed the visibility step and the actions after
it. One Firefox cycle lost its closing log. After closing, the JS heap and layer
textures measured below 1 MB. No media player, view canvas, worker canvas with
pixels or page socket stayed. After a minute 20 host workers and five relay
connections remained. Both ended with zero streams. From cycle seven on, releases
every third cycle left 68 to 76 MB of malloc in use.

In both hosts on next53 and next67, 50 cacheable SVG images left 50 documents with
a frame and no URL after closing and GC. Releasing the cache dropped all 50.
Five batches of ten local views left 43 to 44 MB of malloc after each release.

The core test host kept a blob URL for every favicon. In Chromium and Firefox the favicon
test left 13 of 13 URLs live, now zero in both (#1200). The long runs ended with 1052
and 1032 blob URLs. On next53 and next67, opening and closing 40 tabs with one icon
each left 40 URLs, now zero on next67. This was in the test host only.

After closing the only view playing Web Audio, the host audio clock advanced 3.49 to
3.54 s in each of three 3.5 s intervals in both hosts on next53 and next67. With #1203
it stopped in every interval. On next67 the Chromium worklet and output threads together
used 21 ms of CPU per interval and the Firefox audio callback 9 to 11 ms, now each below
1 ms. Both played a new tone level after a pause without another click.

In a separate run of five ten-view batches playing Web Audio, CPU time of the
whole container in the next 4 s after closing and release varied widely. On next67
the median in Chromium went from 119 ms (94 to 208) to 16 ms (2 to 115), in
Firefox from 151 ms (124 to 172) to 65 ms (61 to 93). On next53 the medians
were 121 ms (97 to 314) and 145 ms (120 to 349).

## WebGL and maps on phones (2026-12-28)

BrowserStack, next67 and the first version of #1192, twice in turn per phone. Ranges cover
4.8 s samples after warmup. These are different fixtures from December 26. The page
measured requestAnimationFrame intervals and time inside the callbacks. Shown is the
change in the engine's `framesShown` per second, sampled every 100 ms. Composition measures
the compositor worker's frame call. The workers overlap, so the times do not add up.

| Device and scene | Page fps before | Shown/s before | Callback ms before | Compose ms before | Page fps after | Callback ms after |
|---|---|---|---|---|---|---|
| Moto G71 Chrome, three.js | 16.4 to 19.0 | 16.2 to 18.8 | 41.6 to 49.6 | 1.9 to 2.7 | 19.1 to 19.9 | 37.2 to 39.5 |
| Moto, Leaflet | 58.5 to 59.9 | 57.8 to 59.2 | 1.3 to 1.8 | 3.5 to 3.8 | 59.1 to 59.5 | 1.4 to 1.7 |
| Moto, MapLibre lines | 54.2 to 55.5 | 54.4 to 55.3 | 12.4 to 12.9 | 2.0 to 2.1 | 51.8 to 57.0 | 11.9 to 13.5 |
| iPhone 15 Safari, three.js | 60.0 to 60.1 | 59.1 to 60.2 | 5.0 to 5.3 | 0.58 to 0.62 | 60.0 | 4.6 to 4.9 |
| iPhone, Leaflet | 60.1 to 60.4 | 59.0 to 60.0 | 0.58 to 0.69 | 1.35 to 1.51 | 60.3 to 60.5 | 0.66 to 0.77 |
| iPhone, MapLibre lines | 60.2 to 60.4 | 60.2 to 60.4 | 1.94 to 2.27 | 1.46 to 1.49 | 60.1 to 60.4 | 1.90 to 2.21 |

- At 360x490, three.js r160 rotated 300 boxes with shadows and antialiasing. Leaflet 1.9.4
  panned over 96 px raster tiles. MapLibre 5.15 rotated and panned over 500 GeoJSON lines
  of 20 points. Neither map showed a clear gain from #1192.
- The first version grew the tiny function in jit-size from 816 to 864 bytes. Only
  modules with a specialized site now need a check for two int32 in the helper. The
  tiny function is 816 bytes again, a double multiplication 125 bytes instead of 155.
- In a separate run with the JIT off, the iPhone three.js callback took 15.0 to
  15.4 ms and the Moto 42 to 44 ms. The latter overlaps the normal range. We could
  not separate compiled from interpreted time within one callback.
- A separate three.js run replaced seven draw and uniform methods by empty functions.
  On the Moto the callback took 28.4 to 29.2 ms with the calls removed in the page,
  33.4 to 35.5 ms with the calls removed in host WebGL and 45.3 to 45.6 ms normally.
  On the iPhone it took 4.2 to 4.3, 4.5 and 5.1 to 5.4 ms respectively. The first includes
  script and remaining GL calls, the second adds bindings, state tracking and validation,
  the third adds host submission and any stalls. Differences are estimates. Timing 1268
  host calls individually cost enough to raise the Moto callback to 57 to 61 ms.
- WebGL calls stay in the engine worker. A Moto three.js frame took 0.17 to 0.18 ms to
  blit, make a bitmap and send it, 0.37 to 0.69 ms to reach the compositor worker.
  The iPhone read pixels in 1.9 to 2.1 ms (MapLibre lines 3.1 to 3.2). Forcing reads
  on the Moto cost 6.7 to 7.8 ms and brought three.js down to 12.7 to 13.6 fps.
  Neither host exposed GPU timer queries. GPU execution and the host's final display
  composition are unmeasured.
- External styles failed to load from the test page. A generated vector tile with 1024
  buildings, roads and points in 28 MapLibre style layers gave 27.6 to 31.1 fps on the
  Moto, 27.7 to 30.5 with both changes (27.4 to 30.4 shown). On the iPhone both ran at
  60 fps. This did not reproduce the slow map from December 26.
- Moving the loaded OpenStreetMap pane by up to 90 px for six seconds gave 60 page
  frames/s and 53 shown on the Moto, 60 and 53 on the iPhone (six tiles), 62 and 55
  in Windows Chrome (24 tiles). Desktop Google Maps stopped at the consent page.
  The Moto OpenStreetMap run had the JIT off.

With the final #1192 and #1193 build the Moto three.js callback took 38.7 to 40.5 ms
(51 to 54 ms between frames, p90 65 to 67 ms, 18.4 to 19.3 shown/s). The preceding
next67 run gave 43.1 to 44.1 ms (54 to 55 ms, p90 67 ms, 18.1 to 18.2 shown/s).
The iPhone took 5.0 ms before and 4.6 to 4.8 ms after, both near 60 fps. The first sample
of a cold Moto load was as low as 7 fps. These numbers describe warm frames.

### Moving image tiles

[tiles.html](../tests/bench/tiles.html) moves 280 images of 40x40 separately inside
a 360x490 clip. Each cell gives the two runs in order, alternating next67 and the
patches (#1192, #1193). Page fps is the median of five 4.8 s samples after warmup.
The engine counters include warmup.

| Device | Page fps before / after | Shown/s before / after | Composition ms before / after |
|---|---|---|---|
| Moto G71 | 42.0, 43.3 / 44.3, 46.5 | 34.7, 35.2 / 35.9, 39.4 | 11.72, 11.51 / 10.18, 9.53 |
| iPhone 15 | 60.1, 60.1 / 60.1, 60.1 | 49.8, 49.9 / 50.3, 50.0 | 2.03, 2.03 / 1.91, 1.89 |

On the Moto skipping just the unused transforms still took 11.4 ms. Most savings came
from rejecting flat images outside the clip. Turning off damage tracking on a similar
grid did not help (11.0 to 12.1 ms). The 44 fps test threshold is for this Moto only.

## WebGL on phones (2026-12-26)

- WebGL frames no longer go through `readPixels` in Chromium with a GPU (#920), a call into WebGL takes
  a shorter way (#921) and the compositor no longer waits for the display before it answers (#922).
  Frames per second before and after, natively always 60 (BrowserStack, 8 s each):

  | | Pixel 9 | Moto G71 |
  |---|---|---|
  | webglsamples.org aquarium, 500 fish | 15 / 43 to 47 | 11 / 41 |
  | three.js, 300 meshes with shadows | 15 / 40 | 7 / 15 |
  | MapLibre map with vector tiles that moves | 13 / 32 | 7 / 11 |
  | pixi.js game, 800 sprites | 30 / 60 | 22 / 59 |
  | the same next to a tab with a larger canvas | 30 / 60 | 22 / 59 |
  | three canvases of different sizes | 28 / 41 | 17 / 28 |
  | 2D canvas | 25 / 36 to 46 | 24 / 33 |

  Before and after come from different sessions, also on other devices of the same model. The iPhone 15
  keeps `readPixels` and shows what main shows: aquarium 53, three.js 57 to 59, map 55 to 59, game 60.
- Open: the script of a page is still far from native. The aquarium's animation frame callback takes 12 to
  14 ms on the Pixel (33 before) and 16 on the Moto, natively about 2. In a CPU
  profile on a desktop its compiled JS, the host's own WebGL and the JIT's helpers are about a fifth each,
  WebCore's WebGL a sixth.
- Open: three.js and the map on the Moto. three.js spends its 54 ms per frame mostly in its own matrix
  code (half of the profile is compiled JS). The map was not profiled.
- Open: frames of an `OffscreenCanvas` in a page worker still go through `readPixels`.
- Open: `drawElements` with an offset below 0 or from 2^32 gives another error than the browser's own
  WebGL, or draws from the start (the engine has 32 bit offsets).
- Open: the aquarium loads as slowly as before. From the same server the Pixel needs 4.8 to 5.3 s
  (natively 3.1) and the Moto 11.8 s (13.2 before, natively 7.4). On the live site the difference was
  larger, there the engine's requests go through the relay and the native ones to a near CDN. In a CPU
  profile of the load the engine thread draws the page's frames while the textures arrive, decodes them
  and parses scripts.
- A WebGL page in a `captureStream` gave no frame at all before (#920).

## Long steps of 20min.ch and BBC News (2026-12-24)

- The steps of 3 to 4 s on the Moto are single tasks of the page: 20min.ch renders itself with React
  in one, BBC News in some shorter ones. What they consist of and what was tried is in #872. They
  are as long as before.
- 20min.ch hides itself until a script or a timer of 2 s shows it. Both waited behind that step, so
  the view stayed white as long. Now it paints before (#871), locally after a median 1.3 instead of
  2.9 s with 1.5 CPUs. In 2 of 9 such loads it still took over 4 s. On a Moto G71 (2026-12-25, one
  engine each, five loads) the first load painted after 9.3 instead of 11.2 s, the next four after
  2.6 to 3.0 instead of 6.4 to 8.0 s; the load event came as late as before (15 to 17 s).
- Painting no longer waits for the decode of a large photo, and the first frame of a large animation
  stays for its time (#870).
- Wikipedia, GitHub and BBC News paint and load as fast as before.

## Verification of 2026-12-23

The state with WebKit 2.54.5, the loading, style and layout work and the device fixes, against the
engine main had in the night before (WebKit 2.54.1), on two busy machines (load 50 to 190).

- First run of every suite: Chromium 105 of 109 core, 48 of 48 demo and 12 of 13 engine tests, `jsc`
  254 of 254, Firefox with a display and sound as in CI 100 of 109 core and 42 of 48 demo tests,
  WebKit 9 of 11. Each failure ran again in turn with the other engine: it passed alone, or failed
  there as well (frame rates and waiting times under load, WebKit without OPFS). `limits` of the
  engine's pages needs more than the 4 GB of the test container and passes outside.
- Found this way: a page left while it scrolls turned white at once, on main too (#825).
- Open, in Firefox with both engines: `background`, `frame-pause` (a frame stands still for 1.6 to
  2.9 s next to typing, with main's engine 0.7 to 4.0 s, limit 1 s), `heap-above-2gib`,
  `resize-frame` and `zoom` fail in most runs, Firefox ends in about every second run of
  `download-stream`. A page that started a second engine crashed in about every fourth run
  (`crash-actions`, `profile`, `ui`, #890).
- Fixed since: `network` failed in Firefox because a relay gone for about half a second left the
  error page "No connection" there for good (#840). After a longer loss Firefox itself delays the
  next attempts: pages came back 7 s after a loss of 20 s, 19 s after one of a minute.
- Pages after a start from the cache, Chromium, engines in turn, medians. The first page, 12 to 45
  runs each: Wikipedia (Switzerland) paints after 1.2 instead of 1.8 s, 20min.ch 4.7 instead of 5.5
  s, CNN 1.5 instead of 2.0 s, GitHub 1.6 instead of 1.8 s, galaxus.ch 2.0 instead of 2.1 s. A later
  page, 24 runs: CNN loads in 13.4 instead of 17.2 s, galaxus.ch in 4.2 instead of 6.7 s, the others
  about as fast.
- The slower load of Wikipedia in one earlier series was mostly spread: 6.6 instead of 6.3 s over 45
  runs each (90 % interval of the difference -0.3 to 0.8 s), with 5 % more CPU time until then, as
  the page is laid out while it still arrives (#826).
- The engine starts as fast (2.3 s) with 3 % less CPU time. The download is as large: 9.7 instead of
  9.8 MB before the start and 6.6 instead of 6.5 MB after it.
- All 54 sites of `sites.txt` load, every screenshot was looked at. Stack Overflow and npm showed
  the check of Cloudflare and eBay an error page once; all but npm were loaded again and looked the
  same on both engines. The sites and the runs above come from the engine before #825, 5 rounds with
  the one after it agree.

## Longer flows on 2026-12-28

The [comparison with native WebKit and Chromium](flows.md) covers 107 flows and attempts.
It led to one clipboard write for all formats of a selection (#1100) and a relay check
on the host's offline event (#1101). The table records the checks before these fixes.

## Survey of 98 popular sites on 2026-12-27

- 93 loaded, 4 showed only a bot check (codepen, sciencedirect, fandom, quora). www.ndtv.com did not
  reach its load event within 60 s with 4 processors (painted after 2 s, WebKit natively loads it
  in 6 s): nothing hangs, its scripts and ad frames keep the engine busy for 35 s, mostly code that
  runs for the first time.
- Profiles of the slowest ones led to #1022 to #1024. www.msn.com then loaded in 11 instead of 18.7 s,
  regexps 0.1 instead of 2.3 s of it (one run each); www.corriere.it, which missed the 60 s in two of
  four runs before, loaded in 15 to 19 s in all three after.
- 90 further sites (banks, authorities, web apps, shops, games, news of 15 countries): 87 loaded, every
  screenshot was looked at; www.homedepot.com refuses the address of the server, www.etsy.com and
  www.coop.ch show a bot check. The slowest was www.target.com with 13.5 s.
- What users do next, by script on 143 of these pages (load, scroll, follow a link, Back; the script
  found no link on 65, mostly behind a consent dialog) and a search on 48 (27 with results, no field
  found on 18): no crash. It led to #1026 and #1027, the scroll position after Back. github.com scrolls
  to the top once when its script takes over, here some 7 s after the load, natively in the first second.
- One session through 60 of them in up to five tabs: no error, engine memory 0.7 to 1 GB from the 14th
  site on without growing. Four sites opened and closed three times in a row leave 82, 87 and 89 MB
  (an empty engine 42 MB), with storage only in memory 187, 195 and 196 MB.

## Verification on 2026-12-13

- Across successive builds, 467 of 482 completed local Chromium and Firefox suite runs
  passed. Failures included host timeouts, Firefox losing the page during large downloads,
  a blank frame during resize and two offline profile checks. During one Firefox download
  the test environment recorded an out-of-memory kill. The shared machine had 8 GB of RAM.
- On b34e512, 48 repeated session checks passed. A separate final run passed 27 of 30
  suite and browser combinations on the first try. The Chromium cache test and both demo
  soak tests passed on retry. Each demo completed 1000 navigations and opened and closed
  80 tabs, ending with one document and 256 MiB of Wasm memory, the same as after warmup.
  Both hosts saved all 616857600 bytes with the expected SHA256.
- [Device checks](compatibility.md#device-checks-2026-12-13) cover seven BrowserStack
  configurations. The iPhone stack overflow on GitHub is fixed (#748, #749).

## Verification on 2026-12-22 and 2026-12-23

Real devices on BrowserStack, demo builds of the working tree:

- Galaxy S25, Samsung Internet 30: BBC News, 20min.ch and example.com one after another show no
  pieces of the page before, also after rotating to landscape and back (#764), and load their phone
  layouts (#765).
- Moto G71 and Pixel 9, Chrome: text of the keyboard, plain keys, Backspace and Enter give the value
  and the one submit of the same field in Chrome (#766). The plain keys came from WebDriver, not from
  a hardware keyboard.
- Firefox without WebGL (Playwright, 4 CPUs, a VP8 clip of 1280x720 that gives 36 frames per second,
  two runs of 6 s): 11.5 and 10.8 dropped frames per second before, 0.2 and 0.5 now, and no frame
  copied instead of 24 per second (#768). A video with opacity still copies its frames and drops a
  third or more.
- Windows Firefox on BrowserStack, which has no WebGL: a VP8 clip of 1280x720 at 60 frames per second
  plays with 60.2 frames and 0.2 dropped per second (#768). YouTube dropped two thirds there before;
  its video was not measured again.
- Pixel 9, Chrome: a playing YouTube video keeps its last picture until the next page paints (#805).
- Pixel 9 and Windows Edge: umlauts, the euro sign and @ typed by WebDriver arrive in a text area
  (#806). Edge: no strip of the highlight stays on Wikipedia after Escape (#807, with the first fix,
  which repainted only the lines).
- iPhone 15, iOS 27: a bitmap of the canvas's size empties a canvas, `null` still does not (#764).

## Screen reader checks (2026-12-28)

Orca 46.1, Chromium 161 and Firefox 162 on Linux under Xvfb, AT-SPI and Speech Dispatcher
with its dummy output. Compared Orca's `SPEECH OUTPUT` for `tests/fixtures/accessibility.html`
directly and in the core host. With automatic reading on load disabled, Ctrl+Home and Down, h, k, m, l, i,
t and g read the top, headings, links, landmarks, lists and items, table and image. Both hosts
read "Offers heading level 2", "the docs link", "A red ball image" and "Price column header 3".
Tab after the last heading reached "Far button push button" (#1118). Also heard required and
invalid entries, checkbox changes, the editable combo box, "Parcel delivered" and "Saved
successfully" live, the changed toggle, "Sure dialog", its Yes button and the button in a frame.
Speech can lag a key. The mirror sometimes repeated labels, called an unfocused field read only,
missed a value or spoke only the field name when tabbing. The native page announced a navigation.
Switching core views and loading another page did not reliably announce the new title.

On Wikipedia's Earth, Orca read Earth and Etymology. The mirror exposed 4 headings at the top
against 42 directly. On The Guardian international it read the first two story headings and
the next link. Chromium had 22 mirrored headings against 184 directly and Firefox 104
against 183. Counts vary during load. Heading navigation can wrap early (#965).

In the demo, axe-core 4.11 WCAG 2.2 A and AA rules on toolbar, menu and four settings sections in light and
dark at 1280 by 800 and 320 by 200 in Chromium found no violations after the fixes. At browser
zoom 400% (318 by 214), Tab from the address reached Tabs and Menu. Enter, End, Enter reached
Settings with the focused controls in view. Orca in both hosts announced tab names, Close,
the address combobox, suggestions, menu items and settings. Only these screens were sampled.

Cost on next53 in headless Chromium without Orca, 1000 by 700, fresh browser per pair of pages.
Each page loaded paragraphs with text, a link and more text, then scrolled four times by 2500 px.
Container CPU seconds and anonymous memory in MiB at the end, medians (ranges) of four runs per
setting, off/on/on/off twice. The second page ran after the first in each browser.

| Paragraphs | Mirrored nodes after scroll | CPU off | CPU on | MiB off | MiB on |
|---|---|---|---|---|---|
| 950 | 3803 | 4.72 (4.41 to 4.79) | 5.57 (5.01 to 5.74) | 788 (783 to 798) | 839 (818 to 869) |
| 5000 | 518 | 2.48 (2.48 to 2.83) | 3.29 (3.18 to 3.50) | 820 (811 to 835) | 846 (836 to 855) |

Repeated scrolling on live Wikipedia had overlapping CPU ranges (1.81 to 13.67 s off and 2.39
to 3.78 s on). The Guardian did not scroll in the cost run. The live runs did not give a reliable cost.

## What works

- The demo exposes its address suggestions and keyboard selection as a combobox (#1110).
  Escape from the menu or a panel returns focus to its button (#1111). Tab reaches the
  controls beside the address also in the compact layout (#1112). The menu announces zoom
  in its Zoom group (#1113).
  The tab strip has named tabs with arrow key navigation and separate buttons (#1116).
  Reduced motion also stops the progress and switch animations (#1117). Field outlines
  contrast at least 3:1 with the fill in both color schemes (#1119).
- Screen readers and other assistive technology get the pages once their user turned the support on
  (#960 to #965): headings, landmarks, links, lists, tables, fields, widgets, dialogs, live regions
  and frames, with the focus, the caret, presses and scrolling in both directions. Roles, names and
  states of a test page are compared with those Playwright reads from it in Chromium, Firefox and
  WebKit (`core/accessibility-test.mjs`). With keys and Chromium's accessibility tree alone these
  worked (2026-12-27): search on Wikipedia, an article by its headings and table of contents, a form
  with errors, 18 examples of the ARIA Authoring Practices (menus, dialog, comboboxes, tabs, table,
  grids, tree, listboxes, sliders and others) and two shops up to the cart. On Chrome for Windows,
  Safari on macOS, an iPhone 15 and a Galaxy S25 (2026-12-26) the elements are there in their order,
  Tab moves the focus, bringing an element into view scrolls the page, and a real finger clicks once
  and opens the keyboard of a field.
  [Orca](#screen-reader-checks-2026-12-28) can use browse keys from the first tree in Chromium (#1114) and skips the
  painting canvases (#1115). Tab after reading a heading enters the mirror again (#1118). See [open gaps](#open-features).
- Shown wrong before, found by comparing 91 sites with Chromium: Pyodide 314 starts (#776, #810),
  arrows and mathematical symbols have glyphs (#777), focus rings follow rounded corners (#778),
  pages hide the clear button of a search field (#779), a slow web font counts as loading (#780),
  Arial, Times and Courier have the metrics of desktop browsers (#781), also from `local()` and with
  accents as characters of their own (#812), digits rolling out of a masked box stay hidden (#783).
- Arabic, Persian and Urdu words sit on one line with their dots and vowel signs where the font puts
  them, also accents, Hebrew, Indic and Southeast Asian marks and all of them in vertical text and on
  a canvas (#850, #851), compared with Chromium with the same font files.
- Upright letters in vertical lines advance by height with their accents. Each letter of
  `ffi`, a space and zero get a full advance (#1171). Japanese and Chinese
  text starts at the vertical origin of each glyph (#1075). Vertical punctuation uses the font's
  vertical forms in HTML and SVG (#949, #1077).
- Text whose fallback font still loads is blank instead of a row of boxes (#852).
- A page in Arial shows within 300 ms of its first layout when the requests of its fonts get no
  answer, and gets them once they arrive (#811).
- Loading (#786 to #791, 2026-12-22, engine with and without the changes in turn, medians, Chromium
  on a server at a load of about 100). First page right after a start from the cache, 17 runs each:
  CNN paints after 1.5 instead of 1.9 s (slowest run 2.4 instead of 5.9 s) and loads as fast. Two
  Wikipedia articles, 20 runs: paint 1.5 instead of 1.8 s, load 4.8 s in both (the long one on
  Switzerland again [above](#verification-of-2026-12-23), #826). 60 scripts of one HTTP/1.1 server
  522 instead of 798 ms, `decode()` of 24 photos 455 instead of 642 ms and at most 30 instead of 644
  ms without the page's event loop. 2000 requests to one server take 4.1 instead of 6.1 s with a
  quarter less CPU of the network thread. An upload keeps its `load` event when the server answers
  early (40 of 40, 27 of 40 without the fix in #786).
- A cross-site link opened by the demo in another tab sends `SameSite=Lax` cookies and leaves
  out `SameSite=Strict` cookies. Restored history keeps that distinction (#785, #1071).
  BroadcastChannel messages reach the other tabs, frames and workers of an origin (#793).
  `samesite-cookies-test.mjs` and `broadcast-channel-test.mjs` fail on the engine of 5cf7b89.
- A YouTube video keeps its last picture while the next page loads: before, its area turned white
  (#805).
- Text whose keydown has no `key` (umlauts typed by WebDriver, injected text) reaches page fields
  (#806).
- No strip of the highlight stays beside a match when the find bar closes, also of shifted text and
  in vertical writing (#807).
- Pages left right after `img.decode()` no longer stay in memory (#821). 150 rounds of the soak
  test's pages, then a full GC, Chromium: 1 document with and 5 without the fix, 12 with the image
  decoder threads of #788 and only the page with images.
- Back and forward work the same with WebKit 2.54.5 as with 2.54.1; the demo's tests that failed
  left a page before its load event (#820).
- A start on a slow device keeps its storage: the lock is given up only when another tab holds it
  (#774).
- Every window of the demo brings back its own tabs after a reload, also a `data:` page opened with
  `?url=` and a page that had not answered yet (#767).
- The relay survives malformed frames of refused clients and drops them after a second. Only
  accepted clients count against the limit per address (#750).
- Names whose DNS server never answers no longer hold up other lookups. IPv6 addresses alone wait
  for the IPv4 ones, tested with an answer after 800 ms and a lost first query (#751).
- A relay connection ends after its token expired, unless the transport sends a fresh one over it.
  With permissions of 2 s and a link with a delay of 150 ms no stream ends, and the transport keeps
  its 3 WebSockets. Clients that vanish with open streams free their places within 60 s, one that
  reads 60 KB/s without acknowledging still gets all of 12 MB (#752).
- `/readyz` and `METRICS_ADDRESS` show the state of a server (#753). A full disk leaves the profile
  as it was.
- `browser-lite-server` sends the pages a Content Security Policy, and the demo suite runs under it
  (#754). On 2026-12-22 the whole suite in Firefox and half of it in Chromium showed no violation by
  the demo itself, only by two tests, since changed. WebKit 26.6 also lets `connect-src 'self'` open
  the relay of the same origin.
- A relay link that goes silent during a download is probed after 10 s, on a host network
  change at once (#1101). A server
  that answers but accepts no connection is reported as `refused` instead of offline, without
  the reason, which a page cannot read (#755).
- Engine downloads that break off are tried three times. After a failed start the demo offers
  Try again with the progress of the download, and it reloads once when its engine folder is
  gone (#756).
- Release files and the server image carry a build provenance attestation, and a weekly run
  compares the pinned versions with upstream (#757). No release has used the attestation yet.
- Views have a name for screen readers that says their content cannot be read (#758).

- A pending navigation keeps the displayed page's actual scroll position, even when
  layout clamped a restored offset on a shorter page (#746).

- A local Chromium transfer of 616857600 bytes produced 37650 status writes before
  sampling and 128 after it, with the same SHA256. Firefox can still close the page
  during this test (#745).

- Pressing a select option keeps focus in the page until the click (#744).

- The demo skips unchanged history writes and recovers valid visits from damaged data.
  The history panel test limits storage to two entries during a title change (#742).

- The demo skips unchanged session writes and restores intact tabs from damaged sessions
  (#738). In Chromium and Firefox, 30 interrupted loads with 16 tabs and 25 entries per
  tab made no redundant session writes.
- Download cancellation covers pending worker registration and handoff (#739).
  With 24 presented pictures over 120 synthetic refreshes, the video test copied 24 frames
  instead of 120 (#740). Stopping capture resolves pending track requests (#741).

- HTTP cache clearing isolates pending reads, stores, cleanup and 304 updates (#736).
  A video range served from the newest entry needs one Cache API match instead of two
  and no extra buffer for assembling the response (#737).

- The server CLI defaults to loopback without credentials (#735). The image tests run
  with a temporary token and check that anonymous profile requests fail.

- Failed starts and restarts cancel engine file requests and background chunk loads (#729).
  A late storage lock cannot open a cancelled profile. An active writer retains exclusive
  access until it finishes (#730). Tested with a stalled download in Chromium and Firefox.
- Wisp bounds token acquisition and the handshake separately (#731). Profile saves batch
  pending edits and ignore stale responses (#732). In a local Node 24 benchmark, reading an
  850 KB profile header in 1 KB packets took 1.86 ms instead of 39.76 ms (median of nine,
  #733). With 3000 visits, seven simulated keystrokes in the demo read the history once
  instead of 14 times (#734, local Chromium and Firefox).

- After a crash the demo can restore tabs without loading the last page again (#727).

- Branch hints from a profile (#747): 11.5 % less CPU for fixed work and 9 % less blocking on
  ten sites (desktop Chromium, code cache warm).

- Page scripts recurse as deep in Safari on iPhone and iPad as in the interpreter (#800). GitHub, BBC
  News, 20min.ch and Galaxus on an iPhone 15 (BrowserStack, 2026-12-23): no "Maximum call stack size
  exceeded" in 24 loads, 14 in 9 loads before. GitHub's Releases, Contributors and Languages fill in.
  Again none in 12 loads with the cheaper probe of #802, which gives short tasks their speed back.
  Medians per microtask on a loaded machine, before #800, with #800 and now: a recursion of 30 levels
  in WebKit 3, 60 and 5 us, of 60 levels 5, 104 and 8 us; a small sort in Chromium 1.4, 25 and 1.8 us.
  On the iPhone 30 levels take 1.2 us, 60 levels 2 us.
- An ended engine leaves nothing behind in Safari's back-forward cache (#801), also when it ends while
  deferred code is on its way. With Wikipedia's German
  article on Switzerland and GitHub in turn, an iPhone 15 made 24, 12 and 12 starts in three device
  sessions and an iPad 10 made 24 (with the other three sites too), none ended by iOS. Before, iOS
  ended 4 of 47 starts. In WebKit on Linux the process peaks at 1.6 instead of 2.4 GB over ten starts.
  Open: it still grows by some 60 MB per start there, and one start needs about 1 GB.
- Safari on iPhone and iPad starts the demo again and again in one tab (#770). With Wikipedia and
  the WebKit repository on GitHub in turn (BrowserStack, 2026-12-22) an iPhone 15 and an iPad 10
  made 13 starts in a row without iOS ending the page, each with 4 GB of address space. Before, iOS
  ended the iPhone's page at the 4th start and the 3rd had 2 GB. 12 starts from another page in
  between, each demo in the back-forward cache, went the same way on the iPhone.
- Later starts in Safari take the engine from the HTTP cache (#771): ready after 1.7 to
  1.8 s (one of 12 after 4.4 s) instead of 3.8 to 5.4 s on that iPhone, engine.wasm downloaded once
  instead of at every start, at most one engine file requested from the fifth start on. Chromium is
  untouched: with its code cache ready after a median 1.45 s, before 1.74 s (9 starts each, noisy
  host).
- Lazy fonts, ICU files and dictionaries are requested once each (#772). A page in nine scripts
  with 60 ms latency (Playwright, one run each): 78 requests in every browser, before 135 in
  WebKit; the reads waited 0.4 instead of 2.6 s in WebKit, 0.1 instead of 0.5 s in Chromium and 0.3
  instead of 0.6 s in Firefox; the longest engine step 0.78 instead of 1.59 s in WebKit, 0.61
  instead of 0.77 s in Chromium, 0.55 instead of 0.58 s in Firefox.
- A relay that is lost in a TLS handshake shows "No connection" and the page reloads by itself
  (#773).

- Safari on iPhone and iPad keeps the engine running on pages that ended it (#748, #749).
  With both changes in front of the engine of 172edb0, an iPhone 15 (BrowserStack, 2026-12-22)
  loaded the German Wikipedia article on Switzerland 7 of 7 times, before 0 of 6, and
  the WebKit repository on GitHub 8 of 8 times, before 2 of 3.

- Startup checks WebAssembly SIMD before downloading the engine (#725). On an iPhone 13
  running iOS 16, Safari rejected the first vector type of engine.wasm (BrowserStack,
  2026-12-12). The engine requires SIMD. Device enumeration at startup keeps its numeric
  formatter in the initial module (#722).

- Guest WebAssembly workers release numeric modules after the last guest wrapper when no
  reference escaped (#723). In local Firefox and Chromium the 20 worker jobs of 16 MB in
  `wasm-test.mjs` left about 1 MB more allocated after warmup (2026-12-12).

- **CPU rendering** (#710): repeated full frames share a pixel buffer. A 1280 x 800 frame
  takes one copy from the shared heap instead of 800 row copies.
- **Forms** (#711): select and datalist menus track the visible area above the on-screen
  keyboard. Checked with a simulated visual viewport in Chromium and with a select and a
  datalist on a Moto G71 and an iPhone 15 (BrowserStack, 2026-12-12).
  A page that restyles an open select keeps its list, so no click on an entry is lost (#830, #831),
  and a choice never lands on another option than the one shown (#833). The list keeps the
  highlight and a press when the page changes other entries (#846).
- **Wheel during a navigation**: it no longer ends the engine (#835).
- **Stopped scripts**: leaving a page while its script is still read no longer ends the engine (#847).
- **Navigation**: redirected loads check the target's HTTP cache entry (#712). Ctrl+F5,
  Ctrl+Shift+R and Shift+F5 reload from the origin (#713). Cache cleanup counts bytes from
  the key list without reading individual responses (#714, #718). In a host Cache API
  benchmark (400 entries of 4 KiB, median of three counts, BrowserStack 2026-12-12), the
  key list took 13 ms against 137 ms with response lookups on a Moto G71, 172 against 374
  on an iPhone 15, 184 against 510 on an iPad 10 and 11 against 41 in Windows Firefox.
- **Tabs**: the phone overview updates one card when a title changes (#716). If the host
  ends the demo during startup, the next start also opens the interrupted address (#717).

- **Structure**: reusable packages (`@browser-lite/core`, `transport-wisp`, `ui`, `profile`,
  `server`), the engine contract `engine/abi.json` with contract tests, and the demo `apps/demo`
  on the public APIs only (#198 to #206), plus tested embedding templates in
  [examples/](../examples/README.md) (own route, existing site with its own service worker and CSP).
- **Engine**: WebKit (WebCore + JavaScriptCore C loop) as WebAssembly, TLS inside, network through
  our own Wisp relay that connects only to public addresses and web ports (#159, #178, #201).
  React Router's `<Meta>` keeps the tab title after an in-site navigation (nzz.ch: the title
  stayed empty, the interpreter cached a missing `meta` export for all modules, #431). Compiled
  JS stays compiled through full GCs and in every frame (#455: before, a page's hot code ran
  interpreted for good after the first full GC, about 6x slower). Tail calls of compiled code
  replace the caller's frame like in the interpreter (#626: before, the frames of
  `Function.prototype.call`, `apply` and `Reflect.apply` stayed, so `postMessage` through them
  from another frame's realm came with that frame as `source`, and Cloudflare's Turnstile dropped
  its `complete` message). Compiled code calls another realm's builtin constructors in that
  realm and keeps a heap that is about full for the interpreter (#672: before, `Object("s")` of
  another frame called from compiled code made a `String` of the caller's realm, and a compile
  in a full heap ended the engine); `new` of another realm's host function that is no
  constructor throws that realm's TypeError there too (#692). A script stopped in a promise reaction or a `FinalizationRegistry`
  callback (the user left the page, the watchdog) ends alone (#627: before, leaving hCaptcha's
  demo while its `hsw.js` ran stopped every promise reaction of every view until a restart).
  A timer that came due during a long task runs after the messages of the window, of ports and
  of workers that were posted before its deadline, like in Chrome (#652: before, a port's or a
  worker's message, and a window message behind other tasks of the event loop, came after it,
  so reCAPTCHA's page could time out on an answer of its anchor frame posted in time).
  Reading `navigator.onLine` fires no event, like in Safari and Chrome (#653: before, the
  engine's first read fired `online` at every window from inside the getter, which a script
  can count; on open.spotify.com its listeners cost 24 to 339 ms of the load).
  `console.log` and the others run page code only for their first argument, like Safari (#629:
  before, the first argument's `toString` ran twice and every other argument's once, a count
  that scripts read as an open DevTools panel); the engine's log shows the other arguments
  without running page code.
  Above 2 GB of engine memory the JS glue gets unsigned pointers (#465: before, uploads sent other
  memory of the page, the HTTP cache stored wrong bodies, compiled JS failed to install and
  `decodeAudioData` threw).
  `CompressionStream` and `DecompressionStream` take buffers of another realm (an iframe's
  `Uint8Array`, `ArrayBuffer` or `DataView`) like Chrome (#506; before they rejected them with
  "Invalid type should be ArrayBuffer", which twitch.tv logged from code of its Kasada iframe).
  The pages' WebSockets compress their messages like Chrome (permessage-deflate, #529; in
  the test 380 KB of messages take 2 KB on the wire instead of 381 KB). Before, every server that
  answered with a `Sec-WebSocket-Extensions` header failed the connection ("header is invalid":
  the comments and live feed of blick.ch over viafoura retried every 0.6 s). Messages over
  `wss://` arrive at once (#980; before, messages of 16 to 64 KB and those sent with the server's
  answer often waited for later data, so the live score of uol.com.br stayed empty). The stream of a
  `fetch()` gives the page the last piece before a pause as well (#981; a slow reader missed it
  until more came, so answers that come word by word ended too early).
- **Browsing**: views with popups (opener, name, sandbox; without a user gesture blocked with an
  icon in the demo that opens them or allows the site, #384; like Chrome one popup within 5 s of a
  click, also from a timer, #504). Cross-Origin-Opener-Policy separates windows and reports the
  switch to the endpoint named by the response (#1013, #1076). History incl. back/forward cache
  (address and title of the restored page, #367; the page left last stays through the automatic
  memory releases, so back shows it at once where it was scrolled to, #451), favicons for every loaded page (also after a
  page without one or back to a page whose next page never loaded, #389; like Chrome as soon as
  the head is parsed, following later icon changes of the page and also `data:` and `blob:` icons, #520; in the demo a tab from
  the last session shows the remembered icon of its page before it loads, #493, and history,
  suggestions and those tabs show each page's own icon like Chrome, not the first one of its host, #595; a page from the
  back/forward cache reports its icon with the restore, also when its load does not end again, and a tab shows the
  remembered icon of a page seen before until the engine reports one, #615; like Chrome a
  tab without an icon shows a globe, so narrow tabs are no longer a row of empty boxes, #510),
  `:visited` for the addresses the views loaded and those of the host's history (before, every
  link kept its unvisited color, in search results and on Wikipedia too, #480),
  downloads (a link or form whose answer becomes a download asks the server once, #412; the
  demo's panel follows a running one and cancels it, #466, and like Chrome keeps the list over
  a restart, with Download again and Retry, #491; a tab whose only navigation became a download
  closes again like in Chrome, a new tab page stays, #508; Save link as, Save image as and Copy
  image of the context menu like Chrome, the image at full size as PNG on the clipboard (checked
  in Chromium, Firefox and WebKit), and Download again and Retry request the address as a
  download, #511; a download streams into the host browser's downloads while it arrives instead of
  waiting in the tab's memory: a 588 MB file raised the renderers by 1105 to 1167 MB before, by
  89 to 197 MB (bounded, garbage of the passed chunks) now, at the same speed, #577; named like in
  Chrome: `filename*` before `filename`, a `;` inside a quoted name, the address percent-decoded,
  before the `filename` fallback, a name cut at the `;` or percent escapes, #601),
  uploads,
  find, zoom (per site in the demo, #385), pinch zoom on the compositor (#150), also while the
  page is busy (#505), kept per page over back, forward and reload (#845),
  a tab discarded under memory pressure, reopened (Ctrl+Shift+T) or from the last session back
  at the scroll position of its page like Chrome, also when the demo or the tab is closed right
  after a scroll (#440, #452, #453),
  [inline PDFs](embedding.md#inline-pdf) with the demo's sandboxed PDF.js viewer (#1061),
  print to PDF, view source in a tab directly after its page like Chrome (#468), `view-source:`
  addresses as pages with history, also typed into the address bar (#490), XML files and RSS or
  Atom feeds without style information as an XML tree like Chrome (before, their text ran
  together, #540),
  external schemes to the host after a click (#148), context menu data, link hover, fullscreen,
  HTTP authentication with Basic and Digest and a sign-in dialog like Chrome's (#257) that gives
  the keyboard back to the page when it closes (before, arrows and PageDown went nowhere after
  signing in, #609),
  context menus and the demo's menus (tabs, the lists of Back and Forward) worked with the keyboard
  like Chrome's: arrows that wrap, Home, End, Enter or Space and a letter, and no key reaches the
  page behind an open menu (before, only Escape worked and the arrows scrolled the page, #610),
  the context menu from the menu key and Shift+F10 like Chrome on Linux, for the focused element,
  the end of the selection or the visible corner of the view, also from Firefox on Linux, which
  sends no keydown for them (before, the page got only the keydown and no `contextmenu`, and no
  menu opened, so keyboard users reached neither Copy nor Open link in new tab, #621),
  the media items of Chrome's context menu on a video or audio, also on its controls: Loop and
  Show controls to check, Open, Save and Copy video address, Copy video frame at natural size as
  PNG with a decoded host video frame (#715, excludes MediaStream and protected video), and
  Picture in picture where the host browser has it, also where the page replaced
  `requestPictureInPicture`
  (before, the menu of a video had only the page items, #622),
  `prefers-reduced-motion` and `prefers-contrast` of the host for the pages, with `change`
  events when the user switches them (before, pages always saw `no-preference`, so sites kept
  their animations and autoplaying carousels for users who asked for less motion, #623;
  `forced-colors` stays `none` like in WebKit and in Chrome outside Windows),
  upgrades of insecure redirects in shared and service workers under `upgrade-insecure-requests` (#1072),
  synchronous `XMLHttpRequest` including cross-origin redirects (#1073), where only its page waits like below a dialog (before it always
  failed with `NetworkError`, so Akamai's bot check reloaded amazon.de in a loop, #471),
  permission prompts like Chrome's that go away when their page is left and close with Escape
  in the view (#462; before, a prompt stayed over the next site and Allow stored the grant for
  the origin left),
  validation messages and the file input's label with their numbers and texts (#363), a typed
  `data:` or `about:` address without the Content-Security-Policy of the page before (#408),
  an address typed without a scheme over `https://` with a fallback to `http://` when the site
  has no working `https://`, and localhost, IP addresses and ports over `http://` like Chrome
  (httpforever.com, 127.0.0.1:7650 and localhost:7650 ended on ERR_SSL_PROTOCOL_ERROR, #435).
- **Input**: keyboard incl. dead keys and IME preview (#127), Backspace and suggestions of
  Android keyboards (#411), on-screen keyboards with the page field's `autocapitalize`,
  `autocorrect` and `spellcheck` and its text before the caret, so an empty name field starts
  with a capital and a tap after "hello wor" offers "world" (#598), spell checking of text fields
  like Chrome: misspelled words with the red wavy underline, the text a field has once it gets
  the focus (in pieces, so a long text does not stall the engine) and typed words when finished,
  a right click on one selects it and the menu offers up to 3 corrections and Add to dictionary
  (kept for every view and the next start), the preference `spellcheck` to turn it off (before,
  nothing was checked and the menu had no corrections, #624), clipboard with HTML and files
  (#126), text and HTML together from copy and cut handlers (#1100), copy buttons of sites through `navigator.clipboard.writeText()` and `write()` (text
  and HTML, #469; before, the promise resolved and nothing reached the clipboard), Paste buttons
  of sites through `navigator.clipboard.readText()` and `read()` after Chrome's question (text,
  HTML and PNG, frames with `allow="clipboard-read"`, #587; before, both rejected at once with
  `NotAllowedError`), drag and drop
  (#125), also out of the page onto the embedding page, where the demo opens a link or text
  dropped on the tab strip in a new tab or the tab under it and one dropped on the address bar in
  the active tab like Chrome (#534: before, nothing outside the view could take a drag of
  the page), touch with pointer events (#316) and the pressure and radius of each finger (#1090), swiping along `touch-action`
  without wheel events (#314) with scroll snapping and the engine's fling (#319), pointer lock, ctrl + wheel to the page first (#167), keys to the page before the browser's shortcuts like Chrome (an editor's own Ctrl+F, Ctrl+P, Ctrl+L, Ctrl+U underline, #436), and keys typed right after such a shortcut wait for the page's answer like in Chrome, so with a busy page (YouTube, Wikipedia) the letters after Ctrl+L or Ctrl+F all land in the address or find bar instead of reaching the page as its own shortcuts (#507), while plain typing does not wait, so keys typed during a 5 s engine stall reach the page within about 0.25 s after it instead of one engine round trip per key (#524), Escape stops a loading page like Chrome's Stop when neither the page nor a field of the demo takes it (#437), F5, Ctrl+R, Ctrl+F5, Ctrl+Shift+R and Shift+F5 reload the tab and never the demo's own page (#580),
  `buttons` and `pressure` of mouse and pointer events, also with chorded buttons (#370),
  Tab to links (#372) and color inputs (#535), Space, PageDown and PageUp page by 87.5 % of the view like Chrome (#588; before, Safari's 80 %, 565 instead of 617 px in a 706 px view), focus on click of buttons, checkboxes and links like Chrome (#450), mouse leave of the view (`:hover` and link address go away, #381),
  the link address follows a dialog that appears under a still mouse (#481),
  mouseout and mouseleave on the first move after back or forward to a cached page (#398),
  taps under the overlay scrollbars at the right edge on phones (#413), scrollbars that fade when
  they are not used where the host's do (#984), no hover and mouseover from a
  scroll after a tap (#426), no link address bubble after a tap (#515), `PointerEvent.getCoalescedEvents()` with every host move a pointermove
  stands for (#492; before, empty for every trusted move), of a mouse, a pen or a finger, with the
  points the host browser had joined (#983; before, empty for fingers, so a stroke in tldraw was a
  dot). A pen is a mouse for the pages. WebCore's own pointermove after a
  scroll still has an empty list, as in upstream WebKit.
  Input runs before the engine's queued work (#347), including a timer already due when a
  network callback started (#1270). Waiting mouse moves coalesce (#350). The
  parser yields after 50 ms (#349): on 20min.ch locally the 90th percentile of input latency
  during the load went from 3.5 to 0.8 s; a Moto G71 before the change: median 6 s, up to 23 s.
  Hidden views wait while the user types or taps in a visible one (#364), through the pauses of a
  writer while the focus stays in a text field and while a visible view loads a new page until it
  commits (#394), since #597 until its load event: with weather.com loading in a background tab, typing in bursts with 2.5 s pauses
  went from median 0.42 s (90th percentile 1.1 s, up to 7.5 s) to 2 ms (frame 32 ms), a new tab
  next to two loading heavy tabs commits in 0.3 to 2 s instead of 11 to 17 s. After a pause of
  more than 10 s (or 1 s outside a text field) a key waited for a task that already ran (up to
  2.9 s 40 s after Wikipedia, CNN and Spiegel opened in background tabs on a busy machine). Since
  #585 a script of a hidden view pauses at its next safepoint when input, a call of the host or a
  compositor answer comes, and goes on once the user no longer needs the engine thread: keys
  right after a hidden task of 3 s started waited 1.1 to 2.2 s, now at most 7 ms, in a loop as in
  calls without one. Still waiting: hidden work outside JS (in the 24 s after the hold of that
  scenario 14.1 s of engine work, of it 3.6 s style and layout from their timers, 1.8 s parsing
  and compiling scripts, 0.6 s the style at the end of parsing, 0.5 s HTML parsing, 0.4 s GC,
  each up to about 1 s; Chrome runs no style and layout in a background tab unless its script
  asks, #531 kept it here for fast tab switches) and scripts of a hidden view that shares an event
  loop with a visible one (WebKit keeps one per site: two tabs of the same site) or is in its
  page group. Locally with an idle machine the first click after the hold waited 39 to 235 ms
  before and 4 to 184 ms after (3 runs with and 3 without 4x CPU throttling, later clicks under
  10 ms in both).
  A hidden view that waits starts nothing at all since #531: its style and layout timers, the load
  events of its images and a parser resumed by a script that waited for a stylesheet started tasks
  of up to 3 s after the hold had begun. With Wikipedia, CNN and Spiegel in background tabs on a
  busy machine (load 16 to 28) the worst typing rounds went from median 0.2 to 0.6 s (up to 1.5 s)
  to under 12 ms (at most 0.23 s). Since #537 the hit test that WebKit runs 200 ms after a
  layout to find the element under the mouse waits too: in a tab the mouse had been over, it laid
  the held page out again (0.3 to 0.4 s per key burst in the test, every time in Firefox).
  A switch to a tab that loaded or changed in the background is urgent like input, its due frame
  comes before its own waiting tasks and hidden views wait for that frame (#419): with Wikipedia,
  20min.ch and weather.com opened by Ctrl+click, the page area stayed white for 0.9 to 14.9 s
  (median about 3 s) after the click, now 0.35 to 1.7 s (median 0.9 s). What remains is a hidden
  task that already runs at the click and the page's own first layout and paint. The core still
  shows an empty view canvas until that first frame instead of the last tab's frame.
  A typed address, Back or Forward to another document stops the running script of the page left,
  like Firefox (#583): on a Moto G71 Back from a watson.ch article waited 4 to 7 s behind a step
  of 9 s of the article's Datawrapper chart (an iframe, out of process in browsers with site
  isolation). Locally (2026-11-15, Back while the chart's scripts ran, 4 runs each, alternating)
  the commit came 0.11 to 0.13 s after Back instead of 0.33 to 1.0 s, on the article 0.11 to 0.64
  s instead of up to 2 s; a script of 20 s in the test 0.1 s instead of 20 s. Reload, style and
  layout without JS, and scripts of other views still run to their end first.
- **Dialogs**: `alert`, `confirm`, `prompt` and `beforeunload` hold only their page like in
  Chrome; with an in-page dialog handler (a promise) the other views keep loading, running and
  rendering (#258). `@browser-lite/ui` shows them in the page by default (`pageDialogs`, #338).
  Reload and back/forward ask before they send a form (POST) again, cancel keeps the page (#369).
  Closing a view waits at most 500 ms for a busy page's beforeunload, like Chrome (#387): Ctrl+W
  in a row while heavy tabs load closes a tab per press. The host browser's color and date pickers open at the field
  (#371; on an iPhone or iPad their sheet keeps its width and 8 px from the window edge, #473) and close when the page removes the field or navigates (#424).
  On an iPhone or iPad the keyboard's previous and next arrows open the picker of a date, time
  or color field or the list of a select they move to, like Safari's keyboard (#617; before, the
  keyboard closed on the date field and only a tap on it brought the sheet; covered in Chromium by
  `core/safari-test.mjs`, not yet checked on a device).
  Typed digits fill a date or time field part by part like in Chrome: `03152025` gives
  2025-03-15 (#570; before, the month kept taking digits and the value stayed empty), an empty
  field shows mm/dd/yyyy and --:-- -- instead of today's date and 12:30 PM in grey (#571), and a
  set one shows 11/20/2026 without the gaps around the month that the width of "mm" left (#603).
  A `<select>` whose background or border the page sets shows them like in Chrome, with the arrow
  in its text color (#606): before, the native light button covered a dark site's background, so
  Photopea's Layer and blend mode selects showed light gray text on white.
  Form controls without author styles have Chrome's metrics (#620): a 13.333px font instead of
  16px, a text field, button and select 24, 24 and 22 px tall like Chrome with the same font
  (before 28, 31 and 34), 13 px checkboxes and radios with Chrome's margins, and borders in
  Chrome's #767676 (4.5:1 on white; Adwaita's were #cdcdcd, 1.6:1, so empty checkboxes and
  fields were hard to see). Left: they keep Noto Sans, whose taller line makes them 3 px taller
  than Chrome's with Arial, and a text field's default width follows its font's metrics (173 px
  here, 185 in Chrome with Arial).
  Words end where they end in Chrome on Linux (#572): one Ctrl+Backspace on "hello world, "
  leaves "hello world" and on "user@example.com" "user@example." (before, "hello " and
  "user@"), Ctrl+Arrow stops at punctuation, and a double click on "example" selects "example",
  not "example.com"; `Intl.Segmenter` and `text-transform: capitalize` split "foo.bar" like
  Chrome. Left: Ctrl+Right into a paragraph that starts with punctuation stops after it, where
  Chrome also stops at the paragraph start. The suggestions of `<input list>` show below the field like Chrome's dropdown, with
  Up, Down, Enter and Escape in the field (#403).
- **Rendering**: GPU raster with Skia on WebGL 2, compositing and async scrolling on own threads
  (smooth scrolls a page starts, such as `scrollTo` with `behavior: 'smooth'`, run without input, #366),
  no frame without a visible change (damage tracking, #220), a small change such as a spinner shown only in the damage tiles it touches (#454; on iPhone Safari 18 emptied tiles kept showing stale pieces of earlier frames and pages until #463, in Safari 26 tiles of one frame could show each other's pictures until #865, and squeezed ones while the host page was busy until #929), animations of only opacity and transform (pulsing placeholders and dots) run by the host browser itself without engine frames (#478, #518), the page left kept in view from the commit of the next page until that one paints (paint holding like Chrome and Safari, at most 4 s, #568; before, every navigation showed a white view until the new page's first paint, seconds on GitHub or behind a slow stylesheet), the first paint right after the first visible layout, before
  waiting scripts (#246), frames between the tasks of a busy page (#359: 40 tasks of 100 ms got
  33 to 36 frames instead of 7 or 8), GPU blur and shadow, CSS Paint
  Worklet, WebGL 1 and 2 with WebKit's fixed GPU names "Apple Inc." and "Apple GPU" (#667), recovery after GPU loss. WebGL also in dedicated, nested
  and shared workers on the worker's own thread, a canvas handed over with
  `transferControlToOffscreen` shows its frames with layers, and a drawing buffer with depth keeps
  the stencil a page asks for (#528: pixi.js took WebGL as missing and play2048.co said "Something
  went wrong while starting the game"; WebGL 2 had no stencil bits behind `stencil: true`). After a rotation or an on-screen keyboard the
  last frame stays unscaled until the page painted the new size (#404; before, it was stretched
  or squashed for seconds on heavy pages), and fractional pixel ratios stay sharp in Firefox and
  WebKit. Pages taller than 2^24 px show their content to the bottom (#409; before, all
  below about 16.7 million px was blank). Fast flings stay painted while the page's scripts
  hold the engine thread: the tiles where a moving view goes are made at once and painted after
  those in view, without holding the frame (#460; locally with 400 ms of script every 450 ms
  on average 5 to 21 % of the view and for 0.5 to 1.2 s more than a quarter of it blank, now 0). A filtered layer keeps the text shadow of its contents
  (#442; zoo.ch had hard dark boxes behind its headline with `filter: blur(0px)`).
  AVIF images decode (libavif with dav1d, also 10 bit, alpha and animated, #447): the engine sends
  Safari's user agent, so AliExpress sent its product pictures as AVIF, which showed as broken
  icons. A 1600 x 1067 picture decodes in about the time of the same WebP (46 against 47 ms,
  JPEG 30 ms, locally). Sites of the hot functions profile now send AVIF too (Accept), so the
  decoder's common paths are in `engine.wasm`: 90 KB more gzip for the start, 230 KB deferred.
  AVIF images no longer run the memory away (#488, patch 0107): each one decoded its whole
  picture only to learn its size and kept the dav1d decoder and the YUV planes until it was
  painted, and its reader kept the decoder alive forever, so every memory release that dropped
  the decoded images made them decode again and lose the old ones. vimeo.com grew by about
  35 MB/s while idle and crashed out of memory at 4.3 GB after about 2 minutes, figma.com too;
  now figma.com stays at 464 MB of engine memory for 150 s and a local page of 50 large AVIF
  images loads in under 5 s and stays at 369 MB (before: `load` after 40 s, out of memory after
  115 s). vimeo.com (2026-11-10) stays at 2.6 GB after 45 s: one task of 11 to 14 s about 30 s
  into the load takes 1.8 GB (in use afterwards 1.7 GB, JS heap 500 MB, decoded images
  145 MB, no AVIF decoder in samples of the engine thread), not looked into yet.
  The leak was also most of the higher peak memory found on 2026-11-10 with 20 heavy sites
  opened in tabs (40 s each, Chromium with SwiftShader, local): 1901 to 1971 MB malloc in use
  and 2116 to 2215 MB WASM memory at 21 tabs against 1348 to 1350 and 1607 to 1637 MB with the
  engine of 2026-11-06, which did not accept AVIF yet; amazon.de alone added about 390 MB. With
  patch 0107 (2026-11-11, two runs each, alternating): 1445 to 1458 against 1398 to 1416 MB in
  use, 1722 to 1744 against 1651 to 1676 MB WASM, amazon.de alone settles at 192 to 198 instead
  of 240 MB (the old engine 160 to 169 MB, its page has fewer pictures). What remains is the
  compiled JS kept while a page lives (#441, #455): after a release that deletes it 1337 to 1343
  against 1356 to 1368 MB in use, on cnn.com alone 266 -> 223 against 236 -> 221 MB.
  An AVIF animation no longer keeps every frame it decoded (#561, patch 0141):
  weather.metoffice.gov.uk shows a 120 frame animation of 1280 x 1920 (1920 x 540 in landscape)
  behind its forecast, and the decoder held each decoded frame for as long as the image lived,
  outside the decoded image sizes of the memory report. That page alone grew to 1.25 GB of malloc
  at phone size (606 MB at 1280 x 800), a memory release could not free it while the animation
  decoded, and on an iPhone iOS ended the demo within 9 s of opening it and again after the
  restore. Now it stays at about 200 MB at phone size and 175 MB at 1280 x 800 (locally, Chromium).
  The frames of such an animation are decoded again at every loop, as WebKit does for large GIF,
  PNG and WebP animations: about 110 ms each for 1280 x 1920 on the image decoding thread of a
  loaded machine here, so that 25 fps background plays slower (open).
- **Media**: `<video>`/`<audio>` (also `blob:`, `data:`), MSE, Web Audio, WebCodecs, camera,
  microphone, screen, MediaRecorder, WebRTC (opt-in), Picture-in-Picture, all through the host.
  Pages see only the cameras and microphones the host has, and a device the host cannot open
  rejects `getUserMedia` (#647; before, every host had a camera, so reCAPTCHA offered its hand
  gesture challenge on a laptop without one, and `getUserMedia` asked before it failed).
  Muted autoplay plays only in the view like Chrome: 20min.ch idles at 5 % CPU instead of 25 to
  29 % with its teasers below the fold (plain Chromium 6 to 7 %, #399). Sound (media that is not
  muted, Web Audio) starts only after a user activation of the page like in Chrome (#578; BBC's
  video started its pre-roll ad with sound by itself, so the tap on the play button clicked the
  ad and opened the advertiser in a new tab; a report of the host from before a pause no longer
  starts the video again with sound, #590). Transparent videos (VP8,
  VP9, HEVC with alpha) keep their alpha when frames are copied (#442; the filtered hero video of
  zoo.ch covered the photo with opaque green). Copied frames are read in a worker of the host
  (#608): with a page that drew a 1080p video into a canvas every frame (YouTube's ambient mode),
  the host's main thread spent most of its time reading frames back and keys in the address bar
  waited a median of 40 to 134 ms (up to 0.4 s), now 5 to 8 ms. Under SwiftShader the copies come
  at about half the rate in that case, since they now share the GPU process with the host's own
  frames; the copy is still as large as the video on screen, not as the reader needs (open). A video
  that ended or paused shows the frame of that time (#903), and `drawImage(video)` in its `seeked` or
  `ended` event draws it (#904). A WebM recording also plays to the end in Playwright's WebKit
  when the first duration is only an estimate (#1084). On an iPhone a page may seek before the first `play()`, as players do to
  go on at a stored position (#914; before, the video stood still for good), also with Media Source
  (#915), a video that ended plays again from its start, and a playlist with sound goes on by itself
  (#916). A video in fullscreen shows its whole picture like
  the native players of phones, also with the page's `object-fit: cover` (#474; m.youtube.com
  fullscreens its `<video>` for the iPhone it sees and showed only a slice of the frame). The media
  controls show their icons (play, pause, skip, mute, fullscreen) and their exit button leaves
  fullscreen (#476; every button was blank and fullscreen had no visible way out).
  They take Chrome's keys and double click (#552): on a focused `<video controls>` or
  `<audio controls>` Space and Enter play or pause without scrolling the page, the arrows, Home and
  End seek and change the volume, and a double click on the video enters or leaves fullscreen
  (before, the keys only worked in fullscreen and a double click just paused and played).
  The keys also work on a direct audio or video link while the body has focus (#1131).
  A click on the start button in the middle of a `<video controls>` leaves the video focused, so
  Space pauses it (#569; the button moves into the controls bar when playback starts, which
  dropped the focus to the body, and Space scrolled the page instead).
  A fullscreen narrower than 500 px (a phone held upright) gets the inline controls with the exit
  button top left (#553; the 468 px fullscreen bar stuck out at both sides of a 393 px iPhone, cut
  off the volume, the time and the exit button, so only turning the phone left fullscreen).
  Where the host has no element fullscreen (iPhone Safari, a frame without `allow="fullscreen"`)
  a page's fullscreen fills the window above the demo's bar instead (#563; before, the bar with
  back, address, tab count and menu stayed below the video, in landscape the video got about 290
  of 393 pt); Safari's own bars stay.
  `navigator.mediaCapabilities` of pages and workers answers with the host's `decodingInfo`
  (#503; before it called every configuration unsupported, so Twitch's player dropped every
  variant of a stream and showed Error #4000; its front page stream now plays).
  `getVideoPlaybackQuality()` counts the frames of the host element, copied frames that never
  reached the page as dropped (#538; before, every count stayed 0, so YouTube, hls.js and Shaka
  never lowered the quality when frames dropped). `canPlayType` says no to HLS playlists and DASH
  manifests whatever the host answers, so players stream them through MSE (#549; before, it
  passed on the host's "maybe" of Chrome and Safari, players set the playlist as `src` and got
  `MEDIA_ERR_SRC_NOT_SUPPORTED`, on srf.ch every video). A playlist or manifest set as `src`
  anyway (known from `.m3u8` or from the response's `Content-Type`) fails at once with
  `MEDIA_ERR_SRC_NOT_SUPPORTED` and never reaches the host `<video>` (#581; before, iPhone
  Safari's own HLS took it and stayed at `NETWORK_LOADING` without an error, so BBC's player
  waited 20 s per CDN and then had a dead play button; now it takes DASH after 0.6 s and plays).
- **WebAssembly of pages** in the host engine, also memory64 and multiple memories (#152, #184),
  imported string constants and `js-string` builtins when the host supports them (#1290).
- **Workers and storage**: service workers with soft update and navigation preload (`ready`
  resolves with the active worker set like in Chrome, #483: before, the registration still showed
  only the installing worker and `ready.active.postMessage()` threw; service and shared workers
  fetch `blob:` URLs of their pages like in Chrome, #484: before, every such fetch failed with
  "Load failed"; a worker that passes requests on reaches other origins with CORS, #982: before,
  gazzetta.it had no menu from the second visit on; requests of controlled workers, of videos and
  after redirects reach the service worker, #1009, #1010), Cache API,
  OPFS, IndexedDB with limit (#179), CryptoKeys in IndexedDB, `structuredClone` and
  `postMessage` like Chrome (#527: before, every one threw `DataCloneError`, so WhatsApp Web
  never showed its QR code and reported a database error), cookies (also of a host that is itself
  a public suffix like httpbin.org or github.io, like Chrome, #533: before, all its cookies were
  dropped) and localStorage (5 MiB of UTF-16 code units per origin whatever the characters, like
  Chrome, #556: before, text outside Latin-1 had half the room and Wikipedia's module store was
  refused; other tabs hear its changes, frames of other sites have their own, #1015), all in an
  OPFS namespace (#142), emptied by `Clear-Site-Data` (#1017) or the host for a top-level origin (#1074),
  HTTP cache in the host Cache API (#70), partitioned by site like Chrome (#213), with ranges
  (206, media pieces) like Chrome's sparse entries (#222).
- **Robustness**: watchdog for scripts that keep input or a call waiting (#146, #501), crash and hang detection with in-page restart
  (#147, #172; in the demo Reload, + and a typed address also restart after a crash and are then
  carried out, like Chrome on a crashed tab, #565: before, they did nothing until Restart), a service worker that does not stop (blocked in WebAssembly or the host's
  RegExp) is given up and no longer freezes the whole engine with every tab after 1 to 10 s
  (#512; seen after vscode.dev), its next event starts it again and a new version activates,
  the Cache API of service and other workers runs on the engine thread (#567: before, a worker
  changed the entries from its own thread while the engine thread wrote them, so after minutes of
  tabs with a busy service worker like nytimes.com's, which caches about 1000 responses, the
  engine aborted out of memory while it encoded freed memory and every tab was lost, in 2 of 37
  runs of 13 heavy sites in tabs; 4 workers and a page that put, list and delete entries of one
  cache at the same time hung or aborted it within seconds),
  hidden background views (#170), memory pressure near the memory limit found at
  runtime, also in 32 bit browsers with about 1 GB (#171, #216), from 512 MB on iPhone and
  iPad (#358; `moderate` there, `critical` only while the malloc area stays full, #497), error
  pages with the
  relay's reason and auto reload (#174, #175), also for a missing `file:` and an unknown
  `about:` address (#395) and for a restricted port or the address 0.0.0.0, typed or as a
  redirect target, where the view stayed blank before (#400), and for a redirect loop (more
  than 20 redirects) or a redirect to `file:` (#406), and like Chrome for an HTTP error status
  without a body (`HTTP ERROR 500`, before a blank page, #425), the error page as the only
  message: the demo no longer repeats it with curl's text in the status line or the phone
  layout's snackbar (#427), a failed navigation gets its error page and Stop ends a navigation
  also while the page being left still has scripts queued (#576: from bing.com a few seconds
  after its load the tab stayed loading for good, without an error page, and the page froze),
  a request whose pooled connection dies before any response byte
  goes again on a new connection like in Chrome (#397), a new HTTP/2 connection opens more
  streams only once the server announced how many it allows, where www.postfinance.ch (limit 10)
  reset the rest and the page lost stylesheets and scripts (#479), a response whose
  Content-Encoding names a coding the engine cannot decode (`UTF-8` on www.migros.ch) keeps its body
  like in Chromium instead of failing with curl error 61 (#586), the relay connects with Happy Eyeballs
  like a browser, so a site with IPv4 and IPv6 addresses whose IPv4 handshake is slow or loses a
  packet no longer fails after 0.25 to 0.5 s on a relay without IPv6 (neverssl.com, #415), dead relay detection (#177), fix of a WTF timer
  bug that aborted about 1 % of heavy page loads (#219), pages left behind no longer kept alive
  by old words on the C stack that the conservative GC scans (#296; soak test 0 of 15 local runs
  with pages that stay, before about 1 in 5; in CI 40 of 40 soak checks of 11 runs clean up to
  2026-11-02), and no longer by microtasks that waited when the page was left (#388: spiegel.de
  left after 4 s stayed within 1 to 10 visits in each of 9 runs, now in none of 25 visits) or by load
  events of images that waited (#821), JS heap blocks from slabs so that freed ones are
  reused: after 48 heavy page loads in one tab 985 instead of 1235 MB of engine memory (#329),
  and the garbage of a long script is collected while it runs, also inside the generic calls of
  compiled code and without JSC's 256 MB bursts (#448): Cloudflare's Turnstile on kaufland.de no
  longer grows the WASM memory to 0.75 to 1.9 GB but to 440 to 550 MB with the page (3 local
  runs), a loop of 6 s full of garbage keeps the 256 MB it started with (before 369 MB). The
  code of pages and frames that are gone goes too: JSC's code cache kept the bytecode and the
  sources of every script evaluated until memory was short, now every memory release and every
  page a view leaves empty it (#475; 16 heavy page loads in one tab, then about:blank and a full
  GC, 2026-11-09 local: 474 to 525 instead of 573 to 619 MB in use, JS heap 39 to 61 instead of 71
  to 79 MB, and each release frees 105 to 206 instead of 54 to 115 MB). Closed tabs free their
  memory within seconds: a full GC follows once no view closed for 1 s and the user leaves the
  engine thread free (#498); before, JSC's timer alone collected their garbage, minutes later when
  the last full GC had freed little (10 heavy sites closed, 2026-11-10 local: JS heap 238 MB, 60
  documents and 1092 MB of malloc for about 4 minutes; now 5 s after closing JS heap 60 MB, 6
  documents, 563 instead of 1057 MB). An abort signal of a closed or left page no longer keeps
  it through its abort listener (patch 0128, like Chrome): a timeout, an `AbortSignal.any` or a
  Request's signal with a listener whose closure held its controller or document kept that whole
  page for good, on every run booking.com's main document with its frames (2026-11-13 local,
  Chromium: booking.com alone, 60 s after closing its tab 169 instead of 304 MB of malloc in use,
  101 instead of 253 MB after a critical release and a full GC, JS heap 0 instead of 58 MB, no
  document of it left; 20 heavy sites, each in a tab for 40 s, all closed: 359 instead of 923 MB
  after 60 s, 169 instead of 810 MB after the release, JS heap 0 instead of 48 MB). Still open
  there: about 100 MB above the start, 14 small documents of SVG images outside the memory cache
  and a CNN document that 24 of its nodes keep; the WASM memory keeps its peak (it cannot shrink).
  The automatic releases are for phones (#61): on hosts with 8 GB of memory or more they start
  at 512 instead of 192 MB of malloc area (#633). Each is a full GC with the caches dropped, and
  while a heavy page loads it frees little of what the page still needs (2026-11-20 local,
  Chromium host at 1280x800; tiktok, spotify, duolingo, webflow, cnn, netflix and coursera, 2
  interleaved runs each, 45 s from the start of the load: 2 to 7 releases of 72 to 438 ms,
  together 248 to 1203 ms per load, each freeing 0 to 57 MB; now none, 2 to 30 MB more in use at
  the end and in 7 of 14 loads 15 to 88 MB more WASM memory). The Moto G71 reports 4 GB and
  keeps 192 MB. Still open: above 512 MB a desktop releases at every growth by 32 MB again, and a
  phone that reports 8 GB takes the desktop threshold.
  Phones on SPAs (#651): a Moto G71 reached 746 and 763 MB of WASM memory on 20min.ch and
  blick.ch (home, an article, Back) and released for 318 to 590 ms right in a tap or Back. Of that
  memory about 150 MB were never used: above 384 MB of malloc area the engine grew a reserve of
  128 MB ahead to find a 32 bit browser's limit, and Emscripten grew by 20 % (up to 96 MB) more
  than asked. Now the reserve is only grown where the memory could not reserve its full 4 GB in a
  64 bit address space, a growth adds at most 16 MB, JS heap blocks are 16 KB instead of 64 KB
  and threads without JS have 1 MB stacks, and a release due within 3 s of input or a host
  navigation waits until the user paused 3 s. Measured 2026-11-24, the same flow (consent, 25 s
  home, tap the first article, 25 s, Back, 25 s): Moto G71 through the tunnel 544 and 545 MB on
  20min.ch, 466 and 466 MB on blick.ch, the old engine in the same session 643 and 637 MB with a
  377 ms release 0.1 s before the tap; locally (Chromium at 4x CPU throttling, 412 x 839,
  deviceMemory 4, 2 interleaved runs) 586 and 589 instead of 765 and 765 MB on 20min.ch, 517
  and 535 instead of 760 and 788 MB on blick.ch. No release over 200 ms within 3 s of a tap or
  Back in any run; a release the input made due came 3 s after it (one after Back waited 717 ms).
  The releases themselves still take 0.3 to 0.55 s on the phone, now while the user reads. Since
  #693 a release is a step of its own after the next frame instead of the end of the task that
  made it due (unless memory is short): 20min.ch's Back at a fourth of the CPU ended with one of
  1.1 to 1.5 s in nearly every run; its longest step went from 17.0 to 15.6 s on the CDN's slow
  way and from 17.1 to 16.2 s on the fast way (2026-12-08, 12 alternated runs each; the runs of a
  way spread from 14.5 to 21.2 s with both engines).
  Closing tabs whose tiles still paint no longer crashes the
  engine (#514, patch 0113): their painting jobs ran after the view's layer tree host was freed
  and called into it ("table index is out of bounds", "function signature mismatch" or "null
  function" on a painting thread; 20 heavy sites opened and closed: 3 of 3 runs crashed, also the
  soak runs of 2026-11-09). Now they reach no host once its view closes (#918).
  2026-11-11 local: `close-while-painting-test.mjs` crashed in all 8 Chromium runs within 2 to 9
  views and in Firefox, after the change in none of 7 Chromium runs of 10 to 24 views and 4
  Firefox runs; two runs of the 20 sites at once closed all tabs without a crash.
  A tab hidden for 10 s releases its tiles (#517, patch 0116), like Chrome: before, every
  background tab kept the textures of all its layers, which under SwiftShader and on integrated
  GPUs are system memory of the host's GPU process. 2026-11-11 local, Chromium with SwiftShader
  at 1280x800, the same 20 heavy sites one new tab each, 40 s per site, the build before and after
  in turn: GPU process 2859 MB at 21 tabs before (about 130 MB per tab, still growing), 1157 MB
  after (flat at 1.0 to 1.15 GB from the 11th tab on); after closing all but one tab 944 against
  638 MB, after a page in the last tab 865 against 616 MB. Local pages with 6 layers in 10 new
  tabs: 231 to 496 MB before, 235 to 398 MB after. Shown again, a tab keeps its last frame until
  its tiles are painted again (`hidden-tiles-test.mjs`). Left: plain Chromium grows about 18 MB
  per tab (388 MB at 10 tabs against 889 MB here); the GPU process keeps freed texture memory for
  reuse rather than giving it back, so its size follows the heaviest pages seen, and each tab
  keeps its last frame in its canvas.
  An engine worker whose `engine.js` did not load is replaced and a thread that had taken it runs
  in the replacement, so the start no longer waits forever (#543: Firefox fails most of the 8 pool
  workers that load the cached `engine.js` at once and stayed on "Starting engine..." for good;
  now it starts in about 1.7 s locally, 0.3 s more than without failed loads); a worker that does
  not load in 3 tries ends the start with `engine-load-failed`.
- **Slow networks**: download progress at the start (#226), the relay connection opens while the
  engine downloads (#227), ICU data and fonts beyond the basics load on first use (#228, #229),
  the common ones and the user's languages in the background right after the start (#240),
  ICU's collation data into memory once the first page loaded (#659),
  the lazy files that canvas fingerprints and `Intl` names reach into memory in idle time after
  it, so a challenge's long tasks wait for no request (#703),
  a request a script starts in the middle of a long task leaves at once when the HTTP cache has
  no entry for it, before it waited for the end of the task (#708),
  data saver (`Save-Data`, #230), the relay traffic spread over 3 WebSockets against packet loss
  (#235), the relay keeps only about two round trips of data on the way, so a small response no
  longer waits seconds behind large downloads (#245), `<link rel=preconnect>` opens the connection ahead (#247), the fonts and line break dictionaries a page's
  text needs load side by side (#252), the code that the start and common pages do not run loads after the start in chunks
  (#238), an address typed meanwhile opens once the engine runs (#239); a first visit at
  5 Mbit/s, 150 ms starts after 15 s instead of 32 s (`tests/bench/slow-start.mjs`); after an
  engine update Chrome loads deltas against the old engine, ready after 2.5 instead of 15 s
  (#244).
- **Weak devices**: a page being left pauses until the next page answers, so a busy page no
  longer holds up the next one on the shared engine thread (#337); render resolution limit for
  high pixel ratio screens, the demo renders at most 2x by default (#231); video plays in the host's own `<video>` behind the view canvas (#232);
  after a browser restart the engine comes compiled from Chrome's code cache (#237); new threads get
  loaded web workers from a reserve that refills in the background, the engine thread no longer
  waits 60 to 180 ms for a worker to load (#242); a JPEG drawn at half its size or smaller
  decodes smaller, a 4000 x 3000 photo shown at 400 x 300 takes 0.7 instead of 46 MB of pixels
  (#270); the host polls gamepads only while a page uses them, so the idle demo no longer keeps
  Chromium's gamepad thread at 220 wakeups/s, a quarter of its idle CPU (#380); an image that is
  the contents of a compositing layer keeps its decoded frame, before the memory cache dropped it
  and every layer update decoded it again (vimeo.com: 39 to 53 % of the engine thread in WebP
  decoding after the load, now none, #432); the window's interface objects are read ahead in
  idle time once the first page loaded, so the first page that walks over all of them no longer
  waits for the host to compile about 2000 functions of the bindings (91 to 103 ms, now 21 to 29
  ms, #709).
- **Fonts**: Arial, Helvetica, Times and Courier with the widths and line heights of desktop
  browsers (#781), Noto for about 20 scripts, symbols, mathematics (#777), Chinese, Japanese,
  Korean and color emoji (COLRv1), loaded on demand in small slices (#229). Text with an emoji and VS16 keeps its font
  when the font cache is purged under memory pressure, before the next paint of it could abort
  the engine (github.com/lovasoa after an emoji page, #434).
- **Profile on the server**: cookies, localStorage and small IndexedDBs plus app prefs, only the
  last device writes (#188 to #191, #197).
- **Demo UI** (Material redesign of 2026-11-02, #345, on the refresh #339 to #341): tonal
  surfaces with a blue accent, design tokens in one place, state layers, tabs joined to the
  toolbar, light and dark mode, SVG icons, a new tab page with a greeting and tiles of the sites
  visited most often, an address bar that selects the whole address on the first click and
  restores it with Escape (on a tap only once the tap is handled, so Chrome on Android shows no Cut, Copy, Paste toolbar over the page, #564), keeps an address that is still loading (a slow server, a sign in prompt) in the bar and the tab until its page commits (#382), searches for an invalid address like `http://example.com:99999/` like Chrome instead of loading a mangled one (#407), a find bar that Escape closes also after a click on its buttons (#376), one find bar per tab that a navigation closes (#390), a find count that only shows the result of the text in the bar, `1000+` past the limit, and no search of the old text when the bar opens again (#464), Open link or image in new tab of the context menu in the background like Chrome (#391), a context menu with only the edit commands in a text field like Chrome: Undo and Redo greyed without an edit to undo or redo, Cut and Copy greyed without a selection, Paste (a rich text field gets the HTML of the clipboard), Paste as plain text and Select all (#470, #562), Search <engine> for "<text>" for selected text on the page and in fields, opened in a new tab in front with the search engine of the settings (#562; Chrome's Go to <address> for a selected address is not there yet), Ctrl+Shift+T for the tab closed last (#377), tabs reordered by dragging with the mouse and Ctrl+Shift+PageUp/PageDown (#383), closing the active tab activates the tab it was opened from or its right neighbour like Chrome and Firefox (#410), tabs opened from links right after their page in the order of the clicks and Ctrl/middle click on a `target=_blank` link in the background like Chrome (#416), Shift+click and Ctrl+Shift+click on a link in front directly after its page (Chrome opens a window for Shift+click; #438), a middle click on a tab closes it like Chrome and Firefox (#418), a click on a tab gives the keyboard back to the field of its page that had it like Chrome, instead of leaving it on the host page's body (#486), a menu on a right click on a tab like Chrome with New tab to the right, Reload, Duplicate, Mute tab, Close, Close other tabs, Close tabs to the right and Reopen closed tab (#521), Pin and Unpin like Chrome: pinned tabs show only their icon at the left of the strip, stay there when dragged or moved with the keyboard, are left open by Close other tabs and Close tabs to the right, keep the pin through Duplicate, Reopen closed tab and the session and come back also when the session is not restored (#612), a tab strip that scrolls like Chrome and Firefox once the tabs reach their minimum width: the active tab stays fully in view (a new tab, Ctrl+1 to 9, Ctrl+Tab, a narrower window) instead of hiding under the new tab button, and the mouse wheel scrolls the strip (#542), a click in the middle of a narrow background tab selects it like Chrome instead of hitting the cross a hover showed there (#591), the list of the tab's earlier or later pages on a right click or a held press (mouse or finger) on Back and Forward like Chrome, reached in one step with the new `view.go(offset)`, and Show full history (#522), a click on Back, Forward or Reload leaves the keyboard with the page like Chrome, so Space no longer presses the button again and PageDown scrolls the page (#487), Tab and Shift+Tab from the address bar through the toolbar's buttons like Chrome, Tab from the last one into the page at its first element (also after the page had focused another one) and Shift+Tab before the page's first element back to it, F6 and Shift+F6 between the toolbar and the page (#593), inline completion of visited sites, Ctrl+Enter for `www.<name>.com` and Alt+Enter for a new tab in the address bar like Chrome (#420), text that only looks like a host (`node.js`, `vue.js`, `3.14`) searched like Chrome with the address offered after the search, and Ctrl+Enter `.com` for every host without a known top level domain (#489), an unfinished address bar edit per tab across tab switches, Escape back to the typed text after an arrow key choice and the page address after a `javascript:` address (#439), the address and the find text after Safari's Back and Forward to the demo (page cache, #422), suggestions with a search row and site icons, the menu as a dropdown,
  floating side panels, history by day with single pages removed by the cross of a row or its right
  click menu like Chrome (#544), Ctrl+D and the star open Chrome's bookmark bubble (Bookmark added
  or Edit bookmark with the name, Remove and Done) and never remove a bookmark by themselves
  (#579), Chrome's Ctrl+K and Ctrl+E (a search after `?` in the address
  bar), Chrome's zoom row in the menu (minus, the zoom, plus and full screen of the demo, so the
  zoom no longer needs a key, #594), Ctrl+S (Save page as, also in the menu), Ctrl+Shift+Delete (profile and site data) and
  Alt+Home (home page or new tab page) (#545), internationalized hosts in Unicode like Chrome in the
  address bar (also while editing and in the phone layout), tabs, history, suggestions, menus and
  the engine's error page unless they could pass for another host, stored addresses in ASCII
  (#560), escaped UTF-8 characters of paths, queries and fragments decoded in the address bar, tabs,
  history, suggestions, menus and the link status bubble (`Z%C3%BCrich` with its u umlaut), the whole address copied
  escaped like Chrome (#592), settings as cards with switches, dialogs of the pages in
  the page, hover only for real pointers, short transitions (off with reduced motion). Checked in
  Chromium at 1440x900, 1280x800, 820x1180 touch, 393x852 and 844x390, light and dark; not yet on
  real devices.
- **Demo on phones**: a phone layout below 640 px of width or 500 px of height like mobile
  Chrome with the address bar at the bottom (back, only the host in the address, tab count, menu;
  above the home indicator and the keyboard, suggestions upwards above it), tab overview with
  cards that close with a sideways swipe like Chrome on Android and Safari (#599), menu and panels as bottom sheets on the bar with icon rows, touch targets of 44 px, safe
  areas, sheets above the iOS keyboard, the context menu inside the page above the bar (#361),
  a link opened from the context menu with a message that offers to switch to it (#391),
  the settings' close button at the top while they scroll (#379),
  settings section chips as wide as their names, so "Device and browser" stays on one line on
  an iPhone (#445),
  the empty bookmarks sheet names the menu's Bookmark button, not the hidden star (#428),
  a sheet opened from a scrolled menu starts at its top with its title (#616),
  a long press shows the address of the pressed link or image and only its commands, no page
  commands (#429), a long press on a word in a text field or a frame selects it and focuses the
  field like Chrome (#607), the selection of a long press gets two handles to extend or shrink
  it, with its menu again on release, like Chrome and Safari on phones (#625; checked on an iPhone 16
  with Safari), the page keeps its size under the keyboard of the address bar and the demo's
  other fields instead of being laid out again, like Chrome (#444), until the keyboard is gone and also when a page field had it open (#866),
  checked on emulated phones, the tab overview cards also on an iPhone with Safari 18 (#378); phones and tablets get WebKitGTK's mobile identity with their own screen (#670);
  rotating the phone rotates the pages (#336, now in the core); the host's back (Safari's button and edge swipe,
  Android's back gesture) goes back in the tab and leaves the demo only at the tab's first entry
  (#414; like Chrome's the new tab page is that first entry, so Back after the first address
  typed into a new tab returns to it instead of leaving, #513; a tab a link opened in front
  closes on the host back like in Chrome on Android and its opener is in front again, where
  before the host left the demo, #546, also one opened in the background with Open link in new
  tab or a Ctrl click once it is in front, where the host back left the demo for Chrome's new
  tab page on a Pixel and reloaded the demo with all tabs on an iPhone, #605; a back with the menu, a sheet, the tab overview, a context
  menu, a select list or another overlay open closes it and the tab stays, like Chrome on Android
  and Safari, also on a tab without a back entry, where before the tab went back under the open
  overlay, #558; checked on a Pixel 9 with the Android back key and on an iPhone 16 with Safari's
  back button. Back also closes Find in the phone layout (#1250). With a page dialog,
  permission prompt or sign-in dialog, Back still goes back in the tab), the
  host's forward and the mouse forward button go forward in the tab also while it can
  still go back (#467), the bottom bar slides away while the user scrolls a page down and comes
  back when they scroll up, like Chrome's toolbar (in landscape on a Pixel 9 the page got 235 of
  279 px with the bar; #472, checked on emulated phones, not yet on a device), also while the
  page's script or a tab loading in the background keeps the engine thread busy: a swipe up with
  the engine blocked for 2.5 s brings it 0.13 s after the swipe began instead of 2.2 s, on a
  Pixel 9 0.17 to 0.21 s while the engine answered only after 2.6 s (#582); it comes back with
  the progress at once when a page starts loading and stays until the new document commits, also
  for a link tapped while the page still loads (#494); the find bar takes the toolbar's place like
  in Safari and mobile Chrome and the page ends above it, so the current match is no longer
  hidden under the bar (#523; checked on emulated phones; on the device report the remaining
  case was toureiffel.paris, whose fixed banner covers most of the screen and hides the match
  in Chrome too, as Chrome's find also ignores fixed and sticky boxes).
- **Settings**: user agent, languages, time zone, color scheme,
  JavaScript, images, Global Privacy Control (#193 to #196).
- **Identity** (#667, [compatibility.md](compatibility.md#identity)): pages and servers see one
  browser, WebKitGTK 2.54 on Linux like GNOME Web: its user agent (`Version/60.5`, its mobile one
  on phones and tablets, #670, and its per site quirks, #671), `Linux x86_64`,
  no API that only Chromium or Firefox has, WebKit's WebGL names, no Apple or Windows font names.
  On the network the TLS ClientHello has WebKitGTK's JA4 (`t13d2913h2_723694b0fccc_5671b5df5029`),
  HTTP/2 its Akamai fingerprint (`4:6291456;1:65536;2:0|15663105|0|m,s,a,p`), and the request
  headers come in its order with its values: measured against WebKitGTK 2.54.3 of Debian 13
  (libsoup 3.6.5, GnuTLS 3.8.9) on tls.peet.ws and a header logging server, equal but for what
  curl and OpenSSL cannot do (architecture.md, Network). Before (#283) the engine claimed
  Safari 26 on Linux with Safari's network fingerprint, Chrome-only APIs and the host's GPU.
  Bot managed sites (Amazon, Nike, Zalando, Ticketmaster, Best Buy, Lowe's,
  Costco, adidas, leboncoin, StockX, Indeed) loaded from the test machine with the Safari
  fingerprint; Home Depot (Akamai), Hermes and G2 (DataDome) block that IP also for Chromium,
  Walmart and Zillow (HUMAN) ask for press and hold after repeated automated visits.
- **Device identity** (#634): `window.screenX/Y` and `outerWidth/Height` are the host window's and
  input events (mouse, pointer, touch, wheel, drag, also in cross-site frames) carry real screen
  coordinates, `screen.availLeft/availTop` are the host's, a phone host gets its screen, turned with it
  (`tests/core/screen-geometry-test.mjs`: 14 of its checks failed before, also headed with the
  window at 120,60). `navigator.hardwareConcurrency` is Safari's 4 or 8 for the
  host's processors (it was always 4). The engine's polyfills and the WebAssembly API print as
  `[native code]` like JSC's builtins. The [PDF viewer](embedding.md#inline-pdf) option controls
  `navigator.plugins` and `pdfViewerEnabled` (#1060). Errors thrown inside a polyfill show
  `browser-lite` as the file of their frames in `Error.stack`. `performance.timing` has the
  network phases like Safari (#644).
- **Browsers and devices** (2026-10-28, real devices through BrowserStack): macOS Safari 18.4
  (incl. profile sync), iPhone 16 and iPad Air 13 on iOS 18 (Wikipedia mobile, YouTube, MP4 with
  sound after a tap, the on-screen keyboard with the field's input mode, 20min.ch with its consent
  dialog for two minutes), Samsung Galaxy S23 and Motorola Moto G71 Chrome, Windows 11 Firefox;
  on a Pixel 9 (2026-11-04) Chrome's on-screen keyboard opens at a tap into a field and closes
  when the field loses the focus (#360); on an iPhone 16 (2026-11-05) the keyboard shows the
  page field's enter key, search in Google's search box (#392), and search fields without
  `enterkeyhint` (Wikipedia) get the search key (#443; on a Pixel 9 on 2026-11-06 Gboard shows
  it for a textarea with that hint like the IME field); on a Pixel 9 (2026-11-06)
  Gboard's Backspace deletes after typing and its suggestion replaces the typed word (#411). On a
  Moto G71 marking the entered word for suggestions leaves it in the page once (#720). On an
  iPhone 16 (2026-11-06) the keyboard's previous and next field arrows step through the page's
  fields instead of reaching the address bar (#423);
  a single line field without `enterkeyhint` gets Chrome's keys instead of the textarea's return
  key: next when a field of its form follows, whose Enter moves the page's focus there, else go,
  go on iPhone and iPad (#495; covered in Chromium and Firefox by `core/ime-test.mjs`, not yet
  checked with Gboard on a device, the one BrowserStack session was taken); on an iPhone 16
  (iOS 18.6) and a Pixel 9 (Gboard) on 2026-11-17 an empty name field starts with a capital
  ("Anna", before "anna"), "Hi. an" becomes "Hi. An", `autocapitalize=characters` and `words`
  hold, an email field gets no capital, a tap at the end of "hello wor" keeps the keyboard lower
  case and Gboard offers "world" and replaces the word with its suggestion (#598; autocorrect
  itself is off on these devices);
  muted autoplay video on iPhone, Galaxy S23 and macOS Safari, video with sound after a tap on
  iPhone (#295); on 2026-11-01 with the JIT and the slabs of #329 two rounds of YouTube, GitHub,
  BBC, Stack Overflow and Wikipedia in one tab on an iPhone 16 without a crash or restart. Firefox
  runs every suite in CI (open failures below); the 54 real sites of `tests/compat` load in
  Firefox 155 too (2026-11-01, locally under Xvfb, CNN 12.8 s, weather.com 5.0 s), and on
  macOS Safari 18 CNN, The New York Times, Amazon, Google search and Maps (WebGL), Reddit,
  Spiegel and SBB one after the other in one tab (2026-11-01). The compatibility run goes on
  when its host browser dies during a site (#396), and it reports a failed host page or engine
  start as such instead of as a hanging site (#430).
- **Extensions**: a plugin system for integrators ([extensions.md](extensions.md), #280 to
  #282): request handler chain, scripts (isolated worlds) and CSS in pages by match patterns,
  messages, storage, UI slots rendered by the demo; no extensions yet, and without one nothing of
  it runs.
- **Yardstick**: 251 of 284 checks like Chromium; APIs only Chromium has are left out (#667).
- **CI and deploy**: every push to `main` builds, tests and deploys the demo on its server,
  reachable only inside the owner's tailnet (`tailscale serve`); all jobs on GitHub-hosted
  runners, the deploy logs in over SSH on the public address with a key of its own (#335, #661,
  #662). There is no public demo any more.

## Measurements (local, first visit)

From `tests/compat/site-test.mjs`, time from the start of the UI, 3 runs each on 2026-10-16:

| Site | First layout | First paint | Loaded |
|---|---|---|---|
| YouTube | 2.5-3.1 s | 2.5-5.7 s | 5.1-6.7 s |
| GitHub | 3.1-4.3 s | 3.4-4.6 s | 2.8-3.3 s |
| weather.com | 2.3-2.8 s | 2.4-3.0 s | 5.2-6.4 s (content changes) |
| NZZ | 3.4 s | | 14-21 s |
| CNN | 3.1-3.8 s | 3.2-4.0 s | 21-26 s |
| Wikipedia (Schweiz) | 3.9-4.6 s | 4.1-4.8 s | 7.3-8.4 s |
| Twitch | 6.7 s | | 8-34 s (content changes) |
| 20min | 3.7-8.6 s | 3.8-8.9 s | 27-29 s |

Engine ready after about 2 s locally. Real sites vary a lot (ads, changing content): compare
performance with several runs and inclusive times from profiles, not only load time.

Style and layout with patches 0210 to 0218 against the engine before them (2026-12-23, pages saved
without scripts, both engines open and in turns, median of 7), instructions / cycles of the engine
thread:

| Page | Restyle of all | Relayout | Queries | Load |
|---|---|---|---|---|
| CNN | -17 / -8 % | -14 / -1 % | -35 / -29 % | -9 / -8 % |
| GitHub | -1 / -1 % | -2 / +4 % | -36 / -29 % | -6 / +4 % |
| Wikipedia | -5 / -2 % | -9 / -5 % | -30 / -14 % | -3 / -4 % |

The machine was busy, so the cycles vary by about 10 %. The new functions have no branch hints yet
(`engine/branch-hints.txt`). Load times of live sites showed no gain. An id and a
class changed at once on 2500 elements with sibling rules take 18 % more instructions, because
their siblings are restyled now (#798).

## Measurements (slow network)

`tests/bench/slow-start.mjs` (packaged demo behind a link of 150 ms, 5/1 Mbit, medians, this
machine), on 2026-10-26 before and after #226 to #229:

| | Before | After |
|---|---|---|
| First visit: engine files transferred | 20.3 MB | 14.1 MB |
| First visit: ready / first paint of a small page | 32.4 / 33.9 s | 22.6 / 23.5 s |
| Second visit: ready / first paint | 1.6 / 2.2 s | 1.6 / 2.0 s |

With 1 % packet loss (kernel netem between network namespaces) one TCP connection carries about
1.3 Mbit: the first visit was ready after 133 to 151 s (the server's congestion control stays as
it is, #234), and a page of 5 MB loaded 19.7 s after ready with 3 relay WebSockets instead of
33.7 s with one (#235; plain Chromium 9 to 14 s).

With the engine split (#238) the start needs 8.8 instead of 13.8 MB: ready after 15.2 s instead
of 23 s, a small page painted after 16.5 s instead of 24.1 s, Wikipedia after 21.2 s; sites
outside the profile wait for the chunks they need (Hacker News 20.5 to 22.4 s instead of 25.7 s,
elpais.com 18.4 instead of 24.6 s, python.org 27.9 instead of 27.0 s).

After a restart of Chromium (same profile, local, 2 cores) a small page painted after 2.2 s
instead of 2.9 s once the engine came from the code cache again (#237).

On 2026-10-27, same link: after an engine update the new engine came as deltas against the old
one, ready after 2.5 instead of 15 s (#244); a second visit was ready after 1.0 instead of 1.13 s
once the hashed app files were no longer revalidated (#243); behind 4 downloads of 3 MB a small
response of another origin came after 0.5 to 0.85 s instead of 17 to 20 s (native Chromium 0.5 to
1.1 s, #245); the first request to a preconnected origin took 0.16 instead of 0.44 s (#247).
Wikipedia on a first visit: ready 14.8 s, first paint 21.8 s, loaded 25.6 s. With a warm engine
Wikipedia (one `<video controls>`) painted 2.87 instead of 3.65 s after ready once the media
controls came after the first paint (#253), and restarted with Wikipedia as address 2.25
instead of 2.82 s once curl, the cookie database and our page extensions were set up ahead
(#254). bbc.com, whose language menu needs 13 fonts of other scripts, painted after 4.4 instead
of 5.7 s once those fonts no longer held up the text (#255).
The HTML standard (one page of 16 MB, local copy) kept the engine thread busy for 38 to 47 s of its
load and host commands waited up to 18 s: every burst of late fallback fonts rebuilt the style of
the whole page. Now only the elements with such text are laid out again: 22 to 35 s, waits of
about 9 s, the rest is WebKit's own layout and style of the long document (#401, #349).
A warm start (same profile, local) on 2 cores painted a small page after a median 1.70 instead
of 2.06 s once the compositor's WebGL context came during the start and the worker reserve waited
3 s (#249, #242); the demo, where the profile and the engine now load side by side (#248), after
about 2.0 instead of 3.2 s.

## Measurements (emulated devices)

From the performance work of #213 to #225 (CI and dedicated hosts, medians of 20 to 30 runs,
under SwiftShader, no real GPU). S is a fast device with 2 cores, C a cheap Chromebook with
2 cores at a third of the speed; sites came from Web Page Replay.

| | S | C | Chromium on C |
|---|---|---|---|
| Start, first after an update: ready / first layout of a small page (LAN) | 3.0 / 6.6 s | 6.8 / 15.4 s | |
| Start, again: ready / first layout (LAN) | 2.9 / 3.5 s | 6.7 / 8.2 s | |
| Start, first after an update, mobile network (80 ms, 20 Mbit) | | 11.6 / 18.9 s | |
| Video VP9 360p / 720p, frames per second (#217) | 9.7 / 4.5 | 2.4 / 1.8 | 25 to 30 |
| WebGL 1280x720 on the CPU (SwiftShader), drawn every frame, frames per second (#221) | 9.6 | 2.6 | |
| Animation outside the view, CPU seconds per second (#220) | 0.025 | 0.026 | 0.012 |
| CNN second visit, data received against before #222 | 6 to 61 % | 42 to 55 % | |

A native WPE WebKit on one server core showed the first picture of Wikipedia and GitHub 4 to 21
times earlier than the engine on the device (#224); the engine stays in the device.

On a real low-end phone (Motorola Moto G71, Android 11, BrowserStack, 2026-11-01), with the
engine started, from the load of a page to first paint / loaded: Wikipedia (Switzerland) 5.6 /
8.2 s, BBC News 4.9 / 13.3 s; with the JIT the same within the spread (one run each).

Through the public demo (2026-11-02, BrowserStack, Socrates tests T1 to T4): on the Moto G71 a
cold start straight into BBC News showed its header after 16.4 s and the first headline after
about 19 s; YouTube, opened while 20min.ch was still loading, committed after 3.9 s instead of
about 17 s before #337; Big Buck Bunny played, Google Maps could be dragged. On an iPhone 15 the
first start painted example.com within 12 s without waiting for a chunk (1.3 s before #342),
Wikipedia after about 2 s, an article after 1 s, back at once; rotating re-laid out the page
(#336). macOS Safari 26 and Windows 11 Firefox: tabs, find, zoom and downloads like a desktop
browser (Safari keeps Cmd+L, T and W for itself).

## Layout and HTML parsing (2026-12-28)

- Changing the innermost width of 14 nested auto grids took 24561 intrinsic grid width
  computations, now 92. One style resolution, one layout and 27 grid layouts either way.
  Both widths use the same measurement within a sizing pass (#1050).
- In 480 generated grids before and after a height change, next53 and next67 gave the
  same sizes. Native WebKit differed in 141 cases and Chromium in 206. For example,
  after shrinking a two-column grid from 120 to 90 px high, with 10% padding on the
  first item, the min-content width grew from 58 to 65 px. Both native browsers kept 58 px.
- Laying out 8500 items in the last rows of a grid of 32000 auto rows took 485 ms of CPU
  time, now 147 ms. An item no longer scans all earlier content-sized tracks (#1051).
- Copying runs of script and raw text with SIMD (#1052) cut the time to parse 64 KiB of
  inline scripts from corriere.it as one inert script from 1.63 to 0.68 ms.

CPU times are medians of three alternating runs in Node on a shared machine. The grid took
463 to 494 and 130 to 158 ms. For the script each run used the median of seven batches,
1.62 to 1.74 and 0.45 to 0.72 ms. These measure fixed work, not page load time.

### DOM queries during page loads

One replay in Chromium per site with function counters in next75, all frames together.
Queries count calls to `querySelector` and `querySelectorAll`. Intersections count targets
checked, not callbacks. The counts include work after load until the engine thread used
under 25 ms of CPU in 500 ms, from 1 s after load. The last three reached the 15 s
cutoff instead. Counters slow the load and can increase timer and frame counts.

| Page | Style resolutions | Layouts | Queries | Timers fired | Intersections |
| --- | ---: | ---: | ---: | ---: | ---: |
| NDTV | 549 | 264 | 2199 | 1620 | 32080 |
| Corriere | 188 | 76 | 945 | 317 | 9367 |
| BBC | 46 | 28 | 53 | 624 | 3410 |
| 20min | 968 | 116 | 1365 | 439 | 155619 |
| Weather | 56 | 38 | 243 | 23 | 421 |
| Allbirds | 413 | 109 | 8696 | 940 | 5154 |

Playwright WebKit's timeline recorded 157 layouts on NDTV, 25 on Corriere and 14
on BBC from the same recordings. Resource requests differed and only BBC reached
idle in the native runs on these three sites. This does not isolate redundant work.

In separate profiles, query traversal and matching took 0.1 to 2.8 percent of sampled
busy time on the engine thread and intersection observers 0.2 to 0.9 percent. These
include descheduling on a busy machine. Among script calls that forced style or layout,
the most time was under `scrollHeight` on Corriere, `offsetHeight` on NDTV and
`clientWidth` on 20min. MSN returned an empty page and CNN denied the load.

In another replay we counted the main document's queries after commit. On Corriere,
63 of 74 document queries starting with an attribute selector found nothing. On NDTV
it was 90 of 91. A miss can visit the whole document.

With #1240, a click checking for 160 absent widget attributes on 6000 elements
took 31.5 ms of engine thread CPU (22 to 39) against 78 (67 to 88) on next75.
From click to the handler's answer took 83 ms (24 to 148) against 136 (68 to 188).
These are medians and ranges of four run medians per engine, five clicks per run,
in Chromium on a busy machine. Each pair reversed the order of the previous pair.
On the server, three more pairs gave 50 ms of CPU (49 to 56) before and 16 (13 to 17)
after, with the answer in 82 ms (75 to 101) before and 36 (24 to 41) after.
When all 3000 elements had the requested attribute, 100 queries took 28 and 31 ms
of CPU before and 7 and 5 after (two local pairs, medians of three batches).

Two pairs in opposite orders on the server did not establish a gain on whole pages.
From navigation to idle, Corriere used 6.92 to 7.35 CPU seconds before and 5.75 to
7.27 after. NDTV used 10.94 to 13.05 before (one run cut off) and 11.63 to 12.75
after. A test button clicked at 2.7 CPU seconds answered in 34 to 117 ms before and
96 to 113 after on Corriere, 176 to 249 before and 411 to 557 after on NDTV.
The click can land in different tasks.

### Clicks during loading

Two replays per engine on a busy server, reversing the order for the second set
(2026-12-28). A script at the start of the body put a fixed button above the page.
Playwright clicked a different point on it every 250 ms without waiting for the
previous answer. Count only clicks sent between the button's ready message and
the observed load event. Each cell gives median / 90th percentile / maximum
milliseconds from sending to the timestamp in the handler, then the number of
answers in parentheses. This includes host and driver queues, especially in
Playwright WebKit where answers sometimes kept coming for seconds after load.

| Recording | next75 in Chromium | next79 in Chromium | Chromium | WebKit |
| --- | ---: | ---: | ---: | ---: |
| NDTV | 244/1379/4990 (308) | 244/1681/5013 (268) | 60/423/1516 (100) | 3242/4026/4513 (78) |
| Corriere | 176/706/1252 (63) | 228/878/1562 (88) | 38/263/311 (18) | 1863/3305/3674 (30) |
| Allbirds | 144/503/914 (92) | 144/502/965 (89) | 70/399/901 (46) | 2988/5710/6556 (52) |
| map.geo.admin.ch | 761/2566/3317 (36) | 1057/2810/5753 (37) | 101/385/459 (10) | 1602/3326/4108 (12) |

Seven more Allbirds clicks in WebKit had no answer by the cutoff. The replays
used the same recorded responses, with misses returning 404. Requests and work
differed. The map loaded its modules but in Lite still had no body text at the
last check. The numbers measure the test button only.

On NDTV the 90th percentile went from 1586 to 2165 ms in one pair and from 1268
to 1163 in the other. Engine thread CPU from sending to receiving the answer
had medians of 68 and 71 ms, 90th percentiles of 429 and 441. The clicks
nearest 2.7 CPU seconds took 16 and 447 ms on next75, 496 and 150 on next79.

Two more alternating pairs compared next75 with the original #1240 build alone.
On NDTV the same statistics were 392/1686/5087 (409) and 301/1262/2700 (342).
The first next75 load reached the 55 s cutoff. The clicks nearest 2.7 CPU
seconds took 1020 and 123 ms before, 112 and 273 after. No consistent slowdown.

In separate traces of each page, Chromium recorded 92, 34, 22 and 8
worker tasks over 100 ms on the next79 engine thread in table order, of which
30, 7, 11 and 6 used over 100 ms of CPU. One task can contain several callbacks.
The Lite Allbirds trace ran without clicks. The longest tasks included the following.

- NDTV's longest task (5916 ms, 1724 CPU) was almost all DOMContentLoaded.
  The two native replays alongside the #1240 comparison reported 486 and
  1747 ms for that event in Chromium, 805 and 1141 in WebKit (Navigation
  Timing). In a second Lite trace a 2905 ms dispatch was followed by a
  missed frame that ran page callbacks before the waiting clicks. The worker
  task with that frame took 1817 ms (1100 CPU).
- On Corriere style and layout ran both in the rendering update and in the
  mouse hit test. The longest worker task with a frame took 1904 ms (579 CPU).
  Chromium spent up to 79 ms updating style and WebKit 542 ms in layout.
- On Allbirds an async script held the thread for 1813 ms (361 CPU). Parsing
  and bytecode generation accounted for 29 and 16 percent of samples in that
  task. The longest script evaluation took 367 ms in Chromium and 250 in WebKit.
- The map ran a module in one task of 4157 ms (1614 CPU). Chromium took up to
  331 ms evaluating a module, WebKit 309 ms evaluating script. Another two
  tasks in Lite spent most of their samples parsing JavaScript.

Two controlled cases isolate work that can wait. In a local variant of
[`input-order-test.mjs`](../tests/core/input-order-test.mjs) the due timer
and the animation frame each ran for 220 ms. Two pairs in opposite orders
in Chromium, four trials per case and run, from sending to the handler:

- Click during a 300 ms network callback with a timer due (#1270). Median
  515 ms on next79 (312 to 518), 294 ms with both fixes (164 to 340).
- Key sent about 120 ms into a 450 ms script that requested a frame (#1271).
  Median 527 ms on next79 (508 to 547), 319 ms with both fixes (248 to 326).

Two further pairs in opposite orders compared next79 with both fixes.
NDTV went from 261/1135/3104 (361) to 237/1093/6039 (322), Corriere from
234/667/876 (82) to 194/774/1083 (57). The 90th percentile fell in one pair
and rose in the other on both sites. The first NDTV baseline hit the 55 s
cutoff. The run with the 6039 ms click reported 6121 ms in DOMContentLoaded.
A running event handler still has to finish before the page can take input.

### Live applications and the map module

Linux, 1200 by 780, English, next79 in Chromium and direct Playwright WebKit
(2026-12-28). Fresh live visits without the replay's button. Two visits per
engine on different machines for the Swiss map, one comparison for the actions.
These are observations under varying load, including polling delays.

- On map.geo.admin.ch (1.62.1) both engines reported a complete document with
  no body text. The first check with a canvas and search field came at 15.1
  and 21.5 s in Lite, 4.3 and 3.7 s in WebKit. Both showed the base tiles,
  went from zoom 1 to 2 on a wheel, drew the hiking trails after a click on
  that layer and gave place suggestions for Bern. A blank body at load is
  too early to judge the application.
- On OpenStreetMap London both showed raster tiles, zoomed from 12 to 14,
  switched to the Shortbread vector layer and accepted London in the search
  field. In one pair the map in Lite was still missing tiles 14 s after the
  switch. It filled in by 25 s. WebKit had the tiles at the earlier check.
  In a repeat both zoomed the vector map to 16.
- Both went from angular.dev/overview to Essentials and returned the same
  first five documentation results for component.

The [click replay](#clicks-during-loading) had two worker tasks of 182 and
159 ms CPU before evaluation. About 89 ms went to tokenization, 160 to the
syntax checker and 8 to other parsing. The second task included about 12 ms
under script decoding and hashing. No script cache fetch or decode samples
in the 1614 ms task itself. The responses came from a replay server. A
CachedResource completion does not imply an HTTP cache hit.

| Work in the 1614 ms task | Estimated CPU ms |
| --- | ---: |
| Lexer, module / functions at first call | 20 / 17 |
| Parser excluding lexer, module / functions | 36 / 44 |
| Bytecode generation, module / functions | 83 / 120 |
| Linking modules and preparing code blocks | 77 |
| Running script and calls into the engine | 672 |
| Interpreter property and scope slow paths | 243 |
| DOM, style and layout | 179 |
| Garbage collection | 93 |
| JSC Wasm JIT | 15 |
| Other | 15 |

6088 stack samples apportioned by thread CPU time. The property row includes
work after a cache miss. Hits in the interpreter loop count as running script.
Sampling cannot separate host compilation from the code that needed it.
In a separate live Chromium trace without CPU sampling, lazy Wasm compilation
on that thread took 268 ms of a 1480 ms task (256 ms for function indices
above 128, excluding small JIT modules). With CPU sampling it took 980 of
3169 ms. These traces include engine startup on the first site, so do not
subtract those numbers from the replay. See the [shell measurements](jit.md#the-first-two-swiss-map-modules).

Patch 0620 saved CPU on fresh copies of the two modules in a warm engine.
In two more pairs on the live map in local Chromium, in opposite orders,
the first check with a canvas and search field went from 8.4 to 7.3 s
and from 9.4 to 11.2 s. No consistent improvement in readiness. All four
reached the search results and the hiking layer.

### Four live application loads

2026-12-28, Playwright 1.66.1 on Linux, English, 1200 by 780, three CPU
quota. Three pairs per site, reversing order in the middle pair. Each pair
started within 8 s on the same server (16 CPUs, one minute load 5.8 to
12.0). New context, profile and browser per visit. Direct WebKit with
Inspector Timeline and Network, next84 with timing probes in Chromium
with task and lazy compilation tracing. Time from issuing navigation,
including any unfinished view creation, after the core host started with
idle warm-up off. Polls spaced 100 ms after each reply. The checks can
force layout and include the wait for a busy thread.

Seconds, median (range). CPU is the busiest browser thread at the check.
Gap counts only time between Lite engine steps with a request in flight.
Compilation is V8 lazy Wasm compilation on the engine thread, part of CPU.

| First observation | Lite | WebKit | CPU Lite / WebKit | Gap | Compilation |
| --- | --- | --- | --- | --- | --- |
| Swiss map, visible canvas and input | 4.19 (4.10 to 4.78) | 1.08 (1.07 to 1.40) | 3.03 / 0.87 | 0.29 (0.18 to 0.84) | 0.48 (0.47 to 0.50) |
| OpenStreetMap London, search and six loaded tiles | 2.58 (2.27 to 2.96) | 0.70 (0.61 to 0.71) | 1.09 / 0.32 | 0.24 (0.14 to 0.25) | 0.50 (0.49 to 0.59) |
| Angular overview, complete with button and Search docs | 3.77 (3.66 to 4.14) | 1.03 (0.90 to 1.07) | 1.87 / 0.72 | 0.12 (0.04 to 0.15) | 0.54 (0.53 to 0.73) |
| Lexical playground, visible populated editable | 2.08 (1.88 to 2.09) | 0.72 (0.65 to 0.80) | 1.22 / 0.46 | 0.14 (0.12 to 0.19) | 0.45 (0.41 to 0.55) |

In table order, extra CPU on the busiest thread amounted to 59 to 69,
41 to 43, 38 to 43 and 56 to 58 percent of each pair's wall time
difference. Even counting the whole Lite gap with an outstanding request
gave only 6 to 25, 8 to 13, 1 to 6 and 9 to 14 percent. These are
comparisons of durations, not independent causes. The first connection
through Wisp took 81 to 186 ms up to the end of TLS across the twelve
Lite loads. The three London workers took 52 to 179 ms each from thread
creation to entering script evaluation, in parallel.

In the first Swiss pair the document, entry script, OpenLayers script
and catalog began at 239, 452, 1691 and 2015 ms in Lite, 4, 109, 573
and 676 in WebKit. Curl finished them at 415, 606, 1743 and 2037 ms.
The engine thread delivered completion at 495, 607, 1760 and 2793 ms.
The catalog waited through a 724 ms task, then its delivery
fell in a 1152 ms step (1098 ms CPU). Three preview images finished at
2313 to 2320 ms and reached the loader at 3931 to 3932 ms. The next
compositor submission after the check came at 4117 ms. A worker started
near the check or later. The second visit's entry script alone took
759 ms from request to last byte, against 154 and 137 in the others.

Angular's first small chunk started at 1.18 to 1.86 s against 0.27 to
0.33 in WebKit. Lexical requested the main bundle and its module preloads
together, then the save icon at 1.43 to 1.74 s against 0.43 to 0.53.
The London tile requests began at 1.90 to 2.32 s against 0.44 to 0.53.
Three workers started before that map was ready. Observed image decodes
took 6 to 91 ms in total on its engine thread. No page worker started
before the checks on Angular or Lexical.

All four used HTTP/2. The first two Swiss modules shared the document
connection. Both engines saw four modulepreload links on that map, one
on Angular and thirteen on Lexical by collection time. The trace cannot
separate server, relay and priority effects within a stream, attribute
a fetch to the preload scanner, or tell when the pixels first appeared.
The gap is an upper bound on idle time spent waiting for those requests.
Delivery delay overlaps script and rendering. Within a step, wall time
minus CPU includes descheduling and synchronous waits.

In separate sampled Lite profiles the engine thread spent about 60, 32,
37 and 47 percent of busy samples respectively in script, parsing and
bytecode, 27, 43, 44 and 38 in DOM, style and layout, and 2, 2, 5 and 1
in painting. Other threads paint too. Sampling changed the workload and
the server was busy (load 40 to 56 at start). These fractions cannot be
subtracted from native timings. The earlier 15 to 21 s Swiss loads did
not recur in the quieter pairs.

In the Swiss catalog task, passing names to proxy traps allocated the same
strings over and over. With #1311, one million named reads through a class
handler calling `Reflect.get` took 269 (230 to 318) instead of 320 (274 to
362) ms of engine thread CPU. Node on the server, four alternating pairs,
seven samples after warm-up per run. All four run medians fell.
On the live map in Chromium the same change had no clear effect. Eight
alternating pairs against next84 without tracing, server load 17 to 40.
The check went from 7.03 (4.90 to 10.03) to 6.99 (5.68 to 9.70) s.
Paired changes ranged from 856 ms faster to 1873 ms slower (median 7 ms
faster). The busiest thread took 5.34 and 5.32 s CPU at the medians.

The figures above come from the core test host, which turns the idle warm-up
(#932) off. With it, as shipped for a user who starts on an empty tab, the first
visit in a new profile took 1.1 to 1.9 times as long as in WebKit on the map (four
rounds, medians 3.4 and 2.2 s) and 1.1 to 1.6 times on Angular (three rounds, 2.8 and
2.3 s), all builds measured at the same time under server load of about 26. On the map
it was 1.2 to 1.5 s faster than without the warm-up in all four rounds. Angular and visits after a restart of the browser showed no consistent gain.

With #1331 six pairs of the map (next87 and next90 at the same time, four CPUs
each, server load about 20) took less CPU on the busiest thread for the first visit
in all six, by 41 to 629 ms (median 80 of about 5000), and after a restart of the
browser in five of six (median 110 of about 3900). Two more visits in the same
browser showed no clear difference. Wall times varied too much to compare.

Delaying the background fetches of the deferred engine chunks for 3 s did
not consistently help. On next84 the Swiss map took 4.31 to 5.41 s before
and 4.26 to 6.47 after. Angular took 3.74 to 9.28 and 4.75 to 9.67,
Lexical 2.50 to 6.37 and 2.20 to 6.83, London 2.65 to 3.09 and 2.33 to
3.63. Three pairs each under varying server load. Kept #238.

### First layout of the cards

We loaded the [300 cards](../tests/fixtures/scroll-cards.html) at 390 by 844 in Chromium
without the idle warm-up. In two fresh engines before #1140 and #1141 the first read of
the body height took 160 to 163 ms of engine thread CPU time. The next two loads took
64 to 66 and 49 to 55 ms. Chromium itself took 44 to 51 ms on the first load. V8
compiled functions on first call in 36 to 39 ms, then none. The heap stayed at 256 MiB.

One profile at 4 times CPU throttling found 884 such compilations (103 of 244 CPU ms,
about 16 for FreeType and 17 for HarfBuzz by function name) and no samples waiting
for chunks or other threads. V8 also started 70 optimizing compilations on other
threads during that read, costing 1.06 CPU seconds in all.

Of 231 samples of the first read outside lazy compilation, 22 were in style resolution
and 139 in inline layout. Building the items took 77, including 53 in text widths and
15 in HarfBuzz. Laying out lines took 61. Two samples were in ICU, one in FreeType's
glyph loader. Of 216 samples on later loads, 59 were in style and 68 in inline layout.

Counters in a separate build showed 73200 width lookups on the first layout, 602 misses
and 530 complex runs through HarfBuzz, then 15 misses and five complex runs. Two fonts
initialized and Skia measured 13 glyph widths. WebCore requests shaping independently
of kerning unless rendering uses `optimizeSpeed` with normal variants and no explicit
features. Turning off kerning or ligatures alone still gave 530 calls, as did
`optimizeLegibility`. With `optimizeSpeed` there were none.
Adding character widths instead changed all 97 words with a following space by up to
0.32 px at 16 px sans-serif. With 0.15 px letter spacing all lookups missed and
36590 runs went through HarfBuzz on each layout.

On another machine in three alternating runs, disabling V8's optimizing compiler cost
154 to 181 ms on the fourth load against 78 to 82 ms with it. Adding longer paragraphs
to the idle warm-up gave no clear gain on the first load after all 993 steps, 119 to
133 ms against 127 to 131 ms. Both settings stayed as they were.

Three alternating pairs in Chromium before and after #1140 and #1141, median engine
thread CPU ms and range. The server runs used one series per engine. On the second
machine each variant started in a fresh engine. The first layout with default spacing
showed no consistent gain. We did not retest on phones.

| Cards | Before | After |
| --- | --- | --- |
| Server, first load | 142 (133 to 145) | 142 (140 to 143) |
| Server, fourth load | 50 (50 to 53) | 45 (45 to 48) |
| Server, then 0.15 px letter spacing | 280 (247 to 294) | 93 (91 to 111) |
| Server, distinct words, default spacing | 270 (250 to 295) | 268 (252 to 282) |
| First load | 255 (231 to 284) | 266 (253 to 277) |
| First load, 4 times CPU throttling | 334 (272 to 343) | 247 (216 to 296) |
| Third load, 4 times CPU throttling | 96 (71 to 144) | 79 (77 to 86) |
| First load, 0.15 px letter spacing | 680 (593 to 691) | 336 (318 to 423) |
| Third load, 0.15 px letter spacing | 413 (236 to 419) | 133 (131 to 136) |

In Node the median of loads five through eight with default spacing was similar, 84
(77 to 89) and 81 (73 to 83) ms in four pairs. Resizing 250 paragraphs of 120 words
from 355 to 365 px and back took 30 (29 to 36) and 25 (23 to 32) ms per layout
(medians of 14 layouts after four to warm up, four pairs).

For 960 generated cases at two widths the line and range geometry matched. The images
after resizing and the complex text page were byte identical.

### Compiling the first page (2026-12-28)

For the follow-up on next71 see the [large functions by page and compiler tier](first-page.md).

On next67 the first height read of the cards in Chromium at 4 times CPU throttling
spent 39 of 163 engine thread CPU ms in 875 lazy compilations, the second 0 of 63.
After the idle warm-up (#932) another first read spent 0.46 of 49 ms in 18.
On that thread 676 first calls before the read still took 21 ms (including the
resource and document loaders), 386 in the next 250 wall ms took 10 ms (including
text painting and display lists). The warm-up page has no network or view.
After a complete warm-up, through first paint on Wikipedia (Switzerland) and MDN
(CSS), the busiest thread by first calls still compiled 3441 and 2890 functions
in 141 and 129 CPU ms (one load each). Both traces included the resource loader
and parsing 16-bit URLs, MDN also WOFF2. The network thread compiled 1753 and
1695 functions in 55 and 48 ms, including HTTP/2 and TLS.

We tried the [compilation hints](https://github.com/WebAssembly/compilation-hints)
`metadata.code.compilation_priority`, `instr_freq` and `call_targets` on 128 functions
with an indirect call to one more. In Playwright 1.66 Chromium 161 traced 129 lazy
compilations with and without hints in all three rounds. With
`--wasm-compilation-hints` only the unhinted target compiled lazily. Adding optimization
priority 0 started 15 to 16 top tier compilations during the probe against 1 to 2
without it. Frequencies and targets guide inlining in that tier.
Calling 64 functions in a worker first, then in another instance of the same module
on the main thread took 0 to 0.2 ms there against 1.4 to 2.5 ms for the other 64
at default settings. Firefox 162 and WebKit 27.2 took 0 to 1 ms for either half
with or without hints. Their Linux libraries contained the branch hint section
name but none of the three new names. The JIT creates its own runtime module
(29187 bytes) at its first compile. Copy, module and instance took 0.65 CPU ms
in one Chromium trace of the cards, 2.34 to 3.26 wall ms in Firefox and 0.28 to
0.34 in WebKit (three starts each).

On the Moto G71 (Chrome 152) even with both priorities set to 0 the calls to
the other 64 took 3.6 to 8.8 ms against 0.2 to 0.5 after the worker. On the
iPhone 15 (Safari 27.2) both halves took 0.3 to 1 ms across all variants.

In four alternating rounds the cards opened with the engine. We grouped 10816
functions in first call order within each index width, or had one reserve worker
call the 1449 functions of at least 512 bytes from an earlier page trace with an
early return (#933, #967). Median CPU ms and range in Chromium at 4 times throttling:

| Work | next67 | Grouped | Worker |
| --- | --- | --- | --- |
| Engine thread through first layout | 796 (628 to 833) | 728 (651 to 778) | 646 (528 to 682) |
| First layout alone | 170 (128 to 179) | 148 (143 to 152) | 133 (122 to 142) |
| Lazy compilation during layout | 40 (36 to 42) | 38 (36 to 39) | 11 (10 to 11) |

The worker spent 134 (103 to 142) CPU ms on the calls. For the [500 rows](../tests/fixtures/scroll-list.html) in
three more rounds, first layout took 163 (159 to 216), 162 (159 to 176)
and 141 (127 to 157) CPU ms respectively. The heap stayed at 256 MiB.

On BrowserStack we fetched the main Wasm and data files first and gave the module different
bytes each time with a custom section to avoid code reuse. The cards opened as
a data URL at startup. Median wall ms and range, eight starts each on Android,
four each on iOS, alternating the order:

| Phone and checkpoint | next67 | Worker |
| --- | --- | --- |
| Moto G71, engine ready | 2891 (2343 to 5606) | 2695 (2349 to 3713) |
| Moto G71, first layout alone | 1058 (953 to 1199) | 1011 (839 to 1355) |
| Moto G71, start through paint and load | 6587 (5941 to 10304) | 6195 (5899 to 7181) |
| iPhone 15, engine ready | 1231 (717 to 1680) | 835 (747 to 1001) |
| iPhone 15, first layout alone | 125 (124 to 140) | 131 (119 to 140) |
| iPhone 15, start through paint and load | 1773 (1175 to 2621) | 1289 (1227 to 1487) |

From ready to paint and load the iPhone took 459 (449 to 1118) and 470 (448 to
486) ms. On the Moto the 500 rows took
6120 (5823 to 6701) and 5901 (5728 to 6112) ms from start in four pairs.
Android reported network errors during teardown in both variants, after timing.

In one trace from start through layout, 45 functions of at least 16 KiB took
75 of 347 CPU ms of lazy compilation. We split the 316 KB CSS property switch
into 28 functions for groups of 16 IDs. The build inlined the groups again, so
we separated them in the final module, without a branch profile for the groups.
The first of four more pairs at 4 times throttling spent 23 and 5 CPU ms
compiling the switch (ten groups called). Median engine thread time through
layout was 670 (599 to 752) and 701 (645 to 719) ms.

On the Moto G71 in eight pairs, splitting reduced first layout from 1054
(936 to 1097) to 913 (840 to 1045) ms and the time from ready to paint and
load from 3640 (3566 to 3831) to 3181 (3046 to 3320) ms. But the engine was
ready after 2718 (2354 to 3521) and 3020 (2549 to 4385) ms. Including startup,
paint and load took 6397 (5960 to 7194) and 6177 (5709 to 7705) ms.
On the 500 rows the split won all four pairs including startup, 5499 (5335 to
5926) against 6110 (5844 to 7091) ms. This was a trial on one binary.

### CSS setter groups (2026-12-28)

Keep the split for its lower setter compilation cost in all 12 Chromium
pairs and faster height read in all eight Android pairs on the 500 rows.
The effect on startup is unclear, with a possible cost on iPhone.

In next71 the [largest compiled function](first-page.md) handled all CSS
properties. With patch 0560, 14 groups ran by the first layout of the cards,
19 on the rows. The main module with names and updated branch hints grew from
64457492 to 64494646 bytes. Its 24 chunks grew from 37006744 to 37008030
bytes in total. Stack guards fell from 10594 to 10567. Both builds called
SQLite in chunk 17 and HarfBuzz in chunk 18 before the height read with
the existing hot list. With chunks held back, the deferred and warm-up
tests failed in Chromium and Firefox on next71 and on the grouped build
before refreshing hints.

Six alternating pairs per fixture, new Chromium and a unique custom section
each time, 4 times throttling. Median CPU ms (range) by thread. Ready is on
the host main thread, layout and load on the engine thread, first paint on
the compositor. These clocks overlap. The read is part of layout. The setter
compilation covers all threads through the read.

| Checkpoint | Cards next71 | Cards grouped | Rows next71 | Rows grouped |
| --- | --- | --- | --- | --- |
| Ready | 1380 (1272 to 1451) | 1385 (1294 to 1490) | 1415 (1355 to 1426) | 1397 (1295 to 1511) |
| Lazy compilation of setters | 17 (13 to 21) | 3 (2 to 3) | 17 (12 to 21) | 4 (3 to 4) |
| Height read | 126 (118 to 135) | 121 (116 to 141) | 139 (131 to 145) | 132 (131 to 140) |
| First layout | 545 (516 to 617) | 547 (532 to 583) | 541 (516 to 571) | 519 (470 to 564) |
| First paint | 102 (93 to 110) | 99 (92 to 116) | 110 (97 to 115) | 101 (94 to 116) |
| Load | 580 (560 to 658) | 591 (573 to 633) | 578 (556 to 605) | 566 (513 to 601) |

On BrowserStack, eight pairs per page on each phone, reversing order each
round. Each run reloaded the host, prefetched the main Wasm and data,
and appended a random custom section before compilation. The test opened
a data URL immediately when the engine was ready. Median wall ms from
start (range) except the height read and the time from ready until both
paint and load. The last column counts pairs with a lower grouped time.

| Device and checkpoint | next71 | Grouped | Wins |
| --- | --- | --- | ---: |
| Moto G71, ready | 2855 (2387 to 3443) | 2863 (2530 to 3306) | 9/16 |
| Cards, height read | 1353 (1135 to 2199) | 1313 (1064 to 1626) | 4/8 |
| Cards, first layout | 6664 (6075 to 8583) | 6203 (5553 to 7316) | 6/8 |
| Cards, first paint | 7314 (6771 to 9190) | 7070 (6276 to 7881) | 5/8 |
| Cards, load | 6834 (6272 to 8750) | 6448 (5748 to 7517) | 6/8 |
| Cards, from ready | 4410 (4229 to 5905) | 4248 (3644 to 4839) | 6/8 |
| Rows, height read | 1434 (1362 to 1542) | 1345 (1218 to 1404) | 8/8 |
| Rows, first layout | 6269 (5819 to 6798) | 6116 (5582 to 6468) | 5/8 |
| Rows, first paint | 6751 (6284 to 7253) | 6608 (6177 to 6932) | 5/8 |
| Rows, load | 6433 (5999 to 6968) | 6298 (5875 to 6652) | 5/8 |
| Rows, from ready | 3964 (3810 to 4216) | 3598 (3440 to 3648) | 8/8 |
| iPhone 15, ready | 842 (744 to 2931) | 942 (716 to 1232) | 6/16 |
| Cards, height read | 277 (236 to 1557) | 286 (218 to 618) | 6/8 |
| Cards, first layout | 1497 (1305 to 6284) | 1481 (1365 to 2643) | 3/8 |
| Cards, first paint | 1655 (1478 to 6945) | 1643 (1526 to 2796) | 3/8 |
| Cards, load | 1544 (1354 to 6336) | 1527 (1413 to 2685) | 3/8 |
| Cards, from ready | 760 (688 to 4014) | 754 (687 to 1564) | 6/8 |
| Rows, height read | 259 (229 to 277) | 254 (222 to 323) | 4/8 |
| Rows, first layout | 1376 (1256 to 1510) | 1587 (1184 to 1655) | 2/8 |
| Rows, first paint | 1469 (1363 to 1602) | 1689 (1277 to 1764) | 2/8 |
| Rows, load | 1405 (1288 to 1539) | 1616 (1212 to 1689) | 2/8 |
| Rows, from ready | 618 (581 to 661) | 679 (561 to 757) | 3/8 |

On the Moto the split saved 209 to 568 ms from ready to paint and load on
all eight pairs of rows. Ready itself was slower on four of them and faster
on four. Across the two fixtures the paired change in ready time was a median
54 ms earlier (424 earlier to 764 later). The first layout and paint of the
cards varied more. Including startup, first paint was earlier in five of
eight pairs on each page.

On iPhone the first start was the slowest in both variants. Repeating with
the opposite starting order gave 30 ms later to ready in the median pair
(137 earlier to 255 later), after 86 ms later (1699 earlier to 208 later).
Across the 32 pairs, the main module finished compiling at 320 (315 to
339) and 319 (301 to 328) ms. Ready came later with groups in 19 pairs.
First paint on the rows took 1471 (1299 to 1898) and 1685 (1277 to 1817) ms.

In eight more iPhone pairs per page a service worker cached `engine.js`
and chunks 17 and 18 before the clock started. The main module still had
fresh bytes. Ready came a median 37 ms later (289 earlier to 150 later).
First paint took 1272 (1190 to 1402) and 1272 (1174 to 1378) ms on the
cards, 1197 (1021 to 1376) and 1131 (1074 to 1361) on the rows. The gap
after ready on the rows shrank from 629 (553 to 774) against 684 (553 to 817)
to 400 (391 to 474) against 392 (387 to 414) ms. No clear win on iPhone.

On the iPhone the grouped engine ran the recursion fixture to 5000 levels
and 40 through C++, passed nested layout and remained responsive after the
stack cases. The style builder, deep recursion, nested layout and stack
tests passed in Chromium, Firefox and WebKit. WebKit used 512 KiB stacks.

The WebCore change leaves the JSC shell identical. Three runs of Octane
in that shell scored 3020 (2852 to 3294). A Vue table of 500 rows
created, edited, sorted and cleared five times after a warm pass took 919
(881 to 988) and 903 (887 to 1079) CPU ms in Chromium, four alternating pairs.
In seven alternating pairs of nine warm tasks, the geometric mean of the
ratios of median CPU times was 0.966. Style took 88.8 (74.4 to 106.6) and
89.3 (66.1 to 102.9) ms, layout 83.4 (65.9 to 108.0) and 87.2 (74.0 to
114.9) ms. The spread leaves small throughput changes unresolved.

## Open: performance (by value)

1. JavaScript of a page load. Chromium profiles before #1040 to #1042 (2026-12-28),
   percent of busy engine thread samples by nearest matching frame. The interpreter
   loop includes inline operations. Install includes V8 making the module and instance.
   Background compilation is outside this thread.

   | Load | Parse | Bytecode | Link | Loop | Property slow paths | Other slow paths | GC | JIT compile | Install |
   | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
   | github.com | 13.9 | 6.3 | 0.7 | 1.5 | 1.1 | 1.4 | 1.5 | 0 | 0 |
   | corriere.it | 13.6 | 5.8 | 1.4 | 3.9 | 3.8 | 6.6 | 2.3 | 0.5 | 0.3 |
   | ndtv.com | 10.3 | 5.9 | 2.0 | 7.2 | 4.2 | 8.0 | 5.0 | 0.8 | 0.7 |
   | msn.com | 22.2 | 12.6 | 3.0 | 9.9 | 3.4 | 8.8 | 2.7 | 2.6 | 0.7 |

   Call and scope paths each took under 1 % on every load. Single tokens ending an
   expression now take a shorter path in syntax checking and tree building (#1041).
   The JIT waits for a second fire on a fresh copy of hot code and counts calls from
   compiled code toward each fire per copy (#1040, #1042). The gain is clear for repeated
   `new Function` with the same bodies. Its effect on loads is unknown
   ([measurements](jit.md#measured)).

   [Slow paths during a load](jit.md#slow-paths-during-a-load) gives the counts
   by site and tier on next75. Named reads took 0.45 to 2.13 % of the busy thread
   after separating getters and layout, function entry 0.06 to 1.53 %. The
   C loop now handles common non-boolean branch conditions inline (#1231)
   and skips JIT lookups for blocks in empty buckets (#1232). Both saved CPU
   on fixed work. On 20min six of eight replays used less CPU through load
   (median -6.8 %, range -22 to +15 %). The amount of script work varied.
   Caching prototype reads on their first hit gave no clear saving (#1233).

   Bytecode reuse (2026-12-28, Chromium, next61). The former disk cache (#135,
   #139, #212 to #215) included lazy functions. `updateCache` kept call and
   construct blocks of known functions until the write 5 s after load. Encoding
   a parent picked up nested blocks still present then. Losing a provider in GC
   dropped its pending updates. At first use a hit decoded the function. A miss
   still parsed it, without the boundaries left by a normal syntax check.

   Replayed Commerzbank, IKEA, Stripe, Tagesschau and Trivago. After warm-up a
   fresh engine loaded the first page and then a different page of the same site
   (private customers, rooms, pricing, national news and the app respectively).
   The disk prototype saved surviving programs and modules from 4096 characters,
   including inline scripts and compiled functions. It read a site's entries from
   the Cache API during navigation, verifying SHA-256 and JSC's full source key.
   The browser context stayed open, so this did not measure cold disk reads.
   The second page already had the entries in memory. The alternative kept
   weak references to live bytecode during navigation (#1152).

   Server engine thread CPU from navigation, percent change against next61,
   median and range of site medians, two pairs per site in opposite orders.
   Idle meant under 25 ms of CPU in 500 ms, checked from 1 s after load, with
   a 10 s cutoff. Counts include both arms. Throttling paused the renderer for
   5 ms every 10 ms and doubled the sampling interval and cutoff.

   | Cache | Visit | To load | To idle or cutoff | Reached idle |
   | --- | --- | ---: | ---: | ---: |
   | Disk | Fresh engine | -9.7 (-37 to +98) | -11.5 (-27 to -7) | 4/20 |
   | Disk | Fresh engine, throttled | -10.2 (-55 to +40) | -5.6 (-13 to +15) | 3/20 |
   | Disk | Second page | -30.3 (-46 to +49) | -22.2 (-30 to +27) | 15/20 |
   | Disk | Second page, throttled | -11.0 (-35 to +37) | -4.4 (-20 to +1) | 12/20 |
   | Weak | First visit | +0.8 (-2 to +31) | -3.8 (-9 to +2) | 3/20 |
   | Weak | First visit, throttled | +13.2 (-57 to +153) | -3.4 (-9 to +16) | 3/20 |
   | Weak | Second page | -34.5 (-52 to +211) | -11.1 (-38 to -7) | 16/20 |
   | Weak | Second page, throttled | -11.3 (-49 to +18) | -12.3 (-30 to +19) | 12/20 |

   Disk saved CPU to load in only 4 of 10 fresh engines, 5 of 10 throttled.
   A throttled check on a second machine gave -3.3 % to load (-11 to +38) and
   -1.6 % to cutoff (-8 to +7). None reached idle. One pair was repeated after
   a host start timeout. An earlier server run including Unsplash, cutoff 5 s,
   gave -4.0 % (-27 to +122) and -4.5 % (-20 to +31), 2 of 24 reaching idle.
   No reliable 5 % saving across engine starts (#1151).

   Those 12 repeats decoded 3057 to 10885 functions and generated 36 to 3123.
   By wall clock on the server, reading and checking 14 to 24 MB took 92 to
   212 ms, copying 6 to 34 ms, decoding the top level 29 to 487 ms and making
   keys 0.1 to 2.3 ms (JSC already hashes the source). Encoding took 77 to 371 ms
   and checksumming and writing entries one at a time 153 to 8428 ms. Locally
   on the five sites, decoding functions took 81 to 233 ms. JSC generated 36 to
   573 functions, 1 to 113 for cached executables. Saving only the top level
   before execution gave 2000 to 9660 and 69 to 3071 respectively.

   JSC already shares code within a VM. Skipping its cache clear at navigation
   and memory release gave 2 to 51 second page hits but kept old code alive
   (#475). CPU changed by -25 % to load (-76 to +150) and -25 % to idle or
   cutoff (-36 to +16), throttled -12 % (-41 to +54) and -4 % (-27 to +5).
   Even with no VM hits on the first page the unthrottled differences were
   -6.6 % (-22 to +55) and -8.5 % (-24 to +2).

   Weak references gave 2 to 30 second page hits in a local check. On the
   server 10 of 10 second pages saved CPU to idle or cutoff, 8 of 10 throttled.
   Unthrottled, Commerzbank took more CPU to load (316 to 555 and 300 to
   1340 ms) but 8 and 6 % less to cutoff. First visits were noisy. With
   throttling 7 of 10 saved CPU to load (median of all pairs -4.9 %). On
   Trivago alone the two changes were -74 and +379 %. A repeat on the second
   machine gave +0.1 % to load (-50 to +24), also +0.1 % before repeating
   one pair after a post-load probe timed out. The JS heap after full GC stayed
   at 4 MB after leaving six more pages in Chromium and Firefox
   (`memory-release-test.mjs`).

   First visits, local Chromium. JSC already keeps function boundaries and captures
   so parsing an outer function again can skip inner ones. Disabling that shortcut
   raised elapsed time parsing on first call in five of six pairs (median +75 %,
   -53 to +195 % on Tagesschau, Unsplash and Commerzbank). Building syntax trees
   for nested bodies in the first parser arena added a median 81 % to top-level
   compilation (0 to 163 %). The experiment still reparsed on first call.
   Keeping the boundaries across full GCs retained the source providers. CPU to
   load changed by -5 % (-54 to +20 % over 18 pairs on Tagesschau, Unsplash and
   IKEA). Two unchanged runs in the same rotation differed by -8 % (-56 to +63 %).

   Eager compilation depends on guessing which functions run. Four scripts with
   900 immediately called functions each took 126 ms of engine CPU, 118 ms eager
   (14 runs, 89 to 140 and 71 to 299). With only 90 of 900 parenthesized functions
   called, 35 to 99 ms (25 to 53 and 66 to 117). For numbered webpack-style
   factories, 131 to 109 ms if all ran (83 to 142 and 63 to 126), 36 to 100 ms
   if 90 ran (27 to 46 and 61 to 122). On the same three sites, CPU to load
   changed by -1 % for parenthesized or immediately called functions (-46 to +37 %)
   and -5 % for factories (-35 to +10 %) over 12 pairs each. With 90 calls, building
   all 900 factory bodies up front took top-level compilation from 24 to 33 ms
   (16 to 38 and 25 to 56 ms elapsed for four scripts). Even reusing the trees
   for free could save only the 4.5 ms spent parsing on call (3 to 11 ms).

   Earlier, flat (2026-11-01, weather.com, 13 to 21 s of the engine thread):
   parse and bytecode 1.5 to 1.9 s (8 to 11 %), JS runtime about 2 s, interpreter slow paths 1.2
   to 1.5 s, interpreter 0.9 s, compiled code 0.9 s, no function above 0.2 s. A persistent
   bytecode cache hit but brought no measurable gain (#215). The JIT (#322, #324,
   [jit.md](jit.md)) runs Octane 2x faster in Chromium and 3 to 7x on an iPhone, the TypeScript
   compiler 17 %; page loads gain nothing (their code runs once, #327). Compiled code calling
   functions not compiled yet goes through JSC's generic call with a VM entry each time.
   20min.ch (2026-11-03, profiled with consent): forced flex/grid layout from scripts 21 %,
   regexps 15 % (now in the host's RegExp when expensive, #348), 75 % of the JS in the
   interpreter, ads about 38 % (no ad blocker: owner decision 2026-11-03). Tapping an article
   there (a `pushState` route change of React) keeps the engine thread busy for about 10 s
   locally (2026-11-04; Pixel 9 about 13 s, iPhone 16 4 to 5 s): the URL changes after 1.5 to 2 s,
   the article shows after 9 to 11 s, in tasks of up to 2 s. Profile: lazy compiling of functions
   10 %, regexps 10 %, forced layout 17 %, the rest JS in the interpreter and the JIT. Expensive
   regexps were measured in the interpreter again after every GC or memory release, now their
   decision stays (#362). The memory releases above 192 MB deleted all compiled JS of the page,
   on 20min 8 to 10 times in the first 2.5 minutes (up to 5 within 10 s after the consent), and
   the page parsed, built and compiled it again; they now keep it until memory is short (#441).
   2026-11-06, local, 4 runs each: the new title after 9.3 to 11.3 s instead of 11.2 to 12.4 s
   (the URL after 1.0 to 2.2 instead of 2.1 to 3.3 s), back after 7.5 to 11.9 instead of 8.4 to
   18.3 s. Plain Chromium on the same machine: the title after 0.8 s, the article within 1 to 2 s,
   back after 2 s; 20min shows no pressed state there either. The rest of the gap is JS (the
   interpreter and its slow paths 24 %, compiled code 8 %, built-ins 7 %, parse and bytecode 6 %)
   and style and layout (22 %) of React, ads and analytics. Even with no input the page keeps the
   engine thread busy a third to half of the time in entries of 0.2 to 1.4 s (idle callbacks,
   intersection observers, timers of ads), so a tap often waits behind one. What is left of the
   input latency are single long entries (a script, a microtask checkpoint, the load event with
   its forced layouts); yield points between deferred and async scripts would split some.
   20min.ch again (2026-11-14; the report: on a Moto G71 the first tap on an article seemed lost
   and the article came about 24 s after the second): the click reaches the link within 0.1 s and
   the site's handlers take it; the URL changes only once the route's data is there, so the time
   is the page's JS. The JIT made it longer: it compiled large functions after a few thousand loop
   iterations, 789 functions into 12.1 MB of WASM in the first 50 s, and V8's compile of them on
   the engine thread cost more than the compiled code saved. With warm-up by size (#566) 295
   functions into 1.5 MB; the click handlers take 214 to 309 ms instead of 284 to 357 and the
   route's data fetch starts 0.91 to 1.03 s after the click instead of 1.11 to 1.21 s (local, 4
   runs each; plain Chromium 0.21 s, the fetch at once), Speedometer's React and Next.js suites
   score 1.42 instead of 0.99 (medians). Without the JIT the tap is still 10 to 20 % faster
   (compiled code calling functions not compiled, phase 4 of [jit.md](jit.md)), open; blick.ch
   and the heavy loads below were not measured again.
   20min.ch on 2026-11-18 (the report: on a Moto G71 the first tap seemed lost, Back showed the
   article for 18 s and then the list at its top): the click reached the link within 0.1 to 1.8 s
   on the device too, the URL changes once the route's data and JS ran (locally 1.3 to 1.8 s,
   there 20 s and more), so the tap is page JS as above. The list's position is the site's own:
   it notes `scrollY` at each route change and scrolls back 100 ms after the route of a Back
   rendered. On Back the site renders the list in the `popstate` task (React, locally 4.7 to
   5.1 s, Chromium about 3.5 s), then every image of the list fires its load event and Swiper's
   listener lays the page out (about 15000 `getComputedStyle` calls, Chromium as many); WebKit
   dispatched these events in one task of 12 to 13 s, the list painted and the site's scroll ran
   only after it. Now they go out in passes of at most 16 ms (#614): locally (phone emulation, 3
   interleaved runs each) the list is back at its position after 8.6 to 9.0 s instead of 20.0 to
   21.0 s, the longest step after Back 4.7 to 5.1 s instead of 12.3 to 12.6 s (Chromium restores
   after about 4 s). Still open, the cost of each of Swiper's updates: in the profiled task of the
   load events (21.5 s) the computed style reads took 13.3 s, style 7.3 s, layout 8.3 s with 4 s
   of layer positions, and 1.4 s went to the media queries of images with `sizes` or `<picture>`,
   which WebKit evaluates again at every layout (`Document::updateElementsAffectedByMediaQueries`),
   also for removed images that are still alive.
   Regexps on 20min.ch (2026-11-20): the Yarr interpreter took 7 to 12 % of the engine thread
   while an article opened and 4 to 5 % on Back, mostly cookie regexps that stayed in it because
   the engine's clock counted whole milliseconds; now below 1 % (#631, the host's RegExp 2.5 to
   3.5 %). The tap is not measurably faster for it, locally or at a fourth of the CPU (runs vary
   by 25 %); what is left of it is the page's JS, style and layout as above.
   Route changes at a fourth of the CPU (2026-11-20, local, phone emulation, the renderer slowed
   by cgroup; the report: 20min.ch's Back on a Moto G71 in a step of 12.7 s): when 20min.ch has the
   list in its cache, React renders the whole route in the `popstate` listener (its eager
   transitions for `popstate`, one task in Chrome too, nothing to yield between), 21.5 to 22.2 s
   in 3 of 9 runs; the other runs suspend and render in slices, the list after 30 to 37 s without
   a step over 2 s. That task is 80 % JS without the JIT (the interpreter's dispatch 51 %, the
   runtime 17.5 % with `JSON.parse` 5.7 %, slow paths 10 %), style, layout and computed style
   reads 12 %. blick.ch: the article in the DOM 13 to 41 s after the tap with steps of 5 to 8 s,
   the home page 32 to 66 s after Back with steps of 12 to 16 s (5 runs), JS parse and bytecode
   12 % of the tap; nzz.ch: the article after 42 to 59 s (the URL after 25 to 31 s), Back 18 to
   19 s with a step of 12 s (2 runs); the WASM memory peaked at 443 to 542 MB on blick and nzz, 765
   to 904 MB on 20min. Most of this code runs interpreted because it runs once per route: nine of
   ten interpreted calls on 20min.ch's Back went to functions still warming up, and a shorter
   warm-up made React code slower ([jit.md](jit.md#measured)); the warm-up's bookkeeping itself
   read the host's clock at every fire and went through its whole map at every fire with more than
   4096 warm functions (#632). Keeping unused bytecode (`JSC_useUnlinkedCodeBlockJettisoning=false`)
   changed blick.ch within the noise (3 runs each). The criterion (blick.ch's article within 6 s of
   the tap and its home page within 6 s of Back, 20min.ch's Back under 8 s with no step over 3 s,
   nzz.ch's article within 7 s on the Moto, the longest step halved at a fourth of the CPU) is not
   reached: it needs faster compiled code (phase 4 of [jit.md](jit.md)).
   Again on 2026-11-23 (#648, the same setup, 6 interleaved runs each against the engine before):
   parse and bytecode are 11.7 to 12.9 % of blick.ch's tap and Back, 7.7 to 8.7 % of the engine
   thread for scripts the page loads then (comment widgets, ads, tracking) and 2.9 to 3.5 % for
   functions at their first call; it is code the page runs for the first time, not bytecode
   thrown away: 89 % of the code blocks compiled during Back had not run on the page before, the
   others took 130 and 206 ms of 2.4 and 3.2 s of compiles (2 runs), so there is nothing to keep
   across Back. The interpreter's property reads keep a second shape now (patch 0179, two shapes
   at one read 3.3 times faster interpreted), but the routes are not measurably faster: blick.ch's
   article 17.6 to 32.5 s after the tap (median 24.4) against 17.6 to 43.3 s (21.1), its home
   page 6.6 to 42.7 s after Back (36.5) against 9.5 to 39.3 s (24.1), 20min.ch's Back 23.0 to
   48.5 s (43.8) against 24.9 to 48.2 s (36.3) with a longest step of 21.2 to 33.0 s against
   22.9 to 34.1 s, the first touch during blick.ch's load answered after 13.1 to 17.5 s against
   13.2 to 15.6 s. 20min.ch renders the list on Back either in its `popstate` listener, inside
   the host's navigation step, where no input gets in for 22 to 33 s (1 to 8 of 102 to 157
   touches answered; one task in Chrome too), or in a later task, often inside the nested event
   loop of an ad frame's script paused for the user (from a priority task that ran that frame's
   parser blocking script from the HTTP cache), where input gets in between the page's tasks (58
   to 185 of 157 to 215 answered); both in either engine. The step log counted that nested task
   twice (a priority task of 24.9 to 34.1 s around the page's task of 19.9 to 26.9 s); the outer
   step's line now has its own time and names the nested event loop's apart. The criterion
   (blick.ch's article within 15 s of the tap, its home page within 20 s of Back, 20min.ch's
   Back within 40 s without a task over 20 s, the first touch during blick.ch's load under 8 s;
   on a Moto G71 20min.ch's Back under 15 s and nzz.ch's article within 7 s) is not reached; the
   Moto was not measured again. What the routes spend is the interpreter's dispatch (13 to 15 %),
   its entry `slow_path_enter` (3 %), compiled code, the runtime and the parse above. Again on
   2026-11-25 (#656, the same setup, 10 and 6 interleaved runs each against the engine before):
   Back's task ran 59 % under compiled code, which spent a third of the task in C++ (calls of
   functions not compiled yet with their lazy parse and bytecode, the module's call function,
   reads by name that missed at sites of many shapes, `===` and `!==` of two tags, object
   literals, `in`) and 7 % in `JSON.parse` of the same 27 KB config, which 20min.ch parses about
   1300 times; blick.ch's first touch is React's synchronous hydration, 64 % interpreted. Reads by
   name at sites of many shapes now go through the megamorphic cache and strict equality of two
   tags and atoms needs no C++ (a React render in the jsc shell 4 to 6 % faster, its update 15 %),
   but the sites did not move beyond their spread: 20min.ch's longest step of Back median 22.7
   against 23.2 s, of its load 12.7 against 11.7 s, blick.ch's longest step of the load 13.3
   against 13.0 s (it answers the first touch after 2.2 to 14.4 s, median 2.9, depending on when
   the touch comes). The criterion (20min.ch's Back without a step over 17 s and the first touch
   during the load answered within 10 s at a fourth of the CPU, 20min.ch's Back under 10 s on a
   Moto G71, hCaptcha's challenge within 7 s of the tap there) is not reached; the Moto and the
   other sites with the same costs (coursera, duolingo, netflix, spotify, nzz.ch) were not
   measured again: the remaining cost is spread over the interpreter's dispatch, the call of
   compiled code (about 25 ns against 1 ns in V8), lazy parsing, the runtime and layout, none of
   them more than 7 %, so it needs a faster call convention or tier for compiled code, not a
   single fast path. Which of the two ways 20min.ch's Back takes is decided by its CDN and the
   order of the runs, not by the engine (2026-12-06, 18 alternated runs at a fourth of the CPU:
   the engine of the JIT's round 5 and the one of round 4's start, the JIT on and off, both demo
   builds, which differ only in their `engine/` link, a fresh profile per run). Next.js
   prefetches the home page's data (`/_next/data/<build>/de.json`) during the load with
   `x-middleware-prefetch`, which the origin answers with `{}` and `x-middleware-skip`; Next drops
   that on Back, fetches the data again and renders the list in later tasks (content after 31 to
   46 s). But CloudFront keeps a full answer (`s-maxage=60`, served stale for up to about 30 s
   more) under a key without that header, so a prefetch within about 90 to 110 s of an earlier
   full fetch, here the previous run's Back, gets the whole list: Next renders it in the
   `popstate` listener in one step (content after 19 to 25 s). The runs alternated strictly
   (fast way 72 to 110 s after the previous run's Back, slow way 205 to 281 s), each engine took
   both (4 and 5 of 9 the fast one), and per way round 5's engine was not slower: 20.3 against
   23.9 s and 32.0 against 34.5 s (medians with the JIT, 3 runs each). The earlier 35 against
   20 s, and the first run of each pair being slower in the series of #683, compared the slow way
   with the fast way. Route A/Bs on 20min.ch therefore log the way of every run (whether Next's
   data cache holds the full `de.json` before Back), compare medians per way, and use one demo
   build and a fresh profile per run. `JSON.parse` of 20min.ch's config comes from a template of
   its first result since #696: 270 instead of 2094 ms of the longest Back step (medians of 3
   profiled runs at a fourth of the CPU); without profiler the longest step 13.6 instead of
   15.5 s on the slow CDN way and 14.8 instead of 16.4 s on the fast one (medians); a second
   parse of a substring ended the engine in 2 of 14 runs until #700. A run takes
   the fast way right after a run that took the slow way, so strictly alternated builds each
   take only one way; A/Bs order them A A B B. The style and layout that script forces in that
   step (about 3.2 s with the profiler) are the restyle after Swiper's class changes and
   19 layouts of the whole view; a targeted restyle for route styles whose media changed or that
   moved cut them by 4 % and was not taken (#698; the debug log counts them per step with
   `BL_FORCED_UPDATES=1`). A touch's
   move does not update `:hover` (its hit test is read-only); its press and release do. On edition.cnn.com
   (2026-11-21, local, phone emulation at a fourth of the CPU, a touch probe 4 times a second
   during the load, CPU profiles of 3 interleaved runs each) rules like
   `.container_streaming-carousel__item:is(:hover, :active) .image img` gave the pseudo-class a
   universal key, so every change of the chain traversed the whole document from its top:
   `Document::updateHoverActiveState` took a median of 19 to 20 ms, 8.3 to 10.8 s in all. Patch
   0174 (#641) keys it on the compound around the `:is()`: now 0 to 1 ms, 0.37 to 0.44 s in all;
   `WebView::touchEvent` a median of 21 to 27 ms instead of 50 to 61 ms. A touch probe (a
   press and its cancel) hit tested two to four times, each bringing the loading page's style and
   layout forward: the check for a paused frame, the `touch-action` at the point, and for the
   cancel, release or move the target of its pointer event, after `:active` had changed (style,
   then a compositing update of the whole page). Now only a finger that goes down hit tests (#649,
   patch 0180): its later pointer events go to its pointerdown target, which captures the pointer
   like in Chrome, and the paused frame check of a touch looks at the documents its fingers went
   down in. 2026-11-23 (same setup, 3 interleaved runs each, against the build before): with CPU
   profile, style and layout brought forward by touches 3.0 to 5.5 s per load against 3.3 to 9.0 s
   (`handleTouchEvent` none instead of 1.6 to 2.1 s), `WebView::touchEvent` a median of 10 to 12 ms
   against 18 to 19 ms; without profile the load event after 43.3 to 47.7 s against 44.1 to 46.8 s
   (medians 44.1 and 45.1 s) and the probes answered after a median of 419 to 576 ms against 564
   to 656 ms (p90 2.2 to 2.6 s against 2.7 to 3.7 s). nzz.ch's tap phase (2 runs each): style and
   layout forced by probes 0.3 and 2.4 s (one press 1.4 s) against 0.9 and 0.5 s, hit tests 2.0
   and 4.9 s against 4.3 and 3.9 s. Open: a press still brings the page's pending style and layout
   forward, since its touchstart needs an up-to-date hit test (Chrome's too; the work then misses
   from the next frame), and it hit tests twice on that layout (`touch-action` with the paused
   frame check, then the touchstart's own; about 3 ms each on nzz.ch at a fourth of the CPU). The
   criterion (all touch work of a load under 3 s, the load under 50 s with profile) is not
   reached: what is left is the page's work that a press needs.
   blick.ch (Next.js, 2026-11-09, local, 412x860; the report: 25 to 30 s on a Moto G71): after a
   tap the new route is in the DOM after 7 to 8 s (plain Chromium 3.5 to 6.6 s with the data
   fetch), Back shows the home page after 5 to 7.5 s (Chromium under 1 s). The page got few frames
   meanwhile: a pass of the engine's local tasks ran a pile of RunLoop pumps back to back (#477);
   now 77 to 105 frames in 12 s instead of 27 to 56 and the new route on screen 0.8 to 1.1 s after
   it is in the DOM instead of 1.3 to 2.3 s. What is left is page work: React rendering the
   route, ads and analytics in the interpreter and the JIT, forced layout (a quarter), a single
   task of about 0.9 s that commits the route, and on Back in some runs a canvas ad on the
   article whose animation frames (2D `drawImage` with rotation on the CPU, about 30 ms each)
   took 57 to 61 % of the engine thread while the home page rendered. Like Chrome the demo shows
   no progress for a same-document navigation (`pushState`). 2026-11-12 (the report: a Moto G71
   showed the article after 13.5 s and the home page 14 to 16 s after Back, in tasks of up to 3.9
   and 6.6 s): from the tap to the article's title in the DOM Chromium's renderer is busy 0.75 s
   (blick's route 0.2 s, viafoura 0.17 s, style and layout 0.15 s), here 6 to 7 s. blick's
   styled-components insert about 300 rules with `insertRule()` on a tap, and every one that a
   style update met restyled the whole document and laid it out again: 105 to 135 ms per rule on
   the home page (Chromium 1.3 ms). WebKit invalidated all style for any change of an active
   sheet, and each new style resolver made the faces of all `@font-face` rules anew, whose fonts
   then counted as loaded again and restyled and laid out everything once more. Now such a rule
   restyles only the elements it may match and unchanged rules keep their faces (#530): 10 to 16
   ms per rule. During the tap style, layout and resolver builds took 18.5 % of the engine thread
   instead of 24 %; the title came after 6.5 to 7.9 s (median 6.9) instead of 6.8 to 8.7 s
   (median 7.1), Back 5.5 to 7.6 s instead of 6.9 to 9.3 s (5 runs each, noisy). What was left of
   them was building the resolver for every update with new rules (6 % of the engine thread
   during the tap) and the JS of the route, comments and ads, about 8 to 10 times Chromium's.
   2026-11-18 (the report: a Moto G71 showed a tapped article after 16 to 32 s and the home page
   7 to 15 s after Back, in steps of up to 4.4 s; checked again 9 to 12 s and 15 s with steps of
   2.8 and 3.0 s, native Chrome on the same phone 2 s and 1 s): the tap inserts about 300 rules
   into styled-components' sheet and each of about 150 style updates between them (layout reads
   of the page) built the rule set of all sheets anew and freed the old one, 20 % of the engine
   thread. Such rules now go into the rule set the resolver has (#611, patch 0158): 17 rule sets
   built during the tap instead of 156, 0.14 instead of 2.2 s of the profiled thread; the article's
   title is in the DOM after 2.4 to 4.6 s (median 2.6) instead of 5.8 to 6.2 s (median 6.2), with
   the same page on screen (local, Chromium host, 412x860 with touch, 3 interleaved runs each).
   Back is unchanged (2.6 to 4.0 s against 2.8 to 3.3 s): 85 % of its engine thread is the JS of
   the home page's route in the interpreter and compiled code, so it waits for the speed of JS
   (above). Not checked on the Moto again (the public demo is offline).
   blick.ch's first load (2026-11-11; the report: a task of 12.6 s on a Moto G71 after the load,
   the bar and flings without answer meanwhile): that task is React's hydration, one task in Chrome
   too (0.4 to 0.85 s on this machine), here 3.5 to 8 s. Its render ran without GC and with a
   walk over all CodeBlocks at many trap checks (#516): now the WASM memory after it is 368
   instead of 442 MB, its length is unchanged within the noise. Without the JIT it takes 2.5 to
   2.8 s instead of 3.3 to 3.6 s: in such cold code the calls between compiled and interpreted
   functions cost more than compiled code saves ([jit.md](jit.md#measured)), open.
   nzz.ch (React Router, 2026-11-14, local, Chromium host, 412x860 with touch; the report: a Moto
   G71 showed a tapped article after 10 to 16 s, with steps of 2.1 and 3.4 s, and the old article
   about 10 s after Back): from the tap to the article's title in the DOM 2.9 to 4.8 s (median 3.3
   s, 7 runs, load 4 to 8), plain Chromium 0.54 s without a long task. Its `__manifest` and `.data`
   fetches are done 0.1 to 1 s after the tap and the URL changes then; Chrome shows no progress for
   such a `pushState` navigation either. The rest is the engine thread, in the CPU profile (3 runs)
   JS 70 to 75 % (React's scheduler tasks half of it, the calls between compiled and interpreted
   code 6 to 7 %, regexps 3 %), timers of ads and analytics 15 % and rendering updates 15 to 18 %:
   style, layout and the intersection observers, which computed every target in every frame also
   when nothing had moved, 4.4 to 6.4 % of the engine thread. They now compute only after a style
   update, a layout or a scroll (#554): 0.6 to 3.2 %. The time to the title moves within the noise;
   without the JIT it is 3.3 to 4.2 s. Back was not measured apart, it is the same kind of route
   change. What is left is the speed of JS (above, [jit.md](jit.md)).
   nzz.ch at a fourth of the CPU (2026-11-21, local, phone emulation; the report: `clientWidth`
   reads during a tap took 8.7 s over 11 calls, single forced style updates up to 2.3 s): nzz.ch
   is styled with Tailwind, whose `*, ::before, ::after` declare 51 custom properties, and has 820
   more on the root. Counted per forced update (an instrumented build), most restyled the whole
   document (3800 elements) for four reasons: every element also resolved a style for its
   `::before` and `::after` (7500 more styles with their custom properties, no box), the route
   change removed sheets of a video player (each a restyle of all), the root's next change found
   new fonts for its `rem` units (a new style resolver changed the font selector's version), and
   every SVG `<text>` emptied the font cascade cache (all fonts new, every restyled element's
   subtree restyled again and all text measured anew). Patch 0173 (#640) removes the four: the
   time to the article on screen 29.1 to 33.8 s (median 29.3) instead of 48.0 to 58.0 s (median
   48.4), the longest step 3.1 to 3.8 instead of 4.6 to 5.1 s, Back 16.8 to 19.8 s (median 18.0)
   instead of 18.7 to 19.5 s (3 interleaved runs each); in the tap's CPU profile `clientWidth`
   1.4 instead of 8.4 s, style resolution 5.1 instead of 23.5 s, the interpreter unchanged at 56
   s. The computed styles of the article equal a fresh style (3384 values). Not reached of the
   criterion (article within 25 s, Back under 18 s, no forced update over 0.5 s, Moto G71 not
   checked without a deploy): what is left is JS, a custom property the page sets on the root
   (`--safe-zone-block-end`, every element restyled, 0.73 s at a fourth of the CPU; skipping
   styles that use no custom property would need a new style flag) and the 3300 new elements of
   the home page on Back (1.1 s). The UTF-16 lexer in the profile (1.2 s) parses a bundle with
   characters beyond Latin-1, every function once ahead and once at its first call, like JSC
   does everywhere.
   Long single tasks of a page become many times longer here, so they block all views (the
   script watchdog stops only those that keep input or a call waiting, #146, #501). The script
   of a cross-site frame (an anti-bot challenge in a frame, Turnstile on srf.ch) pauses while the
   user works in its page, like an out-of-process frame in Chrome (#589): on srf.ch (2026-11-16,
   local, a key every 1.5 s for 90 s, 4 runs) the longest key waited 9.5 to 21.9 s before, with
   `unresponsive` in 2 runs, now at most 51 ms. Only a long script pauses, one that has run for
   100 ms (#602): a frame with a little script per animation frame (a map, a player's controls)
   was frozen while the user typed next to it and 1 s after, now it keeps running (2026-11-17,
   66 keys in 10 s: 0 ticks before, 33 per second now like idle). While input keeps coming a
   paused frame runs a slice of 100 ms after every 500 ms (#628): a touch every 250 ms through
   edition.cnn.com's load (2026-11-19, local, 1x) kept its Stripe frame paused for 69 to 78 s and
   the load event away in 3 of 4 runs; now the longest pause is 0.7 to 0.9 s and the load event
   comes after 18 to 20 s (14.6 to 21.6 s without touches). That still left the frame a sixth of
   the engine thread under a tap every second: Cloudflare's Turnstile at a fourth of the CPU never
   showed its checkbox then. Since #694 a pause ends once the input is answered and shown and a
   slice as long follows: the checkbox comes after 68 to 80 s with a touch every second (3 of 3
   runs, 73 to 89 s without input), touches answered in 13 to 16 ms (median), at most 1.07 s. Work
   that came for a paused frame was dropped (its load events, `pagehide`, a `srcdoc` that ran its
   script) or delivered into it; since #701 it waits for the frame, since #706 also the delivery
   of its mutation observers. With a touch every second
   Turnstile still gets its token in only 2 of 4 runs (2026-12-09, emulated phone at a fourth of
   the CPU, 174 and 222 s against a median of 129 s without input), every run logs 300031: the
   widget's script in the page counts ticks of a 900 ms timer and gives up when the frame's heavy
   phase lasts more than 50 of them. Without input the frame's long tasks keep that timer from
   ticking; with the page running during the pauses it ticks in real time like beside an
   out-of-process frame in Chrome, and that phase (7 to 84 s here) has to fit into about 45 s.
   Friendly Captcha's playground
   (developer.friendlycaptcha.com, emulated phone at a fourth of the CPU) gives its token in 5 of
   5 runs, 13 to 17 s after a tap on the widget, but its agent frame logs "Root signals request
   timed out" once at its start in every run, also before #628 and without any input: it waits
   300 ms for the page's answer, which got the request only when the engine thread was through
   with the page's own work (a rendering update of 980 ms right before in one run); plain
   Chromium logs it in none of 3 runs. The
   agent asks again and goes on. Input into the frame itself, the script of a
   challenge page that is the top-level document (canva.com's "Just a moment...") and a debug
   `eval` still wait for the script. Cloudflare Turnstile on kaufland.de (local, Chromium host):
   every challenge brings a VM obfuscated anew (other function names and sizes each run), so its
   work differs from run to run. It blocks the engine thread in single entries of several seconds:
   on 2026-11-05 up to 30 s, which the watchdog terminated, the widget staying at "Verifying". On
   2026-11-08 the challenge's first phase (until its `pat` request) took 8.5 to 60 s, median 18 s,
   before (16 runs) and 9.6 to 17.6 s, median 12 s, with the changes below (7 runs); the longest
   entry within a minute 6.5 to 36.7 s (1 run above 30 s) against 7.7 to 22.7 s, a median of 10
   to 11 s in both, as later phases do more. Plain Chromium with a desktop user agent on the same
   machine: the challenge's renderer is busy 3.2 s, its longest tasks take 0.8, 0.55 and 0.34 s.
   Sampling the JS stacks at the watchdog's trap checks
   (2026-11-08) showed that after the first full GC (a memory release about 29 s in) every hot
   function of the challenge ran interpreted to the end, 73 % of the samples: a compile stopped
   the tier-up counter that all CodeBlocks of a code share, and the GC throws away CodeBlocks
   after 5 s (#455); now 9 % interpreted. Its handler calls through `f["call"](a, b)` (29 % of the
   samples of one phase) and bound functions call their target directly (#456), loops entered
   once get V8's optimized code (#457), jumps forward and dense switches branch directly (#458).
   What is left is compiled code, half of the engine thread: the VM's functions of 40 to 90 KB of
   bytecode became about 1 MB of WASM each, which V8 runs in Liftoff for seconds before its
   optimized code is ready (phase 4 of [jit.md](jit.md)); then `get_by_val` with string keys 7 %,
   array literals 4.5 %. Such a module ran little faster than the interpreter (`BL_JIT=0` was no
   slower): its code did not fit the processor's instruction caches, and the warm-up of the VM's
   large functions started again at every GC; both changed with #630 (below). Its garbage no longer stays (#448), but while the challenge runs
   malloc's use still rises by about 3 MB/s with a JS heap of about 25 MB (2026-11-07, not
   found yet). OpenStreetMap's sign-up (2026-11-11, local, Chromium host, load 3 to 10): the
   widget shows its checkbox after 45 to 75 s (plain Chromium within 30 s, its challenge frame
   busy about 3.5 s in all, longest task 0.95 s); the challenge's longest entries take 9 to 23 s,
   up to 40 s at a load of 28. The engine thread was busy 56 of 70 s: compiled code itself 41 %,
   `get_by_val` 6 % (with the DOM getters of the window it reads), `new_array` 3 %,
   `put_by_val` and `===` of strings 2 % each; the slow path of `if` and `!` on strings and
   doubles (1.5 %) is gone, compiled code decides them inline now (#502). Under load such an
   entry passed the limit of 30 s and its termination left the widget at "Verifying...
   Stuck?"; the watchdog now stops a script only once input or a call waited its limit for it
   (#501), and the demo's "Wait" gives it the limit again. (brunhild.challenges.cloudflare.com has only IPv6 addresses, which this
   machine lacks; plain Chromium fails it too and still shows the checkbox.) Turnstile's token
   (2026-11-19, #626): compiled `Function.prototype.call` and `apply` kept their frame at their
   tail call, so the challenge frame's `complete` message came with the wrong `source` and the
   widget ignored it (0 tokens in 13 runs with the JIT). Now peet.ws's managed, non-interactive
   and invisible widgets give their token and the interstitials of scrapingcourse.com and
   nopecha.com go on after a click (local, Chromium host, load 7 to 10: the managed widget's
   checkbox after 58 s against 85 s without the JIT, the token 4.6 s after the click; the token
   of the non-interactive one after 84 s, of the invisible one after 166 s; scrapingcourse 8.6 s
   and nopecha 6.6 s after the click; on a Pixel 9 with the build served through the tunnel the
   token 4 s and scrapingcourse 7 s after the tap). The time until the checkbox is the speed of
   JS above. peet.ws's managed widget on 2026-11-19 (#630, local, Chromium host, 5 interleaved
   runs each): from the widget's `init` to its checkbox (`interactiveBegin`) 31.5 to
   44.2 s (median 40.1) instead of 40.8 to 72.5 s (median 54.0), the longest RunLoop step 9.7 to
   17.3 s instead of 12.9 to 26.3 s; on a Firefox host 43 to 52 s instead of 44 to 68 s (3 runs
   each), no `widgetStale` before the checkbox in any run (it comes 120 s after `init` without a
   click, the widget's own timeout). Plain Chromium: 4.6 s. The challenge's first phase ends with
   its `pat` request, which carries the challenge's start: sent more than about 20 s after the
   `fo` request it gets 400 instead of 401 (2 of 8 runs with #630, 1 of 13 before; the widget
   goes on to its checkbox). The VM's main function of 45 to 66 KB of bytecode is now about 0.6
   MB of WASM instead of 1.6 MB, the engine thread runs 0.77 instead of 0.58 instructions per
   cycle in it (the interpreter 1.22); of the JS samples at the watchdog's checks 17 % are
   interpreted instead of 37 % with the old warm-up, mostly in the first 30 s. Of the engine
   thread (CPU profile, warm-up still capped at 2048 fires): compiled code 44 %, the interpreter 20 %, slow paths 16 %
   (`get_by_val` of the interpreter, array literals 4 %, `slow_path_enter`), the rest of JSC 13 %.
   A single entry of the challenge cannot be cut into slices: the script of the frame's agent
   runs to completion, its network events wait like in Chrome's process of the frame; the frame
   already pauses for input of the user (#589, #628), and the debug `eval` of the measurement is
   no input. Arithmetic, comparisons and conditions now keep only their int32 path inline (#636,
   2026-11-20): the compiled code of such statements is a third of its size, the engine thread
   runs 1.1 to 1.4 instead of 1.0 to 1.2 instructions per cycle, but the checkbox comes after the
   same time (medians 36.3 and 36.8 s against 33.0 and 34.4 s, 2 rounds of 5 interleaved runs at
   1280x900, load 2 to 17; `BL_JIT=0` 43.6 s); the invisible widget gave its token in 5 of 5 runs
   after 34.7 to 41.1 s without 110600 or a 400, scrapingcourse.com's checkbox came after 53 and
   67 s (before 44 and 68 s) and passed after one click. Compiled code for obfuscated VMs (#646,
   2026-11-22, [jit.md](jit.md#measured)): scope access and int32 or contiguous element access
   inline, array literals and getters without C++ or a VM entry, `===` of strings made at run time
   in WASM. The checkbox now comes 26.1 to 33.7 s after the widget's start (median 29.1) against
   33.9 to 57.8 s (median 38.1) with the engine before, the longest step 6.5 to 10.8 s (median
   8.4) against 9.7 to 18.2 s (5 interleaved runs at 1280x900, load 10 to 15); the invisible
   widget's token after 25.9 to 30.8 s (before 33.0 to 40.0 s), the non-interactive one's after
   31.6 to 41.4 s (before 43.8 to 53.8 s). Open: steps under 8 s (2 of 5 runs had one) and the
   non-interactive token under 40 s in every run; the challenge's engine thread is now the
   interpreter 15 % (the warm-up of the VM's large functions), calls between functions 8 %,
   `===` of ropes and long strings 5 %; 90 s on a Moto G71 not measured with #646.
   Turnstile on a low-end phone (2026-11-22, #643): on a Moto G71 (BrowserStack, the deployed
   build and two local ones through the tunnel, 7 runs) the challenge's `ci` request got 400 in 6
   runs (200 once, followed by a step of 86 s), and the checkbox came only 124 to 163 s after the
   page started to load, 0 to 10 s after `widgetStale` (the widget's own timeout of 120 s, which starts the
   challenge again with a new `fo`): the stale path is what brings it, not the challenge's result.
   A tap then gave the token in every run. Its first phase (`fo` to `pat`) took 10.8 to 61.7 s (6
   runs with a whole log, 3 over 20 s, those got 400), the longest step 33 to 86 s. On a desktop
   Chromium host `ci` gets 200 and the checkbox follows 3 to 7 s later. Why the phone's `ci` gets
   400 (also once on a Firefox host) is not known; the payload is the challenge's own. The phone
   runs JS in the host page as fast as this desktop (a loop 247 against 227 ms), but the engine's
   interpreter 1.8 to 2.3 times slower and the compiled code of large functions 2.8 to 3.4 times: a
   VM-like function of 200 cases ran compiled only 1.24 times as fast as interpreted there (2.3
   times on desktop), one of 16 cases 2.5 times; the code of the large one does not stay in the
   phone's caches. Branch hints ([jit.md](jit.md)) make V8 put the code of slow paths behind the
   rest of a function: the function of 200 cases 1.38 times as fast on the Moto, 1.24 times on
   desktop; each challenge brings another VM, so 3 runs per build do not show it in the
   challenge's phases. Where the first phase goes (CPU profile, desktop): one task of up to 19 s
   (a message of the challenge's worker), compiled code 33 to 47 %, slow paths 21 to 30 % (the
   interpreter's `get_by_val` of DOM constructors and getters, array literals, `===` of strings),
   the interpreter 17 to 22 %. A 4 times shorter warm-up (`JSC_thresholdForJITAfterWarmUp=125`, 8
   runs) compiled the VM's large functions 5 to 8 s after `fo` instead of 17 to 20 s, but the
   phase took as long (4.3 to 19.5 s against 5.6 to 21.4 s); V8's optimized code of a module of
   0.39 MB is ready after 0.45 s on desktop. The criterion's local stand-in, Chromium's CPU
   throttling (CDP, 6x), slows only the host page's main thread, not the engine's worker (a loop
   in a worker 686 against 637 ms): `fo` to `pat` took 4.3 to 10.9 s in 10 of 10 runs with both
   builds, like unthrottled; a third of a CPU per thread (cgroup) gives the phone's order (37 s to
   `pat`, checkbox after 113 s). Open: the Moto's criterion (first phase within 20 s in 3 of 3,
   checkbox within 90 s, no step over 15 s) needs the engine's JS about 2.5 times faster there,
   first the code size of compiled large functions (phase 4 of [jit.md](jit.md)).
   Cloudflare limits the challenge's `ci` request too (2026-11-24, 14 local runs and the Moto):
   sent at most 66 s after `fo` it got 200, 76 s or more after it 400, so a slow second phase
   (`pat` to `ci`, 30 to 94 s on the Moto with single steps of 14 to 42 s) leaves only the
   widget's stale restart. That phase is another message of the challenge's worker than the
   first; its engine thread was 35 to 55 % interpreter, the VM's large functions (19 to 78 KB of
   bytecode) firing every 100 to 150 ms and compiling only 35 to 45 s after their first fire. They
   now also compile by their sampled time in the interpreter (#654, [jit.md](jit.md#measured)):
   with every renderer thread at a third of a CPU `ci` went out after 28.9 s (median of 5, 4 of 5
   with 200) instead of 54.4 s (3 of 5), on a desktop host the checkbox came 24.7 s after `rch`
   (median of 10, 8 within 30 s) against 26.6 s (8 of 10), at a load of 4 to 12, not 15 to 25.
   Still open: on the Moto through the public demo (the build before #654, which needs a deploy)
   the checkbox came 98 to 143 s after the load started, once from the stale restart; locally
   a third phase (from `ci` to the checkbox) takes 15 to 25 s of mostly compiled code, and calls
   between functions are 10 to 13 % of the second phase (`compiledCall`, `slow_path_enter`, the
   VM entry of an interpreted callee). On a Firefox host (headed, load 6 to 13) the checkbox came
   31.4, 40.2 and 45.3 s after `rch` (the engine before: 42.4 and 38.5 s), within 45 s in 2 of 3.
   The challenge's canvas fingerprint (emoji of 5 Unicode groups, Thai) and `Intl.DisplayNames`
   read 12 lazy files synchronously, 6.2 to 8.5 s per run on a 4G link (5 Mbit/s, 150 ms), up to
   4.8 s of them inside the longest step between `pat` and `ci`; since #703 they are in memory
   13 s after the load and the challenge reads none (2026-12-09, emulated phone at a fourth of the
   CPU, 9 runs each alternated with the build before): that longest step 2.2 to 47.8 s (median
   16.6) against 5.0 to 35.7 s (median 19.7), `ci` got 200 in 8 of 9 runs against 6 of 9, the
   token 69.8 s after `fo` (median) against 78.8 s. On the Moto G71 the files were in memory 1.3
   to 3.3 s after the load, `ci` got 200 in 5 of 6 runs, the longest step 19.5 to 27.3 s (median
   20.3).
   The challenge's `pat` and `ci` requests waited for the end of the step that sent them, which is
   up to 25 s at a fourth of the CPU, while Cloudflare answers `pat` with 400 from about 19 s and
   `ci` from about 58 s after the challenge's issue. They now leave within the call (#708): a
   request of a script in a task of 3 s reaches the server after 2 to 12 ms, before after 3.0 s
   (`tests/core/request-start-test.mjs`). The interface objects that the challenge's fingerprint
   walks are read in idle time after the load (#709). On the Moto G71 (2026-12-11, 6 runs, against
   9 of the build before on the same day) `ci` got 200 in 6 of 6 runs (9 of 9), the first phase
   (`fo` to `pat` or `ci`) took 7.1 to 12.2 s, all within 20 s (8.3 to 23.8 s, 7 of 9 within 20 s),
   `pat` got 401 in 5 of 6 runs (7 of 10); the one 400 was sent 39.9 s after the issue. Locally at a
   fourth of the CPU (10 cold and 8 warm runs each, alternated, the machine at a load of 10 to 70
   from other work): no `pat` or `ci` that left in time got 400 (the build before: three `ci` sent
   38 to 56 s after the issue). The engine thread's CPU in the first step of the challenge's VM
   was not lower (3.05 against 3.23 s cold, 3.16 against 2.75 s warm, medians): opened directly,
   the challenge keeps the engine busy until after that step, so the idle pass comes later, and
   the spread between runs is larger than the pass. `ci` left later (63 against 41 s after `fo`,
   cold medians) with the same work: the engine thread was busy all the time in both (wall time 4.0
   to 4.3 times its CPU) and its long steps took about the same CPU (22.9 against 21.7 s cold, 21.3
   against 21.6 s warm), but the challenge sent `ci` after 10 s or more of that CPU in 14 of 18
   runs against 9 of 18, mostly once the answer to `pat` had arrived (16 of 18 against 12 of 18),
   which now comes during the step that sent `pat` instead of after it. The challenge's own order
   decides that; its requests now leave like in Chrome.
   Hosts without WebGL 2 (headless
   Firefox, a blocklisted GPU; 2026-11-20, #635): the engine worker owned the view canvases there,
   and every read of one by the browser while page script ran (a screenshot, the measurement's
   `drawImage`) held Firefox's main thread 10 s and came back white; meanwhile no web worker of a
   new engine thread could start, so the engine thread waited too. Now the compositor thread shows
   those frames. Its answers for them first paused the challenge at every animation frame (#589),
   and the challenge never sent its `pat` request; they no longer pause frame scripts. peet.ws's
   managed widget, headless Firefox without WebGL 2, 3 runs interleaved with headed Firefox with
   WebGL 2 (load 2 to 10): checkbox after 37.8 to 50.5 s (WebGL 2: 51.1 to 55.0 s), the token 2.6
   to 3.6 s after one click in 3 of 3 runs (before: the first click never gave one, the token came
   after 4 to 5 clicks at 160 to 212 s), the longest RunLoop step 7.5 to 12.4 s (WebGL 2: 12.0
   to 23.3 s, before: 39.4 to 43.5 s), from `rch` to `fo` 0.8 to 1.0 s; screenshots every 5 s
   show the page in all taken after it loaded (before 5 to 6 of 7 to 9 white). scrapingcourse.com's
   interstitial passes in 4 of 4 runs, after one click in 2 (before: not in 6 clicks); in the
   other 2 the first click is followed by a reload with 403 and a new challenge, as on the
   WebGL 2 host in 1 of 2 runs, not followed further. Open: frequent pauses (#589) broke
   that challenge for good (30 pauses in 70 s); input that keeps coming as often might do the same.
   Open: on the Pixel, scrapingcourse's widget logged one "Ignored message from
   unexpected source" for `interactiveEnd`, after the token, when it had already removed the
   widget; not seen locally. hCaptcha (accounts.hcaptcha.com/demo, 2026-11-20, local, Chromium
   host, phone emulation at a fourth of the CPU, 390x780, touch, load 6 to 27): a tap 5 s after
   the checkbox is drawn opens the challenge in every run, 5.6 to 13.2 s after the tap (with #637
   6.7 to 13.0 s, median 9.0, against 7.5 to 13.1 s, median 11.7, before, 5 interleaved runs
   each; plain Chromium 2.5 to 3.5 s), the longest RunLoop step 4.3 to 8.3 s (before 5.3 to
   8.2 s). hCaptcha changes its
   `hsw.js` every few hours: the version of the survey (morning) ran a step of 17.9 s, those of
   the afternoon 4 to 9 s. Its WebAssembly does little itself (about 0.8 s in a run) and calls
   into the JS of `hsw.js` for nearly everything (10.5 of 11.3 s below the guest calls): the
   interpreter, compiled code, `slow_path_enter`, `get_by_val`, array growth, so what is left is
   the speed of JS ([jit.md](jit.md)); fonts about 2 % (family probes through fontconfig), the
   canvas and WebGL probes below 1 % each. Emscripten's glue of the bridge cost 4.6 % of the
   engine thread and its canvas text 18 to 60 lazy fonts per run that it went on without, now
   0.3 % and none (#637); the canvas now waits 0.4 to 0.9 s per run for its 22 font files from the
   HTTP cache, on a first visit at 5 Mbit/s and 150 ms an estimated 7 s (2.4 MB with Brotli, 22
   round trips one after the other; not measured). Desktop, invisible widget with the demo's key
   on a local page (1280x900): the challenge 4.6 to 7.7 s after the click, with and without #637.
   The first tap that did nothing in 1 of 5 runs of the survey did not come back in 27 runs: a tap
   during `hsw.js` waits for its step and then opens the challenge (the checkbox frame is the
   input's target and same-site, no frame pause, #589). Under a load of 22 with the profiler, a
   tap 5 s after the checkbox frame got its size came before the frame asked for its site config,
   and hCaptcha ignored it; the measurement now waits for the drawn checkbox. With #646 (faster
   compiled code for obfuscated VMs, 2026-11-22, a fourth of a CPU per thread, 5 interleaved runs)
   the challenge opens 12.7 to 17.4 s after the tap (median 13.4) against 12.7 to 22.0 s (median
   15.0), the longest step 10.0 to 13.6 s as before: `hsw.js` runs mostly once, in the
   interpreter. Open: the criteria (challenge under 7 s after the tap, steps under 5 s, the
   invisible widget under 5 s, Moto G71 under 7 s) are not reached; the layout of a long task
   still goes on without a lazy font 300 ms after its first one even when the file is there a few
   ms later, because the arrivals are reported to the engine thread as tasks; fetching a canvas
   text's fonts side by side would need the fallback's choice ahead of its reads. reCAPTCHA v2
   (google.com/recaptcha/api2/demo, 2026-11-24, local, Chromium host, a cold engine start per
   run): the page waits 15 s for the answers of its anchor frame on a MessagePort, the anchor
   5 s for its worker (`webworker.js`, which imports the 860 KB `recaptcha__en.js`) before it
   computes on the engine thread itself. The invisible demo gives the token or the challenge
   after one click in every run at a load of 8 to 33 (26 runs each with and without #652; median
   4.0 s after the click for both in 6 interleaved pairs at a load of 12 to 16), the checkbox in phone emulation (a fourth of the CPU, load 9 to 19) opens the
   challenge in 13 of 14 runs within 10 s of the tap (median 5.9 s). Open: at a load of 35 to 50
   the invisible demo fails in 7 of 8 runs ("reCAPTCHA Timeout", 4 of 4 before #652, plain
   Chromium never): the worker's first message comes after the anchor's 5 s, as its script and
   `importScripts` load through the busy engine thread (it starts 2.5 to 3.5 s after it was
   created; Chrome loads worker scripts off its main thread) and the 860 KB then run 1.5 to 3 s
   in the interpreter, so the anchor computes on the engine thread in one step of 9 to 14 s and
   the page's 15 s pass before it answers. The same wait of up to 4.7 s for the worker came in 1
   of 14 checkbox runs (up to 3.1 s before #652). Both scripts run mostly in the interpreter
   (after the click LLInt itself 23 % of the engine thread, compiled code about 10 %); the JIT's
   machine stack probe cost every new worker thread about 0.15 s under the profiler
   (`failsWithRecursion`, `engine/jit/MachineStack.cpp`; since #658 about 1 ms). The v3 score demo (recaptcha-demo.appspot.com) answers
   9.7 to 13.4 s after the navigation at a load of 8 to 15 (median 12.7 s, 11.9 s before #652,
   score 0.9; Chrome 3.7 to 5 s), the same JS speed. The Moto G71 was not measured. LinkedIn
   Learning
   (2026-11-06, the PerimeterX bot script `client.protechts.net/.../main.min.js`, which plain
   Chromium also loads, its main thread 10 % busy then): after the load the engine thread answered
   no eval for up to 10 s, about 35 s in all, then recovered. Its hashing loops now run inline
   (#424). Its profile was an obfuscated VM calling small functions from one site, which the cache
   per call site missed every time (the C++ path of calls 15 % of the engine thread, generic calls
   8 %): calls now go through a callee table of the VM and compiled callees are called in WASM,
   such a dispatch 1.5 to 2.2 times faster (#459). On 2026-11-08 the freeze no longer showed, with
   this engine, the one before it and that of 2026-11-06 with its own core alike (the longest wait
   for an eval 2 to 4 s in the first 30 s after the load, then below 0.3 s):
   PerimeterX sends less work now (plain Chromium 4.4 % busy), so the gain on the page itself could
   not be measured. What is left for such scripts is compiled code itself (values in locals,
   inlining, phase 4 of [jit.md](jit.md)).
   Walmart's press and hold (`walmart.com/blocked`, PerimeterX/HUMAN, 2026-11-24, local, Chromium
   host, 1280x800): the button comes 5 to 9 s after the open and its fill follows the hold at the
   pace of the challenge (plain Chromium about 8 s, the challenge sets it, 3 to 9 s here); the
   result is "Please try again" like in plain Chromium. The engine thread's steps over 50 ms add
   up to 12.4 to 17.5 s in the first 60 s (median 14.9 s, 10 runs at a load of 4 to 15) against
   13.8 to 22.7 s before #655 (median 16.2 s), the longest step 3.3 to 4.4 s (median 3.6 s)
   against 3.9 to 5.6 s (median 4.65 s). The longest is now the start of `captcha.js` (608 KB of
   obfuscated code: string decoding in the interpreter and host calls through C++). At a load of
   14 to 23 a second long step comes 30 to 40 s after the open: the XHR handler of HUMAN's
   `auditor.js` (crcldu.com), a VM whose bytecode is a `Uint8Array` decrypted page by page with
   `Math.imul` for every byte, whose handlers read operands with DataView getters and move the
   program counter in the interpreter's closure: 6 to 8 s before, 6 to 12 s after (profiled, so
   about twice the real time; the challenge differs per visit). Typed array elements, those host
   functions and closure writes now run inline (#655; a copy of its decryption 1.2 to 1.3 times,
   of its VM's instructions 1.35 to 1.75 times as fast in the `jsc` shell); in that step's profile
   what is left is the decrypting function itself and its calls of the key function (calls
   between compiled functions, about a quarter), property reads of `Math.imul`, the fonts of 20
   scripts its text fingerprinting loads on demand (about 0.8 s), and the interpreter. The goal
   (steps under 20 s in all and none over 3 s at a load up to 30) is not reached; the Moto G71
   (steps up to 9.7 s through the public demo before) was not measured with this build. Next:
   cheaper calls between compiled functions (or inlining small callees such as the key function)
   and host calls without C++ (`indexOf`, `slice`, `push`).
   A Datawrapper chart (2026-11-15, `datawrapper.dwcdn.net/Rp4b3/2/`, the iframe of a watson.ch
   article, 412x860): steps of 0.7 to 1.5 s at a load of 4 (3.4 and 5.1 s at 16 to 59, 9 s on a
   Moto G71), plain Chromium at most 0.39 s. Its longest step is one microtask checkpoint of the
   chart's Svelte code: `getComputedStyle` reads with forced style and layout about a third,
   `for...in` over Proxies a tenth, the rest JS in the interpreter (compiled code 3 %, parse and
   bytecode 10 % of the load). Back no longer waits for it (#583); the step itself is open.
   Benchmarks of compiled code (2026-11-26, #663, [jit.md](jit.md#measured)): Octane's zlib
   (asm.js style code) ran 89 % interpreted, EarleyBoyer a third in the slow path of `instanceof`
   (whose caches JSC never initialized, patch 0187), JetStream's Air 7 % in that of `===`; unsigned
   compares, `instanceof`, `typeof` and `===` of other cells now run in WASM: Octane 1.3 times
   (zlib 6.4 times `BL_JIT=0`, EarleyBoyer 1.6 times), Speedometer 3.1 (NewsSite-Next and
   TodoMVC-React-Redux) and Turnstile's managed widget unchanged within the spread. Calls between
   compiled functions (#664): the callee sets up its own frame at its call entry and each call
   site keeps its compiled callee, so `compiledCall` is a quarter to a third cheaper (13 % of
   Richards and DeltaBlue instead of 17 to 20 %, the two 1.08 and 1.13 times as fast); Turnstile's
   VM, which calls its handlers from one site, gains nothing, and the C++ call path (mostly host
   functions, 10 of 12 million calls on 20min.ch's Back) is unchanged. Reads by name (#665) check
   the shapes their site had when the function compiled inline, where every read called the
   module's `getById` (35 % of Richards, 26 % of DeltaBlue, 12 % of a JetStream subset): Richards
   1.85 and DeltaBlue 1.33 times as fast, the JetStream subset 1.11 times, `getById` 1.2 and 0.9 %
   of 20min.ch's Back and blick.ch's tap instead of 3.0 and 3.3 %; Turnstile and Speedometer no
   slower. Sites that see their shapes only after the compile still call it. Registers in WASM
   locals within a basic block (#666): a register the block reads again is loaded once, results
   stay in locals through their slow branches, known tags skip checks: Crypto 1.09, Richards 1.12
   times in the `jsc` shell, a VM-like dispatch 1.01 to 1.08, per statement 7 to 13 % fewer bytes;
   NavierStokes and RayTrace (doubles) unchanged, Turnstile within its spread. Every instruction
   still stores its result into the frame and most tags stay unknown. Modules hold no address of
   their `CodeBlock` (#669): the `CodeBlock`s of the same code (the next frame or document of a
   script, a `CodeBlock` compiled again) share one module, each with its own instance and context,
   so V8 compiles it once: 82 to 90 % of Speedometer's compiles of functions compiled before reuse
   a module, 54 to 81 % on nytimes.com's next section pages; the whole Speedometer list is 1.14
   and 1.26 times `BL_JIT=0` at a low load (the build before 0.63 to 0.68), but under a heavy load
   still below it, and its subset about even (median 0.98); the reads of the context cost 2 to
   3.5 % more instructions in Octane in the `jsc` shell, Octane in the engine at a low load is
   still to measure. The larger helpers of compiled code are one runtime module per thread that
   every module imports (#673): a small function's module about 55 % smaller, 40 to 46 % less new
   WASM per route, Turnstile's managed widget no slower; the JIT's compile category in the route
   profiles hardly fell, as V8's cost of a module is not proportional to its bytes: about 0.35 ms
   per small function's compile remain (our compiler 0.1, V8's module 0.2, the instance 0.05 ms,
   logged by `BL_JIT=2`, #674). Compiling small functions sooner (a warm-up base of 16 fires
   instead of 64) made routes slower: twice the compiles, 20min.ch's Back and blick.ch's tap
   content 18 and 28 % later, while the interpreted code that compiled code calls fell only from
   about 20 to 17 to 21 %; it is mostly code that runs too seldom to warm up. Host functions,
   the constant callees of builtins and compiled callees with too few arguments are called from
   compiled code without C++, varargs calls without the general path (#675): the C++ call path
   0.6 instead of 2.8 % of the engine thread on 20min.ch's Back and 0.9 instead of 3.7 % on
   blick.ch's tap, 2 % of host calls left in C++, RayTrace about 1.1 times in the engine;
   Turnstile's calls are unchanged (its VM's handlers are interpreted callees, JSC's generic call).
   The challenge VM's slow paths run in WASM (#676): a `switch` on numbers with a sparse table
   (compare chain or binary search), keyed stores that need a larger butterfly, `===` of strings
   that are no ropes at any length and width; keyed writes go by the key along the prototype
   chain, so objects whose class has a getter are cached too (and a write that shadows a
   prototype's property is not, which fixes writes that went on after the prototype was frozen).
   Their C++ fell from about 11 % of the second phase of Turnstile's challenge to under 0.5 %;
   the phases' times vary more between runs than that (8 runs each: the first phase's median 14.0
   against 20.8 s, the second's 38.7 against 23.2 s, the checkbox after 74.8 against 76.1 s).
   Objects of `{}` and `new F` and the scopes of closures are allocated in WASM from the
   allocation profile's free list (#677): their C++ fell from 8 to 12 % of EarleyBoyer, RayTrace
   and Splay to under 0.6 %, those three 1.08 to 1.12 times in the engine, Octane's geomean 1.03.
   `===` against a constant string is decided at the site (strings made at run time compared
   word by word up to 16 characters), the same cell is strictly equal there, elements of double
   arrays are read and written inline, and the helper of element reads takes characters, `length`
   and String.prototype's names of primitive strings, which went through the interpreter's slow
   path (#678): NavierStokes 1.76 times in the engine (its element helper 2.4 instead of 36.5 %),
   PdfJS 1.16, Octane's geomean 1.04; `v === "abc"` 2.6 times and a double array loop 1.8 to 1.9
   times in the `jsc` shell; in Turnstile's challenge the string method reads by name (59 % of the
   element reads that reached C++) no longer leave WASM, its time to the checkbox unchanged within
   the noise.
   Writes by name that miss the interpreter's cache go through the megamorphic cache, also the
   transitions that need a larger butterfly (the 7th name added to `{}`), and arguments objects
   and `f.apply(this, arguments)` are made and called in WASM (#679): Splay 1.24, TypeScript 1.11
   and RayTrace 1.23 times in the engine, Octane's geomean 1.03; the interpreter's slow path of
   `put_by_id` 2 instead of 15 % of Splay. Writes that shadow a prototype's property and strict
   code's arguments objects still go through C++.
   A function that compiled code calls while it is not compiled gets a fire of its warm-up for
   every 8 such calls, an interpreted callee is entered from the frame the caller's bytecode
   prepared instead of through `JSC::call`, and getters of keyed reads (a typed array's `length`)
   come from the callee table (#680): Turnstile's challenge makes about 12 times fewer calls
   through C++, the C++ call path and the interpreter's dispatch take about 40 % less of its
   first two phases, its checkbox came after a median of 61.4 against 64.4 s; on 20min.ch's Back
   and blick.ch's tap interpreted code under compiled code fell by 13 and 19 %, for 0.3 and 0.6
   points more compiles. What is left there is code that runs once or a few times.
   The interpreter's keyed reads through the megamorphic cache and `window[name]` through the
   window's own entries were tried and not taken (#681): the challenge's window reads mostly make
   interface objects, once per realm and name across its frames, and on routes the cache is
   emptied too often (every GC, every change of a prototype) to save time in cold code.
   Stores of registers deferred to where the frame is read (calls, exits, jumps, block ends) were
   tried and not taken either (#682): correct in every test, but only temporaries that die
   within a chain of blocks are saved, Octane in the engine 1.00 to 1.02, our compiler 31 % slower.
   A time warm-up for every warm function from 512 bytes of bytecode, its threshold 4 times the
   measured compile cost (twice for Liftoff), at least 15 ms, was tried and not taken (#683): on
   Turnstile at a fourth of the CPU the interpreted share of the first phase fell only to 0.86
   times (callees under 512 bytes, functions without a loop and code run a few times stay
   interpreted), `pat` came later (median 22.2 against 13.7 s), the checkbox within the spread.
   Calls of compiled functions take a straight common case (`compiledCall`, 510 instead of 1419
   bytes) and a miss path, where `Function.prototype.call` and bound functions without arguments
   of their own are forwarded in WASM up to 4 levels, host targets included (#684):
   `f["call"](t, x)` 1.7, `charCodeAt["call"]` and `push["call"]` 2.1 to 2.2 and a bound function
   1.8 times as fast in the `jsc` shell, a monomorphic call 1.00 to 1.10 times; Octane in the
   engine about 1.02; the C++ call path fell from 5.4 to about 2 % of Turnstile's first phase,
   but the call helpers together only from 11.0 to 10.5 %, as the miss path now does that work.
   Closures (`new_func`, `new_func_exp`), the ropes of `+` and template literals of strings and
   the next interval of an allocator's free list are made in WASM (#685): a closure per iteration
   1.5 to 2.2 times, `s = s + c` 3.5 times and template literals 3.6 to 4.1 times as fast in the
   `jsc` shell; Octane in the engine about 1.02 (Splay 1.12), JetStream's subset 1.04 (base64
   1.33 to 1.40). `+` makes ropes only through a second out-of-line function at sites whose
   profile saw an operand that is no number: in op_add's own function the 36 more bytes cost V8's
   inlining at sites of numbers (NavierStokes 5.5 % more instructions). `new_func_exp` from
   compiled code fell from 0.53 to 0.03 to 0.08 % of 20min.ch's Back and from 2.0 to about 0.3 %
   of Turnstile's phase up to the checkbox (one run 0.7 %); functions with a computed name, class
   constructors, generators and async functions keep the C++ path.
   `BL_JIT=2` counts every entry of compiled code into an out-of-line function or a C++ slow
   path by opcode and operand kinds (#686); the largest paths it found are now in WASM: `===`
   decided at the site for two tags of which one is no number and two cells of which one is no
   string or BigInt (Air's symbols, Turnstile's `x === undefined`), `switch` on strings whose
   cases are all atoms (hash-map), holes and reads past the end of arrays of an original
   structure while the realm's array prototype chain is sane (hash-map), `a["length"]` of arrays,
   and scope access with var injection checks (tagcloud). Engine, both builds at the same time:
   hash-map 1.17 to 1.23, tagcloud 1.21, Air 1.12 and 0.99 in two series, JetStream's subset 1.04
   to 1.05, Octane 0.99 (NavierStokes 0.94 to 0.99, PdfJS 0.90 to 1.02, by series); in Turnstile's phase from `ci`
   to the checkbox out-of-line `===` and element and keyed C++ stayed 4.3 to 5.0 % against 3.5 to
   4.2 % (its largest `===` is a string against a substring, which still calls the function).
   Small leaf callees run inside their caller at call sites that saw one function (#687): their
   frame written like a call's, Octane in the engine 1.04 (Richards 1.13, DeltaBlue 1.27), 4.8 %
   more bytes.
   `===` of two strings is decided in WASM, atoms by pointer and short 8-bit strings and
   substrings word by word, and typed arrays' `length` by key and by `get_length` is read there
   without the getter (#688): `u8["length"]` 5.7 times as fast in the `jsc` shell.
   Host functions are called from a call site's cache without the miss path, `charCodeAt`,
   `String.fromCharCode`, `Math.imul`, `floor`, `abs`, `min`, `max` and one value's `push` are
   computed where the interpreter's call link saw them (also through keys and variables), and
   getters that keyed and megamorphic reads find are called from WASM (#689): the miss path's
   share of Turnstile's first phase from about 4.3 to 1.5 %, JetStream's subset 1.04 (ai-astar
   1.20), Octane 1.01.
   Arithmetic and bit operations whose profile saw doubles take numbers inline, int32 overflow is
   stored as a double inline, and results of instructions of known numbers stay in f64 locals
   within a block (#690): NavierStokes 1.29 and async-fs 1.22 times, Octane 1.025, JetStream's
   subset 1.006, out-of-line entries of numbers in Octane and Turnstile 96 to 100 % fewer; an
   out-of-line `/` that made int32 results unlike the interpreter is fixed.
   The VM operations of for-in, `in`, `typeof` compares, `is_callable`, `this` and own element
   definitions run in helpers of the runtime module, the interpreter's slow path behind them
   (#691): their C++ entries from compiled code 95 to 99 % fewer on Speedometer and 20min's Back,
   for-in over 8 properties reading `o[k]` 2.1 times as fast in the `jsc` shell.
   Keyed sites keep a one-entry cache of their last own data property, keys made at run time,
   ropes and symbols find their atom or uid without C++, and ScopedArguments elements, reads by
   name of numbers, arrays of `map` and `filter`, `+` of a string and an int32, jumps of an int32
   and a double and for-in's cached enumerator run in WASM (#695): the keyed share of TikTok's VM
   step from about 19 to 5 %, its longest step at 1x 22 % shorter, those C++ entries gone from
   20min's Back; Turnstile's first phase and 20min's longest steps unchanged, a keyed site of many
   objects 10 to 20 % slower in the `jsc` shell.
   Calls of compiled callees written inline at their site, a VM's dispatch through the callee
   table, were tried and not taken (#699): correct in every test, `compiledCall` and `callInFrame`
   from 9.9 to 3.8 % of Turnstile's long VM steps, but the steps no shorter (locally and on the
   Moto G71) and Speedometer's subset 3 to 13 % slower; the call's cost moved into larger code.
   `>>>` and ropes of `+` at their site, functions and properties named by computed keys, unmapped
   arguments objects and `typeof` of every object run in WASM (#704): the exits of compiled code in
   Turnstile's challenge fell to about an eighth, its longest step at a fourth of the CPU from a
   median 25.1 to 20.4 s (6 runs each, spread 15.5 to 38.5 s); the engine thread's CPU to the token
   about 2 % less, so the rest of the challenge is its compiled code itself.
   What code that walks over objects asks for every key (`Object.keys`, `hasOwnProperty`,
   `propertyIsEnumerable`, `Object.prototype.toString`, `Array.isArray`), names at sites whose
   cache gave up, DOM attributes, `in` and `== null` as a value run in WASM (#705): those C++
   entries of 20min.ch 80 to 95 % fewer, deepmerge in its Back 20 to 29 % faster, Back's longest
   step at a fourth of the CPU a median 21.0 to 15.1 s on the slow CDN way and unchanged on the fast
   one (15.2 and 15.8 s), blick.ch's tap unchanged.
   Open: relational compares of strings, interpreted callees that compiled code enters in place,
   doubles across blocks, `===` of two strings of more than 32 characters or of 16 bits, which
   since #688 calls `stringEquals` before the out-of-line function (about 1.35 times as long in
   the `jsc` shell for 100 characters).
   A/B runs through `tests/lib` with `E2E_SITE_DIR` take the engine of that site's `engine/` link.
   Octane is still a small part of Chromium's score: doubles across blocks and more inlining are
   open (phase 4 of [jit.md](jit.md)).
2. WebGL contexts of page scripts (feature checks, fingerprinting): every synchronous query of the
   shared host context waits for the GPU process, which is slow while it is busy (a live video,
   compositing). A switch between contexts read the whole GL state back (about 100 queries, more
   with texture units in use); on twitch.tv (Kasada's fingerprinting next to the autoplaying
   stream) that was about half of the engine thread in the first 40 s, a context creation took
   0.8 to 3.9 s. The state is now tracked instead (#449): 2 queries per switch (the errors), on
   twitch.tv (2026-11-07, local, 25 s profile while scrolling) the creation of contexts went from
   10.1 to 2.9 s of the engine thread and all host GL queries from about 10 to 4 s. What is left
   are WebKit's own queries while it sets up a context (`GraphicsContextGLANGLE::reshape`: clear
   values, masks, framebuffer status) and its `getError` after calls such as
   `getInternalformatParameter` and `readPixels`, cheap with the in process ANGLE of native WebKit.
   On walmart's block page (PerimeterX, 2026-11-24) they were about 8 % of the engine thread in
   the first 60 s: `getError` 2.5 %, `getParameter` (reshape's clear values and masks, which the
   shim's state tracker knows) 2 %, `readPixels` 1.5 %. The stalls of
   up to 10 s in twitch.tv's first 30 s stay, now mostly JS (the Kasada scripts in the interpreter
   and the JIT, see 1.). On a Motorola Moto G71 (real GPU) a context with a few queries took 89 ms
   the first time and 28 ms each after (before #449). Turnstile's challenge steps (2026-12-09,
   emulated phone at a fourth of the CPU) spend 2 to 4 s of a step in WebGL, mostly waiting in
   `getError` (around `getInternalformatParameter`), `getProgramiv` or `getIntegerv`: a
   synchronous query waits for the GPU process to finish the commands before it (a new context,
   shader compiles and links, draws). Answering the limits, precisions, sample counts and errors
   from the engine cut a fingerprint's host queries by 60 % but only moved that wait to the next
   query (median 3.1 against 3.6 s per run, not taken, #702).
3. Forced flex/grid layout from JS (20min about 6.5 s, #141) and after a resize or rotation
   (#405, #461). WebKit laid out every box with a percentage height again whenever its parent
   or the block its percentage resolves against was laid out, and forced a relayout of every
   flex item with such descendants (FIXME webkit.org/b/204318); on 20min.ch, whose content
   column is a stretched flex item with about 300 `height: 100%` boxes and images below it,
   one small change laid out most of the page several times. Patch 0098 lays such a box out
   only when the height its percentages resolve against changed (#461). On 20min.ch
   (2026-11-08, local, interleaved A/B) a forced relayout after a 3 px change in the content
   costs 28 to 31 ms instead of 52 to 58 ms, a full one (body width) 40 to 43 ms instead of 63
   to 72 ms; native WebKit needs 35 and 43 to 50 ms, Chromium 0.1 and 3 ms. A resize still
   blocks the page's thread 0.6 to 0.8 s here (0.7 to 1.0 s before, Chromium 0.1 s): with a
   profile about half of it are the page's own `matchMedia` listeners (React re-renders, JS
   speed, see 1.), then style and layout. What is left of layout: a stretched flex item whose
   content changed is laid out twice, without and with its stretched height, and its
   percentage descendants with it; Chromium keeps a layout result per set of constraints for
   that, which WebKit has no place for. Wikipedia (no percentage heights) is unchanged. A window
   drag is coalesced: 3 resize events for 20 steps (native WebKit 20).
   A transform that comes or goes on a positioned box no longer lays out the page (patch 0153,
   #596): Swiper (20min.ch's carousels) takes the 3D transform off every slide, reads its width
   and puts the transform back, for each image that loads in a carousel. WebKit laid the whole
   page out for each slide (native WebKit 56 ms, Chromium 0.1 ms), 2505 reads took 140 s in
   native WebKit (Playwright's) and minutes here: the engine thread never got free, every other
   tab stopped loading and answering, and 20min.ch itself stopped running its scripts after
   about 35 s. Now (2026-11-17, local, 2 interleaved runs each) a tab opened 45 s after 20min.ch
   shows news.ycombinator.com after 0.7 to 0.8 s (before: nothing within 60 s, no pointer move
   arrived) with pointer moves at 3 to 6 ms (median); 20min.ch's own timers run through 120 s
   instead of stopping for good.
   Each of Swiper's forced layouts was still one of the whole page (patch 0154, #600): an image
   with `height: 100%` registered itself as a percentage height descendant of every ancestor of
   auto or percentage height up to the body, so each layout of an ancestor laid out every such
   image again and the chain above it (20min.ch's cards: a picture with an aspect ratio in flex
   columns, 147 of them in carousels), also in native WebKit. Now it is a descendant only of the
   containers its height depends on. A slide's margin that changes on a snapshot of 20min.ch
   costs 2 to 3 ms instead of 65 to 73 ms (2026-11-17, local, interleaved A/B, Chromium 0.2 ms),
   no `getComputedStyle` read of the page takes 20 ms or more any longer (before: 69 to 249
   reads of 40 to 130 ms each, one per image that loads), and the finding's repro
   (`stall.mjs`, 120 s) reaches the load event after about 30 s with every eval answered within
   0.1 s afterwards, before after 110 s with no answer for up to 29 s at a time (Firefox as host:
   load after about 30 s, before about 125 s). What is left
   is one task of about 12 s while 20min.ch loads (Chromium at most 0.9 s), spread over the
   page's JS in the interpreter, style recalculation and layer positions for Swiper's writes;
   Swiper calls `update` 4 times as often in some loads (75352 reads instead of 17932, same
   number in both builds), then up to 25 s.
   Open, also in native WebKit, not in Chromium: a grid or wrapping flex item sized in `fr` or
   percent keeps its old size after its container's width changes when it holds a chain like
   20min.ch's cards (`height: 100%` flex columns, a box with an aspect ratio, a `height: 100%`
   picture and image); a fresh layout gives the new size.
4. GC 5 to 7 % on JS-heavy sites (#60, #122).
5. Video and animations: with compositing Chromium shows the video itself behind the view canvas
   (#232); videos with opacity, blend modes, filters or 3D transforms keep frames painted into the
   tiles of the view, locally under SwiftShader 1.8 to 9.7 video frames per second against 25 to
   30 in Chromium (#217). Frames without a visible change are skipped since #220 (an
   animation outside the view took all CPU of the device before, now 0.03 CPU seconds per second
   on C); where every frame changes, a frame costs as much as before, and compositing only the
   damage cost more under SwiftShader (CI perf 39644894451 and 39670991733, #220).
   A frame with a small change goes only into the damage tiles it touches, small host canvases
   over the view canvas (#454): one 44 px CSS spinner (local, Chromium headless with SwiftShader)
   now costs 0.75 to 0.8 CPU cores at 60 frames per second at 640x480, 1280x800 and 1920x1080
   alike, before 2.5, 6.6 and 7.0 cores (39 frames per second at 1920x1080); Chromium itself
   needs 0.07. Many animations spread over the view (46 pulsing skeleton boxes, as on
   weather.com) touched more than half of the view and stayed whole frames; under SwiftShader a
   new view sized canvas frame costs the host about 100 ms of GPU process CPU at 1920x1080
   whatever it shows (#454). A video the host shows behind the view canvas kept every frame
   whole until #550, wherever it was (paused, or 4000 px below the view): the same spinner with
   such a video next to it (local, 2026-11-14, 1280x800, packaged demo, same core A/B, two runs)
   0.92 to 0.93 cores instead of 6.79, playing next to it 1.42 to 1.63 instead of 7.37, playing
   below the view 1.95 to 2.12 instead of 7.07 to 7.37; idle edition.cnn.com 4.4 instead of 7.4
   cores (its spinner alone 2.5 instead of 7.7). An animation over a video hole still shows whole
   frames (7.1 cores): a tile there would show the view canvas's older frame through its hole.
   A video without a frame yet has no hole since #573 (before, a spinner over a player whose MSE
   video never got data cost 5.2 to 7.3 cores in whole frames, now 1.1 to 1.2 in its tiles).
   Damage that keeps coming at one place over several tiles gets one canvas fitted to it since
   #574, since every canvas costs the host about the same per frame: a 728x90 ad placeholder that
   pulses its background color (local, 2026-11-15, 1280x800) 0.74 instead of 1.7 cores, plain
   Chromium 0.46; idle edition.cnn.com in a new tab 3.7 instead of 4.3 cores, with its videos
   paused 2.5 instead of 3.2. What CNN still costs: the host decoding its 6 playing videos (about
   1.3 cores of the renderer, which also halves the frame rate of everything else to 31 per
   second), and a spinner turning in its tile at 60 frames per second with the placeholder in its
   region at 24 (with the videos paused 1.8 to 1.9 cores of the GPU process): under SwiftShader a
   canvas costs the GPU process 9 ms or more per frame however small (plain Chromium about 2 ms per
   frame for a spinner).
   Layers that only animate their opacity are now shown by the host
   itself (#478): the page of 46 pulsing boxes (local, 2026-11-09, demo, 1280x800, 20 s standing
   still, same engine A/B) 0.14 to 0.16 CPU cores and no engine frame instead of 5.96 to 6.67
   cores at 52 to 55 frames per second (`BL_HOST_LAYERS=0`), the engine before 4.6 to 5.0 cores
   at 40 to 43 frames per second; plain Chromium 0.08. Layers that also scale and move, with the
   plain layers over them as a cover canvas, are shown by the host too (#518): Wikipedia's
   `mw-pulsating-dot` under the bookmark icon (World War II article, 1280x800, idle, local,
   2026-11-11, packaged demo, same engine A/B) 0.06 to 0.09 CPU cores and no engine frame instead
   of 0.65 to 0.71 cores at 43 to 46 frames per second (`BL_HOST_LAYERS=0`); plain Chromium 0.04
   to 0.05. In about 1 of 6 loads on a busy host the dot stayed in the frames for the page's whole
   life (40 to 45 frames per second), as its opacity and transform animations started 1 ms apart;
   since #539 they start on one clock reading. Still open: animations under effects, of filters, rotating or leaving their clip, and
   layers covered by later layers with effects, children or animations stay in the frames. On devices with a real GPU a whole view frame costs far less (not
   measured).

   Idle pages with animation frames (2026-11-21, local, Chromium host 1280x800, the 20 s after the
   first 45 s and a 10 s engine profile, 3 interleaved runs): a reset rule
   `*, ::before, ::after { box-sizing: inherit }` gives every element explicit inheritance, and
   WebKit matched the rules of every child of an element whose transform or background color an
   animation or script changes every frame; Lottie's attribute changes built `<use>` shadow trees
   again. Patch 0175 (#642) restyles only children and pseudo-elements a rule for a changed property
   may make inherit, keeps the inline style fast path next to `[style]` selectors and updates use
   clones in place. webflow.com (its marquee's inline transform about 30 times a second): style
   resolution 0.02 to 0.03 instead of 0.13 s per 3 s, but style with its compositing update still
   0.37 to 0.44 s (before 0.49 to 0.61): moving a composited layer makes WebKit walk and
   re-evaluate every later layer of its 415 for overlap (0.27 to 0.35 s); renderer 0.34 to 0.42
   cores at 26 to 32 frames per second against 0.32 to 0.45 at 19 to 38 (Chromium 0.07 to 0.24).
   duolingo.com: style 0.09 instead of 0.21 to 0.22 s per 3 s, `setAttribute` 0.38 to 0.40 s per
   10 s (path parsing), but Lottie's JS takes about two thirds of the engine thread and a rAF loop
   fills what a frame saves: renderer 0.83 to 0.90 instead of 0.91 to 0.95 cores (Chromium 0.09 to
   0.25). Not reached: webflow under 0.15 s of style per 3 s and 0.3 cores, duolingo under 0.45
   cores. Next: a compositing update that skips the layers after a moved composited layer whose
   clipped overlap bounds stayed, and faster JS for Lottie (see 1.).
   edition.cnn.com pulses the `::after` of 6 ad slots (`ad-loading-light` and `ad-loading-dark`,
   background color and opacity) next to a spinning loader; each frame matched all rules of the slots and their
   `::after` (WebKit keeps no base style for an element whose pseudo-element alone is animated
   and does not use the one of the pseudo-element). Patch 0181 (#650) keeps both as the base of
   animation frames (2026-11-23, local, Chromium host 1280x800, profile of the 20 s after the
   first 45 s, 2 interleaved runs, loaded machine): style 11.7 to 15.0 % of the engine thread's
   busy time instead of 50.1 to 50.3 % (1.07 to 1.17 s per 20 s instead of 4.6 to 5.1 s),
   `SelectorChecker::matchRecursively` none instead of 0.63 to 0.75 s per 10 s. The renderer
   idled at 2.69 to 2.84 cores against 2.83 to 2.96 before and 2.87 to 3.10 for plain Chromium:
   that day CNN's playing videos took most of it in both (on 2026-11-21 plain Chromium 1.19 to
   1.23). What the engine thread still does: painting the frames (about a third) and layout.
   Its two regions (80x80 and 736x112) resized the compositor's WebGL canvas twice a frame, about
   1100 times per 10 s, each new size reallocating WebGL's drawing buffer; since #657 the tiles
   share one size (2026-11-25, local, Chromium host 1280x800, 30 or 60 s after a 60 s settle, 5
   runs against 5 of the engine before): 1.3 to 6.7 resizes per 10 s, 14.7 in a run whose page
   showed 22 whole frames (two resizes each), `bl_gpu_prepare` 0.01 s instead of 6.2 s per 30 s,
   the compositor thread busy 5.8 instead of 11.9 s per 30 s. The setters mostly waited for the
   GPU process: renderer and GPU process together 2.85 to 2.99 cores against 2.88 to 2.98 before,
   plain Chromium 2.29 to 2.35 (GPU process 1.27 to 1.36 against 0.95 to 1.00, renderer 1.57 to
   1.63 against 1.33 to 1.35). Still open there: the SwiftShader cost of the region canvases in
   the GPU process and the engine thread's idle work (IntersectionObserver geometry, layout,
   style, together about 0.33 cores).
6. Images drawn small still decode at full size unless they are JPEGs or still WebPs (#270,
   #286): PNG, AVIF, GIF and animated WebP decoders ignore the subsampling level. A JPEG also
   decodes at full size for `img.decode()`, WebGL, `createImageBitmap`, `createPattern` and
   repeated CSS backgrounds, and keeps that frame for later small draws (like Safari).
   libwebp is built without SIMD (`-DWEBP_ENABLE_SIMD=OFF` in `deps/recipes/libwebp.sh`), so
   every WebP decoding runs its scalar code; its SSE2 paths with Emscripten's mapping to WASM
   SIMD are not tried yet (a deps change, to batch with the next one). vimeo.com still keeps the
   engine thread busy 30 s after the load without the decoding (#432): about 88 % of it JS
   (scripts, module evaluation, microtasks), not analysed further.
7. Memory of the host tab: with a trivial page the renderer of Chromium holds about 480 MB
   (2026-10-27, local): the engine memory (256 MB reserved, about 90 MB touched), about 220 MB
   of malloc inside the renderer that does not change with the number of workers (each spare
   worker about 4 MB) and is most likely V8's data of the 44 MB `engine.wasm` and the chunks,
   34 MB of compiled code; after bbc.com/news 720 MB, after CNN 960 MB. Smaller only with a
   smaller module. After 12 heavy page loads in one tab (2026-11-01, `/proc/<pid>/smaps`) Chromium's
   malloc grew from 290 to 590 MB and V8's code from 28 to 150 MB (with `BL_JIT=0` 530 and
   110 MB); from the second round of six sites on, the renderer outside the engine memory stays at
   0.9 to 1.1 GB, only the engine memory keeps growing (#329). In use after releasing everything
   and a full GC, 5 rounds through 8 heavy sites in one tab (2026-11-05, with #388): 48, 153,
   161, 158, 171, 178 MB of malloc, not yet broken down (caches outside `releaseMemory`, compiled
   code, the SQLite files of the visited sites); a document can stay until the next round while
   a load of it ends.
8. Split engine (#238): a site outside `engine/hot-functions.txt` nearly always needs deferred
   code on its first load and waits for those chunks while the others download too; one that
   needs many paints a little later than with one module (python.org 27.9 against 27.0 s). Renew
   the list with `tools/hot-functions.mjs` after WebKit updates and after patches that change
   WebKit code: identical functions folded by the linker can come out under another name (after
   patches 0061 and 0062 the start needed 25 chunks, `deferred-test.mjs` found it).
9. The relay transport runs on the host page's main thread, every packet of the engine passes it.
   With the main thread busy 80 ms of every 100 ms (2026-10-29, local, 60 small fetches in a row)
   the median of a fetch stayed at 2 to 3 ms, the 90th percentile went from 3 to 5 ms up to 82 ms
   and the mean from 2.2 to 11.8 ms: only packets that meet a long task wait for it. A transport in
   a worker pays off for hosts with long tasks of their own, not for the demo. The demo's own
   biggest long task, the favicon readback from a GPU canvas (0.03 to 3 s per new site in
   headless Chromium), reads back on the CPU since 2026-11-05 (1 ms, #375).
10. The full writes of the databases do not stop the engine thread any more (#446): on
   edition.cnn.com (2026-11-06, loaded machine) it had stood still for 3 to 13 s writing a 24 KB
   cookie database frame by frame, now no pointer move waits longer than about 1 s. Nor does the
   commit log (#908): a thread of its own appends to it, and the engine thread waits only for one
   that is 4 MB behind. A page that writes about 100 MB each second to IndexedDB fills its log and
   waits up to 1.1 s for one transaction in Firefox, 0.4 s elsewhere.
11. Huge documents (2026-11-10, local copy, Chromium host, 1280x800): iana.org's IDN table
   (14 MB of HTML, 12,000 rows, collapsed borders) loads in 14 to 15 s, as fast as Playwright's
   native WebKitGTK on the same machine (13.5 to 15 s); Chromium 4 to 4.5 s. It took 17.5 to
   21.5 s before (48 s under a load average of 19): every cell at the edge of the table looked
   through its whole column for the widest border half while it painted (WebKit 308969@main),
   after a layout working out each border anew, seconds per frame; now the table keeps them
   (patch 0106, #485). What is left is WebKit's table layout at WASM speed: laying out each cell
   with its `inline-flex` tags (9 s of a 25 s profile), work over the whole table in every
   rendering update (row positions, all collapsed borders, column widths, about 3 s) and whole
   relayouts after the page's scripts and after lazy fonts arrived (2 to 3 updates of 1.7 to 3 s).
   Rendering updates take three fifths of the load; a parser working as long in one go as the
   last update took (up to 500 ms) made 8 instead of 28 updates, each longer: iana no faster,
   html.spec.whatwg.org 42 and 65 s instead of 21 and 30 s (Chromium 7.4 s), so the slices stay
   at 50 ms (#349, #485). html.spec.whatwg.org spends most of its load in two rendering updates of
   5 to 6 s after parsing, not looked into yet. The engine kept answering throughout (an eval ping
   took at most 4.6 s).
12. Long articles right after the first paint (2026-11-12, local, Chromium host, first visit,
   eval pings every 200 ms): en.wikipedia.org/wiki/World_War_II held the engine thread for up to
   1.5 to 1.9 s in one task (unloaded machine; 7.5 to 9 s under a load average of 40). That task
   is the first rendering update of the whole article: style, the grid and flex sizing of the
   skin and the 700 references in balanced columns, plus code the host compiles on first use and
   fonts loaded on demand. Balancing laid the references out 3 to 4 times per layout, 7 layouts
   during the load, about 100 ms each with a warm engine; native WebKitGTK the same (a relayout
   of the article 160 to 170 ms with columns, 60 ms without), Chromium about 40 ms either way.
   Patch 0118 lays out again only the blocks that meet a column boundary (#519): a relayout of
   the article 84 to 135 ms instead of 147 to 218 ms (80 to 87 ms without columns), the longest
   wait of a ping 1.24 to 1.51 s instead of 1.52 to 1.91 s, the waits summed over the load 25 %
   lower (warm engine: longest 455 to 526 instead of 647 to 678 ms, sum 40 to 60 % lower). What
   is left of that task is the first layout itself at the speed of freshly compiled code; an SVG
   image is still set up (parsed and laid out) in the task that receives it, as in WebKit.
   www.nytimes.com: one deferred classic script (the app bundle hydrating the page) runs 2.5 s in
   one go on an unloaded machine, more than 11 s under load; JS in the interpreter and the JIT
   (see 1.), and about 5 % fontconfig lookups of the families its styles name in other weights
   and styles. A script cannot be cut into slices; it waits for faster JS.
   Long engine steps while heavy sites load (2026-11-14, local, Chromium host; the report: single
   steps of 5 to 13 s on netflix.com, open.spotify.com, webflow.com and ricardo.ch at load 16 to
   33): at load 1 to 6 the longest steps take 1.4 to 2.0 s on netflix, 1.7 to 2.5 s on webflow and
   3.3 to 5.1 s on ricardo. A step of the debug log is one cycle of WTF's RunLoop, which may run
   many items (due timers, functions), but a build that counted them showed every step of 1 s and
   more to be one item of nearly its whole length (ricardo 4.6 s of a 4.65 s step of 30 items):
   one task of the page (a timer with its microtasks, a message event, a script) or one of
   WebCore's loops over scripts. A time budget per step does not shorten them (#551). They are JS
   on cold code, and with the JIT a quarter longer: the JIT costs these loads 15 to 30 % of the
   engine thread and up to half of the longest step ([jit.md](jit.md#measured)), open. The debug
   log no longer walks the JS heap around every work item, which made every step about 5 %
   longer with `log=1` (#551).
   www.tiktok.com (2026-11-17, local, Chromium host, load 6 to 9, 45 s with 5 wheel turns): steps
   of 5 to 8 s, most of them TikTok's bot defence (`webmssdk.js`, an obfuscated VM run from a
   timer) whose handlers read and write every property as `o[key]`. Those reads and writes took
   the interpreter's slow path from compiled code, 14 % of the engine thread; now they go through
   JSC's megamorphic cache in WASM (#604, [jit.md](jit.md#measured)): 4.4 %, the longest step 5.5
   to 6.7 s instead of 7.5 to 8.2 s. Still open: the longest task of Chromium on the same page is
   0.35 to 0.6 s, the rest is compiled and interpreted JS (see above). Getters (a typed array's
   `length`) now run without a VM entry and array literals, scope and element access without C++
   or a call (#646): the longest step 3.5 to 4.2 s against 5.2 to 7.1 s (2026-11-22, 3 runs each,
   load about 10); under 3 s is open.
   www.nytimes.com while it loads (2026-11-15, local, Chromium host, load 3 to 9, 45 s): steps of
   1.5 to 5 s every few seconds. A quarter to a third of the engine thread was style: WebKit
   restyled the whole document from scratch (3000 elements, 0.45 to 0.65 s each with its custom
   properties) for every web font that loaded and every font face a script added, 16 of 26 full
   restyles of a load. Patch 0148 gives the styles only their new fonts (#584): a font load restyles
   in 0.1 to 0.2 s, the style time of the load is 7.2 to 8.1 s instead of 9.1 to 11.7 s (engine
   thread profiles of 45 s, 3 runs each). Still open: 5 to 7 full restyles of 0.4 to 0.6 s, after
   sheets added with `@keyframes` or `@container` rules and after CSSOM changes that patch 0124
   does not restyle selectively (not looked into further). A
   restyle of only the elements the rules of removed or replaced sheets match (as Blink does) was
   built and measured: a removed sheet next to 4000 elements in 2 instead of 57 ms, but no gain on
   nytimes.com, so it was not kept. The longest steps (3 to 5 s) are JS of the page's bundles, the
   payment iframe and the tag manager on cold code (see above).
   duolingo.com, coursera.org and cash.ch (2026-11-18, local, Chromium host, load 2 to 10; the
   report: steps of 6.5 to 8.8 s at load 13 to 17, Chromium's longest task 0.4 to 0.6 s):
   duolingo's longest step (3.5 to 7 s when it comes) is one script of its cross-site reCAPTCHA
   frame, which pauses for the page's rendering updates every 50 ms (#589) while the page's own
   loads and timers wait for it. While Google's sign-in sheet loaded (inserted by a script, 8 to
   11 s here as its body arrived only after that step), WebKit styled no new element and the
   page's read of its banner height every 100 ms restyled the whole document (4557 elements, 150
   to 210 ms each, up to 20 in a row). A sheet a script inserts no longer blocks (patch 0160,
   #619): full restyles of 100 ms or more 1 instead of 8 to 17 per load, style resolutions of 25 ms
   or more 1.5 to 1.6 s instead of 2.5 to 4.3 s (3 interleaved runs of 45 s). coursera.org showed
   only its header and footer until 8 s in one of three loads before, for the same reason; its
   longest step otherwise is the first rendering update of the server rendered page (style and
   layout on cold code, 1.3 to 3.5 s) and React's chunks. cash.ch's steps (2.6 to 3.9 s) are JS of
   its ad stack (interpreter, runtime and parsing about 60 %). Still open: the JS (see above), and
   a long script of a cross-site frame still holds the page's loads and timers (Chrome runs the
   frame in a process of its own).
13. YouTube's stream protection (2026-11-13, local, Chromium host, one video, 19 loads): in about
   half of the loads playback stops after about 40 s with "Something went wrong. Refresh or try
   again later." (`ump.spsrejectfailure`). Every media response of YouTube's SABR stream carries a
   protection status: 2 (attestation pending) until the player sends a PO token, which it mints
   from the snapshot of BotGuard (an obfuscated VM in the page, `www.google.com/js/th/`), then 1
   (accepted), or in the failing loads 2 again and 3 (rejected) for every new token, and the
   player gives up. The snapshot comes 15 to 25 s after the start (Chromium 3 to 6 s): the VM
   yields through `requestIdleCallback` with a 4 ms timeout after each slice, about 40 times here
   (9 in Chromium), and each yield waits behind the page's own work on the busy engine thread (up
   to 7 s); alone in a quiet page the engine computes it in 0.75 s (Chromium 0.07 s, Chromium
   throttled 12x 0.73 s). But the delay does not decide: holding playback until the token exists
   still failed in 3 of 5 loads, and accepted and rejected loads differ neither in timing, consent
   order, token use nor content binding, so the server's verdict on the snapshot does. The
   engine's snapshot is about 40 % smaller than Chromium's, also throttled or with Safari's user
   agent (the VM walks the globals and prototypes of the page: 984 globals against 1224); its
   content is encrypted. `performance.timeOrigin` moving between two values was such a visible
   difference, fixed (#547) without changing the rate (5 of 8 before, 6 of 11 after). Open until
   the snapshot can be compared with real Safari's (Safari on BrowserStack with the same video).
14. A long script of the front tab holds up everything else (2026-11-17, local): the safepoint
   pause of #585 only takes a hidden view's script, and the host's calls wait behind the script
   of a visible one until the watchdog stops it, 30 s after the host started waiting. A page that
   runs a loop of 2 minutes and then a new tab with a simple page: the new tab painted after
   30.2 s. Chrome runs the tabs in their own processes, Firefox interrupts the script of the
   front tab to paint a switch of tabs (PaintWhileInterruptingJS). Needed here: a script of a
   visible view that pauses at its safepoint for the host's calls, with the view's own commands
   held and its hiding counted as hidden for the pause (the page itself must not see the
   visibility change while its script is on the stack).
15. Back from the back/forward cache rebuilds the page's render tree (2026-11-21, local, phone
   emulation at a fourth of the CPU, 6 runs each over two days, interleaved with the engine
   before). WebKit keeps no render tree in the cache (`Page::willEnterBackForwardCache`), so the
   restore styles, builds and lays out every element in the navigation's step, and then restyled
   and laid out the page a second time; now once (#638). spiegel.de: shown 2.7 to 3.9 s after
   Back instead of 5.3 to 8.0 s, touch probes answered after 1.7 to 3.6 s (p50) instead of 4.3
   to 7.2 s, the step 2.3 to 3.1 s; watson.ch 1.7 to 2.9 s instead of 2.4 to 3.5 s; cnn.com 1.3 to
   1.9 s instead of 2.2 to 3.1 s. Chromium shows spiegel.de's Back after 1.3 to 1.4 s, it keeps its
   layout tree in the cache. The step left is one build of the render tree: on spiegel.de
   `display: none` on the root and back costs the same 3.2 to 3.4 s in the page, the profile of
   the step is style 45 % (`applyCustomProperty`, `collectMatchingRules`), layout 33 %, building
   the renderers 10 %, `pageshow` handlers 7 %. Not reached: shown within 2.5 s, style and layout
   under 1 s, probes under 1 s. That needs the render tree kept in the cache like Chromium
   (against WebKit's invariant that a cached document has none: its layers, scrolling nodes and
   the timers of renderers would have to be detached and suspended) or a much faster style
   resolution. 20min.ch's Back is a route change of the same document (`popstate`), not the cache:
   its step is now in the log (#639), locally 25 s at a fourth of the CPU, and host calls such as
   a tap during the load showed steps of up to 15 s that were not logged before.
16. The first `Intl` use of a page parses ICU tables (2026-11-25, local, Chromium host): with the
   collation data in memory (#659) the first `Intl.Collator` on open.spotify.com still took 46 to
   69 ms in the profile at a load of 10 (132 to 172 before, 315 at a load of 40), about 30 ms of it
   ICU building its tables of language tags on the first parse of a tag, the rest the collation
   tailoring. Unprofiled on a test page it takes 5 to 10 ms (30 to 89 before). If the collation
   data is not in memory yet (a first page that collates while it loads), each of its 3 files is
   still a synchronous request.
17. edition.cnn.com's first paint at a fourth of the CPU (2026-11-25, local, Chromium host, phone
   emulation, cold start): 8.6 to 16.9 s in 18 runs of the newest engine, plain Chromium 1.5 to
   2.7 s. Not a regression of the engine or the site: the engine of round 3 (snapshot of 27498dc
   with the demo of that commit) loads it in 10.2 to 16.5 s today, the newest in 10.1 to 16.9 s
   (10 interleaved runs each), b7c4b94 and later commits the same; round 2 (2026-11-20, an older
   engine) measured 11.4 to 20.5 s, so round 3's 6.0 and 8.6 s (2026-11-21 23:15 UTC, plain
   Chromium 1.6 and 1.9 s) were the outlier. The Wayback Machine's desktop copies of 2026-11-22
   00:26 and 2026-11-24 12:41 are the same size (7.01 and 6.99 MB, the same 2.78 MB style sheet and
   scripts). What the engine thread does until the first paint (local copy of the page, profiled,
   about 2x): JS 31 % (the head's blocking scripts: a 153 KB inline loader, Adobe Launch,
   Optimizely's 528 KB), style 23 % (2.3 MB of inline CSS in the head, its parse 6 %, rule set
   builds under 2 %), HTML tree building 13 %, layout 11 % (text measured through the complex
   path), and V8 compiling the engine's code lazily on a cold start; the body is in the DOM after
   about 7.6 s, the first frame comes one rendering update (1.2 to 1.8 s) after the first visible
   layout. The paused Stripe frame (#628) comes a minute later, after the first paint. The
   preloaded fonts were loaded a second time and the first paint showed no headlines; now they
   come with it (#660), but its time did not move. Not reached: within 8 s in 3 of 3 runs, under
   4 s on a Moto G71 (not measured, the fix is not deployed); it needs the general costs above
   to come down (item 1).

## Open: features

- Third-party cookies without the SameSite attribute are not blocked (#785).
- Also missing in WPE WebKit 2.54.5: Navigation API `precommitHandler` and `display-p3` canvas
  (both available in Playwright WebKit 27.2). WebKit 2.54.5 rejects a `ReadableStream` upload
  and buffers other streamed request bodies before sending them (`FetchResponse.cpp`).
- DataDome's slider on www.nytimes.com is passed but the next request is blocked, also with the
  WebKitGTK identity of #667 (2026-11-27, local, headed Chromium host 1280x800 under Xvfb, fresh
  profiles, the slider dragged once like a person: 3 of 3 runs blocked before and after #667;
  plain Chromium on the same IP in the same hour passed). The challenge itself succeeds: the check
  answers `passed` with a cookie, the page sets it and reloads, and the reload with that cookie
  gets the hard block ("You have been blocked"). Plain Chromium through a TLS terminating proxy
  (curl_cffi as Chrome 152, the same JA4, Akamai HTTP/2 fingerprint and header order) failed the
  same way (2026-11-22), so the verdict at the reload uses more than the slider. What the captcha
  reads (recorded in its frame, 2026-11-22): globals like `EyeDropper` and `WebSocketStream`,
  `navigator.connection`, `deviceMemory`, `getBattery()`, `keyboard`, `gpu`, `plugins`,
  `mimeTypes`, `pdfViewerEnabled`, `platform`, the WebGL unmasked vendor and renderer,
  `performance.timing` and the navigation entry, and 50 font families. Then the slider passed in 8
  of 8 runs with a macOS identity (the demo's former Mac device), no Chrome-only APIs and "Apple GPU"
  together; #667 brings the last two for every identity, so most likely the platform remains:
  DataDome takes WebKit on Linux, as it took Safari on Linux, for a bot. Not changed: the owner chose the
  honest Linux identity and no device emulation (#670).
  The Moto G71 (then with the iPhone identity through the public demo) was not retried. The engine step that runs the
  captcha's script is 3.1 to 3.3 s at a load of 3 to 5 (7.3 to 10.5 s at a load of 13 to 30 in
  the survey); its profile is mostly the captcha's own code in the interpreter and the JIT
  (`CLoop::execute`, `llint_slow_path_get_by_val`), the getters it calls about a seventh
  (`offsetWidth` with font matching, computed style), see #645.
- Google Maps on a phone or tablet host (#670): Google answers WebKitGTK's mobile user agent
  (`Linux; like Android 4.4`) with "Update your browser to use Google Maps" (2026-11-27, local,
  Chromium's phone emulation; with the former iPhone user agent the map loads). Google search and
  the other 18 sites checked send their phone page; eBay an older one. WebKit's user agent quirks
  (#671) have no entry for Maps; Maps loads with a `Chrome` token, the Mac platform or the desktop
  form, and refuses every phone user agent that names Android without Chrome (also WebKitGTK's
  `Android 12.0.0` quirk form). Accepted (owner decision): no rule of our own, the same as GNOME
  Web on a Linux phone. The [mobile WebKitGTK comparison](flows.md#open-observations-by-affected-site-count)
  reproduced the notice with the same user agent on 2026-12-28.
- Google Maps on a host without a GPU (SwiftShader): with WebKit's "Apple GPU" (#667) Maps draws
  with WebGL again and the readback of its frames holds the engine thread, as before #496
  (2026-11-27, local, core host with SwiftShader, 3 interleaved runs each, after the consent page:
  the map's controls after 11.0, 15.4 and 22.2 s instead of 11.6, 12.5 and 17.6 s; in the next
  30 s the engine answered a ping in a median of 51, 565 and 419 ms instead of 51 ms every run).
  Hosts with a GPU are not affected. Not changed: telling pages the host's GPU contradicts the
  WebKit identity; an asynchronous readback (#496) would help.
- `hyphens: auto` (#925) divides 17 languages; Czech, Russian, Swedish, Turkish, Catalan and
  Hungarian are missing, as their patterns are only under the GPL, LPPL or MPL. WebKit divides no word in a
  paragraph with `text-wrap: pretty` or `balance`, Chrome does (the consent dialog of commerzbank.de).
- With the on-screen keyboard of Android a page gets smaller (`innerHeight` 442 instead of 714 px on a
  Moto G71), where Chrome makes only `visualViewport` smaller. The demo asks for it
  (`interactive-widget=resizes-content`), so the engine keeps the field in view (#444). Like Chrome
  would need a visual viewport that is smaller than the layout viewport without zoom.
- Spell checking (#624): only the English dictionary (en_US of SCOWL) ships, so pages whose first
  language is not English are not checked; more dictionaries are a `dict-*` line pair in
  `deps/sources.txt` each, after a look at their licenses (most are GPL or LGPL). Chrome's Spell
  check submenu (languages, Ask Google) and grammar checking are not there. Hunspell's code
  (about 250 KB) stays in `engine.wasm` until `engine/hot-functions.txt` is renewed.
- HLS as `src` (#549): the engine plays no HLS playlist itself (it fails at once, #581), Safari
  (the default identity on every host) and current Chrome do. Players that decide by the user agent still treat the
  engine as Safari: on srf.ch (Pillarbox, video.js VHS) the video starts through
  MSE but stops after its first segment (3.9 s) for streams with a separate audio rendition,
  because VHS keeps Safari's native `audioTracks`, which then disagree with its own audio group;
  the same happens in plain Chromium with a Safari user agent and `audioTracks` turned on. With
  the Android identity the same video plays on. The clean fix is playback of HLS as `src`: a
  player in the host (hls.js, Apache-2.0, or an own one with a TS to fMP4 remuxer) on the host
  `<video>` whose playlist and segment requests go through the engine's network (the media
  service worker asked for any URL of that player). Needs a decision on the new dependency.
- Autoplay with sound (#578) differs from Chrome: the activation of the main document counts for
  all its frames (WebKit has no `allow="autoplay"` permission policy; Chrome lets an activation
  count only for the frame and its ancestors, across origins only with it), it does not carry
  over to the next document of a same-origin navigation, and there is no Media Engagement Index
  (sites often played with sound autoplay in Chrome). `speechSynthesis.speak()` needs no
  activation (Chrome requires one).
- Media controls: no overflow menu (playback speed, subtitles, chapters) like Chrome's three dots;
  `MEDIA_CONTROLS_CONTEXT_MENUS` is off for the port and would need the menu of the media controls
  in the host (#476).
- Media: a `play()` during a click of the host gives the page `play`, `pause` and `play` again
  within a few milliseconds (Chrome gives `play` once); a `play()` outside a gesture does not.
  Seen with `<video controls>` and with a page's own click handler (#552). Not yet traced; likely
  a state report of the host `<video>` sent before it applied the play command (the engine takes
  `paused` from every report, `MediaPlayerPrivateWasm.cpp`), with the gesture unlock of
  `media-unlock.ts` as the trigger.
- Clipboard writes support a single item with text, HTML and PNG (#724). A host browser may
  refuse a write after the original gesture. Multiple items are unsupported.
- Clipboard reads (#587): `navigator.permissions.query({ name: 'clipboard-read' })` throws a
  `TypeError` like Safari (WebKit has no such permission name), Chrome answers with the state.
  The host browser keeps its own say over its clipboard: Chrome asks the embedding origin once,
  Safari and Firefox show their Paste button unless the content came from the host page, and a
  host that refuses gives the page `NotAllowedError`. Checked in Chromium and Firefox, not yet on
  a Safari device. `read()` gives one item with `text/plain`, `text/html` and `image/png`, no
  other image types and no custom formats (Chrome has `web ` formats).
- Typed addresses (#435): the engine commits its error page of the failed `https://` load before
  the core falls back to `http://`, so the page shows for a moment and the failed address stays in
  back/forward before the `http://` page (Chrome keeps one entry). Falling back in the engine's
  `dispatchDidFailProvisionalLoad` instead of showing the error page would avoid both. No
  fallback timer: a host that drops connections to port 443 falls back only after the connection
  timeout.
- Downloads (#466): no Pause like Chrome; the core would need to hold the download's request in
  the engine (no reads, so the server waits) and resume it, or ask again with a `Range` header.
  A streamed download (#577) has no size in the host browser's list (the engine's expected size is
  that before the Content-Encoding), Resume or Retry there finds the stream gone (the demo's Retry
  works), and without backpressure a host that writes slower than the network buffers the rest
  in the service worker. Without the service worker, or under a Content Security Policy without
  `frame-src 'self'`, files still wait in memory until done. Under Playwright, Firefox gives a tab
  no more input after one of its downloads was interrupted (also one a server broke off), so
  `tests/demo/downloads-test.mjs` restarts the demo in a new tab after its cancel.
  Download again and Retry of the demo (#491, #511) request a download from a form POST again
  with GET. Save image as downloads the address again instead of the bytes the page shows (Chrome
  takes them from its HTTP cache), so an image whose address answers differently every time
  (a captcha) saves another picture; Copy image takes the shown one.
- Tab menu (#521): no tab groups like Chrome, and the phone layout's tab overview does not mark
  pinned tabs (#612); Mute tab mutes the tab, not the site
  as Chrome's Mute site does. No menu on the cards of the phone layout's tab overview. Close other
  tabs and Close tabs to the right put every tab into Reopen closed tab on its own, Chrome brings
  them back together.
- Touch selection: the handles of a long press selection (#625) have no magnifier like Chrome's
  and Safari's, a caret in a field gets no handle of its own (Chrome's insertion handle), and the
  ends do not swap when one handle passes the other (one character stays, like Safari). The focus
  of a long press opens no on-screen keyboard; a tap in the field does.
- `timeZone` applies only at `createBrowser`.
- Pinch zoom: `visualViewport` events only at the end of the gesture; two fingers wait for the
  page's touchstart answers even without blocking listeners (the zoom catches up with the kept
  movement, #505), where Chrome zooms at once. A late `preventDefault` on a move still cancels
  the zoom after lift (#1091).
- Without WebGL a fling or a smooth scroll ends early when content above the view grows meanwhile (300 of
  1285 px in Firefox, 2026-12-26, not new): only the scrolling tree of the compositor moves it along (#957).
- A service worker that a page unregisters stays registered when the host page is left before the page itself
  is (2026-12-27, not new): WebKit removes a registration once no page uses it, and the engine ends first.
  A reload or another page in between removes it.
- When content above the view grows in the last moment of a smooth scroll to the top, the page can end by
  that much below the top (13 px in 1 of 6 cases of `core/scroll-anchoring-test.mjs`): the adjustment
  arrives after the scroll has ended.
- A script that scrolls the page to an absolute place while the user scrolls overwrites the wheel steps
  it did not know yet, as in WebKit. Chromium adds them. A page that calls `scrollTo(0, scrollY)` all the
  time lost 100 to 500 of 2000 px in 3 of 16 loads (2026-12-26).
- Background views: `scheduler.yield()` and `postTask` are throttled like nested timers; media
  that never played with sound (no audio track, or muted since it started) pauses when hidden
  like Chrome, not after PiP (#170, #386, #555; edition.cnn.com in a background tab 1.6 cores
  before, 0.03 now), but only when the view becomes hidden: media a page starts in a view that is
  hidden from the start (a tab opened in the background) or starts again while hidden plays on,
  and the host decodes it (WebKit acts only on the change of visibility, needs a patch next to
  0042). Video muted after it played with sound plays on hidden and the host decodes its picture,
  where Chrome turns off only its video track after 10 s (a `<video>` of the host cannot drop its
  picture and keep its time running);
  discarding under memory pressure does not spare tabs with beforeunload listeners and input.
- Memory: a single page that needs more than the limit (about 1 GB in a 32 bit browser) or one
  allocation bigger than the 128 MB reserve can still crash the engine (#147, #216). On iPhone
  and iPad iOS ends the whole host page instead (all tabs lost); the 512 MB budget there (#358)
  discards background tabs early, but a single page far above it is not stopped. Android Chrome
  has no budget yet (no kill seen so far). Above the budget memory counts as short only while the
  malloc area stays full after a release (#497): the area never shrinks, so before one heavy page
  (CNN at a phone's pixel ratio 3, about 530 MB) made every later growth drop the compiled JS and
  the page left last and show the message with one tab. With no background tab left to discard
  and memory short the demo says that the page uses the memory (#373), again at every growth by
  32 MB.
  News sites with their ads reach the budget with two tabs (#417): on an iPhone 16 with the
  shared profile (consent given, so all ads load) nzz.ch alone holds 331 MB of malloc in use (JS
  heap 59 MB), The Guardian 267 MB after releasing everything, so nzz.ch plus one more page
  passes 512 MB with the area about as full as it is big (no leak, no fragmentation worth
  speaking of). Without the budget the engine froze silently at 775 MB of engine memory after
  three such tabs (2026-11-06; earlier iOS ended the page at 1.15 and 1.36 GB, and a freeze on
  spiegel.de at 1.1 GB on 2026-11-03), so the budget stays. Lower only with lighter pages: most
  of the malloc in use is many small blocks of DOM, style and JS of the page and its ad frames,
  JS heap slabs and decoded images; tile buffers waiting for the compositor add up to 20 MB at a
  phone size while a page paints.
  spiegel.de alone (2026-11-18, iPhone 16 with iOS 18 and locally at 393 x 852 with pixel ratio
  3, shared profile with consent): 290 to 300 MB of malloc in use after its load and 350 to 390
  MB after scrolling the front page, the area 360 to 520 MB depending on the ads; one run on the
  phone reached 532 MB and said "Memory is almost full" with one tab although the second release
  freed the area to 354 MB in use (now `moderate`, #618). A walk over the malloc chunks after
  releasing everything (spiegel.de, 265 of 387 MB of area in use): 4 MB per thread stack (8 MB
  for the engine thread; 8 threads on `about:blank`, 16 on spiegel.de; almost untouched, so they
  count in the area but hardly in what iOS counts), JSC's 64 KB marked blocks in 2 MB slabs
  (about 90 MB for 35 MB of live JS heap; after scrolling 120 MB for 77 MB), and about 90 MB of
  small blocks of DOM, style and layout. Since #651 marked blocks are 16 KB as on other platforms
  (patch 0183, in slabs of 512 KB; the block size followed `CeilingOnPageSize`, 64 KB for an
  unknown CPU) and threads that run no JS get 1 MB stacks (patch 0182).
  What iOS ends is the footprint of the whole Safari page, and most of it is outside the engine
  memory (2026-11-12, iPhone 16 with iOS 18, BrowserStack; a page fills memory with
  incompressible data until iOS ends it, so the room left is what the page did not use): a plain
  page ends at about 3.9 to 4.3 GB, and one shared WebAssembly memory grown to 4 GB and filled
  ended nothing. The demo idle on `about:blank` leaves 2.6 to 3.1 GB of it, with CNN loaded for
  60 s (engine memory about 650 MB, consent not given) 64 MB; with `gpu=0` 352 MB, with
  `BL_JIT=0` 672 MB, with both 1440 MB (one run each, the end varies by about 400 MB). So the
  JIT's modules compiled by the host and the GPU raster's textures cost about 0.3 to 0.7 GB
  each on CNN, and some 2 GB are neither the engine memory nor those. In Playwright's WebKit on
  Linux the core host page holds 1.5 GB idle at pixel ratio 3 against 0.95 GB at ratio 1, about
  0.5 GB of it white pixel buffers that grow with the square of the ratio, also with `gpu=0`; not
  found yet whose. Open: break the host side down further and lower it (a code budget for the
  JIT's modules, the textures, those buffers); the 512 MB budget of the malloc footprint only
  stands in for it. Since #525 the engine of a page that is left ends also into the
  back-forward cache, its memory takes a smaller reservation when 4 GB of address space are not
  free (the restart that failed with `Engine start failed: RangeError: Out of memory`, and a new
  demo in a tab whose earlier demo Safari kept, which hung at "Starting engine"), and the demo
  brings its session back when iOS ends the page (#526). Back from the cache the new engine's
  tabs are the ones on screen (#541: before, `destroy()` of the ended browser returned at once,
  so the old views' canvases stayed in the page, the old tab in front covered every tab and
  pushed the new one below the screen, and only a reload helped). Since #770 a left engine gives
  its memory back in Safari too, also in the back-forward cache.
- beforeunload: the host tab asks on close once a view with a listener had input, even if its
  handler would not ask; listeners only in iframes do not ask on close.
- WebAssembly: shared memory in modules (threads) and JSPI (#153; `validate()` says false, so pages
  take their variant without; a shared `Memory` for scripts alone works, #776); cycles between page and module are freed only with the page or worker.
- CSS: `url(#...)` and SVG filters on the CPU; filtered layers with children, masks or video
  recompute every frame; a layer with a blur or drop-shadow filter whose contents paint nowhere
  beyond the filter's outsets still cuts their shadows off at its box (WebKit keeps no visual
  overflow without the outsets, #442); `interpolate-size`; Paint Worklet scripts are classic (no
  `import`/`export`) and runtime errors reject differently than in Chromium.
- Graphics: WebGL frames through `readPixels` in Safari and where the host runs WebGL on the CPU (#920),
  frames of an `OffscreenCanvas` in a worker always, tiles painted on the CPU (Skia's GPU painting exists upstream, but
  `LayerTreeHostWasm.cpp` passes no GPU context; not measurable without a real GPU, #224), timer
  queries, queries and
  transform feedback across context switches, WebGPU. Views that lost the GPU while compositing
  stay without layers (new views get them again); a WebGL page that does not draw notices a loss
  only at its next draw.
- Media: EME (DRM), MSE in workers (#121), WebCodecs frames as textures, WebRTC traffic through
  the relay (TURN), insertable streams. A sent track's engine sink stays until `stop()` or until
  its source ends; MediaRecorder errors while fetching data do not reach the page as an event. A
  muted autoplay video briefly reports `pause` and `playing` again right after loading (Chrome
  does not). A transparent video the host shows behind the view canvas (overlay, #232) shows the
  host page through its clear parts instead of the page content under it; only copied frames
  keep the alpha (#442). A fix would find the alpha in a decoded frame and refuse the overlay;
  no media API tells it. In Safari hosts VP8 and VP9 with alpha are opaque, as in Safari itself (#939).
- Service workers: Push, Background Sync, Background Fetch, a `fetch` event for `sendBeacon()`. A worker stops as soon as the last
  client of its origin is gone (WebKit's behaviour without its process termination delay, which
  Safari has at 10 s and Chrome keeps a worker 30 s idle), also with a request it just started or
  a message event it extends with `waitUntil()`: a worker that reports after
  `WindowClient.navigate()` took the window to another origin loses that request
  (`serviceworker-test.mjs` logs the outcome instead).
- Network: WebTransport, streams as request body, Storage Buckets. Fingerprint (#667): OpenSSL's
  extension order and point formats (JA3 and peetprint differ from WebKitGTK's), no TLS 1.0 and
  1.1 offered, no RFC 7540 priority in HEADERS frames, `Host` first and `Connection` last on
  HTTP/1.1; the TCP/IP fingerprint is the relay's.
- Storage: localStorage reaches SQLite 100 ms after a change (#303), a change in the last 100 ms
  before the tab closes can be lost; with `/data` in memory (second tab) uploads sit in WASM
  memory. WebKit's memory cache is shared by all views of a running engine, only the HTTP cache
  is partitioned (#213).
- Measurement: layout shift and long animation frame entries, IdleDetector,
  `document.featurePolicy`.
- UI: drag and drop outside a drop target opens nothing (#125; Chrome loads the link or file in
  the same tab, deliberately not here because an accidental drop would replace the page). A drag
  out of the page reaches the embedding page as untrusted drag events, so a text field there
  inserts nothing unless the page does it in `drop` (#534).
- Devices and identity: passkeys (WebAuthn has no authenticator, #298), password credentials,
  Payment Request, Web MIDI/USB/HID/Serial, WebXR.
- Accessibility (#960): checked by the elements, axe-core and the browsers' own trees, not yet with a
  person and NVDA, JAWS, VoiceOver or TalkBack. Known gaps: text next to a link or a bold word is an
  element of its own, so a screen reader that goes line by line can stop at each. Tab entering
  from outside skips a negative tabindex (#1170) but uses tree order even for positive tabindex
  values. Also, on hosts with a mouse
  the elements take no pointer, so reading what is under it finds the canvas; an element that a
  scroll box inside the page hides comes into view with a press or the focus, not while reading;
  `Element.ariaNotify()`, spelling errors, text selected outside fields and the addresses of links
  are not passed on; tooltips do not show over the elements of a touch device; of a page with more
  than 5000 nodes only the part around the view is there, of a view with more the first 5000, and where
  the part has too many, elements without a size are left out first; roles and content that WebCore
  itself keeps too long (seen with random changes on extreme pages) are wrong in the mirror too.
- Extensions: no blocking or observing of requests (an engine export for WebCore's content
  extensions or a URL filter; for privacy, not speed: refusing the 3500 hosts of an ad server list
  at the relay changed the load times of CNN, weather.com, Spiegel, NZZ, Yahoo and 20min by no
  more than their spread, 2026-11-01), scripts not in workers,
  in already open documents or in `about:blank` frames.
- Core API: console messages of shared workers reach no event.
- Forms: Down in an `<input list>` without an open list does not open it (Chrome does; WebKit
  passes the key only to an open list), and Enter while the list is open without a highlighted
  entry closes it instead of sending the form (like Safari, #403).

## Test coverage

- "Target crashed" in Firefox before 162 after the end of an engine was a bug of Firefox that needs a
  debugger on the page (#890). The suites run with 162 now (#974); users of older versions meet it only with
  open DevTools.
- `packages/ui/test/browser.mjs` fails in Firefox, also with Playwright 1.63 (5 of 5 runs each): a list that
  opens under the mouse takes the row there as chosen. Not analysed.
- Two engines in one content process, Firefox 155 and 162 without a debugger (2026-12-25, a small page,
  4 GB container): no crash in 40 second tabs opened and closed next to a running engine, 40 starts
  after a crash of the engine, 60 starts after its end and 40 reloads, each per version. Tabs kept open
  add about 0.43 GB each, and the kernel ended the process, with all its tabs, at the seventh engine.
  The tests in Firefox therefore need memory: `storage-test.mjs` ends at its second tab with 3 GB and
  peaks at 3.2 to 3.8 GB with 4 GB, and `demo/ui-test.mjs` runs out of 4 GB near its end, with the
  engines from before and after #890.
- `demo/zoom-test.mjs` sent an entire view back through Playwright when opening a tab. Firefox
  used over 6 GB in one content process. The test now returns only the view id (#1082).
- `storage-test.mjs` in Firefox: `clearStorage()` right after `destroy()` was refused once in 16 runs
  (`NoModificationAllowedError`, 2026-12-25), also seen before #890. Not analysed; probably a file handle
  of a worker that is just ending.
- Safari on iPad 10 and iPhone 15 (BrowserStack, 2026-12-12): a first script sometimes
  failed with a RangeError before registering its click handler. The probe took cold frames for
  a full stack; frames of a known size do not depend on the tier (#749).

- The core tests for closed views return only the view id across Playwright (#721).
  On 2026-12-12 the closed view test in Firefox and Chromium measured the JS heap
  falling from 91 to 0 MB in 2.3 s without a forced collection after the close.
  The media test checks fullscreen bars above or beside the video as the window resizes.

## Open: tests and operations

- Safari on an iPad 10 aborted the engine once on the first load of Wikipedia's WebKit
  article (BrowserStack, 2026-12-12, engine e8e995f48701). After Restart the article
  rendered, as it did on three more loads and in a fresh device session. The console
  reported maximum call stack errors before the abort, also seen on an iPhone 15 without
  a crash. Probably timers during a synchronous request (#748) or the stack probe (#749).

- `jsc` shell (2026-12-07): WebKit's `JSTests/stress/intl-datetimeformat-language-change-mid-construction.js`
  aborts in about one of ten runs without the JIT and one of three with it (#692): a GC that the
  heap's collector thread conducts while a `$.agent` thread runs calls `Thread::suspend` in
  `MachineThreads::tryCopyOtherThreadStacks`, which aborts in WASM (patch 0002). Not analysed
  further: which thread is in the heap's thread group, and whether the engine's workers can get
  there.
- Firefox (Playwright, xvfb, 2026-11-11 local): in `tests/core/close-while-painting-test.mjs`
  every new view of its page (12 layers of 2400 px with blurred shadows that repaint every 50 ms)
  takes about 33 s, closed or not, the same before and after #514: its first request and the
  deferred chunks its threads need wait that long and the host's console arrives in batches, so
  the host page seems to be blocked. Chromium takes well under 1 s; the test opens only 4 views
  in Firefox. Not analysed yet.
- Real devices 2026-11-03 (BrowserStack): on a Moto G71 one Chrome tab crash during a reload of
  20min.ch (not again in 3 heavy and 5 light reloads; the renderer holds about 0.9 GB with such a
  page). Fast flings on busy pages (20min.ch, bbc.com, spiegel.de on a Pixel 9) left the new
  area empty for 0.5 to 2 s, sometimes the whole view: fixed with tiles painted ahead of a moving
  view (#460; bbc.com on the Pixel 9 with a local build: blank right after four swipes before,
  painted after; images that load late still come later). Samsung Internet on BrowserStack reaches no demo server: a TLS proxy
  of that device's network fails the handshake (an IP address works), not a browser-lite fault.
- weather.com in the CI compatibility job 2026-11-03: two of five runs ended in a crash ("Maximum
  call stack size exceeded" in the engine, in a deep chain of proxies). Deep recursion through
  C++ now gives the page a RangeError (#354), CI green since; its first reserve of 200 KB stopped
  Instagram, Twitch, Walmart and Facebook scripts early, 87 KB since #374 (94 KB in bytes since #500). A one-character `replace` on a
  string built by 100000 appends crashed the engine the same way (Temu's bot check), fixed (#368). Its load event comes after 93 s on
  the CI runners (US) and after 6.8 s from Switzerland (2026-11-03), probably other content there.
- walmart.com showed its error page in about one of three loads (2026-11-11): its webpack runtime
  maps chunk names with 539 nested conditionals, and the parser's recursion for them ran out of
  machine stack when a microtask compiled it; conditional chains now parse without recursion
  (#499: 0 of 6 loads with the error, 2 of 6 before; chains of 5000 and more work, before 575). The same work
  found three engine faults: a literal nested about 600 deep (`[[[...]]]`, `{a:{a:...}}`) kept
  the engine thread busy for good (#499), and the code of a long `===` chain (4518 levels) or a
  second deep `||` chain in the same task crashed it (#500); both give a RangeError now. Still
  open: recursion through C++ (a getter calling a getter, proxies, `toString`, a `sort`
  comparator, a `JSON.parse` reviver) stops after 285 to 560 levels (Chromium 900 to 5800 in
  its own pages): Chromium leaves a worker about 500 KB of machine stack and each such level
  takes about 1.1 KB in eight WASM frames (`callGetter`, `JSC::call`, `executeCall`,
  `vmEntryToJavaScript`, `CLoop::execute` and the slow path). Calling getters and setters from
  the interpreter and the JIT like JS calls would lift it for those; the other paths re-enter
  through C++ in JavaScriptCore itself.
- Deep trees (2026-12-24, #815 to #819): nested boxes, DOM trees, regular expressions and selectors
  of thousands of levels render, are cut off at 512 levels or are refused with an error, also where
  script has used up its stack. All 87 cases of `tests/fixtures/deep-trees.html` end well on an
  iPhone 15 and in WebKit with an iPhone's 512 KB of stack. Left: heavy boxes in Safari (tables,
  inline blocks) are cut off early, on the iPhone at 91 to 306 levels, the deepest real page has 52.
  Nested grids, sticky boxes and filters are slow: 60 nested grids or sticky boxes took more than 30
  s (before these changes too), Chromium shows 1000 in seconds.
- Many blurs in one `filter` of a layer still take long without a real GPU, as each makes the area larger:
  64 `drop-shadow()` blurred by 1 px about 5 s with SwiftShader, by 20 px 98 s (2026-12-24). The compositor leaves out what
  comes after the first 64 functions (#876).
- A page that starts and ends many workers no longer grows (#941, #942, #943): 256 MB of engine memory after
  3000 workers in Chromium (before 920 MB after 1000), and an iPad 10 went on for 9017 of them (before Safari
  reloaded the tab after 700 to 1538). Open: now and then such a page (16 new workers a second) still ends
  the tab when engines ran in it before (iPad 10, Safari 27, 2026-12-26). On the way back and forth
  between two sites with the engine it ended on the fourth page, with a first version of #973 on the fourth
  and on the fifth, and 1 of 11 reloads ended it. It is the page itself: in its first seconds no
  worker has ended yet, so each new one takes a web worker of its own, and Safari gave up at 60 to 80 of them
  with 460 to 890 MB of engine memory. Three reloads of a page without workers were fine.
- With Media Source a WebM whose header gives the start of its last frame as its duration ends there in the
  host, up to a frame before the page's `currentTime` (2026-12-26, 5 of 45 clips recorded by Chromium 161,
  which rounds that duration): the header's duration reaches the host after the data and cuts the frame.
- A turned layer that moves can leave a few pixels behind at the edge of a damage tile (2026-12-25, not
  new): one dark line of about 10 pixels in 192 random changes. Cause open.
- In Safari a view that changes its size while the host page is busy can show its picture squeezed or
  stretched for that moment (from reading, 2026-12-25, not new): its canvas takes the size of each frame, which
  Safari sets later than the picture (#929 cured it for the damage tiles, whose canvases keep their size).
- In Playwright's WebKit without WebGL a view sometimes stops painting after about 30 s, a resize and a
  change right after it (7 of 20 rounds of a test, 2026-12-24). The page itself goes on. Cause open.
- Safari 26.4 on macOS now and then computes something else than the engine's WebAssembly says: it lost
  the upper half of a constant vector (`i8x16.shuffle`) in the code of a curve, only in the engine
  (2026-12-25, #917), WebKit on Linux never. The code of Skia that computes the points of paths and the
  sizes of masks, glyphs and filters has none any more. Other code has and may go wrong unseen: Skia's
  loops over pixels (blurs in `SkMaskBlurFilter.cpp` and `SkBlurEngine.cpp`, smoothed clips in
  `SkAAClip.cpp`, copies of glyphs, scaled images, the raster pipeline), where a lost half is mostly a
  wrong color, operations on paths (`src/pathops`), the corners of what the GPU draws
  (`GrQuadUtils.cpp`, tessellation), and vectors in WebKit itself (FreeType's outlines, WebCore's rects, the search in strings).
  It also never ended a wait of 1 ns now and then (#919); other waits with a time limit are not known to
  hang.
- Without WebGL 2 a box whose `filter: url()` has a primitive with a subregion in percent (`feFlood` with
  `x`, `y`, `width` and `height`) is not painted, and `feFlood` is too dark there (2026-12-24, not new).
  With WebGL 2 both are right; SVG elements with such a filter are painted.
- Edges of turned layers (#900, #901, 2026-12-25): contents of a composited layer that end exactly with a
  turned `overflow: hidden`, scroller or CSS mask above them are smoothed twice there, which leaves the
  edge a little faint. Two turned layers side by side show a faint line between them, as in Chromium.
- A composited layer whose size is no whole number of CSS pixels misses up to one at its right and bottom
  edge, turned or not (2026-12-25, not new): its tiles cover only whole ones. A box of 99.5 px is 198
  instead of 199 device pixels wide at ratio 2, one of 120 px at 50 px 149 instead of 150 at 1.25.
- A page that draws a video in its `seeked` event gets the frame of before now and then in Safari on
  iPhone, as in Safari itself (2026-12-25, iPhone 15: 6 of 48 seeks here, 9 of 60 in Safari alone; 500 ms
  later the right one is drawn). Safari sends the event before its video output has the new frame.
- In Safari on a Mac the picture of a paused file can stand still for every later seek until it is played
  again, with the right time (2026-12-26, BrowserStack, Safari 27): 49 of 60 quick seeks before #938, 41 of
  60 after it, in other loads from the first seek on or never. Neither the frame callbacks, nor `VideoFrame`,
  nor the view canvas over the video is the cause, and seeks to another frame and back do not help. The same
  page without the engine did not show it that day (0 of 40, with a frame callback waiting single wrong
  frames), the day before Safari alone did (32 of 32).
- A video of a server without ranges can stay at a frame before its last in Chromium on a loaded machine,
  as without the engine (#937).
- On an iPhone `currentTime` in the `pause` event can be up to 0.2 s ahead of the frame (2026-12-25): iOS
  starts a playback that much later than the engine counts. The next report of the host corrects it.
- Firefox moves the time of a paused video now and then more than 200 ms after the pause (2026-12-25, 1 of
  160 pauses by 1 ms, once by 45 ms on a loaded machine); `currentTime` of the page then stays behind.
- Firefox's `<video>` sometimes sends no `ended` when it is resumed within about 0.1 s of its end
  (2026-12-25, also without the engine). A looping video of a page then stays at its last frame until
  it is played again; Firefox's own `loop` goes on.
- Playwright's WebKit on Linux paints on the CPU here, and there an animation that stops can stay at a
  frame before its last until the next change (2026-12-24, after 5 of 8 stops on a loaded machine, once
  with "no rendering update for 2 s"). Chromium and Firefox without WebGL do not. The cause is open.
- A text field that gets its focus ring back when its view is shown again is not repainted
  whole (local, 2026-11-18, found by `damage-test` "changed while hidden"): rows of the old
  unfocused border stay at the top edge of the ring, with and without damage tracking, in 32 to
  96 px wide pieces along tile columns (x 224 to 255 in every run, up to 319 when no other paint
  touched that tile afterwards; a copied video frame in the same tile had covered it, so its timing
  decided how much stayed old, #608). Not a matter of damage tracking: the test now takes the focus
  from the field before that step. Before, in about one of three runs the selected text differed
  in 45 pixels from the reference (#454).
- Firefox CI 2026-11-03: `ui-test` once "Page crashed" at the navigation after the 9 s script
  timeout check (3 of 3 local runs and the rerun clean).
- `cache-threads-test` (local, 2026-11-15, Chromium, in a full core run on a loaded machine): once
  the engine aborted (`RuntimeError: Aborted()`, "every writer finishes" null); 6 runs alone after
  it clean, also 5 with the engine before. Not followed further.
- Firefox 155 (CI job reports without blocking): `compositing-test` CPU painting after a GPU
  loss without the compositor thread (only with `compositing=0`, an expert setting): the engine
  presents the right CPU frame at once (checked in the worker: the scratch canvas has the new
  color), but Firefox shows white until the context is back. Neither the source of the
  `ImageBitmap` (`transferToImageBitmap` of a 2D canvas, `createImageBitmap` of `ImageData`) nor
  the size handling changes that. With the compositor thread (the default) the screen shows the
  CPU frames after a loss; probably because there the worker that lost the WebGL context is not
  the one that presents. Not worked around (#334); `compositing-test` skips this check in Firefox. Now and then in CI (auth, clipboard, background tests)
  an engine worker loaded for about 60 s and then failed: the core's service worker waited in
  `activate` for `clients.claim()`, which waits for the new worker, whose script request waits for
  the activation. Fixed (#301, locally 0 of 8 runs instead of 1 of 5); a worker that does not
  load is now replaced (#543) and logged (`[workers] engine.js did not load into a web worker`). Closing or reloading a tab right after a
  change lost it in Firefox (#275): fixed for all browsers (#302, #906).
- Safari on iOS closes a tab without telling its page, no `pagehide`, no `visibilitychange` (iPhone 15,
  2026-12-25, `window.close()`): what a page stored in the last
  moment is lost then (localStorage commits after 10 ms, in a page that changes it all the time every
  50 to 100 ms, then its log is written, #906).
- Leaving while the script of a page runs still waits 0.7 s and loses its last changes of localStorage:
  the engine thread cannot commit them meanwhile (Chromium, 6 of 6 leaves with a script of 1.5 s, #906).
- One of 245 leaves in WebKit (Playwright, loaded machine, 2026-12-26) lost all that a page had stored
  since its start, about 1.5 s of all three stores, when the next start was left again at once; the
  databases were whole. Not reproduced, cause not known (#906).
- In Safari a host page whose localStorage is full loses the last 50 ms when it is left, also of complete
  transactions of IndexedDB: the engine cannot write then, and the host has no room (#906).
- WebKit (Playwright 1.63 in its Docker image, locally, #293), 2026-10-28: of the core suite 13
  tests pass, of the demo suite 6; the failures come from the image (no WebGL, OPFS,
  `MediaRecorder`, fake camera, grantable permissions, `DeviceOrientationEvent` constructor, routes
  of worker requests) or from frames of a view without the compositor while another view's dialog
  blocks the engine thread (WebKit shows a worker's canvas frame only at the end of its task).
- Firefox frees the documents a tab left only when memory runs short: a page with a 200 MB
  buffer loaded every 1.5 s in one tab grew its process to 5 GB (also without Playwright), an
  engine page grows by about 270 MB per load up to about 4.4 GB, then Firefox frees them all
  (#291). Chromium frees them right away (the renderer goes up and down between 0.4 and 1.6 GB).
  `cache-test` still opens a new tab between some of its sections (#288).
- `devices-test.mjs`, rarely in CI: the view stops rendering (no media query events, the page
  keeps its scroll position) while scripts still run, and every check after it fails. A view
  without a rendering update for twice 2 s now logs the state of its frame pipeline ("no rendering
  update for 2 s") and asks for the frame again; the compositor logs a frame that only its timer
  brought. On 2026-10-28 it showed the compositor 5 s in phase 13 (`flushCompositingState` of the
  layers, LayerTreeHostWasm.cpp): it waits for the lock of a `CoordinatedPlatformLayer` that another
  thread holds (not the engine thread, which logged it; scrolling or tile threads), after the
  page switched to the dark color scheme. On 2026-10-29 again 4 s in phase 13 but not in
  phase 131 (waiting for a layer's lock), so it waits inside a flush (the root layer, a backdrop's
  lock, or the update lock of a backing store, which `waitUntilPaintingComplete` holds while tiles
  paint); the log line now names the layer being flushed (-1 the root layer). 2026-10-29 again:
  layer 6 of 8, so the compositor holds that layer's lock and waits inside its flush (the
  backdrop's lock, the backing store's update lock in `takePendingUpdate`, or a buffer it
  drops); the lock order of the engine thread (parent, then child or backdrop) matches. Patch 0062
  records the step inside the flush; the next stall (2026-10-29) showed layer 7 of 8 at step 0,
  after its flush: `hasPendingBackingStoreTileUpdates` takes the layer's lock when the layer has
  no Skia target yet (its flush had nothing to do), so another thread holds that lock for
  seconds. Phase 132 now logs that case with the layer. The next one (layer 1 of 8, step 0)
  had no phase 132, so it waits right after a flush in `hasPendingBackingStoreTileUpdates` or the
  append (malloc); phases 133 and 134 tell them apart. It always follows a touch fling and a
  wheel scroll back to the top, and came in 4 of the last 8 CI runs. Since the split engine
  (#238): a stop at a place that cannot block fits a thread that reads a chunk of deferred code
  itself with a synchronous request that never ends; such reads taking over 1 s are now logged,
  and in workers the request gives up after 30 s and tries again. 2026-10-30: layer 5 of 8 at step
  0 in phase 13, not 133 or 134: before the layer's flush started, where nothing waits; phase 135
  now marks the call of the flush itself. 2026-10-31: phase 135 for 4 s at layer 6 of 8, step 0:
  the thread stopped between setting the phase and the first statement of
  `CoordinatedPlatformLayer::flushCompositingState` (in engine.wasm, no chunk to load, the step is
  inlined there). Nothing of ours can wait there. In Chromium `devices-test` now records a CPU
  profile of all threads when the engine logs the stall (`build/e2e-devices-stall.trace.json` in
  the artifact `e2e-core-screenshots-chromium`). Not seen in the 14 CI runs since the new touch
  fling and touch scrolling (#313, #314) up to 2026-10-31, which changed the scrolling it always
  followed, nor in 44 end-to-end jobs of 11 main runs up to 2026-11-02.
  2026-12-25 again in `damage-test` in Chromium on a machine with a load of 30 and more: phase 3 for 5 s,
  where nothing of ours waits, and phase 14 for 4 s, where the compositor does wait: for the end of the
  painting of a tile it takes over (`waitUntilPaintingComplete`). Once the view went on, once it stayed
  behind for the rest of the test.
- The stall log of a view whose compositor never ran (in sweeps a popup of yahoo.com and new
  tabs the host gave no frames) printed the seconds of the monotonic clock as the phase's duration, about
  1.79e9 s; it now counts from the start of the view's scene (#402, `frames-busy-test`).
- Pages with layers in a view that paints without them (#306): view transitions made them, on
  codepen.io too, and no longer do (#863). For airbnb.com, soundcloud.com, chatgpt.com and
  outlook.live.com it is not proven that this was the cause, they get none today. The engine would
  still log such layers and paint them flattened.
- `storage-test.mjs` in Firefox, twice on 2026-10-31: `localStorage` written 400 ms before a crash was
  gone (its 100 ms timer of the engine thread came later); the test waits 1.5 s now.
- `profile-test.mjs` (demo) in Firefox, on 2026-10-31 and 2026-11-01: with the profile server
  unreachable a `localStorage` value written seconds before was gone after the reload (cookies
  and IndexedDB were there); the reruns passed, 0 of 7 local runs (also on one core). Its commit
  log (#302) would only drop it on a base mismatch; the test now lists the device's
  `localstorage` files when it happens.
- `settings-test.mjs` (demo), once on 2026-10-30: right after a restart `getFile()` of an OPFS
  file the page had written before failed with `NotFoundError`, although `getFileHandle()` found
  it (FileSystemStorageWasm.cpp); the next runs passed. `storage-test.mjs` in Chromium on
  2026-11-01, "new profile": the OPFS part of the page failed with `NotFoundError` right after a
  reload (0 of 6 local runs); its result now names the step. `settings-test.mjs` in Chromium on
  2026-11-01 again, after a restart: reading `kept.txt` failed although `getFileHandle()` found it;
  that page now names the step and the message too. WebCore reports any file it cannot
  size or open while reading a `File` as `NotFoundError`, and WasmFS reads through `getFile()`
  of the host's OPFS, which fails while a sync access handle is open on that file.
- reddit.com on an iPhone, once in two runs: `Element.clientWidth` lays out, the post layout tasks
  update the widget positions and lay out a frame again, whose `performLayout` aborts on its
  first release assert (the document is in a render tree update). Not reproduced in Chromium, not
  in 6 runs on an iPhone 16 on 2026-11-01 (3 of them with the JIT and the slabs, scrolling).
- Damage regions (#574): moving five animated squares between rows five times left 206 region
  canvases in Firefox and 1118 in Chromium. A request could include the same key among new and
  dropped regions. Only current damage asks for a canvas now and recent allocations keep their
  slots. The same runs stayed at or below the limit of eight.
- Hidden views in Firefox (#1081): in 5 of 103 runs of the moving box the base canvas alone
  was white. The box was in the complete frame every time, but in 80 runs its host animation
  still moved. With the animation held, all six samples of each of 105 hidden frames showed
  the box at the same position. In the same run all 105 moved after showing the view again
  (six samples starting after 500 ms). An earlier probe starting after 110 ms missed the box
  in the first sample of one of 105 runs. The next sample showed it. Disabling host layers
  did not prevent such misses. The check reads the complete frame including tiles and layers.
- `background-test.mjs` in Firefox with the compositor: the frames per second of a visible view
  vary between CI runs (4, 13, 27, 37, 47; without the compositor about 50), once below the limit.
  Locally (Firefox 155 under Xvfb, 2026-11-02) 39, 56, 59 and 58 with the compositor against 46 to
  59 without, 4 of 4 runs passed: the low values come from the loaded CI runner.
- Flaky under load: `cache-test.mjs` (small quota cleanup), `mediastream-test.mjs` (recording
  sometimes short), in Firefox once a white
  view in `paintworklet-test.mjs` without compositing, the memory check of `wasm-test.mjs`, "animation runs while JS blocks" in
  `compositing-test.mjs`, the hang checks of `ui-test.mjs`, `serviceworker-test.mjs` in parallel.
- Without tests: the sample count limit in fMP4 (`trun`), GC cleanup of host objects other than
  WebAssembly, Set-Cookie on a service worker update, the write timeout of databases (#180).
- The `profile` volume on the server has no backup.

## Later

- **Profile**: one profile per server, no login, no end-to-end encryption, files unencrypted on
  the server (so only internal or with a token). Planned: login with passkeys, several profiles,
  encryption in the browser (WebCrypto), versions to roll back. Sign-ins in big IndexedDBs
  (WhatsApp Web, Telegram Web) do not follow to other devices; changes of the last seconds before
  closing reach the server only at the next start of that device.
- **Navigation policy**: a host hook to allow, block or redirect navigations of the pages.
- **Engine from a CDN**: a same-origin worker trampoline so the large files can come from another
  origin.
- **WireGuard**: `WireGuardTransport` (user space TCP/IP and WireGuard in WASM, UDP over Wisp), so
  sites see another network than the relay's datacenter IP.
