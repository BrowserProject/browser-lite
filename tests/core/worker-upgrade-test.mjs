// Shared worker redirects use the policy of the worker script. The page itself has no upgrade policy.
//   node tests/core/worker-upgrade-test.mjs [engine-dir]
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

const certs = makeCerts(path.join(buildDir, 'e2e-certs'));
const site = https.createServer(certs.good, (request, response) => {
  if (request.url.startsWith('/worker.js')) {
    if (request.url.endsWith('?upgrade'))
      response.setHeader('Content-Security-Policy', 'upgrade-insecure-requests');
    return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`
      onconnect = async ({ ports }) => {
        try {
          const response = await fetch('/redirect');
          ports[0].postMessage(await response.text());
        } catch (error) { ports[0].postMessage(error.name); }
      };`);
  }
  if (request.url === '/redirect')
    return response
      .writeHead(302, { Location: `http://127.0.0.1:${site.address().port}/target` })
      .end();
  if (request.url === '/target') return response.end('secure');
  response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>
    const workers = ['upgrade', 'plain'].map(kind => {
      const worker = new SharedWorker('/worker.js?' + kind);
      worker.port.onmessage = ({ data }) => console.log('RESULT ' + kind + '=' + data);
      return worker;
    });
  </script>`);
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
const upgraded = await results.wait('upgrade');
const plain = await results.wait('plain');
check('a shared worker upgrades its redirect', upgraded === 'secure', upgraded);
check('the other worker leaves the redirect alone', plain === 'TypeError', plain);
await browser.close();
finish();
