import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { type WebSocket, WebSocketServer } from 'ws';
import { type Grant, grantOf } from './grant.js';
import { hostCheck } from './hosts.js';
import { type Refusal, RelayMetrics } from './metrics.js';
import { clientKey, isPublicAddress, type RelayPolicy, resolvePolicy } from './policy.js';
import { closeWebSocket, WispConnection } from './wisp/connection.js';
import { SUBPROTOCOL, TOKEN_SUBPROTOCOL } from './wisp/protocol.js';
import { NameResolver, SYSTEM_HOSTS } from './wisp/resolver.js';

/** Options of {@link createRelay}. */
export interface RelayOptions {
  /** URL path prefix of the WebSocket endpoint. Default `'/wisp/'`. */
  path?: string;
  /**
   * Decides whether a WebSocket upgrade may connect (required). Return `() => true` explicitly
   * for an open relay, or a {@link Grant} for one that expires. See `authorizeToken` in
   * `@browser-lite/server/token`; WispTransport sends its token as the WebSocket subprotocol
   * `bl-token.<base64url>`, never in the URL. When a grant expired, WispTransport sends a fresh
   * token over its connection and this is called again: with the request of the upgrade, the
   * token in the same header.
   */
  authorize(req: IncomingMessage, url: URL): boolean | Grant | Promise<boolean | Grant>;
  /**
   * Origins allowed to connect, as full origins (`'https://example.org'`, `'*'` for any) or a
   * function. Default: the host of the `Origin` header equals the `Host` header. Requests without
   * `Origin` (non-browser clients) always pass; the check protects against cross-site WebSocket
   * hijacking, not against other clients.
   */
  allowedOrigins?: string[] | ((origin: string | undefined) => boolean);
  /**
   * Host names the relay answers under besides IP addresses and `localhost` (an entry starting
   * with `.` matches every name ending with it); other `Host` headers get 403. The origin check
   * does not stop DNS rebinding (the rebound page is same-origin), so set this for a relay
   * without `authorize` checks. Default: every host.
   */
  hosts?: string[];
  /**
   * Address of the client for `connectionsPerIp`. Default: the socket's remote address. Behind a
   * reverse proxy, derive it from a header the proxy sets.
   */
  clientAddress?(req: IncomingMessage): string;
  /**
   * DNS servers that resolve the targets' names, as `address` or `address:port`. Default: those
   * of the system. Its hosts file only counts with `policy.allowPrivateAddresses`.
   */
  dnsServers?: string[];
  /** Limits and address rules; missing fields use the defaults of {@link RelayPolicy}. */
  policy?: Partial<RelayPolicy>;
  /** Where unexpected errors go. Default `console`. Never receives stream contents. */
  logger?: Pick<Console, 'warn' | 'error'>;
}

/** A Wisp v1 relay (TCP over WebSocket) to attach to a Node HTTP server. */
export interface Relay {
  /**
   * Handles an `upgrade` event of `node:http`. Returns false if the request path is not the
   * relay's path (the caller handles the request), true otherwise (accepted or refused).
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /**
   * Connections, streams, bytes, refusals by reason and lookup times in Prometheus' text format
   * (`text/plain; version=0.0.4`). Holds no addresses, names or tokens.
   */
  metrics(): string;
  /** Refuses new connections and closes all open ones. */
  close(): Promise<void>;
}

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

function hostOf(origin: string): { protocol: string; host: string } | null {
  try {
    const url = new URL(origin);
    return { protocol: url.protocol, host: url.host.toLowerCase() };
  } catch {
    return null;
  }
}

function originCheck(allowed: RelayOptions['allowedOrigins']): (req: IncomingMessage) => boolean {
  const originOf = (req: IncomingMessage) => req.headers.origin;
  if (typeof allowed === 'function') return (req) => allowed(originOf(req));
  if (Array.isArray(allowed)) {
    const any = allowed.includes('*');
    const origins = new Set(allowed.filter((o) => o !== '*').map((o) => new URL(o).origin));
    return (req) => {
      const origin = originOf(req);
      return origin === undefined || any || origins.has(origin.toLowerCase());
    };
  }
  return (req) => {
    const origin = originOf(req);
    if (origin === undefined) return true;
    const parsed = hostOf(origin);
    if (!parsed) return false;
    let host = (req.headers.host ?? '').toLowerCase();
    const port = DEFAULT_PORTS[parsed.protocol];
    if (port && host.endsWith(`:${port}`)) host = host.slice(0, -port.length - 1);
    return parsed.host === host;
  };
}

const REFUSAL_STATUS = {
  shutdown: '503 Service Unavailable',
  host: '403 Forbidden',
  origin: '403 Forbidden',
  'address-limit': '429 Too Many Requests',
} satisfies Partial<Record<Refusal, string>>;

// A page cannot read the HTTP status of a refused upgrade: a wrong or missing token completes it
// and closes at once with 4401, which WispTransport reports as unauthorized (PROTOCOL.md)
function refuseToken(ws: WebSocket): void {
  // A malformed frame of the client is an error event, which without a listener ends the process
  ws.on('error', () => ws.terminate());
  closeWebSocket(ws, 4401, 'unauthorized');
}

