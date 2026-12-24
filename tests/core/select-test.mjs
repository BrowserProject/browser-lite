// The open list of a <select> (selectPopup handler): it stays the same one while the page only
// restyles the element (hover, a transition) or writes the same options again, so a press on it is
// not lost. Changed options come as a new request. A choice counts also when the page closed or
// changed the list before it heard of the choice, but only for the option the user saw (its text,
// group and value): wherever it is now, never for another one in its place. No list stays behind; a list the page closed opens
// again, and a second select closes the list of the first.
//
//   node tests/core/select-test.mjs [engine-dir]
import {
  TIMEOUT,
  canvasOrigin,
  check,
  collect,
  evalPage,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 360000);

const PAGE = `<!doctype html>
<html><head><title>Select test</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #sel { position: absolute; left: 20px; top: 20px; width: 240px; height: 30px; transition: background-color .5s; }
  #sel:hover, #sel.on { background-color: #cde; }
  #other { position: absolute; left: 20px; top: 300px; width: 240px; height: 30px; }
  #second { position: absolute; left: 300px; top: 20px; width: 240px; height: 30px; }
</style></head>
<body>
<select id="sel"></select>
<select id="second"><option>A</option><option>B</option></select>
<input id="other">
<script>
  const sel = document.getElementById('sel');
  const other = document.getElementById('other');
  const second = document.getElementById('second');
  const fill = (...names) => {
    sel.replaceChildren(...names.map((name) => new Option(name)));
  };
  sel.addEventListener('change', () => console.log('RESULT change=' + sel.value));
  sel.addEventListener('transitionend', () => console.log('RESULT restyled=1'));
  fill('One', 'Two', 'Three');
  console.log('RESULT ready=1');
</script>
</body></html>`;

const { url: siteURL } = await serve((req, res) => {
  if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
  else res.writeHead(404).end();
});

