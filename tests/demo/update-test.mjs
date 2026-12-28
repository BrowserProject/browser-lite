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
let response = 'changed';
await page.route(stack.origin + '/', (route) => {
  if (route.request().isNavigationRequest() || response === 'same') return route.continue();
  if (response === 'lost') return route.abort();
  return route.fulfill({
    contentType: 'text/html',
    body: '<script type="module" src="./assets/other.js"></script>',
  });
});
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
response = 'same';
await poll();
await notice.waitFor({ state: 'hidden' });
response = 'changed';
await poll();
await notice.waitFor();
response = 'lost';
await restart.click();
await page.getByText(/Cannot reach the update/).waitFor();
check(
  'the old page stays usable when the connection is lost',
  (await read('draft.value')) === 'in progress',
);
response = 'changed';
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
await poll();
check('Later hides the notice', await notice.isHidden());
await browser.close();
finish();
