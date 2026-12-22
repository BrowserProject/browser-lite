import { startSettings } from './settings.js';
import { storage } from './util.js';

const RESTART_KEY = 'bl-restart';
const RUNNING_KEY = 'bl-running';
const MISSING_ENGINE_KEY = 'bl-missing-engine';
let reloading = false;
let phase: 'starting' | 'running' = 'starting';

/** The tabs of the start are open. */
export function markTabsOpened(): void {
  phase = 'running';
  storage(RUNNING_KEY, phase, true);
}

/**
 * The saved session holds the tabs, also the one of `?url=`: without it in the address a reload of
 * the demo brings all of them back (unless the settings do not restore the session).
 */
export function leaveStartUrl(): void {
  if (phase !== 'running' || !startSettings().restoreSession) return;
  if (new URL(location.href).searchParams.has('url'))
    history.replaceState(history.state, '', addressWithoutUrl());
}

/** True while the demo reloads itself on purpose (no beforeunload question of the host). */
export const uiReloading = (): boolean => reloading;

/** Reloads the demo on purpose (restart, site data deleted). */
export function reloadUI(url?: URL): void {
  reloading = true;
  if (url) location.replace(url);
  else location.reload();
}

/** The address of the demo without `?url=`, so a start restores the session instead. */
export function addressWithoutUrl(): URL {
  const url = new URL(location.href);
  url.searchParams.delete('url');
  url.hash = '';
  return url;
}

/** Marks the next start as a restart: it keeps the session (and its cookies) in any case. */
export function markRestart(): void {
  storage(RESTART_KEY, '1', true);
}

/** Restart with the session, also without "Restore tabs at start". */
export function restartUI(): void {
  markRestart();
  reloadUI(addressWithoutUrl());
}

/** True once after markRestart. */
export function takeRestart(): boolean {
  const restart = !!storage(RESTART_KEY, undefined, true);
  storage(RESTART_KEY, null, true);
  return restart;
}

/**
 * Tracks the phase until the host hides the page. A mark left by the previous page tells
 * whether the host ended it before or after it opened the tabs.
 */
export function watchUnexpectedEnd(): 'starting' | 'running' | null {
  const ended = storage(RUNNING_KEY, undefined, true);
  const running = () => storage(RUNNING_KEY, phase, true);
  running();
  // Firefox drops what pagehide writes to sessionStorage when the next page of the tab runs in
  // another process (always after this cross-origin isolated page): beforeunload clears the mark
  // too, and the next input marks it again when the user stayed on the page
  addEventListener('beforeunload', () => {
    storage(RUNNING_KEY, null, true);
    addEventListener('pointerdown', running, { capture: true, once: true });
    addEventListener('keydown', running, { capture: true, once: true });
  });
  addEventListener('pagehide', () => storage(RUNNING_KEY, null, true));
  addEventListener('pageshow', (event) => {
    if (event.persisted) running();
  });
  return ended === 'starting' || ended === 'running' ? ended : null;
}

/**
 * True once per engine folder the server does not have: a reload may bring the current one.
 * Never when the storage is blocked, the page would reload forever.
 */
export function reloadForEngine(folder: string): boolean {
  if (storage(MISSING_ENGINE_KEY, undefined, true) === folder) return false;
  storage(MISSING_ENGINE_KEY, folder, true);
  return storage(MISSING_ENGINE_KEY, undefined, true) === folder;
}
