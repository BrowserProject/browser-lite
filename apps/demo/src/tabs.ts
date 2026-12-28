import type { SessionHistory, SkippedFile, View, ViewEvents } from '@browser-lite/core';
import {
  defaultMenuItems,
  displayURL,
  linkStatus,
  showContextMenu,
  slotMenuItems,
} from '@browser-lite/ui';
import { enterAddress, leaveAddress } from './address-bar.js';
import { addBlockedPopup, type BlockedPopup, updatePopupsButton } from './blocked-popups.js';
import { rememberClosed, takeClosed } from './closed-tabs.js';
import { engineRunning, openOnStart, restartAfterCrash } from './engine-state.js';
import { ui } from './extensions.js';
import {
  defaultFavicon,
  hostOf,
  rememberedIcon,
  rememberedPageIcon,
  rememberIcon,
} from './favicons.js';
import { endFind, showFindCount, showFindOf } from './find-bar.js';
import { recordVisit } from './history.js';
import { syncHostHistory } from './host-history.js';
import { icon, setIcon } from './icons.js';
import { compactLayout } from './layout.js';
import { debug } from './params.js';
import { printing, showPreview } from './print-preview.js';
import { focusPrompt, showPromptsOf } from './prompts.js';
import { leaveStartUrl, uiReloading } from './reload.js';
import { runtime } from './runtime.js';
import { type SessionEntry, type SessionTab, saveSession, sessionEntry } from './session.js';
import { searchEngine, searchURL, settings, startSettings } from './settings.js';
import { showActiveInStrip, unwatchStripTab, watchStripTab } from './tab-strip.js';
import {
  setProgress,
  setStatus,
  showSnackbar,
  updateSecurity,
  updateStar,
  updateToolbar,
} from './toolbar.js';
import { byId, element, isBlank, isInternal, isNewTabPage, NEW_TAB_URL } from './util.js';
import { rememberSiteZoom, siteZoom, zoomHost } from './zoom.js';

const list: Tab[] = [];
let active: Tab | null = null;
const created = new Set<(tab: Tab) => void>();
const changeListeners = new Set<(changed?: Tab) => void>();

const pages = () => byId('pages');

/** One tab of the demo: a view of the core with its element in the tab strip. */
export class Tab implements SessionTab {
  readonly element: HTMLDivElement;
  readonly view: View;
  url: string;
  title: string;
  history: SessionHistory | null;
  /** Restored or discarded tab: loads on the first activation. */
  pending: { url: string; history: SessionHistory | null } | null = null;
  /**
   * What a restored or discarded tab loads, from its first activation until its document
   * commits: the session keeps it meanwhile, the view has no address of its own yet.
   */
  restoring: { url: string; history: SessionHistory | null } | null = null;
  canGoBack = false;
  canGoForward = false;
  loading = false;
  zoom: number;
  /** Host the zoom of the tab belongs to (see zoom.ts), null before the first address. */
  zoomHost: string | null = null;
  /** Kind of error page of the current document (for example 'certificate'), null without. */
  errorPage: string | null = null;
  /** Shown in the status line after the next load. */
  notice: string | null = null;
  capturing = false;
  pictureInPicture = false;
  hasBeforeUnload = false;
  /** Click, key or text in the current document (beforeunload asks only then). */
  userActivated = false;
  /** Closing waits for the beforeunload answer; afterwards closeReturn becomes active. */
  closing = false;
  closeReturn: Tab | null = null;
  /**
   * Tab that was active when this one opened in front; closing this tab before another tab was
   * active returns to it, like Chrome and Firefox.
   */
  opener: Tab | null = null;
  /**
   * Tab whose link opened this one; the next tabs it opens from links come after this one, like
   * Chrome. Forgotten when an address is loaded from the address bar or a panel.
   */
  openedBy: Tab | null = null;
  /**
   * Tab whose link opened this one, in front (target=_blank, window.open, Shift click) or in the
   * background (Ctrl click, Open link in new tab). Like Chrome on Android the host back closes
   * this tab when it has no back entry and returns to the parent; forgotten when the parent
   * closes.
   */
  parent: Tab | null = null;
  /**
   * Closed by the browser, not by the user: a discard (a tab in its place took over) or a tab
   * whose only navigation became a download. Ctrl+Shift+T does not bring it back.
   */
  closedByBrowser = false;
  /** Dialogs of the current document blocked by the user, or skipped in the background. */
  dialogsBlocked = false;
  dialogSuppressed = false;
  /** Popups the current document could not open (no user gesture). */
  blockedPopups: BlockedPopup[] = [];
  lastActive = 0;
  /**
   * Pinned like in Chrome: only its icon, at the left of the strip with the other pinned tabs,
   * kept by Close other tabs and Close tabs to the right. Changes through setPinned.
   */
  private isPinned = false;
  /**
   * Icon in the tab: an object URL of the engine's icon that the tab owns, or until the engine
   * reports one the remembered data URL of its page or site.
   */
  iconUrl: string | null = null;
  /** Host of the page the icon belongs to. */
  private iconHost = '';
  /** The icon the engine reported for the current document (null: none), undefined before. */
  private pageIcon: Blob | null | undefined = undefined;
  /**
   * Shows the new tab page of the demo: the tab's document is NEW_TAB_URL, a back entry like any
   * page. Like Chrome's new tab page it stays while an address loads, and when the load ends
   * without a page (a download, a stop, an answer without content).
   */
  newTab: boolean;
  /** A document committed; its address comes with the next navigation event. */
  private committed = false;
  /** The label in the tab strip. */
  private shownLabel = '';
  private hideLinkStatus: (() => void) | null = null;

