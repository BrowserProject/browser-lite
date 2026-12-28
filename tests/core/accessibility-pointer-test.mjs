// Pointers with the support for assistive technology on, on a host with a coarse primary pointer
// (a phone or tablet), where its elements lie over the canvas and take them (decision 964): all
// events the page gets from a mouse, a pen, fingers and the wheel are the same as with the support
// off, in their order and at their places. Hovering, clicks, double clicks and other buttons,
// selecting text, dragging an element, a slider, drawing, a click on a field, a press that leaves
// the view, taps and swipes (pen and swipes only in Chromium, through CDP).
//
//   node tests/core/accessibility-pointer-test.mjs [engine-dir]
import {
  BROWSER,
  TIMEOUT,
  check,
  emulateTouchPoints,
  finish,
  launch,
  load,
  openHost,
  pageReader,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 120000);

const PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><title>Pointers</title>
<style>
  body { margin: 0; height: 3000px; font: 20px/30px monospace; }
  body > * { position: absolute; left: 0; width: 400px; box-sizing: border-box; margin: 0; }
  #menu:hover { background: orange; }
</style>
<button id="area" style="top:0;height:200px;touch-action:none">Area</button>
<p id="text" style="top:200px;height:60px">Some words to select here</p>
<nav id="menu" aria-label="Menu" style="top:260px;height:60px"><a id="link" href="#there">A link</a></nav>
<div id="drag" draggable="true" style="top:320px;height:60px">Drag me</div>
<div id="drop" role="region" aria-label="Drop" style="top:380px;height:60px">Drop here</div>
<input id="range" type="range" min="0" max="100" value="0" aria-label="Range" style="top:440px;height:40px">
<input id="field" aria-label="Field" value="Text" style="top:480px;height:40px">
<p id="last" style="top:520px;height:180px">Last</p>
<script>
  let seen = [];
  const at = (e) => (e.target.id || e.target.nodeName) + ' ' + Math.round(e.clientX) + ',' + Math.round(e.clientY);
  for (const type of 'pointerdown pointerup pointermove pointerover pointerout pointercancel gotpointercapture lostpointercapture mousedown mouseup mousemove mouseover mouseout click auxclick dblclick contextmenu dragstart dragenter drop dragend'.split(' '))
    addEventListener(type, (e) => seen.push([type, at(e), 'b' + e.button, e.buttons, 'n' + e.detail, e.pointerType ?? ''].join(' ')), true);
  addEventListener('wheel', (e) => seen.push('wheel ' + at(e) + ' ' + e.deltaY), { passive: true });
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel'])
    addEventListener(type, (e) => { const [t] = e.changedTouches; seen.push([type, t.target.id, Math.round(t.clientX), Math.round(t.clientY)].join(' ')); }, { passive: true });
  for (const type of ['focusin', 'focusout', 'input', 'change'])
    addEventListener(type, (e) => seen.push(type + ' ' + e.target.id));
  $ = (id) => document.getElementById(id);
  $('drop').addEventListener('dragover', (e) => e.preventDefault());
  $('drag').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'dragged'));
  const state = () => ({
    selection: String(getSelection()), range: $('range').value, hover: $('menu').matches(':hover'),
    focus: document.activeElement.id, hash: location.hash,
  });
