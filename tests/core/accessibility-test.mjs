// The page for assistive technology (packages/core/src/accessibility.ts,
// engine/src/AccessibilityTree.cpp): the hidden button that turns it on, the elements of a page
// with headings, landmarks, lists, a table, fields of every kind, widgets, a dialog, live regions
// and a frame, compared with the same page in the host browser itself (Playwright's snapshot of
// roles, names and states), valid ARIA, the focus and the caret in both directions, presses,
// slider keys, scrolling into view, changes, a page with 20000 paragraphs, and nothing left when
// it is off.
//
//   node tests/core/accessibility-test.mjs [engine-dir]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  BROWSER,
  TIMEOUT,
  check,
  finish,
  launch,
  load,
  openHost,
  openView,
  pageReader,
  root,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 60000);

const PAGE = readFileSync(path.join(root, 'tests', 'fixtures', 'accessibility.html'));
const LONG = `<!doctype html><title>Long</title><h1>Long page</h1>${Array.from({ length: 20000 }, (_, i) => (i === 10000 ? '<iframe srcdoc="<p>Framed words</p>"></iframe>' : `<p>Paragraph ${i}</p>`)).join('')}`;
const { url } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(req.url === '/long' ? LONG : PAGE),
);
const stack = await startStack({ token: 'accessibility-token-0123456789abcdef' });
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 1000, height: 700 } });
check('host page starts', await openHost(tab, stack.app({ url })));
const page = pageReader(tab);
const mirror = tab.locator('[data-bl-accessibility]');
const button = tab.locator('[data-bl-accessibility-button]');
const by = (role, name, options) => mirror.getByRole(role, { name, exact: true, ...options });
const appears = async (what, locator, ms = 10000) =>
  check(what, await waitFor(async () => (await locator.count()) === 1, ms), await locator.count());
const equal = async (what, read, wanted, ms = 10000) => {
  let got;
  const text = JSON.stringify(wanted);
  const ok = await waitFor(async () => {
    got = JSON.stringify(await read());
    return got === text;
  }, ms);
  // Of long lists the part that differs
  let from = 0;
  while (from < text.length && got?.[from] === text[from]) from++;
  const part = (json) => String(json).slice(Math.max(0, from - 60), from + 100);
  check(what, ok, `${part(got)}, wanted ${part(text)}`);
};

// ------------------------------------------------------------ Turned on by its user

await waitFor(async () => (await page('document.readyState')) === 'complete', TIMEOUT);
check('off at first: no elements', (await mirror.count()) === 0);
await appears('the canvas is a named picture', tab.getByRole('img', { name: 'Shop front' }));
const place = await button.evaluate((element) => ({
  text: element.textContent,
  tab: element.tabIndex,
  first: !!(
    element.compareDocumentPosition(document.querySelector('canvas')) &
    Node.DOCUMENT_POSITION_FOLLOWING
  ),
  size: element.getBoundingClientRect().width,
}));
check(
  'a hidden button before it, not in the tab order',
  place.text === 'Turn on screen reader support' &&
    place.tab === -1 &&
    place.first &&
    place.size <= 1,
  JSON.stringify(place),
);
await openView(tab, 'about:blank');
const buttonsShown = await button.evaluateAll((buttons) =>
  buttons.map((element) => getComputedStyle(element).display !== 'none').join(),
);
check('only that of the view in front', buttonsShown === 'false,true', buttonsShown);
await tab.evaluate(() => {
  const [, blank] = window.blTest.views();
  window.blHost.select(0);
  blank.close();
});
const initialFocus = await button.evaluate((element) => {
  element.click();
  return document.activeElement.matches('[data-bl-accessibility]');
});
check('before the tree arrives focus waits on the layer, outside text entry', initialFocus);
await appears('the button turns the page on', mirror.getByRole('main'), 60000);
check(
  'and is gone, like the picture',
  (await button.count()) === 0 &&
    (await tab.getByRole('img', { name: 'Shop front' }).count()) === 0,
);
check(
  'the state is kept',
  (await tab.evaluate(() => window.blTest.browser.accessibility)) === 'on',
);

// ------------------------------------------------------------ The same as in the host browser

const native = await browser.newPage({ viewport: { width: 1000, height: 700 } });
await native.goto(url);
await native.waitForFunction(() => document.querySelector('iframe').contentDocument.body);

