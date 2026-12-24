// Pinch zoom across page changes, like in Safari and Chrome: a page that comes back (back, forward,
// reload) has the scale and place it was left with, the scale already at pageshow when it comes from
// the back/forward cache; any other page starts at 1. With a touchpad (Ctrl + wheel) and with two
// fingers. A gesture that is still going on when the page changes ends there, and one of the user
// during the load is not undone by its end. Going back from a zoomed page ended the whole engine.
//
//   node tests/core/pinch-history-test.mjs [engine-dir]
import {
  BROWSER,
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

timeLimit();

const page = (name) => `<!doctype html><title>${name}</title>
<body style="margin:0;height:3000px">${name}<script>
const report = (key) => console.log('RESULT ' + key + '=' + JSON.stringify({
  page: '${name}', scale: visualViewport.scale, left: visualViewport.pageLeft, top: visualViewport.pageTop }));
addEventListener('pageshow', (event) => {
  console.log('RESULT persisted=' + event.persisted);
  report('shown');
});
</script>${name === 'slow' ? '<img src="/late">' : ''}`;
const { url: siteURL } = await serve((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/late') return setTimeout(() => res.writeHead(404).end(), 4000);
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(page(url.pathname.slice(1)));
});

const stack = await startStack();
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 800, height: 600 },
  hasTouch: BROWSER === 'chromium',
});
const tab = await context.newPage();
const results = collect(tab);
check('host page starts', await openHost(tab, stack.app({ url: `${siteURL}start` })));
await results.wait('shown');
const origin = await canvasOrigin(tab);
const cdp = BROWSER === 'chromium' ? await context.newCDPSession(tab) : null;

const value = async (key, ms = 20000) => {
  const text = await results.wait(key, ms);
  results.delete(key);
  return text && JSON.parse(text);
};
const viewport = async () => {
  results.delete('now');
  await evalPage(tab, "report('now')");
  return (await value('now')) ?? {};
};
const about = (value, expected) => Math.abs(value - expected) < 0.05 * expected + 1;
const at = (shown, expected) =>
  shown?.page === expected.page &&
  Math.abs(shown.scale - expected.scale) < 0.02 &&
  about(shown.left, expected.left) &&
  about(shown.top, expected.top);
// Until the page of the view is there at this place (WebCore restores it with the first layout
// or at the end of the load)
const comes = async (expected) => {
  let last;
  const found = await waitFor(async () => at((last = await viewport()), expected), 10000);
  return { found, text: JSON.stringify({ last, expected }) };
};
const unzoomed = (name) => ({ page: name, scale: 1, left: 0, top: 0 });

// A gesture around (x, y) in steps of the same factor; between runs while the fingers are down
const GESTURES = {
  async touchpad(x, y, factor) {
    for (let i = 0; i < 6; i++) {
      await tab.evaluate(
        ([x, y, deltaY]) =>
          window.blTest.view().canvas.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY,
              ctrlKey: true,
              clientX: x,
              clientY: y,
              bubbles: true,
              cancelable: true,
            }),
          ),
        [origin.x + x, origin.y + y, (-100 * Math.log(factor)) / 6],
      );
    }
  },
  async touch(x, y, factor, between) {
    const send = (type, distance) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: distance
          ? [-1, 1].map((side, id) => ({
              x: origin.x + x + (side * distance) / 2,
              y: origin.y + y,
              id,
            }))
          : [],
      });
    await send('touchStart', 80);
    // The page answers whether it wants the fingers itself
    await tab.waitForTimeout(400);
    for (let i = 1; i <= 6; i++) {
      if (i === 4) await between?.();
      await send('touchMove', 80 * factor ** (i / 6));
    }
    await send('touchEnd');
  },
};

// Zooms the page and returns where it is then
async function zoom(gesture, factor) {
  await GESTURES[gesture](300, 200, factor);
  let last;
  let before;
  // Two equal answers: the engine took over the end of the gesture
  await waitFor(async () => {
    before = last;
    last = await viewport();
    return last.scale > 1 && last.scale === before?.scale && last.top === before.top;
  }, 10000);
  return last;
}
const go = (step) => tab.evaluate((step) => window.blTest.view()[step](), step);
const open = async (name) => {
  results.delete('shown');
  await load(tab, `${siteURL}${name}`);
  await results.wait('shown');
  results.delete('shown');
};

for (const gesture of cdp ? ['touchpad', 'touch'] : ['touchpad']) {
  for (const cached of [true, false]) {
    const label = `${gesture}, ${cached ? 'back/forward cache' : 'pages loaded again'}`;
    const steps = async (step, expected, text) => {
      results.delete('shown');
      results.delete('persisted');
      // The report first releases what it can, also the cached pages
      if (!cached) await tab.evaluate(() => window.blTest.memory(3));
      await go(step);
      const persisted = await results.wait('persisted', 20000);
      const shown = await value('shown');
      check(
        `${label}: ${text} ${step === 'reload' || !cached ? 'loads the page' : 'takes the page from the cache'}`,
        persisted === String(step !== 'reload' && cached),
        persisted,
      );
      const { found, text: where } = await comes(expected);
      check(`${label}: ${text} shows it at its scale and place`, found, where);
      if (persisted === 'true')
        check(
          `${label}: ${text} has that scale at pageshow`,
          shown?.page === expected.page && Math.abs(shown.scale - expected.scale) < 0.02,
          JSON.stringify({ shown, expected }),
        );
    };

    await open('first');
    const first = await zoom(gesture, 2);
    check(`${label}: the first page is zoomed`, about(first.scale, 2), JSON.stringify(first));
    await open('second');
    check(`${label}: the next page starts at 1`, (await comes(unzoomed('second'))).found);
    // Zoomed page left for one without zoom, and the other way round
    await steps('back', first, 'back');
    await steps('forward', unzoomed('second'), 'forward');
    const second = await zoom(gesture, 3);
    check(`${label}: the second page is zoomed`, about(second.scale, 3), JSON.stringify(second));
    await steps('back', first, 'back from a zoomed page');
    await steps('forward', second, 'forward from a zoomed page');
    await steps('reload', second, 'reload');
    results.delete('shown');
    await evalPage(tab, `location.replace('third')`);
    const { found, text } = await comes(unzoomed('third'));
    check(`${label}: a page in place of the zoomed one starts at 1`, found, text);
  }

  // The fingers are down while the page changes (wheel events afterwards are a new gesture)
  if (gesture === 'touch') {
    await open('fourth');
    await GESTURES.touch(300, 200, 3, () => open('fifth'));
    await tab.waitForTimeout(1000);
    const { found, text } = await comes(unzoomed('fifth'));
    check('touch: the gesture ends with its page', found, text);
    const again = await zoom(gesture, 2);
    check('touch: the next gesture zooms the new page', about(again.scale, 2), again.scale);
  }

  // The user zooms while the page still loads
  await open('slow');
  const before = await zoom(gesture, 1.5);
  const loads = () =>
    tab.evaluate(() => window.blHost.events.filter((event) => event === 'load').length);
  const count = await loads();
  await go('reload');
  await comes(before);
  await zoom(gesture, 2);
  const zoomed = await viewport();
  await waitFor(async () => (await loads()) > count, 20000);
  const { found: stays, text: where } = await comes(zoomed);
  check(
    `${gesture}: the end of a reload leaves the scale of the user`,
    stays && zoomed.scale > before.scale * 1.5,
    where,
  );
}

const crashes = await tab.evaluate(() =>
  window.blHost.events.filter((event) => event.startsWith('crash')),
);
check('the engine runs until the end', !crashes.length, crashes.join());
await browser.close();
finish();
