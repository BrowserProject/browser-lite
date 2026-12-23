// The demo under the Content Security Policy of docs/embedding.md, sent with every response of
// the site like a server sets it for a whole folder: the policy is read from the document, plus
// what the demo's own page needs (apps/demo/README.md, Content Security Policy). A page renders
// with its favicon, the workers and WebAssembly start, WebAssembly of a page runs, a download
// streams through the service worker, a mailto: link goes to the host browser, the print preview
// shows its PDF, the settings open, and nothing is refused.
//
//   node tests/demo/csp-test.mjs [engine-dir]
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  TIMEOUT,
  check,
  finish,
  launch,
  root,
  serve,
  serveDemo,
  timeLimit,
  waitFor,
  watchErrors,
} from '../lib/index.mjs';

timeLimit();

/** The first code block below the heading of a Markdown file, on one line. */
async function codeBlock(file, heading) {
  const text = await readFile(path.join(root, file), 'utf8');
  const [, block] = /```\n([\s\S]*?)```/.exec(text.slice(text.indexOf(`\n## ${heading}\n`))) ?? [];
  return block.replace(/\s+/g, ' ').trim();
}

const directives = (policy) =>
  new Map(policy.split(/;\s*/).map((part) => [part.split(' ')[0], part.split(' ').slice(1)]));

// The demo has no import map
const documented = await codeBlock('docs/embedding.md', 'Content Security Policy');
const policy = directives(documented.replace(/ 'sha256-[^']*'/, ''));
for (const [name, sources] of directives(
  await codeBlock('apps/demo/README.md', 'Content Security Policy'),
))
  policy.set(name, sources);
const CSP = [...policy].map(([name, sources]) => [name, ...sources].join(' ')).join('; ');
console.log(`   CSP: ${CSP}`);

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>`;
// (module (func (export "f") (result i32) i32.const 42))
const WASM = [
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 6, 1,
  4, 0, 65, 42, 11,
];
const PAGE = `<!doctype html><title>Policy</title><link rel="icon" href="/icon.svg">
<style>a { position: absolute; left: 20px; top: 60px; font: 24px sans-serif; } a + a { top: 120px; }</style>
<p>Text</p><a href="/file.bin">File</a><a href="mailto:info@example.com">Mail</a>
<script>WebAssembly.instantiate(new Uint8Array(${JSON.stringify(WASM)}))
  .then(({ instance }) => { document.title = 'Policy ' + instance.exports.f(); })</script>`;
const { url: siteURL } = await serve((req, res) => {
  if (req.url === '/icon.svg')
    return res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(ICON);
  if (req.url === '/file.bin')
    return res
      .writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="file.bin"',
      })
      .end(Buffer.alloc(100000, 7));
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});

const { url } = await serveDemo({ headers: { 'Content-Security-Policy': CSP } });
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 1000, height: 700 },
  acceptDownloads: true,
});
// A PDF shows in a frame like in desktop browsers (headless Chromium has no viewer)
await context.addInitScript(() => {
  Object.defineProperty(Navigator.prototype, 'pdfViewerEnabled', { get: () => true });
  document.addEventListener('securitypolicyviolation', (event) => {
    console.log(`CSP violation: ${event.effectiveDirective} ${event.blockedURI}`);
  });
});
const page = await context.newPage();
watchErrors(page);
const violations = [];
page.on('console', (message) => {
  // Firefox checks its own request of the site's /favicon.ico against the page's policy
  if (/favicon\.ico/.test(message.text())) return;
  if (/Content Security Policy|Refused to|CSP violation/i.test(message.text()))
    violations.push(message.text());
});
const title = () =>
  page.evaluate(() => document.querySelector('#tab-list .tab.active .title')?.textContent ?? '');

await page.goto(`${url}?debug=1&url=${encodeURIComponent(siteURL)}`);
check(
  'the engine starts, a page runs its WebAssembly',
  await waitFor(async () => (await title()) === 'Policy 42', TIMEOUT),
  await title(),
);
check(
  'the tab shows the favicon',
  await waitFor(
    () =>
      page.evaluate(() => {
        const image = document.querySelector('#tab-list .tab.active .icon img');
        return !!image?.complete && image.naturalWidth > 0;
      }),
    20000,
  ),
);
const box = await page.locator('#pages .view, #pages canvas').first().boundingBox();
const download = page.waitForEvent('download', { timeout: 30000 }).catch(() => null);
await page.mouse.click(box.x + 40, box.y + 75);
const file = await download;
check(
  'a download goes through the service worker',
  /\/bl-download\//.test(file?.url() ?? ''),
  file?.url(),
);
await page.mouse.click(box.x + 40, box.y + 135);
check(
  'a mailto: link goes to the host browser',
  await waitFor(
    () =>
      page.evaluate(() =>
        document.getElementById('status').textContent.startsWith('Opened externally: mailto:'),
      ),
    10000,
  ),
);
await page.evaluate(() => window.blTest.eval('window.print()'));
check(
  'the print preview shows the PDF',
  await page
    .locator('#print-preview:not([hidden]) iframe[src^="blob:"]')
    .waitFor({ timeout: 30000 })
    .then(
      () => true,
      () => false,
    ),
);
await page.waitForTimeout(1000);
await page.click('#print-preview .print-close');
await page.click('#menu-button');
await page.locator('#side-panel .panel-menu-item', { hasText: 'Settings' }).click();
await page.waitForTimeout(1000);
check(
  'the profile is on the server',
  await page.evaluate(() => window.blTest.profile.status === 'connected'),
  await page.evaluate(() => window.blTest.profile.status),
);
check('nothing is refused', violations.length === 0, [...new Set(violations)].join(' | '));

await browser.close();
finish();
