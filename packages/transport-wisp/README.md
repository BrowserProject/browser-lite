# @browser-lite/transport-wisp

The network of the browser-lite engine over a Wisp v1 relay: every TCP connection of the engine
becomes a stream over one of a few WebSockets. The engine handles TLS for HTTPS. The relay
can read plain HTTP ([security](../../docs/security.md)). Protocol and server rules: [PROTOCOL.md](PROTOCOL.md). The matching server is
`createRelay` of [@browser-lite/server](../server/README.md).

## Install

Not on npm yet: install the tarballs of a GitHub release together with `@browser-lite/core`
([README, Install](../../README.md#install)).

## Example

```ts
import { createBrowser } from '@browser-lite/core';
import { WispTransport } from '@browser-lite/transport-wisp';

const transport = new WispTransport({
  // Relative URLs resolve against location, http(s) stands for ws(s)
  url: '/wisp/',
  // Static token, or a function that fetches a fresh signed token for every connect
  token: async () => (await fetch('/relay-token')).text(),
});
transport.addEventListener('connectedchange', () => console.log('online', transport.connected));
const browser = await createBrowser({ engineUrl: '/engine/0.1.0/', transport });
```

Keep the transport to reuse it, or call `transport.close()` on failure and after
`await browser.destroy()` ([Lifecycle](../../docs/embedding.md#lifecycle)).

## API

`new WispTransport({ url, token?, connections? })` implements `Transport` of `@browser-lite/core`.
`url` may be relative (resolved against `location`) and `ws:`, `wss:`, `http:` or `https:`, else
TypeError. `connections` (1 to 8, default 3) is the number of WebSockets; a new stream goes to the
open one with the fewest streams. With packet loss one TCP connection carries only a part of
the link, several together come close to what a browser gets with its own connections; each counts
against `connectionsPerIp` of the relay (16 by default). There are never more, however short the
tokens live.
The token goes as the WebSocket subprotocol `bl-token.<base64url>` next to `wisp`, never in the
URL ([PROTOCOL.md](PROTOCOL.md)).

| Member | |
| --- | --- |
| `connected` | false while the relay cannot be reached; event `connectedchange` on every change |
| event `error` | `reason` `unauthorized` (the relay refused the token) or `refused` (the server answers HTTP but opens no WebSocket: the relay's limit per address, a wrong origin or host, or no relay at the URL; a page cannot read which); the retries slow down |
| `openTCP(host, port)` | a `TransportStream`; `onclose` gets a `CloseReason` |
| `preconnect()` | opens the WebSockets now (`createBrowser` calls it while the engine loads) |
| `close()` | closes all streams (`transport-down`) and stops reconnecting |

Behaviour:

- The WebSockets open with `preconnect()` or the first streams. After that each one always
  reconnects: a dropped connection is replaced at once, otherwise it retries every 2 s.
  Repeated refusals back off up to 60 s. The token provider and the Wisp handshake
  each have 15 s. A late token is ignored. Closing the transport stops waiting for a token,
  but the provider owns cancellation of its own fetch.
  `connected` is true while one WebSocket is open. Without one it turns false with the first
  attempt that fails, not only once all have (#840).
- When the token of a WebSocket expired, the relay asks for a fresh one and the streams go on
  ([PROTOCOL.md](PROTOCOL.md)). Pass a function as `token`: with a fixed one the relay ends the
  WebSocket at the latest 10 minutes later, and the next one is refused (`unauthorized`).
- Flow control by Wisp credit; `onsent` reports bytes that left the transport (backpressure for
  the engine's sockets).
- Acknowledges what arrived, so a relay of `@browser-lite/server` keeps only about two round
  trips of data on the way and a small response does not queue behind large downloads
  ([PROTOCOL.md](PROTOCOL.md)); other Wisp servers ignore it.
- With open streams, a relay silent for 10 s gets a probe. A host `offline` or `online` event
  requests a probe immediately, even on idle connections. The transport gives the relay 5 s to
  answer before replacing the connection (#1101). A probe waits for queued sends to drain.
- A page cannot read the status of a refused WebSocket. `refused` therefore needs a server
  whose plain HTTP answer the page may read (same origin, or CORS), else the transport is only
  offline. Any HTTP server counts, so word the message of `refused` neutrally.
- Uses the `WebSocket` of `globalThis` at construction time.
