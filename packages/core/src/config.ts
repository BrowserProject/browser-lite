import { BrowserLiteError } from './errors.js';
import { type AttachableHost, attachableHost } from './extensions/link.js';
import { isRequestType } from './handlers.js';
import { MemoryPermissionStore } from './permissions.js';
import { defaultServices } from './services/index.js';
import { Service } from './services/service.js';
import type {
  AccessibilityState,
  BrowserOptions,
  ColorScheme,
  PermissionDecision,
  PermissionKind,
  PermissionStore,
  Preferences,
  RequestHandlers,
  ServiceWorkerOption,
  StorageOptions,
  Transport,
} from './types.js';
import { appleMobileHost, hostLanguages, hostTimeZone, plentyOfMemoryHost } from './util.js';

const NAMESPACE = /^[a-z0-9_]{1,32}$/;
const EXPERT_ENV = /^(BL|JSC|FC)_[A-Za-z0-9_]+$/;

/**
 * Memory budget of the engine on iPhone and iPad in MB of malloc footprint (#358, #497): above it
 * every growth reports memory-pressure, so background tabs go. There a growth of the WASM memory
 * never fails: iOS ends the whole web content process instead (with three heavy tabs at 0.9 to
 * 1.1 GB of engine memory), so the engine cannot find its limit at runtime.
 */
const APPLE_MOBILE_MEMORY_PRESSURE_MB = 512;

/**
 * Malloc footprint in MB from which the engine releases caches with a full GC at every growth by
 * 32 MB, on hosts with 8 GB of memory or more (#633). The engine default of 192 MB is meant for
 * phones; on a desktop each release blocked the engine thread 70 to 440 ms while a heavy page
 * loaded and freed little (0 to 57 MB), as the page still needed its memory.
 */
const PLENTY_MEMORY_RELEASE_MB = 512;

/**
 * Engine switches the core sets from typed options; `engine.env` must not set them. Equal to the
 * core-owned and debug-only entries of engine/abi.json "env" (checked by test/config.test.mjs).
 */
export const CORE_ENV = [
  'BL_FEATURES',
  'BL_STORAGE_NAMESPACE',
  'BL_OPFS',
  'BL_PDF_VIEWER',
  'BL_ERROR_PAGE',
  'BL_EXTRA_CA',
  'BL_LEFT_COMMITS',
  'BL_KEEP_SESSION_COOKIES',
  'BL_HARDWARE_CONCURRENCY',
  'TZ',
  'BL_DEBUG',
  'BL_GPU',
  'BL_COMPOSITING',
  'BL_HTTP_CACHE',
  'BL_SCRIPT_TIMEOUT',
  'BL_SAFEPOINT_GC',
  'BL_TEST_HOOKS',
] as const;

/** Options after validation and defaults; the only input of everything else. */
export interface Config {
  engineBase: string;
  transport: Transport;
  namespace: string;
  persistent: boolean;
  beforeStart: StorageOptions['beforeStart'];
  serviceWorker: ServiceWorkerOption | undefined;
  services: Service[];
  handlers: Partial<RequestHandlers>;
  extensions: AttachableHost | null;
  permissions: PermissionStore;
  pdfViewer: BrowserOptions['pdfViewer'];
  errorPage: string | undefined;
  userAgent: string;
  languages: string[];
  timeZone: string;
  colorScheme: ColorScheme;
  maxPixelRatio: number;
  preferences: Required<Preferences>;
  keepSessionCookies: boolean;
  /** `BL_MEMORY_PRESSURE_MB` of the host, undefined for the engine default; `env` overrides it. */
  memoryPressureMB: number | undefined;
  /** `BL_MEMORY_RELEASE_MB` of the host, undefined for the engine default; `env` overrides it. */
  memoryReleaseMB: number | undefined;
  gpu: boolean | undefined;
  compositing: boolean | undefined;
  safepointGC: boolean | 'debug' | undefined;
  httpCache: boolean;
  scriptTimeoutSeconds: number | undefined;
  extraCA: string | undefined;
  log: boolean;
  env: Record<string, string>;
  onProgress: BrowserOptions['onProgress'];
  viewLabel: (title: string) => string;
  accessibility: AccessibilityState;
  accessibilityLabel: string;
  debug: boolean;
}

const defaultViewLabel = (title: string) => `${title || 'Web page'} (screen reader support is off)`;

function invalid(message: string): never {
  throw new BrowserLiteError('invalid-options', message);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') invalid(`${name} must be a boolean`);
  return value as boolean | undefined;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value !== undefined && typeof value !== 'string') invalid(`${name} must be a string`);
  return value as string | undefined;
}

