// Browsers load these themselves: an error page would take the place of the demo
const LOADED_BY_BROWSERS = /^(wss?|jar|chrome-untrusted):/i;

/**
 * Hands the address of another app (mailto:, tel:, app links) to the host browser, which asks or
 * starts the app: a navigation of the demo that every browser ends without leaving the page. A new
 * window for it stays open and empty in Firefox and Safari, and a frame needs `frame-src` for every
 * scheme in the Content Security Policy. False for an address no app can take.
 */
export function openExternal(url: string): boolean {
  if (LOADED_BY_BROWSERS.test(url)) return false;
  // Chrome and Firefox send beforeunload for it, but no tab closes: nothing to ask
  const ask = window.onbeforeunload;
  window.onbeforeunload = null;
  location.href = url;
  window.onbeforeunload = ask;
  return true;
}
