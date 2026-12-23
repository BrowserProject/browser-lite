import type net from 'node:net';
import type { WebSocket } from 'ws';
import type { Grant } from '../grant.js';
import type { RelayMetrics } from '../metrics.js';
import { portAllowed, type RelayPolicy } from '../policy.js';
import {
  BUFFER_SIZE,
  CLOSE,
  CONNECT,
  CONTINUE,
  type ConnectRequest,
  closePacket,
  continuePacket,
  DATA,
  dataPacket,
  parseConnect,
  parsePacket,
  Reason,
  STREAM_TCP,
  TOKEN,
  tokenRequestPacket,
} from './protocol.js';
import type { NameResolver } from './resolver.js';
import { allowedAddresses, ConnectError, connectSocket } from './target.js';
import { DeliveryWindow } from './window.js';

/** Without other traffic, a CONTINUE on stream 0 at least this often while streams are open. */
const KEEPALIVE_MS = 3000;
/** WebSocket ping interval; a client from which nothing arrives in one is dropped. */
const PING_MS = 30000;
/**
 * Also a ping after this many bytes: a client answers only once it has everything in front of
 * the ping, so with minutes of data on the way a slow one would seem dead.
 */
const PING_BYTES = 256 * 1024;
/** How often a client is asked for a fresh token until it sends one, more often in a short grace time. */
const RENEW_MS = 15000;
/** Payload of the last ping: its pong tells that everything sent before has arrived. */
const LAST_PING = 'last';
/** Above this many buffered bytes towards the client, targets that send are held. */
const SEND_BUFFER = 8 * 1024 * 1024;
/** How long a target may still read what the client sent before its stream was closed. */
const CLOSE_TIMEOUT_MS = 10000;
/** How long a client may take to answer the closing handshake of the WebSocket. */
const CLOSE_HANDSHAKE_MS = 1000;
/** Packets a stream may have unwritten; more means the client ignores flow control. */
const QUEUE_LIMIT = BUFFER_SIZE * 4;
/** Unwritten client bytes of all streams of a connection (draining ones too), at least. */
const CONNECTION_QUEUE_BYTES = 32 * 1024 * 1024;

export interface ConnectionOptions {
  policy: RelayPolicy;
  allowAddress: (address: string) => boolean;
  resolver: NameResolver;
  metrics: RelayMetrics;
  logger: Pick<Console, 'warn' | 'error'>;
  grant: Grant;
  /** Authorizes the client again with a fresh token (empty: it has none), null if refused. */
  renew(token: string): Promise<Grant | null>;
}

// Name of a target as in Chrome's socket pools: lower case, without trailing dot
const targetName = (hostname: string) => hostname.toLowerCase().replace(/\.$/, '');

// Printable ASCII only: the engine sends punycode names and IP literals
const validHostname = (hostname: string) =>
  hostname.length <= 253 && /^[\x21-\x7e]+$/.test(hostname);

/** Closes a WebSocket and drops it when the client does not answer soon. */
export function closeWebSocket(ws: WebSocket, code: number, reason: string): void {
  ws.close(code, reason);
  setTimeout(() => ws.terminate(), CLOSE_HANDSHAKE_MS).unref();
}

const expiryOf = (grant: Grant) => grant.expires ?? Number.POSITIVE_INFINITY;

class Stream {
  /** The connected socket to the target. */
  socket: net.Socket | null = null;
  /** The name of the target is being looked up with DNS queries. */
  resolving = false;
  /** Aborts resolving and connecting when the stream closes before. */
  readonly connecting = new AbortController();
  /** The client closed the stream, or the relay sent CLOSE. */
  closed = false;
  /** Client packets not yet handed to the operating system. */
  queued = 0;
  /** Bytes of these packets. */
  queuedBytes = 0;
  /** Client packets written since the last CONTINUE. */
  written = 0;
  /** Client packets that arrived before the socket existed. */
  pending: Buffer[] = [];
  idleTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly id: number,
    readonly name: string,
    readonly port: number,
  ) {}
}