/** Folder URL of the engine with a trailing slash; same origin as the page. */
export function engineBase(url: string | URL, base: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url, base);
  } catch {
    return invalid(`engineUrl is no URL: ${String(url)}`);
  }
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/';
  parsed.search = '';
  parsed.hash = '';
  if (parsed.origin !== new URL(base).origin)
    invalid('engineUrl must be same-origin (the engine starts workers from it)');
  return parsed.href;
}

/** Validates the namespace of the storage (also used by clearStorage). */
export function checkNamespace(namespace: unknown): string {
  if (namespace === undefined) return 'browserlite';
  if (typeof namespace !== 'string' || !NAMESPACE.test(namespace))
    invalid('storage.namespace must match ^[a-z0-9_]{1,32}$');
  return namespace;
}

/** Checks a limit of the pixel ratio; Infinity for none. */
export function maxPixelRatio(value: unknown): number {
  if (value === undefined || value === null) return Number.POSITIVE_INFINITY;
  if (typeof value !== 'number' || !(value >= 1))
    invalid('maxPixelRatio must be a number of at least 1');
  return value;
}

/** Checks the preferences and fills in the defaults. */
export function preferences(value: unknown): Required<Preferences> {
  if (value !== undefined && !isObject(value)) invalid('preferences must be an object');
  const p = (value ?? {}) as Record<string, unknown>;
  return {
    javascript: optionalBoolean(p.javascript, 'preferences.javascript') ?? true,
    images: optionalBoolean(p.images, 'preferences.images') ?? true,
    globalPrivacyControl:
      optionalBoolean(p.globalPrivacyControl, 'preferences.globalPrivacyControl') ?? false,
    saveData: optionalBoolean(p.saveData, 'preferences.saveData') ?? false,
    spellcheck: optionalBoolean(p.spellcheck, 'preferences.spellcheck') ?? true,
  };
}

/** Flags of bl_set_preferences. */
export const preferenceFlags = (p: Required<Preferences>): number =>
  (p.javascript ? 0 : 1) |
  (p.images ? 0 : 2) |
  (p.globalPrivacyControl ? 4 : 0) |
  (p.saveData ? 8 : 0) |
  (p.spellcheck ? 0 : 16);

/** Checks a list of languages (navigator.languages). */
export function languages(value: unknown): string[] {
  if (value === undefined) return hostLanguages();
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((item) => typeof item === 'string' && /^[A-Za-z0-9-]+$/.test(item))
  )
    invalid('languages must be a non-empty list of language tags');
  return value as string[];
}

export function colorScheme(value: unknown): ColorScheme {
  if (value === undefined) return 'system';
  if (value !== 'light' && value !== 'dark' && value !== 'system')
    invalid("colorScheme must be 'light', 'dark' or 'system'");
  return value;
}

export function accessibilityState(value: unknown): AccessibilityState {
  if (value === undefined) return 'auto';
  if (value !== 'off' && value !== 'auto' && value !== 'on')
    invalid("accessibility must be 'off', 'auto' or 'on'");
  return value;
}

function timeZone(value: unknown): string {
  if (value === undefined) return hostTimeZone();
  if (typeof value !== 'string') return invalid('timeZone must be a string');
  try {
    Intl.DateTimeFormat(undefined, { timeZone: value });
  } catch {
    invalid(`Unknown time zone: ${value}`);
  }
  return value;
}

function services(value: unknown): Service[] {
  if (value === undefined) return defaultServices() as Service[];
  if (!Array.isArray(value)) return invalid('services must be a list');
  const names = new Set<string>();
  for (const service of value) {
    if (!(service instanceof Service))
      invalid('services must be created with audio(), media(), capture(), webrtc() or devices()');
    if (names.has(service.name)) invalid(`Service ${service.name} is listed twice`);
    names.add(service.name);
  }
  return value as Service[];
}

function env(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) return invalid('engine.env must be an object');
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if ((CORE_ENV as readonly string[]).includes(key))
      invalid(`engine.env: ${key} is set by the core from a typed option`);
    if (!EXPERT_ENV.test(key)) invalid(`engine.env: ${key} is no BL_, JSC_ or FC_ switch`);
    if (typeof entry !== 'string') invalid(`engine.env: ${key} must be a string`);
    result[key] = entry;
  }
  return result;
}

