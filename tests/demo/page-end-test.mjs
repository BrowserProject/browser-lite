// The demo page ended from outside (apps/demo/src/main.ts, reload.ts watchUnexpectedEnd):
// - a reload after a start with ?url= brings all tabs back, also a data: page and one that has not
//   answered yet, and in each of two windows its own; a new window opens the tabs of the last one
// - the host browser ends the page and loads it again, as iOS does with a page that uses too
//   much memory (here a reload whose pagehide leaves the demo's running mark): the tabs come back, also when
//   the address still has ?url= (it stays there when the settings do not restore the session); a
//   second end within a minute starts safe (the tabs load only when clicked)
// - back from the back-forward cache, where the core ended the engine at pagehide: the demo
//   starts a new one with its tabs, and only the new engine's views are on the page (before,
//   the old canvases stayed: the old tab in front covered every tab and pushed the new one below
//   the screen)
//
//   node tests/demo/page-end-test.mjs [engine-dir]
import {
  SWIFTSHADER,
  TIMEOUT,
  check,
  finish,
  launch,
  serve,
  startStack,
  timeLimit,
  waitFor,
  watchErrors,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 300000);

let slowAsked = 0;
const { url: siteURL } = await serve((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1);
  // The first request waits: the demo is reloaded meanwhile
  if (name === 'slow' && !slowAsked++) return;
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    .end(
      `<!doctype html><title>${name}</title><p>${name}<script>console.log("RESULT loaded=${name}")</script>`,
    );
});
const stack = await startStack({ app: 'demo', token: 'page-end-token-0123456789abcd' });
const browser = await launch({ args: SWIFTSHADER });
const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
const page = await context.newPage();
watchErrors(page);
const loaded = [];
page.on('console', (message) => {
  const match = /RESULT loaded=(\w+)/.exec(message.text());
  if (match) loaded.push(match[1]);
});
const waitLoaded = async (name, ms = 30000) => {
  for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(100)) {
    const index = loaded.indexOf(name);
    if (index >= 0) {
      loaded.splice(index, 1);
      return true;
    }
  }
  return false;
};
const started = (window = page) =>
  window.waitForFunction(() => document.getElementById('boot').hidden, null, { timeout: TIMEOUT });
const titles = (window = page) =>
  window.evaluate(() =>
    [...document.querySelectorAll('#tab-list .tab .title')].map((t) => t.textContent),
  );
const titlesAre = async (window, expected) => {
  await waitFor(async () => (await titles(window)).join() === expected, 30000, 200);
  return (await titles(window)).join() === expected;
};
// The console message can arrive before the title change reaches the tab strip and the session
const haveTitles = () =>
  waitFor(async () => (await titles()).every((title) => !title.includes('/')), 30000, 200);
const notice = () => page.evaluate(() => document.body.innerText);

await page.goto(stack.app({ url: `${siteURL}one` }));
await started();
await waitLoaded('one');
await page.click('#new-tab');
await page.fill('#address', `${siteURL}two`);
await page.press('#address', 'Enter');
await waitLoaded('two');
await page.waitForTimeout(1500);

// A plain reload of the demo: all tabs, not only the one of ?url= again
await page.reload({ timeout: TIMEOUT });
await started();
const reloaded = await titles();
check(
  'a reload after a start with ?url= brings all tabs back',
  reloaded.length === 2 && reloaded.includes('one') && reloaded.includes('two'),
  reloaded.join(', '),
);
check('and the tab in front loads', await waitLoaded('two'));
await page.waitForTimeout(1500);

// The page ends without pagehide and loads again at the same address, like after iOS ended it: a
// listener after the demo's own sets its running mark again in pagehide
const crash = async () => {
  await page.evaluate(() =>
    addEventListener('pagehide', () => sessionStorage.setItem('bl-running', 'running')),
  );
  await page.reload({ timeout: TIMEOUT });
  await started();
};
await crash();
const first = await titles();
check(
  'after the page was ended both tabs are back',
  first.length === 2 && first.includes('one') && first.includes('two'),
  first.join(', '),
);
check('the tab in front loads', await waitLoaded('two'));

await page.waitForTimeout(1500);
await crash();
const second = await titles();
check(
  'ended again within a minute: the tabs are back',
  second.includes('one') && second.includes('two'),
  second.join(', '),
);
check('and load only when clicked', (await notice()).includes('load only when clicked'));

// Back from the back-forward cache: the core ended the engine at pagehide
await page.evaluate(() =>
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
);
check(
  'pagehide into the back-forward cache ends the engine',
  await page.evaluate(
    () => window.blTest.browser === null || window.blTest.browser.state === 'destroyed',
  ),
);
loaded.length = 0;
await page.evaluate(() =>
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
);
await page
  .waitForFunction(() => window.blTest.browser?.state === 'ready', null, { timeout: 30000 })
  .catch(async () => console.log('   ', await notice()));
await started();
const restored = await titles();
check(
  'shown again from the cache, a new engine runs the tabs',
  restored.length === 2,
  restored.join(', '),
);
await page.click('#tab-list .tab:first-child');
check('the first tab loads', await waitLoaded('one'));
await haveTitles();
const { views, canvases } = await page.evaluate(() => ({
  views: window.blTest.browser.views.size,
  canvases: [...document.querySelectorAll('#pages canvas')].map((canvas) => ({
    shown: getComputedStyle(canvas).display !== 'none',
    top: Math.round(canvas.getBoundingClientRect().top),
  })),
}));
const shown = canvases.filter((canvas) => canvas.shown);
check(
  'only the canvases of the new engine are on the page',
  canvases.length === views,
  `${views} views: ${JSON.stringify(canvases)}`,
);
check(
  'the tab in front is the one shown, on the screen',
  shown.length === 1 && shown[0].top < 700,
  JSON.stringify(canvases),
);

