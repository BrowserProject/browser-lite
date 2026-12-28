import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  CORE_ENV,
  engineEnv,
  permissionChange,
  preferenceFlags,
  resolveConfig,
} from '../dist/config.js';
import { audio, BrowserLiteError, devices, media, webrtc } from '../dist/index.js';

const abi = JSON.parse(readFileSync(new URL('../../../engine/abi.json', import.meta.url), 'utf8'));
const PAGE = 'https://site.example/app/index.html';
const transport = Object.assign(new EventTarget(), { connected: true, openTCP() {} });
const base = { engineUrl: '/engine', transport };
const code = (fn) => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof BrowserLiteError);
    return error.code;
  }
  return 'no error';
};

test('defaults', () => {
  const config = resolveConfig(base, PAGE);
  assert.equal(config.engineBase, 'https://site.example/engine/');
  assert.equal(config.namespace, 'browserlite');
  assert.equal(config.persistent, true);
  assert.equal(config.colorScheme, 'system');
  assert.deepEqual(config.preferences, {
    javascript: true,
    images: true,
    globalPrivacyControl: false,
    saveData: false,
    spellcheck: true,
  });
  assert.equal(config.debug, false);
  assert.equal(config.httpCache, true);
  assert.deepEqual(
    config.services.map((service) => service.name),
    ['audio', 'media', 'capture', 'devices'],
  );
  assert.ok(config.languages.length > 0);
  assert.equal(typeof config.timeZone, 'string');
});

test('engine folder must be same-origin and gets a trailing slash', () => {
  assert.equal(
    resolveConfig({ ...base, engineUrl: 'engine/v1?x=1' }, PAGE).engineBase,
    'https://site.example/app/engine/v1/',
  );
  assert.equal(
    code(() => resolveConfig({ ...base, engineUrl: 'https://cdn.example/engine/' }, PAGE)),
    'invalid-options',
  );
});

