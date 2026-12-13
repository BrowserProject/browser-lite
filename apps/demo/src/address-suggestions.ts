import { displayURL } from '@browser-lite/ui';
import type { Bookmark } from './bookmarks.js';
import { readHistory } from './history.js';

interface Page {
  url: string;
  title: string;
  time: number | null;
  raw: string;
  shown: string;
  label: string;
  origin?: string;
}

const key = (value: string) => value.toLowerCase().replace(/^https?:\/\/(www\.)?/, '');

function page(url: string, title: string, time: number | null): Page {
  const shown = displayURL(url);
  return {
    url,
    title,
    time,
    raw: key(url),
    shown: shown === url ? '' : key(shown),
    label: (title || '').toLowerCase(),
  };
}

/** Build the search keys once per edit. A profile arriving during startup can replace the bookmarks. */
export function addressIndex(saved: readonly Bookmark[] | null) {
  const pages = (saved ?? []).map(({ url, title }) => page(url, title, null));
  for (const { url, title, time } of readHistory()) pages.push(page(url, title, time));
  const forms = new Map<string, string[]>();

  // Only a typed host prefix needs origins. Pasting a URL or typing a path skips parsing them.
  function originOf(entry: Page) {
    if (entry.origin !== undefined) return entry.origin;
    const url = entry.url;
    const origin = /^https?:\/\//i.test(url) && URL.canParse(url) ? new URL(url).origin : '';
    entry.origin = origin;
    if (origin && !forms.has(origin)) {
      const shown = displayURL(origin);
      const host = shown.replace(/^https?:\/\//, '');
      forms.set(origin, [host.replace(/^www\./, ''), host, shown]);
    }
    return origin;
  }

  // Score every matching visit, keeping the last matching title for each address. Inline
  // completion ranks whole sites, independently of the paths and titles that match.
  function search(text: string, complete: boolean) {
    const lower = text.toLowerCase();
    const query = lower.trim();
    const prefix =
      complete && !/\s/.test(lower) && !/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/]*\//.test(lower);
    const now = Date.now();
    const scores = new Map<string, { url: string; title: string; points: number }>();
    const sites = new Map<string, number>();
    for (const entry of pages) {
      const { url, title, time } = entry;
      const points = time === null ? 50 : 1 + Math.max(0, 10 - (now - time) / 86400000);
      if (prefix) {
        const origin = originOf(entry);
        if (origin && forms.get(origin)?.some((form) => form.startsWith(lower)))
          sites.set(origin, (sites.get(origin) ?? 0) + points);
      }
      if (
        !entry.raw.includes(query) &&
        !entry.shown.includes(query) &&
        !entry.label.includes(query)
      )
        continue;
      const match = scores.get(url) ?? { url, title, points: 0 };
      match.points += points;
      if (title) match.title = title;
      scores.set(url, match);
    }
    let best = '';
    for (const [origin, points] of sites) if (points > (sites.get(best) ?? 0)) best = origin;
    const form = forms.get(best)?.find((value) => value.startsWith(lower));
    return {
      inline: form ? { url: `${best}/`, text: text + form.slice(text.length) } : null,
      matches: [...scores.values()].sort((a, b) => b.points - a.points).slice(0, 8),
    };
  }

  return { saved, search };
}
