import {
  type Browser,
  BrowserLiteError,
  type BrowserOptions,
  checkSupport,
  createBrowser,
  defaultServices,
  webrtc,
} from '@browser-lite/core';
import { type WispErrorEvent, WispTransport } from '@browser-lite/transport-wisp';
import {
  colorPicker,
  dataListPopup,
  dateTimePicker,
  fileChooser,
  loginPrompt,
  permissionPrompt,
  renderToolbar,
  selectPopup,
} from '@browser-lite/ui';
import { askForAccessCode } from './access.js';
import { addressToLoad } from './address-bar.js';
import { hideBarWhileScrolling } from './bar-hiding.js';
import { initBlockedPopups } from './blocked-popups.js';
import { initBookmarkBubble } from './bookmark-bubble.js';
import { onBookmarksChange } from './bookmarks.js';
import { dialogHandler } from './dialogs.js';
import { addDownload } from './downloads.js';
import { hideMessage, showMessage, showStarting, showStartProgress } from './engine-message.js';
import {
  openOnStart,
  restartAfterCrash,
  setCrashRestart,
  takeOpenOnStart,
} from './engine-state.js';
import { builtInExtensions, extensions, ui } from './extensions.js';
import { initFindBar, openFind } from './find-bar.js';
import { installFocusOrder } from './focus-order.js';
import { onHistoryRemove, readHistory } from './history.js';
import { initHistoryMenu } from './history-menu.js';
import { followHostHistory } from './host-history.js';
import { renderIcons } from './icons.js';
import { initNewTabPage } from './new-tab-page.js';
import { keepPageSizeWhileEditing } from './page-size.js';
import { debug, engineOptions, relayUrl, startUrl, tokenFor } from './params.js';
import { profilePermissions } from './permissions.js';
import { onPreviewClosed } from './print-preview.js';
import { followShownView } from './prompts.js';
import {
  addressWithoutUrl,
  markRestart,
  markTabsOpened,
  reloadForEngine,
  reloadUI,
  takeRestart,
  watchUnexpectedEnd,
} from './reload.js';
import { profile, runtime } from './runtime.js';
import { sessionToRestore } from './session.js';
import {
  needsNewEngine,
  type StartSettings,
  saveSettings,
  settings,
  updateStartSettings,
} from './settings.js';
import { openSettings } from './settings-page.js';
import { shortcutTitle } from './shortcut-labels.js';
import { installShortcuts } from './shortcuts.js';
import { initSidePanel, panelOpen, togglePanel } from './side-panel.js';
import { initTabDrag } from './tab-drag.js';
import { initTabDrop } from './tab-drop.js';
import { initTabMenu } from './tab-menu.js';
import { initTabOverview } from './tab-overview.js';
import { initTabStripWheel } from './tab-strip.js';
import {
  activate,
  activeTab,
  adoptView,
  backClosesTab,
  backgroundPageLoaded,
  clearTabs,
  closeToParent,
  discardForMemory,
  downloadStarted,
  engineCrashed,
  focusPage,
  openNewTab,
  openTab,
  openURL,
  persistSession,
  printTab,
  reloadTab,
  restoredTab,
  type Tab,
} from './tabs.js';
import { installTestHooks, type TestState, withTestOptions } from './test-hooks.js';
import { setStatus, updateStar } from './toolbar.js';
import { byId, storage } from './util.js';
import { fitVisualViewport } from './visual-viewport.js';
import { changeZoom } from './zoom.js';

/** Folder of the engine, relative to the page: one per release (tools/package-demo.sh). */
const ENGINE_BASE = import.meta.env.VITE_ENGINE_BASE || 'engine/';
const DEFAULT_URL = 'https://example.com/';
// A crash this soon after the last one restarts with tabs that load only when clicked
// (otherwise the same page crashes again)
const REPEAT_WINDOW = 60000;
const CRASH_KEY = 'bl-crash-time';
const SAFE_START_KEY = 'bl-safe-start';
// Memory critical and no background tab left to discard, but loaded ones that stay (sound,
// camera); without them closing tabs frees nothing (discarded tabs hold no page)
const MEMORY_FULL = 'Memory is almost full: close tabs, or the browser may crash and restart';
const MEMORY_FULL_PAGE =
  'Memory is almost full: this page uses most of it, the browser may crash and restart';

