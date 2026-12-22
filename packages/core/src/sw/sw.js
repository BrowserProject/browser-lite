// @ts-check
// Standalone service worker for @browser-lite/core: its media, download and cache parts and
// nothing else. Use it when the site has no service worker of its own; otherwise load the parts
// there (docs/embedding.md).

importScripts('media-sw.js', 'download-sw.js', 'cache-sw.js');

{
  const sw = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self));
  sw.addEventListener('install', () => sw.skipWaiting());
  // Claims the pages without holding up the activation: until then their requests wait, also the
  // script of a new engine worker, which is a client claim() waits for (Firefox ended that after
  // about 60 s, and the worker did not load)
  sw.addEventListener('activate', () => {
    sw.clients.claim().catch(() => {});
  });
}
