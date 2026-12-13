import { clearClosed } from './closed-tabs.js';
import { clearIcons, forgetPageIcon } from './favicons.js';
import { isInternal, storage } from './util.js';

/** A visited page; only on this device (localStorage), never in the profile. */
export interface Visit {
  url: string;
  title: string;
  time: number;
}

const KEY = 'bl-history';
const MAX_ENTRIES = 3000;
const listeners = new Set<() => void>();
const removeListeners = new Set<() => void>();

/** The start of the local day of time; the history panel shows a page once per day. */
export const startOfDay = (time: number): number => new Date(time).setHours(0, 0, 0, 0);

let snapshot: { raw: string | null; visits: readonly Visit[] } | undefined;

function validVisit(value: unknown): value is Visit {
  if (!value || typeof value !== 'object') return false;
  const { url, title, time } = value as Partial<Visit>;
  return (
    typeof url === 'string' &&
    !isInternal(url) &&
    typeof title === 'string' &&
    typeof time === 'number' &&
    Number.isFinite(time) &&
    Math.abs(time) <= 8.64e15
  );
}

/** The newest valid visits, shared until the stored value changes. */
export function readHistory(): readonly Visit[] {
  const raw = storage(KEY);
  if (snapshot?.raw === raw) return snapshot.visits;
  let visits: Visit[] = [];
  try {
    const parsed: unknown = raw && JSON.parse(raw);
    if (Array.isArray(parsed)) visits = parsed.slice(-MAX_ENTRIES).filter(validVisit);
  } catch {}
  snapshot = { raw, visits };
  return visits;
}

function write(history: Visit[]): void {
  let visits = history;
  for (;;) {
    try {
      const raw = JSON.stringify(visits);
      localStorage.setItem(KEY, raw);
      snapshot = { raw, visits };
      break;
    } catch (error) {
      if (
        !(error instanceof DOMException && error.name === 'QuotaExceededError') ||
        visits.length <= 1
      )
        return;
      visits = visits.slice(-Math.floor(visits.length / 2));
    }
  }
  changed();
}

/** Records a visit; the title often comes after the address and completes the last entry. */
export function recordVisit(url: string, title: string): void {
  if (isInternal(url)) return;
  const history = readHistory();
  const last = history.at(-1);
  if (last && last.url === url && Date.now() - last.time < 30 * 60 * 1000) {
    if (!title || title === last.title) return;
    write([...history.slice(0, -1), { ...last, title }]);
  } else {
    write([...history.slice(1 - MAX_ENTRIES), { url, title: title || '', time: Date.now() }]);
  }
}

/** Clears the history, the closed tabs and the remembered icons of the pages and sites. */
export function clearHistory(): void {
  clearClosed();
  clearIcons();
  write([]);
  for (const listener of removeListeners) listener();
}

/**
 * Removes the visits of url on the day of time, like Remove from history on Chrome's history
 * page: the entry the panel shows for that day. Visits on other days stay.
 */
export function removeFromHistory(url: string, time: number): void {
  const day = startOfDay(time);
  const history = readHistory();
  const kept = history.filter((visit) => visit.url !== url || startOfDay(visit.time) !== day);
  if (kept.length === history.length) return;
  write(kept);
  // Like Chrome the icon of a page goes with its last visit
  if (!kept.some((visit) => visit.url === url)) forgetPageIcon(url);
  for (const listener of removeListeners) listener();
}

function changed(): void {
  for (const listener of listeners) listener();
}

// Another window may have removed visits during an address edit or while the panel was open.
window.addEventListener('storage', (event) => {
  if (event.key === KEY || event.key === null) {
    snapshot = undefined;
    changed();
  }
});

/** Calls listener after every change of the history. */
export function onHistoryChange(listener: () => void): void {
  listeners.add(listener);
}

/** Calls listener after visits were removed: those of one page or the whole history. */
export function onHistoryRemove(listener: () => void): void {
  removeListeners.add(listener);
}
