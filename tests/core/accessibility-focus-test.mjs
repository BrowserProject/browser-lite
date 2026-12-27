// The keyboard of a view with the support for assistive technology on (decision 963): whatever the
// page does with the element that has the focus, the host's focus stays in the view and keys go on
// to the page, also between the events of an update with more than 500 changed nodes. The focused
// button goes with a new route of 50, 300 and 1500 rows, alone, and to another place; the page
// scrolls away from it; its frame navigates; the page is left; the view is hidden, shown, moved
// to another container and stands behind one that closes; the page passes a focus of assistive technology on.
//
//   node tests/core/accessibility-focus-test.mjs [engine-dir]
import {
  TIMEOUT,
  check,
  finish,
  launch,
  load,
  openHost,
  openView,
  pageReader,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 120000);

const KEYS = "<script>addEventListener('keydown', (e) => top.keys.push(e.key))</script>";
const PAGE = `<!doctype html><title>Routes</title>
<div id="app"><h1>Start</h1><button id="go">Go</button></div>
<iframe id="frame" src="/frame"></iframe>
<script>
  var keys = [];
  const $ = (id) => document.getElementById(id);
  function route(name, rows) {
    $('app').innerHTML = '<h1>' + name + '</h1><button id="go">Go on</button>' + Array.from({ length: rows }, (_, i) =>
      '<p>Row ' + i + ' of ' + name + ' with <a href="#' + i + '">a link</a></p>').join('');
  }
</script>${KEYS}`;
const ARTICLE = `<!doctype html><title>Article</title><script>var keys = [];</script>${KEYS}<h1>Article</h1>${Array.from({ length: 4000 }, (_, i) => `<p>Paragraph ${i} has <a href="#${i}">link ${i}</a></p>`).join('')}`;
const { url } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
    {
      '/': PAGE,
      '/article': ARTICLE,
      '/frame': `<!doctype html><title>Inner</title><button id="inner">Inner</button>${KEYS}`,
      '/frame2': `<!doctype html><title>Next</title><h2>Next inner page</h2>${KEYS}`,
    }[req.url] ?? '',
  ),
);

const stack = await startStack({ token: 'accessibility-token-0123456789abcdef' });
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 1000, height: 700 } });
await tab.addInitScript(() => {
  window.blTestOptions = { accessibility: 'on' };
  // Every task that finds the focus outside the view
  window.lost = 0;
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    if (window.watching && !window.blTest.view()?.focused) window.lost++;
    if (window.watching) port2.postMessage(0);
  };
  window.watch = (on) => {
    window.lost = 0;
    window.watching = on;
    if (on) port2.postMessage(0);
  };
});
check('host page starts', await openHost(tab, stack.app({ url })));
const page = pageReader(tab);
const mirror = tab.locator('[data-bl-accessibility]');
const appears = async (what, locator) =>
  check(what, await waitFor(async () => (await locator.count()) === 1, 60000));
const heading = (name) => mirror.getByRole('heading', { name, exact: true });
const focused = () =>
  tab.evaluate(() => {
    const { activeElement: element } = document;
    return `${element.getAttribute('role') ?? element.localName} ${element.getAttribute('aria-label') ?? element.textContent.trim().slice(0, 40)}`;
  });
const focusIs = async (what, wanted) => {
  let got;
  const ok = await waitFor(async () => {
    got = await focused();
    return got === wanted;
  }, 10000);
  check(what, ok, `${got}, wanted ${wanted}`);
};
let presses = 0;
/** The view kept the focus the whole time, and a key still reaches the page. */
const keyboardKept = async (what) => {
  const { lost, view } = await tab.evaluate(() => {
    const seen = { lost: window.lost, view: window.blTest.view().focused };
    window.watch(false);
    return seen;
  });
  const key = 'abcdefghijklmnopqrstuvwxyz'[presses++];
  await tab.keyboard.press(key);
  const arrived = await waitFor(async () => (await page('keys.at(-1)')) === key, 5000);
  check(
    `${what}: the keyboard stays with the page`,
    view && !lost && arrived,
    JSON.stringify({ view, lost, arrived }),
  );
};
const watch = () => tab.evaluate(() => window.watch(true));
const focusButton = async (id = 'go') => {
  await page(`void document.getElementById('${id}').focus()`);
  await waitFor(async () => (await focused()).startsWith('button'), 10000);
};

