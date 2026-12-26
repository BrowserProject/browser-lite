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

/** Size limits per database in the profile (KB). */
export const DB_LIMITS = [128, 256, 512, 1024, 4096];

/** The pref `settings` of the profile. */
export interface Settings {
  searchEngine: string;
  restoreSession: boolean;
  homePage: string;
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
  /** Screen reader support is on; else the hidden button of the views offers it. */
  screenReader: boolean;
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
  screenReader: false,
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

/**
 * Address of a search for text with the search engine of the settings. An emoji can arrive as the
 * two halves of its surrogate pair, one input event each: encodeURIComponent throws on a lone half.
 */
export function searchURL(text: string): string {
  return searchEngine().url.replace('%s', encodeURIComponent(text.trim().toWellFormed()));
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
  zoom: number;
  restoreSession: boolean;
  /** Options of createBrowser. */
  options: Required<
    Pick<
      BrowserOptions,
      | 'userAgent'
      | 'languages'
      | 'timeZone'
      | 'colorScheme'
      | 'accessibility'
      | 'preferences'
      | 'keepSessionCookies'
    >
  > &
    Pick<BrowserOptions, 'maxPixelRatio'>;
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
  const maxPixelRatio = MAX_PIXEL_RATIO[current.resolution] ?? undefined;
  const restoreSession = current.restoreSession || restarted;
  const languages = current.languages
    .split(',')
    .map((language) => language.trim())
    .filter((language) => /^[A-Za-z0-9-]+$/.test(language));
  start = {
    zoom: current.zoom,
    restoreSession,
    options: {
      userAgent: current.userAgent.trim(),
      languages: languages.length ? languages : hostLanguages(),
      timeZone: current.timeZone.trim() || hostTimeZone(),
      colorScheme: current.colorScheme,
      accessibility: current.screenReader ? 'on' : 'auto',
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
 * True when `next` needs another engine than `running`: the time zone and keeping session
 * cookies only apply at the start of the engine.
 */
export function needsNewEngine(running: StartSettings, next: StartSettings): boolean {
  const fixed = ({ options: { timeZone, keepSessionCookies } }: StartSettings) =>
    JSON.stringify([timeZone, keepSessionCookies]);
  return fixed(running) !== fixed(next);
}
