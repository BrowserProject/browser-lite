// User agent quirks like WebKitGTK (patch 0188, #671): while site specific quirks are on, a site
// of WebKit's list (UserAgentQuirks.cpp) gets the user agent WebKitGTK gives it (Mac platform,
// Chrome or Firefox token), every other site the standard one; a phone host gets the mobile forms
// and loses the quirks WebKitGTK keeps for desktops (yahoo.com). navigator.platform stays. The
// pages are HTML under the site's address (loadHTML), so no network is needed.
//
//   node tests/core/user-agent-quirks-test.mjs [engine-dir]
import {
  check,
  chromiumOnly,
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
const stack = await startStack({ token: 'ua-quirks-token-0123456789abcdef' });
const browser = await launch();

const WEBKIT = 'AppleWebKit/605.1.15 (KHTML, like Gecko)';
const DESKTOP = `Mozilla/5.0 (X11; Linux x86_64) ${WEBKIT} Version/60.5 Safari/605.1.15`;
const MOBILE = `Mozilla/5.0 (Linux; like Android 4.4) ${WEBKIT} Version/60.5 Mobile Safari/605.1.15`;
const MAC = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) ${WEBKIT} Version/60.5 Safari/605.1.15`;
const MAC_MOBILE = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) ${WEBKIT} Version/60.5 Mobile Safari/605.1.15`;
const CHROME = `Mozilla/5.0 (X11; Linux x86_64) ${WEBKIT} Chrome/300.0.0.0 Safari/605.1.15`;
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:300.0) Gecko/20100101 Firefox/300.0';

/** Loads a page under each address and compares navigator.userAgent and navigator.platform. */
async function run(context, label, platform, cases) {
  const page = await context.newPage();
  const results = collect(page);
  check(`${label}: host page starts`, await openHost(page, stack.app({ url: siteURL })));
  for (const [index, [address, expected]] of cases.entries()) {
    const key = `ua${index}`;
    const html = `<script>console.log('RESULT ${key}=' + encodeURIComponent(navigator.userAgent + '|' + navigator.platform))</script>`;
    await page.evaluate(
      ([html, base]) => window.blTest.view().loadHTML(html, base),
      [html, address],
    );
    const value = decodeURIComponent((await results.wait(key, 30000)) ?? '');
    check(`${label}: ${address}`, value === `${expected}|${platform}`, value);
  }
  await page.close();
}

const desktop = await browser.newContext({ viewport: { width: 1000, height: 700 } });
await run(desktop, 'desktop', 'Linux x86_64', [
  ['https://example.org/', DESKTOP],
  ['https://www.paypal.com/', MAC],
  ['https://duckduckgo.com/', MAC],
  ['https://finance.yahoo.com/', MAC],
  ['https://docs.google.com/', CHROME],
  ['https://play.xbox.com/', CHROME],
  ['https://www.rts.ch/', CHROME],
  ['https://bugzilla.redhat.com/', FIREFOX],
  ['https://play.geforcenow.com/', FIREFOX],
  ['https://accounts.google.com/', DESKTOP],
  ['https://www.google.com/maps', DESKTOP],
]);

// A phone host: coarse pointer without hover (Chromium's mobile emulation)
if (chromiumOnly('phone host (isMobile)')) {
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  await run(phone, 'phone', 'Linux aarch64', [
    ['https://example.org/', MOBILE],
    ['https://www.paypal.com/', MAC_MOBILE],
    ['https://finance.yahoo.com/', MOBILE],
    ['https://www.google.com/maps', MOBILE],
  ]);
}

await browser.close();
finish();
