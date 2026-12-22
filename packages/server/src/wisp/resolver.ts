import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import net from 'node:net';

/** Wait for one answer, doubled with each of the {@link TRIES}. */
const TRY_TIMEOUT_MS = 2500;
const TRIES = 3;
/** How long IPv4 addresses wait for the IPv6 ones, whose query some servers drop. */
const IPV6_EXTRA_MS = 500;
/** Errors that say that a name has no addresses of a family; after others it may have some. */
const NO_ADDRESSES = new Set<string | undefined>([dns.NODATA, dns.NOTFOUND]);
const CACHE_ENTRIES = 1000;
const MAX_CACHE_MS = 5 * 60 * 1000;

const LOOPBACK: LookupAddress[] = [
  { address: '::1', family: 6 },
  { address: '127.0.0.1', family: 4 },
];

/** The hosts file of the system. */
export const SYSTEM_HOSTS =
  process.platform === 'win32'
    ? `${process.env.SystemRoot}\\System32\\drivers\\etc\\hosts`
    : '/etc/hosts';

export interface ResolverOptions {
  /** DNS servers instead of the system's, `address` or `address:port`. */
  servers?: string[];
  /** Hosts file whose names go before DNS, null for none. */
  hostsFile: string | null;
  /** Deadline of a lookup. */
  timeoutMs: number;
  /** Called after each lookup with its duration. */
  onLookup?(seconds: number): void;
}

interface Lookup {
  result: Promise<LookupAddress[]>;
  waiting: number;
  cancel(): void;
}

// Read synchronously: the asynchronous functions of node:fs wait for libuv's thread pool
function fromHosts(file: string, name: string): LookupAddress[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line) => {
    const [address = '', ...names] = line.replace(/#.*/, '').trim().toLowerCase().split(/\s+/);
    const family = net.isIP(address);
    return family && names.includes(name) ? [{ address, family }] : [];
  });
}

/**
 * Resolves host names by asking the DNS servers directly. `dns.lookup` runs in libuv's thread
 * pool of four and cannot be cancelled: a few names whose servers never answer stop resolution
 * for the whole process. Lookups of the same name are shared and cached for the TTL of their
 * records, `localhost` is always loopback (RFC 6761).
 */
export class NameResolver {
  private readonly cache = new Map<string, { addresses: LookupAddress[]; expires: number }>();
  private readonly lookups = new Map<string, Lookup>();

  constructor(private readonly options: ResolverOptions) {}

  /** Addresses of a name (or address) that needs no DNS query, null for every other one. */
  known(name: string): LookupAddress[] | null {
    const family = net.isIP(name);
    if (family) return [{ address: name, family }];
    if (name === 'localhost' || name.endsWith('.localhost')) return LOOPBACK;
    const { hostsFile } = this.options;
    const listed = hostsFile ? fromHosts(hostsFile, name) : [];
    if (listed.length) return listed;
    const cached = this.cache.get(name);
    return cached && cached.expires > Date.now() ? cached.addresses : null;
  }

  /**
   * Addresses of a name in lower case without trailing dot, IPv6 first; empty when there are
   * none or no answer came in time. Rejects when `signal` aborts, which ends the lookup unless
   * others wait for it.
   */
  async resolve(name: string, signal: AbortSignal): Promise<LookupAddress[]> {
    signal.throwIfAborted();
    const known = this.known(name);
    if (known) return known;
    const lookup = this.lookups.get(name) ?? this.start(name);
    lookup.waiting++;
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
    try {
      return await Promise.race([lookup.result, aborted]);
    } finally {
      if (!--lookup.waiting) lookup.cancel();
    }
  }

  private start(name: string): Lookup {
    const { servers, timeoutMs } = this.options;
    // One each: cancel() ends every query of a resolver
    const resolver = new dns.Resolver({ timeout: TRY_TIMEOUT_MS, tries: TRIES });
    if (servers) resolver.setServers(servers);
    const started = performance.now();
    let complete = true;
    const cancel = () => {
      complete = false;
      if (this.lookups.get(name) === lookup) this.lookups.delete(name);
      resolver.cancel();
    };
    let deadline = setTimeout(cancel, timeoutMs);
    const query = async (family: 4 | 6) => {
      try {
        const records = await (family === 4
          ? resolver.resolve4(name, { ttl: true })
          : resolver.resolve6(name, { ttl: true }));
        // IPv6 addresses alone keep waiting: the relay may have no IPv6
        if (family === 4) {
          clearTimeout(deadline);
          deadline = setTimeout(cancel, IPV6_EXTRA_MS);
        }
        return records.map(({ address, ttl }) => ({ address, family, ttl }));
      } catch (error) {
        if (family === 4 && !NO_ADDRESSES.has((error as NodeJS.ErrnoException).code))
          complete = false;
        return [];
      }
    };
    const result = Promise.all([query(6), query(4)]).then((families) => {
      clearTimeout(deadline);
      this.options.onLookup?.((performance.now() - started) / 1000);
      if (this.lookups.get(name) === lookup) this.lookups.delete(name);
      const records = families.flat();
      const addresses = records.map(({ address, family }) => ({ address, family }));
      if (complete && records.length)
        this.remember(name, addresses, Math.min(...records.map(({ ttl }) => ttl)));
      return addresses;
    });
    const lookup: Lookup = { result, waiting: 0, cancel };
    this.lookups.set(name, lookup);
    return lookup;
  }

  private remember(name: string, addresses: LookupAddress[], ttlSeconds: number): void {
    this.cache.delete(name);
    if (this.cache.size >= CACHE_ENTRIES)
      this.cache.delete(this.cache.keys().next().value as string);
    const expires = Date.now() + Math.min(ttlSeconds * 1000, MAX_CACHE_MS);
    this.cache.set(name, { addresses, expires });
  }
}
