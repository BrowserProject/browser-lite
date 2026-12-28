// Real viewer under the server's demo CSP. All documents come from this test.
import { readFile } from 'node:fs/promises';
import {
  BROWSER,
  TIMEOUT,
  check,
  collect,
  finish,
  launch,
  screenshot,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();

function guide(url, padding = 0) {
  const text = (x, y, size, words, font = 'R') =>
    `BT /${font} ${size} Tf ${x} ${y} Td (${words}) Tj ET`;
  const stream = (body) => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
  const page = (id) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 610] /Resources << /Font << /R 3 0 R /B 4 0 R >> >> /Contents ${id} 0 R ${id === 7 ? '/Annots [9 0 R]' : ''} >>`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [5 0 R 6 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    page(7),
    page(8),
    stream(`0.07 0.23 0.27 rg 0 0 480 610 re f
    0.98 0.93 0.8 rg
    ${text(34, 562, 11, 'FIELD NOTES     /     01                                       COASTAL WALKS', 'B')}
    ${text(32, 484, 51, 'The North Trail', 'B')}
    ${text(35, 449, 16, 'A two-day walk from the cliffs to the bay.')}
    0.63 0.83 0.82 rg 32 149 416 255 re f
    1 0.77 0.34 rg 309 334 m 309 380 379 380 379 334 c 379 288 309 288 309 334 c f
    0.18 0.52 0.53 rg 32 300 416 -151 re f
    0.99 0.93 0.8 rg 32 165 m 32 358 l 147 309 l 193 244 l 276 223 l 448 175 l 448 149 l 32 149 l f
    0.89 0.42 0.28 rg 32 381 m 132 343 l 204 271 l 245 252 l 151 233 l 32 171 l f
    0.12 0.34 0.36 rg 32 149 m 32 216 l 210 195 l 448 238 l 448 149 l f
    1 0.84 0.48 rg ${text(34, 98, 12, 'DISTANCE', 'B')} ${text(192, 98, 12, 'ASCENT', 'B')} ${text(340, 98, 12, 'TIME', 'B')}
    1 1 1 rg ${text(34, 63, 21, '18 km')} ${text(192, 63, 21, '420 m')} ${text(340, 63, 21, '6 hours')}`),
    stream(`0.07 0.23 0.27 rg ${text(34, 560, 13, 'FIELD NOTES     /     02', 'B')} ${text(34, 489, 36, 'At the bay', 'B')}
    ${text(34, 445, 15, 'The North Trail ends by the lighthouse.')}
    ${text(34, 411, 15, 'Follow the wooden steps down to the water.')}`),
    `<< /Type /Annot /Subtype /Link /Rect [32 54 129 89] /Border [0 0 0] /A << /S /URI /URI (${url}) >> >>`,
  ];
  if (padding) objects.push(stream(' '.repeat(padding)));
  let body = '%PDF-1.4\n';
  const offsets = [];
  for (const object of objects) {
    offsets.push(body.length);
    body += `${offsets.length} 0 obj\n${object}\nendobj\n`;
  }
  const start = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(
    `${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
  );
}

