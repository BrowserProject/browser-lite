// Test pages in the engine (node, render.mjs), one engine process each:
//   basic.html     frame checked by check-basic.mjs (box, circle, text, JavaScript)
//   crypto.html    WebCrypto (OpenSSL in WASM), CryptoKeys through structuredClone, postMessage, a
//                  worker and IndexedDB (CryptoKeys.cpp)
//   stack.html     stack limit after a VM trap (recursion after a GC request)
//   limits.html    deep DOM, long strings, memory until the end
//   hang.html      watchdog: an endless loop the host waits for is stopped, the engine keeps
//                  running (BL_SCRIPT_TIMEOUT=2)
//   bridges.html   features and host bridges: no __bl globals, disabled features missing (none, all)
//   lazy.html      ICU data and fonts loaded on first use (lazy/ next to the engine)
//   svg-use.html   load events of <use> elements of an external sprite (patch 0051)
//   font-stacks.html  unknown families skipped in a stack, also 200 in a row, Apple and system
//                  names mapped, also before another generic family (patch 0176)
//   font-metrics.html  Arial, Times and Courier have the widths and line heights of every desktop
//                  browser, text in other scripts, also from local(), and letters with accents of their own
//                  stay in their family (patch 0198)
//   woff2.html    a web font with overlapping contours in a simple glyph
//   symbols.html   arrows, mathematical operators and letters have a glyph
//   complex-text.html  Arabic, Hebrew, Indic and Southeast Asian scripts, Latin letters with accents:
//                  marks and dots lie where Chromium puts them with the same font files, also
//                  justified, decorated, selected, in a canvas and in vertical text (patches 0240
//                  and 0243); vertical Japanese and Chinese text has the glyphs its font has for it
//                  (patch 0302); one emphasis mark per letter in one line (patch 0242):
//                  check-complex-text.mjs, reference: complex-text-reference.mjs
//   control-painting.html  focus rings follow border-radius (patch 0194), appearance: none hides
//                  the clear button of a search field (patch 0195): check-control-painting.mjs
//   computed-style.html  getComputedStyle() without a renderer: selectors match exactly (patch 0069)
//   selector-matching.html  random selectors on random trees against a plain matcher in the page
//                  (patches 0210, 0217, 0218): querySelectorAll(), matches(), closest(), rules of a
//                  style sheet, also for ::before, restyles after classes, attributes and children
//                  changed one at a time and together, also with :has(), shadow trees
//   utf8-decoder.html  ASCII runs of every length and alignment between other characters and broken
//                  bytes, whole and in pieces (patch 0215)
//   localized-strings.html  UI strings with placeholders filled: validation messages (patch 0076)
//   absent-properties.html  missing properties of module namespaces and named properties are not
//                  cached as absent (patch 0085), with the JIT and in the interpreter alone
//   percent-heights.html  boxes with percentage heights are laid out again only when what their
//                  percentages resolve against changed (patch 0098): same geometry as a fresh
//                  layout, a small change next to many of them costs a fraction of a full relayout
//   html-raw-text.html  script and raw text at SIMD boundaries (patch 0382)
//   word-widths.html  geometry with different fonts and spacing and the cost of measuring
//                  repeated words in a layout (patch 0480)
//   grid-widths.html  intrinsic grid widths after a change and the cost of nesting (patch 0380)
//   grid-tracks.html  sparse rows and the cost of finding content-sized tracks (patch 0381)
//   column-balancing.html  blocks inside one column keep their layout in the balancing passes of a
//                  multicol (patch 0118): same geometry as a fresh layout and as a multicol where
//                  nothing is kept, a relayout of balanced columns costs about as much as without
//   cssom-rules.html  a rule insertRule() adds or deleteRule() removes restyles only the elements
//                  it may match (patch 0124) and an inserted one goes into the built rule set
//                  (patch 0158): same computed style as a fresh style of the tree with a new rule
//                  set, also in a frame whose media queries change, an inserted rule next to 4000
//                  elements costs a fraction of a full restyle and next to 5000 more rules about
//                  as much as without them
//   compression.html  CompressionStream and DecompressionStream take buffers of another realm
//                  (patch 0110) and still reject chunks that are no BufferSource
//   time-origin.html  performance.timeOrigin reads the same every time in a page, a frame and a
//                  worker, next to Date.now() (patch 0134)
//   intersection-observer.html  observers compute again only after something moved, sized or
//                  clipped a target (patch 0137): every change gives what a fresh observer reports,
//                  a frame without a change next to 3000 targets costs a fraction of one with a new
//                  target
//   storage-quota.html  localStorage and sessionStorage hold 5 MiB of UTF-16 code units whatever
//                  the width of the characters (patch 0140), like Chrome and Firefox
//   word-boundaries.html  moving and deleting by word, the word of a double click and
//                  Intl.Segmenter stop where Chrome stops (patch 0145, tools/icu-word-rules.cpp):
//                  punctuation ends a word, a full stop or colon between letters separates them
//   font-loads.html  a web font that loads or a font face that is added gives the styles new fonts
//                  without restyling the document (patch 0148): same computed style and geometry
//                  as a fresh style, also for font metric units, pseudo-elements and shadow trees,
//                  an added face next to 2000 elements costs a fraction of a full restyle
//   transform-presence.html  a transform that comes or goes on a positioned box recomputes only the
//                  overflow of its ancestors (patch 0153): same geometry, scroll sizes and layer
//                  on top as a fresh layout, also for out of flow descendants, floats, inline
//                  blocks and table cells; toggling a slide's transform costs about as much as
//                  changing it
//   replaced-percent-heights.html  an image with a percentage height is a percentage height
//                  descendant only of the containers its height depends on (patch 0154): same
//                  geometry as a fresh layout, a margin that changes on one slide next to many
//                  cards with an aspect ratio picture costs a fraction of a full relayout
//   image-load-events.html  a pass of the shared sender of image load events ends after its time
//                  budget (patch 0159): a timer that is due runs between expensive load
//                  listeners, every event still comes in order, the window load after them
//   select-styles.html  frame checked by check-select-styles.mjs: a select whose background or
//                  border the page sets shows them with the arrow in its text color inside the
//                  border like in Chrome, one without them keeps the native button (patch 0157)
//   form-controls.html  controls without author styles have Chrome's metrics (patch 0161): 13.333px
//                  font, text field, button and select as tall as in Chrome with the same font,
//                  13 px checkbox and radio; check-form-controls.mjs: their borders reach 3:1
//                  contrast on white; a button with a border of the page has Chrome's ButtonFace as
//                  its background, light and dark (patch 0301)
//   tail-calls.html  a strict function's `return f()` replaces its frame, also in compiled code:
//                  postMessage's source through Function.prototype.call and apply, Reflect.apply
//                  and bound functions of another (also a removed) frame is still the page,
//                  Error.stack without them, results of tail calls; with the JIT and without
//   console-arguments.html  console calls run page code only for their first argument, like
//                  Safari (patch 0056): counts of toString and getter calls of console.log,
//                  console.error('%c', o) and console.log(error); `expect` checks the engine's log
//                  line with every argument (primitives as text, errors, objects by class name)
//   native-functions.html  the engine's polyfills and WebAssembly bridge print as [native code]
//                  like JSC's builtins (patch 0169), page functions their source;
//                  navigator.hardwareConcurrency 8 for a host with 10 processors (patch 0168)
//   window-names.html  window[name] of the page's own window, interpreted and compiled:
//                  interface objects as data properties, also written and deleted, named frames
//                  and elements, names defined later, a frame that navigated, a SecurityError for
//                  a frame of another origin; with the JIT and in the interpreter alone
//   jit-vm-ops.html  typeof compares, isCallable, sloppy `this`, `in` and for-in of host objects:
//                  document.all masquerades as undefined but is callable, `this` of sloppy
//                  functions is the window proxy, `in` and for-in of the window, its frames, the
//                  document, NodeLists, a dataset and a style; DOM attributes by name and key,
//                  with a wrong `this`, throwing and redefined; Object.keys, hasOwnProperty and
//                  Object.prototype.toString of host objects; with the JIT and without
//   canvas-text-fonts.html  text drawn or measured into a 2D canvas waits for its lazy fonts of
//                  emoji, symbols, CJK and other scripts (patch 0171), also late in a long task
//                  whose layout already went on without them: the same widths and pixels as once
//                  the fonts arrived
//   route-styles.html  a route change of a single page app on a page styled like Tailwind (patch
//                  0173): ::before and ::after without `content` get no style of their own, a
//                  removed sheet restyles only the elements it may match, @font-face rules of
//                  added and removed sheets apply as a font change, the styles keep their fonts
//                  across a new style resolver and a measured SVG text: same computed style,
//                  custom properties and geometry as a fresh style; restyling 3000 elements costs
//                  about as much with the custom properties on their pseudo-elements as without,
//                  a removed sheet and a class on the root or the body after the others a
//                  fraction of it
//   hover-states.html  touches through render.mjs (RENDER_TOUCH) on rules with :hover and :active
//                  in descendant, child, sibling, :is(), :not() and :has() selectors (patch 0174):
//                  each press, cancel, release and tap gives the same computed style and geometry
//                  as a fresh style, the states apply and clear as before, and a touch on a page
//                  with 15000 more elements is less than 3 ms slower with these rules than without
//   touch-targets.html  where a finger's pointer events go (patch 0180): its moves, release and
//                  cancel go to its pointerdown target (implicit pointer capture), also when another
//                  element came under the finger, its gotpointercapture before the first move; a page
//                  that releases the capture gets the element under the finger
//   frame-restyles.html  what an animation frame restyles on a page with `box-sizing: inherit` on
//                  every element (patch 0175): a change of non-inherited properties restyles only
//                  the children that may inherit one of them explicitly, an inline style keeps its
//                  fast path next to selectors on the style attribute, and attributes of what a
//                  <use> clones reach the clones in place: same computed style as a fresh style,
//                  check-frame-restyles.mjs: the updated clones paint like new ones; a transform
//                  next to 3000 children costs a fraction of restyling them, attributes of 5 cloned
//                  paths a fraction of cloning again
//   pseudo-animations.html  animation frames of a ::before or ::after (patch 0181): the element and
//                  its animated pseudo-element are resolved from their styles before animations: same
//                  computed style as a fresh style, also when the element's own animation changes
//                  what the pseudo-element inherits, after the animation ended, with an !important
//                  rule and a class change between frames; a frame of 200 pulsing ::after costs a
//                  fraction of restyling their elements
//   pseudo-renderers.html  ::before, ::after, ::marker and ::backdrop of elements that get a new
//                  renderer (patch 0282), also when the pseudo-element itself changes, moves or goes:
//                  geometry and style of a fresh copy, animations and transitions start, go on and
//                  end, none runs without a box
//   new-root.html  a root element inserted after the old one was removed, at once or later, is
//                  styled and laid out (patch 0287)
//   cjk-fonts.html  Chinese, Japanese and Korean text takes the font of its language: the places of
//                  full width punctuation and the shape of a Han character (patch 0284)
//   hyphenation.html  hyphens: auto divides words of 17 languages where TeX does, once their
//                  patterns arrived, and none in other languages (patch 0285)
//   task-order.html  a timer that came due during a long task runs after the messages posted before
//                  its deadline (patch 0184), like in Chrome: to the window, also behind other
//                  tasks of the event loop, of a MessagePort, a worker, a worker's MessagePort, a
//                  frame and a frame's MessagePort
//   online-events.html  reading navigator.onLine fires no online or offline event, in the page, a
//                  frame and a worker (patch 0008): before, the engine's first read fired online at
//                  every window from inside the getter
//   cookies.html   a host that is a public suffix (github.io, like httpbin.org) keeps its host-only
//                  cookies, a Domain of a public suffix above the host is still rejected (patch 0129)
//
//   node tests/engine/pages-test.mjs [engine-dir]
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const root = path.resolve(here, '..', '..');
const engine = path.resolve(process.argv[2] || path.join(root, 'build', 'webcore', 'bin'));
const out = path.join(root, 'build', 'engine-pages');
mkdirSync(out, { recursive: true });

