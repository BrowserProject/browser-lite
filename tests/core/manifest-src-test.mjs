// CSP source lists are parsed even when this port does not fetch application manifests.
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
const { url } = await serve((_request, response) => {
  response
    .writeHead(200, {
      'Content-Type': 'text/html',
      'Content-Security-Policy': "manifest-src 'self'; manifest-src 'none'; unknown-src 'none'",
    })
    .end('<!doctype html><script>console.log("RESULT parsed=yes")</script>');
});
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url }));
check('page loaded', await results.wait('parsed'));
const messages = results.logs.filter((line) => line.includes('-src'));
check(
  'only the unknown directive is unrecognized',
  messages.some((line) => /Unrecognized.*unknown-src/.test(line)) &&
    !messages.some((line) => /Unrecognized.*manifest-src/.test(line)),
  messages,
);
check(
  'a duplicate manifest source list is reported',
  messages.some((line) => /duplicate.*manifest-src/i.test(line)),
  messages,
);
await browser.close();
finish();
