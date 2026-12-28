// Typing in the address bar like Chrome: a visited site completes inline as soon as the typed text
// starts its host (selected, so typing goes on over it, Backspace removes it) and Enter opens it
// with the scheme it was visited with; Alt+Enter opens the address in a new tab in front,
// Ctrl+Enter makes a host without a known top level domain a .com site with www. Such a host
// (node.js) is a search with the address after it. Like Chrome localhost and IP addresses
// without a scheme load over http://, other sites over https:// with a fallback to http:// (unit
// tests of the core). The address and the find text stay when Safari brings the demo back from
// its page cache (WebKit resets fields with autocomplete=off). Every tab keeps an unfinished edit
// across a tab switch, the first Escape after choosing a row with the arrow keys returns to the
// typed text, and after a javascript: address the field shows the page's address again. What is
// typed while the engine starts stays when the first tab opens. An emoji that is typed as the two
// halves of its surrogate pair throws no error.
//
//   node tests/demo/address-bar-test.mjs [engine-dir]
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

const { url: siteURL } = await serve((req, res) => {
  const name = req.url.slice(1) || 'start';
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      `<!doctype html><title>${name}</title><p>${name}<script>console.log('RESULT ready=${name}')</script>`,
    );
});
const host = new URL(siteURL).host;

const stack = await startStack({ app: 'demo', token: 'address-token-0123456789abcdef' });
const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
const page = await context.newPage();
watchErrors(page);
const results = collect(page);

/** Types text key by key into the emptied address bar, like a user. */
async function typeIn(text) {
  await page.click('#address');
  await page.fill('#address', '');
  await page.keyboard.type(text);
}
const field = () =>
  page.evaluate(() => {
    const address = document.getElementById('address');
    return {
      value: address.value,
      selection: [address.selectionStart, address.selectionEnd],
      first: document.querySelector('#suggestions:not([hidden]) .suggestion-title')?.textContent,
    };
  });
const titles = () => page.locator('#tab-list .tab .title').allTextContents();
const activeTitle = () =>
  page.evaluate(() => document.querySelector('#tab-list .tab.active .title')?.textContent);

// The user types while the engine starts: the first tab opens behind the edit (before, it took the
// text and the keyboard, and the rest of the address went into the page)
let startEngine = () => {};
const engineHeld = new Promise((resolve) => {
  startEngine = resolve;
});
await page.route('**/engine.data', async (route) => {
  await engineHeld;
  await route.continue();
});
await page.goto(stack.app({ url: `${siteURL}one` }));
await page.click('#address');
await page.keyboard.type(`${siteURL}t`);
startEngine();
check('first page', (await results.wait('ready', TIMEOUT)) === 'one');
await page.keyboard.type('wo');
const typedAtStart = await field();
check(
  'an address typed while the engine starts stays in the address bar',
  typedAtStart.value === `${siteURL}two`,
  JSON.stringify(typedAtStart),
);
results.delete('ready');
await page.keyboard.press('Enter');
check('an address with a path: typed, never completed', (await results.wait('ready')) === 'two');

// The typed text starts the host of the visited site: completed inline, the rest selected
const prefix = host.slice(0, -3);
await typeIn(prefix);
const completed = await field();
check(
  'inline completion of the visited host, the completed part selected, first row',
  completed.value === host &&
    completed.selection.join() === `${prefix.length},${host.length}` &&
    completed.first === host,
  JSON.stringify(completed),
);
// Typing goes on over the selected completion
await page.keyboard.type(host.at(-3));
const onward = await field();
check(
  'typing on keeps the completion',
  onward.value === host && onward.selection.join() === `${prefix.length + 1},${host.length}`,
  JSON.stringify(onward),
);
results.delete('ready');
await page.keyboard.press('Enter');
check(
  'Enter opens the completed site with the scheme it was visited with',
  (await results.wait('ready')) === 'start',
  results.logs.filter((line) => line.includes('RESULT')).join(' | '),
);

// Backspace removes the completion and does not bring it back
await typeIn(prefix);
await page.keyboard.press('Backspace');
const deleted = await field();
check(
  'Backspace removes the completion',
  deleted.value === prefix && deleted.first !== host,
  JSON.stringify(deleted),
);
await page.keyboard.press('Escape');

