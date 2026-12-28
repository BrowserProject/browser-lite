// The demo finds a changed entry script, also when the server rolls back. A failed
// check on Restart must leave the running engine and the unfinished form alone.
import {
  check,
  finish,
  launch,
  pageReader,
  serve,
  startStack,
  timeLimit,
  TIMEOUT,
} from '../lib/index.mjs';

timeLimit();
const { url } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end('<!doctype html><title>Form</title><input id="draft">'),
);
const stack = await startStack({ app: 'demo', token: 'updates-test-0123456789abcdef' });
const browser = await launch();
const page = await browser.newPage();
// A service worker can take the request before Playwright sees it.
await page.addInitScript(() => {
  const request = window.fetch;
  window.updateResponse = 'changed';
  window.updateRequests = 0;
  window.fetch = async (input, options) => {
    if (input !== './') return request(input, options);
    window.updateRequests++;
    if (window.updateResponse === 'same') return request(input, options);
    if (window.updateResponse === 'lost') throw new TypeError('Offline');
    return new Response('<script type="module" src="./assets/other.js"></script>');
  };
});
const respond = (answer) =>
  page.evaluate((value) => {
    window.updateResponse = value;
  }, answer);
await page.goto(stack.app({ url }));
await page.waitForFunction(
  () => window.blTest?.view()?.title === 'Form' && window.blTest.flags.loaded,
  null,
  { timeout: TIMEOUT },
);
const read = pageReader(page);
await page.evaluate((url) => {
  window.blTest.open(url + 'second');
}, url);
await page.waitForFunction(() => window.blTest.view().title === 'Form');
await page.evaluate(() => window.blTest.eval("draft.value='in progress'"));
const notice = page.locator('#update-notice');
const restart = page.locator('#update-restart');
const poll = () => page.evaluate(() => window.dispatchEvent(new Event('online')));
await poll();
await notice.waitFor();
await respond('same');
await poll();
await notice.waitFor({ state: 'hidden' });
await respond('changed');
await poll();
await notice.waitFor();
await respond('lost');
await restart.click();
await page.getByText(/Cannot reach the update/).waitFor();
check(
  'the old page stays usable when the connection is lost',
  (await read('draft.value')) === 'in progress',
);
await respond('changed');
await Promise.all([page.waitForEvent('domcontentloaded'), restart.click()]);
await page.waitForFunction(
  () => window.blTest?.view()?.title === 'Form' && window.blTest.flags.loaded,
  null,
  { timeout: TIMEOUT },
);
check(
  'acceptance restores the active tab and the other tab',
  await page.evaluate(
    (url) => window.blTest.views().length === 2 && window.blTest.view().url === url + 'second',
    url,
  ),
);
await poll();
await page.click('#update-later');
const calls = await page.evaluate(() => window.updateRequests);
await poll();
check(
  'Later pauses checks',
  (await notice.isHidden()) && (await page.evaluate((n) => window.updateRequests === n, calls)),
);
// Time on the host passes without advancing the engine's timers.
await page.clock.setFixedTime(new Date(Date.now() + 61 * 60 * 1000));
await poll();
await notice.waitFor();
check(
  'the reminder leaves the session running',
  await page.evaluate(() => window.blTest.views().length === 2),
);
await browser.close();
finish();
