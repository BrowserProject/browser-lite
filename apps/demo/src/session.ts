import type { SessionHistory } from '@browser-lite/core';
import { startSettings } from './settings.js';
import { isInternal, readJSON } from './util.js';

/** A tab of the saved session (only on this device). */
export interface SessionEntry {
  url: string;
  title: string;
  active: boolean;
  pinned?: boolean;
  history?: SessionHistory;
}

/** What the session needs to know of a tab. */
export interface SessionTab {
  /** Address of the page, or of the one a restored tab still loads. */
  readonly sessionURL: string;
  readonly title: string;
  readonly pinned: boolean;
  /** Back/forward list, or the one waiting for the first activation. */
  readonly sessionHistory: SessionHistory | null;
}

const KEY = 'bl-session';

// Per tab also back/forward: at most 25 entries around the current one
function trim(tab: SessionTab): SessionHistory | undefined {
  const history = tab.sessionHistory;
  if (!history?.entries?.length) return undefined;
  const start = Math.max(0, history.index - 20);
  const entries = history.entries
    .slice(start, start + 25)
    .map(({ url, title, scrollX, scrollY }) => ({ url, title, scrollX, scrollY }));
  const index = Math.min(history.index - start, entries.length - 1);
  // The title often comes after the navigation
  const current = entries[index];
  if (current && current.url === tab.sessionURL && tab.title) current.title = tab.title;
  return { entries, index };
}

/** What brings a tab back: its address, title, back/forward list and whether it is pinned. */
export function sessionEntry(tab: SessionTab): Omit<SessionEntry, 'active'> {
  return {
    url: tab.sessionURL,
    title: tab.title,
    history: trim(tab),
    ...(tab.pinned ? { pinned: true } : {}),
  };
}

/**
 * The entry a tab gets in the saved session: a data: or blob: page cannot come back after a
 * restart, so the tab comes back at the page of its back list before it; null without one.
 */
function savedEntry(tab: SessionTab): Omit<SessionEntry, 'active'> | null {
  const entry = sessionEntry(tab);
  if (!isInternal(entry.url)) return entry;
  const { entries, index } = entry.history ?? { entries: [], index: -1 };
  for (let i = index; i >= 0; i--) {
    const page = entries[i];
    if (page && !isInternal(page.url))
      return { ...entry, url: page.url, title: page.title, history: { entries, index: i } };
  }
  return null;
}

// Each back/forward update supplies a new history object. Most events only change one
// tab, and a stopped navigation can leave the entire session unchanged.
const encoded = new WeakMap<SessionTab, SessionTab & { active: boolean; json: string }>();
let saved: string[] | null = null;

/** The tab as JSON, empty when nothing of it can come back. */
function encode(tab: SessionTab, active: boolean): string {
  const last = encoded.get(tab);
  const { sessionURL, title, sessionHistory, pinned } = tab;
  if (
    last &&
    last.sessionURL === sessionURL &&
    last.title === title &&
    last.sessionHistory === sessionHistory &&
    last.pinned === pinned &&
    last.active === active
  )
    return last.json;
  const entry = savedEntry(tab);
  const json = entry ? JSON.stringify({ ...entry, active }) : '';
  encoded.set(tab, { sessionURL, title, sessionHistory, pinned, active, json });
  return json;
}

window.addEventListener('storage', (event) => {
  if (event.key === KEY || event.key === null) saved = null;
});

/** Save immediately for crash recovery, including the order of tabs and their scroll positions. */
export function saveSession(tabs: readonly SessionTab[], active: SessionTab | null): void {
  const rows = tabs.map((tab) => encode(tab, tab === active)).filter(Boolean);
  if (saved?.length === rows.length && rows.every((row, i) => row === saved?.[i])) return;
  try {
    localStorage.setItem(KEY, `{"tabs":[${rows.join(',')}],"time":${Date.now()}}`);
    saved = rows;
  } catch (error) {
    saved = null;
    if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) return;
    // Prefer the current tabs to a stale session. The live back lists stay intact for a later save.
    const compact = tabs.flatMap((tab) => {
      const entry = savedEntry(tab);
      return entry ? { ...entry, history: undefined, active: tab === active } : [];
    });
    try {
      localStorage.setItem(KEY, JSON.stringify({ tabs: compact, time: Date.now() }));
    } catch {}
  }
}

/**
 * The tabs of the last session that come back at the start: all of them when `whole` is asked
 * for and the settings restore the session (`whole` true), else like Chrome only the pinned ones.
 */
export function sessionToRestore(whole: boolean): { tabs: SessionEntry[]; whole: boolean } {
  const stored = readJSON<{ tabs?: SessionEntry[] } | null>(KEY, null)?.tabs;
  const tabs: SessionEntry[] = [];
  for (const entry of Array.isArray(stored) ? stored : []) {
    if (typeof entry?.url !== 'string' || isInternal(entry.url)) continue;
    if (typeof entry.title !== 'string') entry.title = '';
    const history = entry.history;
    if (
      history &&
      (!Array.isArray(history.entries) ||
        !Number.isInteger(history.index) ||
        history.index < 0 ||
        history.index >= history.entries.length ||
        history.entries.some(
          (item) => typeof item?.url !== 'string' || typeof item.title !== 'string',
        ))
    )
      delete entry.history;
    tabs.push(entry);
  }
  if (whole && startSettings().restoreSession) return { tabs, whole: true };
  return { tabs: tabs.filter((tab) => tab.pinned), whole: false };
}