// An emoji typed as two halves of a surrogate pair, one input event each
await typeIn('caf\u00e9 ');
const halves = await page.evaluate(() => {
  const errors = [];
  const onError = (event) => errors.push(event.message);
  addEventListener('error', onError);
  const address = document.getElementById('address');
  for (const half of ['\ud83d', '\ude00']) {
    address.setRangeText(half, address.value.length, address.value.length, 'end');
    address.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: half }));
  }
  removeEventListener('error', onError);
  return { errors, rows: document.querySelector('#suggestions:not([hidden])')?.textContent ?? '' };
});
check(
  'an emoji typed in two halves is searched for, without an error for the first half',
  !halves.errors.length && halves.rows.includes('caf\u00e9 \u{1f600}'),
  JSON.stringify(halves),
);
await page.keyboard.press('Escape');

// Alt+Enter: a new tab in front, the page behind stays
results.delete('ready');
await typeIn(`${siteURL}three`);
await page.keyboard.press('Alt+Enter');
check('Alt+Enter loads the address', (await results.wait('ready')) === 'three');
check(
  'Alt+Enter: in a new tab in front, the old tab keeps its page',
  (await titles()).join() === 'start,three' && (await activeTitle()) === 'three',
  `${await titles()} ${await activeTitle()}`,
);

// Back from the page cache WebKit resets fields with autocomplete=off (reset() of the form
// control, after pageshow): the address bar and the find text keep what they show
await page.keyboard.press('Control+f');
// The page sees Ctrl+F first; the find bar opens when it did not prevent it
await page.waitForFunction(() => document.activeElement?.id === 'find-input', null, {
  timeout: TIMEOUT,
});
await page.keyboard.type('three');
await page.evaluate(() => {
  document.getElementById('address-form').reset();
  const find = document.getElementById('find-input');
  const form = document.createElement('form');
  find.replaceWith(form);
  form.append(find);
  form.reset();
  form.replaceWith(find);
});
const restored = await page.evaluate(() => [
  document.getElementById('address').value,
  document.getElementById('find-input').value,
]);
check(
  'reset as after a return from the page cache: the address and the find text stay',
  restored.join() === `${siteURL}three,three`,
  JSON.stringify(restored),
);
await page.keyboard.press('Escape');

// Without a scheme localhost and IP addresses load over http:// like in Chrome (the test server
// has no https://, which ended on the error page)
for (const [name, typed] of [
  ['four', `${host}/four`],
  ['five', `localhost:${new URL(siteURL).port}/five`],
]) {
  results.delete('ready');
  await typeIn(typed);
  await page.keyboard.press('Enter');
  const loaded = await results.wait('ready', TIMEOUT);
  const shown = await page.evaluate(() => document.getElementById('address').value);
  check(
    `${typed} without a scheme loads over http://`,
    loaded === name && shown === `http://${typed}`,
    `${loaded} ${shown}`,
  );
}

// Like Chrome every tab keeps an unfinished edit and the keyboard in the field across a switch
const fiveURL = `http://localhost:${new URL(siteURL).port}/five`;
const state = () =>
  page.evaluate(() => {
    const address = document.getElementById('address');
    return {
      value: address.value,
      focused: document.activeElement === address,
      open: !document.getElementById('suggestions').hidden,
    };
  });
// A tab switch from the keyboard can pass through the engine first (the page has the focus)
const switchTo = async (key, title) => {
  await page.keyboard.press(key);
  await page
    .waitForFunction(
      (t) => document.querySelector('#tab-list .tab.active .title')?.textContent === t,
      title,
      { timeout: TIMEOUT },
    )
    .catch(() => {});
};
await typeIn('half typed');
await switchTo('Control+1', 'start');
const other = await state();
check('the other tab shows its own address', other.value === siteURL, JSON.stringify(other));
await switchTo('Control+2', 'five');
const back = await state();
check(
  'back on the tab its edit is still in the focused field',
  back.value === 'half typed' && back.focused && !back.open,
  JSON.stringify(back),
);
await page.keyboard.press('Escape');
const reverted = await state();
check(
  'Escape goes back to the address',
  reverted.value === fiveURL && !reverted.focused,
  JSON.stringify(reverted),
);

