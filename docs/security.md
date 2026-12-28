# Security

browser-lite runs untrusted web pages inside your page. The engine isolates the pages from each
other like WebKit does, but everything runs in **your origin** and **your realm**. This page lists
what that means and what to do before going to production. Setup details: [embedding.md](embedding.md).

## Threat model

| Risk | Why | Mitigation |
|---|---|---|
| Scripts on the browser page reach everything | The engine's memory (`SharedArrayBuffer`), the Emscripten module and all its workers live in the host realm. Any script there can read cookies, passwords and page contents of every site the user visits inside browser-lite | No third-party scripts (analytics, ads, tag managers) on the page that runs the browser. Use a dedicated subdomain and a strict CSP |
| Storage is origin-wide | The namespace directory in OPFS (cookies, localStorage, IndexedDB of all sites, with the CryptoKeys pages keep there, also non-extractable ones, unwrapped like in Chrome and Firefox), their last commits in localStorage (#906), the HTTP cache and the locks belong to the origin, not the route: any script on any page of that origin can read them | In production use a dedicated subdomain; with a route the whole origin must be free of untrusted scripts |
| Cache timing across sites | A page could tell from cache hits whether the user visited another site | The persistent HTTP cache is partitioned like Chrome's HTTP cache (top site, frame site, subframe document; #213 in [decisions.md](decisions.md)), so this side channel is closed for it. WebKit's memory cache is not partitioned: while the engine runs, all views share it, so a resource another site loaded in the same session can still come faster. It is emptied when the engine restarts |
| Requests of other sites with the user's cookies | A page can send requests to a site where the user is signed in | `SameSite=Strict` and `Lax` are enforced for requests, frames, workers, WebSockets, `document.cookie` and `cookieStore` (#785). A cookie without the attribute goes along like in WebKit (Chrome treats it as `Lax`), and third-party cookies are not blocked. A link the host opens in a new tab (`open-tab`, a context menu) counts as a typed address, so `Strict` cookies go along |
| `:visited` across sites | A page could try to tell from the style of its links which addresses the user visited | WebCore lets `:visited` change only colors and `getComputedStyle` reports the unvisited style. The visited addresses are not partitioned by site, like in Safari and Firefox (Chrome splits them by top site and frame origin), so timing attacks on repaints stay as possible as there; the integrator decides what the engine gets with `addVisitedLinks` (#480) |
| A page that ends the engine | All tabs share one engine, so a page that made it run out of stack would close all of them | A build step makes every recursive function of the engine look for machine stack, and what a page can nest or chain without end is a loop or has a limit ([deep trees](architecture.md#deep-trees), also for what the step cannot see) |
| Debug hooks | `debug: true` exposes `browser.debug` (eval in pages, memory reports, crash, raw module) and enables the engine test hooks (`BL_TEST_HOOKS`) | Only in development. The demo enables it only with `?debug=1` |
| Extra CA certificates | A trusted extra CA lets whoever holds its key read all TLS inside the engine | `engine.extraCA` only from code you control; never from URL parameters or stored settings. `engine.env` rejects `BL_EXTRA_CA` |
| Relay as an open proxy | Anyone who can reach the relay can make TCP connections from your server | `authorize` is required (signed tokens with a short TTL, which a connection outlives only by a grace time), `allowedOrigins` against cross-site WebSocket hijacking, `hosts` against DNS rebinding (the origin check does not stop it), per-address limits (`connectionsPerIp`, `clientAddress` behind proxies), stream, buffer and timeout limits in `policy` |
| SSRF through the relay | Pages could reach your LAN, loopback or cloud metadata services | The relay connects only to public unicast addresses and web ports (`policy.ports`, `'browser'` only for users you trust), checks the address it actually connects to (DNS rebinding safe). `allowPrivateAddresses` and `RELAY_ALLOW_LOCAL` only in tests |
| WebRTC reveals the IP | Peer connections use the host browser's network, not the relay | `webrtc()` is opt-in; enable it only when users expect it |
| Untrusted PDFs | The file can contain scripts, actions and links | The [demo viewer](../apps/demo/README.md#pdf) runs on an opaque origin with PDF scripting off and no network access. Keep PDF.js updated. Only a user action in the focused viewer can request saving or opening an HTTP(S) link in WebKit |
| Error page in the failed site's origin | The engine shows its error page under the URL that failed, so a malicious template would run in that site's origin | The engine HTML-escapes every placeholder and prepends a CSP without scripts (`default-src 'none'; style-src 'unsafe-inline'; img-src data:`); the retry button is the engine's own listener. Keep custom `errorPage` templates static |
| Lookalike addresses | An internationalized host (`xn--` in the URL) shown in Unicode could pass for another site (`apple.com` written with a Cyrillic letter) | Show addresses with `displayURL` and `displayHost` of `@browser-lite/ui`: Unicode only for hosts that pass spoofing checks like Chrome's ([below](#internationalized-addresses)); the demo uses them everywhere it shows an address |
| Permissions under your origin | The host browser grants camera, location, notifications to your origin once, for all pages inside | Keep the `permission` handler asking per page origin, persist decisions in a `PermissionStore` you control, offer a way to revoke them |
| Profile on the server | `createProfileStore` stores cookies (sign-ins) unencrypted | `authorize` is required, with its own token audience (`profile`) so a relay token never opens it; the store also checks `Host` (DNS rebinding) and refuses simple cross-site requests |

The relay sees target names, ports, traffic sizes and timing. For HTTPS and secure WebSockets
the engine handles TLS with the target, so the relay cannot read the application data.
For HTTP and plain WebSockets it can read and change the traffic. A secure WebSocket to
the relay protects only the hop to the relay. Keep that distinction in mind when implementing
an address bar: [typed addresses](../packages/core/README.md) can fall back to HTTP.

The engine offers the TLS parameters of the WebKit browser on Linux
its user agent names (WebKitGTK with GnuTLS, #667), also `rsa_pkcs1_sha1` and `ecdsa_sha1`
(offered, a server signature with SHA-1 is still refused). Like GnuTLS it sends no extended
master secret extension; TLS 1.0 and 1.1, which GnuTLS still offers, stay off.

## Internationalized addresses

URLs and the engine carry a host in ASCII (`xn--r8jz45g.xn--zckzah`, a Japanese test address);
like Chrome, Firefox and Safari, `displayHost` and `displayURL` of `@browser-lite/ui` show it in
Unicode when every label passes these checks, else the whole host stays as it is:

- only letters, marks and digits of the recommended scripts of Unicode UAX 31 and `-`, without
  characters that look like others or like punctuation (IPA, small capitals, modifier letters,
  historic Cyrillic and Latin, sharp s and final sigma, invisible characters);
- one script per label, Latin together with Chinese, Japanese or Korean counting as one (UTS 39
  "highly restrictive", Chrome's level), digits of one numbering system, no combining mark twice
  in a row and the combining diacriticals only after a Latin, Greek or Cyrillic letter;
- Japanese characters that look like a slash only next to Japanese, the long vowel mark only
  after kana;
- a label in Cyrillic, Greek or Armenian made only of letters that look like Latin ones
  (`apple` in Cyrillic) only under a top level domain in that script or of a country that writes it.

After the host `displayURL` shows percent escapes of UTF-8 characters decoded like Chrome
(`Z%C3%BCrich` with the u umlaut it encodes). Escapes stay for ASCII (`%2F`, `%3F`, `%23`, `%25`,
`%20` would change the address), for bytes that are not well-formed UTF-8, and for characters
that cannot be seen or could mislead: white space, controls, format characters (bidi controls
like U+202E), default ignorables, unassigned and private use code points, the blank braille
pattern and the lock symbols Chrome keeps escaped. The shown text loads the same address again;
copying the whole address copies the escaped one.

Not done: Chrome's comparison with the skeletons of popular domains (it needs their list; Firefox
and Safari do without). The engine's error page names the host by WebKit's own rules
(`URLHelpers`), which keep Cyrillic and Greek hosts outside their top level domains in ASCII.

## Security updates

The engine processes data from arbitrary sites, so its pins must not fall behind:

- Once a week: the [WebKitGTK and WPE WebKit advisories](https://wpewebkit.org/security/) and the
  releases of the libraries in `deps/sources.txt`, first OpenSSL, curl, nghttp2 and the decoders of
  images, fonts and XML.
- Target for an engine with the fixes: 7 days when pages or servers can reach a flaw that allows
  code execution or memory corruption, or one that is exploited, else 30 days. These are goals of
  the project, not a commitment.
- WebKit moves to the newest release of its stable WPE series (`versions.env`); a new series only
  when the old one gets no more fixes. A library whose flaw the engine cannot reach may wait, with
  the reason in [decisions.md](decisions.md).

Integrators ship the fixes by updating all packages and the engine files together.

## Production checklist

- The browser runs on its own subdomain (a route only if no page of the origin runs untrusted
  scripts), served with COOP, COEP and CORP.
- No third-party scripts on that page; a CSP like the one in [embedding.md](embedding.md).
- `debug` is false; no `engine.env` from user input; `engine.extraCA` unset or from code.
- Engine files same-origin, versioned folder, matching the core version, kept current
  ([above](#security-updates)).
- Relay: `authorize` with signed short-lived tokens (`signToken` with an audience, secret of at
  least 32 characters) rather than a static token, `allowedOrigins` and `hosts` set explicitly,
  `clientAddress` correct behind your proxy, `allowPrivateAddresses` false, limits reviewed.
- The relay and profile endpoints are not reachable without a token (the `browser-lite-server`
  command without `RELAY_TOKEN` or `RELAY_SECRET` defaults to loopback, but any client
  that can reach it has access. Never expose it through a proxy or HOST override).
- `webrtc()` only if wanted; `services` limited to what you need.
- A `PermissionStore` with a way for users to see and revoke decisions.
- HTTPS everywhere (cross-origin isolation needs a secure context).
- Tokens are never logged and never in URLs (the server package does not log them and reads them
  only from the WebSocket subprotocol or `Authorization`; check your proxy).

