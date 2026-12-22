import ipaddr from 'ipaddr.js';

/** Limits and address rules of one relay instance. */
export interface RelayPolicy {
  /**
   * Allow loopback, private, link-local and every other non-public address. Only for tests with
   * local servers. Default false: only global unicast addresses (SSRF protection).
   */
  allowPrivateAddresses: boolean;
  /** Target ports the relay connects to, or `'any'`. Default `[80, 443, 8080, 8443]`. */
  ports: number[] | 'any';
  /** Open streams per WebSocket connection. Default 256. */
  streamsPerConnection: number;
  /** Open streams per WebSocket connection to the same host name and port. Default 64. */
  streamsPerHost: number;
  /**
   * Names one WebSocket connection may look up with DNS queries at the same time (streams to the
   * same name count once, cached names not at all). Default 64.
   */
  lookupsPerConnection: number;
  /** Ends the lookup of a name after this many ms. Default 10000. */
  lookupTimeoutMs: number;
  /**
   * Accepted WebSocket connections per client address, for IPv6 per /64 network (what one client
   * usually gets). WispTransport opens 3, for a moment twice as many after its token expired.
   * Default 16.
   */
  connectionsPerIp: number;
  /**
   * How long a connection may stay whose grant (`authorize`) expired. WispTransport moves to a new
   * one meanwhile and closes the old one after its last stream, other clients are closed once no
   * stream is open. Then its streams end; data already on the way is still delivered. 0 leaves no
   * time to move. Default 600000 (10 minutes).
   */
  expiryGraceMs: number;
  /**
   * Largest WebSocket message the relay accepts, in bytes. Default 64 KiB plus the 5 byte packet
   * header: the largest packet of WispTransport. Client data waiting for a slow target is limited
   * to 2 * 128 packets of this size per stream and at least 32 MiB per connection.
   */
  maxPayload: number;
  /** Closes a stream without traffic in either direction after this many ms; 0 never. Default 0. */
  idleTimeoutMs: number;
}

/** The policy used for every field the caller leaves out. */
export const DEFAULT_POLICY: Readonly<RelayPolicy> = Object.freeze({
  allowPrivateAddresses: false,
  ports: [80, 443, 8080, 8443],
  streamsPerConnection: 256,
  streamsPerHost: 64,
  lookupsPerConnection: 64,
  lookupTimeoutMs: 10000,
  connectionsPerIp: 16,
  expiryGraceMs: 10 * 60 * 1000,
  maxPayload: 64 * 1024 + 5,
  idleTimeoutMs: 0,
});

function positiveInteger(name: string, value: number, allowZero = false): number {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1))
    throw new TypeError(
      `policy.${name} must be a ${allowZero ? 'non-negative' : 'positive'} integer`,
    );
  return value;
}

/** Fills in defaults and validates; throws a TypeError for invalid values. */
export function resolvePolicy(policy: Partial<RelayPolicy> = {}): RelayPolicy {
  const merged = { ...DEFAULT_POLICY, ...policy };
  const { ports } = merged;
  if (
    ports !== 'any' &&
    (!Array.isArray(ports) || !ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536))
  )
    throw new TypeError("policy.ports must be 'any' or an array of ports 1..65535");
  return {
    allowPrivateAddresses: merged.allowPrivateAddresses === true,
    ports: ports === 'any' ? 'any' : [...ports],
    streamsPerConnection: positiveInteger('streamsPerConnection', merged.streamsPerConnection),
    streamsPerHost: positiveInteger('streamsPerHost', merged.streamsPerHost),
    lookupsPerConnection: positiveInteger('lookupsPerConnection', merged.lookupsPerConnection),
    lookupTimeoutMs: positiveInteger('lookupTimeoutMs', merged.lookupTimeoutMs),
    connectionsPerIp: positiveInteger('connectionsPerIp', merged.connectionsPerIp),
    expiryGraceMs: positiveInteger('expiryGraceMs', merged.expiryGraceMs, true),
    maxPayload: positiveInteger('maxPayload', merged.maxPayload),
    idleTimeoutMs: positiveInteger('idleTimeoutMs', merged.idleTimeoutMs, true),
  };
}

/** True if the policy allows connecting to this target port. */
export function portAllowed(policy: RelayPolicy, port: number): boolean {
  return policy.ports === 'any' || policy.ports.includes(port);
}

/**
 * True for a global unicast address. IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is converted to IPv4
 * first, so loopback, private networks, link-local, ULA (`fd00::/8`), NAT64 and similar ranges are
 * all rejected.
 */
export function isPublicAddress(address: string): boolean {
  return ipaddr.isValid(address) && ipaddr.process(address).range() === 'unicast';
}

/**
 * What counts as one client for `connectionsPerIp`: an IPv4 address (also written as IPv4-mapped
 * IPv6) or the /64 network of an IPv6 address, in which a client picks its addresses freely.
 */
export function clientKey(address: string): string {
  if (!ipaddr.isValid(address)) return address;
  const parsed = ipaddr.process(address);
  return parsed instanceof ipaddr.IPv6
    ? `${parsed.parts
        .slice(0, 4)
        .map((part) => part.toString(16))
        .join(':')}::/64`
    : parsed.toString();
}
