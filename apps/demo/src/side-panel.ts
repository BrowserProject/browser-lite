import { displayURL, showMenu, watchClose } from '@browser-lite/ui';
import { bookmarks, onBookmarksChange, removeBookmark } from './bookmarks.js';
import {
  clearDownloads,
  type DownloadEntry,
  downloadState,
  downloads,
  onDownloadProgress,
  onDownloadsChange,
} from './downloads.js';
import { ui } from './extensions.js';
import { favicon } from './favicons.js';
import {
  clearHistory,
  onHistoryChange,
  readHistory,
  removeFromHistory,
  startOfDay,
  type Visit,
} from './history.js';
import { type IconName, icon } from './icons.js';
import { compactLayout } from './layout.js';
import { ZOOM_LEVELS } from './settings.js';
import { shortcutLabel } from './shortcut-labels.js';
import { byId, element } from './util.js';
import { zoomLabel } from './zoom.js';

/** Panel names; 'menu' is the menu of the toolbar, `extension:<id>` a panel of an extension. */
export type PanelName = 'menu' | 'history' | 'bookmarks' | 'downloads' | `extension:${string}`;

/** What the panel can start in the rest of the demo. */
export interface PanelActions {
  openURL(url: string, inNewTab: boolean): void;
  /** Requests an address as a download (Download again, Retry). */
  download(url: string): void;
  find(): void;
  /** Save page as (Ctrl+S). */
  savePage(): void;
  print(): void;
  /** One zoom level of the page in front up (1) or down (-1), like Ctrl+= and Ctrl+-. */
  zoom(direction: 1 | -1): void;
  /** The settings page, at the profile and site data with 'profile'. */
  openSettings(section?: 'profile'): void;
}

const TITLES: Record<string, string> = {
  menu: 'Menu',
  history: 'History',
  bookmarks: 'Bookmarks',
  downloads: 'Downloads',
};

const panel = byId('side-panel');
const menuButton = byId('menu-button');
let current: PanelName | null = null;
let filter = '';
let actions: PanelActions;
/** Run when the shown panel goes away: the leave function of an extension, subscriptions. */
const leave: (() => void)[] = [];
/** Renders the list of the history or bookmarks panel again, keeping its search and focus. */
let renderList: (() => void) | null = null;
/** Ends the registration of the open menu or sheet with the close requests. */
let stopWatch: (() => void) | null = null;
/** Zoom of the tab in front, for the zoom row of the menu. */
let zoomShown = 1;

/**
 * Menu and side panel like Chrome: the menu drops down from its button (a bottom sheet on a
 * phone), history (Ctrl+H), bookmarks (Ctrl+Shift+O) and downloads (Ctrl+J) open beside the page.
 */
export function initSidePanel(panelActions: PanelActions): void {
  actions = panelActions;
  onHistoryChange(() => refresh('history'));
  onBookmarksChange(() => refresh('bookmarks'));
  onDownloadsChange(() => refresh('downloads'));
  // Shown behind the menu and, in the phone layout, behind every sheet
  byId('sheet-backdrop').addEventListener('click', () => togglePanel(null));
  panel.addEventListener('keydown', moveInMenu);
  ui.on('open-panel', ({ id }) => {
    if (current !== `extension:${id}`) togglePanel(`extension:${id}`);
  });
  ui.on('change', ({ slot }) => {
    if (slot !== 'panel') return;
    if (current?.startsWith('extension:') && !extensionPanel(current)) togglePanel(null);
    else refresh('menu');
  });
}

const extensionPanel = (name: PanelName) =>
  ui.items('panel').find((item) => `extension:${item.id}` === name);

export const panelOpen = (): boolean => current !== null;

/** Opens the panel `name`; it stays when it is open already. */
export function openPanel(name: PanelName): void {
  if (current !== name) togglePanel(name);
}

/**
 * Opens the panel, or closes it when it is open (null closes any). A keyboard shortcut
 * moves focus into the panel even when it does not focus a search field.
 */
