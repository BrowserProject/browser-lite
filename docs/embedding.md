# Embedding browser-lite

What a site needs to run browser-lite: a cross-origin isolated page, the engine files on the same
origin, a relay, and optionally a service worker for media. Complete, tested setups are in
[examples/](../examples/README.md): [examples/minimal/](../examples/minimal/README.md) (own route,
Vite, one view) and [examples/existing-site/](../examples/existing-site/README.md) (existing site
with `node:http`, the server package, its own service worker and a strict CSP). API details are
in the package READMEs ([core](../packages/core/README.md),
[transport-wisp](../packages/transport-wisp/README.md), [ui](../packages/ui/README.md),
[profile](../packages/profile/README.md), [server](../packages/server/README.md)); threats and a production checklist in
[security.md](security.md).

## Embedding modes

The engine uses pthreads, which need `SharedArrayBuffer`, which needs a cross-origin isolated
page (`crossOriginIsolated === true`).

| Mode | When | Notes |
|---|---|---|
| Own route or subdomain | Recommended (a subdomain in production, [security.md](security.md)) | Serve one route (for example `/browser/`) or a subdomain with the headers below; the rest of the site stays unchanged. A subdomain also gives the browser its own storage origin; with a route, the browser's stored data (OPFS, caches) is readable by every page of the origin |
| Inside an existing page | The page is cross-origin isolated already, or can become so | Every subresource must be same-origin or allow embedding (CORP or CORS). `Cross-Origin-Embedder-Policy: credentialless` instead of `require-corp` relaxes this for third-party resources in Chromium and Firefox |
| In an iframe | Only inside a cross-origin isolated top-level page | A frame is isolated only if its parent is: the top-level page and the frame both send COOP/COEP. The iframe delegates the features the services use (see below) |
| `Document-Isolation-Policy` | To evaluate | Chromium-only header that isolates a single document without COOP/COEP on the top-level page; not tested with browser-lite yet |

The `allow` list of the iframe, as tested in [examples/existing-site/](../examples/existing-site/README.md)
(drop what you do not enable):

```
cross-origin-isolated; fullscreen; autoplay; picture-in-picture; clipboard-read; clipboard-write;
camera; microphone; display-capture; geolocation; gamepad; accelerometer; gyroscope; magnetometer;
keyboard-map
```

Without `fullscreen` a page's fullscreen fills the frame instead of the screen (like on iPhone
Safari, which has no element fullscreen, [core README](../packages/core/README.md)).

A same-origin frame has most of these by default. A cross-origin frame (for example on a
subdomain) needs all of them, and its documents and resources need
`Cross-Origin-Resource-Policy: cross-origin` or `same-site`. In Chromium a cross-origin frame
also cannot ask for notification permission (platform rule, not tested).

COOP `same-origin` puts the page into its own browsing context group: `window.opener` between the
browser page and other pages of the site is cut. `checkSupport()` checks WebAssembly threads and SIMD
before the engine download and reports missing features.
`createBrowser` throws `not-cross-origin-isolated` or `unsupported`.

## Headers

| Response | Headers |
|---|---|
| The page with the browser, and in an iframe setup the top-level page | `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp` |
| Worker and worklet scripts (`engine.js`, `sw.js` and its parts, `audio-worklet.js`, `frame-reader-worker.js`, `opfs-writer.js`) | Same as the page |
| Every subresource of the page | Same-origin, or `Cross-Origin-Resource-Policy` (`cross-origin` for shared CDNs) or CORS |

The simplest rule: send COOP, COEP and CORP with every response of the browser route. That is
what `coiHeaders()` and `serveStatic()` of `@browser-lite/server/static` do. If the site's own
service worker answers navigations from a cache, the cached HTML responses must keep their COOP
and COEP headers, and synthesized subresource responses need CORP; otherwise the page loses
isolation.

## Serving the engine

- The engine folder (`engine.js`, `engine.wasm`, `engine.deferred-<n>.wasm`, `engine.data`, `lazy/`)
  must be **same-origin** with the page: the engine starts its workers from `engine.js`. `createBrowser` rejects a cross-origin
  `engineUrl`. A CDN works only behind the same origin (reverse proxy).
- Never bundle `engine.js`: the core loads it as a classic script at runtime. Copy the folder as
  it is. `audio-worklet.js` (export `@browser-lite/core/audio-worklet.js`) must stay a file next
  to the core's `dist/` code (Vite: keep `.js` assets out of `assetsInlineLimit`). The same for
  the module workers `frame-reader-worker.js` of the core (reads video frames the engine paints,
  on the main thread if it cannot start) and `opfs-writer.js` of `@browser-lite/profile` (only
  started where `createWritable` is missing, Safari 18), which bundlers that know `new Worker(new
  URL(..., import.meta.url))` (Vite, webpack) emit by themselves.
