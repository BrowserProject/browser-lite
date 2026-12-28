// Reordering tabs like Chrome and Firefox: a tab dragged with the mouse takes the place it is
// dropped at and slides into it, a click without movement only activates it, a press on its cross
// never drags, Ctrl+Shift+PageDown and PageUp move the active tab, and the session keeps the new
// order after the demo opens again, the restored tabs in the background show the remembered icon
// of their site before they load. Closing the active tab activates its right neighbour (the left
// one at the end), or the tab it was opened from while no other tab was active in between. Tabs
// opened from links come right after their page like in Chrome: in the background (Ctrl+click,
// middle click, also on a target=_blank link) after the ones it opened before, in front
// (target=_blank, Shift+click, Ctrl+Shift+click) directly after it; an address typed into the page
// starts over. A middle click on a tab closes it. A click on a tab takes no focus: the field of
// its page that had the keyboard gets it back, also on a click on the active tab.
//
//   node tests/demo/tab-order-test.mjs [engine-dir]
import {
  TIMEOUT,
  check,
  collect,
  finish,
  launch,
  serve,
  startStack,
  timeLimit,
  watchErrors,
} from '../lib/index.mjs';

timeLimit();

// L: a link to /a and a target=_blank link to /d, 60 px high each
const LINKS =
  '<style>body{margin:0}a{display:block;width:300px;height:60px}</style><a href="/a">A</a><a href="/d" target="_blank">D</a>';
// E: a textarea at the top left that reports its value
const FIELD =
  '<style>body{margin:0}textarea{width:300px;height:100px}</style><textarea></textarea>' +
  "<script>document.querySelector('textarea').oninput=(e)=>console.log('RESULT value='+e.target.value)</script>";
const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#c00"/></svg>';
const { url: siteURL } = await serve((req, res) => {
  if (req.url === '/icon.svg')
    return res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(ICON);
  const name = req.url.slice(1).toUpperCase();
  if (!/^[A-EL]$/.test(name)) return res.writeHead(404).end();
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      `<!doctype html><title>${name}</title><link rel="icon" href="/icon.svg">${name === 'L' ? LINKS : name === 'E' ? FIELD : `<p>${name}`}<script>console.log('RESULT ready=${name}')</script>`,
    );
});

const stack = await startStack({ app: 'demo', token: 'order-token-0123456789abcdef' });
const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
const page = await context.newPage();
watchErrors(page);
const results = collect(page);

const titles = () => page.locator('#tab-list .tab .title').allTextContents();
const order = async () => (await titles()).join('');
const activeTitle = () =>
  page.evaluate(() => document.querySelector('#tab-list .tab.active .title')?.textContent);
const orderIs = (expected) =>
  page
    .waitForFunction(
      (expected) =>
        [...document.querySelectorAll('#tab-list .tab .title')]
          .map((title) => title.textContent)
          .join('') === expected,
      expected,
      { timeout: 10000 },
    )
    .then(
      () => true,
      () => false,
    );
// The title of a tab can follow its activation: a restored tab loads its page first
const activeIs = (expected) =>
  page
    .waitForFunction(
      (expected) =>
        document.querySelector('#tab-list .tab.active .title')?.textContent === expected,
      expected,
      { timeout: 10000 },
    )
    .then(
      () => true,
      () => false,
    );
const sessionOrder = () =>
  page.evaluate(() =>
    JSON.parse(localStorage.getItem('bl-session') ?? '{"tabs":[]}')
      .tabs.map((tab) => tab.title)
      .join(''),
  );
const box = async (title) => {
  const tabs = page.locator('#tab-list .tab');
  const index = (await titles()).indexOf(title);
  return tabs.nth(index).boundingBox();
};
// Presses the middle of a tab, moves by dx in steps and releases
async function drag(title, dx) {
  const from = await box(title);
  const x = from.x + from.width / 2;
  const y = from.y + from.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) await page.mouse.move(x + (dx * step) / 10, y);
  await page.mouse.up();
}

