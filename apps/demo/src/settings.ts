import type { BrowserOptions, ColorScheme } from '@browser-lite/core';
import { DEFAULT_DB_LIMIT_KB } from '@browser-lite/profile';
import { profile } from './runtime.js';

/** A search engine of the settings; `%s` in `url` is the query. */
export interface SearchEngine {
  name: string;
  url: string;
}

/** Search engines of the address bar and the context menu. */
export const SEARCH_ENGINES = {
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/html/?q=%s' },
  google: { name: 'Google', url: 'https://www.google.com/search?q=%s' },
  bing: { name: 'Bing', url: 'https://www.bing.com/search?q=%s' },
  startpage: { name: 'Startpage', url: 'https://www.startpage.com/do/search?q=%s' },
  ecosia: { name: 'Ecosia', url: 'https://www.ecosia.org/search?q=%s' },
} satisfies Record<string, SearchEngine>;

/** Zoom levels like Chrome. */
export const ZOOM_LEVELS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5,
];

interface DeviceProfile {
  name: string;
  userAgent: string;
  platform: string;
  /** Emulated screen in CSS pixels with pixel ratio; desktops use the host screen. */
  screen?: { width: number; height: number; pixelRatio: number };
}

// Only WebKit user agents; the default is the engine's (WebKitGTK on Linux, #665). The iPad
// reports itself as a Mac like real iPadOS, so sites see what they see on an iPad and detect it
// by navigator.maxTouchPoints like there. Android without a Chrome token, like the WebKit
// browsers Android had: sites see Android, and "Mobile" on phones.
const SAFARI = 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0';
const MAC_UA = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${SAFARI} Safari/605.1.15`;
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K)';

/** Devices of the settings; one with a screen is a mobile device with touch. */
export const DEVICES: Record<string, DeviceProfile> = {
  desktop: { name: 'Desktop (Linux)', userAgent: '', platform: '' },
  mac: { name: 'Mac', userAgent: MAC_UA, platform: 'MacIntel' },
  iphone: {
    name: 'iPhone',
    userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) ${SAFARI} Mobile/15E148 Safari/604.1`,
    platform: 'iPhone',
    screen: { width: 390, height: 844, pixelRatio: 3 },
  },
  ipad: {
    name: 'iPad',
    userAgent: MAC_UA,
    platform: 'MacIntel',
    screen: { width: 820, height: 1180, pixelRatio: 2 },
  },
  android: {
    name: 'Android phone',
    userAgent: `${ANDROID} ${SAFARI} Mobile Safari/605.1.15`,
    platform: 'Linux armv8l',
    screen: { width: 412, height: 915, pixelRatio: 2.625 },
  },
  'android-tablet': {
    name: 'Android tablet',
    userAgent: `${ANDROID} ${SAFARI} Safari/605.1.15`,
    platform: 'Linux armv8l',
    screen: { width: 800, height: 1280, pixelRatio: 2 },
  },
};

/** The device of the settings the host is: iPhone, iPad, Android phone or tablet, else desktop. */
function hostKind(): string {
  if (typeof navigator === 'undefined') return 'desktop';
  if (/iPhone|iPod/.test(navigator.userAgent)) return 'iphone';
  if (/Android/.test(navigator.userAgent)) {
    const data = (navigator as { userAgentData?: { mobile?: boolean } }).userAgentData;
    return (data?.mobile ?? /Mobile/.test(navigator.userAgent)) ? 'android' : 'android-tablet';
  }
  // iPadOS reports a Mac, but with touch
  if (
    /iPad/.test(navigator.userAgent) ||
    (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1)
  )
    return 'ipad';
  return 'desktop';
}

/**
 * The default device of the settings: on an iPhone or iPad pages get the mobile identity of that
 * device (with the real screen, see updateStartSettings), desktops the engine's own identity.
 * Android hosts get the iPhone or iPad identity: sites know a WebKit browser on Android only as
 * the old Android browser (Google Maps and Spotify refuse it, #332).
 */
export function hostDevice(): string {
  const kind = hostKind();
  if (kind === 'android') return 'iphone';
  if (kind === 'android-tablet') return 'ipad';
  return kind;
}

/** The device keeps the host's real screen: the host's default or what the host is. */
function isHostDevice(device: string): boolean {
  return device === hostDevice() || device === hostKind();
}

/** True when the host's screen is in landscape (screen.orientation, else the window's shape). */
export function hostLandscape(): boolean {
  const type = window.screen.orientation?.type;
  return type ? type.startsWith('landscape') : matchMedia('(orientation: landscape)').matches;
}

/**
 * The host's screen in its current orientation: iOS keeps screen.width and height of portrait
 * when rotated, Android swaps them.
 */
export function hostScreenSize(): { width: number; height: number } {
  const short = Math.min(window.screen.width, window.screen.height);
  const long = Math.max(window.screen.width, window.screen.height);
  return hostLandscape() ? { width: long, height: short } : { width: short, height: long };
}

/** Size limits per database in the profile (KB). */
export const DB_LIMITS = [128, 256, 512, 1024, 4096];

/** The pref `settings` of the profile. */
export interface Settings {
  searchEngine: string;
  restoreSession: boolean;
  homePage: string;
  device: string;
  userAgent: string;
  languages: string;
  timeZone: string;
  colorScheme: ColorScheme;
  zoom: number;
  javascript: boolean;
  images: boolean;
  gpc: boolean;
  saveData: boolean;
  spellcheck: boolean;
  resolution: Resolution;
  dbLimit: number;
}

