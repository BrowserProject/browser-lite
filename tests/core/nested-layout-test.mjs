// Run the same page as the Safari device check on a fresh engine and after a reload.
import { readFileSync } from 'node:fs';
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
const html = readFileSync(new URL('../fixtures/nested-layout.html', import.meta.url));
const { url } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
});
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
check('host starts', await openHost(page, stack.app({ url })));
check('nested blocks lay out between frames', (await results.wait('layout')) === 'passed');
results.delete('layout');
await page.evaluate(() => window.blTest.view().reload());
check('nested blocks after reload', (await results.wait('layout')) === 'passed');
await browser.close();
finish();
