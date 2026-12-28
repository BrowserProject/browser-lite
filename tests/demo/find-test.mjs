// The find bar on a long page: the count always belongs to the text in the bar (a result of an
// earlier search never shows next to new text), opening the bar again does not search the old
// text before the new one, a count past the engine's limit of 1000 shows as "1000+", and in lines
// with a larger font next to the match the highlights are as high as that. They go with the bar and
// with another search, without a strip left beside the text, also of shifted text, in vertical
// writing, in frames and in layers.
//
//   node tests/demo/find-test.mjs [engine-dir]
import {
  TIMEOUT,
  canvasOrigin,
  check,
  collect,
  finish,
  launch,
  serve,
  shownPixel,
  startStack,
  timeLimit,
  watchErrors,
} from '../lib/index.mjs';

timeLimit();

// Three words without a common letter, each prefix of a word matches as often as the word:
// "kkk" in the first 1500 lines, then "qwx" 100 and "jvz" 150 times. The rest has none of the letters.
const lines = [];
for (let i = 0; i < 3000; i++) {
  let line = `line ${i}`;
  if (i < 1500) line += ' kkk';
  if (i >= 1500 && i % 15 === 0) line += ' qwx';
  if (i >= 1500 && i % 10 === 1) line += ' jvz';
  lines.push(`<div>${line}</div>`);
}
const totals = { k: '1000+', q: '100', j: '150' };
// Two matches at the left edge, each in a line of 60 px with a text of 40 px
const HIGH_LINES = `<!doctype html><title>high lines</title><style>
  body { margin: 40px 0; font: 16px/60px monospace }
  b { font-size: 40px }
</style><div>findme <b>first</b></div><div>findme <b>again</b></div><script>console.log('RESULT high=1')</script>`;
// Pages where the highlights are painted beside the lines of their matches or frames and layers
// hold them. Several matches each: few are painted again as one area with the strips.
const SHIFTED = `<style>
  body { font: 16px/1.5 sans-serif }
  sup { font-size: 75%; line-height: 0; position: relative; vertical-align: baseline; top: -.5em }
</style><p>Energy<sup>findme</sup> and mass<sup>findme</sup> are linked<sup>findme</sup> here.</p>`;
const HIGH = '<style>body { font: 16px/60px monospace } b { font-size: 40px }</style>';
const TEXT = 'findme <b>BIG</b> '.repeat(8);
const LAYOUTS = {
  superscripts: SHIFTED,
  'shifted links': `<style>
      h2 { font: bold 28px/1.5 sans-serif } a { font-size: 14px; position: relative; top: -8px }
    </style><h2>Heading <a>findme</a> more <a>findme</a> and <a>findme</a></h2>`,
  'vertical-rl': `${HIGH}<p style="writing-mode: vertical-rl; height: 300px">${TEXT}</p>`,
  'vertical-lr': `${HIGH}<p style="writing-mode: vertical-lr; height: 300px">${TEXT}</p>`,
  frame: `<iframe style="width: 600px; border: 0" srcdoc='${SHIFTED}'></iframe>`,
  layer: `<div style="will-change: transform">${SHIFTED}</div>`,
};
const NAMES = Object.keys(LAYOUTS);
const layoutPage = (i) =>
  `<!doctype html>${LAYOUTS[NAMES[i]]}<script>onload = () => console.log('RESULT layout${i}=1')</script>`;
const { url: siteURL } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      req.url === '/high'
        ? HIGH_LINES
        : req.url.startsWith('/layout')
          ? layoutPage(Number(req.url.slice('/layout'.length)))
          : `<!doctype html><title>long</title><body style="font:12px monospace">${lines.join('')}<script>console.log('RESULT ready=1')</script>`,
    ),
);

const stack = await startStack({ app: 'demo', token: 'find-token-0123456789abcdef' });
const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
const page = await context.newPage();
watchErrors(page);
const results = collect(page);
await page.goto(stack.app({ url: siteURL }));
check('long page loaded', (await results.wait('ready', TIMEOUT)) === '1');
const box = await canvasOrigin(page);
await page.mouse.click(box.x + 300, box.y + 300);

// Every text and count the bar shows, and the searches the view gets
await page.evaluate(() => {
  const input = document.getElementById('find-input');
  const count = document.getElementById('find-count');
  window.shown = [];
  const note = () => window.shown.push([input.value, count.textContent]);
  input.addEventListener('input', note);
  new MutationObserver(note).observe(count, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  window.searches = [];
  const view = window.blTest.view();
  const find = view.find.bind(view);
  view.find = (text, options) => {
    window.searches.push(text);
    find(text, options);
  };
});
const count = () => page.evaluate(() => document.getElementById('find-count').textContent);
const countIs = (pattern) =>
  page
    .waitForFunction(
      (source) => new RegExp(source).test(document.getElementById('find-count').textContent),
      pattern.source,
      { timeout: 15000 },
    )
    .then(
      () => true,
      () => false,
    );

// The page gets Ctrl+F first, the bar opens when it does not handle it
const openBar = async (key) => {
  await page.keyboard.press(key);
  await page.waitForFunction(() => document.activeElement?.id === 'find-input', null, {
    timeout: 10000,
  });
};
await openBar('Control+f');
check(
  'keyboard focus on the find field has a visible outline',
  await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle !== 'none'),
);
// Each word in a single input. A pause of 150 ms between Playwright key presses
// correctly searches the prefix and would count as another search here.
await page.keyboard.insertText('qwx');
check('first search counts', await countIs(/^\d+ of 100$/), await count());
const first = await count();
await page.keyboard.press('Enter');
check(
  'Enter: next match',
  await countIs(new RegExp(`^${Number.parseInt(first) + 1} of 100$`)),
  `${first} then ${await count()}`,
);
await page.keyboard.press('Escape');

