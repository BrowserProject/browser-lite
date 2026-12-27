// The browser of the tests, from Playwright: BL_BROWSER=chromium (default), firefox or webkit
// (the engine of Safari; on Linux it needs the libraries of Playwright's Docker image).
// CHROMIUM_PATH, FIREFOX_PATH or WEBKIT_PATH start another executable. Firefox runs headed when
// DISPLAY is set (`xvfb-run -a`): headless Firefox has no WebGL, headed under Xvfb it has WebGL 2
// (llvmpipe).
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { tempDir } from './processes.mjs';

/** Name of the browser under test. */
export const BROWSER = process.env.BL_BROWSER || 'chromium';
const BROWSERS = { chromium, firefox, webkit };
if (!BROWSERS[BROWSER]) throw new Error(`BL_BROWSER=${BROWSER}: chromium, firefox or webkit`);

/** Headless Chromium has no WebGL without these flags (ignored in Firefox). */
export const SWIFTSHADER = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

/** Chromium switches for a host without WebGL, also in workers: the engine paints on the CPU. */
export const NO_WEBGL = ['--disable-gpu', '--disable-software-rasterizer'];

// Firefox preferences that stand in for the Chromium switches of the tests; other switches are
// dropped. Firefox has no clipboard permission, the testing pref lets pages read without a prompt.
// Sound starts without a gesture, like in headless Chromium. With a debugger, which Playwright is,
// Firefox records the whole stack for every promise: 9 ms for each machine stack that the engine
// adds (docs/architecture.md, "Deep trees").
const FIREFOX_BASE_PREFS = {
  'dom.events.testing.asyncClipboard': true,
  'javascript.options.asyncstack': false,
  'media.autoplay.default': 0,
  'media.autoplay.blocking_policy': 0,
};
const FIREFOX_PREFS = {
  '--use-fake-device-for-media-stream': { 'media.navigator.streams.fake': true },
  '--use-fake-ui-for-media-stream': { 'media.navigator.permission.disabled': true },
  '--autoplay-policy=no-user-gesture-required': {
    'media.autoplay.default': 0,
    'media.autoplay.blocking_policy': 0,
  },
};
// Permissions Playwright grants in Firefox (the others come from the preferences above) and WebKit
const GRANTABLE = {
  firefox: new Set(['geolocation', 'notifications', 'persistent-storage', 'push']),
  webkit: new Set(['geolocation']),
};

let phoneWebKit;
/**
 * WebKit with the thread stack of an iPhone, 512 KB: on Linux it takes the limit of the process,
 * 8 MB, in which nothing of the engine runs out of stack (engine/jit/MachineStack.cpp).
 */
function webkitWithPhoneStacks() {
  if (!phoneWebKit) {
    phoneWebKit = path.join(tempDir('webkit'), 'webkit.sh');
    const executable = process.env.WEBKIT_PATH || webkit.executablePath();
    writeFileSync(phoneWebKit, `#!/bin/sh\nulimit -s 512\nexec '${executable}' "$@"\n`, {
      mode: 0o755,
    });
  }
  return phoneWebKit;
}

/** Launch options of the browser under test; args are Chromium switches. */
function launchOptions(args, options) {
  if (BROWSER === 'chromium')
    return { executablePath: process.env.CHROMIUM_PATH || undefined, args, ...options };
  if (BROWSER === 'webkit') return { executablePath: webkitWithPhoneStacks(), ...options };
  return {
    executablePath: process.env.FIREFOX_PATH || undefined,
    headless: !process.env.DISPLAY,
    firefoxUserPrefs: Object.assign({}, FIREFOX_BASE_PREFS, ...args.map((a) => FIREFOX_PREFS[a])),
    ...options,
  };
}

/**
 * The browser with an incognito-like default context; args are Chromium switches. Playwright hides
 * the scrollbars of Chromium and Firefox has overlays on Linux, so the engine's fade
 * (engine/src/Scrollbars.cpp); classicScrollbars: the host has classic ones and the engine's stay,
 * for tests that compare pictures.
 */
export function launch({ args = [], classicScrollbars = false, ...options } = {}) {
  const chosen = launchOptions(args, options);
  if (classicScrollbars && BROWSER === 'chromium') chosen.ignoreDefaultArgs = ['--hide-scrollbars'];
  if (classicScrollbars && BROWSER === 'firefox')
    chosen.firefoxUserPrefs = {
      ...chosen.firefoxUserPrefs,
      'widget.gtk.overlay-scrollbars.enabled': false,
    };
  return BROWSERS[BROWSER].launch(chosen);
}

/**
 * The browser with its own profile on disk, like a normal browser. In a context of newContext()
 * the OPFS lives in memory, and Chromium refuses writes when the machine has little free memory.
 * `dir` starts again with the profile of an earlier launch (closed before).
 */
export function launchProfile({ args = [], dir = tempDir('profile'), ...options } = {}) {
  return BROWSERS[BROWSER].launchPersistentContext(dir, launchOptions(args, options));
}

/** The permissions of list the browser under test can grant (newContext, grantPermissions). */
export const permissions = (list) =>
  GRANTABLE[BROWSER] ? list.filter((name) => GRANTABLE[BROWSER].has(name)) : list;

/**
 * True in Chromium. Elsewhere prints that the check name is skipped and returns false: for checks
 * that need a Chromium-only API (CDP sessions, V8 tracing).
 */
export function chromiumOnly(name) {
  if (BROWSER === 'chromium') return true;
  console.log(`skip ${name} (skipped in ${BROWSER})`);
  return false;
}

/**
 * For a context with hasTouch: Playwright's touch emulation in Firefox and WebKit reports no touch
 * points (navigator.maxTouchPoints, which the core reads), so pages there report five like Chromium.
 */
export async function emulateTouchPoints(context) {
  if (BROWSER !== 'chromium')
    await context.addInitScript(() =>
      Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 }),
    );
}

/**
 * What a device of a user has and a test machine lacks, in every page of a page or context: a
 * microphone, two cameras and a voice. The engine sets them up at its start.
 */
export const withHostDevices = (target) =>
  target.addInitScript(() => {
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: 'audioinput', deviceId: 'mic' },
      { kind: 'videoinput', deviceId: 'front' },
      { kind: 'videoinput', deviceId: 'back' },
    ];
    const voice = {
      voiceURI: 'voice',
      name: 'Voice',
      lang: 'de-DE',
      localService: true,
      default: true,
    };
    speechSynthesis.getVoices = () => [voice];
  });

/** Whether an element gets the whole screen (not in Playwright's Firefox 162 with a window under Xvfb). */
export async function hasFullscreen(browser) {
  const page = await browser.newPage();
  await page.setContent('<button>Fullscreen</button>');
  await page.evaluate(() => {
    document.querySelector('button').onclick = ({ target }) => target.requestFullscreen();
  });
  await page.click('button');
  const answer = await page
    .waitForFunction(() => document.fullscreenElement, null, { timeout: 5000 })
    .then(
      () => true,
      () => false,
    );
  await page.close();
  return answer;
}

/** Whether a worker gets a WebGL 2 context, like the engine's (not in Playwright's WebKit). */
export async function workersHaveWebGL(browser) {
  const page = await browser.newPage();
  const answer = await page.evaluate(() => {
    const source = `postMessage(typeof OffscreenCanvas === 'function' && !!new OffscreenCanvas(1, 1).getContext('webgl2'))`;
    const worker = new Worker(URL.createObjectURL(new Blob([source])));
    return new Promise((resolve) => {
      worker.onmessage = ({ data }) => resolve(data);
    });
  });
  await page.close();
  return answer;
}
