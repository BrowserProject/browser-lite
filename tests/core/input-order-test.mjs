// Input that arrives while script runs should go before a due timer (#1270)
// and before a frame the host sent during the script (#1271).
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

const attempts = 5;
const html = `<!doctype html><button style="width:200px;height:200px">Press</button>
<script>
function busy(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) {}
}
let attempt = 0;
function run() {
  const id = ++attempt;
  let order = '';
  function record(event) {
    order += event;
    if (order.length < 3) return;
    console.log('RESULT order' + id + '=' + order);
    if (id < ${2 * attempts}) setTimeout(run, 100);
  }
  if (id > ${attempts}) {
    window.onkeydown = () => record('K');
    requestAnimationFrame(() => record('F'));
    record('S');
    console.log('RESULT key=' + id);
    busy(450);
    return;
  }
  window.onclick = () => record('C');
  const request = new XMLHttpRequest();
  request.open('GET', '/answer?' + id);
  request.onload = () => {
    record('R');
    console.log('RESULT click=' + id);
    busy(300);
  };
  request.send();
  setTimeout(() => record('T'), 40);
  // Both the response and the timer should be waiting in the next pass.
  busy(200);
}
setTimeout(run, 100);
</script>`;

const { url } = await serve((req, res) => {
  if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  else res.end('ok');
});
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
page.on('console', (message) => {
  if (message.text().includes('RESULT click=')) void page.mouse.click(50, 50);
  // Give the host time to send the frame first.
  if (message.text().includes('RESULT key=')) setTimeout(() => page.keyboard.press('x'), 120);
});
await openHost(page, stack.app({ url }));
await results.wait('order' + 2 * attempts, 30000);
// A busy machine can deliver the response late or send input after the script
// already returned. Check the order in a majority of the trials.
function checkOrder(name, offset, expected) {
  const orders = Array.from({ length: attempts }, (_, i) =>
    results.get('order' + (offset + i + 1)),
  );
  check(
    name,
    orders.every(Boolean) && orders.filter((order) => order === expected).length > attempts / 2,
    orders.join(),
  );
}
checkOrder('click during response before due timer', 0, 'RCT');
checkOrder('key during script before frame', attempts, 'SKF');
await browser.close();
finish();