// The first Escape after choosing a row with the arrow keys returns to the typed text, the
// second to the address
const suggestion = () =>
  page.getByRole('combobox', { name: 'Address and search bar' }).evaluate((input) => {
    const list = document.getElementById(input.getAttribute('aria-controls'));
    const active = document.getElementById(input.getAttribute('aria-activedescendant'));
    const selected = list.querySelectorAll('[role=option][aria-selected=true]');
    if (list.hidden)
      return input.getAttribute('aria-expanded') === 'false' && !active ? 'closed' : 'stale';
    if (
      input.getAttribute('aria-expanded') !== 'true' ||
      selected.length !== 1 ||
      selected[0] !== active
    )
      return 'missing';
    return [...list.children].indexOf(active);
  });
await typeIn('five');
check('combobox exposes the first suggestion', (await suggestion()) === 0);
await page.keyboard.press('ArrowDown');
check('combobox follows the arrow key', (await suggestion()) === 1);
const chosen = await state();
await page.keyboard.press('Escape');
const firstEscape = await state();
check('closed combobox has no active option', (await suggestion()) === 'closed');
check(
  'first Escape: the typed text, the suggestions closed, still editing',
  chosen.value === fiveURL &&
    firstEscape.value === 'five' &&
    firstEscape.focused &&
    !firstEscape.open,
  JSON.stringify([chosen, firstEscape]),
);
await page.keyboard.press('Escape');
const secondEscape = await state();
check(
  'second Escape: the address',
  secondEscape.value === fiveURL && !secondEscape.focused,
  JSON.stringify(secondEscape),
);

// A javascript: address runs in the page; the field shows the page's address again
await typeIn("javascript:void(document.title='X')");
await page.keyboard.press('Enter');
await page.waitForFunction(
  () => document.querySelector('#tab-list .tab.active .title')?.textContent === 'X',
  null,
  { timeout: TIMEOUT },
);
const afterScript = await state();
check(
  'after a javascript: address the field shows the page address',
  afterScript.value === fiveURL,
  JSON.stringify(afterScript),
);

// Ctrl+Enter: www. and .com around a name, without the inline completion. The view of the tab
// only records the address (no load into the internet)
await page.evaluate(() => {
  const view = window.blTest.view();
  view.load = (url) => {
    window.loadedAddress = url;
  };
});
async function ctrlEnter(text) {
  await typeIn(text);
  await page.keyboard.press('Control+Enter');
  return page.evaluate(() => window.loadedAddress);
}
const dotCom = await ctrlEnter('wikipedia');
check('Ctrl+Enter: wikipedia opens www.wikipedia.com', dotCom === 'www.wikipedia.com', dotCom);
const withPath = await ctrlEnter('example:8080/path');
check('Ctrl+Enter: with port and path', withPath === 'www.example.com:8080/path', withPath);
const withDot = await ctrlEnter(prefix);
check(
  'Ctrl+Enter: the typed text without the completion, an IP address stays',
  withDot === prefix,
  withDot,
);
const unknownTld = await ctrlEnter('en.wii');
const knownTld = await ctrlEnter('example.org');
check(
  'Ctrl+Enter: a host without a known top level domain gets .com, one with stays',
  unknownTld === 'www.en.wii.com' && knownTld === 'example.org',
  `${unknownTld} ${knownTld}`,
);

// Like Chrome text is an address only when it looks like one: a host without a known top level
// domain (node.js) is a search with the address in the row after it
const rowTitles = () =>
  page.locator('#suggestions:not([hidden]) .suggestion-title').allTextContents();
