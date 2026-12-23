// Files of lazy/ (engine/src/LazyFiles.cpp) reach the engine once: the fetch ahead of need and the
// read that waits for the file share one request, also where the host's HTTP cache keeps nothing
// (Safari and Firefox often do not answer a synchronous request from it). The bytes are in engine
// memory once they arrived, so the layout that follows reads them without a wait, and a page with
// text in many scripts makes no long engine step out of them.
//
//   node tests/core/lazy-files-test.mjs [engine-dir]
import {
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();
const LATENCY_MS = 60;
// Chinese, Japanese, Korean (groups of 20 slices each), Thai (font and dictionary), Georgian
const { url: pageURL } = await serve((_req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
<title>Scripts</title><body style="font:20px sans-serif">
<p>\u4e2d\u6587\u7ef4\u57fa\u767e\u79d1\uff0c\u81ea\u7531\u7684\u767e\u79d1\u5168\u4e66</p>
<p lang="ja">\u65e5\u672c\u8a9e\u306e\u6587\u7ae0\u3068\u30ab\u30bf\u30ab\u30ca</p>
<p lang="ko">\ud55c\uad6d\uc5b4 \uc704\ud0a4\ubc31\uacfc</p>
<p>\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35\u0e04\u0e23\u0e31\u0e1a</p><p>\u10d2\u10d0\u10db\u10d0\u10e0\u10ef\u10dd\u10d1\u10d0</p>
<script>console.log('RESULT loaded=1')</script>`),
);
const stack = await startStack({
  token: 'lazy-files-token-0123456789abcdef',
  front: { cacheControl: 'no-store', latency: LATENCY_MS },
});
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
check('browser starts', await openHost(page, stack.app({ url: pageURL, log: '1' })));
check('page loaded', (await results.wait('loaded')) === '1');
const arrived = () => results.logs.findIndex((line) => line.includes('Lazy fonts arrived'));
check('the fonts arrive', await waitFor(() => arrived() >= 0, 30000));
await page.waitForTimeout(3000);

const lazy = [...stack.engineRequests].filter(([path]) => path.startsWith('/engine/lazy/'));
const twice = lazy.filter(([, count]) => count > 1).map(([path, count]) => `${path} ${count}`);
check(
  `each lazy file is requested once (${lazy.length} files)`,
  lazy.length > 20 && !twice.length,
  twice.join(', '),
);
const waits = results.logs
  .slice(arrived())
  .map((line) => /\[lazy\] (\S+) \d+ bytes in (\d+) ms on the engine thread/.exec(line))
  .filter((read) => read?.[1].includes('/fonts/'));
check(
  'the layout after their arrival waits for no font',
  waits.length <= 2,
  waits.map(([, path, ms]) => `${path} ${ms} ms`).join(', '),
);

await browser.close();
finish();
