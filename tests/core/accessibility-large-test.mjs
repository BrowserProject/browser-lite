// The part of a page with more than 5000 nodes that assistive technology gets (decision 965) has
// everything the user sees, wherever its elements have their own boxes: what overflows a landmark
// with a fixed height, a box out of the flow far from its landmark, a cell over many rows, an
// element without a box, blocks in a link, an element owned through ARIA. Elements without a size
// do not take the place of those with one.
//
//   node tests/core/accessibility-large-test.mjs [engine-dir]
import {
  TIMEOUT,
  check,
  finish,
  launch,
  load,
  openHost,
  pageReader,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 60000);

const paragraphs = (count, from = 0) =>
  Array.from({ length: count }, (_, i) => `<p>Paragraph ${from + i}</p>`).join('');
const STYLE = '<!doctype html><style>p { height: 20px; margin: 0; }</style>';
const PAGES = {
  landmark: `${STYLE}<title>Landmark</title><header>Top</header><main style="height:100vh">${paragraphs(7000)}</main><footer>End</footer>`,
  // Each around something in view, with its own box far above or below it
  boxes: `${STYLE}<title>Boxes</title>
    <nav aria-label="Fixed"><button style="position:fixed;top:0;right:0">Fixed button</button></nav>
    <div style="height:0;position:relative"><section aria-label="Placed"><button style="position:absolute;top:60000px">Placed button</button></section></div>
    <div role="group" aria-label="Clipped" style="height:100px;overflow:hidden"><div style="height:60000px"></div><button>Clipped button</button></div>
    <table aria-label="Prices">
      <tr><td rowspan="3000" style="vertical-align:top"><div style="height:59900px"></div><button>Button in a tall cell</button></td><td><p>Price 0</p></td></tr>
      ${Array.from({ length: 2999 }, (_, i) => `<tr><td><p>Price ${i + 1}</p></td></tr>`).join('')}
    </table>
    ${paragraphs(3000)}`,
  inside: `${STYLE}<title>Inside</title>
    <main style="display:contents"><a href="#x" style="display:inline"><div style="height:30000px">Block in a link</div><h2>Heading in a link</h2></a>${paragraphs(6000)}</main>`,
  empty: `${STYLE}<title>Empty</title>${Array.from({ length: 6000 }, (_, i) => `<p style="height:0;overflow:hidden">Empty ${i}</p>`).join('')}<button>Visible button</button>${paragraphs(100)}`,
};
const { url } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(PAGES[req.url.slice(1)] ?? '<title>Start</title>'),
);

const stack = await startStack({ token: 'accessibility-token-0123456789abcdef' });
const browser = await launch();
const tab = await browser.newPage({ viewport: { width: 1000, height: 700 } });
await tab.addInitScript(() => {
  window.blTestOptions = { accessibility: 'on' };
});
check('host page starts', await openHost(tab, stack.app({ url })));
const page = pageReader(tab);
const mirror = tab.locator('[data-bl-accessibility]');
const open = async (name) => {
  await load(tab, new URL(`/${name}`, url).href);
  await waitFor(
    async () => (await page('location.pathname + document.readyState')) === `/${name}complete`,
    TIMEOUT,
  );
};
const count = () => mirror.locator('*').count();
const appears = async (what, locator) =>
  check(
    what,
    await waitFor(async () => (await locator.count()) === 1, 20000),
    `${await locator.count()} of ${await count()} elements`,
  );
const text = (words) => mirror.getByText(words, { exact: true });

await open('landmark');
await appears('the start of a landmark lower than its content', text('Paragraph 3'));
for (const y of [40000, 139000]) {
  await page(`scrollTo(0, ${y})`);
  const middle = await page('document.elementFromPoint(300, 300).textContent');
  await appears(`its content in view at ${y}`, text(middle));
  await appears('in the landmark', mirror.getByRole('main').filter({ hasText: middle }));
}
check('and only a part of it', (await count()) < 5000, await count());

await open('boxes');
await page('scrollTo(0, 60000)');
const button = (name) => mirror.getByRole('button', { name, exact: true });
const inside = (role, name, what) =>
  mirror.getByRole(role, { name, exact: true }).getByRole('button', { name: what, exact: true });
await appears(
  'a fixed box of a landmark at the top',
  inside('navigation', 'Fixed', 'Fixed button'),
);
await appears('a placed box far below its landmark', inside('region', 'Placed', 'Placed button'));
await appears('a cell over many rows', button('Button in a tall cell'));
check('what a box clips away is not there', (await button('Clipped button').count()) === 0);

await open('inside');
await page('scrollTo(0, 30000)');
await appears('a landmark without a box', mirror.getByRole('main'));
await appears('a heading in a link', mirror.getByRole('link').getByRole('heading'));

await open('empty');
await appears('a button after 6000 elements without a size', button('Visible button'));

await browser.close();
finish();
