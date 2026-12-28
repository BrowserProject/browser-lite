// Back to a page and its reload scroll to where the page was as soon as it is tall enough, not only
// at its load event (patch 0365): the page arrives in two parts and an image keeps its load event
// waiting. A page from the back/forward cache is at its place already in pageshow, also with
// history.scrollRestoration = 'manual' (patch 0366). A user who scrolls before that stays where they are, and a page with
// 'manual' that loads again stays at the top.
//
//   node tests/core/scroll-restore-test.mjs [engine-dir]
import {
  check,
  evalPage,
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

timeLimit();

const images = new Set();
// How often the page was asked for. The first time it comes at once, then its second
// part waits for release()
let requests = 0;
let release = null;
const site = await serve((request, response) => {
  const { pathname } = new URL(request.url, 'http://site');
  if (pathname === '/slow.png') {
    images.add(response);
    return;
  }
  if (pathname === '/cached') {
    response
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(`<!doctype html><title>Cached</title>
      <script>
        const mode = new URLSearchParams(location.search).get('mode');
        history.scrollRestoration = mode;
        addEventListener('pageshow', ({ persisted }) => {
          if (persisted) window.shown = scrollY;
        });
      </script><body style="margin: 0; height: 5000px">`);
    return;
  }
  if (pathname === '/favicon.ico') {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
  if (pathname === '/other') {
    response.end('<!doctype html><title>Other</title>Other');
    return;
  }
  const manual =
    pathname === '/manual' ? "<script>history.scrollRestoration = 'manual'</script>" : '';
  response.write(
    `<!doctype html><title>Page</title><style>body { margin: 0 }</style>${manual}
    <div style="height: 1200px">First part</div><img src="/slow.png">${' '.repeat(4096)}`,
  );
  const rest = `<div id="rest" style="height: 5000px">Rest</div>
    <script>requestAnimationFrame(() => requestAnimationFrame(() => window.laidOut = true))</script>`;
  if (requests++) release = () => response.end(rest);
  else response.end(rest);
});

const stack = await startStack();
const browser = await launch();

// Opens the page, scrolls it down with the wheel, leaves it (or not) and has it load again. Resolves
// where it is once its second part is there: still without its load event.
async function run(path, again, meanwhile) {
  requests = 0;
  release = null;
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const read = pageReader(page);
  await openHost(page, stack.app({ url: `${site.url}${path}` }));
  // Undefined while the page changes
  const state = async () =>
    (await read('[!!window.rest, Math.round(scrollY), document.readyState, location.pathname]')) ??
    [];
  async function expectStep(name, condition) {
    if (await waitFor(condition)) return;
    const view = await page.evaluate(() => {
      const { canGoBack, loading, pendingURL } = window.blTest.view();
      return { canGoBack, loading, pendingURL };
    });
    throw new Error(
      `${path} ${again}: ${name}, ${await state()}, ${JSON.stringify(view)}, ${requests} requests`,
    );
  }
  await expectStep('first response', async () => (await state())[0]);
  await expectStep('first frame', () => page.evaluate(() => window.blTest.flags.firstPaint));
  await page.mouse.move(400, 300);
  await page.mouse.wheel(0, 2000);
  await expectStep('wheel', async () => (await state())[1] === 2000);
  if (again === 'back') {
    // A host navigation adds a history entry even before the load event. A
    // script navigation would replace it, and a click needs a painted link.
    await load(page, `${site.url}other`);
    await expectStep('left the page', async () => (await state())[3] === '/other');
    await expectStep('history entry', () => page.evaluate(() => window.blTest.view().canGoBack));
    // memory(3) queues the release. Wait for the report before going back.
    const report = page.waitForEvent('console', {
      predicate: (message) => /\[memory\] malloc used/.test(message.text()),
    });
    await page.evaluate(() => window.blTest.memory(3));
    await report;
    await page.evaluate(() => window.blTest.view().back());
  } else await page.evaluate(() => window.blTest.view().reload());
  await expectStep('second request', () => release);
  await expectStep('first part', async () => {
    const [rest, , , pathname] = await state();
    return pathname === `/${path}` && !rest && (await read('!!document.images.length'));
  });
  await meanwhile?.(page, expectStep, read);
  release();
  await expectStep('second part laid out', () => read('window.laidOut'));
  const [, y, ready] = await state();
  await page.close();
  return { y, ready };
}

for (const again of ['back', 'reload']) {
  const { y, ready } = await run('page', again);
  check(
    `${again}: at its place before the load event`,
    y === 2000 && ready !== 'complete',
    `${y} ${ready}`,
  );
}
const user = await run('page', 'back', async (page, expectStep, read) => {
  await expectStep('partial restoration', () => read('scrollY >= 600'));
  await page.mouse.wheel(0, -200);
  await expectStep('user scroll', () => read('scrollY > 0 && scrollY < 600'));
});
check('a user who scrolled meanwhile stays there', user.y > 0 && user.y < 600, user.y);
const manual = await run('manual', 'back');
check('scrollRestoration manual: at the top', manual.y === 0, manual.y);

for (const mode of ['auto', 'manual']) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const read = pageReader(page);
  await openHost(page, stack.app({ url: `${site.url}cached?mode=${mode}` }));
  await waitFor(async () => (await read('document.readyState')) === 'complete');
  await waitFor(() => page.evaluate(() => window.blTest.flags.firstPaint));
  await page.mouse.move(400, 300);
  await page.mouse.wheel(0, 2000);
  await waitFor(async () => (await read('Math.round(scrollY)')) === 2000);
  await evalPage(page, "location.href = '/other'");
  await waitFor(async () => (await read('location.pathname')) === '/other');
  await waitFor(() => page.evaluate(() => window.blTest.view().canGoBack));
  await page.evaluate(() => window.blTest.view().back());
  await waitFor(async () => (await read('location.pathname')) === '/cached');
  await page.waitForTimeout(500);
  const places = await read('[window.shown ?? null, Math.round(scrollY)]');
  check(`cached page, ${mode}: in pageshow and after it`, `${places}` === '2000,2000', places);
  await page.close();
}

await browser.close();
for (const response of images) response.destroy();
finish();