/** Rendering resolution: the pixel ratio of the screen, at most 2, or 1 (BrowserOptions.maxPixelRatio). */
export type Resolution = 'full' | 'balanced' | 'fast';
export const MAX_PIXEL_RATIO: Record<Resolution, number | null> = {
  full: null,
  balanced: 2,
  fast: 1,
};

const DEFAULTS: Settings = {
  // Bing: DuckDuckGo answers repeated searches from a relay's datacenter address with no results (#343)
  searchEngine: 'bing',
  restoreSession: true,
  homePage: '',
  device: hostDevice(),
  userAgent: '',
  languages: '',
  timeZone: '',
  colorScheme: 'system',
  zoom: 1,
  javascript: true,
  images: true,
  gpc: false,
  saveData: false,
  spellcheck: true,
  resolution: 'balanced',
  dbLimit: DEFAULT_DB_LIMIT_KB,
};

/** Current settings (changes to start options apply after a restart). */
export function settings(): Settings {
  return { ...DEFAULTS, ...profile.prefs<Partial<Settings>>('settings') };
}

/** The search engine of the settings, Bing when it is unknown. */
export function searchEngine(): SearchEngine {
  const engines: Record<string, SearchEngine | undefined> = SEARCH_ENGINES;
  return engines[settings().searchEngine] ?? SEARCH_ENGINES.bing;
}

/** Address of a search for text with the search engine of the settings. */
export function searchURL(text: string): string {
  return searchEngine().url.replace('%s', encodeURIComponent(text.trim()));
}

export function saveSettings(changes: Partial<Settings>): void {
  profile.savePrefs('settings', { ...profile.prefs<Partial<Settings>>('settings'), ...changes });
}

/** Languages of the host without suffixes like "@posix" that the engine does not know. */
export const hostLanguages = (): string[] =>
  (navigator.languages?.length ? navigator.languages : [navigator.language]).map(
    (language) => language.split('@')[0] ?? language,
  );
export const hostTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What applies from the start of the engine. */
export interface StartSettings {
  device: DeviceProfile;
  /**
   * Size of the page area for a mobile device the host is not; null for desktops and for the
   * device the host is (its page area follows the window).
   */
  frame: { width: number; height: number } | null;
  zoom: number;
  restoreSession: boolean;
  /** Options of createBrowser. */
  options: Required<
    Pick<
      BrowserOptions,
      | 'userAgent'
      | 'platform'
      | 'languages'
      | 'timeZone'
      | 'colorScheme'
      | 'preferences'
      | 'keepSessionCookies'
    >
  > &
    Pick<BrowserOptions, 'device' | 'maxPixelRatio'>;
}

let start: StartSettings | null = null;

/** Settings of the running start. */
export function startSettings(): StartSettings {
  return start ?? updateStartSettings(false);
}

/**
 * Computes the settings of the running start from the current prefs. `restarted`: "Restart now"
 * or the restart after a crash, which always keep the session.
 */
export function updateStartSettings(restarted: boolean): StartSettings {
  const current = settings();
  const device = DEVICES[current.device] ?? (DEVICES.desktop as DeviceProfile);
  const maxPixelRatio = MAX_PIXEL_RATIO[current.resolution] ?? undefined;
  // The device the host is: its real screen instead of the emulated one, at the resolution of
  // the settings
  const host = isHostDevice(current.device);
  const screen =
    device.screen && host
      ? {
          ...hostScreenSize(),
          pixelRatio: Math.min(devicePixelRatio || 1, maxPixelRatio ?? Infinity),
        }
      : device.screen;
  const restoreSession = current.restoreSession || restarted;
  const languages = current.languages
    .split(',')
    .map((language) => language.trim())
    .filter((language) => /^[A-Za-z0-9-]+$/.test(language));
  start = {
    device,
    frame: device.screen && !host ? device.screen : null,
    zoom: current.zoom,
    restoreSession,
    options: {
      userAgent: current.userAgent.trim() || device.userAgent,
      platform: device.platform,
      languages: languages.length ? languages : hostLanguages(),
      timeZone: current.timeZone.trim() || hostTimeZone(),
      colorScheme: current.colorScheme,
      ...(screen ? { device: { ...screen, touch: true, mobile: true } } : {}),
      preferences: {
        javascript: current.javascript,
        images: current.images,
        globalPrivacyControl: current.gpc,
        saveData: current.saveData,
        spellcheck: current.spellcheck,
      },
      maxPixelRatio,
      // Like Chrome with "Continue where you left off": session cookies stay
      keepSessionCookies: restoreSession,
    },
  };
  return start;
}

/**
 * True when `next` needs another engine than `running`: the time zone, the emulated device and
 * keeping session cookies only apply at the start of the engine (the device's orientation does not).
 */
export function needsNewEngine(running: StartSettings, next: StartSettings): boolean {
  // The orientation of the host screen does not count: a running engine follows it (rotation.ts)
  const fixed = ({ options: { device, timeZone, keepSessionCookies } }: StartSettings) =>
    JSON.stringify([
      timeZone,
      device && {
        ...device,
        width: Math.min(device.width, device.height),
        height: Math.max(device.width, device.height),
      },
      keepSessionCookies,
    ]);
  return fixed(running) !== fixed(next);
}
