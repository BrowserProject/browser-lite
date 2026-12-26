// Find in page and sections that are closed: a match in a closed <details>, in hidden=until-found
// or in both, also in a frame, counts like any other, and only the match that is shown opens its
// section: beforematch at the element with the attribute, then the attribute goes, then the page
// scrolls to the match and marks it, as the HTML standard asks of a find command.
//
//   node tests/core/find-test.mjs [engine-dir]
import {
  TIMEOUT,
  check,
  finish,
  launch,
  openHost,
  pageReader,
  serve,
  shownPixel,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 120000);

const GAP = '<div style="height:1500px"></div>';
const FRAME = `<body>${GAP}<details id="inframe"><summary>s</summary>zebra six</details>${GAP}`;
const PAGE = `<!doctype html><title>find</title><body style="margin:0;font:20px/40px sans-serif">
<p>zebra one</p>${GAP}
<div id="found" hidden="until-found">zebra <b>two</b></div>${GAP}
<details id="closed"><summary>summary</summary><p>zebra three</p></details>${GAP}
<div id="outer" hidden="until-found"><details id="inner"><summary>s</summary><i>zebra four</i></details></div>${GAP}
<div id="moved" hidden="until-found">zebra five</div>${GAP}
<iframe id="frame" srcdoc="${FRAME.replaceAll('"', '&quot;')}" style="width:300px;height:200px;border:0"></iframe>
<div hidden>zebra never</div>${GAP}
<script>
  const order = [];
  document.addEventListener('beforematch', (e) => {
    order.push(e.target.id + (e.target.hidden === 'until-found' ? ':closed' : ':open') + Math.round(scrollY));
    // A page that opens the section itself and puts text before the match
    if (e.target.id !== 'moved') return;
    e.target.removeAttribute('hidden');
    e.target.prepend('new text ');
  });
  document.getElementById('closed').addEventListener('toggle', () => order.push('toggle'));
  const byId = (id) => document.getElementById(id);
  const state = () => ({
    order: order.splice(0),
    closed: ['found', 'closed', 'outer', 'inner', 'moved'].filter((id) => byId(id).hidden || (byId(id).localName === 'details' && !byId(id).open)),
    frame: byId('frame').contentDocument.getElementById('inframe').open,
    selected: String(getSelection()),
    y: scrollY,
  });
  // Where the section with this id is in the view
  const topOf = (id) => byId(id).getBoundingClientRect().top;
</script>`;

const { url } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE),
);
const stack = await startStack({ token: 'find-token-0123456789abcdef01234567' });
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 800, height: 600 } });
check('host page starts', await openHost(tab, stack.app({ url })));
await tab.evaluate(() => {
  window.found = [];
  window.blTest.view().on('find', (event) => window.found.push(event));
});
const read = pageReader(tab);
const state = () => read('state()');
check(
  'page loaded',
  await waitFor(
    async () =>
      (await read("document.readyState + byId('frame').contentDocument.readyState")) ===
      'completecomplete',
    TIMEOUT,
  ),
);

async function find(text, options) {
  await tab.evaluate(
    ([text, options]) => {
      window.found.length = 0;
      window.blTest.view().find(text, options);
    },
    [text, options],
  );
  await waitFor(() => tab.evaluate(() => window.found.length > 0));
  await tab.waitForTimeout(300);
  const [event] = await tab.evaluate(() => window.found);
  return { count: `${event?.index}/${event?.matches}`, ...(await state()) };
}
const ALL = 'found,closed,outer,inner,moved';
const inView = async (id) => {
  const top = await read(`topOf('${id}')`);
  return top > -40 && top < 600;
};

let now = await find('zebra');
check('first match: all six count, not one with plain hidden', now.count === '1/6', now.count);
check(
  'first match: sections stay closed, no event',
  now.closed.join() === ALL && !now.order.length && now.y === 0,
  JSON.stringify(now),
);

now = await find('zebra', { again: true });
check(
  'hidden=until-found: beforematch once while closed and before the scroll, then open',
  now.count === '2/6' &&
    now.order.join() === 'found:closed0' &&
    now.closed.join() === 'closed,outer,inner,moved',
  JSON.stringify(now),
);
check(
  'hidden=until-found: the page scrolls to the match',
  now.y > 1000 && (await inView('found')),
  now.y,
);
check('hidden=until-found: the match is selected', now.selected === 'zebra', now.selected);
// The highlight of a match is yellow or, for the shown one, the selection
const highlighted = async () => {
  const y = (await read("topOf('found')")) + 14;
  for (let x = 0; x < 60; x += 2) {
    const [r, g, b] = await shownPixel(tab, x, y);
    if (Math.max(r, g, b) - Math.min(r, g, b) > 60) return true;
  }
  return false;
};
check('hidden=until-found: the match is highlighted', await waitFor(highlighted, 5000));

now = await find('zebra', { again: true });
check(
  'closed <details>: opens without beforematch',
  now.count === '3/6' && now.order.join() === 'toggle' && now.closed.join() === 'outer,inner,moved',
  JSON.stringify(now),
);
check('closed <details>: the page scrolls to the match', await inView('closed'), now.y);

now = await find('zebra', { again: true });
check(
  'details in hidden=until-found: both open',
  now.count === '4/6' &&
    /^outer:closed\d+$/.test(now.order.join()) &&
    now.closed.join() === 'moved',
  JSON.stringify(now),
);
check('details in hidden=until-found: in the view', await inView('outer'), now.y);

now = await find('zebra', { again: true });
check(
  'a page that opens the section and changes it in beforematch: the match is still shown',
  now.count === '5/6' && now.selected === 'zebra' && !now.closed.length && (await inView('moved')),
  JSON.stringify(now),
);

now = await find('zebra', { again: true });
check('closed <details> in a frame: opens', now.count === '6/6' && now.frame, JSON.stringify(now));
check('closed <details> in a frame: in the view', await inView('frame'), now.y);

now = await find('zebra', { again: true });
check('after the last match the first', now.count === '1/6' && now.y < 100, JSON.stringify(now));

await read("byId('moved').hidden = 'until-found'");
await find('zebra', { again: true, backwards: true });
now = await find('zebra', { again: true, backwards: true });
check(
  'backwards: a section closed again opens again',
  now.count === '5/6' && !now.closed.length && (await inView('moved')),
  JSON.stringify(now),
);

await browser.close();
finish();