  constructor(
    view: View,
    init: { url?: string; title?: string; history?: SessionHistory | null; pinned?: boolean },
  ) {
    this.view = view;
    this.url = init.url ?? view.url;
    this.title = init.title ?? '';
    this.history = init.history ?? null;
    this.newTab = isNewTabPage(this.url);
    this.zoom = view.zoom;
    this.element = element('div', { className: 'tab' });
    this.element.innerHTML =
      '<span role="tab" aria-selected="false" tabindex="-1">' +
      '<span class="icon"></span><span class="title"></span></span>' +
      '<span class="recording" title="Camera, microphone or screen in use" hidden></span>' +
      '<span class="dialog-blocked" title="Dialog suppressed" hidden></span>' +
      '<button type="button" class="audio" hidden></button>' +
      '<button type="button" class="close" title="Close tab" aria-label="Close tab"></button>';
    const selector = this.part('[role=tab]');
    selector.id = `tab-${view.id}`;
    selector.addEventListener('click', () => activate(this));
    selector.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const index = list.indexOf(this);
      let next: Tab | undefined;
      switch (event.key) {
        case 'ArrowLeft':
          next = list.at(index - 1);
          break;
        case 'ArrowRight':
          next = list[(index + 1) % list.length];
          break;
        case 'Home':
          next = list[0];
          break;
        case 'End':
          next = list.at(-1);
          break;
        case 'Enter':
        case ' ':
          next = this;
          break;
        default:
          return;
      }
      event.preventDefault();
      if (!next) return;
      activate(next);
      next.part('[role=tab]').focus({ preventScroll: true });
    });
    this.part('.icon').append(defaultFavicon());
    this.part('.dialog-blocked').append(icon('blocked'));
    this.part('.close').append(icon('close'));
    this.part('.audio').addEventListener('click', () => this.toggleMuted());
    this.element.addEventListener('mousedown', (e) => {
      // Like Chrome a press on a tab takes no focus: the page or the address bar keeps the
      // keyboard, activate gives it to the tab's own. The middle button closes the tab on
      // release, without autoscroll
      if (e.button === 0 || e.button === 1) e.preventDefault();
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;
      if (!target.classList.contains('close') && !target.classList.contains('audio'))
        activate(this);
    });
    // Like Chrome and Firefox, also on the tab's buttons
    this.element.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      void requestClose(this);
    });
    this.part('.close').addEventListener('click', () => requestClose(this));
    this.markPinned(init.pinned ?? false);
    this.updateTitle();
    this.listen();
  }

  private part<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.element.querySelector(selector) as T;
  }

  /** What the session keeps until the tab's first document, or the one it restores, commits. */
  private get waiting(): { url: string; history: SessionHistory | null } | null {
    const { pendingURL } = this.view;
    const first = isBlank(this.url) && pendingURL ? { url: pendingURL, history: null } : null;
    return this.pending ?? this.restoring ?? first;
  }

  /** Back/forward for the session. */
  get sessionHistory(): SessionHistory | null {
    return this.waiting ? this.waiting.history : this.history;
  }

  /** Address for the session. */
  get sessionURL(): string {
    return this.waiting?.url ?? this.url;
  }

  get isActive(): boolean {
    return active === this;
  }

  get pinned(): boolean {
    return this.isPinned;
  }

  /** @internal Sets the state and look of a pinned tab; its place changes in setPinned. */
  markPinned(pinned: boolean): void {
    this.isPinned = pinned;
    this.element.classList.toggle('pinned', pinned);
  }

  private on<K extends keyof ViewEvents>(type: K, listener: (event: ViewEvents[K]) => void) {
    this.view.on(type, listener);
  }

  private listen(): void {
    const view = this.view;
    this.on('navigation', (event) => {
      const moved = event.url !== this.url;
      if (moved) {
        const entry = event.history?.entries?.[event.history.index];
        recordVisit(event.url, entry && entry.url === event.url ? entry.title : '');
        // The engine reports the icon once per document: a new address of the same document
        // (history.pushState) has the icon of the document
        if (this.pageIcon !== undefined) rememberIcon(event.url, this.pageIcon);
      }
      // The engine reports the icon of a new document once its head is parsed: until then, like
      // Chrome, the icon remembered for another page it shows, else the last one within the site
      const remembered =
        moved && this.committed && !this.errorPage ? rememberedPageIcon(event.url) : null;
      if (remembered) this.useIcon(remembered, hostOf(event.url));
      else if (this.iconUrl && hostOf(event.url) !== this.iconHost) this.useIcon(null, '');
      this.url = event.url;
      if (this.committed) {
        this.committed = false;
        this.restoring = null;
        const newTab = isNewTabPage(event.url);
        if (newTab !== this.newTab) {
          this.newTab = newTab;
          tabsChanged(this);
        }
      }
      this.canGoBack = event.canGoBack;
      this.canGoForward = event.canGoForward;
      this.loading = event.loading;
      if (event.history) this.history = event.history;
      // Without a title the label is the address, also a pending one; the view's pending address
      // has already changed when the event comes
      if (this.label !== this.shownLabel) this.updateTitle();
      else if (moved) tabsChanged(this);
      if (this.isActive) updateStar(this.url);
      this.followSiteZoom();
      persistSession();
      this.changed();
      if (this.isActive) syncHostHistory();
    });
    // The scroll position of the current entry, for a discarded tab and the session
    this.on('history', (event) => {
      this.history = event.history;
      persistSession();
    });
    this.on('title', (event) => {
      this.title = event.title;
      this.updateTitle();
      // Only for the entry of the address the title belongs to
      if (!event.url || event.url === this.url) recordVisit(this.url, event.title);
      persistSession();
    });
    this.on('progress', (event) => {
      if (this.isActive) setProgress(event.value);
    });
    this.on('zoom', (event) => {
      this.zoom = event.zoom;
      this.changed();
      if (!this.zoomHost) return;
      // Like Chrome the zoom of a site applies to all its tabs
      rememberSiteZoom(this.zoomHost, event.zoom);
      for (const tab of list)
        if (tab.zoomHost === this.zoomHost && tab.view.zoom !== event.zoom)
          tab.view.setZoom(event.zoom);
    });
    this.on('commit', (event) => {
      this.errorPage = event.errorPage;
      this.pageIcon = undefined;
      this.committed = true;
      if (this.isActive) updateSecurity(this);
      // A new document: dialogs allowed again, no user activation yet
      this.dialogsBlocked = false;
      this.updateDialogMarker();
      this.blockedPopups = [];
      if (this.isActive) updatePopupsButton(this);
      this.userActivated = false;
      updateHostBeforeUnload();
      endFind(view);
    });
    this.on('load', () => this.loadEnded());
    // Like Chrome the engine's error page is the only message: the network layer's text would
    // repeat it in words that mean nothing to users
    this.on('error', () => this.loadEnded());
    this.on('icon', (event) => {
      this.useIcon(event.blob && URL.createObjectURL(event.blob), hostOf(this.url));
      this.pageIcon = event.blob;
      rememberIcon(this.url, event.blob);
    });
    this.on('media-state', () => this.updateAudio());
    this.on('capture-state', (event) => {
      this.capturing = event.active;
      this.part('.recording').hidden = !event.active;
    });
    this.on('picture-in-picture', (event) => {
      this.pictureInPicture = event.active;
    });
    this.on('beforeunload-state', (event) => {
      this.hasBeforeUnload = event.hasListener;
      updateHostBeforeUnload();
    });
    this.on('user-activation', () => {
      this.userActivated = true;
      updateHostBeforeUnload();
    });
    this.on('popup-blocked', (event) => addBlockedPopup(this, event));
    // Ctrl/Cmd click or middle click on a link: a new tab in the background, with Shift in front.
    // The demo has no windows, so Shift alone (a new window in Chrome) opens a tab in front too.
    this.on('open-tab', (event) => {
      if (event.disposition === 'background') openBackgroundTab(event.url, this);
      else openLinkTab(event.url, this);
    });
    // mailto:, tel:, app links: the host browser hands them to the system (with its question). Never
    // a navigation of the demo itself: a web mailer or an error page would take its place (#808)
    this.on('external-url', (event) => {
      window.open(event.url, '_blank', 'noopener');
      setStatus(`Opened externally: ${event.url}`);
    });
    // Files of an upload, drop or paste the page did not get
    this.on('files-skipped', (event) => {
      if (this.isActive) setStatus(skippedText(event.files));
    });
    // window.focus() or a click on a notification
    this.on('focus-request', () => {
      window.focus();
      activate(this);
    });
    this.on('find', (event) => showFindCount(view, event));
    this.on('context-menu', (info) => {
      const items = defaultMenuItems(view, info, {
        openTab: (url) => openMenuTab(url, this),
        // Like Chrome the search opens in a new tab in front, next to this one
        search: { engine: searchEngine().name, open: (text) => openLinkTab(searchURL(text), this) },
        print: () => printTab(this),
      });
      showContextMenu(view, info, [...items, ...slotMenuItems(ui, view, info)]);
    });
    this.on('print', (event) => {
      if (this.isActive) showPreview(event.pdf, event.title);
    });
    if (!debug)
      this.on('console', (event) => {
        // The prefix first: the message is text, not a format string of the host console
        console[event.level](
          `[page ${view.id}]`,
          event.message,
          ...(event.source ? [`(${event.source}:${event.line})`] : []),
        );
      });
    this.on('close', () => removeTab(this));
  }

  /**
   * Zoom per site like Chrome: a document of another host gets the zoom remembered for it. The
   * new document commits before, so its first layout may still use the zoom of the last one.
   */
  private followSiteZoom(): void {
    const host = zoomHost(this.url);
    if (host === this.zoomHost) return;
    this.zoomHost = host;
    const zoom = siteZoom(host);
    if (zoom !== this.view.zoom) this.view.setZoom(zoom);
  }

  /** The page finished loading or its navigation failed: the notice waiting for it shows. */
  private loadEnded(): void {
    this.loading = false;
    if (this.isActive) setStatus(this.notice ?? '');
    this.notice = null;
    this.changed();
  }

  /** Toolbar update after a change of the active tab. */
  private changed(): void {
    if (this.isActive) updateToolbar(this);
  }

  /**
   * What the address bar shows: the address a load from the browser goes to until its page
   * commits (a slow server, a sign in prompt), else the address of the page.
   */
  get address(): string {
    return this.view.pendingURL || this.url;
  }

  /** The title the tab shows: the page's, else its address as shown, 'New tab' when blank. */
  get label(): string {
    return this.title || (isBlank(this.address) ? 'New tab' : displayURL(this.address));
  }

  updateTitle(): void {
    this.shownLabel = this.label;
    this.part('.title').textContent = this.shownLabel;
    this.part('[role=tab]').setAttribute('aria-label', this.shownLabel);
    this.part('.close').setAttribute('aria-label', `Close ${this.shownLabel}`);
    this.element.title = this.title;
    if (this.isActive) document.title = `${this.label} - browser-lite`;
    tabsChanged(this);
  }

  /** Marker at the tab: dialogs blocked or skipped in the background. */
  updateDialogMarker(): void {
    this.part('.dialog-blocked').hidden = !this.dialogsBlocked && !this.dialogSuppressed;
  }

  /** Mutes the tab, or turns its sound on again. */
  toggleMuted(): void {
    this.view.setMuted(!this.view.muted);
    this.updateAudio();
  }

  /** Speaker like Chrome: shows sound, a click mutes the tab. */
  updateAudio(): void {
    const button = this.part<HTMLButtonElement>('.audio');
    const { audible, muted } = this.view;
    button.hidden = !audible && !muted;
    setIcon(button, muted ? 'speaker-off' : 'speaker-on');
    button.title = muted ? 'Unmute this tab' : 'Mute this tab';
    button.setAttribute('aria-label', button.title);
    button.classList.toggle('muted', muted);
  }

  /** Shows `src` as the icon of the page on `host`; an object URL now belongs to the tab. */
  private useIcon(src: string | null, host: string): void {
    this.releaseIcon();
    this.iconUrl = src;
    this.iconHost = host;
    this.showIcon();
  }

  private releaseIcon(): void {
    if (this.iconUrl?.startsWith('blob:')) URL.revokeObjectURL(this.iconUrl);
  }

  /** @internal Like Chrome a tab that has not loaded yet shows the remembered icon of its site. */
  showRememberedIcon(): void {
    const src = rememberedIcon(this.url);
    if (src) this.useIcon(src, hostOf(this.url));
  }

  /** @internal Takes over the icon of the tab this one replaces. */
  takeIcon(from: Tab): void {
    if (!from.iconUrl) return;
    this.useIcon(from.iconUrl, from.iconHost);
    from.iconUrl = null;
  }

  /**
   * Like Chrome a page without an icon, or with one that does not decode, shows a globe, so a
   * narrow tab that has given up its title stays recognisable.
   */
  private showIcon(): void {
    const slot = this.part('.icon');
    if (this.iconUrl) {
      const img = element('img', { className: 'favicon', alt: '', src: this.iconUrl });
      img.onerror = () => img.replaceWith(defaultFavicon());
      slot.replaceChildren(img);
    } else slot.replaceChildren(defaultFavicon());
    tabsChanged(this);
  }

  /** @internal Shows or hides the view and the bubble of the link under the mouse. */
  show(visible: boolean): void {
    this.view.setVisible(visible);
    this.element.classList.toggle('active', visible);
    const selector = this.part('[role=tab]');
    selector.setAttribute('aria-selected', String(visible));
    selector.tabIndex = visible ? 0 : -1;
    this.hideLinkStatus?.();
    this.hideLinkStatus = visible ? linkStatus(this.view) : null;
  }

  /** @internal After the view closed. */
  dispose(): void {
    this.hideLinkStatus?.();
    this.hideLinkStatus = null;
    this.releaseIcon();
    unwatchStripTab(this.element);
    this.element.remove();
  }
}