// The server answers but opens no WebSocket. The page cannot read why: its limit per address
// (many windows, or many people behind one), an address it does not allow, or no relay there
const REFUSED =
  'The server accepts no connection to the relay. Too many open windows can be a reason. Trying again…';

const testState: TestState = { transport: null, options: null };
/** Relay connection of the running browser: a restart closes it and opens a new one. */
let transport: WispTransport | null = null;

/** Status line text, also after the next load of the active tab. */
function showNotice(text: string): void {
  const tab = activeTab();
  if (tab) tab.notice = text;
  setStatus(text);
}

/** `openProfile`: download the profile into the storage directory before the engine starts. */
function browserOptions(
  start: StartSettings,
  transport: WispTransport,
  openProfile: boolean,
): BrowserOptions {
  const options: BrowserOptions = {
    engineUrl: new URL(ENGINE_BASE, location.href),
    transport,
    storage: openProfile ? { beforeStart: profile.beforeStart } : {},
    pdfViewer(request) {
      const { port1, port2 } = new MessageChannel();
      request.signal.addEventListener(
        'abort',
        () => {
          port1.close();
          port2.close();
        },
        { once: true },
      );
      request.container.textContent = 'Opening PDF...';
      void import('./pdf/host.js')
        .then(({ mount }) => {
          if (!request.signal.aborted) mount(request, port1, port2);
        })
        .catch(() => {
          if (!request.signal.aborted)
            request.container.textContent = 'Could not load the PDF viewer.';
        });
      return {
        find: (text, options) => port1.postMessage({ type: 'find', text, ...options }),
        print: () => {
          setStatus('');
          port1.postMessage({ type: 'print' });
        },
        zoom: (factor) => port1.postMessage({ type: 'zoom', factor }),
      };
    },
    serviceWorker: { url: new URL('sw.js', location.href) },
    // WebRTC of the pages goes through the host browser (not the relay), like in Chrome
    services: [...defaultServices(), webrtc()],
    handlers: {
      ...selectPopup(),
      ...dataListPopup(),
      ...colorPicker(),
      ...dateTimePicker(),
      ...fileChooser(),
      ...permissionPrompt(),
      ...loginPrompt(),
      ...dialogHandler(),
    },
    permissions: profilePermissions,
    extensions,
    ...start.options,
    engine: engineOptions(),
    onProgress: showStartProgress,
    debug,
  };
  return debug ? withTestOptions(options) : options;
}

/**
 * The tabs at the start: the last session (unless ?url=) or the start page after the pinned tabs
 * of the last session.
 */
function openStartTabs(restarted: boolean): void {
  // A page asked for while no engine ran opens in front of a restored session
  const typed = takeOpenOnStart();
  const url = typed || (restarted || !startUrl ? null : addressToLoad(startUrl));
  const safe = !!storage(SAFE_START_KEY, undefined, true);
  storage(SAFE_START_KEY, null, true);
  // A start page of its own keeps only the pinned tabs, like the settings without restore
  const session = sessionToRestore(!url || !!typed);
  const restored = session.tabs.map((entry) => restoredTab(entry));
  if (!session.whole || !restored.length) {
    openTab(url || DEFAULT_URL);
    return;
  }
  if (safe) {
    if (typed) openTab(typed);
    else openNewTab();
    showNotice('After the restart the tabs load only when clicked');
    return;
  }
  if (typed) {
    openTab(typed);
    return;
  }
  const index = session.tabs.findIndex((entry) => entry.active);
  const tab = restored[Math.max(0, index)];
  if (tab) activate(tab);
  else openTab(DEFAULT_URL);
}

function closeTransport(): void {
  transport?.close();
  transport = null;
}

function showHang(): void {
  showMessage(
    'The page is not responding.',
    ['A script blocks the engine and with it all tabs. Unless you wait, the engine stops it.'],
    [
      [
        'Wait',
        () => {
          hideMessage();
          // The script gets the engine's whole limit again, the question comes again if the
          // engine still does not answer
          runtime.browser?.keepWaiting();
        },
      ],
      ['Restart', () => void restart(true)],
    ],
  );
}