// One page with the words Private walk, made with PyMuPDF, AES-256 and user password trail.
const locked = await readFile(new URL('../fixtures/locked.pdf', import.meta.url));
const requests = [];
const { url } = await serve((req, res) => {
  requests.push(`${req.method} ${req.url}`);
  if (req.url === '/' || req.url === '/end')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(`<title>Walks</title><form method="post" action="/guide"><input name="walk" value="north"></form>
    <script>console.log('RESULT ${req.url === '/' ? 'plugins' : 'end'}='+[navigator.pdfViewerEnabled,navigator.plugins.length,navigator.mimeTypes.length])</script>`);
  if (req.url === '/frames')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(`<style>body{margin:0}iframe,embed,object{display:block;border:0;width:400px;height:190px}</style>
      <iframe src="/one.pdf"></iframe><embed type="application/pdf" src="/two.pdf"><object type="application/pdf" data="/three.pdf">fallback</object>
      <div style="height:900px"></div><iframe src="/below.pdf"></iframe>`);
  if (!req.url.endsWith('.pdf') && req.url !== '/guide') return res.writeHead(404).end();
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${req.url === '/save.pdf' ? 'attachment' : 'inline'}; filename="North Trail.pdf"`,
  });
  if (req.url === '/locked.pdf') return res.end(locked);
  if (req.url === '/large.pdf') return res.end(guide(url, 50 * 1024 * 1024));
  res.end(req.url === '/bad.pdf' ? '%PDF-broken' : pdf);
});
const pdf = guide(`${url}end`);
const stack = await startStack({ app: 'demo', token: 'pdf-viewer-0123456789abcdef' });
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 1200 },
  acceptDownloads: true,
});
await context.addInitScript(() =>
  Object.defineProperty(Navigator.prototype, 'pdfViewerEnabled', { get: () => false }),
);
const tab = await context.newPage();
const results = collect(tab);
const violations = [];
tab.on('console', (msg) => {
  if (/Content Security Policy|Content-Security-Policy|Refused to/i.test(msg.text()))
    violations.push(msg.text().slice(0, 320));
});
const files = [];
tab.on('request', (req) => files.push(req.url()));
await tab.goto(stack.app({ url }));
check(
  'WebKit advertises five plugins',
  (await results.wait('plugins', TIMEOUT)) === 'true,5,2',
  results.get('plugins'),
);
check('viewer not loaded with an HTML page', !files.some((path) => /\/host-[^/]+\.js/.test(path)));
await tab.evaluate(() => window.blTest.eval('document.forms[0].submit()'));
const selector = 'iframe[title="PDF viewer"]';
const frame = tab.frameLocator(selector).first();
const text = frame.locator('.textLayer').first();
const ready = await text
  .getByText('The North Trail', { exact: true })
  .waitFor({ timeout: 30000 })
  .then(
    () => true,
    () => false,
  );
check('POST opens selectable text in an inline viewer', ready, JSON.stringify(requests));
if (!ready) {
  console.log(
    await tab.evaluate(() => [document.body.innerText.slice(-500), window.blTest.view().url]),
  );
  for (const child of tab.frames().slice(1))
    console.log(
      await child
        .evaluate(() => [self.origin, document.body?.innerText.slice(0, 300)])
        .catch(() => null),
    );
  await screenshot(tab, 'pdf-failed');
  await browser.close();
  finish();
}
check('opaque sandbox', await text.evaluate(() => self.origin === 'null'));
check('two pages', (await frame.locator('#pages').textContent()) === '/ 2');
function observePrint() {
  window.print = () => {
    document.body.dataset.printed = document.querySelectorAll('#paper img').length;
    window.dispatchEvent(new Event('afterprint'));
  };
}
await text.evaluate(observePrint);
await tab.evaluate(() => window.blTest.view().print());
check(
  'print prepares both pages inside the sandbox',
  await waitFor(() => text.evaluate(() => document.body.dataset.printed === '2')),
);
await tab.waitForTimeout(500);
await screenshot(tab, `pdf-desktop-${BROWSER}`);
await tab.setViewportSize({ width: 390, height: 844 });
await tab.waitForTimeout(800);
await screenshot(tab, `pdf-phone-${BROWSER}`);
const scale = await frame.locator('#scale').textContent();
const afterPinch = await frame.locator('#scroll').evaluate((scroll) => {
  const touch = (type, span) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    event.touches = span
      ? [
          { clientX: 30, clientY: 200 },
          { clientX: 30 + span, clientY: 200 },
        ]
      : [];
    scroll.dispatchEvent(event);
  };
  touch('touchstart', 200);
  for (let i = 1; i <= 40; i++) touch('touchmove', 200 + i);
  touch('touchend', 0);
  return document.querySelector('#scale').textContent;
});
check(
  'small pinch steps accumulate through lift',
  Math.abs(Number.parseInt(afterPinch, 10) - Number.parseInt(scale, 10) * 1.2) <= 1,
  [scale, afterPinch].join(' to '),
);
await frame.locator('#scale').click();
await frame.locator('#in').click();
check('zoom', scale !== (await frame.locator('#scale').textContent()));
await frame.locator('#scale').click();
await frame.locator('#page').fill('2');
await frame.locator('#page').press('Enter');
const top = () => frame.locator('#scroll').evaluate((scroll) => scroll.scrollTop);
const position = await top();
await tab.evaluate(() => window.blTest.view().setVisible(false));
await tab.waitForTimeout(500);
await tab.evaluate(() => window.blTest.view().setVisible(true));
await tab.waitForTimeout(500);
const restored = await top();
check(
  'fit width keeps the reading position across a hidden tab',
  position > 0 && Math.abs(restored - position) <= 1,
  [position, restored].join(' to '),
);
await frame.locator('#page').fill('1');
await frame.locator('#page').press('Enter');
await frame.locator('#find').click();
await frame.locator('#query').fill('North Trail');
check(
  'find across pages',
  await waitFor(async () => (await frame.locator('#matches').textContent()).endsWith('/ 2')),
);
await frame.locator('#close').click();
const download = tab.waitForEvent('download', { timeout: 15000 });
await frame.locator('#save').click();
const saved = await download;
check(
  'original bytes and name',
  saved.suggestedFilename() === 'North Trail.pdf' && pdf.equals(await readFile(await saved.path())),
);
check(
  'one POST, no replay',
  requests.filter((v) => v.endsWith(' /guide')).join() === 'POST /guide',
);
await frame.locator('.linkAnnotation a').first().click();
check('link opens inside WebKit', (await results.wait('end', 15000)) === 'true,5,2');
const load = (path) => tab.evaluate((target) => window.blTest.load(target), url + path);
await tab.setViewportSize({ width: 1120, height: 820 });
await load('frames');
check(
  'frame, embed and object',
  await waitFor(async () => (await tab.locator(selector).count()) === 3),
  JSON.stringify(requests),
);
for (const item of await tab.locator(selector).all()) {
  const box = await item.boundingBox();
  check('embedded size', box?.width === 400 && box.height === 190, JSON.stringify(box));
}
check(
  'each embedded document renders',
  await waitFor(async () => {
    const items = await tab.locator(selector).all();
    return (
      items.length === 3 &&
      (
        await Promise.all(
          items.map((item) => item.contentFrame().locator('.page canvas').first().isVisible()),
        )
      ).every(Boolean)
    );
  }),
);
await tab.evaluate(() => window.blTest.eval('scrollTo(0,document.body.scrollHeight)'));
check(
  'scroll reveals the last PDF and clips those above',
  await waitFor(
    async () =>
      (await tab.locator(selector).count()) === 4 &&
      (await tab.locator(`${selector}:visible`).count()) === 1,
  ),
);
await tab.evaluate(() => window.blTest.eval('document.querySelectorAll("iframe")[1].remove()'));
check(
  'removing a frame tears down its viewer',
  await waitFor(async () => (await tab.locator(selector).count()) === 3),
);
await load('bad.pdf');
check(
  'broken PDF reports a failure',
  await waitFor(
    async () =>
      (await tab.locator(selector).count()) === 1 &&
      (await frame.getByText('Cannot open this PDF.').isVisible()),
  ),
);
const attachment = tab.waitForEvent('download');
await load('save.pdf');
check('attachment stays a download', (await attachment).suggestedFilename() === 'North Trail.pdf');
await load('locked.pdf');
const password = frame.locator('#password');
await password.evaluate(observePrint);
await tab.evaluate(() => window.blTest.view().print());
await password.fill('wrong');
await password.press('Enter');
check(
  'incorrect password can be retried',
  await waitFor(() => frame.getByText('Incorrect password. Try again.').isVisible()),
);
await password.fill('trail');
await password.press('Enter');
check(
  'password opens the document',
  await waitFor(() => frame.getByText('Private walk').isVisible()),
);
check(
  'print requested before unlock prepares the document after unlock',
  await waitFor(() => password.evaluate(() => document.body.dataset.printed === '1')),
);
if (process.env.BL_PDF_LARGE) {
  await load('large.pdf');
  check(
    '50 MiB PDF',
    await waitFor(
      () => frame.getByText('The North Trail', { exact: true }).first().isVisible(),
      TIMEOUT,
    ),
  );
}
check('no CSP violations', !violations.length, JSON.stringify(violations.slice(0, 3)));
await browser.close();
finish();
