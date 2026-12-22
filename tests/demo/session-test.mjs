// A session with long back lists: redundant navigation updates must not rewrite it. If the
// history does not fit, keep the current tabs and recover the full state when space returns. A tab
// on a data: page keeps its place and its back list.
import {
  check,
  collect,
  finish,
  launch,
  serve,
  startStack,
  timeLimit,
  TIMEOUT,
} from '../lib/index.mjs';

timeLimit();
const { url: siteURL } = await serve((req, res) => {
  if (req.url.startsWith('/pending')) return;
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      '<!doctype html><title>Main</title><body>Ready<script>console.log("RESULT ready=yes")</script>',
    );
});
const stack = await startStack({ app: 'demo', token: 'session-token-0123456789abcdef' });
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
const count = 16;
await page.addInitScript(
  ({ siteURL, count }) => {
    if (localStorage.getItem('bl-session')) return;
    const tabs = Array.from({ length: count }, (_, i) => {
      const url = siteURL + i;
      const title = i ? 'Tab ' + i : 'Main';
      const entries = Array.from({ length: 25 }, (_, k) => ({
        url: url + '/' + k,
        title: 'Entry ' + k,
        scrollY: k,
      }));
      entries[20] = { url, title, scrollY: 20 };
      return { url, title, active: !i, pinned: !i, history: { entries, index: 20 } };
    });
    // One unreadable tab and one damaged back list must not prevent restoring the rest.
    tabs.splice(2, 0, null);
    tabs[1].history.entries[10] = null;
    localStorage.setItem('bl-session', JSON.stringify({ tabs, time: Date.now() }));
  },
  { siteURL, count },
);
await page.goto(stack.app());
check('the restored page loads', (await results.wait('ready', TIMEOUT)) === 'yes');
// The restored page is too short to scroll. Its saved offset of 20 becomes zero
// when layout completes, which is a real session change before the stop benchmark.
await page.waitForFunction(
  () => {
    const view = window.blTest.view();
    const history = JSON.parse(localStorage.getItem('bl-session')).tabs[0].history;
    return (
      !view.loading &&
      view.title === 'Main' &&
      history?.index === 20 &&
      history.entries[20].scrollY === 0 &&
      view.history?.entries[20]?.scrollY === 0
    );
  },
  null,
  { timeout: TIMEOUT },
);
const restored = await page.evaluate(() => {
  const { tabs } = JSON.parse(localStorage.getItem('bl-session'));
  return { count: tabs.length, url: tabs[1].url, history: !!tabs[1].history };
});
check(
  'invalid saved records leave the other tabs intact',
  restored.count === count && restored.url === siteURL + '1' && !restored.history,
  JSON.stringify(restored),
);
// Hold a provisional load open so its navigation event always reaches the host.
await page.evaluate(() => {
  const view = window.blTest.view();
  view.load(new URL('/pending', view.url).href);
});
await page.waitForFunction(() => window.blTest.view().loading, null, { timeout: TIMEOUT });
const offsets = await page.evaluate(() => {
  const view = window.blTest.view();
  const saved = JSON.parse(localStorage.getItem('bl-session')).tabs[0].history;
  const live = view.history;
  view.stop();
  return [live.entries[live.index].scrollY, saved.entries[saved.index].scrollY];
});
check('a pending load keeps the clamped scroll position', offsets.join() === '0,0', offsets.join());
await page.waitForFunction(() => !window.blTest.view().loading, null, { timeout: TIMEOUT });
const stopped = await page.evaluate(() => {
  const view = window.blTest.view();
  let writes = 0;
  const before = localStorage.getItem('bl-session');
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (key === 'bl-session') writes++;
    return set.call(this, key, value);
  };
  try {
    const start = performance.now();
    for (let i = 0; i < 30; i++) {
      view.load(new URL('/pending' + i, view.url).href);
      view.stop();
    }
    const ms = Math.round(performance.now() - start);
    return { writes, ms, unchanged: before === localStorage.getItem('bl-session') };
  } finally {
    Storage.prototype.setItem = set;
  }
});
check(
  'stopped loads leave the session unchanged',
  stopped.writes === 0 && stopped.unchanged,
  JSON.stringify(stopped),
);
const compact = await page.evaluate(() => {
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (key === 'bl-session' && value.length > 4000)
      throw new DOMException('Full', 'QuotaExceededError');
    return set.call(this, key, value);
  };
  try {
    document.getElementById('new-tab').click();
    const { tabs } = JSON.parse(localStorage.getItem('bl-session'));
    return {
      count: tabs.length,
      first: tabs[0].pinned,
      active: tabs.some((t) => t.active),
      last: tabs.at(-1).title,
    };
  } finally {
    Storage.prototype.setItem = set;
  }
});
check(
  'quota fallback keeps tabs and pins without the old active flag',
  compact.count === count && compact.first && !compact.active && compact.last === 'Tab 15',
  JSON.stringify(compact),
);
await page.click('#tab-list .tab:first-child');
const normal = await page.evaluate(() => {
  const { tabs } = JSON.parse(localStorage.getItem('bl-session'));
  return { active: tabs[0].active, history: tabs.at(-1).history };
});
check(
  'the next save includes back lists again',
  normal.active &&
    normal.history?.entries.length === 25 &&
    normal.history.entries[17].scrollY === 17,
);

// A data: page cannot come back after a restart: its tab does, at the page before it
await page.evaluate(() => window.blTest.view().load('data:text/html,<title>Data</title>'));
await page.waitForFunction(() => window.blTest.view().title === 'Data', null, { timeout: TIMEOUT });
const onData = await page.evaluate(() => {
  const { tabs } = JSON.parse(localStorage.getItem('bl-session'));
  const { url, title, active, history } = tabs[0];
  return { count: tabs.length, url, title, active, entry: history?.entries[history.index]?.url };
});
check(
  'a tab on a data: page is saved with the page before it',
  onData.count === count &&
    onData.active &&
    onData.title === 'Main' &&
    onData.url === siteURL + '0' &&
    onData.entry === onData.url,
  JSON.stringify(onData),
);
await browser.close();
finish();
