// The canvases an engine paints in its workers.

/**
 * Watches the workers of page for canvases that show frames. Returns a function that tells how many
 * of them still hold pixels (one of 1x1 pixels is let go of), also those out of the document.
 */
export function trackWorkerCanvases(page) {
  page.on('worker', (worker) => {
    worker
      .evaluate(() => {
        const canvases = new Set();
        globalThis.blTestCanvases = canvases;
        // Frames come as a bitmap, in WebKit those of tiles and host layers are drawn
        for (const [context, method] of [
          [globalThis.ImageBitmapRenderingContext, 'transferFromImageBitmap'],
          [globalThis.OffscreenCanvasRenderingContext2D, 'drawImage'],
        ]) {
          if (!context) continue;
          const show = context.prototype[method];
          context.prototype[method] = function (...args) {
            canvases.add(this.canvas);
            return show.apply(this, args);
          };
        }
      })
      .catch(() => {});
  });
  // Workers that wait in a thread of the engine never answer
  const held = (worker) =>
    Promise.race([
      worker
        .evaluate(
          () =>
            [...(globalThis.blTestCanvases ?? [])].filter((c) => c.width > 1 || c.height > 1)
              .length,
        )
        .catch(() => 0),
      new Promise((resolve) => setTimeout(resolve, 2000, 0)),
    ]);
  return async () => (await Promise.all(page.workers().map(held))).reduce((sum, n) => sum + n, 0);
}

/** The canvases of the views in the document of the host page. */
export const viewCanvases = (page) =>
  page.evaluate(
    () => document.querySelectorAll('canvas[data-bl-view], [data-bl-tiles] canvas').length,
  );
