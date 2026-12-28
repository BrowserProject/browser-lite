// After commit the wheel belongs to the new document, even while its first layout
// waits for a stylesheet. Check both the document and the frame sent to the host.
import {
  check,
  finish,
  hostEvents,
  launch,
  load,
  near,
  openHost,
  pageReader,
  serve,
  shownPixel,
  startStack,
  timeLimit,
  waitEvent,
  waitFor,
} from '../lib/index.mjs';

timeLimit();
let css;
const { url } = await serve((req, res) => {
  if (req.url.endsWith('.css')) {
    css = res;
    return;
  }
  const dir = req.url === '/rtl' ? 'rtl' : 'ltr';
  const slow = req.url === '/rtl' || req.url === '/ltr';
  if (req.url === '/wide') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html dir="rtl">
      <body style="margin:0"><div style="width:1700px;height:4200px;
      background:linear-gradient(white 625px,#0cf 625px,#0cf 770px,white 770px)">Article</div>`);
    return;
  }
  res
    .writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    .end(`<!doctype html><html dir="${dir}">
    <script>
      window.deltas=[];
      addEventListener('wheel', e => {
        deltas.push(e.deltaY);
        if (e.deltaY===50) e.preventDefault();
      }, {passive:false});
    </script>
    ${slow ? '<link rel="stylesheet" href="/late.css">' : ''}
    <body style="margin:0;height:4000px"><h1>Article</h1>
    <div style="position:absolute;top:625px;width:100%;height:130px;background:#0cf"></div>`);
});
const stack = await startStack();
const browser = await launch();
for (const compositing of [1, 0]) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const read = pageReader(page);
  await openHost(page, stack.app({ url, compositing }));
  await waitEvent(page, 'first-paint');
  await page.mouse.move(300, 300);
  for (const dir of ['ltr', 'rtl']) {
    const label = `${dir}, compositing=${compositing}`;
    css = null;
    await page.evaluate(() => window.blHost.events.splice(0));
    await load(page, url + dir);
    check(label + ' commits', await waitEvent(page, 'commit:'));
    if (!(await waitFor(() => css))) throw new Error('No request for the blocking stylesheet');
    await page.mouse.wheel(0, 50);
    await page.mouse.wheel(0, 625);
    await page.waitForTimeout(200);
    const all = await hostEvents(page);
    const events = all.slice(all.lastIndexOf('commit:') + 1);
    check(
      label + ' waits for layout without scrolling the old frame',
      !events.some((e) => e === 'first-paint' || /^scroll:[1-9]/.test(e)),
      events,
    );
    css
      .writeHead(200, { 'Content-Type': 'text/css', 'Cache-Control': 'no-store' })
      .end('body{color:blue}');
    await waitEvent(page, 'first-paint');
    await waitFor(() => read('scrollY===625'), 5000);
    const state = await read('[scrollX,scrollY,...deltas]');
    check(
      label + ' delivers each wheel once and respects preventDefault',
      String(state) === '0,625,50,625',
      state,
    );
    const received = await hostEvents(page);
    const scrolls = received
      .slice(received.lastIndexOf('commit:') + 1)
      .filter((e) => e.startsWith('scroll:'));
    check(
      label + ' reports the document position to the host',
      scrolls.at(-1) === 'scroll:625:true',
      scrolls,
    );
    check(
      label + ' shows the correct band',
      await waitFor(async () => near(await shownPixel(page, 100, 50), [0, 204, 255]), 3000),
    );
  }
  // No DOM listener. With compositing the scrolling tree handles both axes.
  await page.evaluate(() => {
    window.blHost.events.splice(0);
    window.blTest.view().on('scroll', ({ x, y }) => {
      window.position = [x, y];
    });
  });
  await load(page, url + 'wide');
  await waitEvent(page, 'first-paint');
  await page.mouse.wheel(-230, 625);
  const expected = '-230,625';
  await waitFor(() => read('scrollX === -230 && scrollY === 625'));
  const position = await read(
    '[scrollX,scrollY,document.scrollingElement.scrollLeft,document.scrollingElement.scrollTop]',
  );
  const host = await page.evaluate(() => window.position);
  check(
    `wide rtl, compositing=${compositing} agrees on both axes`,
    String(position) === `${expected},${expected}` && String(host) === expected,
    `${position} host ${host}`,
  );
  check(
    'rtl shows the scrolled band',
    await waitFor(async () => near(await shownPixel(page, 200, 75), [0, 204, 255]), 3000),
  );
  await page.close();
}
await browser.close();
finish();
