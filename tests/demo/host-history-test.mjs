// The back and forward of the host browser (its buttons, the iOS edge swipe, the Android back
// gesture, the mouse buttons) act on the tab in front like in an in-app browser: back goes back in
// the tab while it has a back entry, only then the host leaves the demo; forward after a back goes
// forward in it, also while the tab can still go back. Like Chrome on Android the back on a tab a
// link opened (in front, or in the background and switched to later) closes it when it has no
// back entry and returns to the tab with the link.
// The demo adds its host entry in the first user action, not when the tab gets a back entry:
// Safari's back skips an entry pushed more than 10 s after one (no test browser applies that
// rule), so here the tab gets its back entries by script.
//
//   node tests/demo/host-history-test.mjs [engine-dir]
import {
  BROWSER,
  TIMEOUT,
  canvasOrigin,
  check,
  collect,
  finish,
  launch,
  serve,
  startStack,
  timeLimit,
  waitFor,
  watchErrors,
} from '../lib/index.mjs';

timeLimit();

// The first page has a link that opens a tab in front
const LINK =
  '<a href="/popup" target="_blank" style="display:block;height:100px;background:#cfc">popup</a>';
const { url: siteURL } = await serve((req, res) => {
  const html = (body) =>
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(`<!doctype html>${body}`);
  if (req.url === '/popup')
    return html(`<title>Popup</title><p>Popup<script>console.log('RESULT popup=1')</script>`);
  const n = /^\/p([1-3])$/.exec(req.url)?.[1];
  if (!n) return res.writeHead(404).end();
  // After the load event: a script that navigates before it replaces the history entry
  html(
    `<title>P${n}</title>${n === '1' ? LINK : ''}<p>P${n}<script>addEventListener('pageshow', () => console.log('RESULT ready=${n}'))</script>`,
  );
});

const stack = await startStack({ app: 'demo', token: 'hostback-token-0123456789abcdef' });
const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
const page = await context.newPage();
watchErrors(page);
const results = collect(page);

const tabAt = (n) =>
  page
    .waitForFunction((n) => window.blTest?.view()?.url.endsWith(`/p${n}`), n, { timeout: 30000 })
    .then(
      () => true,
      () => false,
    );
const hostAt = (place) =>
  page
    .waitForFunction((place) => history.state?.blHost === place, place, { timeout: 10000 })
    .then(
      () => true,
      () => false,
    );
const tabURL = () => page.evaluate(() => window.blTest?.view()?.url);
const tabCount = () => page.evaluate(() => document.querySelectorAll('#tab-list .tab').length);
const hostBack = () => page.goBack({ waitUntil: 'commit' }).catch(() => {});
const hostForward = () => page.goForward({ waitUntil: 'commit' }).catch(() => {});
// The back and forward buttons of the mouse, which Playwright's mouse does not have
const cdp = BROWSER === 'chromium' ? await context.newCDPSession(page) : null;
async function mouseButton(button) {
  for (const type of ['mousePressed', 'mouseReleased'])
    await cdp.send('Input.dispatchMouseEvent', { type, x: 500, y: 400, button, clickCount: 1 });
}

// The host tab had a page before the demo
await page.goto('about:blank#before');
await page.goto(stack.app({ url: `${siteURL}p1` }));
check('first page', (await results.wait('ready', TIMEOUT)) === '1');
check('no back in the tab: the host stays on its entry', await hostAt('base'));

// A user action, then navigations by script
const before = await page.evaluate(() => history.length);
await page.click('#address');
await page.press('#address', 'Escape');
check('a user action without back in the tab: the host stays on its entry', await hostAt('base'));
const length = await page.evaluate(() => history.length);
check('the user action adds the host entry', length === before + 1, `${before} -> ${length}`);
results.delete('ready');
await page.evaluate(
  (url) => window.blTest.eval(`location.href = ${JSON.stringify(url)}`),
  `${siteURL}p2`,
);
check('second page', (await results.wait('ready')) === '2');
check('back in the tab: the host goes to the entry above', await hostAt('guard'));
results.delete('ready');
await page.evaluate(
  (url) => window.blTest.eval(`location.href = ${JSON.stringify(url)}`),
  `${siteURL}p3`,
);
check('third page', (await results.wait('ready')) === '3');
check(
  'back entries in the tab: no new host entries',
  (await page.evaluate(() => history.length)) === length,
);

await hostBack();
check('host back: the tab goes back', await tabAt(2), await tabURL());
check('host back: the demo stays', page.url().startsWith(stack.origin), page.url());
check('host back: ready for the next back', await hostAt('guard'));
await hostForward();
check(
  'host forward with a back entry in the tab: the tab goes forward',
  await tabAt(3),
  await tabURL(),
);
check('host forward: the demo stays', page.url().startsWith(stack.origin), page.url());
check('host forward: ready for the next back', await hostAt('guard'));
await hostBack();
check('host back after forward: the tab goes back', await tabAt(2), await tabURL());
await hostAt('guard');
if (cdp) {
  await mouseButton('forward');
  check('mouse forward: the tab goes forward', await tabAt(3), await tabURL());
  await hostAt('guard');
  await mouseButton('back');
  check('mouse back: the tab goes back', await tabAt(2), await tabURL());
  await hostAt('guard');
}
await hostBack();
check('second host back: the tab goes back again', await tabAt(1), await tabURL());
check('first entry of the tab: the host on its own entry', await hostAt('base'));