/** One Wisp v1 session on an accepted WebSocket. */
export class WispConnection {
  private readonly streams = new Map<number, Stream>();
  /** Streams the client closed whose socket still writes what the client sent. */
  private readonly draining = new Set<Stream>();
  /** Per stream: what flow control allows, with room for packets in flight. */
  private readonly streamQueueBytes: number;
  private readonly connectionQueueBytes: number;
  private lastSend = 0;
  /** Something arrived from the client since the last check. Only that proves that it lives. */
  private alive = true;
  /** Bytes sent since the last ping. */
  private unpinged = 0;
  /** When the client's permission ends (ms since the epoch). */
  private expires: number;
  /** The client was asked for a fresh token and has not sent one yet. */
  private asked = false;
  private askedAt = Number.NEGATIVE_INFINITY;
  private readonly renewMs: number;
  /** The permission is over: no stream opens any more, what is on the way still arrives. */
  private ended = false;
  /** Streams whose target is not read while the client does not keep up. */
  private readonly held = new Set<Stream>();
  /** Bytes on the way to a client that acknowledges them (window.ts). */
  private readonly window = new DeliveryWindow();
  private readonly timers: NodeJS.Timeout[] = [];
  private resumeTimer: NodeJS.Timeout | null = null;
  /** Resolves when the WebSocket is closed and every stream is cleaned up. */
  readonly closed: Promise<void>;

  constructor(
    private readonly ws: WebSocket,
    private readonly options: ConnectionOptions,
  ) {
    this.renewMs = Math.min(RENEW_MS, options.policy.expiryGraceMs / 4);
    this.streamQueueBytes = 2 * BUFFER_SIZE * options.policy.maxPayload;
    this.connectionQueueBytes = Math.max(CONNECTION_QUEUE_BYTES, this.streamQueueBytes);
    this.expires = expiryOf(options.grant);
    options.metrics.connected();
    this.closed = new Promise((resolve) => ws.once('close', () => resolve(this.cleanup())));
    ws.on('message', (data, isBinary) => this.receive(data as Buffer, isBinary));
    ws.on('pong', (data) => {
      this.alive = true;
      if (data.toString() === LAST_PING) closeWebSocket(ws, 4401, 'token expired');
    });
    ws.on('error', () => ws.terminate());
    this.timers.push(
      setInterval(() => {
        this.checkExpiry();
        if (this.streams.size && Date.now() - this.lastSend >= KEEPALIVE_MS) this.greet();
      }, KEEPALIVE_MS / 3),
      setInterval(() => this.checkAlive(), PING_MS),
    );
    for (const timer of this.timers) timer.unref();
    this.greet();
  }

  /** Closes the WebSocket (going away) and all streams. */
  close(): Promise<void> {
    if (this.ws.readyState === this.ws.OPEN) closeWebSocket(this.ws, 1001, 'relay shutting down');
    return this.closed;
  }

  // A client that acknowledges (WispTransport) knows the question for a fresh token. Without one
  // the connection ends after the grace time, whatever is open on it
  private checkExpiry(): void {
    const now = Date.now();
    if (now < this.expires) return;
    if (now >= this.expires + this.options.policy.expiryGraceMs) {
      this.end();
    } else if (this.window.active && now - this.askedAt >= this.renewMs) {
      this.asked = true;
      this.askedAt = now;
      this.send(tokenRequestPacket());
    }
  }

