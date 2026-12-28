// A long prompt, a bookmark editor across rotation and permission and sign-in prompts at twice the text size.
// The shrinking window stands in for a phone keyboard like in mobile-test.mjs.
//
//   node tests/demo/compact-dialogs-test.mjs [engine-dir]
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
  watchErrors,
} from '../lib/index.mjs';

timeLimit();

const { url } = await serve((req, res) => {
  if (req.url === '/auth') {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' }).end();
    return;
  }
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      `<!doctype html><meta name="viewport" content="width=device-width"><title>${'Long name '.repeat(60)}</title><p>Example<script>console.log('RESULT ready=yes')</script>`,
    );
});
const stack = await startStack({ app: 'demo', token: 'compact-dialogs-token-0123456789' });
const browser = await launch();
const portrait = { width: 360, height: 740 };
const landscape = { width: 740, height: 360 };
const context = await browser.newContext({
  viewport: portrait,
  hasTouch: true,
  isMobile: BROWSER !== 'firefox',
  colorScheme: 'dark',
  reducedMotion: 'reduce',
});
const page = await context.newPage();
const results = collect(page);
watchErrors(page);
await page.goto(stack.app({ url }));
check('page loaded', (await results.wait('ready', TIMEOUT)) === 'yes');

async function fits(name, selector, bounds) {
  const rect = await page.locator(selector).evaluate((el, bounds) => {
    const { left, top, right, bottom } = el.getBoundingClientRect();
    const box = document.querySelector(bounds).getBoundingClientRect();
    return {
      left,
      top,
      right,
      bottom,
      inside: left >= box.left && top >= box.top && right <= box.right && bottom <= box.bottom,
      overflow: el.scrollWidth - el.clientWidth,
    };
  }, bounds);
  check(name, rect.inside && !rect.overflow, JSON.stringify(rect));
}

await page.evaluate(() =>
  window.blTest.eval("setTimeout(() => prompt('Details '.repeat(200), 'Example'), 0)"),
);
await page.waitForSelector('.bl-page-dialog input');
await page.setViewportSize({ width: 360, height: 300 });
await screenshot(page, `compact-prompt-${BROWSER}`);
await fits('prompt stays inside page', '.bl-page-dialog', '#pages');
await fits('buttons stay inside prompt', '.bl-actions', '.bl-page-dialog');
await page.keyboard.press('Escape');
await page.waitForSelector('.bl-page-dialog', { state: 'hidden' });

await page.setViewportSize(landscape);
await page.locator('#menu-button').tap();
await page.locator('#side-panel .panel-icon', { hasText: 'Bookmark' }).tap();
await page.waitForSelector('#bookmark-bubble');
// The toolbar and its bubble move in a ResizeObserver, after layout.
const settled = () =>
  page.evaluate(
    () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
await page.setViewportSize(portrait);
await settled();
await screenshot(page, `compact-bookmark-${BROWSER}`);
await fits('bookmark fits after rotation', '#bookmark-bubble', 'body');
await page.locator('#bookmark-name').tap();
// Safari keeps the layout viewport and covers the bottom of it. Reproduce the root size
// and keyboard inset that visual-viewport.ts sets.
await page.evaluate(() => {
  document.documentElement.style.height = '320px';
  document.documentElement.style.setProperty('--keyboard-height', '420px');
});
await settled();
await screenshot(page, `compact-covered-${BROWSER}`);
await fits('bookmark fits above a keyboard covering the page', '#bookmark-bubble', 'body');
await page.evaluate(() => {
  document.documentElement.style.height = '';
  document.documentElement.style.removeProperty('--keyboard-height');
});
await page.setViewportSize({ width: 360, height: 220 });
await settled();
await screenshot(page, `compact-editor-${BROWSER}`);
await fits('bookmark fits above keyboard', '#bookmark-bubble', 'body');
await page.locator('.bookmark-done').tap();

await page.setViewportSize({ width: 360, height: 240 });
await page.evaluate(() => {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  for (const size of ['xs', 'sm', 'md', 'lg', 'xl', '2xl']) {
    const name = `--text-${size}`;
    root.style.setProperty(name, `${Number.parseFloat(style.getPropertyValue(name)) * 2}px`);
  }
  window.blTest.eval('navigator.geolocation.getCurrentPosition(() => {})');
});
await page.waitForSelector('.bl-permission-prompt');
await screenshot(page, `compact-permission-${BROWSER}`);
await fits('permission at double text size', '.bl-permission-prompt', 'body');
await page.locator('.bl-permission-prompt .bl-block').tap();

await page.fill('#address', `${url}auth`);
await page.press('#address', 'Enter');
await page.waitForSelector('.bl-login-prompt');
await screenshot(page, `compact-login-${BROWSER}`);
await fits('sign in at double text size', '.bl-login-prompt', 'body');
check(
  'sign in labels and fields fit the width',
  await page.locator('.bl-login-prompt').evaluate((form) => {
    const box = form.getBoundingClientRect();
    return [...form.querySelectorAll('label, input')].every((field) => {
      const { left, right } = field.getBoundingClientRect();
      return left >= box.left && right <= box.right;
    });
  }),
);
await page.locator('.bl-login-prompt .bl-cancel').tap();
await browser.close();
finish();
