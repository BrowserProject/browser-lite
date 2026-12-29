// Filters that use an image several times (patches 0260 and 0261): each effect is computed once, so
// 100 drop-shadow() and SVG filters of 200 primitives with the result before as both inputs take
// time in proportion to their number instead of doubling with each step, and each is painted (of a
// layer the first 64).
// A filter whose effects share inputs paints the same pixels as with an effect of its own for each
// use, also with subregions, both color spaces and a clip.
//
//   node tests/core/filters-test.mjs [engine-dir]
import {
  BROWSER,
  SWIFTSHADER,
  check,
  collect,
  evalPage,
  finish,
  launch,
  near,
  openHost,
  serve,
  shownPixel,
  shownScreenshot,
  startStack,
  timeLimit,
} from '../lib/index.mjs';
import { decodePNG } from '../lib/png.mjs';

timeLimit(600000);

// Four frames take 0.1 to 1 s; with twice the work for each step they never end
const LIMIT = 30000;

const LONG_PAGE = `<!doctype html><title>Long filters</title>
<style>
  body { margin: 0; background: #fff; }
  .box { position: absolute; left: 20px; width: 20px; height: 20px; background: rgb(0, 0, 255); }
</style>
<svg width="300" height="400" style="position: absolute"><g id="drawn"></g></svg>
<script>
const frame = () => new Promise(requestAnimationFrame);
const repeat = (count, step) => Array.from({ length: count }, (_, i) => step(i)).join('');
const REGION = 'x="0" y="0" width="1000%" height="100%"';
const PRIMITIVES = {
  // Both inputs are the result before
  blend: repeat(200, () => '<feBlend/>'),
  average: repeat(200, () => '<feComposite operator="arithmetic" k2="0.5" k3="0.5"/>'),
  // The result before, once moved and once in place
  moved: repeat(100, (i) => {
    const before = i ? 'r' + (i - 1) : 'SourceGraphic';
    return '<feOffset in="' + before + '" dx="1"/><feMerge result="r' + i + '"><feMergeNode/>' +
      '<feMergeNode in="' + before + '"/></feMerge>';
  }),
};
const shadows = (count, x) => ('drop-shadow(' + x + 'px 0 0 rgb(255, 0, 0)) ').repeat(count);
let y = 20;
function box(style) {
  const element = document.createElement('div');
  element.className = 'box';
  element.style.cssText = 'top: ' + y + 'px; ' + style;
  document.body.append(element);
}
const cases = {
  shadows: () => box('filter: ' + shadows(100, 1)),
  shadowsInPlace: () => box('filter: ' + shadows(100, 0)),
  shadowsOfLayer: () => box('will-change: transform; filter: ' + shadows(100, 1)),
  backdrop: () => box('background: none; backdrop-filter: invert(1) ' + shadows(100, 0)),
};
for (const [name, primitives] of Object.entries(PRIMITIVES)) {
  drawn.insertAdjacentHTML('beforebegin', '<filter id="' + name + '" ' + REGION + '>' + primitives + '</filter>');
  cases[name] = () => box('filter: url(#' + name + ')');
  cases[name + 'Drawn'] = () => drawn.insertAdjacentHTML('beforeend',
    '<rect x="20" y="' + y + '" width="20" height="20" fill="rgb(0, 0, 255)" filter="url(#' + name + ')"/>');
}
(async () => {
  await frame();
  await frame();
  for (const [name, add] of Object.entries(cases)) {
    const start = performance.now();
    add();
    for (let i = 0; i < 4; i++) await frame();
    console.log('RESULT ' + name + '=' + Math.round(performance.now() - start) + ',' + (y + 10));
    y += 30;
  }
  console.log('RESULT finished=1');
})();
</script>`;

const BOX =
  'width: 60px; height: 44px; border-radius: 9px; background: linear-gradient(120deg, #f50c, #07f9)';