/**
 * Makes requests for the renewals of a connection: the upgrade as it arrived, with another token
 * (empty: the one it came with). What `authorize` stored on the request is hidden, because a
 * session middleware that finds its earlier result there does not look the session up again.
 */
function renewals(req: IncomingMessage): (token: string) => IncomingMessage {
  const arrived = new Set(Object.keys(req));
  return (token) => {
    const added = Object.keys(req).filter((key) => !arrived.has(key));
    const hidden = Object.fromEntries(
      added.map((key) => [key, { value: undefined, writable: true, configurable: true }]),
    );
    if (!token) return Object.create(req, hidden);
    const offered = `${SUBPROTOCOL}, ${TOKEN_SUBPROTOCOL}${Buffer.from(token).toString('base64url')}`;
    const headers = { ...req.headers, 'sec-websocket-protocol': offered };
    return Object.create(req, { ...hidden, headers: { value: headers } });
  };
}

/**
 * Creates a Wisp v1 relay: browsers open TCP connections through it. Only TCP, only allowed
 * ports, only public addresses (checked on the address actually connected), limits per instance.
 */
export function createRelay(options: RelayOptions): Relay {
  if (typeof options?.authorize !== 'function')
    throw new TypeError('createRelay: options.authorize is required');
  const policy = resolvePolicy(options.policy);
  const path = options.path ?? '/wisp/';
  const logger = options.logger ?? console;
  const allowOrigin = originCheck(options.allowedOrigins);
  const allowHost = options.hosts ? hostCheck(options.hosts) : () => true;
  const clientAddress = options.clientAddress ?? ((req) => req.socket.remoteAddress ?? '');
  const allowAddress = policy.allowPrivateAddresses
    ? (address: string) => net.isIP(address) !== 0
    : isPublicAddress;
  const metrics = new RelayMetrics();
  const resolver = new NameResolver({
    servers: options.dnsServers,
    hostsFile: policy.allowPrivateAddresses ? SYSTEM_HOSTS : null,
    timeoutMs: policy.lookupTimeoutMs,
    onLookup: (seconds) => metrics.lookedUp(seconds),
  });
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: policy.maxPayload,
    perMessageDeflate: false,
    clientTracking: false,
    // Never echo the token entry of the offered subprotocols
    handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
  });
  /** Accepted WebSockets per client ({@link clientKey}). */
  const perClient = new Map<string, number>();
  /** Sockets without a connection: still being authorized, or refused and closing. */
  const waiting = new Set<Duplex>();
  const connections = new Set<WispConnection>();
  let closed = false;

  function refuse(socket: Duplex, reason: keyof typeof REFUSAL_STATUS): void {
    metrics.refused(reason);
    if (socket.destroyed) return;
    socket.end(
      `HTTP/1.1 ${REFUSAL_STATUS[reason]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      () => socket.destroy(),
    );
  }

  async function authorize(req: IncomingMessage, url: URL): Promise<Grant | null> {
    try {
      return grantOf(await options.authorize(req, url));
    } catch (error) {
      logger.error('relay: authorize failed', error);
      return null;
    }
  }

  async function accept(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
    if (closed) return refuse(socket, 'shutdown');
    if (!allowHost(req.headers.host)) return refuse(socket, 'host');
    if (!allowOrigin(req)) return refuse(socket, 'origin');
    const client = clientKey(clientAddress(req));
    const isFull = () => (perClient.get(client) ?? 0) >= policy.connectionsPerIp;
    if (isFull()) return refuse(socket, 'address-limit');
    const renewal = renewals(req);
    const grant = await authorize(req, url);
    if (socket.destroyed) return;
    if (!grant) {
      metrics.refused('unauthorized');
      return sockets.handleUpgrade(req, socket, head, refuseToken);
    }
    // Only accepted clients count, and others may have connected meanwhile
    if (isFull()) return refuse(socket, 'address-limit');
    perClient.set(client, (perClient.get(client) ?? 0) + 1);
    waiting.delete(socket);
    socket.once('close', () => {
      const left = (perClient.get(client) ?? 1) - 1;
      if (left) perClient.set(client, left);
      else perClient.delete(client);
    });
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const connection = new WispConnection(ws, {
        policy,
        allowAddress,
        resolver,
        metrics,
        logger,
        grant,
        renew: (token) => authorize(renewal(token), url),
      });
      connections.add(connection);
      connection.closed.then(() => connections.delete(connection));
    });
  }

  return {
    handleUpgrade(req, socket, head) {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return false;
      }
      if (!url.pathname.startsWith(path)) return false;
      socket.on('error', () => socket.destroy());
      waiting.add(socket);
      socket.once('close', () => waiting.delete(socket));
      accept(req, socket, head, url).catch((error: unknown) => {
        logger.error('relay: upgrade failed', error);
        socket.destroy();
      });
      return true;
    },
    metrics: () => metrics.text(),
    async close() {
      closed = true;
      for (const socket of waiting) socket.destroy();
      await Promise.all([...connections].map((connection) => connection.close()));
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}