function serviceWorker(value: unknown): ServiceWorkerOption | undefined {
  if (value === undefined) return undefined;
  if (isObject(value) && 'registration' in value) {
    if (
      typeof ServiceWorkerRegistration === 'undefined' ||
      !(value.registration instanceof ServiceWorkerRegistration)
    )
      invalid('serviceWorker.registration must be a ServiceWorkerRegistration');
    return value as ServiceWorkerOption;
  }
  if (isObject(value) && (typeof value.url === 'string' || value.url instanceof URL)) {
    optionalString(value.scope, 'serviceWorker.scope');
    return value as ServiceWorkerOption;
  }
  return invalid('serviceWorker must be { registration } or { url, scope? }');
}

function handlers(value: unknown): Partial<RequestHandlers> {
  if (value === undefined) return {};
  if (!isObject(value)) return invalid('handlers must be an object');
  for (const [key, handler] of Object.entries(value)) {
    if (!isRequestType(key)) invalid(`Unknown handler: ${key}`);
    if (handler !== undefined && typeof handler !== 'function')
      invalid(`handlers.${key} must be a function`);
  }
  return value as Partial<RequestHandlers>;
}

function extensions(value: unknown): AttachableHost | null {
  if (value === undefined) return null;
  return attachableHost(value) ?? invalid('extensions must be created with createExtensionHost()');
}

function permissionStore(value: unknown): PermissionStore {
  if (value === undefined) return new MemoryPermissionStore();
  if (!isObject(value) || typeof value.set !== 'function' || typeof value.entries !== 'function')
    invalid('permissions must have set and entries');
  return value as unknown as PermissionStore;
}

/** Kinds of {@link Browser.setPermission} and of permission requests. */
export const PERMISSION_KINDS: readonly PermissionKind[] = [
  'geolocation',
  'notifications',
  'camera',
  'microphone',
  'camera-microphone',
  'clipboard-read',
  'popups',
];

/** Checks the arguments of setPermission. */
export function permissionChange(
  origin: unknown,
  kind: unknown,
  decision: unknown,
): [string, PermissionKind, PermissionDecision | null] {
  if (typeof origin !== 'string' || !origin) invalid('origin must be a non-empty string');
  if (!PERMISSION_KINDS.includes(kind as PermissionKind))
    invalid(`kind must be one of ${PERMISSION_KINDS.join(', ')}`);
  if (decision !== 'grant' && decision !== 'deny' && decision !== null)
    invalid("decision must be 'grant', 'deny' or null");
  return [origin, kind as PermissionKind, decision];
}

