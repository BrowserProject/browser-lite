// A start that fails: the message offers Try again, which starts the engine in the same page and
// shows the progress of its download; a
// download that breaks off once is tried again without a message; an engine folder that is gone
// from the server (404, a page of an older release) reloads the page once, so the page of the
// current release starts its engine with the session, and only a second 404 shows the message; a
// server that accepts no connection is named in the status line until it does again.
//
//   node tests/demo/start-error-test.mjs [engine-dir]
import { WebSocket } from 'ws';
import {
  TIMEOUT,
  check,
  finish,
  launch,
  serve,
  serveDemo,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT * 4);

const { url: siteURL } = await serve((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1);
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    .end(`<!doctype html><title>${name}</title><p>${name}`);
});
const stack = await startStack({ app: 'demo', token: 'start-error-token-0123456789' });
const browser = await launch();

/** A fresh demo page whose requests of engine.wasm go through `answer(route, count)`. */
async function openDemo(answer) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await context.newPage();
  let count = 0;
  let loads = 0;
  // Not domcontentloaded: Firefox also reports it for the empty page of a new tab
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loads++;
  });
  await page.route(/\/engine\.wasm$/, (route) => answer(route, ++count));
  const text = () => page.evaluate(() => document.getElementById('boot').textContent);
  const boot = (want) =>
    waitFor(
      () =>
        page
          .evaluate(() => (document.getElementById('boot').hidden ? 'hidden' : 'shown'))
          .then(
            (state) => state === want,
            () => false,
          ),
      TIMEOUT,
    );
  const titles = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('#tab-list .tab .title')].map((t) => t.textContent).join('|'),
    );
  return {
    context,
    page,
    text,
    titles,
    count: () => count,
    loads: () => loads,
    started: () => boot('hidden'),
    failed: () =>
      waitFor(
        () =>
          text().then(
            (t) => t.includes('could not start'),
            () => false,
          ),
        TIMEOUT,
      ),
  };
}

// The download fails for good: a message with a way out
{
  let broken = true;
  const demo = await openDemo((route) => (broken ? route.abort() : route.continue()));
  await demo.page.goto(stack.app({ url: `${siteURL}one` }));
  check('a failed download ends in the message', await demo.failed(), await demo.text());
  check('after three tries', demo.count() === 3, demo.count());
  broken = false;
  // Every title of the message from the click on
  await demo.page.evaluate(() => {
    const boot = document.getElementById('boot');
    const title = () => boot.querySelector('.title')?.textContent;
    window.bootTitles = [];
    new MutationObserver(() => window.bootTitles.push(title())).observe(boot, {
      childList: true,
      subtree: true,
    });
    boot.querySelector('button').click();
    window.titleAfterClick = title();
  });
  const shown = await demo.page.evaluate(() => window.titleAfterClick);
  check('Try again replaces the message at once', shown === 'Starting engine…', shown);
  check('Try again starts the engine in the same page', await demo.started());
  const phases = await demo.page.evaluate(() => window.bootTitles);
  check(
    'with the progress of the download',
    phases.some((title) => title.startsWith('Downloading')),
    phases.join('|'),
  );
  check('without a reload', demo.loads() === 1, demo.loads());
  check(
    'and opens the address of the page',
    await waitFor(async () => (await demo.titles()) === 'one', 30000),
    await demo.titles(),
  );
  await demo.context.close();
}

// The download breaks off once
{
  const demo = await openDemo((route, count) => (count === 1 ? route.abort() : route.continue()));
  await demo.page.goto(stack.app({ url: `${siteURL}two` }));
  check('a download that broke off once starts', await demo.started());
  check(
    'with the second try',
    demo.count() === 2 && demo.loads() === 1,
    `${demo.count()} ${demo.loads()}`,
  );
  await demo.context.close();
}

// A crash long after a deploy: the restart finds no engine folder, the reloaded page does
{
  let gone = false;
  // Only the page that asks for the folder once more finds it again
  const demo = await openDemo((route) => {
    const missing = gone;
    gone = false;
    return missing ? route.fulfill({ status: 404, body: 'browser-lite' }) : route.continue();
  });
  await demo.page.goto(stack.app({ url: `${siteURL}three` }));
  check('first start', await demo.started());
  check('its tab', await waitFor(async () => (await demo.titles()) === 'three', 30000));
  await demo.page.waitForTimeout(1500);
  await demo.page.evaluate(() => window.blTest.crash('abort'));
  await demo.page.getByRole('button', { name: 'Restart', exact: true }).waitFor();
  gone = true;
  await demo.page.getByRole('button', { name: 'Restart', exact: true }).click();
  check('a missing engine reloads the page', await waitFor(() => demo.loads() === 2, TIMEOUT));
  check('which starts', await demo.started());
  check(
    'with the session',
    await waitFor(async () => (await demo.titles()).includes('three'), 30000),
    await demo.titles(),
  );
  await demo.context.close();
}

// The engine stays missing: one reload, then the message
{
  const demo = await openDemo((route) => route.fulfill({ status: 404, body: 'browser-lite' }));
  await demo.page.goto(stack.app({ url: `${siteURL}four` }));
  check('an engine that stays missing ends in the message', await demo.failed());
  await demo.page.waitForTimeout(2000);
  check('after one reload', demo.loads() === 2, demo.loads());
  check('which tells the reason', (await demo.text()).includes('404'), await demo.text());
  await demo.context.close();
}

// The one connection the server allows is taken
{
  const { url } = await serveDemo({ policy: { connectionsPerIp: 1 } });
  const other = new WebSocket(`${url.replace('http', 'ws')}wisp/`);
  await new Promise((resolve) => other.once('open', resolve));
  const page = await browser.newPage();
  await page.goto(`${url}?url=about:blank`);
  const status = () => page.evaluate(() => document.getElementById('status').textContent);
  check(
    'a server that accepts no connection is named',
    await waitFor(async () => (await status()).includes('accepts no connection'), TIMEOUT),
    await status(),
  );
  other.close();
  check(
    'until it does',
    await waitFor(async () => !(await status()).includes('accepts no connection'), TIMEOUT),
  );
}

await browser.close();
finish();