export function togglePanel(name: PanelName | null, fromShortcut = false): void {
  const hadFocus = panel.contains(document.activeElement);
  stopWatch?.();
  stopWatch = null;
  if (!name || name === current) {
    current = null;
    clear();
    panel.hidden = true;
    delete panel.dataset.panel;
    menuButton.setAttribute('aria-expanded', 'false');
    if (hadFocus) menuButton.focus();
    return;
  }
  current = name;
  filter = '';
  panel.dataset.panel = name.startsWith('extension:') ? 'extension' : name;
  menuButton.setAttribute('aria-expanded', String(name === 'menu'));
  panel.hidden = false;
  // The back of a phone closes the menu and the sheets; a panel beside the page stays
  if (name === 'menu' || compactLayout()) stopWatch = watchClose(() => togglePanel(null));
  render();
  // The menu and the panels share this scroll container: one opened from another starts at its top
  panel.scrollTop = 0;
  if ((hadFocus || fromShortcut) && !panel.contains(document.activeElement))
    panel.querySelector<HTMLElement>('.panel-close')?.focus();
}

function refresh(name: PanelName): void {
  if (current !== name) return;
  if (!renderList) {
    render();
    return;
  }
  // A visit or a removal while the user is far down the list leaves it there
  const top = panel.scrollTop;
  renderList();
  panel.scrollTop = top;
}

/**
 * The zoom of the tab in front changed or another tab came in front: the zoom row of the open
 * menu shows it, its buttons stay where they are (and keep the focus).
 */
export function showMenuZoom(zoom: number): void {
  zoomShown = zoom;
  const level = panel.querySelector('.panel-zoom-level');
  if (!level) return;
  level.textContent = zoomLabel(zoom);
  const out = panel.querySelector('[data-item="zoom-out"]');
  const into = panel.querySelector('[data-item="zoom-in"]');
  // aria-disabled rather than disabled, so a button pressed to the last level keeps the focus
  out?.setAttribute('aria-disabled', String(zoom <= (ZOOM_LEVELS[0] ?? 0) + 0.001));
  into?.setAttribute('aria-disabled', String(zoom >= (ZOOM_LEVELS.at(-1) ?? 0) - 0.001));
}