/** The active tab, null before the first one. */
export const activeTab = (): Tab | null => active;

/** All tabs in the order of the tab strip. */
export const allTabs = (): readonly Tab[] => list;

/** The tab of a view, undefined for views without a tab. */
export const tabOf = (view: View): Tab | undefined => list.find((tab) => tab.view === view);

/** Calls listener for every new tab (also restored and discarded ones). */
export function onTabCreated(listener: (tab: Tab) => void): void {
  created.add(listener);
}

/**
 * Calls listener after a tab was added, removed, moved or activated, or its title or icon
 * changed. Gives the affected tab for a content change, including activation.
 */
export function onTabsChange(listener: (changed?: Tab) => void): void {
  changeListeners.add(listener);
}

function tabsChanged(changed?: Tab): void {
  // The tablist owns just the tabs. Their close and audio buttons are separate controls.
  if (!changed) {
    const selectors = byId('tab-selectors');
    selectors.hidden = !list.length;
    selectors.setAttribute('aria-owns', list.map((tab) => `tab-${tab.view.id}`).join(' '));
  }
  for (const listener of changeListeners) listener(changed);
}

/** Keyboard into the page of the active tab, or into its dialog while the page waits for one. */
export function focusPage(): void {
  if (!active || focusPrompt(active.view)) return;
  if (!active.newTab) {
    active.view.focus();
    return;
  }
  // The new tab page: the address bar like Chrome, on a phone no keyboard until a tap
  const address = byId<HTMLInputElement>('address');
  if (compactLayout()) address.blur();
  else {
    address.focus();
    address.select();
  }
}

