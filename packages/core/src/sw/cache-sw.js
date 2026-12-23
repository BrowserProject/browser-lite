// @ts-check
// Cache part of a service worker for @browser-lite/core. sw.js loads it. In your own service worker
// importScripts('cache-sw.js') after your own fetch listener: the first listener that answers a
// request wins, so this part only gets what yours leaves alone.
//
// Safari downloads a file again, without a look into its HTTP cache, once a worker with a fetch
// listener leaves the request to it: the whole engine on every start. So this part answers the
// requests for the engine files and for the scripts, styles, fonts and images of the site there,
// from the HTTP cache or the network. Not in other browsers: they use their cache anyway, and
// Chromium's cache of compiled engine code needs its own path.

if (/AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent)) {
  const ENGINE_FILE =
    /\/(engine\.(js|wasm|data|deferred-\d+\.wasm)|lazy\/(fonts|icu|dictionaries)\/.+)$/;
  const CACHED = ['audioworklet', 'font', 'image', 'script', 'style', 'worker'];
  /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self)).addEventListener(
    'fetch',
    (event) => {
      const { url, method, mode, credentials, destination, signal } = event.request;
      const { origin, pathname } = new URL(url);
      if (method !== 'GET' || origin !== location.origin) return;
      // A new request, because one of a page that was reloaded skips the cache too
      if (CACHED.includes(destination) || ENGINE_FILE.test(pathname))
        event.respondWith(fetch(url, { mode, credentials, signal }));
    },
  );
}
