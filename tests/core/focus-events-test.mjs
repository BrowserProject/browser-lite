// The focus events of date, month, week, time and datetime-local fields, whose parts take the focus
// inside: the page gets blur and focusout of the old field, focus and focusin of the new one, with
// relatedTarget and in this order like in every browser, by script, Tab and click. Between the
// parts of a field it gets none.
//
//   node tests/core/focus-events-test.mjs [engine-dir]
import {
  TIMEOUT,
  canvasOrigin,
  check,
  finish,
  launch,
  openHost,
  pageReader,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 60000);

const TYPES = ['date', 'month', 'week', 'time', 'datetime-local'];
const PAGE = `<!doctype html><title>focus events</title>
<style>input, button { display: block; margin: 6px; height: 28px; width: 220px }</style>
<input id="text">${TYPES.map((type) => `<input id="${type}" type="${type}">`).join('')}<button id="button">button</button>
<script>
  const log = [];
  const name = (target) => target.id || target.nodeName;
  for (const type of ['focus', 'blur', 'focusin', 'focusout'])
    document.addEventListener(type, (e) =>
      log.push(type + ':' + name(e.target) + (e.relatedTarget ? '<' + name(e.relatedTarget) : '')), true);
  const focused = () => log.splice(0).join(' ') + ' | ' + name(document.activeElement);
  const byId = (id) => document.getElementById(id);
  const step = (run) => { run(); return focused(); };
</script>`;

const { url } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE),
);
const stack = await startStack({ token: 'focus-events-token-0123456789abcdef' });
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 800, height: 600 } });
check('host page starts', await openHost(tab, stack.app({ url })));
const run = pageReader(tab);
check(
  'page loaded',
  await waitFor(async () => (await run('document.readyState')) === 'complete', TIMEOUT),
);
await tab.evaluate(() => window.blTest.view().focus());

const none = 'BODY';
/** What every browser fires when the focus goes from one element to another. */
const events = (from, to) =>
  [
    from !== none && `blur:${from}${to === none ? '' : `<${to}`}`,
    from !== none && `focusout:${from}${to === none ? '' : `<${to}`}`,
    to !== none && `focus:${to}${from === none ? '' : `<${from}`}`,
    to !== none && `focusin:${to}${from === none ? '' : `<${from}`}`,
  ]
    .filter(Boolean)
    .join(' ') + ` | ${to}`;
const expect = (what, got, wanted) =>
  check(what, got === wanted, got === wanted ? '' : `${got}, wanted ${wanted}`);

for (const type of TYPES) {
  await run('step(() => document.activeElement.blur())');
  const ways = [none, type, 'text', type, 'button', type, 'date', none];
  for (let i = 1; i < ways.length; i++) {
    const [from, to] = [ways[i - 1], ways[i]];
    if (from === to) continue;
    const script = to === none ? 'document.activeElement.blur()' : `byId('${to}').focus()`;
    expect(`script: ${from} to ${to}`, await run(`step(() => ${script})`), events(from, to));
  }
}

// A handler of the page that moves the focus on: no focusin for the field that lost it again
await run(`step(() => byId('text').focus())`);
expect(
  'script: a focus handler of the date field moves the focus on',
  await run(
    `step(() => { byId('date').addEventListener('focus', () => byId('button').focus(), { once: true }); byId('date').focus(); })`,
  ),
  'blur:text<date focusout:text<date focus:date<text blur:date<button focusout:date<button focus:button<date focusin:button<date | button',
);

// Tab steps through the parts of a field without events
for (const key of ['Tab', 'Shift+Tab']) {
  const order = ['text', ...TYPES, 'button'];
  if (key !== 'Tab') order.reverse();
  await run(`step(() => byId('${order[0]}').focus())`);
  const seen = [];
  for (let i = 0; i < 40 && !seen.at(-1)?.endsWith(` ${order.at(-1)}`); i++) {
    await tab.keyboard.press(key);
    await tab.waitForTimeout(50);
    const events = await run('focused()');
    if (!events.startsWith(' ')) seen.push(events);
  }
  expect(
    `${key} through all fields`,
    seen.join(', '),
    order
      .slice(1)
      .map((to, i) => events(order[i], to))
      .join(', '),
  );
}

const origin = await canvasOrigin(tab);
const click = async (id, dx) => {
  const { x, y } = await run(`byId('${id}').getBoundingClientRect()`);
  await tab.mouse.click(origin.x + x + dx, origin.y + y + 14);
  await tab.waitForTimeout(200);
  return run('focused()');
};
await run('step(() => document.activeElement.blur())');
const clicks = [none, 'date', 'text', 'time', 'button', 'date'];
for (let i = 1; i < clicks.length; i++)
  expect(
    `click: ${clicks[i - 1]} to ${clicks[i]}`,
    await click(clicks[i], 14),
    events(clicks[i - 1], clicks[i]),
  );
expect('click on another part of the same field', await click('date', 40), ' | date');

await browser.close();
finish();