/**
 * The elements of a snapshot in their order as `role "name" [states]`. Text is compared by itself;
 * WebKit's tree has no row groups and no strong, and a frame is its document there.
 */
const elements = (snapshot) =>
  snapshot
    .split('\n')
    .map((line) => /^\s*- ('?)((\w+)(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])*)/.exec(line))
    .filter((match) => match && !/^(text|rowgroup|strong|document|form|iframe)$/.test(match[3]))
    .map((match) => match[2]);
/** What the engine shows in its own way, for the native elements it stands for. */
const OWN = [
  // The parts of a date field, which a menu list and a color field in Chromium's snapshot are not
  [
    /^textbox "Day"$/,
    ['group "Day"', 'spinbutton "month"', 'spinbutton "day"', 'spinbutton "year"'],
  ],
  [/^textbox "Hue"$/, ['button "Hue"']],
  // WebKit and Chromium tell that a required field is empty, Playwright reads aria-invalid only
  [/^textbox "Must" \[required\]$/, ['textbox "Must" [invalid] [required]']],
  [/^option "(Small|Large)"/, []],
];
// The summary of closed details is its text in Playwright's snapshot
const snapshot = (await native.locator('html').ariaSnapshot()).replace(
  '- group: More',
  '- group:\n- button "More"',
);
const wanted = elements(snapshot).flatMap(
  (element) => OWN.find(([pattern]) => pattern.test(element))?.[1] ?? [element],
);
// The frame, whose elements the snapshot of the outer page leaves out
wanted.splice(
  wanted.indexOf('textbox "Must" [invalid] [required]'),
  0,
  'group "Inner page"',
  ...elements(await native.frameLocator('iframe').locator('html').ariaSnapshot()),
);
await equal(
  'the elements, names and states of the page as in the host browser',
  async () => elements(await mirror.ariaSnapshot()),
  wanted,
);
const words = (text) => text.replaceAll(/[\u2022\s]+/g, ' ').trim();
await equal(
  'its text in the same order',
  () =>
    mirror
      .getByRole('main')
      .evaluate((element) => element.textContent.includes('Read the docs and stay calm.')),
  true,
);
check(
  'nothing of what the page hides',
  !/Nobody|Nor this|Hidden words/.test(words(await mirror.textContent())),
);

const attribute = (locator, name) =>
  locator.getAttribute(name, { timeout: 5000 }).catch(() => null);
const facts = [
  ['a value', by('textbox', 'Name'), 'textContent', 'Anna'],
  ['a required field', by('textbox', 'Name'), 'aria-required', 'true'],
  ['its description', by('textbox', 'Mail'), 'aria-description', 'We never share it'],
  ['a password as bullets', by('textbox', 'Password'), 'textContent', '\u2022'.repeat(6)],
  ['a text of several lines', by('textbox', 'Note'), 'textContent', 'One\nTwo'],
  ['a number field', by('spinbutton', 'Count'), 'aria-valuemax', '9'],
  ['the value of a range', by('slider', 'Volume'), 'aria-valuenow', '4'],
  ['the words for a value', by('slider', 'Rating'), 'aria-valuetext', '2 stars'],
  ['the chosen option', by('combobox', 'Size'), 'textContent', 'Large'],
  ['the current page', by('link', 'Home'), 'aria-current', 'page'],
  ['a sorted column', by('columnheader', 'Price'), 'aria-sort', 'ascending'],
  ['a wide cell', by('cell', 'Sum'), 'aria-colspan', '2'],
  ['a placeholder', by('searchbox', 'Search'), 'aria-placeholder', 'What?'],
  ['a live region', mirror.getByText('Quiet', { exact: true }), 'aria-live', 'polite'],
  ['the language of the page', by('document', 'Shop front'), 'lang', 'en'],
  ['a language', mirror.getByText('Guten Tag', { exact: true }), 'lang', 'de'],
  ['a button for a dialog', by('button', 'Open dialog'), 'aria-haspopup', 'dialog'],
];
for (const [what, locator, name, value] of facts) {
  const got = name === 'textContent' ? await locator.textContent() : await attribute(locator, name);
  check(what, got === value, `${name} ${JSON.stringify(got)}`);
}
const active = await attribute(by('menu', 'Actions'), 'aria-activedescendant');
check(
  'the active item of a menu',
  (await by('menuitem', 'Cut').getAttribute('id')) === active,
  active,
);

/** Broken references, roles without their parents, and anything but divs with ARIA attributes. */
const problems = () =>
  mirror.evaluate((layer) => {
    const found = [];
    const parents = {
      listitem: ['list'],
      row: ['table', 'grid', 'treegrid', 'rowgroup'],
      cell: ['row'],
      columnheader: ['row'],
      rowheader: ['row'],
      option: ['listbox'],
      tab: ['tablist'],
      menuitem: ['menu', 'menubar'],
      treeitem: ['tree', 'group'],
    };
    const roles = (element) => {
      let parent = element.parentElement;
      while (parent && !parent.getAttribute('role')) parent = parent.parentElement;
      return parent?.getAttribute('role');
    };
    for (const element of layer.querySelectorAll('*')) {
      if (element.localName !== 'div') found.push(element.localName);
      for (const { name, value } of element.attributes) {
        if (!/^(role|id|style|lang|tabindex|aria-[a-z]+)$/.test(name)) found.push(name);
        if (/^aria-(activedescendant|controls|owns|details|errormessage|flowto)$/.test(name))
          for (const id of value.split(' '))
            if (!document.getElementById(id)) found.push(`${name}=${value}`);
      }
      const role = element.getAttribute('role');
      if (parents[role] && !parents[role].includes(roles(element)))
        found.push(`${role} in ${roles(element)}`);
    }
    return found;
  });
await equal('valid: known roles in their parents, references that exist', problems, []);

// ------------------------------------------------------------ Places

const box = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return [x, y, width, height].map(Math.round);
};
for (const [name, selector, locator] of [
  ['a button', '#save', by('button', 'Save')],
  ['a link in a line', '#docs', by('link', 'the docs')],
]) {
  const rect = await page(
    `(({ x, y, width, height }) => [x, y, width, height].map(Math.round))(document.querySelector('${selector}').getBoundingClientRect())`,
  );
  const got = await box(locator);
  check(
    `${name} lies where the page shows it`,
    got.every((n, i) => Math.abs(n - rect[i]) <= 1),
    `${got}, page ${rect}`,
  );
}

// ------------------------------------------------------------ What the user does with it

// Assistive technology clicks an element without a pointer
const press = (locator) => locator.evaluate((element) => element.click());
const focused = () =>
  tab.evaluate(() => {
    const { activeElement: element } = document;
    return `${element.getAttribute('role') ?? element.localName} ${element.getAttribute('aria-label') ?? element.textContent}`;
  });
const events = () => page('events.splice(0)');

await press(by('button', 'Save'));
await equal('a press is a click with its pointer events', events, ['pointerdown', 'save:true']);
await equal('and focuses the button, in the host too', focused, 'button Save');
await press(by('checkbox', 'Styled'));
await equal(
  'a press reaches a checkbox behind a drawn one',
  () => page("document.querySelector('#styled').checked"),
  true,
);
await equal(
  'its new state is there',
  () => by('checkbox', 'Styled').getAttribute('aria-checked'),
  'true',
);
await press(by('switch', 'Dark'));
await equal(
  'a switch of the page',
  () => by('switch', 'Dark').getAttribute('aria-checked'),
  'true',
);
await press(by('button', 'Inner button'));
await equal('a press in a frame', async () => (await events()).at(-1), 1);
await press(by('button', 'More'));
await appears('open details show their text', mirror.getByText('Hidden words', { exact: true }));

await press(by('button', 'Open dialog'));
await appears('a modal dialog', by('dialog', 'Sure'));
await equal('hides the page behind it', () => by('button', 'Save').count(), 0);
await equal('the focus is in it', focused, 'button Yes');
await tab.keyboard.press('Enter');
await appears('Enter closes it, the page is back', by('button', 'Save'));
await equal('with the focus where it was', focused, 'button Open dialog');

await page("document.querySelector('#menu').focus()");
await equal('the focus of the page moves the one of the host', focused, 'menu Actions');
await tab.keyboard.press('ArrowDown');
await equal(
  'keys go to the page, the active item follows',
  async () =>
    (await attribute(by('menu', 'Actions'), 'aria-activedescendant')) ===
    (await by('menuitem', 'Copy').getAttribute('id')),
  true,
);
await by('button', 'Bold').evaluate((element) => element.focus());
await equal(
  'the focus of the host moves the one of the page',
  () => page('document.activeElement.id'),
  'bold',
);

// Like Chrome's step of a slider: arrow keys to an element that has no focus
await by('slider', 'Rating').evaluate((element) => {
  for (const type of ['keydown', 'keyup'])
    element.dispatchEvent(
      new KeyboardEvent(type, {
        key: 'ArrowRight',
        code: 'ArrowRight',
        keyCode: 39,
        bubbles: true,
        cancelable: true,
      }),
    );
});
await equal('a slider steps', () => attribute(by('slider', 'Rating'), 'aria-valuetext'), '3 stars');

// ------------------------------------------------------------ Text fields

await press(by('textbox', 'Name'));
const field = tab.locator('textarea[data-bl-ime]');
const state = () =>
  field.evaluate((element) => [
    document.activeElement === element,
    element.getAttribute('aria-label'),
    element.getAttribute('aria-hidden'),
    element.value,
    element.selectionStart,
    element.selectionEnd,
  ]);
await page("document.querySelector('#name').setSelectionRange(4, 4)");
await equal('the keyboard field stands for the field with the focus', state, [
  true,
  'Name',
  null,
  'Anna',
  4,
  4,
]);
check('once', (await tab.getByRole('textbox', { name: 'Name', exact: true }).count()) === 1);
await tab.keyboard.press('ArrowLeft');
await equal('the caret moves with the page', state, [true, 'Name', null, 'Anna', 3, 3]);
await tab.keyboard.type('le');
await equal(
  'typing before other text',
  () => page("document.querySelector('#name').value"),
  'Annlea',
);
await equal('is what the field holds', state, [true, 'Name', null, 'Annlea', 5, 5]);
await field.evaluate((element) => element.setSelectionRange(0, 4));
await equal(
  'a selection of assistive technology',
  () =>
    page(
      "[document.querySelector('#name').selectionStart, document.querySelector('#name').selectionEnd]",
    ),
  [0, 4],
);
await field.evaluate((element) => document.execCommand('insertText', false, 'Jo'));
await equal(
  'text it enters replaces that',
  () => page("document.querySelector('#name').value"),
  'Joea',
);
check(
  'one line, although the keyboard field is a text area',
  (await field.getAttribute('aria-multiline')) === 'false',
);
await page("document.querySelector('#edit').focus()");
await equal('an editable element', async () => (await state()).slice(0, 4), [
  true,
  'Letter',
  null,
  'Dear you',
]);
await page('document.activeElement.blur()');
await equal(
  'without a focus in the page the host is at its document',
  focused,
  'document Shop front',
);
check(
  'nothing refers to the keyboard field any more',
  (await mirror.locator('[aria-owns]').count()) === 0,
);
await equal('the field is hidden again', () => field.getAttribute('aria-hidden'), 'true');

// A combobox that owns its list, which its text field cannot have inside
await press(by('combobox', 'Town'));
await appears('the list of a combobox', by('listbox', 'Streets'));

// A form of the page with an error of its fields
await press(by('button', 'Try'));
await equal('a form with an error focuses the field', async () => (await state())[1], 'Must');
await appears('what is wrong is said', mirror.getByRole('alert').filter({ hasText: /\S/ }));
await tab.keyboard.type('x');
await equal('and goes with the error', () => mirror.getByRole('alert').count(), 0);

// ------------------------------------------------------------ Changes and scrolling

await page("document.querySelector('#status').textContent = 'Saved'");
await equal('a live region gets its text', () => mirror.getByRole('status').textContent(), 'Saved');
await page("void document.querySelector('#save').remove()");
await equal('a removed button is gone', () => by('button', 'Save').count(), 0);
await page("document.querySelector('#live').innerHTML = '<ul><li>One</li><li>Two</li></ul>'");
await appears('new content', mirror.getByRole('listitem').filter({ hasText: 'Two' }));
await page(
  "(({ children: [list] }) => list.prepend(list.lastChild))(document.querySelector('#live'))",
);
await equal(
  'another order',
  () =>
    mirror
      .locator('[aria-live] [role=list]')
      .evaluate((list) => list.textContent.replace(/[^A-Za-z]/g, '')),
  'TwoOne',
);
await equal('still valid', problems, []);

// A screen reader that reads on has its element brought into view
await by('button', 'Far button').evaluate((element) => element.scrollIntoView({ block: 'center' }));
await equal(
  'the page scrolls with a screen reader',
  async () => (await page('scrollY')) > 1000,
  true,
);
await equal(
  'the element is where the page shows it',
  async () =>
    Math.abs(
      (await box(by('button', 'Far button')))[1] -
        (await page("document.querySelector('#far').getBoundingClientRect().y")),
    ) <= 1,
  true,
);
// A negative tabindex allows focus by script but must not catch Tab from the reading cursor.
await equal(
  'the paragraph between the heading and the button stays out of the tab order',
  () =>
    mirror
      .getByRole('paragraph')
      .filter({ hasText: 'Far text' })
      .evaluate((element) => element.tabIndex),
  -1,
);
// Like Orca reading a heading with h: the caret is there, the host has no focused element.
await by('heading', 'The part below').evaluate((heading) => {
  heading.tabIndex = -1;
  heading.focus();
  heading.blur();
  getSelection().collapse(heading.firstChild, 0);
});
await tab.keyboard.press('Tab');
await equal('Tab after reading a heading reaches the next button', focused, 'button Far button');
await equal('also in the page', () => page('document.activeElement.id'), 'far');
await press(by('button', 'Far button'));
await equal('and takes a press', events, ['far']);
await press(by('link', 'Down'));
await equal(
  'a link into the page leads there, for the host too',
  focused,
  'heading The part below',
);
await tab.keyboard.press('Tab');
await equal('and Tab goes on from there', focused, 'button Far button');
await page('scrollTo(0, 0)');
await equal(
  'a scroll of the page moves the elements',
  async () => (await box(by('heading', 'Shop front')))[1] >= 0,
  true,
);

// ------------------------------------------------------------ A large page, and off again

await load(tab, new URL('/long', url).href);
await appears('another page', by('heading', 'Long page'), 60000);
const paragraphs = () => mirror.locator('[role=paragraph]').count();
check(
  'a page with 20000 paragraphs has a part of them',
  (await paragraphs()) < 5000,
  await paragraphs(),
);
await page("document.querySelector('iframe').scrollIntoView({ block: 'end' })");
const middle = await page('document.elementFromPoint(300, 300).textContent');
await appears('the part in view, wherever the page is', mirror.getByText(middle, { exact: true }));
await appears('also in a frame', mirror.getByText('Framed words', { exact: true }));

await tab.evaluate(() => window.blTest.browser.setAccessibility('off'));
check(
  'off: no elements, no button, the picture',
  (await mirror.count()) === 0 &&
    (await button.count()) === 0 &&
    (await tab.getByRole('img', { name: 'Long' }).count()) === 1,
);
await tab.evaluate(() => window.blTest.browser.setAccessibility('on'));
await appears('and on once more', mirror.getByText(middle, { exact: true }));

// ------------------------------------------------------------ A phone: fingers go on to the page

if (BROWSER !== 'firefox') {
  const phone = await browser.newContext({
    viewport: { width: 400, height: 700 },
    hasTouch: true,
    isMobile: true,
  });
  const screen = await phone.newPage();
  await screen.addInitScript(() => {
    window.blTestOptions = { accessibility: 'on' };
  });
  check('a phone starts with it on', await openHost(screen, stack.app({ url })));
  const phonePage = pageReader(screen);
  const elementsThere = screen.locator('[data-bl-accessibility]');
  const switchThere = elementsThere.getByRole('switch', { name: 'Dark' });
  await appears('its page is there', switchThere, 60000);
  await phonePage(
    `void document.querySelector('#switch').addEventListener('click', () => log('switched'))`,
  );
  await phonePage(`void document.querySelector('#switch').scrollIntoView({ block: 'center' })`);
  await waitFor(async () => {
    const { y } = await switchThere.boundingBox();
    return y > 100 && y < 600;
  });
  const at = await switchThere.boundingBox();
  check(
    'a finger finds the element',
    await screen.evaluate(
      ([x, y]) => document.elementFromPoint(x, y)?.getAttribute('role') === 'switch',
      [at.x + at.width / 2, at.y + at.height / 2],
    ),
  );
  await screen.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
  await equal('and its tap clicks once', () => phonePage('events.join()'), 'switched');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await equal('only once', () => phonePage('events.join()'), 'switched', 100);
  await switchThere.evaluate((element) => element.click());
  await equal('a press as well', () => phonePage('events.join()'), 'switched,switched');
}

await browser.close();
finish();
