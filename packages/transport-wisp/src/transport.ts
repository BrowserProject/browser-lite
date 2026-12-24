import type { Transport, TransportStream } from '@browser-lite/core';
import { WispErrorEvent, type WispTransportOptions } from './api.js';
import { type SessionState, WispSession } from './session.js';

const DEFAULT_CONNECTIONS = 3;
const MAX_CONNECTIONS = 8;
/** Refusals of several WebSockets at once are one `error`. */
const ERROR_INTERVAL_MS = 1000;
/** Where a new stream goes first: one that waits for a WebSocket fails when that does. */
const PREFERENCE: readonly SessionState[] = ['open', 'connecting', 'down'];

/**
 * Transport of the engine over a Wisp v1 relay: TCP streams over several WebSockets
 * ({@link WispTransportOptions.connections}), each with flow control, reconnect and a dead
 * connection probe; a new stream goes to the open WebSocket with the fewest streams.
 * Dispatches `connectedchange` when {@link connected} changes and a {@link WispErrorEvent}
 * `error` when the relay refuses the token or the server opens no WebSocket. The WebSockets open
 * with {@link preconnect} or the first streams; after that the transport keeps reconnecting until
 * {@link close}, also after the browser was destroyed: close it when it is no longer used. Uses
 * the `WebSocket` of `globalThis` at construction time.
 */
export class WispTransport extends EventTarget implements Transport {
  private readonly sessions: WispSession[];
  private isConnected = true;
  private lastError = 0;

  constructor(o: WispTransportOptions) {
    super();
    if (!o || (typeof o.url !== 'string' && !(o.url instanceof URL)))
      throw new TypeError('WispTransport: url is required');
    const base = (globalThis as { location?: { href: string } }).location?.href;
    const url = new URL(o.url, base);
    // Older browsers only accept ws: and wss: in the WebSocket constructor
    if (url.protocol === 'http:') url.protocol = 'ws:';
    else if (url.protocol === 'https:') url.protocol = 'wss:';
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:')
      throw new TypeError(`WispTransport: not a WebSocket URL: ${url.href}`);
    const count = o.connections ?? DEFAULT_CONNECTIONS;
    if (!Number.isInteger(count) || count < 1 || count > MAX_CONNECTIONS)
      throw new TypeError(`WispTransport: connections must be 1 to ${MAX_CONNECTIONS}`);
    const WebSocketClass = globalThis.WebSocket;
    this.sessions = Array.from({ length: count }, () => {
      const session = new WispSession(url, o.token, WebSocketClass);
      session.addEventListener('statechange', () => this.updateConnected(session.state));
      session.addEventListener('error', (event) => {
        const { reason } = event as WispErrorEvent;
        // With one WebSocket at the relay the pages load, refused further ones only retry
        if (reason === 'refused' && this.isConnected) return;
        if (Date.now() - this.lastError < ERROR_INTERVAL_MS) return;
        this.lastError = Date.now();
        this.dispatchEvent(new WispErrorEvent(reason));
      });
      return session;
    });
  }

  /** False while the relay cannot be reached (pages see `navigator.onLine` false). */
  get connected(): boolean {
    return this.isConnected;
  }

  /** Opens a TCP stream to host:port through the relay. */
  openTCP(host: string, port: number): TransportStream {
    let best = this.sessions[0] as WispSession;
    for (const session of this.sessions) {
      const ahead = PREFERENCE.indexOf(session.state) - PREFERENCE.indexOf(best.state);
      if (ahead < 0 || (ahead === 0 && session.streamCount < best.streamCount)) best = session;
    }
    return best.openTCP(host, port);
  }

  /** Opens the WebSockets now instead of with the first streams (`createBrowser` calls it). */
  preconnect(): void {
    for (const session of this.sessions) session.preconnect();
  }

  /** Closes the WebSockets and all streams; the transport does not reconnect anymore. */
  close(): void {
    for (const session of this.sessions) session.close();
  }

  // Connected while one WebSocket is open, offline with the first attempt that fails without one:
  // its streams have failed, and pages wait for `online` to load again. The other attempts may
  // take long, Firefox delays them all after a failure
  private updateConnected(changed: SessionState): void {
    const connected =
      this.sessions.some((session) => session.state === 'open') ||
      (changed !== 'down' && this.isConnected);
    if (connected === this.isConnected) return;
    this.isConnected = connected;
    this.dispatchEvent(new Event('connectedchange'));
  }
}