  // One answer per question, so a client cannot keep `authorize` busy
  private async renew(token: string): Promise<void> {
    if (!this.asked) return;
    this.asked = false;
    const grant = await this.options.renew(token);
    if (!grant) return;
    this.expires = expiryOf(grant);
    this.askedAt = Number.NEGATIVE_INFINITY;
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const stream of [...this.streams.values()]) this.fail(stream, Reason.networkError);
    this.ws.ping(LAST_PING);
  }

  private checkAlive(): void {
    if (!this.alive) {
      this.ws.terminate();
      return;
    }
    this.alive = false;
    this.ping();
  }

  private ping(): void {
    this.unpinged = 0;
    this.ws.ping();
  }

  private greet(): void {
    this.send(continuePacket(0, BUFFER_SIZE));
  }

  private send(packet: Buffer): void {
    if (this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(packet);
    this.lastSend = Date.now();
    this.window.onSent(packet.length, this.lastSend);
    this.unpinged += packet.length;
    if (this.unpinged >= PING_BYTES) this.ping();
  }

  // Backpressure at the source: while the client does not keep up, a target that sent is not read
  // any more. Only the ones that send: a target that has not sent yet gets its first data out at
  // once, so a small response does not wait behind the large ones (holding all at once also let
  // a resumed socket that never read be paused again before it started)
  private holdIfBehind(stream: Stream): void {
    const behind = this.ws.bufferedAmount > SEND_BUFFER || this.window.full;
    if (!behind || this.held.has(stream)) return;
    this.held.add(stream);
    stream.socket?.pause();
    this.resumeTimer ??= setInterval(() => this.releaseHeld(), 10);
  }

  private releaseHeld(): void {
    const sending = this.ws.readyState === this.ws.OPEN;
    if (sending && (this.ws.bufferedAmount > SEND_BUFFER / 2 || !this.window.open)) return;
    if (this.resumeTimer) clearInterval(this.resumeTimer);
    this.resumeTimer = null;
    for (const stream of this.held) stream.socket?.resume();
    this.held.clear();
  }

  private receive(data: Buffer, isBinary: boolean): void {
    // Messages still arrive until the client answers the closing handshake
    if (this.ws.readyState !== this.ws.OPEN) return;
    this.alive = true;
    if (!isBinary) {
      closeWebSocket(this.ws, 1003, 'binary frames only');
      return;
    }
    const packet = parsePacket(data);
    if (!packet) {
      closeWebSocket(this.ws, 1002, 'malformed packet');
      return;
    }
    const stream = this.streams.get(packet.streamId);
    switch (packet.type) {
      case CONNECT:
        this.connect(packet.streamId, packet.payload);
        break;
      case DATA:
        if (stream) this.write(stream, packet.payload);
        break;
      case CLOSE:
        if (stream) this.closeByClient(stream);
        break;
      case CONTINUE:
        // On stream 0: what the client received in all (an extra of browser-lite, window.ts)
        if (packet.streamId === 0 && packet.payload.length >= 4) {
          this.window.onAck(packet.payload.readUInt32LE(0), Date.now());
          this.releaseHeld();
        }
        break;
      case TOKEN:
        if (packet.streamId === 0) void this.renew(packet.payload.toString());
        break;
      default:
        // Unknown types (Wisp v2 INFO) carry nothing for us
        break;
    }
  }

  private refuse(streamId: number, reason: number): void {
    this.options.metrics.streamFailed(reason);
    this.send(closePacket(streamId, reason));
  }

  /** Close reason for a CONNECT the policy does not allow, null if it may connect. */
  private check(request: ConnectRequest | null): number | null {
    const { policy, resolver } = this.options;
    if (!request?.hostname || !request.port) return Reason.invalid;
    if (this.ended) return Reason.networkError;
    const { streamType, hostname, port } = request;
    if (streamType !== STREAM_TCP) return Reason.blocked;
    if (!validHostname(hostname)) return Reason.invalid;
    if (!portAllowed(policy, port)) return Reason.blocked;
    if (this.streams.size + this.draining.size >= policy.streamsPerConnection)
      return Reason.throttled;
    const name = targetName(hostname);
    let sameTarget = 0;
    const lookups = new Set<string>();
    for (const other of this.streams.values()) {
      if (other.name === name && other.port === port) sameTarget++;
      if (other.resolving) lookups.add(other.name);
    }
    if (sameTarget >= policy.streamsPerHost) return Reason.throttled;
    const full = lookups.size >= policy.lookupsPerConnection;
    return full && !lookups.has(name) && !resolver.known(name) ? Reason.throttled : null;
  }

  private connect(streamId: number, payload: Buffer): void {
    if (streamId === 0 || this.streams.has(streamId)) {
      closeWebSocket(this.ws, 1002, 'invalid stream id');
      return;
    }
    const request = parseConnect(payload);
    // An empty target is the client asking whether the connection is alive: answer at once,
    // before every check, without logging and counting
    if (request && !request.hostname && !request.port) {
      this.send(closePacket(streamId, Reason.invalid));
      return;
    }
    const refusal = this.check(request);
    if (refusal !== null || !request) {
      this.refuse(streamId, refusal ?? Reason.invalid);
      return;
    }
    const stream = new Stream(streamId, targetName(request.hostname), request.port);
    this.streams.set(streamId, stream);
    this.options.metrics.streamOpened();
    this.touch(stream);
    this.open(stream).catch((error: unknown) => {
      if (stream.closed) return;
      if (!(error instanceof ConnectError))
        this.options.logger.error('relay: connect failed', error);
      this.fail(stream, error instanceof ConnectError ? error.reason : Reason.networkError);
    });
  }

  private async open(stream: Stream): Promise<void> {
    const { allowAddress, resolver } = this.options;
    const { signal } = stream.connecting;
    stream.resolving = !resolver.known(stream.name);
    const addresses = await allowedAddresses(stream.name, allowAddress, resolver, signal);
    stream.resolving = false;
    const socket = await connectSocket(stream.port, addresses, signal);
    if (stream.closed) {
      socket.destroy();
      return;
    }
    // Defense in depth: only checked addresses were tried
    if (!allowAddress(socket.remoteAddress ?? '')) {
      socket.destroy();
      throw new ConnectError(Reason.blocked, 'address not allowed');
    }
    stream.socket = socket;
    socket.on('data', (data: Buffer) => {
      if (stream.closed) return;
      this.touch(stream);
      this.options.metrics.transferred('to-client', data.length);
      this.send(dataPacket(stream.id, data));
      this.holdIfBehind(stream);
    });
    // Every end is voluntary, a reset after data too: the engine reads it as end of stream, which
    // responses delimited by the connection close rely on. An error is always followed by close.
    socket.on('error', () => {});
    socket.on('close', () => {
      stream.socket = null;
      this.draining.delete(stream);
      if (stream.closed) return;
      this.fail(stream, Reason.voluntary);
    });
    const pending = stream.pending;
    stream.pending = [];
    for (const data of pending) this.writeSocket(stream, data);
  }

  private write(stream: Stream, data: Buffer): void {
    if (stream.closed) return;
    this.touch(stream);
    stream.queuedBytes += data.length;
    if (
      ++stream.queued > QUEUE_LIMIT ||
      stream.queuedBytes > this.streamQueueBytes ||
      this.queuedBytes() > this.connectionQueueBytes
    ) {
      this.fail(stream, Reason.networkError);
      return;
    }
    if (stream.socket) this.writeSocket(stream, data);
    else stream.pending.push(data);
  }

  // A CONTINUE after every half buffer written; the remaining buffer accounts for what is still
  // queued, so a target that does not read stops the client
  private writeSocket(stream: Stream, data: Buffer): void {
    stream.socket?.write(data, (error) => {
      if (!error) this.options.metrics.transferred('to-target', data.length);
      stream.queued--;
      stream.queuedBytes -= data.length;
      if (stream.closed || ++stream.written < BUFFER_SIZE / 2) return;
      stream.written = 0;
      this.send(continuePacket(stream.id, Math.max(0, BUFFER_SIZE - stream.queued)));
    });
  }

  private queuedBytes(): number {
    let bytes = 0;
    for (const stream of this.streams.values()) bytes += stream.queuedBytes;
    for (const stream of this.draining) bytes += stream.queuedBytes;
    return bytes;
  }

  private touch(stream: Stream): void {
    const { idleTimeoutMs } = this.options.policy;
    if (!idleTimeoutMs) return;
    if (stream.idleTimer) stream.idleTimer.refresh();
    else stream.idleTimer = setTimeout(() => this.fail(stream, Reason.timeout), idleTimeoutMs);
  }

  /** The relay ends the stream: CLOSE to the client, socket gone. */
  private fail(stream: Stream, reason: number): void {
    if (stream.closed) return;
    this.release(stream);
    stream.socket?.destroy();
    this.refuse(stream.id, reason);
  }

  // What the client sent still reaches the target, then the socket is gone; data arriving from
  // the target is dropped
  private closeByClient(stream: Stream): void {
    this.release(stream);
    this.shutdown(stream);
  }

  private shutdown(stream: Stream): void {
    const socket = stream.socket;
    if (!socket) return;
    // Counts against the limits until the socket is gone
    this.draining.add(stream);
    socket.end(() => socket.destroy());
    setTimeout(() => socket.destroy(), CLOSE_TIMEOUT_MS).unref();
  }

  private release(stream: Stream): void {
    this.held.delete(stream);
    stream.closed = true;
    stream.connecting.abort();
    stream.pending = [];
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    this.streams.delete(stream.id);
    this.options.metrics.streamClosed();
  }

  private cleanup(): void {
    this.options.metrics.disconnected();
    for (const timer of this.timers) clearInterval(timer);
    if (this.resumeTimer) clearInterval(this.resumeTimer);
    for (const stream of [...this.streams.values()]) {
      this.release(stream);
      stream.socket?.resume();
      this.shutdown(stream);
    }
  }
}