</script>`;
const { url } = await serve((_req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE),
);

const stack = await startStack({ token: 'accessibility-token-0123456789abcdef' });
const browser = await launch();
const phone = await browser.newContext({
  viewport: { width: 400, height: 700 },
  hasTouch: true,
  ...(BROWSER === 'firefox' ? {} : { isMobile: true }),
});
await emulateTouchPoints(phone);
const tab = await phone.newPage();
await tab.addInitScript((firefox) => {
  window.blTestOptions = { accessibility: 'off' };
  if (!firefox) return;
  // Playwright emulates no coarse pointer in Firefox
  const { matchMedia } = window;
  window.matchMedia = (query) =>
    query === '(pointer: coarse)'
      ? Object.defineProperty(matchMedia('all'), 'media', { value: query })
      : matchMedia(query);
}, BROWSER === 'firefox');
check('a phone starts', await openHost(tab, stack.app({ url })));
const page = pageReader(tab);
const mirror = tab.locator('[data-bl-accessibility]');
const client = BROWSER === 'chromium' ? await phone.newCDPSession(tab) : null;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A mouse of Playwright, or a pen through CDP. */
const pen = {
  at: [0, 0],
  buttons: 0,
  send(type, more = {}) {
    const [x, y] = this.at;
    return client.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      buttons: this.buttons,
      pointerType: 'pen',
      ...more,
    });
  },
  async move(x, y, { steps = 1 } = {}) {
    const [fromX, fromY] = this.at;
    for (let i = 1; i <= steps; i++) {
      this.at = [fromX + ((x - fromX) * i) / steps, fromY + ((y - fromY) * i) / steps];
      await this.send('mouseMoved');
    }
  },
  async down() {
    this.buttons = 1;
    await this.send('mousePressed', { button: 'left', clickCount: 1 });
  },
  async up() {
    this.buttons = 0;
    await this.send('mouseReleased', { button: 'left', clickCount: 1 });
  },
  async click(x, y) {
    await this.move(x, y);
    await this.down();
    await this.up();
  },
};
const swipe = async (x, from, to) => {
  const touch = (type, y) =>
    client.send('Input.dispatchTouchEvent', { type, touchPoints: y === null ? [] : [{ x, y }] });
  await touch('touchStart', from);
  for (let i = 1; i <= 8; i++) {
    await touch('touchMove', from + ((to - from) * i) / 8);
    await pause(16);
  }
  // Without a fling, whose way depends on the time
  for (let i = 0; i < 8; i++) {
    await touch('touchMove', to);
    await pause(16);
  }
  await touch('touchEnd', null);
};
const drag = async (pointer, [x, y], [toX, toY]) => {
  await pointer.move(x, y);
  await pointer.down();
  await pointer.move(toX, toY, { steps: 6 });
  await pointer.up();
};

const { mouse } = tab;
const gestures = {
  'a mouse that moves': async () => {
    // Give the engine each move before sending the next. Under load the host can
    // coalesce intermediate points differently on the two passes.
    let x = 60;
    let y = 40;
    await mouse.move(x, y);
    for (const [toX, toY, steps] of [
      [300, 160, 8],
      [300, 290, 4],
      [200, 600, 2],
    ]) {
      for (let i = 1; i <= steps; i++) {
        await page('seen.length');
        await mouse.move(x + ((toX - x) * i) / steps, y + ((toY - y) * i) / steps);
      }
      x = toX;
      y = toY;
    }
  },
  'a mouse that stays over a menu': () => mouse.move(300, 290),
  'a click at a place of an area': () => mouse.click(60, 40),
  'a click of the mouse on a link': () => mouse.click(20, 275),
  'a double click on a word': () => mouse.dblclick(80, 215),
  'the other buttons': async () => {
    await mouse.click(60, 40, { button: 'middle' });
    await mouse.click(200, 90, { button: 'right' });
  },
  'selecting text': () => drag(mouse, [2, 215], [122, 215]),
  'dragging an element': () => drag(mouse, [60, 350], [200, 410]),
  'a slider': () => drag(mouse, [10, 460], [200, 460]),
  'drawing over other elements': () => drag(mouse, [60, 40], [390, 600]),
  'a click on a field': () => mouse.click(150, 500),
  'the wheel': async () => {
    await mouse.move(200, 600);
    if (client || BROWSER === 'firefox') await mouse.wheel(0, 100);
  },
  'a tap on an area': () => tab.touchscreen.tap(60, 40),
  'a tap on a link': () => tab.touchscreen.tap(20, 275),
  'a tap on a field': () => tab.touchscreen.tap(150, 500),
};
if (client)
  Object.assign(gestures, {
    'a pen that hovers and clicks': async () => {
      await pen.move(60, 290);
      await pen.move(300, 160, { steps: 6 });
      await pen.click(70, 50);
    },
    'drawing with a pen': () => drag(pen, [60, 40], [300, 180]),
    'selecting text with a pen': () => drag(pen, [2, 215], [122, 215]),
    'a finger that draws': () => swipe(200, 60, 180),
    'a finger that scrolls': () => swipe(200, 650, 550),
  });

let round = 0;
/** What the page gets of the gestures with these names, each on the page loaded anew. */
async function record(state, names) {
  await tab.evaluate((state) => window.blTest.browser.setAccessibility(state), state);
  const found = {};
  for (const name of names) {
    await mouse.move(200, 250);
    await load(tab, new URL(`/?${state}${++round}`, url).href);
    await waitFor(
      async () =>
        (await page('location.search + document.readyState')) === `?${state}${round}complete`,
      TIMEOUT,
    );
    if (state === 'on')
      await waitFor(
        async () => (await mirror.getByRole('button', { name: 'Area' }).count()) === 1,
        30000,
      );
    await pause(300);
    await page('void (seen = [])');
    await gestures[name]();
    // Until nothing more comes
    let count = -1;
    await waitFor(async () => {
      const last = count;
      count = await page('seen.length');
      await pause(300);
      return count === last;
    }, 10000);
    found[name] = {
      seen: await page('seen'),
      state: await page('state()'),
      y: await page('Math.round(scrollY)'),
      cursor: await tab.evaluate(() => {
        const element = document.elementFromPoint(20, 275);
        return element && getComputedStyle(element).cursor;
      }),
    };
  }
  return found;
}
const lines = ({ seen, ...rest }) => [...seen, JSON.stringify(rest)];
const difference = (name) => {
  const [wanted, got] = [lines(off[name]), lines(on[name])];
  const at = [...Array(Math.max(wanted.length, got.length)).keys()].find(
    (i) => wanted[i] !== got[i],
  );
  const part = (list) => JSON.stringify(list.slice(Math.max(0, at - 1), at + 4));
  return at === undefined ? '' : `at ${at}: ${part(got)}, wanted ${part(wanted)}`;
};
const names = Object.keys(gestures);
const off = await record('off', names);
const on = await record('on', names);
check(
  'with the support on its elements lie under the pointer',
  await tab.evaluate(() => !!document.elementFromPoint(60, 40).closest('[data-bl-accessibility]')),
);
// Playwright's Firefox sends the host itself a move that is off by the height of its toolbar now and then
// (60,124 instead of 60,40), also with the support off. And a wheel nobody can cancel reaches the page after
// the compositor scrolled, under load over what lies there by then
for (let i = 0; i < 3; i++) {
  const again = names.filter(difference);
  if (!again.length) break;
  console.log(`     once more: ${again.join(', ')}`);
  Object.assign(off, await record('off', again));
  Object.assign(on, await record('on', again));
}
const click = 'a click at a place of an area';
check(
  'the click starts at the requested coordinates',
  off[click].seen.some((line) => line.startsWith('pointermove area 60,40 ')),
  JSON.stringify(off[click].seen),
);
for (const name of names)
  check(
    `${name}: the same ${off[name].seen.length} events`,
    off[name].seen.length > 0 && !difference(name),
    difference(name),
  );
const expect = (name, what, ok) => check(`${name}: ${what}`, ok, JSON.stringify(on[name].state));
expect(
  'a mouse that stays over a menu',
  'it is hovered',
  on['a mouse that stays over a menu'].state.hover,
);
expect('selecting text', 'text is selected', on['selecting text'].state.selection.length > 5);
expect('a slider', 'it moves', Number(on['a slider'].state.range) > 30);
expect('a click on a field', 'it has the focus', on['a click on a field'].state.focus === 'field');
expect(
  'dragging an element',
  'it is dropped',
  on['dragging an element'].seen.some((line) => line.startsWith('drop drop')),
);

await browser.close();
finish();
