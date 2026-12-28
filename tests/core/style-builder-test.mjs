// The generated CSS setters must stay separate through both optimizers (#1220).
// "all" visits the longhands across groups, including groups of different priorities.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { wasmFunctions } from '../../tools/wasm-binary.mjs';
import {
  check,
  collect,
  engineDir,
  finish,
  launch,
  openHost,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();
const bytes = readFileSync(path.join(engineDir, 'engine.wasm'));
const setters = [];
let named = false;
for (const { name, start, end } of wasmFunctions(bytes)) {
  if (!name) continue;
  named = true;
  if (/^WebCore::Style::(BuilderGenerated::applyProperty|applyPropertyGroup\d+)\(/.test(name))
    setters.push(end - start);
}
if (named) {
  check('CSS setters have separate bodies', setters.length > 1);
  const largest = Math.max(...setters);
  check('no CSS setter switch grows past 32 KiB', largest <= 32 * 1024, largest);
}

const html = `<!doctype html><style>
  section { display: flow-root; color: rgb(1, 2, 3); margin: 13px; opacity: .5; z-index: 9; --gap: 7px }
  #child { all: inherit }
</style>
<section><div id="child"></div></section>
<script>
  const child = document.getElementById('child');
  const style = getComputedStyle(child);
  function report(name) {
    console.log('RESULT ' + name + '=' + [style.display, style.marginLeft, style.opacity, style.zIndex, style.color].join('/').replaceAll(' ', ''));
  }
  report('inherit');
  child.style.all = 'initial';
  console.log('RESULT initial=' + [style.display, style.marginLeft, style.opacity, style.zIndex].join('/'));
  child.style.cssText = 'display:grid; margin-inline-start:var(--gap); opacity:.25; z-index:2; color:blue';
  report('value');
</script>`;
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url: 'data:text/html,' + encodeURIComponent(html) }));
await results.wait('value');
for (const [key, expected] of Object.entries({
  inherit: 'flow-root/13px/0.5/9/rgb(1,2,3)',
  initial: 'inline/0px/1/auto',
  value: 'grid/7px/0.25/2/rgb(0,0,255)',
}))
  check(key, results.get(key) === expected, results.get(key));
await browser.close();
finish();