/** The number of pinned tabs: they come first in the strip. */
function pinnedCount(): number {
  const index = list.findIndex((tab) => !tab.pinned);
  return index < 0 ? list.length : index;
}

/**
 * The first and last index tab may take in the strip: like Chrome a pinned tab stays among the
 * pinned ones at the left, any other tab right of them.
 */
function section(tab: Tab): [number, number] {
  const pinned = pinnedCount() - (tab.pinned && list.includes(tab) ? 1 : 0);
  const others = list.filter((other) => other !== tab).length;
  return tab.pinned ? [0, pinned] : [pinned, others];
}

/** Puts tab, which is not in the list, at index, kept within its section. */
function insert(tab: Tab, index: number): void {
  const [first, last] = section(tab);
  const at = Math.max(first, Math.min(index, last));
  list.splice(at, 0, tab);
  const next = list[at + 1];
  if (next) next.element.before(tab.element);
  else byId('tab-list').append(tab.element);
}

function add(tab: Tab, before?: Tab): Tab {
  const index = before ? list.indexOf(before) : -1;
  insert(tab, index >= 0 ? index : list.length);
  watchStripTab(tab.element);
  for (const listener of created) listener(tab);
  tabsChanged();
  return tab;
}

/**
 * Like Chrome, a tab opened from a link of opener goes right after it; in the background after
 * the last tab opener opened before, so they keep the order of the clicks. Returns the tab to
 * insert before, undefined for the end of the strip.
 */
