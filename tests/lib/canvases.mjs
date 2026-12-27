// The canvases an engine paints in its workers.
import { inNewWorkers, inWorkers } from './workers.mjs';

/**
 * Watches the workers of page for canvases that show frames. Returns a function that tells how many
 * of them still hold pixels (one of 1x1 pixels is let go of), also those out of the document.
 */
export async function trackWorkerCanvases(page) {
  await inNewWorkers(page, () => {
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
  });
  return async () => {
    const held = await inWorkers(
      page,
      () =>
        [...(globalThis.blTestCanvases ?? [])].filter((c) => c.width > 1 || c.height > 1).length,
    );
    return held.reduce((sum, n) => sum + n, 0);
  };
}

/** The canvases of the views in the document of the host page. */
export const viewCanvases = (page) =>
  page.evaluate(
    () => document.querySelectorAll('canvas[data-bl-view], [data-bl-tiles] canvas').length,
  );
