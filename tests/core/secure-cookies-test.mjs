// What a page without TLS may not do to the cookies of the same site with TLS (patches 0351 and 0460): set
// secure ones, replace them, set one of the same name that is sent with them, or feign the prefixes
// __Host- and __Secure- with a cookie without a name. The pages are HTML under the address (loadHTML),
// so no network is needed.
//
//   node tests/core/secure-cookies-test.mjs [engine-dir]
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

const { url: siteURL } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>start</title>'),
);
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url: siteURL }));

let count = 0;
/** Sets cookies in a page under the address and compares what it sees afterwards. */
async function cookies(what, address, lines, wanted) {
  const key = `step${count++}`;
  const html = `<script>
    for (const line of ${JSON.stringify(lines)}) document.cookie = line;
    console.log('RESULT ${key}=' + encodeURIComponent(document.cookie.split('; ').sort().join('; ')));
  </script>`;
  await page.evaluate(
    ([html, address]) => window.blTest.view().loadHTML(html, address),
    [html, address],
  );
  const value = decodeURIComponent((await results.wait(key)) ?? '');
  check(what, value === wanted, value);
}

const parent = 'example.org; Path=/';
await cookies(
  'a page with TLS sets secure cookies',
  'https://shop.example.org/account/',
  ['host=1; Secure; Path=/', `site=1; Secure; Domain=${parent}`, 'deep=1; Secure; Path=/account'],
  'deep=1; host=1; site=1',
);
await cookies(
  'a page without TLS neither replaces nor covers them',
  'http://shop.example.org/account/',
  [
    'host=2; Path=/',
    `host=2; Domain=${parent}`,
    'host=2; Path=/account',
    'host=; Path=/; Max-Age=0',
    'site=2; Path=/',
    'deep=2; Path=/account/orders',
    'own=2; Path=/',
    'own-secure=2; Secure; Path=/',
  ],
  'own=2',
);
await cookies(
  'nor does another host of the site without TLS',
  'http://other.example.org/',
  [`site=2; Domain=${parent}`, 'site=2; Path=/', `host=2; Domain=${parent}`],
  '',
);
await cookies(
  'other hosts, paths and names stay free',
  'http://shop.example.org/',
  ['deep=3; Path=/', 'Host=3; Path=/'],
  'Host=3; deep=3; own=2',
);
await cookies(
  'a cookie without a name feigns no prefix',
  'http://shop.example.org/',
  [
    '=__Host-session=4; Path=/',
    '=__secure-session=4; Path=/',
    '__HOST-session=4; Path=/',
    '=plain; Path=/',
  ],
  'Host=3; deep=3; own=2; plain',
);
await cookies(
  'the secure cookies are as before',
  'https://shop.example.org/account/',
  [],
  'Host=3; deep=1; deep=3; host=1; own=2; plain; site=1',
);
await cookies(
  'and a page with TLS changes them',
  'https://shop.example.org/account/',
  ['host=5; Path=/', 'site=; Max-Age=0; Domain=example.org; Path=/'],
  'Host=3; deep=1; deep=3; host=5; own=2; plain',
);

await browser.close();
finish();
