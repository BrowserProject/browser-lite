// The engine files on later starts, with the service worker of the core (cache-sw.js): each file
// is downloaded once, then the browser's HTTP cache has it, also when the page is reloaded.
// Safari does not use its cache for a request a service worker leaves alone (#771 in
// docs/decisions.md), and it downloaded the engine again on every start.
//
//   node tests/core/engine-cache-test.mjs [engine-dir]
import {
  BROWSER,
  check,
  finish,
  launchProfile,
  openHost,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();
// The engine files are immutable, like in a deployed folder
const stack = await startStack({
  token: 'engine-cache-token-0123456789abcdef',
  front: { cacheControl: 'public, max-age=31536000, immutable' },
});
const url = stack.app();

/** A page of a new profile that records the phases of onProgress. */
async function newPage() {
  const context = await launchProfile();
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.phases = [];
    window.blTestOptions = { onProgress: ({ phase }) => window.phases.push(phase) };
  });
  return page;
}
const page = await newPage();
const phases = (tab = page) => tab.evaluate(() => [...new Set(window.phases)].join(', '));
const controlled = (tab = page) => tab.evaluate(() => !!navigator.serviceWorker.controller);
// Firefox keeps no file above 50 MB: engine.wasm only fits compressed, as it is delivered
const FILES = ['engine.js', 'engine.data', ...(BROWSER === 'firefox' ? [] : ['engine.wasm'])].map(
  (name) => `/engine/${name}`,
);
const counts = () => FILES.map((path) => stack.engineRequests.get(path) ?? 0).join(', ');

check('first start', await openHost(page, url));
check('the service worker controls the page', await waitFor(() => controlled(), 10000));
check('the first start downloads the engine', !counts().includes('0'), counts());
check('onProgress reports the download', (await phases()) === 'download, start', await phases());
const first = counts();

await page.reload();
await page.waitForFunction(() => window.blHost);
await page.evaluate(() => window.blHost.ready);
check(
  'no engine file is downloaded again after a reload',
  counts() === first,
  `${first} -> ${counts()}`,
);
check(
  'onProgress reports no download after a reload',
  (await phases()) === 'start',
  await phases(),
);
await page.goto('about:blank');
check('start in a new visit', await openHost(page, url));
check(
  'no engine file is downloaded again on a new visit',
  counts() === first,
  `${first} -> ${counts()}`,
);
check(
  'onProgress reports no download on a new visit',
  (await phases()) === 'start',
  await phases(),
);
await page.context().close();

// engine.js is in the cache, but Safari has not written it to the disk yet: its resource timing then
// has a transferSize when the service worker answers
const early = await newPage();
await early.goto(stack.app({ manual: '1' }));
await early.evaluate(() => navigator.serviceWorker.register('sw.js'));
await waitFor(() => controlled(early), 10000);
await early.evaluate(async () => (await fetch('/engine/engine.js')).arrayBuffer());
check('start right after engine.js was loaded', await openHost(early, url));
check(
  'onProgress reports no download then',
  (await phases(early)) === 'start',
  await phases(early),
);
await early.context().close();

finish();