await typeIn('node.js');
const searchFirst = await rowTitles();
await page.keyboard.press('Enter');
const searched = await page.evaluate(() => window.loadedAddress);
check(
  'node.js: the search first, the address after it, Enter searches',
  /^Search .* for "node\.js"$/.test(searchFirst[0] ?? '') &&
    searchFirst[1] === 'https://node.js/' &&
    searched.includes('q=node.js') &&
    searched !== 'node.js',
  `${JSON.stringify(searchFirst)} ${searched}`,
);
await typeIn('example.com');
const addressFirst = await rowTitles();
await page.keyboard.press('Enter');
const opened = await page.evaluate(() => window.loadedAddress);
check(
  'example.com: the address first, Enter opens it',
  addressFirst[0] === 'https://example.com/' &&
    /^Search /.test(addressFirst[1] ?? '') &&
    opened === 'example.com',
  `${JSON.stringify(addressFirst)} ${opened}`,
);
const kinds = await page.evaluate(() => {
  const search = window.blTest.addressToLoad('x').slice(0, -1);
  return [
    ...['node.js', 'vue.js', 'en.wii', 'node.js/docs', '3.14', 'me@example.com', 'weather'],
    ...[
      'example.com',
      'bbc.co.uk',
      'example.org/x',
      'xn--e1afmkfd.xn--p1ai',
      '\u043f.\u0440\u0444',
    ],
    ...['node.js/', 'node.js/docs?v=2', 'intranet:8080', 'localhost', '192.168.1.1', '[::1]'],
  ].map((text) => {
    const url = window.blTest.addressToLoad(text);
    return `${text}=${url.startsWith(search) ? 'search' : url === text ? 'address' : url}`;
  });
});
check(
  'what is an address and what a search',
  kinds.join(' ') ===
    'node.js=search vue.js=search en.wii=search node.js/docs=search 3.14=search ' +
      'me@example.com=search weather=search example.com=address bbc.co.uk=address ' +
      'example.org/x=address xn--e1afmkfd.xn--p1ai=address \u043f.\u0440\u0444=address ' +
      'node.js/=address node.js/docs?v=2=address intranet:8080=address localhost=address ' +
      '192.168.1.1=address [::1]=address',
  kinds.join(' '),
);

// Exercise a full history in one task so background engine activity cannot affect the read count.
const edit = await page.evaluate(() => {
  const address = document.getElementById('address');
  const history = Array.from({ length: 3000 }, (_, i) => ({
    url: 'https://bench-' + i + '.example/story',
    title: i === 123 ? '?private' : 'Story ' + i,
    time: 1000 + i,
  }));
  history[2999] = { ...history[11], title: 'Revisited' };
  localStorage.setItem('bl-history', JSON.stringify(history));
  window.preconnects = [];
  window.blTest.browser.preconnect = (url) => window.preconnects.push(url);
  const original = Storage.prototype.getItem;
  let reads = 0;
  Storage.prototype.getItem = function (key) {
    if (key === 'bl-history') reads++;
    return original.call(this, key);
  };
  address.focus();
  const start = performance.now();
  const input = (value) => {
    address.value = value;
    address.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
  };
  const text = 'bench-1';
  for (let i = 1; i <= text.length; i++) input(text.slice(0, i));
  const ms = Math.round(performance.now() - start);
  const best = address.value;
  const titles = [...document.querySelectorAll('#suggestions .suggestion-title')].map(
    (row) => row.textContent,
  );
  Storage.prototype.getItem = original;
  // The history in another window changed while the address bar stayed open.
  localStorage.setItem('bl-history', JSON.stringify([history[123]]));
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'bl-history', storageArea: localStorage }),
  );
  input('bench-1');
  const updated = address.value;
  address.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return { reads, ms, best, titles, updated };
});
check(
  'one history read for seven keys with 3000 entries',
  edit.reads === 1,
  `${edit.reads} read(s), ${edit.ms} ms`,
);
check(
  'repeat visits rank first with the latest title',
  edit.best === 'bench-11.example' && edit.titles.includes('Revisited'),
  JSON.stringify(edit),
);
check(
  'another window changed the history during the edit',
  edit.updated === 'bench-123.example',
  edit.updated,
);
await page.waitForTimeout(450);
check(
  'no delayed connection after dismissal',
  (await page.evaluate(() => window.preconnects.length)) === 0,
);

// A forced search bypasses visits even when its literal text occurs in a title.
const targets = await page.evaluate(async () => {
  const address = document.getElementById('address');
  address.focus();
  address.value = '?private';
  address.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 450));
  return window.preconnects;
});
check(
  'a forced search connects only to the search provider',
  targets.length === 1 &&
    targets[0] === (await page.evaluate(() => window.blTest.addressToLoad('?private'))),
  targets.join(),
);

await browser.close();
finish();
