// Upright text: the advance and origin of a glyph and the position of its accents.
//   node tests/core/vertical-text-test.mjs [engine-dir]
import {
  canvasOrigin,
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  shownScreenshot,
  startStack,
  timeLimit,
} from '../lib/index.mjs';
import { decodePNG } from '../lib/png.mjs';

timeLimit();

const html = `<!doctype html><meta charset="utf-8">
<style>
body { margin: 0 }
div { position: absolute; top: 20px; writing-mode: vertical-rl; text-orientation: upright;
      font: 40px/80px 'Noto Sans'; white-space: nowrap }
text { font: 60px 'Noto Sans JP'; writing-mode: vertical-rl }
</style>
<div>iiii</div><div style="left:80px">WWWW</div>
<div style="left:160px">x&#x301;x&#x301;x&#x301;x&#x301;</div>
<div style="left:500px">ffii</div><div style="left:580px">i 0i</div>
<svg width="480" height="160" lang="ja">
  <text x="280" y="20">&#x3002;</text>
  <text x="360" y="20">&#x3001;</text>
  <text x="440" y="20">&#x300c;</text>
</svg>
<script>
document.fonts.ready.then(() => console.log('RESULT heights=' +
  [...document.querySelectorAll('div')].map(d => d.offsetHeight).join(',')));
</script>`;
const site = await serve((_, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
});
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url: site.url }));
const heights = await results.wait('heights');
const [narrow, wide, accented, ligature, spaced] = (heights ?? '').split(',').map(Number);
check(
  'four upright letters advance by height regardless of width and accents',
  narrow >= 160 && narrow === wide && wide === accented,
  heights,
);

check('upright letters stay separate in ffi', ligature === narrow, heights);
check('upright space and zero use vertical advances', spaced === narrow, heights);

const clip = { ...(await canvasOrigin(page)), width: 480, height: 280 };
let image;
function ink(left, top, width, height) {
  let count = 0;
  for (let x = left; x < left + width; x++)
    for (let y = top; y < top + height; y++) if (image.pixel(x, y)[0] < 128) count++;
  return count;
}

for (let attempt = 0; attempt < 50; attempt++) {
  image = decodePNG(await shownScreenshot(page, { clip }));
  if (ink(80, 20, 80, 55) && ink(400, 20, 80, 90)) break;
  await page.waitForTimeout(200);
}
// The accent lies above the first x, not above the next one or in the next column.
check('the first x has its accent', ink(197, 30, 10, 10) > 4 && ink(190, 42, 20, 20) > 40);
check('there is no accent past the end of the line', !ink(160, 240, 80, 40));

// The period and comma sit in the top right. The corner bracket stretches across
// the column, with no second quarter turn once the font has supplied a vertical form.
for (const [name, left] of [
  ['period', 240],
  ['comma', 320],
]) {
  check(
    `vertical SVG ${name} in the top right`,
    ink(left + 45, 20, 30, 24) > 30 && !ink(left, 50, 80, 60),
  );
}
check(
  'vertical SVG opening bracket across the column',
  ink(423, 56, 12, 24) > 10 && ink(465, 56, 6, 24) > 4 && !ink(400, 20, 80, 30),
);
await browser.close();
finish();