function linkTabPlace(opener: Tab | null, foreground: boolean): Tab | undefined {
  const at = opener ? list.indexOf(opener) : -1;
  if (at < 0) return undefined;
  const opened = foreground ? -1 : list.findLastIndex((tab) => tab.openedBy === opener);
  return list[Math.max(at, opened) + 1];
}

function createView(visible: boolean, url?: string, linkSource?: View) {
  const browser = runtime.browser;
  if (!browser || !engineRunning()) return null;
  return browser.createView({
    container: pages(),
    visible,
    zoom: startSettings().zoom,
    ...(url ? { url } : {}),
    ...(linkSource ? { linkSource } : {}),
  });
}

/**
 * A new tab in the foreground with url (empty: a blank tab, NEW_TAB_URL: the new tab page), before
 * the tab `before`, else at the end of the strip, pinned when `pinned` (Duplicate). While no
 * engine runs it opens once it runs (null now).
 */
export function openTab(url: string, before?: Tab, pinned = false): Tab | null {
  if (!engineRunning()) {
    if (url) openOnStart(url);
    return null;
  }
  const view = createView(true, url);
  if (!view) return null;
  const tab = new Tab(view, { url, pinned });
  tab.opener = active;
  activate(add(tab, before));
  return tab;
}

/**
 * A new tab in front: the home page of the settings, else the new tab page; at the end of the
 * strip, or right after `after` (New tab to the right of the tab menu).
 */
export function openNewTab(after?: Tab): Tab | null {
  return openTab(settings().homePage || NEW_TAB_URL, after && list[list.indexOf(after) + 1]);
}

/** Chrome's Alt+Home: the home page of the settings in the active tab, else the new tab page. */
export function goHome(): void {
  if (active) loadInTab(active, settings().homePage || NEW_TAB_URL);
}