const CELL = { width: 110, height: 90 };
// [name, primitives, attributes of the filter, style around it, what it is used on]
const SHARED = [
  [
    'blends',
    `<feOffset in="SourceGraphic" dx="6" dy="3" result="a"/><feGaussianBlur in="a" stdDeviation="2" result="b"/>
     <feBlend in="b" in2="a" mode="multiply" result="c"/><feBlend in="c" in2="c" mode="screen" result="d"/>
     <feMerge><feMergeNode in="d"/><feMergeNode in="a"/><feMergeNode in="SourceGraphic"/></feMerge>`,
  ],
  [
    'subregions in sRGB',
    `<feFlood x="20%" y="10%" width="50%" height="60%" flood-color="#08f" result="f"/>
     <feOffset in="SourceGraphic" width="70%" height="90%" dx="5" result="o"/>
     <feMerge result="m"><feMergeNode in="f"/><feMergeNode in="o"/><feMergeNode in="f"/></feMerge>
     <feComposite in="m" in2="o" operator="xor" result="x"/><feBlend in="x" in2="m" mode="darken"/>`,
    'color-interpolation-filters="sRGB"',
    '',
    // On a box such subregions paint nothing without WebGL 2 (docs/status.md)
    ['drawing'],
  ],
  [
    'mixed color spaces, clipped',
    `<feGaussianBlur in="SourceAlpha" stdDeviation="2" result="a" color-interpolation-filters="sRGB"/>
     <feMorphology in="SourceGraphic" operator="dilate" radius="2" result="b"/>
     <feDisplacementMap in="b" in2="a" scale="9" xChannelSelector="A" yChannelSelector="A" result="c" color-interpolation-filters="sRGB"/>
     <feBlend in="c" in2="b" mode="overlay" result="d"/><feComposite in="d" in2="a" operator="out" result="e"/>
     <feMerge><feMergeNode in="d"/><feMergeNode in="e"/><feMergeNode in="d"/></feMerge>`,
    '',
    'clip-path: circle(40px at 40px 40px)',
  ],
];

// In the page: a copy of the filter where every use of a result has effects of its own
function unshared(filter) {
  const copy = filter.cloneNode(false);
  const results = new Map();
  const inputs = (primitive) =>
    primitive.localName === 'feMerge' ? [...primitive.children] : [primitive];
  let count = 0;
  const add = (primitive) => {
    const clone = primitive.cloneNode(true);
    for (const element of inputs(clone))
      for (const name of ['in', 'in2']) {
        const used = results.get(element.getAttribute(name));
        if (used) element.setAttribute(name, add(used));
      }
    clone.setAttribute('result', `own${count++}`);
    copy.append(clone);
    return clone.getAttribute('result');
  };
  for (const primitive of filter.children)
    if (primitive.hasAttribute('result')) results.set(primitive.getAttribute('result'), primitive);
  add(filter.lastElementChild);
  copy.id += '-own';
  filter.after(copy);
}
const SHARED_PAGE = `<!doctype html><title>Shared inputs</title>
<style>
  body { margin: 0; background: #fff; }
  .cell { position: absolute; width: ${CELL.width}px; height: ${CELL.height}px; overflow: hidden; }
  .cell > div { position: absolute; left: 10px; top: 10px; }
</style>
<svg width="0" height="0" style="position: absolute">${SHARED.map(
  ([, primitives, attributes = ''], i) =>
    `<filter id="f${i}" x="-30%" y="-30%" width="170%" height="170%" ${attributes}>${primitives}</filter>`,
).join('')}</svg>
<div id="cells"></div>
<script>
${unshared.toString()}
document.querySelectorAll('filter').forEach(unshared);
const styles = ${JSON.stringify(SHARED.map(([, , , style = '']) => style))};
// At the same place, so that nothing but the filter differs
function show(own) {
  cells.innerHTML = styles.map((style, i) => {
    const filter = 'filter: url(#f' + i + own + ')';
    return [
      '<div style="${BOX}; ' + filter + '"></div>',
      '<svg width="90" height="70"><g style="' + filter + '" transform="rotate(5)">' +
        '<rect x="9.4" y="5.6" width="50" height="40" rx="9" fill="#f50" fill-opacity="0.8"/>' +
        '<circle cx="50" cy="30" r="13" fill="#07f"/></g></svg>',
    ].map((content, column) =>
      '<div class="cell" style="left: ' + column * ${CELL.width} + 'px; top: ' + i * ${CELL.height} + 'px">' +
        '<div style="' + style + '">' + content + '</div></div>').join('');
  }).join('');
  requestAnimationFrame(() => setTimeout(() => console.log('RESULT shown' + own.replace('-', '') + '=1'), 1000));
}
show('');
</script>`;