test('the label of a view names its page and can be replaced', () => {
  const { viewLabel } = resolveConfig(base, PAGE);
  assert.match(viewLabel('News'), /^News \(.*screen reader.*\)$/);
  assert.match(viewLabel(''), /^Web page \(/);
  const german = (title) => `Seite ${title}`;
  assert.equal(resolveConfig({ ...base, viewLabel: german }, PAGE).viewLabel('News'), 'Seite News');
});

test('invalid options', () => {
  const bad = [
    { ...base, transport: {} },
    { ...base, transport: Object.assign(new EventTarget(), { openTCP() {} }) },
    { ...base, storage: { namespace: 'Bad-Name' } },
    { ...base, storage: { namespace: 'x'.repeat(33) } },
    { ...base, storage: { persistent: 'yes' } },
    { ...base, services: [{ name: 'audio' }] },
    { ...base, services: [audio(), audio()] },
    { ...base, handlers: { popup() {} } },
    { ...base, languages: [] },
    { ...base, timeZone: 'Mars/Olympus' },
    { ...base, colorScheme: 'blue' },
    { ...base, engine: { env: { BL_FEATURES: 'audio' } } },
    { ...base, engine: { env: { PATH: '/bin' } } },
    { ...base, engine: { env: { BL_X: 1 } } },
    { ...base, engine: { extraCA: 'not pem' } },
    { ...base, engine: { safepointGC: 'sometimes' } },
    { ...base, permissions: {} },
    { ...base, pdfViewer: true },
    { ...base, engine: { env: { BL_PDF_VIEWER: '1' } } },
    { ...base, onProgress: 'bar' },
    { ...base, viewLabel: 'Page' },
    { ...base, accessibility: true },
    { ...base, accessibilityLabel: 1 },
  ];
  for (const options of bad)
    assert.equal(
      code(() => resolveConfig(options, PAGE)),
      'invalid-options',
      JSON.stringify(options),
    );
  assert.equal(
    code(() => devices({ wifi: true })),
    'invalid-options',
  );
  assert.equal(
    code(() => devices({ notifications: 'host' })),
    'invalid-options',
  );
  assert.equal(
    code(() => devices({ geolocation: { show() {} } })),
    'invalid-options',
  );
  assert.equal(
    code(() => resolveConfig({ ...base, handlers: { clipboardWrite: 'no' } }, PAGE)),
    'invalid-options',
  );
  // A permission store needs only set and entries
  assert.ok(resolveConfig({ ...base, permissions: { set() {}, entries: () => [] } }, PAGE));
});

test('setPermission arguments', () => {
  assert.deepEqual(permissionChange('https://a.example', 'camera-microphone', null), [
    'https://a.example',
    'camera-microphone',
    null,
  ]);
  assert.deepEqual(permissionChange('https://a.example', 'popups', 'grant'), [
    'https://a.example',
    'popups',
    'grant',
  ]);
  for (const args of [
    ['', 'camera', 'grant'],
    ['https://a.example', 'midi', 'grant'],
    ['https://a.example', 'camera', 'ask'],
    ['https://a.example', 'camera', undefined],
  ])
    assert.equal(
      code(() => permissionChange(...args)),
      'invalid-options',
      JSON.stringify(args),
    );
});

test('engine environment', () => {
  const config = resolveConfig(
    {
      ...base,
      storage: { namespace: 'site_1' },
      pdfViewer: () => ({}),
      errorPage: '<p>{{message}}</p>',
      timeZone: 'Europe/Zurich',
      keepSessionCookies: true,
      debug: true,
      engine: {
        gpu: false,
        compositing: true,
        safepointGC: 'debug',
        scriptTimeoutSeconds: 5,
        extraCA: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
        log: true,
        env: { JSC_useJIT: '0', BL_MEMORY_PRESSURE_MB: '512' },
      },
    },
    PAGE,
  );
  const env = engineEnv(config, ['audio', 'media'], true);
  assert.deepEqual(env, {
    JSC_useJIT: '0',
    BL_MEMORY_PRESSURE_MB: '512',
    // Node has no device memory and is no phone
    BL_MEMORY_RELEASE_MB: '512',
    BL_FEATURES: 'audio,media',
    BL_STORAGE_NAMESPACE: 'site_1',
    TZ: 'Europe/Zurich',
    BL_HARDWARE_CONCURRENCY: String(navigator.hardwareConcurrency || 0),
    BL_PDF_VIEWER: '1',
    BL_ERROR_PAGE: '<p>{{message}}</p>',
    BL_TEST_HOOKS: '1',
    BL_DEBUG: '1',
    BL_GPU: '0',
    BL_COMPOSITING: '1',
    BL_SAFEPOINT_GC: 'debug',
    BL_SCRIPT_TIMEOUT: '5',
    BL_EXTRA_CA: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
    BL_KEEP_SESSION_COOKIES: '1',
  });
  const plain = engineEnv(resolveConfig(base, PAGE), [], true);
  assert.deepEqual(plain, {
    BL_MEMORY_RELEASE_MB: '512',
    BL_FEATURES: '',
    BL_STORAGE_NAMESPACE: 'browserlite',
    TZ: plain.TZ,
    BL_HARDWARE_CONCURRENCY: String(navigator.hardwareConcurrency || 0),
  });
  for (const key of Object.keys(env))
    if (key.startsWith('BL_') && !key.startsWith('BL_MEMORY'))
      assert.ok(CORE_ENV.includes(key), key);
});

// iOS ends the web content process before a growth of the WASM memory fails (#358)
test('memory budget on iPhone and iPad', () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const envOn = (host, options = base) => {
    Object.defineProperty(globalThis, 'navigator', {
      value: { languages: ['en'], language: 'en', maxTouchPoints: 0, ...host },
      configurable: true,
    });
    try {
      return engineEnv(resolveConfig(options, PAGE), [], true);
    } finally {
      Object.defineProperty(globalThis, 'navigator', real);
    }
  };
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) Mobile/15E148';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.6 Safari/605.1.15';
  assert.equal(envOn({ userAgent: iphone, platform: 'iPhone' }).BL_MEMORY_PRESSURE_MB, '512');
  assert.equal(
    envOn({ userAgent: mac, platform: 'MacIntel', maxTouchPoints: 5 }).BL_MEMORY_PRESSURE_MB,
    '512',
  );
  assert.equal(envOn({ userAgent: mac, platform: 'MacIntel' }).BL_MEMORY_PRESSURE_MB, undefined);
  const expert = { ...base, engine: { env: { BL_MEMORY_PRESSURE_MB: '700' } } };
  assert.equal(
    envOn({ userAgent: iphone, platform: 'iPhone' }, expert).BL_MEMORY_PRESSURE_MB,
    '700',
  );
});

// The releases from 192 MB are for phones; hosts with 8 GB or more release from 512 MB (#633)
test('memory release threshold of the host', () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const releaseOn = (host, options = base) => {
    Object.defineProperty(globalThis, 'navigator', {
      value: { languages: ['en'], language: 'en', maxTouchPoints: 0, ...host },
      configurable: true,
    });
    try {
      return engineEnv(resolveConfig(options, PAGE), [], true).BL_MEMORY_RELEASE_MB;
    } finally {
      Object.defineProperty(globalThis, 'navigator', real);
    }
  };
  const linux = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36';
  const android = 'Mozilla/5.0 (Linux; Android 14; moto g71 5G) Chrome/142.0 Mobile Safari/537.36';
  const firefoxAndroid = 'Mozilla/5.0 (Android 14; Mobile; rv:145.0) Gecko/145.0 Firefox/145.0';
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) Mobile/15E148';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.6 Safari/605.1.15';
  assert.equal(releaseOn({ userAgent: linux, deviceMemory: 8 }), '512');
  assert.equal(releaseOn({ userAgent: linux, deviceMemory: 4 }), undefined);
  assert.equal(releaseOn({ userAgent: android, deviceMemory: 4 }), undefined);
  assert.equal(releaseOn({ userAgent: android, deviceMemory: 8 }), '512');
  // Firefox and Safari report no device memory
  assert.equal(releaseOn({ userAgent: mac, platform: 'MacIntel' }), '512');
  assert.equal(releaseOn({ userAgent: firefoxAndroid }), undefined);
  assert.equal(releaseOn({ userAgent: iphone, platform: 'iPhone' }), undefined);
  assert.equal(releaseOn({ userAgent: mac, platform: 'MacIntel', maxTouchPoints: 5 }), undefined);
  const expert = { ...base, engine: { env: { BL_MEMORY_RELEASE_MB: '0' } } };
  assert.equal(releaseOn({ userAgent: linux, deviceMemory: 8 }, expert), '0');
});