/** Validates the options of createBrowser and applies the defaults. */
export function resolveConfig(options: BrowserOptions, pageUrl: string): Config {
  if (!isObject(options)) invalid('createBrowser needs an options object');
  const transport = options.transport as unknown;
  if (
    !isObject(transport) ||
    typeof transport.openTCP !== 'function' ||
    typeof transport.addEventListener !== 'function' ||
    typeof transport.connected !== 'boolean'
  )
    invalid('transport must implement Transport (openTCP, connected, EventTarget)');
  const storage = (options.storage ?? {}) as Record<string, unknown>;
  if (!isObject(storage)) invalid('storage must be an object');
  if (storage.beforeStart !== undefined && typeof storage.beforeStart !== 'function')
    invalid('storage.beforeStart must be a function');
  const engine = (options.engine ?? {}) as Record<string, unknown>;
  if (!isObject(engine)) invalid('engine must be an object');
  const safepointGC = engine.safepointGC;
  if (safepointGC !== undefined && typeof safepointGC !== 'boolean' && safepointGC !== 'debug')
    invalid("engine.safepointGC must be a boolean or 'debug'");
  const timeout = engine.scriptTimeoutSeconds;
  if (timeout !== undefined && (typeof timeout !== 'number' || !(timeout >= 0)))
    invalid('engine.scriptTimeoutSeconds must be a number >= 0');
  if (options.onProgress !== undefined && typeof options.onProgress !== 'function')
    invalid('onProgress must be a function');
  if (options.viewLabel !== undefined && typeof options.viewLabel !== 'function')
    invalid('viewLabel must be a function');
  if (
    options.pdfViewer !== undefined &&
    options.pdfViewer !== false &&
    typeof options.pdfViewer !== 'function'
  )
    invalid('pdfViewer must be a function or false');
  const extraCA = optionalString(engine.extraCA, 'engine.extraCA');
  if (extraCA !== undefined && !extraCA.includes('-----BEGIN CERTIFICATE-----'))
    invalid('engine.extraCA must hold PEM certificates');
  return {
    engineBase: engineBase(options.engineUrl, pageUrl),
    transport: options.transport,
    namespace: checkNamespace(storage.namespace),
    persistent: optionalBoolean(storage.persistent, 'storage.persistent') ?? true,
    beforeStart: storage.beforeStart as StorageOptions['beforeStart'],
    serviceWorker: serviceWorker(options.serviceWorker),
    services: services(options.services),
    handlers: handlers(options.handlers),
    extensions: extensions(options.extensions),
    permissions: permissionStore(options.permissions),
    pdfViewer: options.pdfViewer,
    errorPage: optionalString(options.errorPage, 'errorPage'),
    userAgent: optionalString(options.userAgent, 'userAgent') ?? '',
    languages: languages(options.languages),
    timeZone: timeZone(options.timeZone),
    colorScheme: colorScheme(options.colorScheme),
    maxPixelRatio: maxPixelRatio(options.maxPixelRatio),
    preferences: preferences(options.preferences),
    keepSessionCookies: optionalBoolean(options.keepSessionCookies, 'keepSessionCookies') ?? false,
    memoryPressureMB: appleMobileHost() ? APPLE_MOBILE_MEMORY_PRESSURE_MB : undefined,
    memoryReleaseMB: plentyOfMemoryHost() ? PLENTY_MEMORY_RELEASE_MB : undefined,
    gpu: optionalBoolean(engine.gpu, 'engine.gpu'),
    compositing: optionalBoolean(engine.compositing, 'engine.compositing'),
    safepointGC: safepointGC as Config['safepointGC'],
    httpCache: optionalBoolean(engine.httpCache, 'engine.httpCache') ?? true,
    scriptTimeoutSeconds: timeout as number | undefined,
    extraCA,
    log: optionalBoolean(engine.log, 'engine.log') ?? false,
    env: env(engine.env),
    onProgress: options.onProgress,
    viewLabel: options.viewLabel ?? defaultViewLabel,
    accessibility: accessibilityState(options.accessibility),
    accessibilityLabel:
      optionalString(options.accessibilityLabel, 'accessibilityLabel') ??
      'Turn on screen reader support',
    debug: optionalBoolean(options.debug, 'debug') ?? false,
  };
}

/**
 * Environment of the engine (read once at start, engine/abi.json). The only place that maps
 * options to engine switches. `persistent` is the effective OPFS state (false when another tab
 * holds the storage lock or OPFS is missing); only `storage.persistent: false` also turns off the
 * HTTP cache.
 */
export function engineEnv(
  config: Config,
  features: readonly string[],
  persistent: boolean,
): Record<string, string> {
  const result: Record<string, string> = {
    ...(config.memoryPressureMB !== undefined && {
      BL_MEMORY_PRESSURE_MB: String(config.memoryPressureMB),
    }),
    ...(config.memoryReleaseMB !== undefined && {
      BL_MEMORY_RELEASE_MB: String(config.memoryReleaseMB),
    }),
    ...config.env,
    BL_FEATURES: features.join(','),
    BL_STORAGE_NAMESPACE: config.namespace,
    TZ: config.timeZone,
    // The pages' navigator.hardwareConcurrency follows the host's processors
    BL_HARDWARE_CONCURRENCY: String(navigator.hardwareConcurrency || 0),
  };
  if (!persistent) result.BL_OPFS = '0';
  if (!config.persistent || !config.httpCache) result.BL_HTTP_CACHE = '0';
  if (config.pdfViewer) result.BL_PDF_VIEWER = '1';
  if (config.errorPage !== undefined) result.BL_ERROR_PAGE = config.errorPage;
  if (config.debug) result.BL_TEST_HOOKS = '1';
  if (config.log) result.BL_DEBUG = '1';
  if (config.gpu !== undefined) result.BL_GPU = config.gpu ? '1' : '0';
  if (config.compositing !== undefined) result.BL_COMPOSITING = config.compositing ? '1' : '0';
  if (config.safepointGC !== undefined)
    result.BL_SAFEPOINT_GC =
      config.safepointGC === 'debug' ? 'debug' : config.safepointGC ? '1' : '0';
  if (config.scriptTimeoutSeconds !== undefined)
    result.BL_SCRIPT_TIMEOUT = String(config.scriptTimeoutSeconds);
  if (config.extraCA !== undefined) result.BL_EXTRA_CA = config.extraCA;
  if (config.keepSessionCookies) result.BL_KEEP_SESSION_COOKIES = '1';
  return result;
}