await page.goto(stack.app({ url: `${siteURL}a` }));
check('first page', (await results.wait('ready', TIMEOUT)) === 'A');
for (const name of ['b', 'c', 'd']) {
  results.delete('ready');
  await page.keyboard.press('Control+t');
  await page.click('#address');
  await page.fill('#address', `${siteURL}${name}`);
  await page.press('#address', 'Enter');
  await results.wait('ready');
}
check('four tabs', await orderIs('ABCD'), await order());

// The tablist has one tab stop, arrow keys wrap, and a screen reader can activate a tab
// with a click that has no preceding mouse press.
const selected = () =>
  page
    .getByRole('tab', { selected: true })
    .evaluate((tab) => [
      tab.getAttribute('aria-label'),
      tab === document.activeElement,
      tab.tabIndex,
    ]);
await page.locator('#new-tab').focus();
await page.keyboard.press('Shift+Tab');
await page.keyboard.press('Shift+Tab');
check('the selected tab is a tab stop before Close', (await selected()).join() === 'D,true,0');
await page.keyboard.press('ArrowRight');
check('Right wraps to the first tab with focus', (await selected()).join() === 'A,true,0');
await page.keyboard.press('End');
check('End moves to the last tab', (await selected()).join() === 'D,true,0');
await page.getByRole('tab', { name: 'B', exact: true }).evaluate((tab) => tab.click());
check('click without a mouse selects B', await activeIs('B'));
const tabList = page.getByRole('tablist', { name: 'Tabs' });
check(
  'the tablist owns the tabs in strip order without their other buttons',
  (await tabList.evaluate((list) =>
    list
      .getAttribute('aria-owns')
      .split(' ')
      .map((id) => {
        const tab = document.getElementById(id);
        return tab.querySelector('button') ? '?' : tab.getAttribute('aria-label');
      })
      .join(''),
  )) === 'ABCD',
);

// A click without movement only activates
const c = await box('C');
await page.mouse.click(c.x + c.width / 2, c.y + c.height / 2);
check(
  'click: activates, the order stays',
  (await activeIs('C')) && (await order()) === 'ABCD',
  `${await activeTitle()}, ${await order()}`,
);

// The first tab dragged right over two tabs
const width = (await box('A')).width;
await drag('A', width * 2);
check('drag right over two tabs: it takes their place', await orderIs('BCAD'), await order());
check('drag: the dragged tab is active', await activeIs('A'), await activeTitle());
await page.waitForTimeout(500);
const settled = await page.evaluate(() =>
  [...document.querySelectorAll('#tab-list .tab')].every(
    (tab) => !tab.classList.contains('dragging') && getComputedStyle(tab).translate === 'none',
  ),
);
check('drop: the tab slides into its place', settled);
check('drag: the session keeps the order', (await sessionOrder()) === 'BCAD', await sessionOrder());

// The last tab dragged left past the start (to the edge of the window) stops at the first place
const d = await box('D');
await drag('D', 2 - d.x - d.width / 2);
check('drag left past the start: the first place', await orderIs('DBCA'), await order());

// Less than the threshold, and a press on the cross: no move
await drag('B', 3);
check('a small movement is a click', (await order()) === 'DBCA', await order());
const close = page.locator('#tab-list .tab.active .close');
const closeBox = await close.boundingBox();
await page.mouse.move(closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2);
await page.mouse.down();
await page.mouse.move(closeBox.x + closeBox.width / 2 + width, closeBox.y + closeBox.height / 2);
await page.mouse.move(closeBox.x + 400, closeBox.y + 300);
await page.mouse.up();
check('a press on the cross never drags', (await order()) === 'DBCA', await order());

// Keyboard like Chrome
await page.locator('#tab-list .tab').first().click();
await page.keyboard.press('Control+Shift+PageUp');
check('Ctrl+Shift+PageUp at the start: stays', (await order()) === 'DBCA', await order());
await page.keyboard.press('Control+Shift+PageDown');
check('Ctrl+Shift+PageDown: one place right', await orderIs('BDCA'), await order());
await page.keyboard.press('Control+Shift+PageDown');
await page.keyboard.press('Control+Shift+PageUp');
check('Ctrl+Shift+PageUp: one place left', await orderIs('BDCA'), await order());
check('keyboard: the moved tab stays active', await activeIs('D'), await activeTitle());