const browser = await launch();
const stack = await startStack();
const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
const results = collect(page, /RESULT (\w+)=(.*?)(\s+\(|$)/);
check('host page started a browser', await openHost(page, stack.app({ url: siteURL })));
check('page ready', (await results.wait('ready', TIMEOUT)) === '1');
await page.evaluate(() => {
  window.blHost.selectAnswer = 'wait';
});

const requests = () => page.evaluate(() => window.blHost.selectRequests);
const openLists = async () => (await requests()).filter((request) => request.open);
const describe = async () =>
  (await requests()).map(({ items, open }) => `${items.length}${open ? ' open' : ''}`).join(', ');
const result = async (key) => {
  const value = await results.wait(key, 10000);
  results.delete(key);
  return value;
};
const closed = () => waitFor(async () => !(await openLists()).length, 10000);
// A click opens the list, then all of its opening is over
const open = async () => {
  await page.evaluate(() => {
    window.blHost.selectRequests.length = 0;
  });
  results.delete('change');
  const origin = await canvasOrigin(page);
  await page.mouse.click(origin.x + 100, origin.y + 35);
  const shown = await waitFor(async () => (await openLists()).length > 0, 10000);
  await settled();
  return shown;
};
// The page ran its tasks and rendered, and the host has the engine's messages until then
const settled = async () => {
  results.delete('settled');
  await evalPage(
    page,
    "requestAnimationFrame(() => setTimeout(() => console.log('RESULT settled=1'), 50))",
  );
  await results.wait('settled', 10000);
};
// The page runs source right before it hears of the choice. With busy the host is busy in between,
// so the engine has sent the changed list, which the host has not seen when the user chooses.
const chooseAfter = (source, index, busy = 0) =>
  page.evaluate(
    ([source, index, busy]) => {
      window.blTest.eval(source);
      const end = performance.now() + busy;
      while (performance.now() < end);
      window.blHost.answerSelect(index);
    },
    [source, index, busy],
  );

// The same list stays while the page changes nothing in it
check('a click opens the list', await open(), await describe());
check('it opens once', (await requests()).length === 1, await describe());
results.delete('restyled');
await evalPage(page, "sel.classList.add('on')");
await page.mouse.move(600, 500);
await result('restyled');
await settled();
check('restyling the element keeps the list', (await requests()).length === 1, await describe());
await evalPage(page, "fill('One', 'Two', 'Three')");
await settled();
check('the same options again keep the list', (await requests()).length === 1, await describe());

// Changed options come once, also when the page adds them one by one
await evalPage(page, "for (const name of ['Four', 'Five', 'Six']) sel.append(new Option(name))");
await settled();
const [old, changed, ...more] = await requests();
check(
  'changed options come as one new request',
  old.open === false && changed?.open && changed.items.length === 6 && !more.length,
  await describe(),
);
await page.evaluate(() => window.blHost.answerSelect(5));
check('a choice in it reaches the page', (await result('change')) === 'Six');
check('the list closes after the choice', await closed(), await describe());

// The page moves the focus away: the list closes, the choice on its way counts
check('the list opens again', await open(), await describe());
await chooseAfter('other.focus()', 1);
check('a choice counts when the page closed the list', (await result('change')) === 'Two');
check('that list opens again', await open(), await describe());
await evalPage(page, 'other.focus()');
check('the page closes the list by moving the focus', await closed(), await describe());
check('a list the page closed opens again', await open(), await describe());

// The new list for changed options is on its way to the host when the choice arrives
await chooseAfter("sel.append(new Option('Seven'))", 2);
check('a choice counts when the page changed the list', (await result('change')) === 'Three');
await settled();
check('no list stays open after the choice', await closed(), await describe());

// The element without a box closes the list too
check('the list opens once more', await open(), await describe());
await chooseAfter("sel.style.display = 'none'; sel.offsetWidth; sel.style.display = ''", 3);
check('a choice counts when the page hid the element', (await result('change')) === 'Four');
check('a hidden element closes its list', await closed(), await describe());

// Lists that name the same sizes below several headings
const group = (label, kind) =>
  `<optgroup label="${label}"><option value="${kind}-s">Small<option value="${kind}-l">Large</optgroup>`;
const heading = (label, kind) =>
  `<option disabled>${label}<option value="${kind}-s">Small<option value="${kind}-l">Large`;
const html = (text) => `sel.innerHTML = ${JSON.stringify(text)}`;
const GROUPS = html(group('Shirts', 'shirt') + group('Pants', 'pants'));
const HEADINGS = html(heading('Shirts', 'shirt') + heading('Pants', 'pants'));
const day = (label, kind) =>
  `<optgroup label="${label}"><option value="${kind}-9" disabled>9:00<option value="${kind}-10">10:00<option value="${kind}-11">11:00</optgroup>`;
const DAYS = html(day('Mon', 'mon') + day('Tue', 'tue'));
const SWAP_VALUES = `[...sel.options].filter((option) => !option.disabled).forEach((option, i) => {
  option.value = ['pants-s', 'pants-l', 'shirt-s', 'shirt-l'][i];
})`;

// The page changes the options of One, Two, Three (or of another list) while a choice is on its
// way: [what it does, its script, chosen index, the option that counts or none, the other list]
const CHANGES = [
  ['closes and refills the list', "other.focus(); fill('X', 'Y', 'Z')", 1, undefined],
  [
    'hides the element and refills it',
    "sel.style.display = 'none'; sel.offsetWidth; fill('X', 'Y', 'Z'); sel.style.display = ''",
    1,
    undefined,
  ],
  [
    'reuses the element with other options',
    "sel.remove(); fill('X', 'Y', 'Z'); document.body.append(sel)",
    1,
    undefined,
  ],
  [
    'closes the list and adds an option',
    "other.focus(); sel.prepend(new Option('Zero'))",
    1,
    'Two',
  ],
  ['closes the list and writes it again', "other.focus(); fill('One', 'Two', 'Three')", 1, 'Two'],
  ['refills the open list', "fill('X', 'Y', 'Z')", 1, undefined],
  ['writes the open list again', "fill('One', 'Two', 'Three')", 1, 'Two'],
  ['gives the options other texts', "sel.options[1].text = 'Y'", 1, undefined],
  ['adds an option above', "sel.prepend(new Option('Zero'))", 1, 'Two'],
  ['removes an option above', 'sel.options[0].remove()', 2, 'Three'],
  ['moves the option', 'sel.append(sel.options[1])', 1, 'Two'],
  ['removes the option', 'sel.options[1].remove()', 1, undefined],
  ['disables the option', 'sel.options[1].disabled = true', 1, undefined],
  ['disables an option above', 'sel.options[0].disabled = true', 2, 'Three'],
  [
    'writes the list again with an option above disabled',
    "fill('One', 'Two', 'Three'); sel.options[0].disabled = true",
    2,
    'Three',
  ],
  [
    'uses the options below another group',
    `sel.children[0].label = 'Pants'; sel.children[1].label = 'Shirts'; ${SWAP_VALUES}`,
    2,
    'shirt-l',
    GROUPS,
  ],
  [
    'closes the list and uses the options below another group',
    `other.focus(); sel.children[0].label = 'Pants'; sel.children[1].label = 'Shirts'; ${SWAP_VALUES}`,
    2,
    'shirt-l',
    GROUPS,
  ],
  [
    'uses the options below another heading',
    `sel.options[0].text = 'Pants'; sel.options[3].text = 'Shirts'; ${SWAP_VALUES}`,
    2,
    'shirt-l',
    HEADINGS,
  ],
  [
    'adds a group above',
    `sel.insertAdjacentHTML('afterbegin', ${JSON.stringify(group('Hats', 'hat'))})`,
    2,
    'shirt-l',
    GROUPS,
  ],
  [
    'drops the first day and reuses the options, the first of each day disabled',
    `sel.children[0].label = 'Tue'; sel.children[1].label = 'Wed';
    sel.options[0].value = 'tue-9'; sel.options[1].value = 'tue-10'; sel.options[2].value = 'tue-11'`,
    3,
    undefined,
    DAYS,
  ],
  [
    'drops the first day and reuses the options of the day the user chose in',
    `sel.children[0].label = 'Tue'; sel.children[1].remove();
    sel.options[0].value = 'tue-9'; sel.options[1].value = 'tue-10'; sel.options[2].value = 'tue-11'`,
    7,
    'tue-11',
    DAYS,
  ],
  ['writes the list again with one option more', "fill('Zero', 'One', 'Two', 'Three')", 1, 'Two'],
  [
    'reuses the options for a list with one more above',
    `sel.append(new Option('Three'));
    ['Zero', 'One', 'Two'].forEach((text, i) => { sel.options[i].text = text; })`,
    1,
    'Two',
  ],
  ['writes a list with that option twice', "fill('Two', 'One', 'Two')", 1, undefined],
  [
    'marks an option above as sold out',
    "sel.options[0].disabled = true; sel.options[0].text = 'One (sold out)'",
    2,
    'Three',
  ],
  [
    'adds an option and disables one above',
    "sel.options[0].disabled = true; sel.append(new Option('Four'))",
    2,
    'Three',
  ],
];
for (const busy of [0, 500]) {
  for (const [what, source, index, expected, list = "fill('One', 'Two', 'Three')"] of CHANGES) {
    const when = busy ? ', the new list already sent' : '';
    await evalPage(page, list);
    await settled();
    const opened = await open();
    await chooseAfter(source, index, busy);
    await settled();
    check(
      `the page ${what}${when}: ${expected ?? 'nothing'} is chosen`,
      opened && results.get('change') === expected,
      results.get('change'),
    );
    check(`the page ${what}${when}: no list stays open`, await closed(), await describe());
  }
}

await evalPage(page, "fill('One', 'Two', 'Three')");
await settled();

// showPicker() of a second select while the first one is open and keeps the focus
await evalPage(
  page,
  `sel.addEventListener('mousedown', () => setTimeout(() => second.showPicker()), { once: true });
  second.addEventListener('change', () => {
    console.log('RESULT second=' + second.value);
    fill('P', 'Q', 'R');
  });`,
);
await open();
const shown = await waitFor(async () => (await openLists()).at(-1)?.items[1] === 'B', 10000);
check('a second select opens its list', shown, await describe());
check('the first list is closed then', (await openLists()).length === 1, await describe());
await evalPage(page, "console.log('RESULT first=' + sel.matches(':open'))");
check('the first select knows that', (await result('first')) === 'false');
await page.evaluate(() => window.blHost.answerSelect(1));
check('a choice in the second list counts', (await result('second')) === 'B');
await settled();
check('changing the first select opens nothing', await closed(), await describe());
check('one click opens the first list again', await open(), await describe());
await page.evaluate(() => window.blHost.answerSelect(2));
check('a choice in it counts', (await result('change')) === 'R');

await browser.close();
finish();
