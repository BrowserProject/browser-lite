// The interface objects of a window are read ahead in a realm of the engine's own in idle time
// once a page loaded (engine/src/InterfaceObjects.cpp), so the first page that walks over all names
// of its window does not pay for the host's compiling of the bindings. The debug log counts it:
// "[interfaces] done: <read> of <names> names read in <slices> slices, ...".
// - It runs once, after a first load and after a second one, reads every name in slices and leaves
//   no document.
// - The window of the page is untouched: interfaces it replaced, deleted or watches with a getter
//   before, and the objects it reads afterwards are its own.
// - A page's first walk over its names then takes a fraction of the time without the reading.
// - It waits while the user works; with Save-Data and with BL_IDLE_INTERFACES=0 it does not run.
//
//   node tests/engine/interface-objects-test.mjs [engine-dir]
import { fork } from 'node:child_process';
import { enginePath as resolveEngine, runEngine } from './engine-node.mjs';

const enginePath = resolveEngine(process.argv[2]);
process.env.BL_DEBUG = '1';
process.env.BL_TEST_HOOKS = '1';

// Before the reading: names replaced, deleted and made a getter that counts. check() reads them all
const PAGE = `<!DOCTYPE html><title>Interfaces</title><p>A page that loads quickly.</p><script>
let reads = 0;
window.HTMLAudioElement = 'replaced';
delete window.HTMLVideoElement;
Object.defineProperty(window, 'HTMLCanvasElement', { get() { reads++; return 'own'; }, configurable: true });
const paragraph = HTMLParagraphElement;
let events = 0;
for (const type of ['storage', 'message', 'error', 'unhandledrejection', 'load'])
  addEventListener(type, () => events++);
window.check = () => {
  const before = [reads, events].join();
  const failures = [];
  if (window.HTMLAudioElement !== 'replaced') failures.push('replaced');
  if ('HTMLVideoElement' in window) failures.push('deleted');
  if (window.HTMLCanvasElement !== 'own') failures.push('getter');
  if (paragraph !== HTMLParagraphElement || !(document.createElement('p') instanceof paragraph)) failures.push('own object');
  if (Object.getPrototypeOf(HTMLElement) !== Element || HTMLElement.constructor !== Function) failures.push('realm');
  const fresh = Object.getOwnPropertyDescriptor(window, 'HTMLTableCaptionElement');
  if (!fresh || typeof fresh.value !== 'function' || !fresh.writable || fresh.enumerable) failures.push('descriptor');
  return 'before=' + before + ' ' + (failures.join() || 'ok');
};
window.walk = () => {
  const names = Object.getOwnPropertyNames(window).filter((name) => /^[A-Z]/.test(name));
  const start = performance.now();
  let count = 0;
  for (const name of names) if (typeof window[name] === 'function') count++;
  return 'walk=' + (performance.now() - start).toFixed(1) + ' count=' + count;
};
</script>`;

const done = (line) => /\[interfaces\] done: (\d+) of (\d+) names read in (\d+) slices/.exec(line);

