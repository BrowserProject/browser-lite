// Keys typed right after a shortcut the page gets first (Ctrl+L, Ctrl+F) while the page is busy:
// they wait in the host until the engine answered the shortcut's keydown, like in Chrome, and go
// to whatever has the focus then. The address and find bars get every letter and the page none;
// when the page handles the shortcut itself, the letters after it reach the page in order. On a Mac
// the menu and the tooltips name the shortcuts with the Cmd symbol, or Control where the browser or
// the system keeps the Cmd key.
//
//   node tests/demo/shortcut-keys-test.mjs [engine-dir]
import {
  TIMEOUT,
  canvasOrigin,
  check,
  collect,
  finish,
  launch,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

// The page logs every key and keeps the engine thread busy for 600 ms on a shortcut, like a busy
// site; it handles Ctrl+K itself.
const PAGE = `<!doctype html><title>keys</title><body style="height:2000px"><p>keys</p><script>
let keys = '';
addEventListener('keydown', (e) => {
  keys += e.key.length === 1 && !e.ctrlKey ? e.key : '';
  console.log('RESULT keys=' + keys);
  if (e.ctrlKey) {
    if (e.key === 'k') e.preventDefault();
    const start = performance.now();
    while (performance.now() - start < 600) {}
    if (e.key.length === 1) console.log('RESULT shortcut=' + e.key);
  }
});
console.log('RESULT ready=1');
</script>`;
const { url: siteURL } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE),
);

const stack = await startStack({ app: 'demo', token: 'shortcut-keys-token-0123456789abcdef' });
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
const results = collect(page);
await page.goto(stack.app({ url: siteURL }));
check('page loaded', (await results.wait('ready', TIMEOUT)) === '1');
// The script reports ready before layout. Click the page only once the first frame is there.
await page.waitForFunction(() => window.blTest.flags.firstPaint, null, { timeout: TIMEOUT });
const box = await canvasOrigin(page);

const bars = () =>
  page.evaluate(() => ({
    active: document.activeElement?.id ?? '',
    address: document.getElementById('address')?.value ?? '',
    find: document.getElementById('find-input')?.value ?? '',
  }));

// Types `text` right after `combo` into the page and returns what the page and the bars got
async function typeAfter(combo, text) {
  await page.mouse.click(box.x + 300, box.y + 300);
  await page.waitForTimeout(300);
  const before = results.get('keys') ?? '';
  results.delete('shortcut');
  await page.keyboard.press(combo);
  await page.keyboard.type(text, { delay: 40 });
  // Both Control and its letter keep the page busy. Check delivery in the original
  // window after the page has actually handled the shortcut.
  check(`${combo} reaches the page`, (await results.wait('shortcut')) === combo.at(-1));
  await page.waitForTimeout(1500);
  const keys = results.get('keys') ?? '';
  return { page: keys.slice(before.length), ...(await bars()) };
}

const address = await typeAfter('Control+l', 'example.org');
check(
  'letters after Ctrl+L all go to the address bar',
  address.page === '' && address.active === 'address' && address.address === 'example.org',
  JSON.stringify(address),
);
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');

const find = await typeAfter('Control+f', 'lake');
check(
  'letters after Ctrl+F all go to the find bar',
  find.page === '' && find.active === 'find-input' && find.find === 'lake',
  JSON.stringify(find),
);
await page.keyboard.press('Escape');

const own = await typeAfter('Control+k', 'abc');
check(
  'letters after a shortcut the page handles reach the page in order',
  own.page === 'abc' && own.active !== 'address',
  JSON.stringify(own),
);

const names = async (tab) => {
  await tab.click('#menu-button');
  return tab.evaluate(() => ({
    menu: [...document.querySelectorAll('.panel-menu-item kbd')].map((key) => key.textContent),
    titles: ['new-tab', 'bookmark'].map((id) => document.getElementById(id).title),
  }));
};
const named = (shown, menu, titles) =>
  shown.menu.join(' ') === menu && shown.titles.join() === titles;
const pcNames = await names(page);
check(
  'the menu and the tooltips name the shortcuts',
  named(
    pcNames,
    'Ctrl+T Ctrl+H Ctrl+Shift+O Ctrl+J Ctrl+F Ctrl+S Ctrl+P Ctrl+Shift+Del',
    'New tab (Ctrl+T),Bookmark this page (Ctrl+D)',
  ),
  JSON.stringify(pcNames),
);
await page.close();
const mac = await browser.newPage({ viewport: { width: 1000, height: 700 } });
await mac.addInitScript(() =>
  Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }),
);
const macResults = collect(mac);
await mac.goto(stack.app({ url: siteURL }));
await macResults.wait('ready', TIMEOUT);
const macNames = await names(mac);
check(
  'on a Mac with the symbols of its keys',
  named(
    macNames,
    '\u2303T \u2303H \u21e7\u2318O \u2318J \u2318F \u2318S \u2318P \u21e7\u2318\u232b',
    'New tab (\u2303T),Bookmark this page (\u2318D)',
  ),
  JSON.stringify(macNames),
);

await browser.close();
finish();
