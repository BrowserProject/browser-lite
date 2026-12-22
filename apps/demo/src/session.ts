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

// In sessionStorage the tabs of this window, which a reload of the demo brings back; in localStorage
// those of the window that changed last, for a new window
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
 * The entry a tab gets in the saved session. The engine restores no data: or blob: page of a back
 * list, so a tab on one comes back at the page before it. Without one a data: page comes back by its
 * address, any other tab not (null).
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
  return entry.url.startsWith('data:') ? { ...entry, history: undefined } : null;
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

function write(value: string): void {
  sessionStorage.setItem(KEY, value);
  localStorage.setItem(KEY, value);
}

/**
 * Save immediately for crash recovery, including the order of tabs and their scroll positions.
 * True when the saved session of this window holds a tab.
 */
export function saveSession(tabs: readonly SessionTab[], active: SessionTab | null): boolean {
  const rows = tabs.map((tab) => encode(tab, tab === active)).filter(Boolean);
  if (saved?.length === rows.length && rows.every((row, i) => row === saved?.[i]))
    return rows.length > 0;
  try {
    write(`{"tabs":[${rows.join(',')}],"time":${Date.now()}}`);
    saved = rows;
    return rows.length > 0;
  } catch (error) {
    saved = null;
    if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) return false;
    // Prefer the current tabs to a stale session, without back lists and data: pages. The live back
    // lists stay intact for a later save.
    const compact = tabs.flatMap((tab) => {
      const entry = savedEntry(tab);
      return entry && !isInternal(entry.url)
        ? { ...entry, history: undefined, active: tab === active }
        : [];
    });
    try {
      write(JSON.stringify({ tabs: compact, time: Date.now() }));
      return compact.length > 0;
    } catch {
      return false;
    }
  }
}

/**
 * The tabs of the last session of this window, in a new window of the last window, that come back
 * at the start: all of them when `whole` is asked for and the settings restore the session (`whole`
 * true), else like Chrome only the pinned ones.
 */
export function sessionToRestore(whole: boolean): { tabs: SessionEntry[]; whole: boolean } {
  type Stored = { tabs?: SessionEntry[] } | null;
  const stored = (readJSON<Stored>(KEY, null, true) ?? readJSON<Stored>(KEY, null))?.tabs;
  const tabs: SessionEntry[] = [];
  for (const entry of Array.isArray(stored) ? stored : []) {
    if (typeof entry?.url !== 'string') continue;
    if (isInternal(entry.url) && !entry.url.startsWith('data:')) continue;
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