await appears('the page is there', heading('Start'));

// ------------------------------------------------------------ Changes of the page

for (const rows of [50, 300, 1500]) {
  await focusButton();
  await watch();
  await page(`route('${rows} rows', ${rows})`);
  await appears(`a route with ${rows} rows`, heading(`${rows} rows`));
  await focusIs('without a focus in the page the document has it', 'document Routes');
  await keyboardKept(`the focused button goes with ${rows} rows`);
}

await page("route('1000 rows', 1000)");
await appears('a route with 1000 rows', heading('1000 rows'));
await focusButton();
await focusIs('a button in the middle of the page', 'button Go on');
await watch();
await page(
  "document.querySelectorAll('#app p').forEach((row, i) => { row.append(' changed'); if (i === 700) row.after(document.getElementById('go')); })",
);
await appears(
  '1000 rows change',
  mirror.locator('[role=paragraph]').filter({ hasText: 'Row 999 ' }).filter({ hasText: 'changed' }),
);
await keyboardKept('the focused button moves among them');
await focusButton();
await watch();
await page("void document.getElementById('go').remove()");
await focusIs('only the button goes', 'document Routes');
await keyboardKept('a later update');

// ------------------------------------------------------------ Assistive technology

await page(
  '$(\'app\').innerHTML = \'<h1>Passed on</h1><button id="first" onfocus="$(\\\'second\\\').focus()">First</button><button id="second">Second</button><button id="third" onfocus="this.blur()">Third</button>\'',
);
await appears('buttons that pass the focus on', heading('Passed on'));
const focusOf = (name) =>
  mirror
    .getByRole('button', { name, exact: true })
    .evaluate((element) => element.focus({ preventScroll: true }));
await focusOf('First');
await focusIs('the page passes the focus on: the host follows', 'button Second');
await focusOf('First');
await focusIs('a second time as well', 'button Second');
await focusOf('Third');
await focusIs('the page refuses it', 'document Routes');
await keyboardKept('a refused focus');

// ------------------------------------------------------------ Frames, pages, the view

await page("void $('frame').contentDocument.getElementById('inner').focus()");
await focusIs('a button in a frame', 'button Inner');
await watch();
await page("void ($('frame').src = '/frame2')");
await appears('the frame navigates', heading('Next inner page'));
await focusIs('its new document has the focus', 'document Next');
await keyboardKept('a frame that navigates');

const view = (change) => tab.evaluate(change);
await focusButton('second');
await watch();
await view(() => window.blTest.view().setVisible(false));
await keyboardKept('a hidden view');
await watch();
await view(() => window.blTest.view().setVisible(true));
await focusIs('shown again, the element has the focus', 'button Second');
await keyboardKept('a view shown again');
await view(() => {
  const other = document.createElement('div');
  other.style.cssText = 'position:fixed;inset:0';
  document.body.append(other);
  window.blTest.view().attach(other);
});
await focusIs('in another container too', 'button Second');
await keyboardKept('a moved view');

// The host focuses the view that comes to the front (tests/core/host/host.js)
await openView(tab, new URL('/frame2', url).href);
await focusIs('a new view has the focus', 'document Next');
await view(() => void window.blTest.view().close());
await focusIs('closed, the focus is in the view behind it', 'button Second');
await keyboardKept('a closed view');

await watch();
await load(tab, new URL('/article', url).href);
await appears('another page', heading('Article'));
await keyboardKept('a page that is left');
await tab.keyboard.press('Tab');
await focusIs('Tab goes to its first link', 'link link 0');
await watch();
await tab.keyboard.press('End');
await appears('End scrolls away from it', mirror.getByRole('link', { name: 'link 3999' }));
await keyboardKept('a focused link outside the part that is there');

// A field of the host keeps its focus
await tab.evaluate(() => {
  const input = document.createElement('input');
  document.body.append(input);
  input.focus();
});
await page("void (document.querySelector('h1').textContent = 'New words')");
await page('scrollTo(0, 0)');
await appears('the page changes', heading('New words'));
check(
  'the focus of the host is left alone',
  (await focused()).startsWith('input'),
  await focused(),
);

await browser.close();
finish();
