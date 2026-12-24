// Boxes nested deeper than the machine stack of the browser holds. First the page of the Safari
// device check on a fresh engine and after a reload, then trees of ten times the depth that ended
// the engine before (fixtures/deep-trees.html): layout, paint, hit testing, selection, search, focus
// and editing, also started by script that has used up the stack. The page shows as many levels as
// WebKit renders, and the engine and the other tab live on. In Chromium also with the code of its
// first compiler only, whose frames differ, and on the first page of an engine.
import { readFileSync } from 'node:fs';
import {
  BROWSER,
  check,
  chromiumOnly,
  collect,
  evalPage,
  finish,
  launch,
  openHost,
  openView,
  selectView,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit(1800000);
const html = readFileSync(new URL('../fixtures/nested-layout.html', import.meta.url));
const deepTrees = readFileSync(new URL('../fixtures/deep-trees.html', import.meta.url));
const { url } = await serve((req, res) => {
  res
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(req.url.startsWith('/deep') ? deepTrees : html);
});
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
check('host starts', await openHost(page, stack.app({ url })));
check('nested blocks lay out between frames', (await results.wait('layout')) === 'passed');
results.delete('layout');
await page.evaluate(() => window.blTest.view().reload());
check('nested blocks after reload', (await results.wait('layout')) === 'passed');
await browser.close();

const BOXES = [
  'block',
  'flex',
  'flexColumn',
  'inlineBlock',
  'float',
  'absolute',
  'overflow',
  'scrollBox',
  'table',
  'fieldset',
  'button',
  'percent',
  'positioned',
  'opacity',
  'transform',
  'clipPath',
  'margins',
  'empty',
  'span',
  'spanPositioned',
  'spanPadded',
  'math',
  'preserve3d',
  'filter',
];
const OTHERS = [
  'blockAtEndOfStack',
  'inlineBlockAtEndOfStack',
  'svg',
  'svgInSvg',
  'tspan',
  'underover',
  'frameset',
  'frames',
  'editing',
  'editingInline',
  'filterAfterRetry',
  'twoThreads',
];
// WebKit's limit for the render tree, less html and body. In Safari the stacks that threads lend each
// other end earlier for the boxes that take the most, but above twice the depth of real sites.
const LEVELS = BROWSER === 'webkit' ? 104 : 510;

/** Runs cases of the fixture in a browser of its own, whose engine and another tab live on. */
async function deepTreesRun(prefix, names, { args = [], levels } = {}) {
  const browser = await launch({ args });
  const page = await browser.newPage();
  const results = collect(page);
  await openHost(page, stack.app({ url: 'data:text/html,<title>other</title><p>Other tab' }));
  await openView(page, `${url}deep?cases=${names.join()}&levels=${levels ?? ''}`);
  let alive = true;
  for (const name of names) {
    const result = alive ? await results.wait(name, 180000) : null;
    alive = result !== null;
    const ok = BOXES.includes(name)
      ? Number(result) >= (levels ?? LEVELS)
      : /^(true|ok|\d+)$/.test(result);
    check(`${prefix}${name}`, ok, result ?? 'no result');
  }
  check(`${prefix}the engine runs on`, (await results.wait('finished', 30000)) === '1');
  await selectView(page, 0);
  await evalPage(page, "console.log('RESULT other=' + document.title)");
  check(`${prefix}the other tab runs on`, (await results.wait('other', 30000)) === 'other');
  await browser.close();
}
await deepTreesRun('deep: ', [...BOXES, ...OTHERS]);
if (chromiumOnly('deep trees with the first compiler'))
  await deepTreesRun('deep, first compiler: ', [...BOXES, ...OTHERS], {
    args: ['--js-flags=--liftoff-only'],
  });
// The first page of an engine meets the first tiers of Safari, which take the most stack: twice as
// deep as the deepest of 30 sites (docs/architecture.md)
for (const name of ['flexColumn', 'scrollBox', 'inlineBlock', 'table', 'span'])
  await deepTreesRun('first page: ', [name], { levels: 100 });
finish();
