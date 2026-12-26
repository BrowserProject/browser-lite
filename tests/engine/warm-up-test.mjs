// After the start a page of the engine's own runs what most pages do (engine/src/WarmUp.cpp,
// engine/js/warm-up.js), so the first page does not pay for the host's compiling of the engine. The
// debug log counts it: "[warm-up] done: <n> steps, ...".
// - Every step runs without an error, once, and the page and its document go away afterwards.
// - The page of the view does not notice it.
// - A page with much style, layout and script then takes clearly less time than without it.
// - It waits while the user works, ends once a visible view has a page, and does not run with
//   Save-Data and with BL_WARM_UP=0.
// How it gets on with a page, input and a slow network in a browser: tests/core/warm-up-test.mjs.
//
//   node tests/engine/warm-up-test.mjs [engine-dir]
import { enginePath as resolveEngine } from './engine-node.mjs';
import { runChild as runChildProcess, runPage } from './page-process.mjs';

const enginePath = resolveEngine(process.argv[2]);
process.env.BL_DEBUG = '1';
process.env.BL_TEST_HOOKS = '1';

// work() is what a page brings: styles, markup, a layout and a script that was never parsed
const PAGE = `<!DOCTYPE html><title>Warm-up</title><p>A page that loads quickly.</p><script>
let events = 0;
for (const type of ['storage', 'message', 'error', 'unhandledrejection', 'warm', 'load'])
  addEventListener(type, () => events++);
window.check = () => [events, document.querySelectorAll('*').length, Object.keys(window).filter((name) => /warm/i.test(name)).length].join();
window.work = () => {
  const start = performance.now();
  const style = document.createElement('style');
  style.textContent = Array.from({ length: 300 }, (_, i) => '.r' + i + ' > .s' + i + ':hover, .q' + i + ' { display: flex; margin: 1px ' + i + 'px; color: rgb(' + (i % 255) + ' 2 3); border: 1px solid #abc; transition: opacity .2s; background: linear-gradient(red, blue) }').join('');
  document.head.append(style);
  const host = document.createElement('div');
  host.innerHTML = Array.from({ length: 200 }, (_, i) => '<section class="q' + i + '"><h2>Title ' + i + '</h2><p>Some words <b>bold</b> and <a href="/x' + i + '">a link</a>.</p><ul><li>One<li>Two</ul></section>').join('');
  document.body.append(host);
  const height = host.getBoundingClientRect().height;
  const source = Array.from({ length: 200 }, (_, i) => 'function f' + i + '(a, { b = ' + i + ', ...c } = {}) { const d = [...a].map((e) => e * b).filter(Boolean); for (const [k, v] of Object.entries(c)) d.push(k + v); return d.length > 2 ? d.join() : null; } f' + i + '([1, 2, 3], { x: 1 });').join('');
  new Function(source)();
  return 'work=' + (performance.now() - start).toFixed(1) + ' height=' + (height > 0);
};
window.spin = (ms) => { for (const end = performance.now() + ms; performance.now() < end;); return 'spun'; };
</script>`;

const done = (line) => /\[warm-up\] done: (\d+) steps/.exec(line);
const END = /\[warm-up\] (done|failed|a page is there|not with)/;
const lineOf = (lines) => lines.find((text) => END.test(text));
const run = (name, steps, options) =>
  runPage(name, { enginePath, html: PAGE, emptyFirst: true, ...options }, steps);

const RUNS = {
  warm: () =>
    run('warm', async ({ lines, waitFor, load, evaluate, documents, sleep }) => {
      const line = await waitFor(() => lineOf(lines), 'warm-up');
      await load();
      const page = await evaluate('check()');
      const work = await evaluate('work()');
      await load();
      await sleep(3000);
      return {
        line,
        page,
        work,
        lines: lines.filter((text) => END.test(text)).length,
        documents: await documents(),
      };
    }),
  off: () =>
    run('off', async ({ lines, load, evaluate, documents, sleep }) => {
      await sleep(3000);
      await load();
      const work = await evaluate('work()');
      await load();
      await sleep(3000);
      return { work, line: lineOf(lines), documents: await documents() };
    }),
  // Keys every 300 ms for 4 s hold it off, then it runs
  user: () =>
    run('user', async ({ lines, waitFor, key, sleep }) => {
      for (let i = 0; i < 14; i++) {
        key();
        await sleep(300);
      }
      const during = lineOf(lines);
      return { during, line: await waitFor(() => lineOf(lines), 'warm-up') };
    }),
  page: () =>
    run('page', async ({ lines, waitFor, load, documents, sleep }) => {
      await waitFor(() => lines.some((text) => /\[warm-up\] starts/.test(text)), 'start');
      await sleep(500);
      await load();
      await load();
      await sleep(3000);
      return { line: lineOf(lines), documents: await documents() };
    }),
  saveData: () =>
    run(
      'save-data',
      async ({ lines, waitFor }) => ({ line: await waitFor(() => lineOf(lines), 'end') }),
      { saveData: true },
    ),
};

if (process.env.WARM_UP_RUN) {
  process.send(await RUNS[process.env.WARM_UP_RUN](), () => process.exit(0));
} else {
  const runChild = (name, env = { BL_WARM_UP: '1' }) =>
    runChildProcess(import.meta.filename, [enginePath], { ...env, WARM_UP_RUN: name });
  let failed = 0;
  const check = (name, ok, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
    if (!ok) failed++;
  };

  const warm = await runChild('warm');
  check('every step runs', Number(done(warm.line)?.[1]) > 800, warm.line);
  check('only once', warm.lines === 1, `${warm.lines} lines`);
  const off = await runChild('off', { BL_WARM_UP: '0' });
  check('BL_WARM_UP=0 turns it off', off.line === undefined, off.line);
  // The load event of its own, its six elements, no name of the warm-up
  check('the page does not notice it', warm.page === '1,6,0', warm.page);
  check(
    'no document of it is left',
    warm.documents === off.documents,
    `${warm.documents} documents after a full GC, ${off.documents} without it`,
  );
  // Medians of three engines each: a busy machine makes single runs several times longer
  const time = (result) => Number(/work=([\d.]+) height=true/.exec(result.work)[1]);
  const median = (values) => values.toSorted((a, b) => a - b)[1];
  const withIt = [time(warm)];
  const without = [time(off)];
  for (let i = 0; i < 2; i++) {
    withIt.push(time(await runChild('warm')));
    without.push(time(await runChild('off', { BL_WARM_UP: '0' })));
  }
  check(
    'the first work of a page takes less time',
    median(withIt) < median(without) * 0.85,
    `${withIt.join(', ')} ms against ${without.join(', ')} ms`,
  );

  const user = await runChild('user');
  check('it waits while the user works', !user.during, user.during);
  check('and goes on afterwards', !!done(user.line), user.line);
  const page = await runChild('page');
  check('it ends when a view has a page', /a page is there/.test(page.line), page.line);
  check(
    'and leaves no document either',
    page.documents === off.documents,
    `${page.documents} documents`,
  );
  const saveData = await runChild('saveData');
  check('not with Save-Data', /not with Save-Data/.test(saveData.line), saveData.line);

  if (failed) {
    console.log(`${failed} failed`);
    process.exit(1);
  }
  console.log('all ok');
  process.exit(0);
}
