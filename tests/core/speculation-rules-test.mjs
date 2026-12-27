// Speculation rules (patch 0361): the links that a rule's URL patterns match are prefetched, the
// others not, also after the base URL changed; those of a moderate rule only when pressed. Many links
// with many patterns do not slow down style changes (after each one all were matched again, every
// pattern compiled anew for every link).
//
//   node tests/core/speculation-rules-test.mjs [engine-dir]
import https from 'node:https';
import path from 'node:path';
import { makeCerts } from '../fixtures/certs.mjs';
import {
  buildDir,
  check,
  collect,
  finish,
  launch,
  openHost,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const LINKS = 1000;
const PATTERNS = 40;
const PAGE = `<!doctype html><title>Rules</title><base href="/one/"><body><script>
const report = (key, value) => console.log('RESULT ' + key + '=' + value);
const rules = (where, eagerness) => {
  const script = document.createElement('script');
  script.type = 'speculationrules';
  script.textContent = JSON.stringify({ prefetch: [{ source: 'document', where, eagerness }] });
  document.body.append(script);
};
const link = (href) => {
  const a = document.createElement('a');
  a.href = href;
  a.textContent = href;
  document.body.append(a, ' ');
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The time of 10 style changes of all links
const changes = async () => {
  const start = performance.now();
  for (let i = 0; i < 10; i++) {
    document.body.style.color = i % 2 ? 'red' : 'blue';
    document.body.offsetWidth;
    await null;
  }
  return Math.round(performance.now() - start);
};
(async () => {
  for (let i = 0; i < ${LINKS}; i++) link('/article/' + i);
  document.body.offsetWidth;
  await changes();
  report('without', await changes());
  const never = Array.from({ length: ${PATTERNS} }, (_, i) => ({ href_matches: '/never' + i + '/*/:id([0-9]+)' }));
  rules({ or: [...never, { href_matches: '/tap/*' }] }, 'moderate');
  await null;
  report('ms', await changes());
  link('/tap/1');
  link('/tap/2');
  await pause(200);
  document.body.lastElementChild.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  link('wanted');
  link('other');
  rules({ href_matches: 'wanted' }, 'immediate');
  await pause(500);
  document.querySelector('base').href = '/two/';
  await pause(1000);
  report('done', 1);
})().catch((error) => report('done', error));
</script>`;
const prefetched = [];
// Only https pages are prefetched
const certs = makeCerts(path.join(buildDir, 'e2e-certs'));
const site = https.createServer(certs.good, (request, response) => {
  if (request.headers['sec-purpose'] === 'prefetch') prefetched.push(request.url);
  response.writeHead(200, { 'Content-Type': 'text/html' }).end(request.url === '/' ? PAGE : 'page');
});
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
await page.addInitScript((pem) => {
  window.blTestOptions = { engine: { extraCA: pem } };
}, certs.ca);
const results = collect(page);
await openHost(page, stack.app({ url: `https://127.0.0.1:${site.address().port}/` }));
const done = await results.wait('done');
check('the page ran', done === '1', done);
check(
  'the links the rule matches are prefetched',
  prefetched.sort().join() === '/one/wanted,/tap/2,/two/wanted',
  prefetched.join(),
);
const ms = Number(results.get('ms'));
const without = Number(results.get('without'));
check(
  `${LINKS} links and ${PATTERNS} patterns: style changes cost what they cost without rules`,
  ms < without * 2 + 500,
  `${ms} ms, without rules ${without} ms`,
);

await browser.close();
finish();