test('storage and HTTP cache switches', () => {
  const memory = engineEnv(
    resolveConfig({ ...base, storage: { persistent: false } }, PAGE),
    ['audio'],
    false,
  );
  assert.equal(memory.BL_OPFS, '0');
  assert.equal(memory.BL_HTTP_CACHE, '0');
  // Persistent requested, but the storage lock is taken or OPFS is missing: caches stay
  const fallback = engineEnv(resolveConfig(base, PAGE), [], false);
  assert.equal(fallback.BL_OPFS, '0');
  assert.equal(fallback.BL_HTTP_CACHE, undefined);
  const noCache = engineEnv(
    resolveConfig({ ...base, engine: { httpCache: false } }, PAGE),
    [],
    true,
  );
  assert.equal(noCache.BL_HTTP_CACHE, '0');
  assert.equal(noCache.BL_OPFS, undefined);
});

test('core-owned switches match engine/abi.json', () => {
  const owned = abi.env
    .filter((entry) => entry.class === 'core-owned' || entry.class === 'debug-only')
    .map((entry) => entry.name);
  assert.deepEqual([...CORE_ENV].sort(), owned.sort());
  for (const key of CORE_ENV)
    assert.equal(
      code(() => resolveConfig({ ...base, engine: { env: { [key]: '1' } } }, PAGE)),
      'invalid-options',
      key,
    );
  const names = new Set(abi.env.map((entry) => entry.name));
  const config = resolveConfig(
    {
      ...base,
      errorPage: '<p></p>',
      keepSessionCookies: true,
      debug: true,
      engine: {
        gpu: true,
        compositing: true,
        safepointGC: true,
        httpCache: false,
        scriptTimeoutSeconds: 1,
        extraCA: '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n',
        log: true,
      },
    },
    PAGE,
  );
  for (const key of Object.keys(engineEnv(config, ['audio'], false)))
    assert.ok(names.has(key), `${key} is not in engine/abi.json`);
});

test('features of the services', () => {
  assert.deepEqual(audio().features, ['audio']);
  // Picture-in-picture only where the host has it
  assert.deepEqual(media().features, ['media']);
  globalThis.HTMLVideoElement = class {
    requestPictureInPicture() {}
  };
  assert.deepEqual(media().features, ['media', 'pip']);
  delete globalThis.HTMLVideoElement;
  assert.deepEqual(media({ pictureInPicture: false }).features, ['media']);
  assert.deepEqual(webrtc().features, ['webrtc']);
  assert.deepEqual(devices().features, [
    'geolocation',
    'sensors',
    'gamepad',
    'speech',
    'notifications',
    'clipboard',
  ]);
  assert.ok(devices({ notifications: { show() {} } }).features.includes('notifications'));
  assert.ok(!devices({ notifications: false }).features.includes('notifications'));
  assert.deepEqual(devices({ geolocation: false, clipboard: false, touch: false }).features, [
    'sensors',
    'gamepad',
    'speech',
    'notifications',
  ]);
});

test('preference flags', () => {
  const off = {
    javascript: true,
    images: true,
    globalPrivacyControl: false,
    saveData: false,
    spellcheck: true,
  };
  assert.equal(preferenceFlags(off), 0);
  assert.equal(
    preferenceFlags({
      javascript: false,
      images: false,
      globalPrivacyControl: true,
      saveData: true,
      spellcheck: false,
    }),
    31,
  );
});

test('pixel ratio limit', () => {
  assert.equal(resolveConfig(base, PAGE).maxPixelRatio, Number.POSITIVE_INFINITY);
  assert.equal(resolveConfig({ ...base, maxPixelRatio: 2 }, PAGE).maxPixelRatio, 2);
  for (const bad of [0.5, 0, '2', Number.NaN])
    assert.equal(
      code(() => resolveConfig({ ...base, maxPixelRatio: bad }, PAGE)),
      'invalid-options',
    );
});