// The order survives opening the demo again
const iconRemembered = await page
  .waitForFunction(
    (host) => JSON.parse(localStorage.getItem('bl-favicons') ?? '{}').hosts?.[host]?.icon,
    new URL(siteURL).host,
    { timeout: 10000 },
  )
  .then(
    () => true,
    () => false,
  );
check('the icon of the site is remembered', iconRemembered);
await page.waitForTimeout(500);
results.delete('ready');
await page.goto(stack.app());
await results.wait('ready', TIMEOUT);
check('session: the restored tabs keep the order', await orderIs('BDCA'), await order());
// Like Chrome the tabs that load on the first click show the icon of their site
const backgroundIcons = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('#tab-list .tab:not(.active) .icon')].map((slot) => {
      const img = slot.querySelector('img');
      return img?.complete ? img.naturalWidth : 0;
    }),
  );
const iconsShown = await page
  .waitForFunction(
    () => {
      const icons = [...document.querySelectorAll('#tab-list .tab:not(.active) .icon')];
      return icons.length === 3 && icons.every((slot) => slot.querySelector('img')?.naturalWidth);
    },
    null,
    { timeout: 10000 },
  )
  .then(
    () => true,
    () => false,
  );
check(
  'session: the restored background tabs show the icon of their site',
  iconsShown,
  JSON.stringify(await backgroundIcons()),
);

// Closing the active tab like Chrome and Firefox
const tabCount = (count) =>
  page
    .waitForFunction(
      (count) => document.querySelectorAll('#tab-list .tab').length === count,
      count,
      {
        timeout: 10000,
      },
    )
    .then(
      () => true,
      () => false,
    );
await page.locator('#tab-list .tab').nth(1).click();
await page.locator('#tab-list .tab.active .close').click();
check('close: the order', await orderIs('BCA'), await order());
check('close: the right neighbour becomes active', await activeIs('C'), await activeTitle());
await page.locator('#tab-list .tab').nth(2).click();
await page.keyboard.press('Control+w');
check('close the last tab: the order', await orderIs('BC'), await order());
check('close the last tab: the left neighbour', await activeIs('C'), await activeTitle());
await page.locator('#tab-list .tab').first().click();
await page.keyboard.press('Control+t');
await tabCount(3);
await page.keyboard.press('Control+w');
await tabCount(2);
check('Ctrl+T, Ctrl+W: back to the opener', await activeIs('B'), await activeTitle());
await page.keyboard.press('Control+t');
await tabCount(3);
await page.locator('#tab-list .tab').nth(1).click();
await page.locator('#tab-list .tab').nth(2).click();
await page.keyboard.press('Control+w');
await tabCount(2);
check(
  'after switching tabs the opener is forgotten: the left neighbour',
  await activeIs('C'),
  await activeTitle(),
);

