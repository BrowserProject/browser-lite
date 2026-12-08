// The debug log's count of style and layout that script forces (engine/src/ForcedUpdates.cpp,
// patch 0190, with BL_DEBUG and BL_FORCED_UPDATES=1). A task of about 300 ms changes an element's
// inline style and reads its width 40 times (an update of style and layout each), changes a class
// and reads its computed width 10 times (an update of style, then one of layout each), and reads
// without a change 10 times (no update). Its step's line counts 60 updates, 50 of style and 50 of
// layout, and names the inline style and the class change as what dirtied them.
//
//   node tests/engine/forced-updates-test.mjs [engine-dir]
import { enginePath as resolveEngine, runEngine } from './engine-node.mjs';

const enginePath = resolveEngine(process.argv[2]);
process.env.BL_DEBUG = '1';
process.env.BL_FORCED_UPDATES = '1';

const html = `<!DOCTYPE html><style>#box { width: 100px } #box.wide { width: 300px }</style>
<div id=wrap><div id=box class=start>box</div></div><script>
setTimeout(() => {
  const box = document.getElementById('box');
  let sum = 0;
  for (let i = 0; i < 40; i++) {
    box.style.paddingLeft = (i % 7) + 1 + 'px';
    sum += box.offsetWidth;
  }
  for (let i = 0; i < 10; i++) {
    box.classList.toggle('wide');
    sum += parseFloat(getComputedStyle(box).width);
  }
  for (let i = 0; i < 10; i++)
    sum += box.offsetWidth;
  const end = Date.now() + 300;
  while (Date.now() < end);
  console.log('FORCED-TEST done ' + sum);
}, 500);
</script>`;

const lines = [];
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('the task did not finish within 60 s')), 60000);
  runEngine({
    enginePath,
    html,
    url: 'https://forced-updates.test/',
    width: 400,
    height: 300,
    onPrintErr: (text) => lines.push(text),
    onConsole: (message) => {
      lines.push(`console ${message}`);
      if (message.startsWith('FORCED-TEST done')) {
        clearTimeout(timer);
        // The step's lines come when the task returns to the event loop
        setTimeout(resolve, 1500);
      }
    },
  }).catch(reject);
});

const failed = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (${detail})`}`);
  if (!ok) failed.push(name);
};
const done = lines.findIndex((line) => line.includes('FORCED-TEST done'));
const line = lines.find((l, i) => i > done && l.includes('forced updates:')) ?? '';
const match = /forced updates: (\d+) \((\d+) style only\), style (\d+) .*?, layout (\d+) /.exec(
  line,
);
check('the task has a forced updates line', !!match, lines.slice(done).join(' | ').slice(0, 2000));
if (match) {
  const [, updates, styleOnly, style, layout] = match.map(Number);
  check('60 updates with work, the reads without a change none', updates === 60, line);
  check('getComputedStyle updates style first', styleOnly === 10, line);
  check('style resolved for each', style === 50, line);
  check('layout for each', layout === 50, line);
  check(
    'inline style named as what dirtied them',
    /inline-style div#box\.start 40x/.test(line),
    line,
  );
  check('the class change named', /element div#box\.(start|wide)/.test(line), line);
  check('the layout root named', /layout roots: \S+/.test(line), line);
}
if (failed.length) {
  console.log(`${failed.length} failed`);
  process.exit(1);
}
console.log('all ok');
process.exit(0);
