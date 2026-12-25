// The engine's threads reach each other without the page main thread (engine/js/thread-mailbox.js,
// #886): while two workers and their page send each other messages all the time
// - the page main thread waits for the engine thread (syncHistory, when a tab closes or hides) and
//   never runs into its time limit
// - the messages go on while the host page stands still for 1.5 s
// - the page of another view holds an alert, whose nested event loop takes the messages at once
//
//   node tests/core/thread-mailbox-test.mjs [engine-dir]
import {
  check,
  collect,
  evalPage,
  finish,
  launch,
  openHost,
  openView,
  selectView,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit();

const PAGE = `<!doctype html><title>Messages</title><script>
const source = 'onmessage = ({ data }) => { const end = performance.now() + 0.2; while (performance.now() < end); postMessage(data); }';
let count = 0;
let longest = 0;
let last = performance.now();
for (let i = 0; i < 2; i++) {
  const worker = new Worker(URL.createObjectURL(new Blob([source])));
  worker.onmessage = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    count++;
    worker.postMessage(0);
  };
  worker.postMessage(0);
}
console.log('RESULT loaded=1');
window.result = (key) => {
  console.log('RESULT ' + key + '=' + count + '/' + Math.round(longest));
  count = longest = 0;
};
</script>`;
const { url } = await serve((_req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE),
);
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
check('host page starts', await openHost(page, stack.app({ url })));
const messages = async (key) => {
  await evalPage(page, `result('${key}')`);
  const [count, longest] = ((await results.wait(key)) ?? '0/0').split('/').map(Number);
  return { count, longest };
};
// The start is over once they come fast: until then threads wait for new web workers
await results.wait('loaded');
let round = 0;
const running = await waitFor(async () => {
  await page.waitForTimeout(1000);
  return (await messages(`start${round++}`)).count > 200;
}, 30000);
check('the workers and the page send messages', running);

const waits = await page.evaluate(async () => {
  const times = [];
  for (let i = 0; i < 200; i++) {
    const start = performance.now();
    window.blTest.browser.syncHistory(200);
    times.push(performance.now() - start);
    await new Promise((resolve) => setTimeout(resolve, i % 5));
  }
  return times.sort((a, b) => b - a);
});
const inVain = waits.filter((wait) => wait > 190).length;
check(
  'the page main thread does not wait for the engine thread in vain',
  inVain < 6,
  `${inVain} of 200 times, longest ${waits.slice(0, 4).map(Math.round)} ms`,
);

const gaps = [];
for (let round = 0; round < 4; round++) {
  await messages(`before${round}`);
  await page.evaluate(() => {
    const end = performance.now() + 1500;
    while (performance.now() < end);
  });
  gaps.push((await messages(`blocked${round}`)).longest);
}
check(
  'messages go on while the host page stands still for 1.5 s',
  Math.max(...gaps) < 700,
  `longest gaps ${gaps.join(', ')} ms`,
);
// The rate of the messages in a second, without and with the alert of another view
const rate = async (key) => {
  await messages(`${key}From`);
  await page.waitForTimeout(1000);
  return (await messages(key)).count;
};
const free = await rate('free');
await page.evaluate(() => {
  window.blHost.dialogMode = 'hold';
});
await openView(page, 'data:text/html,<script>setTimeout(() => alert("held"), 100)</script>');
await waitFor(() => page.evaluate(() => window.blHost.heldDialogs.length > 0));
await selectView(page, 0);
const held = await rate('held');
check(
  "messages go on at their pace while another view's alert is open",
  held > 0.3 * free,
  `${free} a second, with the alert ${held}`,
);

await browser.close();
finish();
