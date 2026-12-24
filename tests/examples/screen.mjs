// Pixels of element screenshots for the examples suite (the example pages have no test hooks).
import { TIMEOUT } from '../lib/index.mjs';
import { decodePNG } from '../lib/png.mjs';

/** True once the element shows the red square of the test page at (50, 50). */
export async function rendersRed(locator, ms = TIMEOUT) {
  for (
    const end = Date.now() + ms;
    Date.now() < end;
    await new Promise((r) => setTimeout(r, 250))
  ) {
    const [r, g, b] = decodePNG(await locator.screenshot()).pixel(50, 50);
    if (r > 200 && g < 60 && b < 60) return true;
  }
  return false;
}

/** The page with the red square at (0, 0) that both examples load through the relay. */
export const RED_PAGE = `<!doctype html><title>Example page</title>
<style>body { margin: 0 } #red { position: absolute; left: 0; top: 0; width: 100px; height: 100px; background: #ff0000 }</style>
<div id="red"></div>`;
