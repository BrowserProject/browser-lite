# Compatibility with real sites

The site list is `tests/compat/sites.txt`. CI loads it in the job `compat` (informational, foreign
servers fail now and then) and writes a table into the run summary. Screenshots are in the
artifact `compat`, named by host and path (`build/sites/<host>_<path>.png`).
When the host browser dies during a site (a crash, the kernel's out of memory killer), that site
reports `host browser died` and the run goes on in a new host browser (#396).
A failure of the test's own host page is not the site's: `host page failed` (its load failed, for
example `ERR_NETWORK_CHANGED`), `host page did not start` (its scripts did not run within 30 s) or
`engine did not start`, each at once instead of after the time limit (#430).

A completed navigation can still be a challenge, a block, a site error or a consent screen.
The summary and `WARN` lines flag known titles and the untitled network block message (#719).
These hints do not change the engine verdict. Check the screenshot and interactions separately.

The [longer flows](flows.md) compare interactions, timings and errors in browser-lite,
native WebKit and Chromium. They include the editor checks below.

## Copy in editors on 2026-12-28

[ProseMirror](https://prosemirror.net/examples/basic/), [Lexical](https://playground.lexical.dev/)
and [Monaco](https://microsoft.github.io/monaco-editor/) put both text and HTML on the host
clipboard with patch 0430 (#1100). In Chromium, allow the host to write the clipboard. In the
editor type Zebra, select the last two letters with Shift+Left twice, copy, press Right and
paste. On the engine of eafafd19 the clipboard lacked plain text after copying from ProseMirror
and Lexical. Pasting back into the rich editor could hide that loss. Monaco received empty text
and did not insert the copy. With the patch Monaco showed Zebrara, also two copies of the
selected text after a Japanese composition. CodeMirror's plain text copy worked in both runs.
[The clipboard test](../tests/core/clipboard-test.mjs) checks both orders of the formats.

## Device checks 2026-12-13

Serve [device.html](../tests/fixtures/device.html) and
[scroll-list.html](../tests/fixtures/scroll-list.html) over HTTPS and open each address
inside the demo. On the first page tap Run tests. Expect click, history #ok, Wasm 42,
worker 42, IDB ok and fetch 200. The second scrolls a list of 500 rows to y 1573. It reports
guest animation callback intervals after discarding the first 10 of 120 samples.
Each run measures callback timing only. Screen refresh rates and host load vary.

On BrowserStack with the engine of b34e512 all seven configurations passed the tap and API
checks and reached y 1573. The Wikipedia and GitHub columns report whether the WebKit article
and this repository rendered. They do not cover sign-in or other interactions.

| Host | Median / p95 (ms) | Wikipedia | GitHub |
| --- | --- | --- | --- |
| Moto G71 Chrome | 18 / 39 | Rendered | Rendered |
| iPhone 15 Safari | 17 / 19 | Rendered | Stack overflow |
| Galaxy S25 Samsung Internet | 33 / 35 | Rendered | Rendered |
| iPad 10 Safari | 17 / 25 | Rendered | Rendered |
| Windows Firefox | 6 / 13 | Rendered | Rendered |
| macOS Safari | 16 / 22 | Rendered | Rendered |
| Pixel 9 Chrome | 17 / 24 | Not checked | Not checked |

The iPhone reported maximum call stack size exceeded and offered a restart on GitHub.
A second session passed both fixtures again. CI on b34e512 reported 48 of 54 real
site checks without warnings. Both Reddit addresses were blocked, npm, Medium and
Ricardo showed challenges and eBay returned an error page.

### Earlier checks on the same day

On Moto G71 Chrome and iPhone 15 Safari (BrowserStack) a tap ran a history update, IndexedDB
write and read, a fetch, WebAssembly and a worker both initially and after two host reloads.
Wikipedia's WebKit article loaded on Moto G71. On iPhone the engine aborted repeatedly after
navigation. One stack showed Node.replaceChild, ContainerNode::removeChild, renderer teardown
and the RenderTreeBuilder constructor. Later loads succeeded with the guest JIT both off and
on. This does not establish a cause or a fix.

## Device checks 2026-12-12

With the packaged engine of 97f514f on BrowserStack, Wikipedia and GitHub rendered on Moto G71
Chrome, iPhone 15 and iPad 10 Safari and Windows Firefox. The tablet and desktop switched back
to Wikipedia from a second tab. Both phones showed Hacker News and the YouTube consent page.
On iPhone the first YouTube launch returned to GitHub (#717), a retry reached the consent
page. Safari logged RangeError messages on Wikipedia despite showing the article. These checks
do not cover sign-in or video playback.

On the ABI 53 diagnostic build an iPad 10 and a Galaxy S25 (Samsung Internet) ran a
test page through a tap, pushState, WebAssembly instantiation, an IndexedDB write and read
and a same-origin fetch. OpenStreetMap showed tiles on the Galaxy. Safari on iOS 16
(iPhone 13) could not compile the first v128 type of the engine (#725).

In a separate Safari check on iPhone 15 and iPad 10 the first script could fail while
the markup rendered. With the stack probe warmup (#726) both ran a button handler, a
WebAssembly function and a worker, read back IndexedDB data and fetched the page.
The Moto G71 and Galaxy S25 also passed these checks with 8598b3f.

On iPhone 15 and iPad 10 Safari, GitHub sometimes failed on reload with a stack overflow
in style or layout. Serve [nested-layout.html](../tests/fixtures/nested-layout.html) over
HTTPS and enter its URL in a fresh demo. It reads clientWidth from nested blocks directly
and through 24 script calls, allowing paint between batches. In tests with 4d577d4 the
last completed depth was 80 before the next batch of 96, including with BL_JIT=0 on iPad.
The exact depth varies with compilation. Neither disabling the guest JIT nor a preliminary
layout reliably prevented the crash. After Restore without loading (#727), both devices
opened a fresh tab and passed the tap, history, WebAssembly, worker, IndexedDB and fetch checks.

## Identity

Pages see one browser: a WebKit browser on Linux like GNOME Web (Epiphany), that is WebKitGTK of
the WebKit version in `versions.env` (#667 in [decisions.md](decisions.md)).

- User agent, the header and `navigator.userAgent`: WebKitGTK's `Mozilla/5.0 (X11; Linux x86_64)
  AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15` (its `UserAgentGLib.cpp`;
  on a WebKit update the engine's default follows that file). Like WebKitGTK the sites of WebKit's
  user agent quirks (`UserAgentQuirks.cpp`, #671) get the form it gives them while site specific
  quirks are on: a Mac platform (PayPal, WhatsApp, Chase, Outlook, Atlassian, DuckDuckGo, Yahoo and
  Taobao on desktops, ...), a `Chrome/300.0.0.0` token (Google Docs, Bank of America, Typekit,
  SoundCloud, www.apple.com, Xbox Play, rts.ch, ...) or Firefox's (Red Hat Bugzilla, Bilibili,
  GeForce NOW); in the request header, `navigator.userAgent` and the site's workers, `platform`
  stays. `appVersion` is the same without `Mozilla/`, `platform` is `Linux x86_64`, `vendor`
  `Apple Computer, Inc.` (WebKit's on every port), `userAgentData` does not exist.
- APIs: what WebKit has. None that only Chromium or Firefox have: no `window.chrome`,
  `scheduler`, `navigator.vibrate`, `getBattery`, `keyboard`, `connection` and `deviceMemory`, no
  `EyeDropper`, `WebSocketStream`, `ImageDecoder`, File System Access pickers or
  `webkitRTCPeerConnection`. WebKit APIs that Safari has and WebKitGTK builds without stay:
  WebAuthn without an authenticator (#298), `webkitSpeechRecognition`, WebRTC and
  picture-in-picture through the host.
- With a [PDF viewer](embedding.md#inline-pdf) (the demo), WebKit reports
  `navigator.pdfViewerEnabled` true and lists five PDF plugins and two MIME types like WebKitGTK.
  Without one the lists are empty and the flag is false (#1060).
- WebGL: `WEBGL_debug_renderer_info` gives "Apple Inc." and "Apple GPU", WebKit's fixed names on
  every port; limits and extensions are those of the host's GPU.
- `hardwareConcurrency` is 4 or 8 like in every WebKit; screen and window geometry are the
  host's (#634).
- Fonts: Noto as the generic families. Arial and Helvetica are Arimo, Times and Times New Roman
  Tinos, Courier and Courier New Cousine: the fonts Linux's metric aliases name first, with the
  widths and line heights every desktop browser has (Linux systems usually have their twin
  Liberation, #781). Names of other Apple and Windows fonts are unknown.
- Network: the TLS ClientHello, HTTP/2 settings and request headers of WebKitGTK
  ([architecture.md](architecture.md#network)).

On a phone or tablet host (its primary pointer is coarse) the user agent is WebKitGTK's mobile one,
`Mozilla/5.0 (Linux; like Android 4.4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5
Mobile Safari/605.1.15`, and `platform` is `Linux aarch64`, like GNOME Web on a Linux phone;
size, pixel ratio, touch and orientation are always the host's. There is no device emulation
(#670). Google Maps refuses the mobile user agent and WebKit's quirks have no entry for it, the
same as GNOME Web on a Linux phone (accepted, [status.md](status.md), Open: features).

## State 2026-10-30 (local)

40 further sites (Google Maps, Office, Outlook, DeepL, ChatGPT, Notion, Stripe, Airbnb, Etsy,
AliExpress, IKEA, Swiss shops and services, news, Codepen, Excalidraw, Photopea, Canva, learning
sites, GeoGebra, Desmos) load without a crash. Only here: `cookieStore` failed on every call
(Airbnb, Notion's consent manager; implemented since #304), IKEA's report-only CSP reports its
scripts (only console lines), Outlook's duplicate `let` (native Chromium has it too).
Cloudflare's challenge (Turnstile, on Moodle, Quora, Codepen from this host) passes, the
checkbox comes after about 25 s instead of about 10 s in native Chromium (its first attempt fails
inside the obfuscated script and repeats). Etsy, Coop, Reuters and AliExpress block this host's
address in native Chromium too. codepen.io scrolled faster than the engine painted its animated
background: the unpainted area showed white for seconds (now the page's background, #305).
The same 40 sites with Firefox as host (headless, without WebGL, so without compositing): codepen.io,
airbnb.com and soundcloud.com got layers and were painted flattened (#306; codepen.io's came from a
view transition, #863, the other two get none today); the rest looks like
in Chromium. chatgpt.com keeps the engine thread busy for 15 s (Chromium) to 21 s (Firefox) in
one task shortly after loading: a timer's async function, 12 of 20 s in the interpreter loop
itself with `charCodeAt` and bit operations on top (hashing, likely its proof of work); only a
faster interpreter or a JIT would help (status.md, performance). Meanwhile the page does not
react. In Firefox without WebGL the view is white for a few seconds around such long tasks,
although Firefox shows a worker's canvas frames at once (checked with a plain OffscreenCanvas);
cause open.

A third sweep (40 sites: Swiss news, real estate, universities, design and productivity tools,
shops, travel, sports, developer docs, news) found espn.com without any frame with the compositor
and the engine ending on an iPhone (backdrop filters, #308; since then it renders on both, and
open.spotify.com, rts.ch and npr.org, which stayed blank, too). fifa.com needs about 40 s until
its page shows (many scripts in the interpreter). Site errors that native Chromium
shows too (uzh.ch `$`, homegate.ch, Kickstarter's Apollo warnings) and bot checks (homegate,
TripAdvisor, Yelp, zeit.de, Expedia) aside, the rest renders.

All three lists (134 addresses) with Firefox as host and WebGL (Xvfb, like CI), engine of
0d48c8a: no crash, the pages look like in Chromium apart from bot checks and pages still loading
after 10 s (fifa.com, expedia.com).

iPhone (iOS 18, BrowserStack, engine of 0d48c8a): Wikipedia, YouTube, Google, amazon.de,
srf.ch, GitHub, Airbnb, ChatGPT and Spotify load without a crash; reddit.com ended the engine
once in two runs (status.md). The same ten on an Android phone (Chrome): all load without a crash
and look right (Spotify asks for its app on mobile). Interactive on both phones (engine of
4f3ad4d): a Google search (tap into the field, type, Enter; before #309 the tap opened a
suggestion), a Wikipedia search, filling GitHub's sign-in form (also the password field), a
YouTube video that plays with sound after a tap; on the iPhone also swiping with momentum, a cookie
dialog and a link on srf.ch, and tabs (new tab, address, switching back). Form controls on the
iPhone: checkbox, `<select>` (our list), a date field through Safari's calendar (#310, #311: tap
the field, then the input in the sheet, pick a day). On Android the tap on a date field opens
Chrome's date dialog through `showPicker()` (it consumes the activation of the tap; the driver's
screenshots do not show native dialogs). A file input on the iPhone opens Safari's chooser (photo
library, camera, files) through the sheet of #312. Also on Android: a DuckDuckGo search, swiping
on Wikipedia (before #313 one short swipe of the driver flung over 4000 px) and tabs; on the iPhone
sbb.ch's timetable form (consent, typing into From and To with the suggestions above the keyboard,
the location prompt of "Current location"). On an iPad (Safari reports a Mac) the date field's
sheet appears as well and opens Safari's calendar popover. Google Maps on the iPhone: the app
promo, panning; until #314 a swipe that began on its bottom sheet zoomed the map out (the page got
wheel events). An Amazon search on Android (cookie sheet, search, results). openstreetmap.org
(Leaflet, pointer events) pans under a finger on both phones since #316. A scroll-snap carousel
on Android: a short drag goes back to its item since #319 (before, every move went to the next).

## State 2026-10-29 (local)

All 54 sites load without a crash in Chromium and in Firefox (screenshots after 10 s look like
Chrome; after the default 1.5 s some are still empty). Page errors after loading and scrolling,
compared with native Chromium with the same user agent: nearly all also happen there. Only here:
amazon.de's login code expected `PublicKeyCredential` (now there without an authenticator,
#298), a host error on discord.com (stale memory view, #297), Twitch's bot check (below), a
reCAPTCHA load timeout on reddit.com and an `Error` without a message on paypal.com.
Real input (Chromium and Firefox as host): search, forms with umlauts, text selection, double
click, `<select>` by keyboard, `contenteditable`, dragging Google Maps, a download by link and
keyboard scrolling (PageUp/PageDown/Home/End since #300) work. Vimeo's player (hls.js) stops
loading right after setting the duration, without adding a SourceBuffer; the same happens in
headless Chromium itself with any user agent, while fragmented MP4 (H.264) through MSE plays in
the engine.

## State 2026-10-16 (local)

All 54 sites load without a crash (eBay shows its block page). Tested through a local relay,
screenshot shortly after load. "ok" means: loads, no crash, the screenshot looks like Chrome
(apart from parts still loading). Many sites show their cookie dialog first because the test
starts without stored data.

| Site | Status | Note |
|---|---|---|
| Google Search, Google Maps, Google Translate | ok | Google's consent page first. Maps draws with WebGL, on a host with a software renderer (SwiftShader) without, like Chrome there (#496) |
| YouTube | ok | Consent page first; the start page without login is empty, like in Chrome |
| Wikipedia, Bing, DuckDuckGo, Yahoo | ok | |
| X, Instagram, Facebook, LinkedIn | ok | Login pages |
| Reddit, old.reddit | ok | Reddit runs a JavaScript check first |
| TikTok | ok | Video plays |
| Twitch | partly | The featured stream of the front page plays (2026-11-11, local, about 75 s after the start on the loaded test machine): its player (Amazon IVS, in a worker) asks `navigator.mediaCapabilities.decodingInfo` for every variant of the master playlist and dropped all of them ("No playable format", Error #4000) while the engine had no MediaCapabilities and answered unsupported for everything (#503). Twitch's bot check script (Kasada `ips.js`) throws only here (2026-10-29) |
| Discord, Netflix, PayPal | ok | |
| Spotify Web Player | ok | Takes longer until content |
| GitHub, Stack Overflow, MDN, W3Schools, Python docs, Hacker News | ok | |
| npm, Medium | ok | Cloudflare may show "Verify you are human" for datacenter IPs; the check gets there with WebAssembly |
| Apple, Microsoft, Amazon | ok | |
| eBay | blocked | "Something went wrong on our end": eBay blocks datacenter IPs. Caused by the relay's IP, not the engine |
| CNN, BBC, NYTimes, Spiegel | ok | |
| SRF | partly | Pages ok. Videos (Pillarbox, HLS) play with the Android identity; with a Safari identity they stop after 3.9 s (2026-11-13, local, [status.md](status.md) Open: features). Before #549 every video failed at once with its "could not be loaded" message |
| weather.com | ok | Much JavaScript, the slowest of all |
| 20min, Blick, NZZ, Galaxus, Zalando, Ricardo | ok | |
| Booking, IMDb, SBB | ok | The AWS WAF bot check computes through (WebCrypto with OpenSSL 3, patch 0010) |
| OpenStreetMap | ok | Map |
| three.js example (WebGL), Squoosh | ok | |
| sql.js demo (SQLite as WebAssembly in a worker) | ok | Query gives the right result |

## Yardstick against Chromium

`tests/core/parity-test.mjs` loads `tests/fixtures/features.html` (284 checks) in the host Chromium
and in browser-lite. State 2026-11-27: **251 of 284 like Chromium (88.4 %)**. Missing:

- Not in WebKit: layout shift and long animation frame entries, `interpolate-size`, streams as
  request body, Storage Buckets, Background Sync, `document.featurePolicy`, IdleDetector.
- Needs own network or engine work: WebTransport (QUIC through the relay), JSPI, MSE in workers
  (#121 in [decisions.md](decisions.md)).
- WebAuthn without an authenticator (#298): `PublicKeyCredential` and `navigator.credentials`
  exist, no passkeys, `create()`/`get()` refuse.
- Open without a decision ([status.md](status.md)): password credentials, Payment Request, Web MIDI/USB/HID/Serial, WebXR, EME, WebGPU, Push.
- Left out on purpose: what only Chromium has (#667): `userAgentData`, `scheduler`,
  `navigator.vibrate`, Battery, Keyboard, Network Information and `deviceMemory`, EyeDropper,
  `WebSocketStream`, `ImageDecoder` and the File System Access pickers.

browser-lite already has `Math.sumPrecise`, Temporal and `ReadableStream.from`, which the host
Chromium lacks. The list of differences is in the CI run.

## Known limits

- Some sites block datacenter IPs (eBay; Cloudflare shows a checkbox). A relay in a datacenter and
  the CI runners have such an IP.
- JavaScript is slower without JIT (C loop); big sites take 10 to 60 s.
- WebAssembly modules with shared memory (threads) and JSPI do not work; `validate()` returns false
  for such modules and sites usually take a variant without threads or with Asyncify. A shared
  `WebAssembly.Memory` for scripts alone, like Pyodide's, works (#776). memory64 and
  multiple memories work; a memory has at most 2 GB, JS and WebAssembly calls nest at most 64 deep.
- CSS Paint Worklet: the script is evaluated classically, modules with `import`/`export` reject
  with `AbortError`.
- No DRM (EME): Netflix and similar services play no protected video.