/** Link or bookmark: in the active tab or a new one (empty url: a new tab). */
export function openURL(url: string, inNewTab: boolean): void {
  if (inNewTab || !active) {
    if (url) openTab(url);
    else openNewTab();
    return;
  }
  loadInTab(active, url);
}

/**
 * Loads url in tab (from the address bar, the new tab page or a panel) and focuses the page; a new
 * tab page stays until the document commits. While no engine runs (after a crash) url opens in a
 * new tab once it runs, so the page that crashed does not load again.
 */
export function loadInTab(tab: Tab, url: string): void {
  if (!engineRunning()) {
    openOnStart(url);
    return;
  }
  // Like Chrome after a typed address: the next tabs from links go next to their opener again
  for (const other of list) other.openedBy = null;
  tab.view.load(url);
  // The address shows right away (pending until the page commits)
  tab.updateTitle();
  if (!tab.isActive) return;
  updateToolbar(tab);
  if (!focusPrompt(tab.view)) tab.view.focus();
}

/**
 * A new tab in the background from a link of opener (Ctrl click, the context menu), placed after
 * it; opener is its parent.
 */
function openBackgroundTab(url: string, opener: Tab): Tab | null {
  const view = createView(false, url, opener.view);
  if (!view) return null;
  const tab = new Tab(view, { url });
  tab.openedBy = opener;
  tab.parent = opener;
  add(tab, linkTabPlace(opener, false));
  persistSession();
  return tab;
}

/**
 * A new tab in front opened from opener (Shift click on a link, view source), directly after it;
 * empty url: a blank tab.
 */
function openLinkTab(url: string, opener: Tab): Tab | null {
  const view = createView(true, url, opener.view);
  if (!view) return null;
  const tab = new Tab(view, { url });
  tab.opener = active;
  tab.openedBy = opener;
  tab.parent = opener;
  activate(add(tab, linkTabPlace(opener, true)));
  return tab;
}

/**
 * Open link or image in new tab of the context menu: in the background like Chrome. The phone
 * layout shows no tab strip, so like Chrome on Android a message offers to switch to it.
 */
function openMenuTab(url: string, opener: Tab): void {
  const tab = openBackgroundTab(url, opener);
  if (tab && compactLayout())
    showSnackbar('Opened in a new tab', { label: 'Switch', run: () => activate(tab) });
}

/** Tab of the session that loads only on the first click; `before` keeps its place. */
export function restoredTab(entry: Omit<SessionEntry, 'active'>, before?: Tab): Tab | null {
  const view = createView(false);
  if (!view) return null;
  const tab = new Tab(view, {
    url: entry.url,
    title: entry.title,
    history: entry.history ?? null,
    pinned: entry.pinned ?? false,
  });
  tab.pending = {
    url: entry.url,
    history: entry.history?.entries?.length ? entry.history : null,
  };
  tab.showRememberedIcon();
  return add(tab, before);
}

const skipReasons: Record<SkippedFile['reason'], string> = {
  'too-large': 'larger than 512 MB',
  unreadable: 'could not be read',
};

function skippedText(files: SkippedFile[]): string {
  const [first] = files;
  if (files.length === 1 && first)
    return `Not uploaded: ${first.name} (${skipReasons[first.reason]})`;
  return `${files.length} files not uploaded: ${files.map((file) => `${file.name} (${skipReasons[file.reason]})`).join(', ')}`;
}

/**
 * A view the engine opened (window.open, target=_blank) becomes the active tab, right after the
 * tab of opener (without one the active tab).
 */
export function adoptView(view: View, opener: View | null): void {
  view.attach(pages());
  if (view.zoom !== startSettings().zoom) view.setZoom(startSettings().zoom);
  const tab = new Tab(view, {});
  tab.opener = active;
  tab.openedBy = (opener && tabOf(opener)) ?? active;
  tab.parent = tab.openedBy;
  activate(add(tab, linkTabPlace(tab.openedBy, true)));
}

/**
 * A download started in view. Like Chrome and Firefox a tab that never showed a page and whose
 * navigation became the download (a link with target=_blank, a popup, a Ctrl click) does not stay
 * as an empty tab: it closes, and the tab it came from is in front again. The only tab shows the
 * new tab page instead; a new tab page stays as it is.
 */
export function downloadStarted(view: View | null): void {
  const tab = view && tabOf(view);
  if (!tab || tab.newTab || tab.closing) return;
  // The initial about:blank of a popup is no page of its own
  if (tab.view.history?.entries.some((entry) => !isBlank(entry.url))) return;
  if (list.length > 1) {
    tab.closedByBrowser = true;
    void tab.view.close({ force: true });
    return;
  }
  // The navigation event that ends the load follows and empties the address bar
  tab.newTab = true;
  tab.updateTitle();
}