await hostForward();
check('host forward: the tab goes forward', await tabAt(2), await tabURL());
await hostBack();
check('host back after forward', await tabAt(1), await tabURL());
await hostAt('base');

// Like Chrome the new tab page is a back entry of its tab: back from the first address typed
// there returns to it instead of leaving the demo
const newTabPage = (shown) =>
  page
    .waitForFunction((shown) => document.getElementById('new-tab-page').hidden !== shown, shown, {
      timeout: 30000,
    })
    .then(
      () => true,
      () => false,
    );
await page.click('#new-tab');
check('new tab: its page shows', await newTabPage(true));
results.delete('ready');
await page.click('#address');
await page.fill('#address', `${siteURL}p2`);
await page.press('#address', 'Enter');
check('address from the new tab page', (await results.wait('ready')) === '2');
check('address from the new tab page: its page goes', await newTabPage(false));
check(
  'address from the new tab page: Back is enabled',
  await page
    .waitForFunction(() => !document.getElementById('back').disabled, null, { timeout: 10000 })
    .then(
      () => true,
      () => false,
    ),
);
check('address from the new tab page: the host on the entry above', await hostAt('guard'));
await hostBack();
check('host back: the new tab page again', await newTabPage(true));
check('host back to the new tab page: the demo stays', page.url().startsWith(stack.origin));
check(
  'host back to the new tab page: the address bar is empty',
  !(await page.inputValue('#address')),
);
const tabTitle = await page.textContent('.tab.active .title');
check('host back to the new tab page: the tab is called New tab', tabTitle === 'New tab', tabTitle);
check('new tab page: no back entry, the host on its own entry', await hostAt('base'));
await hostForward();
check('host forward from the new tab page', await tabAt(2), await tabURL());
check('host forward from the new tab page: its page goes', await newTabPage(false));
await page.click('.tab.active .close');
check('closed the new tab: the first tab again', await tabAt(1), await tabURL());
await hostAt('base');

// Like Chrome on Android the back on a tab a link opened closes it: the tab with the link is in
// front again, still in the demo
async function openPopup() {
  results.delete('popup');
  const origin = await canvasOrigin(page);
  await page.mouse.click(origin.x + 50, origin.y + 50);
  return (await results.wait('popup')) === '1';
}
check('target=_blank link: the popup loads', await openPopup());
check('popup: two tabs', (await tabCount()) === 2, await tabCount());
check(
  'popup: Back is disabled',
  await page.evaluate(() => document.getElementById('back').disabled),
);
check('popup: the host on the entry above', await hostAt('guard'));
await hostBack();
check('host back on the popup: the tab with the link again', await tabAt(1), await tabURL());
check('host back on the popup: the popup closed', (await tabCount()) === 1, await tabCount());
check('host back on the popup: the demo stays', page.url().startsWith(stack.origin), page.url());
check('the tab with the link: no back entry, the host on its own entry', await hostAt('base'));

// A tab opened in the background from the link (the context menu's Open link in new tab, a
// Ctrl click) closes back to the tab with the link as well once it is in front
async function backgroundTabBack(name, open) {
  results.delete('popup');
  await open();
  check(`${name}: the tab loads`, (await results.wait('popup')) === '1');
  check(`${name}: the tab with the link stays in front`, await tabAt(1), await tabURL());
  await page.click('#tab-list .tab:not(.active)');
  check(
    `${name}: switched to the new tab`,
    await page
      .waitForFunction(() => window.blTest?.view()?.url.endsWith('/popup'), null, {
        timeout: 10000,
      })
      .then(
        () => true,
        () => false,
      ),
  );
  check(`${name}: the host on the entry above`, await hostAt('guard'));
  await hostBack();
  check(`${name}, host back: the tab with the link again`, await tabAt(1), await tabURL());
  check(`${name}, host back: the tab closed`, (await tabCount()) === 1, await tabCount());
  check(`${name}, host back: the demo stays`, page.url().startsWith(stack.origin), page.url());
  await hostAt('base');
}
await backgroundTabBack('Open link in new tab', async () => {
  const origin = await canvasOrigin(page);
  await page.mouse.click(origin.x + 50, origin.y + 50, { button: 'right' });
  await page.click('.bl-context-menu button[data-bl-item=open-link]');
});
await backgroundTabBack('Ctrl click', async () => {
  const origin = await canvasOrigin(page);
  await page.keyboard.down('Control');
  await page.mouse.click(origin.x + 50, origin.y + 50);
  await page.keyboard.up('Control');
});

// Without the tab it came from the popup has nothing to return to
check('target=_blank link again: the popup loads', await openPopup());
await hostAt('guard');
await page.click('#tab-list .tab:not(.active) .close');
await waitFor(async () => (await tabCount()) === 1, 10000);
check('the tab with the link closed: the host on its own entry', await hostAt('base'));

await hostBack();
await page.waitForURL(/^about:blank/, { timeout: 10000 }).catch(() => {});
check(
  'host back without a back entry in the tab: leaves the demo',
  page.url() === 'about:blank#before',
  page.url(),
);

await browser.close();
finish();