const CASES = [
  { name: 'basic', size: [800, 600], check: 'check-basic.mjs' },
  { name: 'crypto', wait: 'CRYPTO done' },
  { name: 'stack', wait: 'STACK done' },
  { name: 'limits', wait: 'LIMITS done' },
  { name: 'hang', wait: 'HANG done', env: { BL_SCRIPT_TIMEOUT: '2' } },
  { name: 'lazy', wait: 'LAZY done' },
  { name: 'svg-use', size: [400, 40], wait: 'SVGUSE done' },
  { name: 'font-stacks', wait: 'FONTS done' },
  { name: 'font-metrics', size: [800, 600], wait: 'FONT-METRICS done' },
  { name: 'woff2', wait: 'WOFF2 done' },
  { name: 'symbols', wait: 'SYMBOLS done' },
  { name: 'computed-style', wait: 'COMPUTED done' },
  { name: 'selector-matching', wait: 'SELECTORS done' },
  { name: 'utf8-decoder', wait: 'UTF8 done' },
  { name: 'localized-strings', wait: 'L10N done' },
  { name: 'absent-properties', wait: 'ABSENT done' },
  { name: 'percent-heights', size: [1000, 700], wait: 'PERCENT done' },
  { name: 'html-raw-text', wait: 'RAWTEXT done' },
  { name: 'word-widths', size: [800, 600], wait: 'WORDWIDTHS done' },
  { name: 'grid-widths', size: [800, 600], wait: 'GRIDWIDTHS done' },
  { name: 'grid-tracks', size: [800, 600], wait: 'GRIDTRACKS done' },
  { name: 'column-balancing', size: [1000, 700], wait: 'COLUMNS done' },
  { name: 'compression', wait: 'COMPRESSION done' },
  { name: 'cssom-rules', size: [800, 600], wait: 'CSSOM done' },
  { name: 'time-origin', wait: 'TIMEORIGIN done' },
  { name: 'intersection-observer', size: [800, 600], wait: 'INTERSECTION done' },
  { name: 'storage-quota', wait: 'QUOTA done', env: { RENDER_URL: 'https://example.com/' } },
  { name: 'word-boundaries', size: [800, 600], wait: 'WORDS done' },
  { name: 'font-loads', size: [800, 600], wait: 'FONTLOADS done' },
  { name: 'transform-presence', size: [800, 600], wait: 'TRANSFORM done' },
  { name: 'replaced-percent-heights', size: [1280, 800], wait: 'REPLACED done' },
  { name: 'image-load-events', wait: 'IMGLOAD done' },
  { name: 'canvas-text-fonts', wait: 'CANVASFONTS done', env: { BL_FALLBACK_FONT_WAIT: '300' } },
  { name: 'route-styles', size: [800, 600], wait: 'ROUTESTYLES done' },
  { name: 'hover-states', size: [400, 600], wait: 'HOVERSTATES done' },
  { name: 'touch-targets', size: [400, 600], wait: 'TOUCHTARGETS done' },
  {
    name: 'frame-restyles',
    size: [600, 300],
    wait: 'FRAMERESTYLES done',
    check: 'check-frame-restyles.mjs',
  },
  { name: 'pseudo-animations', size: [400, 600], wait: 'PSEUDOANIM done' },
  { name: 'pseudo-renderers', size: [800, 600], wait: 'PSEUDORENDER done' },
  { name: 'new-root', wait: 'NEWROOT done' },
  { name: 'cjk-fonts', wait: 'CJKFONTS done' },
  { name: 'hyphenation', size: [800, 600], wait: 'HYPHENATION done' },
  { name: 'task-order', wait: 'TASKORDER done' },
  { name: 'online-events', wait: 'ONLINE done' },
  { name: 'select-styles', size: [400, 220], check: 'check-select-styles.mjs' },
  {
    name: 'complex-text',
    size: [800, 1124],
    wait: 'COMPLEXTEXT done',
    check: 'check-complex-text.mjs',
  },
  {
    name: 'control-painting',
    size: [200, 320],
    wait: 'PAINTING done',
    check: 'check-control-painting.mjs',
  },
  {
    name: 'form-controls',
    size: [300, 200],
    wait: 'CONTROLS done',
    check: 'check-form-controls.mjs',
  },
  {
    name: 'cookies',
    label: 'cookies (public suffix host)',
    wait: 'COOKIES done',
    env: { RENDER_URL: 'https://github.io/test/' },
  },
  {
    name: 'cookies',
    label: 'cookies (below a public suffix)',
    wait: 'COOKIES done',
    env: { RENDER_URL: 'https://user.github.io/test/' },
  },
  {
    name: 'console-arguments',
    wait: 'CONSOLEARGS done',
    expect: [
      '[page] PREVIEW text|42||Point|% true null undefined Symbol(s) 12 Array HTMLHtmlElement TypeError: bad Proxy',
      '[page] failed: Error',
      '[page] objects Object Object Proxy',
    ],
  },
  { name: 'native-functions', wait: 'NATIVE done', env: { BL_HARDWARE_CONCURRENCY: '10' } },
  { name: 'window-names', wait: 'WINDOWNAMES done', env: { RENDER_URL: 'https://example.com/' } },
  {
    name: 'window-names',
    label: 'window-names (interpreter)',
    wait: 'WINDOWNAMES done',
    env: { RENDER_URL: 'https://example.com/', BL_JIT: '0' },
  },
  { name: 'jit-vm-ops', wait: 'JITOPS done' },
  {
    name: 'jit-vm-ops',
    label: 'jit-vm-ops (interpreter)',
    wait: 'JITOPS done',
    env: { BL_JIT: '0' },
  },
  { name: 'tail-calls', wait: 'TAILCALLS done' },
  {
    name: 'tail-calls',
    label: 'tail-calls (interpreter)',
    wait: 'TAILCALLS done',
    env: { BL_JIT: '0' },
  },
  {
    name: 'absent-properties',
    label: 'absent-properties (interpreter)',
    wait: 'ABSENT done',
    env: { BL_JIT: '0' },
  },
  {
    name: 'bridges',
    label: 'bridges (no features)',
    wait: 'BRIDGES done',
    env: { BL_FEATURES: '', RENDER_URL: 'file:///test/?features=none' },
  },
  {
    name: 'bridges',
    label: 'bridges (all features)',
    wait: 'BRIDGES done',
    env: { RENDER_URL: 'file:///test/?features=all' },
  },
];