function crashed(reason: string): void {
  runtime.stopped = true;
  const now = Date.now();
  const repeated = now - (Number(storage(CRASH_KEY, undefined, true)) || 0) < REPEAT_WINDOW;
  storage(CRASH_KEY, String(now), true);
  // The reason can carry the whole stack of the engine: only its first line on the card, the
  // rest in the console
  console.error(`Engine crash: ${reason}`);
  const summary = reason.split('\n')[0] ?? '';
  engineCrashed();
  // Reload, a new tab and an address restart like the button (engine-state.ts)
  setCrashRestart(() => void restart(repeated));
  const actions: [string, () => void][] = [];
  if (!repeated) actions.push(['Restore without loading', () => void restart(true)]);
  actions.push(['Restart', restartAfterCrash]);
  showMessage(
    'The engine crashed.',
    [
      repeated
        ? 'It crashed again soon after the last crash: after the restart the tabs load only when clicked.'
        : 'After the restart all tabs are back.',
      summary.length > 160 ? `${summary.slice(0, 160)}…` : summary,
    ],
    actions,
  );
}

/**
 * The host browser ended the last page of this tab (iOS ends the whole page when it runs out of
 * memory, then Safari loads it again): like after an engine crash the start keeps the session,
 * without the tab of `?url=`, and a second end within a minute starts safe.
 */
function pageEndedUnexpectedly(): void {
  const now = Date.now();
  const repeated = now - (Number(storage(CRASH_KEY, undefined, true)) || 0) < REPEAT_WINDOW;
  storage(CRASH_KEY, String(now), true);
  if (repeated) storage(SAFE_START_KEY, '1', true);
  markRestart();
  history.replaceState(history.state, '', addressWithoutUrl());
}

/**
 * One engine runs all tabs: after a crash or hang a new browser starts in this page with the
 * last saved session (safe: the tabs load only when clicked). Reloads the page when the old
 * engine cannot be stopped.
 */
async function restart(safe: boolean): Promise<void> {
  setCrashRestart(null);
  if (safe) storage(SAFE_START_KEY, '1', true);
  markRestart();
  history.replaceState(history.state, '', addressWithoutUrl());
  runtime.stopped = true;
  const browser = runtime.browser;
  runtime.browser = null;
  showMessage('Restarting…');
  await browser?.destroy().catch((error: unknown) => console.warn('destroy:', error));
  closeTransport();
  clearTabs();
  // A page in fullscreen belonged to the old engine
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  await start(true);
}

/**
 * The start failed. Two cases only a reload helps: an engine that could not be stopped, and one
 * that is gone from the server. That one belongs to an older release of the demo, the page of
 * the current one names its own engine. Else the message offers another try.
 */
function startFailed(error: unknown, restarted: boolean, keepSession: boolean): void {
  const code = error instanceof BrowserLiteError ? error.code : null;
  if (code === 'already-running' || (code === 'engine-missing' && reloadForEngine(ENGINE_BASE))) {
    if (keepSession) markRestart();
    reloadUI();
    return;
  }
  console.error(error);
  // Like after a crash the toolbar starts it again too
  setCrashRestart(() => {
    showStarting();
    void start(restarted, keepSession);
  });
  showMessage(
    'The browser engine could not start.',
    [(error as Error).message],
    [['Try again', restartAfterCrash]],
  );
}

/** Creates the browser with its own transport. */
async function launch(settings: StartSettings, openProfile: boolean): Promise<Browser> {
  const token = tokenFor(relayUrl.host);
  transport = new WispTransport({ url: relayUrl, ...(token ? { token } : {}) });
  // A refusal is no lost connection: a missing or old token asks for the access code, any other
  // is named (again with every retry)
  transport.addEventListener('error', (event) => {
    if ((event as WispErrorEvent).reason === 'unauthorized') askForAccessCode();
    else setStatus(REFUSED);
  });
  transport.addEventListener('connectedchange', () => {
    if (byId('status').textContent === REFUSED) setStatus('');
  });
  testState.transport = transport;
  const options = browserOptions(settings, transport, openProfile);
  testState.options = options;
  try {
    return await createBrowser(options);
  } catch (error) {
    closeTransport();
    throw error;
  }
}

