// Input that arrives while script runs should go before a due timer (#1270).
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
    if (id < ${attempts}) setTimeout(run, 100);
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
});
await openHost(page, stack.app({ url }));
await results.wait('order' + attempts, 30000);
// A busy machine can deliver the response late or send input after the script
// already returned. Check the order in a majority of the trials.
const orders = Array.from({ length: attempts }, (_, i) => results.get('order' + (i + 1)));
check(
  'click during response before due timer',
  orders.every(Boolean) && orders.filter((order) => order === 'RCT').length > attempts / 2,
  orders.join(),
);
await browser.close();
finish();