/** Arrow keys, Home and End move between the items of the menu that show. */
function moveInMenu(e: KeyboardEvent): void {
  if (current !== 'menu' || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const items = [...panel.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter(
    (button) => button.getClientRects().length > 0,
  );
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? items.length - 1
        : (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
  e.preventDefault();
}

/**
 * A row of the history or bookmarks panel: a click opens the page (in a new tab with Ctrl or the
 * middle button), the button at its end and its right click menu remove it with `remove`
 * (`label` names the command).
 */
function linkRow(
  entry: { url: string; title: string },
  label: string,
  remove: () => void,
): HTMLElement {
  const shown = displayURL(entry.url);
  const row = element('div', { className: 'panel-row', title: shown });
  const open = element(
    'button',
    { className: 'panel-link' },
    favicon(entry.url),
    element(
      'span',
      { className: 'panel-text' },
      element('span', { className: 'panel-title', textContent: entry.title || shown }),
      element('span', { className: 'panel-url', textContent: shown }),
    ),
  );
  open.addEventListener('click', (e) => actions.openURL(entry.url, e.ctrlKey || e.metaKey));
  open.addEventListener('auxclick', (e) => {
    if (e.button === 1) actions.openURL(entry.url, true);
  });
  const button = element('button', { className: 'panel-remove', type: 'button', title: label });
  button.setAttribute('aria-label', `${label}: ${entry.title || shown}`);
  button.append(icon('close'));
  button.addEventListener('click', () => {
    const list = row.parentElement;
    const index = list ? [...list.querySelectorAll('.panel-row')].indexOf(row) : -1;
    remove();
    // The keyboard stays in the list: on the row that took this one's place, else the one before
    const rest = list?.querySelectorAll<HTMLElement>('.panel-remove') ?? [];
    const next = rest[Math.min(index, rest.length - 1)];
    (next ?? panel.querySelector<HTMLElement>('.panel-close'))?.focus();
  });
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showMenu(
      [
        {
          id: 'open-new-tab',
          label: 'Open in new tab',
          action: () => actions.openURL(entry.url, true),
        },
        { separator: true },
        { id: 'remove', label, action: remove },
      ],
      { x: e.clientX, y: e.clientY },
    );
  });
  row.append(open, button);
  return row;
}

/** An icon button with its label below, for the row at the top of the phone menu. */
function quickAction(sourceId: string): HTMLButtonElement {
  const source = byId<HTMLButtonElement>(sourceId);
  const label =
    sourceId === 'bookmark'
      ? source.classList.contains('active')
        ? 'Bookmarked'
        : 'Bookmark'
      : source.title;
  const button = element('button', {
    className: 'panel-icon',
    type: 'button',
    title: source.title,
    disabled: source.disabled,
  });
  const svg = source.querySelector('.ui-icon');
  if (svg) button.append(svg.cloneNode(true));
  button.append(element('span', { textContent: label }));
  button.classList.toggle('active', source.classList.contains('active'));
  button.addEventListener('click', () => {
    togglePanel(null);
    source.click();
  });
  return button;
}

function renderMenu(): void {
  const close = (run: () => void) => () => {
    togglePanel(null);
    run();
  };
  // The toolbar buttons the phone layout hides
  panel.append(
    element(
      'div',
      { className: 'panel-toolbar' },
      ...['forward', 'reload', 'bookmark'].map(quickAction),
    ),
  );
  const items: [string, string, IconName, string, () => void][] = [
    ['new-tab', 'New tab', 'plus', 'Ctrl+T', close(() => actions.openURL('', true))],
    ['history', 'History', 'history', 'Ctrl+H', () => togglePanel('history')],
    ['bookmarks', 'Bookmarks', 'bookmarks', 'Ctrl+Shift+O', () => togglePanel('bookmarks')],
    ['downloads', 'Downloads', 'download', 'Ctrl+J', () => togglePanel('downloads')],
    ['find', 'Find in page', 'search', 'Ctrl+F', close(() => actions.find())],
    ['save', 'Save page as…', 'save', 'Ctrl+S', close(() => actions.savePage())],
    ['print', 'Print…', 'print', 'Ctrl+P', close(() => actions.print())],
    ...ui
      .items('panel')
      .map((item): [string, string, IconName, string, () => void] => [
        `extension:${item.id}`,
        item.title,
        'extension',
        '',
        () => togglePanel(`extension:${item.id}`),
      ]),
    [
      'profile',
      'Profile and site data',
      'profile',
      'Ctrl+Shift+Del',
      close(() => actions.openSettings('profile')),
    ],
    ['settings', 'Settings', 'settings', '', close(() => actions.openSettings())],
  ];
  const list = element('div', { className: 'panel-menu' });
  list.setAttribute('role', 'menu');
  for (const [id, label, name, key, action] of items) {
    if (id === 'profile') list.append(element('hr', { className: 'panel-separator' }));
    if (id === 'find')
      list.append(
        element('hr', { className: 'panel-separator' }),
        zoomRow(close),
        element('hr', { className: 'panel-separator' }),
      );
    const button = element(
      'button',
      { className: 'panel-menu-item', type: 'button' },
      icon(name),
      element('span', { className: 'panel-menu-label', textContent: label }),
    );
    if (key) button.append(element('kbd', { textContent: shortcutLabel(key) }));
    button.dataset.item = id;
    button.setAttribute('role', 'menuitem');
    button.addEventListener('click', action);
    list.append(button);
  }
  panel.append(list);
  showMenuZoom(zoomShown);
}

/** A button of the zoom row: an icon with `label` for screen readers and as tooltip. */
function zoomButton(id: string, label: string, name: IconName, action: () => void) {
  const button = element(
    'button',
    { className: 'panel-zoom-button', type: 'button', title: label },
    icon(name),
  );
  button.dataset.item = id;
  button.setAttribute('role', 'menuitem');
  button.setAttribute('aria-label', label);
  button.addEventListener('click', action);
  return button;
}

/**
 * Chrome's zoom row: Zoom, minus, the zoom of the page in front, plus (the menu stays open, so
 * one can press again) and full screen of the browser, which closes the menu. Full screen is
 * missing where the host has none (iPhone Safari, a frame without it).
 */
function zoomRow(close: (run: () => void) => () => void): HTMLElement {
  const fullscreen = !!document.fullscreenElement;
  const level = element('span', { className: 'panel-zoom-level' });
  const row = element(
    'div',
    { className: 'panel-zoom' },
    icon('zoom'),
    element('span', { className: 'panel-menu-label', textContent: 'Zoom' }),
    zoomButton('zoom-out', 'Zoom out', 'minus', () => actions.zoom(-1)),
    level,
    zoomButton('zoom-in', 'Zoom in', 'plus', () => actions.zoom(1)),
  );
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Zoom');
  row.setAttribute('aria-live', 'polite');
  if (document.fullscreenEnabled)
    row.append(
      zoomButton(
        'fullscreen',
        fullscreen ? 'Exit full screen' : 'Full screen',
        fullscreen ? 'exit-fullscreen' : 'fullscreen',
        close(() => {
          const done = fullscreen
            ? document.exitFullscreen()
            : document.documentElement.requestFullscreen();
          done.catch(() => {});
        }),
      ),
    );
  return row;
}

/** "Today", "Yesterday" or the date of a day in the history. */
function dayLabel(time: number): string {
  const day = startOfDay(time);
  const today = startOfDay(Date.now());
  if (day === today) return 'Today';
  if (today - day <= 86400000 * 1.5) return 'Yesterday';
  return new Date(time).toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

/**
 * The history newest first, grouped by day with the time of the visit; a page visited again on
 * the same day shows once, at its latest visit.
 */
function renderHistory(list: HTMLElement, visits: Visit[]): number {
  let day = '';
  let seen = new Set<string>();
  let shown = 0;
  for (const visit of visits) {
    const label = dayLabel(visit.time);
    if (label !== day) {
      day = label;
      seen = new Set();
      list.append(element('h3', { className: 'panel-day', textContent: label }));
    }
    if (seen.has(visit.url)) continue;
    seen.add(visit.url);
    const time = new Date(visit.time).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
    const row = linkRow(visit, 'Remove from history', () =>
      removeFromHistory(visit.url, visit.time),
    );
    row.prepend(element('span', { className: 'panel-time', textContent: time }));
    list.append(row);
    if (++shown >= 300) break;
  }
  return shown;
}

function renderLinks(name: 'history' | 'bookmarks'): void {
  const search = element('input', {
    type: 'search',
    className: 'panel-search',
    placeholder: name === 'history' ? 'Search history' : 'Search bookmarks',
    value: filter,
  });
  search.setAttribute('aria-label', search.placeholder);
  const list = element('div', { className: 'panel-list' });
  panel.append(search, list);
  const fill = () => {
    list.textContent = '';
    const query = filter.trim().toLowerCase();
    const matches = (entry: { url: string; title: string }) =>
      !query ||
      entry.url.toLowerCase().includes(query) ||
      displayURL(entry.url).toLowerCase().includes(query) ||
      entry.title.toLowerCase().includes(query);
    let shown = 0;
    if (name === 'history') {
      shown = renderHistory(list, readHistory().slice().reverse().filter(matches));
    } else {
      for (const entry of bookmarks().slice().reverse().filter(matches).slice(0, 300)) {
        list.append(linkRow(entry, 'Remove bookmark', () => removeBookmark(entry.url)));
        shown++;
      }
    }
    if (!shown)
      list.append(
        element('p', {
          className: 'panel-empty',
          textContent: query
            ? 'Nothing found.'
            : name === 'history'
              ? 'No history yet.'
              : compactLayout()
                ? 'No bookmarks yet. The Bookmark button in the menu adds one.'
                : 'No bookmarks yet. The star in the address bar adds one.',
        }),
      );
  };
  search.addEventListener('input', () => {
    filter = search.value;
    fill();
  });
  if (name === 'history') {
    const clear = element('button', {
      className: 'panel-action',
      type: 'button',
      textContent: 'Clear history',
    });
    clear.addEventListener('click', () => {
      if (confirm('Clear the whole history?')) clearHistory();
    });
    panel.append(clear);
  }
  fill();
  renderList = fill;
  // On a phone the keyboard would cover half of the sheet before the user wants to search
  if (!compactLayout()) search.focus();
}

/**
 * A row of the downloads panel; a running download updates it and can be cancelled. Without its
 * file (after a restart) or after an error the address can be loaded again, like Chrome's Retry.
 */
function downloadRow(entry: DownloadEntry): HTMLElement {
  const state = element('span', { className: 'panel-url', textContent: downloadState(entry) });
  const text = element(
    'span',
    { className: 'panel-text' },
    element('span', { className: 'panel-title', textContent: entry.filename }),
    state,
  );
  const row = element('div', { className: 'panel-row panel-download' }, icon('download'), text);
  if (entry.url) row.title = displayURL(entry.url);
  const download = entry.download;
  const action = (label: string, run: () => void) => {
    const button = element('button', {
      className: 'panel-action',
      type: 'button',
      textContent: label,
    });
    button.setAttribute('aria-label', `${label} ${entry.filename}`);
    button.addEventListener('click', run);
    row.append(button);
  };
  if (entry.state === 'progress' && download) {
    const progress = element('progress', { className: 'panel-progress' });
    const update = () => {
      state.textContent = downloadState(entry);
      // Without a known size the bar runs without a value
      if (download.size > 0) {
        progress.max = download.size;
        progress.value = download.received;
      }
    };
    update();
    text.append(progress);
    // The end of the download renders the panel again (onDownloadsChange)
    leave.push(onDownloadProgress(download, update));
    action('Cancel', () => download.cancel());
  } else if (entry.state === 'done' && download?.blob) {
    action('Save again', () => download.save());
  } else if (entry.url) {
    action(entry.state === 'done' ? 'Download again' : 'Retry', () => actions.download(entry.url));
  }
  return row;
}

function renderDownloads(): void {
  if (downloads().some((entry) => entry.state !== 'progress')) {
    const clearAll = element('button', {
      className: 'panel-action',
      type: 'button',
      textContent: 'Clear all',
    });
    clearAll.addEventListener('click', clearDownloads);
    panel.append(clearAll);
  }
  const list = element('div', { className: 'panel-list' });
  for (const entry of downloads().slice().reverse()) list.append(downloadRow(entry));
  if (!downloads().length)
    list.append(element('p', { className: 'panel-empty', textContent: 'No downloads yet.' }));
  panel.append(list);
}

function clear(): void {
  renderList = null;
  for (const run of leave.splice(0)) {
    try {
      run();
    } catch (error) {
      console.warn('panel:', error);
    }
  }
  panel.textContent = '';
}

function renderExtension(name: PanelName): void {
  const item = extensionPanel(name);
  const container = element('div', { className: 'panel-extension' });
  if (item) container.dataset.blItem = item.id;
  panel.append(container);
  try {
    const left = item?.render(container);
    if (left) leave.push(left);
  } catch (error) {
    console.warn('extension panel:', error);
  }
}

function render(): void {
  if (!current) return;
  clear();
  if (current === 'menu') {
    renderMenu();
    return;
  }
  const close = element('button', { className: 'panel-close', type: 'button', title: 'Close' });
  close.setAttribute('aria-label', 'Close');
  close.append(icon('close'));
  close.addEventListener('click', () => togglePanel(null));
  const title = TITLES[current] ?? extensionPanel(current)?.title ?? '';
  panel.append(element('header', {}, element('h2', { textContent: title }), close));
  if (current === 'downloads') renderDownloads();
  else if (current === 'history' || current === 'bookmarks') renderLinks(current);
  else renderExtension(current);
}