export function activate(tab: Tab): void {
  if (tab.view.closed) return;
  if (active === tab) {
    showActiveInStrip(tab.element);
    return;
  }
  // The first tab of a start: what the user types into the address bar since then goes on there
  const address = byId('address');
  const typing = !active && document.activeElement === address;
  const now = Date.now();
  tab.lastActive = now;
  if (active) {
    active.lastActive = now;
    active.opener = null;
    leaveAddress(active);
    active.show(false);
  }
  active = tab;
  tab.dialogSuppressed = false;
  tab.updateDialogMarker();
  updateStar(tab.url);
  loadPending(tab);
  persistSession();
  tab.show(true);
  showActiveInStrip(tab.element);
  showPromptsOf(tab.view);
  showFindOf(tab.view);
  // The address bar shows the address of this tab, or the edit it kept
  if (!typing && document.activeElement === address) address.blur();
  updateToolbar(tab);
  syncHostHistory();
  tab.updateTitle();
  if (!enterAddress(tab) && !typing) focusPage();
}

/** A restored or discarded tab loads its page, with back/forward like before. */
function loadPending(tab: Tab): void {
  if (!tab.pending) return;
  const { url, history } = tab.pending;
  tab.restoring = tab.pending;
  tab.pending = null;
  if (history) tab.view.restoreHistory(history);
  else tab.view.load(url);
}

/**
 * Reloads the page of tab; one that has not loaded yet loads it, also in the background. After a
 * crash the engine starts again, which loads the tab in front again.
 */
export function reloadTab(tab: Tab, bypassCache = false): void {
  if (!engineRunning()) restartAfterCrash();
  else if (tab.pending) loadPending(tab);
  else tab.view.reload({ bypassCache });
}

/**
 * Duplicate of the tab menu like Chrome: a tab with the same page and back/forward (and scroll
 * positions) right after tab, in front, pinned when tab is.
 */
export function duplicateTab(tab: Tab): Tab | null {
  const entry = sessionEntry(tab);
  const next = list[list.indexOf(tab) + 1];
  if (!entry.history) return openTab(tab.url, next, tab.pinned);
  const copy = restoredTab(entry, next);
  if (!copy) return null;
  copy.opener = active;
  activate(copy);
  return copy;
}

/**
 * Closes tabs by the user (Close other tabs, Close tabs to the right) and keeps `keep`, which
 * becomes active when the active tab is among them, like Chrome.
 */
export function closeTabs(tabs: readonly Tab[], keep: Tab): void {
  if (active && tabs.includes(active)) activate(keep);
  for (const tab of tabs) void requestClose(tab);
}

/**
 * Moves tab to index of the strip, like dragging it in Chrome: clamped to the ends of its section,
 * so pinned tabs stay at the left and the others right of them.
 */
export function moveTab(tab: Tab, index: number): void {
  const from = list.indexOf(tab);
  if (from < 0) return;
  const [first, last] = section(tab);
  if (Math.max(first, Math.min(index, last)) === from) return;
  list.splice(from, 1);
  insert(tab, index);
  persistSession();
  tabsChanged();
}

/** The tabs tab can be dragged among: the pinned ones for a pinned tab, else the others. */
export function tabsBeside(tab: Tab): readonly Tab[] {
  return list.filter((other) => other.pinned === tab.pinned);
}

/**
 * Pin and Unpin of the tab menu like Chrome: a tab that is pinned goes after the pinned tabs at
 * the left of the strip, one that is unpinned right after them.
 */
export function setPinned(tab: Tab, pinned: boolean): void {
  const from = list.indexOf(tab);
  if (from < 0 || tab.pinned === pinned) return;
  list.splice(from, 1);
  tab.markPinned(pinned);
  insert(tab, pinnedCount());
  if (tab.isActive) showActiveInStrip(tab.element);
  persistSession();
  tabsChanged();
}

/** Next (offset 1) or previous (-1) tab, wrapping around. */
export function switchTab(offset: number): void {
  if (list.length < 2 || !active) return;
  const index = list.indexOf(active);
  const next = list[(index + offset + list.length) % list.length];
  if (next) activate(next);
}

/**
 * Closing by the user: a page with a beforeunload listener may ask first. Like Chrome the tab
 * comes to the front only when a question can come (WebCore asks only after a user action);
 * afterwards the tab before becomes active again. Resolves whether the tab closed.
 */
export function requestClose(tab: Tab): Promise<boolean> {
  if (tab.closing) return tab.view.close();
  if (tab.hasBeforeUnload) {
    tab.closing = true;
    tab.closeReturn = active !== tab ? active : null;
    if (tab.userActivated) activate(tab);
  }
  return tab.view.close().then((closed) => {
    tab.closing = false;
    tab.closeReturn = null;
    return closed;
  });
}

/** Whether the back of tab closes it and returns to the tab whose link opened it. */
export function backClosesTab(tab: Tab): boolean {
  return !tab.canGoBack && !tab.closing && !!tab.parent && list.includes(tab.parent);
}

/**
 * The host back on tab without a back entry, like Chrome on Android: a tab a link opened in front
 * closes, and the tab with the link is in front again. A page that may ask before it is left
 * stays in front for the question.
 */
