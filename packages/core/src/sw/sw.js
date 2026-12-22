// @ts-check
// Standalone service worker for @browser-lite/core: the media and download parts and nothing
// else. Use it when the site has no service worker of its own; otherwise
// importScripts('media-sw.js', 'download-sw.js') there.

importScripts('media-sw.js', 'download-sw.js');

{
  const sw = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self));
  sw.addEventListener('install', () => sw.skipWaiting());
  // Claims the pages without holding up the activation: until then their requests wait, also the
  // script of a new engine worker, which is a client claim() waits for (Firefox ended that after
  // about 60 s, and the worker did not load)
  sw.addEventListener('activate', () => {
    sw.clients.claim().catch(() => {});
  });
  // Safari takes the site's own files from its HTTP cache only when the worker answers them, like
  // the engine files (media-sw.js). A site with a worker of its own decides that there.
  const CACHED = ['audioworklet', 'font', 'image', 'script', 'style', 'worker'];
  if (/AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent))
    sw.addEventListener('fetch', (event) => {
      const { url, method, mode, credentials, destination, signal } = event.request;
      if (method === 'GET' && CACHED.includes(destination) && url.startsWith(`${location.origin}/`))
        event.respondWith(fetch(url, { mode, credentials, signal }));
    });
}
