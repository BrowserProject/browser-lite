// The change event of cookieStore (engine/src/CookieJarWasm.cpp, patch 0358): cookies the page itself,
// another tab or a server sets, overwrites and deletes, but not those document.cookie does not show
// (HttpOnly, another path, another host), and nothing for the deletion of a cookie nobody had.
//
//   node tests/core/cookie-change-test.mjs [engine-dir]
import {
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const PAGE = `<!doctype html><title>Cookies</title><script>
const report = (key, value) => console.log('RESULT ' + key + '=' + value);
const pause = () => new Promise((resolve) => setTimeout(resolve, 200));
(async () => {
  if (location.search === '?tab') {
    document.cookie = 'tab=1; path=/';
    return report('tab', 1);
  }
  const seen = [];
  let gone = 0;
  cookieStore.addEventListener('change', ({ changed, deleted }) => {
    seen.push(...changed.map(({ name, value }) => '+' + name + ':' + value), ...deleted.map(({ name }) => '-' + name));
    if (changed.some(({ name }) => name === 'tab')) report('other', 'heard');
  });
  // Rounding could put the end of a cookie without time left just ahead (patch 0368)
  for (let i = 0; i < 2000; i++) {
    document.cookie = 'gone=1; path=/; max-age=0';
    if (document.cookie) gone++;
  }
  report('gone', gone);
  document.cookie = 'nobody=; path=/; max-age=0';
  document.cookie = 'elsewhere=1; path=/elsewhere';
  document.cookie = 'script=1; path=/';
  await pause();
  document.cookie = 'script=2; path=/';
  await pause();
  await cookieStore.set('store', '3');
  await pause();
  await fetch('/set');
  await pause();
  await fetch('/unset');
  await pause();
  document.cookie = 'script=; path=/; expires=Thu, 01 Jan 2015 00:00:00 GMT';
  await pause();
  await cookieStore.delete('store');
  await pause();
  report('seen', seen.join());
  report('left', document.cookie);
})().catch((error) => report('seen', error));
</script>`;
const site = await serve((request, response) => {
  if (request.url === '/set')
    response.setHeader('Set-Cookie', ['server=4; path=/', 'hidden=5; path=/; HttpOnly']);
  // The line that deletes a cookie does not say that it was HttpOnly
  if (request.url === '/unset') response.setHeader('Set-Cookie', 'hidden=; path=/; max-age=0');
  response.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE);
});

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url: site.url }));
const equal = async (what, key, wanted) => {
  const value = await results.wait(key);
  check(what, value === wanted, value);
};
await equal(
  'the page hears what it can see',
  'seen',
  '+script:1,+script:2,+store:3,+server:4,-script,-store',
);
await equal('what is left', 'left', 'server=4');
await equal('cookies without time left are never there', 'gone', '0');
const open = (url) => page.evaluate((url) => void window.blTest.open(url), url);
await open(`${site.url.replace('127.0.0.1', 'localhost')}?tab`);
await results.wait('tab');
await new Promise((resolve) => setTimeout(resolve, 500));
check('nothing of another host', !results.get('other'), results.get('other'));
await open(`${site.url}?tab`);
await equal('what another tab of the site sets', 'other', 'heard');

await browser.close();
finish();