// Safari ended a new launch while the engine downloaded. The old session has no tab for
// the new address yet. Reopening only the session would silently lose that navigation.
await page.evaluate(() => {
  sessionStorage.removeItem('bl-crash-time');
  addEventListener('pagehide', () => sessionStorage.setItem('bl-running', 'starting'));
});
await page.goto(stack.app({ url: `${siteURL}three` }));
await started();
check('the interrupted start opens the requested address', await waitLoaded('three'));
await haveTitles();
const afterStart = await titles();
check(
  'the requested page opens once in front of the saved tabs',
  afterStart.length === 3 &&
    afterStart.includes('one') &&
    afterStart.includes('two') &&
    afterStart.filter((title) => title === 'three').length === 1,
  afterStart.join(', '),
);
check(
  'the recovered start consumes the address and marks its tabs open',
  !page.url().includes('url=') &&
    (await page.evaluate(() => sessionStorage.getItem('bl-running'))) === 'running',
);

// Two windows of the demo: a reload brings back the tabs of its own window
const mine = (await titles()).join();
const other = await context.newPage();
watchErrors(other);
await other.goto(stack.app({ url: `${siteURL}four` }));
await started(other);
check(
  'a second window opens its page',
  await titlesAre(other, 'four'),
  String(await titles(other)),
);
loaded.length = 0;
await page.reload({ timeout: TIMEOUT });
await started();
check(
  'a reload with a second window brings back the tabs of the first',
  await titlesAre(page, mine),
  String(await titles()),
);
// Its tab in front still loads and changes this window's session: the second is to change last
await waitLoaded('three');
await page.waitForTimeout(1500);
await other.reload({ timeout: TIMEOUT });
await started(other);
check(
  'and one of the second window its own',
  await titlesAre(other, 'four'),
  String(await titles(other)),
);
await other.close();
const next = await context.newPage();
watchErrors(next);
await next.goto(stack.app());
await started(next);
check(
  'a new window opens the tabs of the last one',
  await titlesAre(next, 'four'),
  String(await titles(next)),
);
await next.close();

// A page that only its address holds
await page.goto(stack.app({ url: 'data:text/html,<title>Data</title>' }));
await started();
await titlesAre(page, 'Data');
check('a start with a data: page leaves the address', !page.url().includes('url='), page.url());
await page.reload({ timeout: TIMEOUT });
await started();
await page
  .waitForFunction(() => window.blTest.view()?.title === 'Data', null, { timeout: 30000 })
  .catch(() => {});
const data = await page.evaluate(() => window.blTest.view()?.title);
check(
  'a reload brings it back',
  data === 'Data' && (await titlesAre(page, 'Data')),
  `${data}, ${await titles()}`,
);

// Its entry cannot be restored with the back list of a later page: the others keep their place
await page.evaluate((url) => window.blTest.load(url), `${siteURL}one`);
await waitLoaded('one');
await titlesAre(page, 'one');
await page.evaluate((url) => window.blTest.load(url), `${siteURL}two`);
await waitLoaded('two');
await titlesAre(page, 'two');
await page.evaluate(() => window.blTest.view().go(-1));
await titlesAre(page, 'one');
await page.waitForTimeout(1500);
await page.reload({ timeout: TIMEOUT });
await started();
check(
  'behind a data: page a reload opens the page that was shown',
  await titlesAre(page, 'one'),
  String(await titles()),
);

// Reloaded before the page answers
await page.goto(stack.app({ url: `${siteURL}slow` }));
await started();
await waitFor(() => slowAsked === 1, 30000);
await page.waitForTimeout(500);
await page.reload({ timeout: TIMEOUT });
await started();
check(
  'a reload before the start page answers loads it again',
  (await waitLoaded('slow')) && (await titlesAre(page, 'slow')),
  String(await titles()),
);

// Without Restore tabs at start ?url= stays in the address
await page.evaluate(async () => {
  const { profile } = window.blTest;
  profile.savePrefs('settings', { ...profile.prefs('settings'), restoreSession: false });
  await profile.prefsSaved();
  sessionStorage.removeItem('bl-crash-time');
});
await page.goto(stack.app({ url: `${siteURL}one` }));
await started();
await page.click('#new-tab');
await page.fill('#address', `${siteURL}two`);
await page.press('#address', 'Enter');
await titlesAre(page, 'one,two');
check('without a session to restore ?url= stays', page.url().includes('url='), page.url());
await page.waitForTimeout(1500);
await crash();
check(
  'after the page was ended both tabs are back, not only the one of ?url=',
  await titlesAre(page, 'one,two'),
  String(await titles()),
);
check('then the address has no ?url= any more', !page.url().includes('url='), page.url());

// A second data: tab opened while hidden views still wait for the first navigation.
await page.evaluate(() => {
  const first = window.blTest.view();
  const off = first.on('load', () => {
    off();
    window.blTest.open('data:text/html,<title>Second</title>');
  });
  first.load('data:text/html,<title>First</title>');
});
check(
  'a foreground data: tab opened right after a load commits',
  await waitFor(() => page.evaluate(() => window.blTest.view()?.title === 'Second'), 10000),
  String(await titles()),
);

await browser.close();
finish();
