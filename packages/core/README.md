# @browser-lite/core

Runs the browser-lite engine (WebKit compiled to WebAssembly) inside a web page: browsers,
views, input, storage and host services. No UI: popups, menus and prompts come from request
handlers (unstyled defaults in `@browser-lite/ui`).

## Install

Not on npm yet: install the tarballs of a GitHub release, usually together with
`@browser-lite/transport-wisp` ([README, Install](../../README.md#install)). Host the engine
files of the same release on the same origin as the page.

## Clearing one site

`browser.storage.clearSiteData(view.url)` queues deletion of the HTTP(S) origin's first-party storage,
databases, files, service workers and caches, and cookies of the whole site. See
[Storage](../../docs/embedding.md#storage) for scope and timing.

## Minimal example

```js
import { createBrowser } from '@browser-lite/core';
import { WispTransport } from '@browser-lite/transport-wisp';

const transport = new WispTransport({ url: 'wss://example.com/wisp/' });
const browser = await createBrowser({
  engineUrl: '/engine/0.1.0/', // one folder per engine version
  transport,
  serviceWorker: { url: '/sw.js' }, // needed for <video>/<audio> and streamed downloads, see below
}).catch((error) => {
  transport.close();
  throw error;
});
const view = browser.createView({ container: document.querySelector('#page'), url: 'https://example.com/' });
view.on('title', ({ title }) => console.log(title));
```

The container needs a size (for example `height: 100vh`); the view fills it and follows its size.
The view puts its canvas (`position: relative`) and a hidden text field into the container; a
playing video goes before the canvas, underneath it (the engine leaves its rect transparent).
After the text field an absolutely positioned layer over the canvas holds the damage tiles the
engine asks for (`view-tiles.ts`): small canvases that show frames which change only a small part
of the page (a spinner), so the host repaints only them and not the whole canvas, and regions, a
canvas fitted to damage that keeps coming at one place (a pulsing ad placeholder); a tile canvas
may hold a larger frame and shows its top left corner. Above them it
holds the host layers (`view-host-layers.ts`): a canvas per layer that only animates its opacity
and transform (a pulsing placeholder or dot), whose animation runs as a Web Animation, so the engine
sends no frames for it, and right above it a canvas without animation for the page's layers over it.
Hidden views hold their host animations at the last sample. Showing the view again resumes them
on the page timeline.
Above the damage tiles lie the selection handles of a selection a long press made
(`selection-handles.ts`, `[data-bl-selection-handle="start"]` and `"end"`, drawn in
`--bl-selection-handle-color`, by default `#1a73e8`): like Chrome and Safari on phones the finger
drags them to extend or shrink the selection, and on release the view emits `context-menu` for
the selection (`touch` true), like Chrome's menu after a handle drag. The menus of a long press
and of a released handle carry `selectionBounds`, the selection with its handles, which a menu
keeps clear of (`showContextMenu` of `@browser-lite/ui` does).
The canvas shows the page's frames pixel for pixel from its top left (its box is the pixel ratio
times the container, scaled back with `transform`), so size the container, not the canvas.
Without OffscreenCanvas transfer the view copies CPU frames on the main thread with the
[same upload path as the worker](../../engine/README.md).
For the pages your window is their browser window (`screenX`, `outerWidth` and so on are its),
so your UI around the container counts as the window's chrome, and their input events carry the
screen position of the canvas, like a frame in a browser
([architecture, WebKit port](../../docs/architecture.md#webkit-port)).
Overlays of your own inside the container need a `z-index`; for the page the mouse leaves when it
moves onto one or out of the canvas (mouseleave, no more `:hover`). The hidden text field takes the
focus for the page and carries the input mode and enter key hint of the page's focused field (a
search field without a hint gets the search key, like in Chrome and Safari, a single line field
next when a field of its form follows and go otherwise, like in Chrome on Android, whose Next key
then moves the page's focus to that field; go on iPhone and iPad, where the keyboard's Enter looks
like a hardware one), so phones show the fitting on-screen keyboard; in Chrome the view focuses it once more after a tap
into a field, which opens the keyboard there, on iPhone and iPad when the hint changes, which
gives the keyboard the hint. It also carries the page field's `autocapitalize`, `autocorrect` and
`spellcheck` (sentences and on by default, none and off in URL, email and password fields), and
holds the page's text before the caret (up to 100 characters of its paragraph, nothing of a
password) followed by what an input method enters, so the keyboard starts a sentence with a
capital, offers its suggestions, and its Backspace and suggestions reach the page. Marking the last
word for suggestions on Android leaves a single copy of it in the page. iPhone and iPad
decide the capital only at a focus and after their own typing: the view focuses the field once
more when the hints or that text change after a tap, and lets the keyboard's characters enter it.
On iPhone and iPad two more hidden fields lie right before and after it while it has the focus,
on the top left pixels of the view: the keyboard's previous and next field arrows focus them,
and the view turns that into Shift+Tab or Tab in the page instead of leaving it for your own
fields; like Safari's keyboard an arrow that reaches a date, time or color field or a select opens
its picker, the `dateTimePicker`, `colorPicker` or `selectPopup` request
([architecture, Input](../../docs/architecture.md#input)).
A page's fullscreen (`requestFullscreen`, the fullscreen button of a video) puts the container
into host fullscreen, and Esc or `view.exitFullscreen()` ends it. Where the host has no element
fullscreen (iPhone Safari, a frame without `allow="fullscreen"`) the container fills the window
instead: it goes into the top layer as a manual popover with the styles of `:fullscreen` and the
safe areas of a notched screen as padding (`viewport-fit=cover`), above everything else of your
page (`viewport-fill.ts`). Keep what the user needs in fullscreen (your dialogs) inside the container.
A drag the page starts (a link, an image, selected text, `draggable`) may leave the view for your
page, like a system drag reaches Chrome's tab strip and address bar: the element under the
pointer gets `dragenter`, `dragover`, `dragleave` and, when its last `dragover` called
`preventDefault`, `drop`, untrusted `DragEvent`s whose new `DataTransfer` holds the page's data
(`text/uri-list`, `text/plain`, `text/html` and its own types) in every event. Handle them like
drops from other windows; the page's `dragend` gets the drop effect (your `dropEffect` where the
browser lets you set it, else copy, link or move of its `effectAllowed`). Default actions do not
run for untrusted events: a text field of yours inserts nothing unless you do it in `drop`.
`sw.js` and its parts `media-sw.js`, `download-sw.js` and `cache-sw.js` are package exports
(`@browser-lite/core/sw/<file>`), so a build step can resolve and copy them; how to serve them or
load the parts into the site's own worker, which stays registered after `destroy()`:
[Service worker](../../docs/embedding.md#service-worker). `cache-sw.js` keeps Safari from
downloading the engine on every start; a worker of your own imports it after its `fetch` listener.

## Options of createBrowser

| Option | Default | Meaning |
|---|---|---|
| `engineUrl` | required | Folder with the engine files, same origin |
| `transport` | required | Network of the engine. You own it. Call `transport.close()` on a `WispTransport` when done ([Lifecycle](../../docs/embedding.md#lifecycle)) |
| `storage.persistent` | `true` | `false` keeps everything in memory (no OPFS, no HTTP cache) |
| `storage.namespace` | `browserlite` | OPFS directory and prefix of caches and the Web Lock, `^[a-z0-9_]{1,32}$` |
| `storage.beforeStart` | none | Runs with the namespace directory before the engine starts. Holds the storage lock until the hook settles even if engine loading fails |
| `pdfViewer` | `false` | [`PdfViewer`](../../docs/embedding.md#inline-pdf) callback for inline PDF responses in views and frames. Without one PDFs download and WebKit reports no viewer |
| `serviceWorker` | none | `{ registration }` or `{ url, scope? }` of a worker that loads `media-sw.js` and `download-sw.js`; never registered implicitly |
| `services` | `defaultServices()` | Host services, see below |
| `handlers` | safe defaults | Request handlers, see below |
| `extensions` | none | Host of `createExtensionHost()`, see [Extensions](#extensions) |
| `permissions` | in memory | `PermissionStore` with remembered decisions |
| `errorPage` | engine default | HTML template of the error page (placeholders in the engine README) |
| `userAgent` | engine default | `navigator.userAgent` (`browser.setUserAgent()` changes it); the default is WebKitGTK's on Linux, its mobile one on a phone or tablet host, which also gives `navigator.platform` ([Identity](../../docs/compatibility.md#identity)) |
| `languages` | host languages | `navigator.languages` and Accept-Language |
| `timeZone` | host time zone | IANA name |
| `colorScheme` | `system` | `light`, `dark` or `system` (follows the host); `prefers-reduced-motion` and `prefers-contrast` always follow the host |
| `maxPixelRatio` | no limit | Highest pixel ratio the pages render at on the host screen (at least 1, `browser.setMaxPixelRatio()` changes it); above it the host scales the views up, the engine paints fewer pixels |
| `preferences` | all on, GPC and data saver off | `{ javascript, images, globalPrivacyControl, saveData, spellcheck }` (`saveData`: `Save-Data: on` on every request; `spellcheck`: misspelled words in text fields underlined like Chrome, with the dictionary of the first of `languages`, English for now) |
| `keepSessionCookies` | `false` | Session cookies survive a restart |
| `engine` | | `gpu`, `compositing`, `safepointGC`, `httpCache`, `scriptTimeoutSeconds`, `extraCA` (PEM), `log`, `env` (experimental `BL_*`, `JSC_*`, `FC_*` switches; keys the core sets are rejected, but `BL_MEMORY_PRESSURE_MB` and `BL_MEMORY_RELEASE_MB` override the values the core picks for the host: a budget of 512 MB on iPhone and iPad, caches released from 512 instead of 192 MB on hosts with 8 GB of memory or more) |
| `onProgress` | none | Progress of the start for a loading indicator: `{ phase, loaded, total }`, `download` with the uncompressed bytes of `engine.wasm` and `engine.data` (total from `manifest.json`, 0 when unknown) only when the files do not come from the cache, then `start` |
| `accessibility` | `'auto'` | Whether screen readers and other assistive technology get the pages: `'on'`, `'off'` or `'auto'`, a hidden button before each view that turns it on; `browser.setAccessibility()` changes it, the event `accessibility` reports it. Tab from outside can enter the mirror at a control and skips negative tabindex values. The view waits for the first tree outside text entry and hides extra painting canvases ([Accessibility](../../docs/embedding.md#accessibility)) |
| `accessibilityLabel` | `Turn on screen reader support` | Text of that button |
| `viewLabel` | the page's title and that screen reader support is off | Name of a view for assistive technology while the support is off, from the title of its page: `(title) => string` |
| `debug` | `false` | Enables `browser.debug` (with `memoryLimit(megabytes)`, a limit of the engine memory like in a 32 bit browser, and `framesShown()`, the frames the engine put on screen) and the engine test hooks; never with foreign scripts on the page |

## Handlers and events

The pages see the host's screen: its size (turned with the host, `screen.orientation` and its
`change` event follow), pixel ratio (up to `maxPixelRatio`), touch, pointer and hover. A host
whose primary pointer is coarse is a phone or tablet: the engine then takes WebKitGTK's
mobile user agent.

Requests the engine waits for have one handler (`options.handlers`), behind those extensions
put in front of it; everything else is an event (`browser.on`, `view.on`, `download.on`), with
any number of listeners.

| Handler | Default |
|---|---|
| `dialog` | alert ignored, confirm `false`, prompt `null`, beforeunload `true` (leave), resubmit `false` (the form is not sent again, the page stays) |
| `permission` | denied without remembering; grant `notifications` only after the host allowed them (`Notification.requestPermission`). When the page that asked is left (its main frame commits a new document, like Chrome), the question counts as dismissed and its signal aborts |
| `authenticate` | `null`: the page shows the 401 response. Called for a 401 with Basic or Digest of the main frame or a same origin load without stored credentials, with `url`, `origin`, `realm`, `scheme` and `retry` (the last credentials were refused); resolve `{ username, password }` to sign in. The engine keeps them for the session per realm |
| `fileChooser` | native file dialog of the host |
| `selectPopup`, `colorPicker`, `dateTimePicker` | cancel |
| `dataListPopup` | `-1`: no suggestion list. The suggestions of an `<input list>` while the user types (`suggestions` with `value` and `label`, `highlightedIndex`); the field keeps the focus and the keys: Up and Down move the highlight in the engine, which sends a new request (the old signal aborts), Enter takes it, Escape closes. Resolve the index of a clicked entry or `-1` to close |
| `clipboardWrite` | the clipboard of the host page: copy and cut of a page, its `navigator.clipboard.writeText()` and `write()` (text, HTML and PNG together), Copy image and Copy video frame (`image`, a promise) |
| `clipboardRead` | the clipboard of the host page (`navigator.clipboard.read()`, else `readText()`): `{ text, html, image? }` (a PNG) or `null` (the page gets `NotAllowedError`). For a page's `navigator.clipboard.read()` and `readText()` in a click, after the permission `clipboard-read` of its top site (handler `permission`, frames need `allow="clipboard-read"`); a page's own copy still on the way to the host is taken directly |

Every request carries an `AbortSignal` that aborts when the page hides the popup, the view closes,
the engine ends or the page opens the same popup again (the old answer is then ignored); that of
a permission question also when its page is left.

`view.reload()` reloads normally. `view.reload({ bypassCache: true })` asks WebKit to reload
the document and its resources from the origin. This leaves other sites' cached entries alone.

A `dialog` handler may answer with a promise (an own in-page dialog). Like in Chrome only the
asking page waits meanwhile, together with popups it shares script with: it gets no input, its
view runs calls afterwards and shows its last frame. All other views go on. Navigating the view
(`load`, `reload`, `back`, `forward`, `restoreHistory`) first answers its open dialogs with the
default and aborts their signal. A native dialog of the host page (`window.alert`) stops the host
page itself and with it every view. `resubmit` comes before a reload or back/forward would send a
form (POST) again (from the back/forward cache nothing is sent): `true` sends it, otherwise the
page stays. Only that navigation waits, the page runs on; when it navigates or stops meanwhile
the signal aborts. `view.close()` of a page with a beforeunload listener asks it first, but like
Chrome a page that does not answer within 500 ms (it or another view keeps the engine thread busy)
closes without asking; an open beforeunload question waits for its answer.

`view.find(text)` answers with a `find` event per call, in the order of the calls. It carries
the `text` it belongs to, so a find bar shows only the result of its current text, and counts at
most 1000 matches, with `more` when the page has more. Matches in closed sections (`<details>`,
`hidden="until-found"`) count; the match it shows opens its section first.

The events are listed with their payloads in `BrowserEvents` and `ViewEvents` of
[src/types.ts](src/types.ts) (a `Download` has `progress`, `done` and `error`). Some only report
what a browser UI has to do, and nothing happens without a listener:

| Event | What the host does |
|---|---|
| `new-view` (browser) | `window.open` or `target=_blank`: the view runs but has no container, so it cannot be seen. `view.attach(element)` it (for example in a new tab), or `view.close()` it |
| `open-tab` | Ctrl/Cmd, middle or Shift click on a link, also one with `target=_blank`, or `view.viewSource()` (`view-source:<url>`, `foreground`): use `browser.createView({ url, linkSource: view })` for the source view's SameSite cookie rules and open as `disposition` says (`background`, `foreground` or `window`, like Chrome), or ignore it |
| `external-url` | `mailto:`, `tel:` and app links: hand `url` to the host with `window.open(url, '_blank', 'noopener')`, or ignore it. The page chose the address: never navigate your own page to it, a web mailer, a fallback address or an error page could take its place (#808) |
| `popup-blocked` | A popup without a user gesture did not open (like in Chrome): show that, offer to open `url` and to allow the site with `browser.setPermission(origin, 'popups', 'grant')` |
| `context-menu` | A right click, long press (`touch` true, the menu comes when the finger lifts), the release of a selection handle (`touch` true, only the selection), menu key or Shift+F10 (for the focused element, the selection or the corner of the view, like Chrome on Linux) the page did not handle: show a menu (`showContextMenu` and `defaultMenuItems` of `@browser-lite/ui`). With the link, image and selection there, whether the point is editable and whether the page has an edit to undo or redo (`canUndo`, `canRedo`) |
| `unhandled-key` | A keydown into the page (while `view.focused`) that the page did not handle (no `preventDefault`, editing command or default action): run your keyboard shortcut for it, like Chrome, where the page gets Ctrl+F or Ctrl+U first. Call `preventDefault` on the host keydown of such a shortcut and let it through to the view; run the ones the page must never get (Ctrl+T, Ctrl+W) on the host keydown right away. Keys typed after a keydown with Ctrl, Alt or Meta or one that types no text (Tab, Escape, F-keys, arrows) wait until the page answered it and then go to whatever has the focus: move it in this listener (to your address bar), and they reach that element as host key events, with their characters typed into a field. Typing (characters, Space, Enter, Backspace, Delete) does not wait, so a shortcut on such a key cannot take the keys after it |
| `print` | `window.print()` or `view.print()`: show or save the PDF |
| `close` | The view is closed (`window.close()` of the page or `view.close()`): remove its UI |
| `memory-pressure` (browser) | The engine memory grows above its budget or runs short (`footprint` and `limit` in bytes; the limit is about 1 GB in a 32 bit browser, found at runtime; on iPhone and iPad it comes from 512 MB on, iOS ends the whole page before the memory stops growing; `level` `'moderate'`, or `'critical'` once memory is short): close or discard background views, tell the user when none is left and the level is critical |
| `unresponsive` (browser) | No answer for 10 s after input: offer to wait (`browser.keepWaiting()`: the script gets the whole `scriptTimeoutSeconds` again, the event comes again 10 s later while it lasts) or to restart; `responsive` when it answers again. The engine stops a script once input or a call waited `scriptTimeoutSeconds` (default 30) for it |
| `crash` (browser) | The engine is gone: destroy the browser and create a new one ([Lifecycle](../../docs/embedding.md#lifecycle)); `reason` is the error with its WebAssembly stack, for a bug report |
| `pageshow` (window, `persisted`) | Not an event of the browser: the page left at `pagehide` ended its browser (`state` `'destroyed'`), also into the back-forward cache; when the cache shows the page again, call its `destroy()` (only that takes the old views' canvases off the page) and create a new one ([Lifecycle](../../docs/embedding.md#lifecycle)) |

`download.save()` during a download streams it into the host browser's downloads like a download
of the host itself: the host writes the file while it arrives and shows its progress, a cancel
there cancels it in the engine and `blob` stays null. Once streaming, the core batches
small chunks up to 128 KiB for the worker, with a 16 ms flush timer. This goes through `download-sw.js` (a hidden frame whose navigation
the worker answers with the stream) and needs `frame-src 'self'` in a Content Security Policy;
where it is not possible (no service worker, no answer within 10 s including registration)
the file collects in memory and is saved once done. Cancellation during setup prevents a
late worker response from saving a file. A lost stream during transfer aborts the download. A download nobody calls `save()` for collects in memory and is the
`blob` at `done`. Without a `download` listener every download is saved right away. `download.view` is the
view that started it: like Chrome, close a tab whose navigation became the download while its view
never showed a page (no entry in `view.history` other than `about:blank`, for example a
`target=_blank` link to a file), so no empty tab stays in front.
`view.download(url)` requests an address as a download like Save link as and Save image as of
Chrome's menu: as from the page, with its cookies and referrer, and it arrives as `download` like
the page's own. `view.savePage()` is Save page as (Ctrl+S) with Chrome's Webpage, HTML only: the
page's address requested again the same way, an HTML page named after its title
(`Example Domain.html`), other documents (an image, text) with the name of their response;
nothing for a page without an address of its own (`loadHTML`, `about:`).

`info.media` of `context-menu` describes a `<video>` or `<audio>` under the point (also its
controls), null elsewhere (`ContextMenuMedia`): its address, whether it can be opened and saved (a
file at an http(s) address, not MediaSource or a stream), loop and controls with whether the menu
may switch them (Chrome's rules: no loop for a stream or after an error, controls only for a video
with a picture that is not fullscreen), and its picture-in-picture state (`unsupported` for audio
and where the host browser has none, `unavailable`, `available`, `active`).
`view.mediaAction(x, y, action, enable)` is Loop, Show controls and Picture in picture of the
menu: the engine hit tests the point again like Chrome's `MediaPlayerActionAt` and sets `loop` or
`controls`, or moves the video into or out of the host's picture-in-picture window with the page's
events, also when the page replaced `requestPictureInPicture`; call it in the click, the host
browser needs its activation for the window.
Call `info.media.copyVideoFrame?.()` in the menu click to write the current frame at its natural
size as PNG through `clipboardWrite`. The action is null without a decoded host video frame
(including audio, MediaStream and protected video). It expires at the next menu, document
commit, player replacement or view close.
`info.spelling` is the misspelled word of a menu in an editable element (`ContextMenuSpelling`:
the word and at most 3 corrections, the best first), null elsewhere; a right click on an
underlined word selects it like Chrome. `view.replaceMisspelling(word, replacement)` is a
correction of the menu (an edit with the input type `insertReplacementText`),
`view.addToDictionary(word)` its Add to dictionary: the word counts as correct from then on in
every view and after a restart (stored with the pages' data under `/data/spelling`).
`view.copyImage(x, y)` is Copy image of the menu: the engine copies the image at that point of a
`context-menu` event at its full size as PNG, and the `clipboardWrite` handler gets it as
`image`, a promise, already in the click (Safari allows a clipboard write only there). The
default writes `new ClipboardItem({ 'image/png': image })`. `view.paste(text)` or
`view.paste({ text, html })` pastes like Ctrl+V (Paste of the menu: a rich text field gets the
HTML); `view.command('PasteAndMatchStyle')` is Paste as plain text of the engine clipboard,
`Undo` and `Redo` use the view's undo stack.

A failed navigation comes as `error` with the network layer's English text (`description`, for
logs), then usually the engine's error page commits (`commit` with `errorPage`). Like in Chrome
that page is the message for users; showing `description` as well only repeats it in words they
do not understand.

`view.history` holds the back/forward list with the scroll position and SameSite cookie decision of every entry; for the
page shown it follows the `history` event (at most once a second while it scrolls). When the
embedding page goes into the background or away (`visibilitychange`, `pagehide`) the positions
not reported yet arrive as `history` events before it goes, so a session saved from them is
current; `view.close()` does the same for its view before `close`, so a closed tab kept for
reopening has the position of its last second.
`restoreHistory(history)` and `createView({ history })` bring the page back at that position, like
back and forward. `view.go(offset)` goes back (negative) or forward by `offset` entries in one
step, like the list of Chrome's back button: show the entries of `view.history` before and after
its `index` and pass the distance of the chosen one (`back()` is `go(-1)`, `forward()` is `go(1)`;
an offset outside the history does nothing).

The `scroll` event of a view comes as the page's main frame scrolls (`x`, `y`, at most once per
engine task, and at once for a wheel or finger move also while the page's script keeps the
engine busy) with `user` true for a scroll by the user (wheel, finger and its fling, keys,
scrollbar) and false for one by the page's script, a restored position or a clamp of a resized
view. A browser UI hides its toolbar with it while the user scrolls down, like Chrome's browser
controls (the demo's `bar-hiding.ts`).

Console messages come as `console` of the view (`ConsoleMessage`: `level`, `message`, `source`,
`line`); those of service workers, which have no view, as `service-worker-console` of the browser
with the worker's script URL as `source`. `message` holds every argument: the first converted like
Safari does, its format specifiers filled with the next ones, the others after it. Like Safari the
engine runs no page code for those: primitives as text, errors as name and message, other objects
by class name (`Object`, `HTMLDivElement`).

`view.load(url)` reads `url` like Chrome's address bar, so pass typed text as it is. Without a
scheme it loads `https://` and, when that fails without an answer of the site (no connection, no
valid TLS), `http://` once the error page has loaded; localhost, IP addresses, names without a dot
and a port other than 80 load over `http://` right away. `typedAddress(text)` returns the address
a load of text starts with ('' for none). An address that is invalid also then (a port above
65535) loads nothing, like in Chrome; check typed text with `typedAddress` first and search for it
instead.

`view.pendingURL` is the address of a navigation the host started (`load`, `back`, `forward`,
`restoreHistory`) until its document commits or the navigation ends (stop, failure, download,
the page stays on its beforeunload question); every `navigation` event carries it. Like Chrome's
address bar, show it instead of `url` meanwhile, so a slow server or a sign in prompt does not
leave the bar on the page being left. Navigations of the page never set it, so a page cannot
make the bar show an address it is not on.

`navigation-start` comes when the main frame starts a navigation to another document, whoever
started it (a link, a form, script, the host, back/forward), also while the page still loads;
it ends with `commit`, or without a new document with `navigation` and `loading` false. A
browser UI shows its toolbar and progress with it, like Chrome's controls while a page loads.

`browser.preconnect(url)` opens the connection to the origin of an http(s) address ahead (TCP
through the transport and TLS), for example while the user types it into an address bar; the
engine does the same for `<link rel=preconnect>` of the pages and for a link the mouse goes down
on.

Links to the addresses the views loaded get the `:visited` style of their page. The engine keeps
them only while it runs: `browser.addVisitedLinks(urls)` adds the addresses of the host's own
history (after the start, also after a restart), `browser.clearVisitedLinks()` forgets all of them
when the user clears the history. Open pages restyle their links at once; like in other browsers a
page cannot read whether a link counts as visited.

## Extensions

`createExtensionHost({ app?, store? })` returns the host of an integrator's extensions; pass it as
`extensions` to every browser it should serve (one at a time, it outlives restarts). An extension
is `{ id, version, setup(context) }`; the context offers `onBrowser`, `onView`, `handle(type,
handler)` (request handler chain: extensions in install order, then `options.handlers`, then the
default), `addScript` and `addStyle` (pages by match patterns, scripts in an isolated world per
extension with the global `extension`), `onMessage` and `postMessage`, `storage`, `app` and
`signal`. Host: `install`, `uninstall`, `enable`, `disable`, `extensions`, `on('change')`. Types:
`Extension`, `ExtensionContext`, `ExtensionHost`, `ExtensionHostOptions`, `ExtensionInfo`,
`ExtensionStorage`, `ExtensionStore`, `ChainedHandler`, `ContentScript`, `ContentStyle`,
`MessageSender`, `Disposer`, `SetupResult`. Design and examples:
[docs/extensions.md](../../docs/extensions.md).

## Services

`defaultServices()` is `[audio(), media(), capture(), devices()]`.

- `audio()`: Web Audio through an AudioWorklet (`dist/audio-worklet.js`, export
  `@browser-lite/core/audio-worklet.js`). The views share one host audio context.
  It suspends when the last output stops and resumes when a page plays again.
- `media({ pictureInPicture })`: `<video>`/`<audio>` through hidden media elements of the host;
  media files need the service worker ([Service worker](../../docs/embedding.md#service-worker)).
  Without it a `warning` event with code `sw-missing` follows. In a hidden view media that
  never played with sound (no audio track, or muted since it started) pauses like in Chrome, the
  host element too (it tells the engine which media have an audio track). `getVideoPlaybackQuality()` of the pages counts the frames of the host element,
  with copied frames also those it showed that never reached the engine as dropped. Frames
  copied into the engine are read in a module worker (`dist/services/frame-reader-worker.js`,
  started on the first copy; on the main thread without `VideoFrame` or when the worker fails).
  The end of playback follows the host element stopping, even with an estimated duration.
  A view gets `picture-in-picture` events when one of its videos enters or leaves that window.
  Picture-in-picture needs the host's `requestPictureInPicture` (not in Firefox): without it the
  pages do not see the API.
- `capture()`: camera, microphone and screen; the pages see as many cameras and microphones as the
  host has (none without one) and wait for the host device to open before `getUserMedia` resolves.
- `webrtc()`: opt-in; the connections bypass the transport and reveal the IP of the device.
- `devices({ ... })`: geolocation, sensors, gamepad, speech, notifications, clipboard, touch (all
  on by default). APIs that no WebKit browser has (EyeDropper, Battery, Keyboard, Network
  Information, ImageDecoder, File System Access pickers) are not offered: pages see a WebKit
  browser ([Identity](../../docs/compatibility.md#identity)).
  With `touch` fingers on the canvas are touches for the page, each with its own pressure and
  contact size. What the page leaves to the browser
  scrolls, taps, opens the menu on a long press and zooms with two fingers, also when the page
  answers late. A move the page cancels can still stop the zoom after lift
  ([Input](../../docs/architecture.md#input)).
  The `clipboard` switch covers the `navigator.clipboard` API of the pages, whose text and HTML
  writes reach the clipboard of the host like copy and cut, which always do.
  Gamepads are read once per frame only while a page uses them; only then does the core listen
  for `gamepadconnected` on your window ([Resource use](../../docs/embedding.md#resource-use)).

A feature without its service is missing for the pages, like in a browser without it.

## Errors

`createBrowser` and friends throw `BrowserLiteError` with `code`:
`unsupported` (`missing` lists the host features), `not-cross-origin-isolated`,
`engine-load-failed` (check that `engine.js` defines the factory and all files come from the
[same release](../../docs/embedding.md#updating-the-engine)), `engine-missing` (an engine file answered 404, for example in the folder of
a release that is gone: reload the page, [Serving the engine](../../docs/embedding.md#serving-the-engine)),
`already-running` (one browser per page; destroy it before creating the next), `invalid-options`, `storage-locked` (`clearStorage` while in use), `destroyed`, `crashed`.

## Hosting

Cross-origin isolation and WebAssembly threads and SIMD (`checkSupport()` reports missing features), engine files, service worker,
CSP, relay, storage and lifecycle: [docs/embedding.md](../../docs/embedding.md); before
production: [docs/security.md](../../docs/security.md).