- Put each engine version in its own folder (for example `engine/<hash>/`, as
  `tools/package-demo.sh` does) and cache it `public, max-age=31536000, immutable`.
- After an update Chrome can load the new engine as deltas against the old one (Compression
  Dictionary Transport, #244): `browser-lite-server` marks the engine files as dictionaries and
  sends the `.dcz` files of `tools/engine-deltas.mjs` (`tools/package-demo.sh <engine> <out>
  <previous>`), about 1 MB instead of 11 MB for `engine.wasm`. Keep the previous engine folder
  for a while, open tabs still load chunks and `lazy/` files from it.
- `engine.wasm` and the chunks `engine.deferred-<n>.wasm` as `application/wasm` (streaming compilation),
  precompressed. Sizes of a
  packaged engine (name section stripped):

| File | Raw | Brotli |
|---|---|---|
| `engine.wasm` (what the start and common pages run) | about 50 MB | about 10 MB |
| `engine.deferred-<n>.wasm` (24 chunks of the rest, loaded after the start, #238) | about 29 MB | about 6 MB |
| `engine.data` (Noto Sans, CA bundle, fontconfig, HRTF data) | about 2.8 MB | about 0.6 MB |
| `engine.js` | about 0.3 MB | about 0.06 MB |
| `lazy/icu/` (ICU data beyond the linked core, 2564 files, loaded on first use) | about 17 MB | about 6 MB |
| `lazy/fonts/` (Arimo, Tinos, Cousine, Noto Serif, Mono, italics, scripts, symbols, CJK and emoji slices, 694 files, loaded on first use) | about 29 MB | about 17 MB |
| `lazy/dictionaries/` (spelling and hyphenation) | about 1.4 MB | about 0.5 MB |

A proxy or CDN in front of the server has to pass Brotli on, check it with the network tools of a browser. Behind a
Cloudflare quick tunnel visitors got gzip (15 instead of 10 MB for `engine.wasm`), and the unpacked 50 MB
when the server answered in Brotli or zstd with `no-transform`: 12 to 28 s instead of 2 s on an iPhone 15.

A first visit transfers about 11 MB with Brotli before the engine starts and 6 MB more in the
background; a page that needs code of a chunk before it arrived waits for that chunk (#238). Later visits come from the HTTP cache and Chrome's code cache (about 16 MB
of compiled engine code from the second start on). `createBrowser` requests the three files at
once, one request each, while the storage lock and `storage.beforeStart` run (the engine compiles,
instantiates and loads its workers meanwhile, only its `main()` waits for them); `engine.wasm`
compiles while it downloads (#218 in [decisions.md](decisions.md)), the chunks are requested
one after the other once it is there. A failed start, crash or shutdown cancels remaining
file fetches and deferred work. The engine.js script can be reused on retry (#729).
A download that breaks off or meets a server error is tried three times within a few seconds. A
404 throws `engine-missing` at once: the page is older than the engine folders of the server,
reload it once so that the current page starts the current engine (the demo's `startFailed` in
`apps/demo/src/main.ts` does this and offers Try again for everything else).
Preload hints in the page start two of them with the HTML instead
of after your script (the demo injects them in `apps/demo/vite.config.ts`, two round trips
earlier):

```html
<link rel="preload" href="/engine/0.1.0/engine.data" as="fetch" crossorigin>
<link rel="preload" href="/engine/0.1.0/engine.js" as="script">
```

Do not preload `engine.wasm`: Chromium gives a `fetch()` that takes a preloaded response no code
cache, so every start compiles the engine again (#237, `tests/demo/code-cache-test.mjs`).

On a slow network the first visit takes a while (about 25 s until the engine runs at 5 Mbit/s
and 150 ms, `tests/bench/slow-start.mjs`): show the `onProgress` of `createBrowser` (#226). It counts only a download, because
counting a copy of the body costs 0.1 to 0.2 s also when the files come from the cache; the
files count as cached when `engine.js` came from the cache, unless an earlier start in the page
failed to load one of them.

## Bundlers and frameworks

Use ES modules in the app ([Install](../README.md#install)). In particular, a project with
`"type": "commonjs"` rejects the imports in a `.js` entry under webpack and in `.jsx` with
Next.js and Turbopack. Vite and webpack 5 bundle the packages without configuration: they emit
`audio-worklet.js` and the module workers as files of their own. What they do not do:

- `sw.js` and its parts have to be at the root of the site. Copy the files of
  `node_modules/@browser-lite/core/dist/sw/` into the folder of static files at build time
  (`public/`), or resolve them through the package exports `@browser-lite/core/sw/<file>` as
  [examples/minimal/](../examples/minimal/README.md) does for Vite.
- The engine folder belongs into the static files too (`public/engine/<version>/`), never into the
  bundle.
- The development server needs the [headers](#headers), and a proxy for the WebSocket of the relay:
  `server.proxy` of Vite and `devServer.proxy` of webpack with `ws: true`, for the path `/wisp/`.

React runs an effect twice in development (Strict Mode), and a page has room for one browser: start
the next one when the last has ended. Skip a start or view that is no longer wanted.
This component expects one instance on the page and a local development relay.

```jsx
'use client';
import { useEffect, useRef } from 'react';
import { createBrowser } from '@browser-lite/core';
import { WispTransport } from '@browser-lite/transport-wisp';

let last = Promise.resolve();

export default function Browser({ url }) {
  const container = useRef(null);
  useEffect(() => {
    let ended = false;
    const transport = new WispTransport({ url: process.env.NEXT_PUBLIC_RELAY_URL });
    const started = last.then(() => {
      if (ended) return;
      return createBrowser({
        engineUrl: '/engine/0.1.0/',
        transport,
        serviceWorker: { url: '/sw.js' },
      });
    });
    started.then((browser) => {
      if (!ended) browser.createView({ container: container.current, url });
    }, (error) => {
      transport.close();
      console.error(error);
    });
    return () => {
      ended = true;
      transport.close();
      last = started.then((browser) => browser?.destroy(), () => {});
    };
  }, [url]);
  return <div ref={container} style={{ height: '100vh' }} />;
}
```

Next.js: the packages load on the server without a browser, so the component needs only
`'use client'`. The headers come from `headers()` in `next.config.mjs`. A rewrite cannot forward
`/wisp/` (Next.js redirects it to `/wisp`), so give `WispTransport` the address of the relay itself,
`ws://localhost:5001/wisp/` in development, and allow the origin of the site there
(`RELAY_ALLOWED_ORIGINS` of the command, `allowedOrigins` of `createRelay`).

```js
export default {
  headers: async () => [
    {
      source: '/:path*',
      headers: [
        { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        { key: 'Cross-Origin-Embedder-Policy', value: 'require-corp' },
        { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
      ],
    },
  ],
};
```

## Inline PDF

Set `pdfViewer` on `createBrowser` to a `PdfViewer` callback to display inline PDF responses.
The default (`false`) downloads them. Attachments and download links always use downloads.
The callback gets a positioned `container` over the view, `view`, `main` (top level), `url`,
`file` (a promise of the original File, null on transfer failure), `save()` and `signal`.
Keep the view container positioned. Stop on abort, also on detach. Reattaching mounts the
viewer again with the same file. Optional returned `find`, `zoom` and `print` methods handle
commands on the main document. Send search results with `found`. Without a print method
`view.print()` emits the original PDF. `view.savePage()` saves it without another request.

Treat the file, its name and its links as untrusted. Isolate the renderer from the embedding
origin, disable PDF scripting and keep navigation inside WebKit. The
[demo](../apps/demo/README.md#content-security-policy) shows the sandbox and its CSP.
WebKit makes one request, also for a form result. Display starts after the response
finishes. The demo handles pinch zoom inside the reader (#1190) and holds Print until the file
opens, including a password prompt (#1172). A background view keeps the reader laid out but
inert (#1191). There are no extra range requests. The file and the reader's working memory must
fit on the device. Embedded surfaces follow the frame rectangle and clip. Overlapping page
elements, rotation and nonrectangular clips are not reproduced by the overlay.

## Content Security Policy

A policy for the browser page with the relay on the same origin, verified in Chromium with no
violations (page rendering, the ui context menu, a video through the service worker, Media Source
Extensions, Web Audio) by [examples/existing-site/](../examples/existing-site/README.md):

```
default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'sha256-<inline import map>';
worker-src 'self'; connect-src 'self'; media-src 'self' blob:; frame-src 'self'; style-src 'self';
base-uri 'none'; form-action 'self'; frame-ancestors 'self'
```

- `'wasm-unsafe-eval'`: compiling `engine.wasm`. The engine does not use `eval`.
- `'sha256-...'`: the hash of an inline import map, if the page has one (the example computes it
  at server start); without an import map leave it out.
- `worker-src 'self'`: engine threads and the service worker (redundant with `script-src 'self'`,
  but clearer); `script-src 'self'`: `engine.js` and the audio worklet.
- `connect-src 'self'`: fetching the engine files and the Wisp WebSocket (same-origin `ws:` is
  covered in Chromium); add the relay origin (`wss://relay.example.com`, and with `https://` to
  tell a refusal from a lost connection) when it runs elsewhere.
- `media-src 'self' blob:`: required. Hidden media elements play `bl-media/` URLs of the service
  worker (`'self'`) and MediaSource object URLs (`blob:`); without it Chromium refuses both.
- `frame-src 'self'`: the hidden frame of a download that streams into the host browser's
  downloads ([Service worker](#service-worker)); without it downloads wait in memory until done.
- `style-src 'self'`: the core and `@browser-lite/ui` set styles only through the CSSOM (no style
  attributes, `innerHTML` or style elements), so no `'unsafe-inline'`. Your own UI may need more.
- Neither the core nor the ui needs `img-src`; add `img-src 'self' blob: data:`
  if your UI shows favicons or other images.
- `serveStatic` sends the policy with your pages (`contentSecurityPolicy`). The command
  `browser-lite-server` does it with those of `SITE_DIR` (`SITE_CSP` changes it); for the demo it
  adds the [demo directives](../apps/demo/README.md#content-security-policy) for icons, print
  preview and the PDF sandbox.
- `frame-ancestors 'self'`: in the iframe mode list the embedding origin instead.
- If your server sends a CSP header also with `engine.js`, that policy applies to the engine
  workers and needs `'wasm-unsafe-eval'` too (pages' WebAssembly is compiled there).

Pages inside the engine are not affected by this policy; the engine enforces their own CSP.

## Service worker

Needed for `<video>` and `<audio>` with media files (`media-sw.js`), for downloads that stream
into the host browser's downloads (`download-sw.js`) and for the HTTP cache in Safari
(`cache-sw.js`). The core registers a worker only when given a URL. A provided registration
stays yours. The wait for control ends on timeout or browser shutdown. Destroying the browser
does not unregister the worker.

- No own service worker: serve `sw.js`, `media-sw.js`, `download-sw.js` and `cache-sw.js`
  (package exports `@browser-lite/core/sw/<file>`, files in `dist/sw/`) from one folder and pass
  `serviceWorker: { url: '/sw.js' }` (scope default: the folder of the URL).
- Own service worker: call `importScripts('media-sw.js', 'download-sw.js')` before adding your own
  `fetch` listener, register the worker yourself and pass `serviceWorker: { registration }`. The
  parts add their own `fetch` and `message` listeners, answer only URLs below `bl-media/` and
  `bl-download/` relative to the scope and messages with a `bl` field, and touch no lifecycle.
  Your own fetch logic must leave those URLs alone and keep COOP/COEP/CORP on the responses it
  produces. Every other request is yours, also those for the engine files: your listener may serve
  them offline or add the headers.
- Safari does not look into its HTTP cache for a request that a worker with a `fetch` listener
  leaves alone, so it downloads the engine on every start (#771). Call
  `importScripts('cache-sw.js')` after adding your own `fetch` listener: in Safari it answers what
  that one left alone, the requests for the engine files (`engine.*` and `lazy/`) and for the
  scripts, styles, fonts and images of the site.
- A download (`Download.save()`, every download without a `download` listener) opens a hidden
  frame on `<scope>bl-download/...`; the worker answers its navigation with an attachment whose
  body streams the bytes the page posts (sandboxed, never shown), so the host browser saves the
  file while it arrives and the page keeps nothing. Without the worker, or without an answer
  within 10 s (a Content Security Policy without `frame-src 'self'`), the file collects in memory
  and is saved when done.
- Call `skipWaiting()` and `clients.claim()` in the worker. Otherwise the page is not controlled
  on the first visit: the core waits 3 s for `controllerchange` and emits `sw-missing`.
  Do not pass `claim()` to `event.waitUntil()` in `activate`: the page's requests wait for the
  activation, also the script of a new engine worker, which is a client `claim()` waits for
  (Firefox resolves that only after about 60 s, and the worker fails to load).
- The scope must cover the browser page: media URLs are `<scope>bl-media/...` (with `/app/sw.js`
  the scope is `/app/`). Without a worker media files do not play, downloads wait in memory until
  done and the browser emits the warning `sw-missing`.

## Relay

The engine opens TCP connections through a `Transport`; `WispTransport` talks to a Wisp relay.
`createBrowser` calls the optional `preconnect()` of the transport when the engine files start
loading, so the WebSocket handshake (3 to 4 round trips with the token) is done before the first
page (#227).

- Run `createRelay` in your Node server (`server.on('upgrade', ...)`, see the
  [server README](../packages/server/README.md)), or the `browser-lite-server` command, or the
  server image (`SERVER_IMAGE:<version>` of `versions.env`, pushed with every release; `Dockerfile`
  target `server`, built locally with `tools/build-images.sh - <tag>`; port 8080, usage in the
  [server README](../packages/server/README.md#command)) with `RELAY_SECRET` or `RELAY_TOKEN` set.
- `authorize(req, url)` is required. Use signed short-lived tokens: your backend signs with
  `signToken({ secret, ttlSeconds, audience: 'relay', subject })` after its own login, the page
  passes `token: () => fetch('/relay-token').then((r) => r.text())` so every reconnect gets a
  fresh one, and the relay checks with `authorizeToken({ secret, audience: 'relay' })`.
  `WispTransport` sends the token as a WebSocket subprotocol, never in the URL.
  When a token expired, the relay asks the transport for a fresh one over the same connection and
  calls `authorize` again, so a user your backend signs no token for is out at the latest
  `expiryGraceMs` later, and nobody else notices. The token may live as short as you like, but
  every connection (three per open browser) fetches one each time it expires, also in an idle tab:
  a few minutes keep the load on the token endpoint low.
  `authorize` sees the request of the upgrade again: a grant read from a cookie that itself holds
  the expiry cannot be renewed that way, pass a token instead.
  Token lookup and the handshake each have a 15 s deadline. Cancel the provider's own
  fetch separately if needed (#731).
- `hosts`: the names users open. The origin check does not stop DNS rebinding, so set it for a
  relay that is open (the command: `ALLOWED_HOSTS`).
- `allowedOrigins`: by default only pages whose `Origin` host equals the relay's `Host`. Set it
  to exactly the origin users open when the relay runs on another host or behind a proxy (opening
  `127.0.0.1` against a `localhost` origin fails).
- What a refusal looks like: a wrong `Origin` or host name gets HTTP 403, too many connections
  from one address 429. A wrong or missing token completes the upgrade (101) and closes with
  code 4401, because a page cannot read an HTTP status. `WispTransport` dispatches `error` with
  the `reason` `unauthorized` for the token and `refused` for the others, also when the server
  answers HTTP but runs no relay at that URL: ask for a new sign in or tell the user, instead of
  showing the browser as offline.
- `clientAddress(req)`: behind a reverse proxy return the client address from the proxy's header
  (the command: `RELAY_TRUST_PROXY`), otherwise all clients share the limit `connectionsPerIp`.
  With one trusted proxy, restrict access to the relay to that proxy, set `RELAY_TRUST_PROXY=1`
  and have it overwrite `X-Forwarded-For` with the client address. Forward the original `Host`
  and `Origin`, the WebSocket upgrade and `Sec-WebSocket-Protocol` (contains the token, omit
  it from logs). Preserve the trailing slash of `/wisp/` and allow idle WebSockets.
- The relay connects only to public addresses and the ports 80, 443, 8080 and 8443 by default
  (`policy`). A few sites use others, for example for WebSockets; `ports: 'browser'` opens all that
  browsers open, for users you trust.

## Storage

- `storage.namespace` (default `browserlite`) is the OPFS directory, the prefix of the Cache API
  names (`<ns>-http-v<format>`) and the Web Lock `<ns>-data`. Use one
  namespace per independent browser on an origin (`^[a-z0-9_]{1,32}$`, for example
  `storage: { namespace: 'docs_app' }`). This separates data, but scripts on the origin
  can read every namespace. Use separate origins for separate trust boundaries.
- One running browser per namespace across all tabs of the origin. A second tab gets the warning
  `storage-locked` and keeps its data in memory (the caches stay shared). One browser per page:
  a second `createBrowser` before `destroy()` throws `already-running`.
- `storage.persistent: false` keeps everything in memory (no OPFS, no HTTP cache).
- The core does not call `navigator.storage.persist()`; call it yourself if the browser data must
  not be evicted under storage pressure.
- When a page is left while the engine still writes, the core keeps the last commits of the sites'
  databases in the localStorage of your origin (`<ns>-commits`) until the next start with that
  namespace: at most 700,000 characters of the about 5 million a browser gives an origin. Leave that
  much free; without room for them only the changes of the last moment are lost (#906).
- `browser.storage.clearSiteData(url)` takes an absolute HTTP(S) URL. It queues the equivalent of
  `Clear-Site-Data: "*"` on a top-level page of that origin. This includes session and local storage,
  IndexedDB, Cache API, OPFS, service workers, HTTP and page caches. Cookies go for the whole
  registrable domain. Storage in another top site's partition stays, as do permissions and
  history. Open pages can write again immediately. It does not wait for disk or profile sync.
- `clearStorage(namespace)` deletes the OPFS directory, all Cache API caches and `<ns>-commits` of a
  namespace; it throws `storage-locked` while a browser uses it. `browser.storage.clearCaches()` empties
  only the HTTP cache.
- `storage.beforeStart(dir)` runs before the engine starts (for example `@browser-lite/profile`).
  Bound the duration of your hook. If engine loading fails during the hook, the storage
  lock stays held until the hook settles to protect writes in progress (#730).

## Permissions and services

The host browser grants camera, microphone, location, notifications and so on to **your**
origin, once for all pages inside browser-lite. The engine then asks per page origin through the
`permission` handler (default: deny), and the core remembers answers in the `PermissionStore` you
pass (default: in memory). Grant `notifications` only after `Notification.requestPermission()`
of the host succeeded (the `@browser-lite/ui` prompt does this). Like Chrome, a question does not
outlive its page: when the view's main frame commits a new document, the core dismisses the open
questions of the view and aborts their signals, so an answer can never go to the origin left.

A page reads the clipboard (`navigator.clipboard.read()`, `readText()`, only in a click) after
the permission `clipboard-read` of its top site, like Chrome's "wants to see text and images
copied to the clipboard". The `clipboardRead` handler then gives the content, by default the
clipboard of your page through `navigator.clipboard.read()`: Chrome asks your origin once
(`clipboard-read`), Safari and Firefox show their own Paste button each time unless the content
came from your page. A Paste button of a page therefore works in a click or right after the Allow
of the prompt, both count as a user activation of your page.

Popups (`window.open`, `target=_blank`) open only after a user gesture, like in every browser:
like Chrome and Firefox one popup within 5 s of a click, also from a timer or after a request.
A blocked one sends the view event `popup-blocked` with its `url` and the page's `origin`;
`setPermission(origin, 'popups', 'grant')` lets that site open popups from then on. The engine
never asks for this kind, the browser UI offers it (the demo: an icon in the address bar).

A link clicked with Ctrl/Cmd, the middle button or Shift (with a user gesture) leaves the page
where it is and sends the view event `open-tab` with its `url` and a `disposition` like Chrome's:
`background` (Ctrl/Cmd or middle), `foreground` (with Shift as well) or `window` (Shift alone).
Use `browser.createView({ url, linkSource: view })` for links, also from the context menu, to
apply the source page's SameSite cookie rules. Without windows, a tab in front fits `window`.
Save the full history entries including `sameSite` to keep the same rules on restore.

HTTP authentication (401 with Basic or Digest) goes to the `authenticate` handler (default:
cancel, the page shows the 401 response), like Chrome only for the main frame and same origin
loads, never for workers, `credentials: 'omit'` or requests with their own `Authorization`
header. The engine keeps the credentials in memory for the session, per realm; they are gone
after a restart of the engine. Show the `origin` of the request, not the `realm` (a text of the
server); `loginPrompt` of `@browser-lite/ui` does this and, like Chrome, gives the keyboard
back to the view when it closes (`view.focus()`, as `pageDialogs` does).

`services` decides what pages can reach at all; a feature without its service is missing for the
pages. `defaultServices()` is `[audio(), media(), capture(), devices()]`. `webrtc()` is opt-in:
its connections bypass the relay and reveal the device's IP address. With an iframe setup also
delegate the matching `allow=` features.

## Accessibility

The pages are pixels in a canvas. For screen readers and other assistive technology a view can
mirror the engine's accessibility tree as invisible elements over its canvas, with the roles,
names, states, languages and places of the page's elements; what the user does with them (press,
focus, type, scroll, change a slider) happens in the page
([architecture](architecture.md#accessibility)). The option `accessibility` of `createBrowser`,
`browser.setAccessibility()` while it runs:

| Value | A view is |
|---|---|
| `'auto'` (default) | a picture named after the title of its page, behind a visually hidden button "Turn on screen reader support" that only assistive technology sees. A browser does not tell a page whether a screen reader runs, so the user of one turns it on; the others pay nothing for it |
| `'on'` | the page |
| `'off'` | the picture, without the button |

The button turns it on for all views. Listen to `browser.on('accessibility', ({ state }) => ...)`,
keep the choice and start with `accessibility: 'on'` the next time; a switch in your settings
helps those who look for one. `accessibilityLabel` replaces the text of the button and `viewLabel`
the name of the picture, for example in another language.

- The elements lie in the view's container as `div`s with ARIA attributes, text of a page is only
  ever text there. They take no pointer except on touch devices, where the finger of a user who
  explores the screen has to find them; fingers, mice and pens still go to the page.
- With support on, Tab from outside can enter the page at a mirrored control, including after
  a screen reader has moved its cursor to a heading. Inside the view the page handles Tab. When you close a view that has it,
  focus another one or your own UI: the browser would leave it with nothing.
- Your own UI around the view stays yours to label, also the lists and dialogs you show for a page
  (`selectPopup`, `dialog` and the other handlers); those of `@browser-lite/ui` have roles and names.
- Limits: [status.md](status.md) "Open: features", "Accessibility". Do not make the view the only
  way to content people need, and offer a way to open the address in the host browser.

Zoom, find in page, the keyboard and the host's `prefers-*` settings work without it.

## Extensions

Features of your own (or of others) that hook into requests, pages and your UI: an extension is
an object with `id`, `version` and `setup(context)`, installed on a host you pass to
`createBrowser`. Design, context and slots: [extensions.md](extensions.md).

```js
import { createBrowser, createExtensionHost } from '@browser-lite/core';
import { createUiSlots, renderToolbar } from '@browser-lite/ui';

const ui = createUiSlots();
renderToolbar(ui, document.querySelector('#extension-buttons'), () => activeView);
const extensions = createExtensionHost({ app: { ui } });
await extensions.install({
  id: 'word-count',
  version: '1.0.0',
  setup({ addScript, onMessage, app }) {
    addScript({
      matches: ['https://*/*'],
      code: 'extension.sendMessage(document.body.innerText.split(/\\s+/).length)',
    });
    let words = 0;
    onMessage((count) => {
      words = count;
      return true;
    });
    return app.ui.add('toolbar', {
      id: 'word-count.show',
      label: 'Word count',
      icon: 'W',
      action: () => alert(`${words} words`),
    });
  },
});
const browser = await createBrowser({ engineUrl, transport, extensions });
```

Install before `createBrowser` so the scripts reach the first page. Keep the host across restarts
(after a crash) and pass it to the next browser. `store` of `createExtensionHost` keeps the data
of `context.storage` (default in memory), for example in your user's profile.

## Lifecycle

- You own the transport. Keep a reference and call `transport.close()` on a Wisp transport
  after a failed start or when done with the browser, unless you will reuse it.
  `browser.destroy()` leaves it open. It keeps reconnecting and asking for fresh tokens.
- `browser.destroy()` closes all views, stops the engine threads and releases the storage lock;
  afterwards `createBrowser` can start a new one in the same page. If the old engine could not be
  stopped, `createBrowser` throws `already-running` and only a page reload helps.
- `crash` (with `reason`) means the engine is gone (`state === 'crashed'`): destroy it and create a
  new browser. `reason` holds the error (a trap or `abort()`) with the stack of the thread, at most
  4096 characters; WebAssembly frames show function names only with an engine that keeps its name
  section (the packaged engine has `wasm-function[index]:offset`), worth keeping for a bug report. Keep each view's `history` (from `navigation` and `history`
  events; the latter brings the scroll position of the current entry, at most once a second and
  at once when the page is hidden or left or the view closed with `close()`) to restore the session with `createView({ history })`:
  the page comes back where it was scrolled to. A list of the back or forward pages like
  Chrome's comes from the same `history` (`entries` around `index`); `view.go(offset)` goes to
  the chosen one in one step.
- `scroll` of a view (`x`, `y`, `user`) follows the main frame's position; hide a toolbar while
  the user scrolls down (`user` true, `y` growing), like Chrome's browser controls. A wheel or
  finger move arrives at once from the engine's scrolling thread, also while the page's script
  keeps the engine busy. Give the view the toolbar's room in one step (not frame by frame while
  it slides): every new size lays the page out again. Show it again on `navigation-start` (the
  main frame starts a navigation to another document, also one the page starts while it still
  loads) until `commit`, so a tapped link shows its progress.
- `unresponsive` fires after 10 s without an answer to input, `responsive` when it answers again.
  Offer to wait or to restart; after "wait" call `browser.keepWaiting()`: the engine gives the
  script that blocks it the whole `scriptTimeoutSeconds` again, and `unresponsive` comes again if
  it still does not answer 10 s later. Without "wait" the engine stops the script once the input
  waited `scriptTimeoutSeconds`; a script nobody waits for (an anti-bot check on a slow phone)
  runs to its end. `view.load()`, `back()`, `forward()` and `go()` to another document stop a
  script of the view's page that runs at that moment, like Firefox (`reload()` waits for it).
- `memory-pressure` (`{footprint, limit, level}`, sizes in bytes): the engine memory grows above
  its budget (`level` `'moderate'`) or runs short (`'critical'`: the engine already dropped the
  compiled JS and the back/forward cache). Close or discard background views at either level;
  when none is left and the level is `'critical'`, tell the user (the demo shows a message). Ask
  to close tabs only while a background view still holds a page: a discarded one frees nothing,
  and the event comes again at every further growth, as WASM memory never shrinks.
- `view.close()` runs the page's beforeunload first and resolves `false` when the user stays.
  Like Chrome it does not wait longer than 500 ms for a busy page (all views share the engine
  thread), so closing tabs in a row never stalls behind a heavy page (#387).
- The back of the host browser (the phone's back gesture, Safari's edge swipe) leaves your page,
  as views keep their history inside the engine. To make it go back in the view in front, keep
  an entry of your own above the page's with `history.pushState` in a user action and map
  `popstate` to `view.back()` and `view.forward()`; for the host forward while the view can
  still go back, keep one more entry above it. The demo's `host-history.ts` does this (#414,
  #467). A start page you draw over a view is a back entry only when the view has loaded one:
  the demo loads `about:blank#new-tab` for its new tab page and shows the page while that address
  is committed (#513). Like Chrome on Android the demo also takes the host back while a view a
  link opened (in front or in the background) has no back entry: it closes that view and shows
  the one with the link (#546, #605).
  A menu or sheet open over the view closes first, like Chrome on Android and Safari: the
  overlays of `@browser-lite/ui` register as close watchers, `closeNewest()` closes the newest
  and returns false when none was open; keep your entry while `closeWatched()` (#558).
- Storage is flushed when the page hides; `browser.storage.flush(waitMs)` writes at once. What
  the pages stored right before the page is left is there at the next start. Exceptions: transactions
  of IndexedDB that are not complete yet and do not fit in the 512 KB of `<ns>-commits`, and a page
  whose script runs right then: leaving waits 0.7 s for it, and its last changes of localStorage are lost (#906). The databases stay whole either way.
- When the page is left (`pagehide`, also into the back-forward cache) the browser ends like
  `destroy()`, without events: the page can no longer react. A page shown again from the
  back-forward cache (`pageshow` with `persisted`) finds the browser with `state` `'destroyed'`
  and its views still on the page: it calls `destroy()`, which takes them off without calling
  the ended engine, and creates a new browser, as the demo does (#541). Kept running, the
  engine held its memory, address space and OPFS files in Safari's cache, so the next start in
  the same tab failed, and Safari drops the storage lock of a cached page. The engine's memory is garbage once the browser has
  ended, also while the page still holds the browser object.

## Browser support

Chromium (Chrome, Edge, Chromebooks, Android) and Safari 18 or newer (macOS, iOS, iPadOS) are
supported, Firefox with a few open failures. CI runs every browser suite in Chromium and Firefox
([tests/README.md](../tests/README.md)); the Firefox open failures are in [status.md](status.md),
until they are fixed Firefox does not block CI. Safari runs on real devices outside CI; its own
paths (ManagedMediaSource, capture without MediaStreamTrackProcessor, profile writes without
`createWritable`) are forced in Chromium by `tests/core/safari-test.mjs`. Call `checkSupport()`
before showing the browser and fall back gracefully.

Differences in Firefox: no picture-in-picture (the pages do not see `requestPictureInPicture`),
no month and week inputs (`@browser-lite/ui` shows the date picker for them), no Compression
Dictionary Transport (engine updates come whole, as Brotli). All tabs of your origin share one
content process there, as for every cross-origin isolated page. When it ends, for example because
memory runs out, all of them are gone; an engine with a small page adds about 0.4 GB to it. While
DevTools are open Firefox keeps the engines a page ended, and before version 162 it could crash when
a page was reloaded in the moment its engine loaded web workers (#890).

## Updating the engine

The engine and `@browser-lite/core` share a contract ([engine/abi.json](../engine/abi.json)):
always deploy the engine release with the same version as the core. Serve the new engine in a new
folder. Stored data in OPFS and the HTTP cache stay.

1. Upload the complete engine folder first, including precompressed files, chunks and `lazy/`.
   Check it against the release archive and [verify the files](build.md#packaging).
   Exclude the folder from HTML fallback routes.
2. Switch the HTML, core and service worker together. Revalidate the HTML and service worker.
   Keep both releases' engine folders and app assets available while old pages may still run.
3. To roll back, restore the previous app and service worker with their original engine URL.
   Leave the newer folder in place too. Never replace individual files at an immutable URL.

A successful script response without an engine factory fails with `engine-load-failed` even after
another engine ran in the same page. The loader cannot detect every mix of valid files. A missing
chunk after startup can break a running page. Restore the complete folder and reload the page.

## Resource use

- Memory: one WebAssembly memory of 256 MB that grows up to 4 GB (about 1 GB in a 32 bit browser)
  and never shrinks; the engine releases caches above 192 MB (512 MB on hosts with 8 GB of memory
  or more), from 384 MB keeps 128 MB free ahead
  and reports `memory-pressure` when less is left below the limit it found at runtime, or above
  3 GB (512 MB on iPhone and iPad: iOS ends the whole page instead of failing a growth, at about
  1 GB of engine memory with three heavy tabs); `critical` only when memory is short.
- Threads: at least 12 Web Workers (a pool of 8 plus 4 spare), more when pages start workers.
- CPU: JavaScript starts in an interpreter and hot code is compiled to WebAssembly
  ([jit.md](jit.md)), still slower than in the host browser; large news sites take 10 to 60 s to
  load ([status.md](status.md)).
- Disk: the OPFS namespace plus the HTTP cache (at most 400 MB or a quarter of the quota).
- Network: TCP streams use the relay. HTTPS uses TLS inside the engine. Plain HTTP is visible
  to the relay ([security](security.md)).
- Your page's main thread: the relay transport runs there, every packet of the engine waits for
  its long tasks. Read canvases back (`toDataURL`, `getImageData`, for example to keep favicons)
  only from a 2D context with `willReadFrequently: true`: the readback of a GPU canvas waits for
  the GL work of the engine's views, up to seconds.
- Gamepads: Chromium polls the devices at about 250 Hz from the first `navigator.getGamepads()`
  until the last `gamepadconnected` or `gamepaddisconnected` listener of your window goes away. The
  core listens only while a page uses gamepads, until WebKit has collected that page (after it
  left the back/forward cache); a gamepad listener of your own keeps the polling running.
