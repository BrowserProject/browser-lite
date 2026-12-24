// Small cases of what ended the engine in random use (stress.mjs): each page runs its case, then
// the engine still answers. A new engine per case, so one does not hide the next.
//
//   node tests/core/stress-cases-test.mjs [engine-dir] [case]
import {
  check,
  collect,
  evalPage,
  finish,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitFor,
  wav,
} from '../lib/index.mjs';

timeLimit();

const TONE = wav(120);
// [what happens, the page, what the host does then]. The page logs RESULT done=1 when it is over.
const CASES = {
  // Data for the player arrives while the page is held until the answer of the next one. That one
  // takes the player away, and going back brings what the player had reported.
  media: [
    'back to a page left while its audio loaded',
    `<script>
      const audio = new Audio('/tone.wav?ms=1000');
      audio.preload = 'auto';
      audio.load();
      onload = () => console.log('RESULT loaded=1');
      onpageshow = (event) => event.persisted && setTimeout(() => console.log('RESULT done=1'), 500);
    </script>`,
    async (page, results, url) => {
      await results.wait('loaded', 40000);
      await load(page, `${url}next?ms=2500`);
      await results.wait('next', 40000);
      await page.evaluate(() => window.blTest.view().back());
    },
  ],
  // A script that is only data has no result when it is stopped while it is read. Several, so the
  // navigation of the user comes in the middle of one.
  data: [
    'a page left while a script of only data runs',
    `<script>
      const text = 'window.data=[' + '"some text",'.repeat(3e6) + '0]';
      const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
      for (let i = 0; i < 8; i++) document.head.append(Object.assign(document.createElement('script'), { src: url }));
      document.querySelector('script[src]').onload = () => console.log('RESULT reading=1');
    </script>`,
    async (page, results, url) => {
      await results.wait('reading', 40000);
      await load(page, `${url}next?ms=0`);
      await results.wait('next', 40000);
      await evalPage(page, "console.log('RESULT done=1')");
    },
  ],
  intercept: [
    'an intercepted navigation whose handler empties the document',
    `<script>
      navigation.addEventListener('navigate', (event) =>
        event.intercept({ handler: async () => document.documentElement.remove() }));
      navigation.addEventListener('navigatesuccess', () => console.log('RESULT done=1'));
      onload = () => navigation.navigate('#next');
    </script>`,
  ],
};

const html = { 'Content-Type': 'text/html; charset=utf-8' };
const { url: siteURL } = await serve((req, res) => {
  const url = new URL(req.url, 'http://x');
  const name = url.pathname.slice(1);
  const later = (headers, body) =>
    setTimeout(() => res.writeHead(200, headers).end(body), Number(url.searchParams.get('ms')));
  // The start of the sound, the rest never comes
  if (name === 'tone.wav')
    return setTimeout(
      () =>
        res
          .writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': TONE.length })
          .write(TONE.subarray(0, TONE.length / 2)),
      Number(url.searchParams.get('ms')),
    );
  if (name === 'next')
    return later(html, "<!doctype html>next<script>console.log('RESULT next=1')</script>");
  if (!CASES[name]) return res.writeHead(404).end();
  res.writeHead(200, html).end(`<!doctype html><title>${name}</title><body>${CASES[name][1]}`);
});

const stack = await startStack();
const browser = await launch();
for (const [name, [what, , act]] of Object.entries(CASES)) {
  if (process.argv[3] && process.argv[3] !== name) continue;
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const results = collect(page);
  await openHost(page, stack.app({ url: 'about:blank' }));
  await page.evaluate(() => {
    window.blHost.dialogMode = 'async';
    window.blHost.dialogDelay = 1500;
  });
  await load(page, `${siteURL}${name}`);
  await act?.(page, results, siteURL).catch(() => {});
  const done = await results.wait('done', 30000);
  await evalPage(page, "console.log('RESULT answers=1')").catch(() => {});
  const answers = await waitFor(() => results.has('answers'), 10000);
  check(`${what}: the engine goes on`, done !== null && answers);
  await page.close();
}
await browser.close();
finish();
