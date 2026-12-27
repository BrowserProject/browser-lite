// The body of a fetch() as a stream (patch 0341, decision 981): what arrives while the page has not
// asked for more yet comes with its next read, not only with later data or the end of the response.
// Answers that come in pieces with pauses, like those of a chat, showed each last piece too late.
//
//   node tests/core/fetch-stream-test.mjs [engine-dir]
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

// Reads /pieces, which sends five pieces, one every 100 ms, and stays open: the text the page
// gets
const PAGE = `<!doctype html><title>Fetch streams</title><script>
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (promise, ms) => Promise.race([promise, pause(ms).then(() => ({ value: new Uint8Array() }))]);
const decoder = new TextDecoder();
async function read(kind, slow) {
  const abort = new AbortController();
  let response = await fetch('/pieces?' + kind, { signal: abort.signal });
  if (kind === 'clone') response = response.clone();
  let stream = response.body;
  if (kind === 'tee') stream = stream.tee()[1];
  if (kind === 'decoder') stream = stream.pipeThrough(new TextDecoderStream());
  const reader = stream.getReader(kind === 'byob' ? { mode: 'byob' } : {});
  let text = '';
  while (text.length < 5) {
    if (slow) await pause(250);
    const { value } = await within(kind === 'byob' ? reader.read(new Uint8Array(10)) : reader.read(), 3000);
    if (!value.length) break;
    text += kind === 'decoder' ? value : decoder.decode(value);
  }
  abort.abort();
  return text;
}
(async () => {
  for (const kind of ['reader', 'byob', 'decoder', 'tee', 'clone'])
    for (const slow of [false, true])
      console.log('RESULT ' + kind + (slow ? 'Slow' : '') + '=' + (await read(kind, slow)));
  console.log('RESULT whole=' + (await (await fetch('/whole')).text()).length);
})();
</script>`;

const { url } = await serve((request, response) => {
  if (request.url === '/whole') return response.end('x'.repeat(200000));
  if (!request.url.startsWith('/pieces')) {
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE);
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/plain' });
  // The response stays open until the page ends it
  response.write('a');
  let sent = 1;
  const timer = setInterval(
    () => (sent < 5 ? response.write('abcde'[sent++]) : clearInterval(timer)),
    100,
  );
  response.on('close', () => clearInterval(timer));
});

const stack = await startStack({ token: 'fetch-stream-token-0123456789abcdef' });
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const results = collect(page);
await openHost(page, stack.app({ url }));
for (const kind of ['reader', 'byob', 'decoder', 'tee', 'clone'])
  for (const pace of ['', 'Slow']) {
    const text = await results.wait(kind + pace, 60000);
    check(
      `${kind}${pace && ', read slowly'}: every piece before the pause`,
      text === 'abcde',
      text,
    );
  }
const whole = await results.wait('whole');
check('a whole response', whole === '200000', whole);

await browser.close();
finish();
