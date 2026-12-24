// The entries of a view's back/forward list by when and how a page is left, like in Chrome: a
// script of a page whose load event is still to come replaces its entry when no user action asked
// for the navigation, after the load event, by a click or with the address of the host it adds one.
// Back and forward show a page left after its load event from the back/forward cache, one dropped
// from the cache loads again; the list stays the same.
//
//   node tests/core/history-test.mjs [engine-dir]
import {
  TIMEOUT,
  canvasOrigin,
  check,
  collect,
  evalPage,
  finish,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 120000);

// Pages named slow-* wait for an image that never comes, so their load event does not either
const page = (name) => `<!doctype html><title>${name}</title><body style="margin:0">
<div onclick="location.href = '/clicked'" style="height:200px;background:#cfc">${name}</div>
${name.startsWith('slow') ? '<img src="/never.png">' : ''}
<script>
addEventListener('pageshow', (event) => console.log('RESULT shown=${name}/' + event.persisted));
console.log('RESULT parsed=${name}');
</script>`;
const { url: siteURL } = await serve((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1);
  if (name === 'never.png') return;
  if (!/^[a-z0-9-]+$/.test(name)) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page(name));
});

const stack = await startStack({ token: 'history-token-0123456789abcdef' });
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 800, height: 600 } });
const results = collect(tab, /RESULT (\w+)=(\S*)/);
check('host page starts', await openHost(tab, stack.app({ url: `${siteURL}first` })));
check('first page', (await results.wait('shown')) === 'first/false');

// The list as names, the current entry in brackets
const list = async () => {
  const history = await tab.evaluate(() => window.blTest.view().history);
  return (history?.entries ?? [])
    .map(({ url }, i) => {
      const name = new URL(url).pathname.slice(1);
      return i === history.index ? `[${name}]` : name;
    })
    .join(' ');
};
async function listIs(name, expected) {
  let last = '';
  const same = await waitFor(async () => {
    last = await list();
    return last === expected;
  }, 10000);
  check(name, same, last);
}
/** Runs go and waits for the page: `shown` (its pageshow) or `parsed` (its script). */
async function leave(name, event, expected, go) {
  results.clear();
  await go();
  const arrived = await waitFor(() => results.get(event) === expected, TIMEOUT);
  check(name, arrived, String(results.get(event)));
}
const script = (name) => () => evalPage(tab, `location.href = '/${name}'`);
const back = () => tab.evaluate(() => window.blTest.view().back());
const forward = () => tab.evaluate(() => window.blTest.view().forward());

await leave('a script after the load event', 'shown', 'second/false', script('second'));
await listIs('it adds an entry', 'first [second]');
await leave('back: from the cache', 'shown', 'first/true', back);
await listIs('back: the entry before', '[first] second');
await leave('forward: from the cache', 'shown', 'second/true', forward);
await listIs('forward: the entry after', 'first [second]');

// Everything releasable goes, also the cached pages
await tab.evaluate(() => window.blTest.memory(3));
await leave('back without the cache: loads', 'shown', 'first/false', back);
await listIs('back without the cache: the same list', '[first] second');
await leave('forward without the cache: loads', 'shown', 'second/false', async () => {
  await tab.evaluate(() => window.blTest.memory(3));
  await forward();
});
await listIs('forward without the cache: the same list', 'first [second]');

await leave('a page that keeps loading', 'parsed', 'slow-one', script('slow-one'));
await listIs('it has an entry', 'first second [slow-one]');
await leave('a script before the load event', 'shown', 'third/false', script('third'));
await listIs('it replaces the entry', 'first second [third]');
await leave('back: the page before the replaced one', 'shown', 'second/true', back);
await listIs('back: its entry', 'first [second] third');

await leave('another one, by the host', 'parsed', 'slow-two', () =>
  load(tab, `${siteURL}slow-two`),
);
await listIs('the entries after are gone', 'first second [slow-two]');
await leave('a click before the load event', 'shown', 'clicked/false', async () => {
  const origin = await canvasOrigin(tab);
  // Once the page is on screen
  await tab.waitForTimeout(1000);
  await tab.mouse.click(origin.x + 100, origin.y + 100);
});
await listIs('it adds an entry', 'first second slow-two [clicked]');
await back();
await listIs('back: its entry', 'first second [slow-two] clicked');
await leave('the address of the host before the load event', 'shown', 'last/false', () =>
  load(tab, `${siteURL}last`),
);
await listIs('it adds an entry', 'first second slow-two [last]');

await browser.close();
finish();
