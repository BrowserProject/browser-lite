// Without an installed viewer WebKit does not offer PDF and navigations download.
import {
  check,
  finish,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
  waitEvent,
  waitFor,
} from '../lib/index.mjs';

timeLimit();
const { url } = await serve((req, res) => {
  if (req.url === '/inline.pdf')
    return res
      .writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline' })
      .end('%PDF-1.4\n%%EOF\n');
  res
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(
      '<script>document.title=[navigator.pdfViewerEnabled,navigator.plugins.length,navigator.mimeTypes.length].join()</script>',
    );
});
const stack = await startStack();
const browser = await launch();
const tab = await browser.newPage();
await tab.addInitScript(() => {
  window.blTestOptions = { pdfViewer: false };
});
check('core starts', await openHost(tab, stack.app({ url })));
check('no viewer advertised', await waitEvent(tab, 'title:false,0,0'));
await load(tab, url + 'inline.pdf');
check(
  'an inline PDF downloads',
  await waitFor(() =>
    tab.evaluate(() =>
      window.blHost.downloads.some(
        (d) => d.filename === 'inline.pdf' && d.text?.startsWith('%PDF'),
      ),
    ),
  ),
);
await browser.close();
finish();
