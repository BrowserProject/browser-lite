// A page that hides its body until a script or a timer shows it, like the snippets of A/B testing
// tools (20min.ch), paints before the long task that waits behind them (patch 0256,
// WebView::hiddenPageMayShow). `script`: two async scripts are ready, the first posts the
// message whose handler takes 2.5 s, the second shows the page; the mouse moves all the time, so
// the scripts run in two passes. `timer`: a timer shows the page that came due while a deferred script
// ran, before that script posted the message, and an older message waits too. Before, the message
// ran first and the page came into view after it.
//
//   node tests/core/hidden-page-paint-test.mjs [engine-dir]
import {
  check,
  collect,
  finish,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const LONG = 2500;
const TEXT = 'A page with enough text to count as content. '.repeat(20);
const page = (body) => `<!doctype html><title>Hidden</title>
<style id="hide">body { opacity: 0 !important }</style>
<script>
const busy = (ms) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};
const show = () => document.getElementById('hide')?.remove();
const channel = new MessageChannel();
channel.port2.onmessage = () => {
  const start = performance.timeOrigin + performance.now();
  busy(${LONG});
  console.log('RESULT block=' + start + '/' + (performance.timeOrigin + performance.now()));
};
</script>
${body}<p>${TEXT}</p>`;

const pages = {
  script: page(`<script>
    for (const src of ['/message.js', '/show.js'])
      document.head.append(Object.assign(document.createElement('script'), { src }));
    // Both arrive meanwhile, once the engine laid out the hidden page
    setTimeout(() => busy(800), 200);
  </script>`),
  timer: page(`<script>setTimeout(show, 500)</script><script defer src="/late.js"></script>`),
};
const scripts = {
  'message.js': 'channel.port1.postMessage(0); busy(200);',
  'show.js': 'show();',
  'late.js': `postMessage('older', '*'); busy(900); channel.port1.postMessage(0);`,
};
const { url: siteURL } = await serve((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1);
  const type = pages[name] ? 'text/html' : 'text/javascript';
  res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
  // The async scripts wait for the page's long task
  const wait = name === 'message.js' || name === 'show.js' ? 600 : 0;
  setTimeout(() => res.end(pages[name] ?? scripts[name] ?? ''), wait);
});

const stack = await startStack({ token: 'hidden-page-token-0123456789abcd', allowLocal: true });
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 800, height: 600 } });
const results = collect(tab);
check('host page starts', await openHost(tab, stack.app()));
await tab.evaluate(() => {
  window.blTest.view().on('first-paint', () => {
    window.paintedAt ??= performance.timeOrigin + performance.now();
  });
});

for (const name of Object.keys(pages)) {
  results.delete('block');
  await tab.evaluate(() => {
    window.paintedAt = undefined;
  });
  let loading = true;
  const moves = (async () => {
    for (let x = 100; loading; x = 100 + ((x + 7) % 500)) {
      await tab.mouse.move(x, 300);
      await tab.waitForTimeout(20);
    }
  })();
  await load(tab, siteURL + name);
  const [start, end] = (await results.wait('block', 30000)).split('/').map(Number);
  await tab.waitForFunction(() => window.paintedAt);
  loading = false;
  await moves;
  const painted = await tab.evaluate(() => window.paintedAt);
  check(
    `${name}: the page paints before the long task`,
    painted < end - LONG / 2,
    `painted ${Math.round(painted - start)} ms after the long task began, which took ${Math.round(end - start)} ms`,
  );
}

await browser.close();
finish();
