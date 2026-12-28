import path from 'node:path';
import { DEFAULT_POLICY, type RelayPolicy } from '../policy.js';

/** Settings of the `browser-lite-server` command, read from the environment. */
export interface CliConfig {
  port: number;
  host: string;
  siteDir: string | null;
  /** Content Security Policy of the site's pages. */
  siteCsp: string | undefined;
  profileDir: string | null;
  profileMaxBytes: number;
  /** Host names of relay and profile besides IP addresses and localhost. */
  hosts: string[];
  token: string | undefined;
  secret: string | undefined;
  allowedOrigins: string[] | undefined;
  /** Number of reverse proxies in front that append to `X-Forwarded-For`. */
  trustProxy: number;
  allowLocal: boolean;
  /** Where the counters are served, null for nowhere. */
  metrics: { host: string; port: number } | null;
  /** Limits of the relay. */
  limits: Partial<RelayPolicy>;
}

// The policy of docs/embedding.md with what the demo's own UI needs: icons of pages and in its style
// sheet (img-src), print preview (frame-src blob:), PDF viewer (hash of the sandbox's
// boot.js, blob modules and workers)
const BROWSER_CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval' blob: 'sha256-QJrJHtRHBE51/gVzYArm6biNzE7GQqh8Y2ay/GR9BLY='",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "frame-src 'self' blob:",
  "img-src 'self' blob: data:",
  "style-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

function integer(name: string, value: string | undefined, fallback: number, min: number): number {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min)
    throw new Error(`${name} must be an integer >= ${min}`);
  return number;
}

function address(name: string, value: string | undefined): { host: string; port: number } | null {
  if (!value) return null;
  const match = /^(?:\[([\da-f:.]+)\]|([^:[\]]+)):(\d{1,5})$/i.exec(value);
  const port = Number(match?.[3]);
  if (!match || port > 65535) throw new Error(`${name} must be <host>:<port>`);
  return { host: (match[1] ?? match[2]) as string, port };
}

function ports(value: string | undefined): RelayPolicy['ports'] {
  if (!value) return DEFAULT_POLICY.ports;
  if (value === 'browser') return value;
  return list(value).map((entry) => {
    const port = Number(entry);
    if (!/^\d+$/.test(entry) || port < 1 || port > 65535)
      throw new Error(`RELAY_PORTS must be 'browser' or ports from 1 to 65535: ${entry}`);
    return port;
  });
}

/** Reads the configuration; throws an Error with a message for the user on invalid values. */
export function readConfig(env: NodeJS.ProcessEnv): CliConfig {
  const port = integer('PORT', env.PORT, 5001, 0);
  if (port > 65535) throw new Error('PORT must be at most 65535');
  const origins = list(env.RELAY_ALLOWED_ORIGINS);
  for (const origin of origins) {
    if (origin !== '*' && !URL.canParse(origin))
      throw new Error(`RELAY_ALLOWED_ORIGINS: invalid origin ${origin}`);
  }
  const limit = (name: string, fallback: number, min = 1) =>
    integer(name, env[name], fallback, min);
  return {
    port,
    host: env.HOST || (env.RELAY_TOKEN || env.RELAY_SECRET ? '0.0.0.0' : '127.0.0.1'),
    siteDir: env.SITE_DIR ? path.resolve(env.SITE_DIR) : null,
    siteCsp: env.SITE_CSP === 'off' ? undefined : env.SITE_CSP || BROWSER_CSP,
    profileDir: env.PROFILE_DIR ? path.resolve(env.PROFILE_DIR) : null,
    profileMaxBytes: integer('PROFILE_MAX_MB', env.PROFILE_MAX_MB, 64, 1) * 1024 * 1024,
    hosts: list(env.ALLOWED_HOSTS),
    token: env.RELAY_TOKEN || undefined,
    secret: env.RELAY_SECRET || undefined,
    allowedOrigins: origins.length ? origins : undefined,
    trustProxy: integer('RELAY_TRUST_PROXY', env.RELAY_TRUST_PROXY, 0, 0),
    allowLocal: env.RELAY_ALLOW_LOCAL === '1',
    metrics: address('METRICS_ADDRESS', env.METRICS_ADDRESS),
    limits: {
      ports: ports(env.RELAY_PORTS),
      connectionsPerIp: limit('RELAY_CONNECTIONS_PER_IP', DEFAULT_POLICY.connectionsPerIp),
      streamsPerConnection: limit(
        'RELAY_STREAMS_PER_CONNECTION',
        DEFAULT_POLICY.streamsPerConnection,
      ),
      streamsPerHost: limit('RELAY_STREAMS_PER_HOST', DEFAULT_POLICY.streamsPerHost),
      lookupsPerConnection: limit(
        'RELAY_LOOKUPS_PER_CONNECTION',
        DEFAULT_POLICY.lookupsPerConnection,
      ),
      expiryGraceMs: limit('RELAY_EXPIRY_GRACE', DEFAULT_POLICY.expiryGraceMs / 1000, 0) * 1000,
      idleTimeoutMs: limit('RELAY_IDLE_TIMEOUT', DEFAULT_POLICY.idleTimeoutMs / 1000, 0) * 1000,
    },
  };
}
