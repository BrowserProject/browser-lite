// Input and navigation hold the loads of hidden views. A local URL that ResourceLoader::start
// put aside during the hold has no network load to wake it up. Show one such view at once like
// a tab in the demo, leave one in the background until the hold ends, and close a third.
//
//   node tests/core/deferred-local-load-test.mjs [engine-dir]
import { check, finish, launch, openHost, startStack, timeLimit, waitFor } from '../lib/index.mjs';

timeLimit();
const stack = await startStack({ token: 'deferred-local-test-0123456789' });
const browser = await launch();
const page = await browser.newPage();
check('host page starts', await openHost(page, stack.app()));
await page.evaluate(() => {
  const front = window.blTest.view();
  const hidden = (title) => {
    const container = document.createElement('div');
    container.style.cssText = 'width:320px;height:200px';
    document.body.append(container);
    const view = window.blTest.browser.createView({
      container,
      visible: false,
      url: 'data:text/html,<title>' + title + '</title>',
    });
    view.on('load', () => window.finished.push(title));
    return view;
  };
  window.finished = [];
  const off = front.on('title', ({ title }) => {
    if (title !== 'Front') return;
    off();
    window.started = true;
    const shown = hidden('Shown');
    hidden('Background');
    hidden('Closed').close({ force: true });
    shown.setVisible(true);
  });
  front.load('data:text/html,<title>Front</title>');
});
check(
  'the foreground page started the other views',
  await waitFor(() => page.evaluate(() => window.started), 60000),
);
const finished = () => page.evaluate(() => window.finished.slice().sort().join());
await waitFor(async () => (await finished()) === 'Background,Shown', 60000);
check(
  'both loads resumed once, the closed one stayed closed',
  (await finished()) === 'Background,Shown',
  await finished(),
);
await browser.close();
finish();