let failed = 0;
for (const { name, label = name, size = [200, 200], wait, env = {}, check, expect = [] } of CASES) {
  const ppm = path.join(out, `${label.replace(/\W+/g, '-')}.ppm`);
  const run = spawnSync(
    process.execPath,
    [
      path.join(here, 'render.mjs'),
      engine,
      path.join(here, 'pages', `${name}.html`),
      ppm,
      ...size.map(String),
    ],
    {
      // The fonts have all the time they need, on a busy machine too
      env: {
        ...process.env,
        BL_FALLBACK_FONT_WAIT: '-1',
        ...(wait ? { RENDER_WAIT_FOR: wait } : {}),
        ...env,
      },
      encoding: 'utf8',
      maxBuffer: 64 << 20,
    },
  );
  const output = `${run.stdout}${run.stderr}`;
  let ok = run.status === 0 && (!wait || output.includes(`${wait}=ok`));
  let info = wait
    ? (output.match(new RegExp(`${wait}=\\S*`))?.[0] ?? `exit ${run.status}`)
    : `exit ${run.status}`;
  const missing = expect.find((line) => !output.split('\n').includes(line));
  if (ok && missing) {
    ok = false;
    info = `log misses: ${missing}`;
  }
  if (ok && check) {
    const frame = spawnSync(process.execPath, [path.join(here, check), ppm], {
      encoding: 'utf8',
    });
    process.stdout.write(`${frame.stdout}${frame.stderr}`.replace(/^/gm, '     '));
    ok = frame.status === 0;
    info = ok ? 'frame ok' : 'frame differs';
  }
  if (!ok) process.stdout.write(output.split('\n').slice(-40).join('\n'));
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label} ${info}`);
  if (!ok) failed++;
}
console.log(failed ? `${failed} check(s) failed` : 'All checks ok');
process.exit(failed ? 1 : 0);
