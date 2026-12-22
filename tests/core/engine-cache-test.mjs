// The engine files on later starts, with the service worker of the core (media-sw.js): each file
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

const context = await launchProfile();
const page = await context.newPage();
const controlled = () => page.evaluate(() => !!navigator.serviceWorker.controller);
// Firefox keeps no file above 50 MB: engine.wasm only fits compressed, as it is delivered
const FILES = ['engine.js', 'engine.data', ...(BROWSER === 'firefox' ? [] : ['engine.wasm'])].map(
  (name) => `/engine/${name}`,
);
const counts = () => FILES.map((path) => stack.engineRequests.get(path) ?? 0).join(', ');

check('first start', await openHost(page, url));
check('the service worker controls the page', await waitFor(controlled, 10000));
check('the first start downloads the engine', !counts().includes('0'), counts());
const first = counts();

await page.reload();
await page.waitForFunction(() => window.blHost);
await page.evaluate(() => window.blHost.ready);
check(
  'no engine file is downloaded again after a reload',
  counts() === first,
  `${first} -> ${counts()}`,
);
await page.goto('about:blank');
check('start in a new visit', await openHost(page, url));
check(
  'no engine file is downloaded again on a new visit',
  counts() === first,
  `${first} -> ${counts()}`,
);

await context.close();
finish();