/** Applies what changed from `running` to `next` and the engine takes without a new start. */
function applyChanges(browser: Browser, running: StartSettings, next: StartSettings): void {
  const changed = (...keys: (keyof StartSettings['options'])[]) =>
    keys.some((key) => JSON.stringify(running.options[key]) !== JSON.stringify(next.options[key]));
  const { options } = next;
  if (changed('userAgent')) browser.setUserAgent(options.userAgent);
  if (changed('languages')) browser.setLanguages(options.languages);
  if (changed('colorScheme')) browser.setColorScheme(options.colorScheme);
  if (changed('accessibility')) browser.setAccessibility(options.accessibility);
  if (changed('preferences')) browser.setPreferences(options.preferences);
  if (changed('maxPixelRatio')) browser.setMaxPixelRatio(options.maxPixelRatio ?? null);
}

/**
 * Starts the engine and opens the tabs. "Restart now" and the restart after a crash always keep
 * the session, also when the start has to be tried again.
 */
async function start(restarted: boolean, keepSession = takeRestart()): Promise<void> {
  setCrashRestart(null);
  const support = checkSupport();
  if (!support.supported) {
    showMessage('This browser cannot run browser-lite.', [
      `Missing: ${support.missing.join(', ')}`,
    ]);
    return;
  }
  // The prefs of the last start on this device: the profile of the server only arrives in
  // storage.beforeStart, after the options of the engine are fixed
  const cached = updateStartSettings(keepSession);
  // Their scripts reach the first page
  await builtInExtensions;
  let browser: Browser;
  try {
    browser = await launch(cached, true);
    const settings = updateStartSettings(keepSession);
    if (needsNewEngine(cached, settings)) {
      // The profile is already in the storage directory
      await browser.destroy().catch((error: unknown) => console.warn('destroy:', error));
      closeTransport();
      browser = await launch(settings, false);
    } else {
      applyChanges(browser, cached, settings);
    }
  } catch (error) {
    startFailed(error, restarted, keepSession);
    return;
  }
  runtime.browser = browser;
  runtime.stopped = false;
  // :visited of the pages from the history of this device
  browser.addVisitedLinks(readHistory().map((visit) => visit.url));
  profile.attach(browser);
  browser.on('new-view', ({ view, opener }) => adoptView(view, opener));
  browser.on('download', ({ download }) => {
    addDownload(download);
    downloadStarted(download.view);
  });
  // 'moderate' (above the engine's budget) only discards; the notice only when memory is short
  browser.on('memory-pressure', ({ level }) => {
    if (discardForMemory() || level !== 'critical') return;
    showNotice(backgroundPageLoaded() ? MEMORY_FULL : MEMORY_FULL_PAGE);
  });
  // The button of a view turned it on: also on the next start
  browser.on('accessibility', ({ state }) => {
    if (settings().screenReader !== (state === 'on'))
      saveSettings({ screenReader: state === 'on' });
  });
  browser.on('crash', ({ reason }) => crashed(reason));
  browser.on('unresponsive', () => showHang());
  browser.on('responsive', () => {
    if (!runtime.stopped) hideMessage();
  });
  browser.on('warning', ({ code }) => {
    if (code === 'storage-locked')
      showNotice('browser-lite is already open in another tab, nothing is saved here');
  });
  hideMessage();
  openStartTabs(restarted);
  markTabsOpened();
  persistSession();
  if (profile.status === 'local') showNotice(profile.statusText);
}

// A removed page is no longer visited unless the history still has another visit of it
onHistoryRemove(() => {
  const browser = runtime.browser;
  if (!browser) return;
  browser.clearVisitedLinks();
  browser.addVisitedLinks(readHistory().map((visit) => visit.url));
});

// The profile was opened or reset on another device: nothing is saved here any more
profile.on('status', () => {
  if (profile.status !== 'taken' && profile.status !== 'reset') return;
  const notice = byId('profile-notice');
  const text = notice.querySelector('span');
  if (text) text.textContent = profile.statusText;
  notice.querySelector('button')?.addEventListener('click', () => reloadUI(), { once: true });
  notice.hidden = false;
});