const { url } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(req.url === '/shared' ? SHARED_PAGE : LONG_PAGE),
);
const stack = await startStack();
const browser = await launch({ args: SWIFTSHADER });

const RED = [255, 0, 0];
const BLUE = [0, 0, 255];
const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];
// Colors in the row of a box: at its center and behind it. The compositor leaves out what comes after
// the first 64 functions of a layer (SkiaCompositingLayerFilters.cpp)
const EXPECTED = {
  shadows: { 30: BLUE, 60: RED, 98: RED, 145: WHITE },
  shadowsInPlace: { 30: BLUE, 60: WHITE },
  shadowsOfLayer: { 30: BLUE, 60: RED, 98: RED, 145: WHITE },
  backdrop: { 30: BLACK, 60: WHITE },
  blend: { 30: BLUE, 60: WHITE },
  blendDrawn: { 30: BLUE, 60: WHITE },
  average: { 30: BLUE, 60: WHITE },
  averageDrawn: { 30: BLUE, 60: WHITE },
  moved: { 30: BLUE, 60: BLUE, 135: BLUE, 145: WHITE },
  movedDrawn: { 30: BLUE, 60: BLUE, 135: BLUE, 145: WHITE },
};
for (const [prefix, params] of [
  ['', {}],
  ['without GPU: ', { gpu: '0' }],
]) {
  const page = await browser.newPage({ viewport: { width: 800, height: 700 } });
  const results = collect(page);
  await openHost(page, stack.app({ url, ...params }));
  // Only the compositor filters a backdrop, with WebGL: not in Playwright's WebKit or without a display
  const composites =
    !params.gpu &&
    BROWSER !== 'webkit' &&
    (await page.evaluate(() => !!new OffscreenCanvas(1, 1).getContext('webgl2')));
  const rows = {};
  for (const name of Object.keys(EXPECTED)) {
    if (name === 'backdrop' && !composites) continue;
    const result = await results.wait(name, LIMIT);
    check(`${prefix}${name}: painted in time`, result !== null, `${result?.split(',')[0]} ms`);
    if (result === null) break; // The page stands still
    rows[name] = Number(result.split(',')[1]);
  }
  await page.waitForTimeout(1000);
  for (const [name, y] of Object.entries(rows))
    for (const [x, color] of Object.entries(EXPECTED[name])) {
      const pixel = await shownPixel(page, Number(x), y);
      check(`${prefix}${name}: pixel at ${x}`, near(pixel, color, 3), JSON.stringify(pixel));
    }
  await page.close();
}

const page = await browser.newPage({ viewport: { width: 800, height: 700 } });
const results = collect(page);
await openHost(page, stack.app({ url: `${url}shared` }));
const shown = async (name) => {
  await results.wait(name, 60000);
  await page.waitForTimeout(1000);
  return decodePNG(await shownScreenshot(page));
};
const shared = await shown('shown');
await evalPage(page, "show('-own')");
const own = await shown('shownown');
for (const [row, [name, , , , kinds = ['box', 'drawing']]] of SHARED.entries())
  for (const kind of kinds) {
    const column = kind === 'box' ? 0 : 1;
    let different = 0;
    let painted = 0;
    for (let y = row * CELL.height; y < (row + 1) * CELL.height; y++)
      for (let x = column * CELL.width; x < (column + 1) * CELL.width; x++) {
        const pixel = shared.pixel(x, y);
        if (!near(pixel, WHITE, 8)) painted++;
        if (!near(pixel, own.pixel(x, y), 0)) different++;
      }
    check(
      `${name}, ${kind}: the same pixels as with effects of its own for each use`,
      painted > 1000 && different === 0,
      `${painted} painted, ${different} different`,
    );
  }
await browser.close();
finish();
