// A page checks which widgets to start by looking for their data attributes (#1240).
import { check, collect, finish, launch, openHost, startStack, timeLimit } from '../lib/index.mjs';

timeLimit();
const html = `<!doctype html>
<main><div data-part="Title"></div><svg><rect/></svg></main>
<script>
const main = document.querySelector('main');
const part = main.firstChild;
const rect = main.querySelector('rect');
const report = (name, value) => console.log('RESULT ' + name + '=' + value);
report('case', main.querySelector('[DATA-PART^="ti" i]') === part);
report('list', main.querySelectorAll('[missing], main > [data-part$="tle"]').length);
part.style.color = 'red';
report('style', main.querySelector('[style*="red"]') === part);
rect.width.baseVal.value = 12;
report('svg', main.querySelector('[width]') === rect);
rect.setAttributeNS('urn:widget', 'w:data-slot', 'x');
report('namespace', !main.querySelector('[data-slot]') && main.querySelector('[*|data-slot]') === rect);
part.setAttribute('data-words', 'en-us Title');
part.setAttribute('hidden', '');
const input = document.createElement('input');
input.type = 'text';
main.append(input);
const selectors = [
  '[hidden]', '[data-words~="Title"]', '[data-words|="en"]', '[data-words*="us t" i]',
  '[type="TEXT"]', '[data-part^="ti"]', '[data-part$="le"]', '[hidden]:not(input)',
  '[data-part] + svg', '[width="12"], [type]', '[data-part], [hidden]'
];
report('values', selectors.every(selector => {
  const want = [...main.querySelectorAll('*')].filter(element => element.matches(selector));
  const got = main.querySelectorAll(selector);
  return main.querySelector(selector) === (want[0] ?? null) && got.length === want.length &&
    want.every((element, i) => got[i] === element);
}));
part.removeAttribute('data-part');
report('removed', main.querySelector('[data-part]') === null);

const cards = document.createElement('div');
cards.innerHTML = '<div class="card" data-item="1"><a href="#"><span>Price</span></a></div>'.repeat(1500);
function scan(prefix, round) {
  const start = performance.now();
  for (let i = 0; i < 32; i++)
    cards.querySelectorAll('[' + prefix + 'data-widget-' + round + '-' + i + ']');
  return performance.now() - start;
}
// The same misses with a wildcard namespace need the full matcher.
let plain = Infinity, wildcard = Infinity;
for (let i = 0; i < 6; i++) {
  const a = scan('', i);
  const b = scan('*|', i);
  if (i) {
    plain = Math.min(plain, a);
    wildcard = Math.min(wildcard, b);
  }
}
report('times', [plain, wildcard]);
</script>`;
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url: 'data:text/html,' + encodeURIComponent(html) }));
const times = await results.wait('times');
for (const key of ['case', 'style', 'svg', 'namespace', 'values', 'removed'])
  check(key, results.get(key) === 'true', results.get(key));
check('selector list', results.get('list') === '1', results.get('list'));
const [plain, wildcard] = (times ?? '').split(',').map(Number);
check('attribute misses skip the matcher', plain < 0.7 * wildcard, times);
await browser.close();
finish();