// One engine, in a process of its own: loads PAGE and runs steps(tools)
async function run(name, steps, { saveData = false } = {}) {
  const lines = [];
  let engine = null;
  let loads = 0;
  runEngine({
    enginePath,
    html: PAGE,
    url: `https://${name}.interfaces.test/`,
    width: 400,
    height: 300,
    onPrint: (text) => lines.push(text),
    onPrintErr: (text) => lines.push(text),
    onConsole: (message) => lines.push(`console ${message}`),
    onLoad: (event) => {
      engine = event.engine;
      if (saveData) engine._bl_set_preferences(8);
      loads++;
    },
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
  const waitFor = async (find, what, ms = 60000) => {
    const end = Date.now() + ms;
    for (;;) {
      const found = find();
      if (found) return found;
      if (Date.now() > end) throw new Error(`${name}: no ${what} within ${ms / 1000} s`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const load = async () => {
    const before = loads;
    if (engine)
      engine._bl_load_html(
        1,
        engine.stringToNewUTF8(PAGE),
        engine.stringToNewUTF8(`https://${name}.interfaces.test/`),
      );
    await waitFor(() => loads > before, 'load');
  };
  const evaluate = async (source) => {
    const from = lines.length;
    engine._bl_eval_script(1, engine.stringToNewUTF8(`console.log('ANSWER ' + ${source})`));
    const line = await waitFor(
      () => lines.slice(from).find((text) => /^console ANSWER /.test(text)),
      'answer',
    );
    return line.slice('console ANSWER '.length);
  };
  await waitFor(() => loads, 'load');
  return steps({
    lines,
    waitFor,
    load,
    evaluate,
    key: () => {
      for (const type of [0, 1])
        engine._bl_key(
          1,
          type,
          engine.stringToNewUTF8('Shift'),
          engine.stringToNewUTF8('ShiftLeft'),
          engine.stringToNewUTF8(''),
          16,
          0,
          0,
        );
    },
    // Live documents after a full GC
    documents: async () => {
      const from = lines.length;
      engine._bl_memory_report(1);
      const line = await waitFor(
        () => lines.slice(from).find((text) => /\[memory\] malloc/.test(text)),
        'memory report',
      );
      return Number(/documents (\d+)/.exec(line)[1]);
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

const RUNS = {
  // The reading, then the page's window, a second load and what is left of the realm
  ahead: () =>
    run('ahead', async ({ lines, waitFor, load, evaluate, documents, sleep }) => {
      const line = await waitFor(() => lines.find(done), 'reading of the interfaces');
      const window = await evaluate('check()');
      const walk = await evaluate('walk()');
      await load();
      const second = await evaluate('check()');
      await sleep(3000);
      return {
        line,
        window,
        walk,
        second,
        readings: lines.filter((text) => /\[interfaces\]/.test(text)).length,
        documents: await documents(),
      };
    }),
  // Only the walk after the reading
  walk: () =>
    run('walk', async ({ lines, waitFor, evaluate }) => {
      await waitFor(() => lines.find(done), 'reading of the interfaces');
      return { walk: await evaluate('walk()') };
    }),
  // The same walk without it
  off: () =>
    run('off', async ({ lines, evaluate, load, documents, sleep }) => {
      await sleep(2500);
      const walk = await evaluate('walk()');
      await load();
      await sleep(3000);
      return {
        walk,
        readings: lines.filter((text) => /\[interfaces\]/.test(text)).length,
        documents: await documents(),
      };
    }),
  // Keys every 300 ms for 4 s hold it off, then it runs
  user: () =>
    run('user', async ({ lines, waitFor, key, sleep }) => {
      for (let i = 0; i < 14; i++) {
        key();
        await sleep(300);
      }
      const early = lines.some((text) => /\[interfaces\]/.test(text));
      const line = await waitFor(() => lines.find(done), 'reading of the interfaces');
      return { early, line };
    }),
  saveData: () =>
    run(
      'save-data',
      async ({ lines, waitFor }) => ({
        line: await waitFor(() => lines.find((text) => /\[interfaces\]/.test(text)), 'stop'),
      }),
      { saveData: true },
    ),
};

if (process.env.INTERFACES_RUN) {
  process.send(await RUNS[process.env.INTERFACES_RUN](), () => process.exit(0));
} else {
  const runChild = (name, env = {}) =>
    new Promise((resolve, reject) => {
      const child = fork(import.meta.filename, [enginePath], {
        env: { ...process.env, ...env, INTERFACES_RUN: name },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        silent: true,
      });
      child.once('message', resolve);
      child.once('exit', (code) =>
        reject(new Error(`run ${name} ended with ${code} before its result`)),
      );
    });
  let failed = 0;
  const check = (name, ok, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
    if (!ok) failed++;
  };

  const ahead = await runChild('ahead');
  const [, read, names, slices] = done(ahead.line).map(Number);
  check('every name is read in slices', read === names && names > 500 && slices > 3, ahead.line);
  check('only once, also after a second load', ahead.readings === 1, `${ahead.readings}`);
  // One load event of its own, no read of its getter
  check("the page's window is untouched", ahead.window === 'before=0,1 ok', ahead.window);
  check('the next page too', ahead.second === 'before=0,1 ok', ahead.second);

  const off = await runChild('off', { BL_IDLE_INTERFACES: '0' });
  check('BL_IDLE_INTERFACES=0 turns it off', off.readings === 0, `${off.readings}`);
  check(
    'no document of the realm is left',
    ahead.documents === off.documents,
    `${ahead.documents} documents after a full GC, ${off.documents} without the reading`,
  );
  // The fastest of three engines each: a busy machine makes single walks several times longer
  const time = (result) => Number(/walk=([\d.]+)/.exec(result.walk)[1]);
  const withReading = [time(ahead)];
  const without = [time(off)];
  for (let i = 0; i < 2; i++) {
    withReading.push(time(await runChild('walk')));
    without.push(time(await runChild('off', { BL_IDLE_INTERFACES: '0' })));
  }
  check(
    'the first walk over the window takes less than half the time',
    Math.min(...withReading) < Math.min(...without) / 2,
    `${withReading.join(', ')} ms against ${without.join(', ')} ms`,
  );
  check(
    'and finds the same interfaces',
    /count=\d+/.exec(ahead.walk)[0] === /count=\d+/.exec(off.walk)[0],
  );

  const user = await runChild('user');
  check('it waits while the user works', !user.early);
  check('and runs afterwards', done(user.line), user.line);

  const saveData = await runChild('saveData');
  check('not with Save-Data', /stopped for Save-Data: 0 of 0/.test(saveData.line), saveData.line);

  if (failed) {
    console.log(`${failed} failed`);
    process.exit(1);
  }
  console.log('all ok');
  process.exit(0);
}