export function closeToParent(tab: Tab): void {
  const parent = tab.parent;
  if (!parent || !backClosesTab(tab)) return;
  if (tab.isActive && tab.hasBeforeUnload && tab.userActivated) tab.opener = parent;
  else activate(parent);
  void requestClose(tab);
}

// The view closed (by the user, window.close() or a discard)
function removeTab(tab: Tab): void {
  const index = list.indexOf(tab);
  if (index < 0) return;
  list.splice(index, 1);
  for (const other of list) {
    if (other.openedBy === tab) other.openedBy = null;
    if (other.parent === tab) other.parent = null;
  }
  tab.dispose();
  tabsChanged();
  if (runtime.stopped) return;
  const entry = sessionEntry(tab);
  if (!tab.closedByBrowser && !isInternal(entry.url)) rememberClosed({ entry, index });
  setTimeout(persistSession);
  updateHostBeforeUnload();
  if (active !== tab) {
    // The tab in front may have lost its parent, and with it the host back
    syncHostHistory();
    return;
  }
  leaveAddress(tab);
  active = null;
  // Like Chrome and Firefox: back to the tab it came from, else the right neighbour, else the left
  const next =
    [tab.closeReturn, tab.opener].find((back) => back && list.includes(back)) ??
    list[index] ??
    list[index - 1];
  if (next) activate(next);
  else openNewTab();
}

/**
 * Ctrl+Shift+T like Chrome: the tab closed last comes back in front at its place, with back and
 * forward. Nothing happens when no closed tab is left.
 */
export function reopenClosedTab(): void {
  const closed = takeClosed();
  if (!closed) return;
  const tab = restoredTab(closed.entry, list[closed.index]);
  if (tab) activate(tab);
}

// A background tab whose page takes memory: not one that loads on the next click, not an empty
// new tab
function holdsPage(tab: Tab): boolean {
  return tab !== active && !tab.pending && !tab.newTab;
}

/** Whether closing a background tab frees memory: one of them holds a page. */
export function backgroundPageLoaded(): boolean {
  return list.some(holdsPage);
}

/**
 * Like Chrome with little memory: all tabs share the memory of the engine. On 'memory-pressure'
 * the background tab unused for the longest time becomes one that loads on the next click.
 * Tabs with sound or camera/microphone stay; tabs with a picture-in-picture window or input
 * the page would ask about when leaving come last. Returns the new tab, null when none fits.
 */
export function discardForMemory(): Tab | null {
  const candidates = list.filter(
    (tab) =>
      holdsPage(tab) &&
      !tab.view.audible &&
      !tab.capturing &&
      /^(https?|file):/.test(tab.url || ''),
  );
  const kept = (tab: Tab) =>
    tab.pictureInPicture || (tab.hasBeforeUnload && tab.userActivated) ? 1 : 0;
  candidates.sort((a, b) => kept(a) - kept(b) || a.lastActive - b.lastActive);
  const tab = candidates[0];
  if (!tab) return null;
  const fresh = restoredTab(
    { url: tab.url, title: tab.title, history: tab.history ?? undefined, pinned: tab.pinned },
    tab,
  );
  if (!fresh) return null;
  fresh.lastActive = tab.lastActive;
  fresh.openedBy = tab.openedBy;
  fresh.parent = tab.parent;
  for (const other of list) {
    if (other.openedBy === tab) other.openedBy = fresh;
    if (other.parent === tab) other.parent = fresh;
  }
  fresh.takeIcon(tab);
  tab.closedByBrowser = true;
  void tab.view.close({ force: true });
  return fresh;
}

/** Saves the session, but not after a crash: the last good state stays for the restart. */
export function persistSession(): void {
  if (runtime.stopped || runtime.browser?.state !== 'ready') return;
  if (saveSession(list, active)) leaveStartUrl();
}

/**
 * The host asks when closing or reloading the demo only while a tab has a beforeunload listener
 * and a user action in its document; the handler of the page cannot be asked from here.
 */
function updateHostBeforeUnload(): void {
  const ask = list.some((tab) => tab.hasBeforeUnload && tab.userActivated);
  window.onbeforeunload = ask
    ? (e) => {
        if (runtime.browser?.state === 'ready' && !uiReloading()) e.preventDefault();
      }
    : null;
}

/** Builds the PDF of the tab; the preview follows with the 'print' event. */
export function printTab(tab: Tab | null): void {
  if (!tab) return;
  printing();
  tab.view.print();
}

/** The engine crashed: no tab loads any more, so Reload shows instead of Stop. */
export function engineCrashed(): void {
  for (const tab of list) tab.loading = false;
  setProgress(1);
  if (active) updateToolbar(active);
}

/** Removes all tabs from the strip (the views are gone with their browser). */
export function clearTabs(): void {
  for (const tab of list.splice(0)) tab.dispose();
  active = null;
  tabsChanged();
  syncHostHistory();
  window.onbeforeunload = null;
}