// Tabs from links of L, opened in B before C (B, restored by the session, loads on the click;
// C, restored too, may still be loading from being active before, so wait for the named page)
const readyIs = async (name) => {
  for (const end = Date.now() + TIMEOUT; Date.now() < end; ) {
    if (results.get('ready') === name) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};
results.delete('ready');
await page.locator('#tab-list .tab').first().click();
await readyIs('B');
const typeL = async () => {
  results.delete('ready');
  await page.click('#address');
  await page.fill('#address', `${siteURL}l`);
  await page.press('#address', 'Enter');
  return readyIs('L');
};
check('links page', (await typeL()) && (await orderIs('LC')), await order());
const view = await page.locator('canvas[data-bl-view]:visible').boundingBox();
const plainLink = { x: view.x + 100, y: view.y + 30 };
const blankLink = { x: view.x + 100, y: view.y + 90 };
const ctrlClick = async ({ x, y }) => {
  await page.keyboard.down('Control');
  await page.mouse.click(x, y);
  await page.keyboard.up('Control');
};
await ctrlClick(plainLink);
check('Ctrl+click: right after the page', await orderIs('LAC'), await order());
await page.mouse.click(blankLink.x, blankLink.y, { button: 'middle' });
check(
  'middle click on a target=_blank link: after the tab opened before',
  await orderIs('LADC'),
  await order(),
);
await ctrlClick(plainLink);
check('Ctrl+click again: in the order of the clicks', await orderIs('LADAC'), await order());
check('link tabs open in the background', await activeIs('L'), await activeTitle());
await ctrlClick(blankLink);
check(
  'Ctrl+click on a target=_blank link: in the background too',
  (await orderIs('LADADC')) && (await activeIs('L')),
  `${await order()}, ${await activeTitle()}`,
);
await page.mouse.click(blankLink.x, blankLink.y);
check(
  'target=_blank link: in front, directly after the page',
  (await orderIs('LDADADC')) && (await activeIs('D')),
  `${await order()}, ${await activeTitle()}`,
);
await page.keyboard.press('Control+w');
check('closed: back to the page', (await orderIs('LADADC')) && (await activeIs('L')));
await typeL();
await ctrlClick(plainLink);
check('after a typed address: right after the page again', await orderIs('LAADADC'), await order());

// Shift+click (a new window in Chrome, the demo has none) and Ctrl+Shift+click: in front, directly
// after the page, which stays
const modifiedClick = async (keys, { x, y }) => {
  for (const key of keys) await page.keyboard.down(key);
  await page.mouse.click(x, y);
  for (const key of keys.toReversed()) await page.keyboard.up(key);
};
for (const keys of [['Shift'], ['Control', 'Shift']]) {
  const name = keys.join('+');
  await modifiedClick(keys, plainLink);
  check(
    `${name}+click: in front, directly after the page`,
    (await orderIs('LAAADADC')) && (await activeIs('A')),
    `${await order()}, ${await activeTitle()}`,
  );
  await page.keyboard.press('Control+w');
  check(
    `${name}+click: the page stays`,
    (await orderIs('LAADADC')) && (await activeIs('L')),
    `${await order()}, ${await activeTitle()}`,
  );
}

// A middle click on a tab closes it without activating it, like Chrome and Firefox
const last = await box('C');
await page.mouse.click(last.x + last.width / 3, last.y + last.height / 2, { button: 'middle' });
check(
  'middle click on a background tab: closes it, the active tab stays',
  (await orderIs('LAADAD')) && (await activeIs('L')),
  `${await order()}, ${await activeTitle()}`,
);

// Back to a tab with a click, like Chrome: the textarea of E that had the keyboard gets it again
results.delete('ready');
await page.click('#address');
await page.fill('#address', `${siteURL}e`);
await page.press('#address', 'Enter');
await readyIs('E');
const field = await page.locator('canvas[data-bl-view]:visible').boundingBox();
await page.mouse.click(field.x + 100, field.y + 50);
await page.keyboard.type('a');
const typed = async (value) => {
  const end = Date.now() + 10000;
  while (results.get('value') !== value && Date.now() < end) await page.waitForTimeout(100);
  return results.get('value');
};
check('textarea: typed', (await typed('a')) === 'a', results.get('value'));
await page.locator('#tab-list .tab').nth(1).click();
await page.locator('#tab-list .tab').first().click();
await page.keyboard.type('b');
check(
  'click on a tab: the field of its page has the keyboard again',
  (await typed('ab')) === 'ab',
  `${results.get('value')}, host focus on ${await page.evaluate(() => document.activeElement?.tagName)}`,
);
await page.locator('#tab-list .tab').first().click();
await page.keyboard.type('c');
check(
  'click on the active tab: the page keeps the keyboard',
  (await typed('abc')) === 'abc',
  results.get('value'),
);

await browser.close();
finish();
