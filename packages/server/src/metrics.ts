import { Reason } from './wisp/protocol.js';

const PREFIX = 'browser_lite_relay_';
/** Upper bounds of the lookup time histogram, in seconds. */
const LOOKUP_BUCKETS = [0.01, 0.05, 0.25, 1, 5];

/** Names of the close reasons, as in the table of PROTOCOL.md. */
const REASONS: Record<number, string> = {
  [Reason.networkError]: 'reset',
  [Reason.invalid]: 'invalid',
  [Reason.unreachableHost]: 'name-not-resolved',
  [Reason.noResponse]: 'timeout',
  [Reason.refused]: 'refused',
  [Reason.timeout]: 'timeout',
  [Reason.blocked]: 'blocked',
  [Reason.throttled]: 'throttled',
  [Reason.addressUnreachable]: 'unreachable',
};

/** Why a client got no connection. */
export type Refusal = 'host' | 'origin' | 'address-limit' | 'unauthorized' | 'shutdown';

const increment = (counts: Map<string, number>, key: string, by = 1) =>
  counts.set(key, (counts.get(key) ?? 0) + by);

/** Counters of one relay. They hold numbers only, no addresses, names or tokens. */
export class RelayMetrics {
  private connections = 0;
  private connectionsTotal = 0;
  private streams = 0;
  private streamsTotal = 0;
  private lookupSeconds = 0;
  private readonly refusedConnections = new Map<string, number>();
  private readonly failedStreams = new Map<string, number>();
  private readonly bytes = new Map([
    ['to-target', 0],
    ['to-client', 0],
  ]);
  /** Lookups per bucket, the last one for all slower ones. */
  private readonly lookups = [...LOOKUP_BUCKETS, Number.POSITIVE_INFINITY].map((le) => ({
    le,
    count: 0,
  }));

  connected(): void {
    this.connections++;
    this.connectionsTotal++;
  }

  disconnected(): void {
    this.connections--;
  }

  refused(reason: Refusal): void {
    increment(this.refusedConnections, reason);
  }

  streamOpened(): void {
    this.streams++;
    this.streamsTotal++;
  }

  streamClosed(): void {
    this.streams--;
  }

  /** The relay ended or refused a stream with a close reason of PROTOCOL.md. */
  streamFailed(reason: number): void {
    const name = REASONS[reason];
    if (name) increment(this.failedStreams, name);
  }

  transferred(direction: 'to-target' | 'to-client', bytes: number): void {
    increment(this.bytes, direction, bytes);
  }

  lookedUp(seconds: number): void {
    this.lookupSeconds += seconds;
    const bucket = this.lookups.find(({ le }) => seconds <= le);
    if (bucket) bucket.count++;
  }

  /** The counters in Prometheus' text format. */
  text(): string {
    const lines: string[] = [];
    const family = (name: string, type: string, help: string, values: [string, number][]) => {
      lines.push(`# HELP ${PREFIX}${name} ${help}`, `# TYPE ${PREFIX}${name} ${type}`);
      for (const [suffix, value] of values) lines.push(`${PREFIX}${name}${suffix} ${value}`);
    };
    const labeled = (label: string, counts: Map<string, number>) =>
      [...counts].map(([key, value]): [string, number] => [`{${label}="${key}"}`, value]);
    family('connections', 'gauge', 'Open WebSockets', [['', this.connections]]);
    family('connections_total', 'counter', 'Accepted WebSockets', [['', this.connectionsTotal]]);
    family(
      'refused_connections_total',
      'counter',
      'Refused WebSockets',
      labeled('reason', this.refusedConnections),
    );
    family('streams', 'gauge', 'Open streams', [['', this.streams]]);
    family('streams_total', 'counter', 'Streams that passed the policy', [['', this.streamsTotal]]);
    family(
      'failed_streams_total',
      'counter',
      'Streams the relay refused or ended',
      labeled('reason', this.failedStreams),
    );
    family('bytes_total', 'counter', 'Bytes of the streams', labeled('direction', this.bytes));
    let count = 0;
    family('lookup_seconds', 'histogram', 'Time to resolve a name, without cached ones', [
      ...this.lookups.map((bucket): [string, number] => {
        count += bucket.count;
        const le = Number.isFinite(bucket.le) ? bucket.le : '+Inf';
        return [`_bucket{le="${le}"}`, count];
      }),
      ['_sum', this.lookupSeconds],
      ['_count', count],
    ]);
    return `${lines.join('\n')}\n`;
  }
}