initSidePanel({
  openURL,
  download: (url) => activeTab()?.view.download(url),
  find: openFind,
  savePage: () => activeTab()?.view.savePage(),
  print: () => printTab(activeTab()),
  zoom: (direction) => {
    const tab = activeTab();
    if (tab) changeZoom(tab.view, direction);
  },
  openSettings: (section) => openSettings(section),
});
initFindBar({ view: () => activeTab()?.view ?? null, focusPage });
followHostHistory(() => {
  const tab = activeTab();
  return (
    tab && {
      canGoBack: tab.canGoBack || backClosesTab(tab),
      canGoForward: tab.canGoForward,
      back: () => (tab.canGoBack ? tab.view.back() : closeToParent(tab)),
      forward: () => tab.view.forward(),
    }
  );
});
initBlockedPopups((url) => openURL(url, true));
initBookmarkBubble(() => activeTab() ?? null, focusPage);
initTabOverview();
initTabDrag();
initTabStripWheel();
initTabDrop();
initTabMenu();
initHistoryMenu();
initNewTabPage();
followShownView([document.body, byId('pages')]);
onPreviewClosed(focusPage);
onBookmarksChange(() => {
  const tab = activeTab();
  if (tab) updateStar(tab.url);
});
installShortcuts();
installFocusOrder();
fitVisualViewport();
keepPageSizeWhileEditing(byId('pages'), () => !!activeTab()?.view.pendingURL);
hideBarWhileScrolling();
renderIcons();
byId('new-tab').title = shortcutTitle('New tab', 'Ctrl+T');
// Where the chrome ends (side panel and menu start there) and how high it is (the sheets of the
// phone layout sit on its bar at the bottom)
new ResizeObserver(() => {
  const rect = byId('chrome').getBoundingClientRect();
  const root = document.documentElement.style;
  root.setProperty('--chrome-bottom', `${rect.bottom}px`);
  root.setProperty('--chrome-height', `${rect.height}px`);
}).observe(byId('chrome'));
renderToolbar(ui, byId('extension-buttons'), () => activeTab()?.view ?? null);
if (debug) installTestHooks(testState);

/**
 * A toolbar button that acts on the page. Like Chrome a press with the mouse or a finger takes no
 * focus and the page has the keyboard after the action, so Space and the arrow keys scroll it
 * instead of pressing the button again; a button reached with Tab keeps the focus.
 */
function pageButton(id: string, action: (tab: Tab) => void): void {
  const button = byId(id);
  button.addEventListener('mousedown', (e) => {
    if (e.button === 0) e.preventDefault();
  });
  button.addEventListener('click', () => {
    const tab = activeTab();
    if (!tab) return;
    action(tab);
    if (document.activeElement !== button) focusPage();
  });
}

pageButton('back', (tab) => tab.view.back());
pageButton('forward', (tab) => tab.view.forward());
pageButton('reload', (tab) => (tab.loading ? tab.view.stop() : reloadTab(tab)));
byId('new-tab').addEventListener('click', () => openURL('', true));
byId('zoom').addEventListener('click', () => {
  const tab = activeTab();
  if (tab) changeZoom(tab.view, 0);
});
byId('menu-button').addEventListener('click', (e) => {
  togglePanel(panelOpen() ? null : 'menu');
  // Opened with the keyboard: into the menu, the arrow keys move on
  if (e.detail === 0 && panelOpen())
    byId('side-panel').querySelector<HTMLElement>('.panel-menu-item')?.focus();
});

// Back from the back-forward cache: the core ended the engine when the page was hidden
addEventListener('pageshow', (event) => {
  if (event.persisted) void restart(false);
});

const endedUnexpectedly = watchUnexpectedEnd();
if (endedUnexpectedly) {
  // Before the first tabs opened, the saved session still belongs to the preceding page.
  if (endedUnexpectedly === 'starting' && startUrl) openOnStart(addressToLoad(startUrl));
  pageEndedUnexpectedly();
}
void start(!!endedUnexpectedly);
