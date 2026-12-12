import { BROWSER } from './browser.mjs';
import { waitFor } from './results.mjs';

/**
 * Track host clipboard writes and their outcome. WebKit only allows reads in a click,
 * so there the test decodes the item that was written.
 */
export const trackClipboardImages = (context) =>
  context.addInitScript(() => {
    const write = Clipboard.prototype.write;
    window.blWrites = [];
    Clipboard.prototype.write = function (items) {
      const entry = { state: 'pending', items };
      window.blWrites.push(entry);
      const result = write.call(this, items);
      result.then(
        () => {
          entry.state = 'ok';
        },
        (error) => {
          entry.state = error.name;
        },
      );
      return result;
    };
  });

/** The PNG of a menu command and the outcome of the host write. */
export async function clipboardImage(page) {
  const readImage = () =>
    page.evaluate(async (fromWrite) => {
      try {
        const items = fromWrite
          ? window.blWrites.at(-1)?.state === 'ok'
            ? window.blWrites.at(-1).items
            : []
          : await navigator.clipboard.read();
        const types = items[0]?.types ?? [];
        if (!types.includes('image/png')) return { types };
        const bitmap = await createImageBitmap(await items[0].getType('image/png'));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        const pixel = (x, y) => [...context.getImageData(x, y, 1, 1).data.slice(0, 3)].join(',');
        return {
          types,
          width: bitmap.width,
          height: bitmap.height,
          left: pixel(5, 5),
          right: pixel(35, 25),
        };
      } catch (error) {
        return { error: error.message };
      }
    }, BROWSER === 'webkit');
  let copied = null;
  await waitFor(async () => {
    copied = await readImage();
    return !!copied.width;
  }, 15000);
  const written = await page.evaluate(() => window.blWrites.at(-1)?.state);
  return { image: copied, written };
}