// Opened again: the old text is selected and not searched, typing replaces it
await openBar('Control+f');
await page.waitForTimeout(500);
const reopened = {
  count: await count(),
  searches: await page.evaluate(() => window.searches.length),
};
check(
  'opened again: no search of the old text',
  reopened.count === '' && reopened.searches === 2,
  JSON.stringify(reopened),
);
await page.keyboard.insertText('jvz');
check('second search counts', await countIs(/^\d+ of 150$/), await count());
const searches = await page.evaluate(() => window.searches.slice(2));
check('opened again: only the new text searched', searches.join() === 'jvz', searches.join());

// Past the limit: "1000+"; the next match from the last one is the first on the page
await page.keyboard.press('Control+a');
await page.keyboard.type('kkk');
check('count past the limit shows 1000+', await countIs(/^1 of 1000\+$/), await count());

// F3 with the bar closed opens it and goes to the next match
await page.keyboard.press('Escape');
await openBar('F3');
check('F3: opens the bar and finds the next', await countIs(/^2 of 1000\+$/), await count());

const shown = await page.evaluate(() => window.shown);
const stale = shown.filter(
  ([text, shownCount]) => shownCount && !shownCount.endsWith(` of ${totals[text[0]]}`),
);
check(
  'the count always belongs to the text in the bar',
  shown.length > 0 && stale.length === 0,
  JSON.stringify(stale.slice(0, 5)),
);

// Close with a search still waiting for typing to pause, in the same task as the input.
const beforeClose = await page.evaluate(() => {
  const before = window.searches.length;
  const input = document.getElementById('find-input');
  input.value = 'qwx';
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  document.getElementById('find-close').click();
  return before;
});
await page.waitForTimeout(500);
const late = await page.evaluate((before) => window.searches.slice(before), beforeClose);
check('closing the bar cancels a pending search', late.length === 0, late.join());

// The highlight of a match that is not selected is yellow, the selected one green to blue
await page.evaluate((url) => window.blTest.load(url), new URL('/high', siteURL).href);
check('page with high lines loaded', (await results.wait('high', 20000)) === '1');
await page.waitForTimeout(500);
const highlighted = async () => {
  const rows = [];
  for (let y = 38; y < 164; y += 2) {
    const [r, g, b] = (await shownPixel(page, 2, y)) ?? [];
    if (g > 150 && b < 130 && r > 100) rows.push(y);
  }
  return rows;
};
const rowsUntil = async (test) => {
  let rows = [];
  for (let i = 0; i < 20; i++) {
    rows = await highlighted();
    if (test(rows)) break;
    await page.waitForTimeout(250);
  }
  return rows;
};
// The box of the text at 16 px is less than 30 px high, that at 40 px more than 40
const high = (rows) =>
  [rows.filter((y) => y < 100), rows.filter((y) => y > 100)].every((line) => line.length > 20);
await page.mouse.click(box.x + 300, box.y + 300);
await openBar('Control+f');
await page.keyboard.press('Control+a');
await page.keyboard.type('findme');
check('high lines: both found', await countIs(/^1 of 2$/), await count());
const marked = await rowsUntil(high);
check('high lines: highlights as high as the larger text', high(marked), marked.join());
await page.keyboard.press('Escape');
const left = await rowsUntil((rows) => !rows.length);
check('high lines: no highlight left after the bar closed', left.length === 0, left.join());

const decoder = await context.newPage();
await page.bringToFront();
/** Number of highlighted pixels (yellow or green) in the view, once its picture stays the same. */
const highlightPixels = async () => {
  const clip = { x: Math.round(box.x), y: Math.round(box.y), width: 900, height: 400 };
  let shot = '';
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(500);
    const next = (await page.screenshot({ clip })).toString('base64');
    if (next === shot) break;
    shot = next;
  }
  return decoder.evaluate(async (png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d');
    canvas.drawImage(image, 0, 0);
    const { data } = canvas.getImageData(0, 0, image.width, image.height);
    let count = 0;
    for (let i = 0; i < data.length; i += 4)
      if (data[i] > 120 && data[i + 2] < Math.min(data[i], data[i + 1]) - 60) count++;
    return count;
  }, shot);
};
for (const [i, name] of NAMES.entries()) {
  await page.evaluate((url) => window.blTest.load(url), new URL(`/layout${i}`, siteURL).href);
  check(`${name}: page loaded`, (await results.wait(`layout${i}`, 20000)) === '1');
  await openBar('Control+f');
  await page.keyboard.press('Control+a');
  await page.keyboard.type('findme');
  check(`${name}: found`, await countIs(/^\d of [38]$/), await count());
  const before = await highlightPixels();
  check(`${name}: highlighted`, before > 1000, `${before} pixels`);
  // Another text ends the highlights as well as the bar does
  if (i === 0) await page.keyboard.type('zzz');
  else await page.keyboard.press('Escape');
  const after = await highlightPixels();
  check(`${name}: no highlight left`, after === 0, `${after} of ${before} pixels`);
  await page.keyboard.press('Escape');
}

await browser.close();
finish();
