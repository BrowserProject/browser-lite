// The lazy files of engine/lazy-idle.txt load into memory in idle time once a page loaded
// (engine/src/LazyIdleLoad.cpp). Every synchronous read of a lazy file is a log line
// "[lazy] <path> <bytes> bytes in <ms> ms"; the test counts them around a probe like those of
// challenge scripts: canvas fillText and measureText with emoji and Thai, FontFace.load of a local
// family drawn with emoji, Intl.DisplayNames of languages and regions.
// - Right at the load, before the stage, the probe reads its files synchronously.
// - Once the stage is done the same probe reads none.
// - In a long task that starts after the load the probe reads none either: the stage runs on the
//   page main thread meanwhile, and the task takes the files from memory.
// - With Save-Data the stage does not run.
//
//   node tests/engine/lazy-idle-test.mjs [engine-dir]
import { fork } from 'node:child_process';
import { enginePath as resolveEngine, runEngine } from './engine-node.mjs';

const enginePath = resolveEngine(process.argv[2]);
process.env.BL_DEBUG = '1';
process.env.BL_TEST_HOOKS = '1';

// Smileys and flags (emoji slices 000 and 008), Thai, the names of a language and a region
const PROBE = `(async () => {
  const context = document.createElement('canvas').getContext('2d');
  context.font = '20px sans-serif';
  context.fillText('Probe \\u{1F600} \\u{1F1E8}\\u{1F1ED} \\u0E2A\\u0E27\\u0E31\\u0E2A\\u0E14\\u0E35', 0, 20);
  const width = context.measureText('\\u{1F603} \\u{1F1E9}\\u{1F1EA} \\u0E44\\u0E17\\u0E22').width;
  const face = new FontFace('Probe', 'local("Noto Sans")');
  document.fonts.add(await face.load());
  context.font = '20px Probe';
  context.fillText('\\u{1F604}\\u{1F1EB}\\u{1F1F7}', 0, 40);
  const names = new Intl.DisplayNames(['en'], { type: 'language' }).of('de') + ' ' +
    new Intl.DisplayNames(['en'], { type: 'region' }).of('CH');
  return width > 0 && names === 'German Switzerland' ? 'PROBED' : 'WRONG ' + width + ' ' + names;
})()`;

const syncRead = (line) => /\[lazy\] (lazy\/\S+) \d+ bytes in \d+ ms/.exec(line)?.[1];

// One engine: html loads, then (unless early) waits for the stage's last line and runs the probe
// through the debug eval. Returns the log lines and the index where the probe started.
async function run({ name, html, early = false, saveData = false }) {
  const lines = [];
  let engine = null;
  const loaded = new Promise((resolve) => {
    runEngine({
      enginePath,
      html,
      url: `https://${name}.lazy-idle.test/`,
      width: 400,
      height: 300,
      onPrint: (text) => lines.push(text),
      onPrintErr: (text) => lines.push(text),
      onConsole: (message) => lines.push(`console ${message}`),
      onLoad: (event) => {
        engine = event.engine;
        if (saveData) engine._bl_set_preferences(8);
        resolve();
      },
    }).catch((error) => {
      console.error(error);
      process.exit(1);
    });
  });
  const waitFor = async (predicate, what, ms = 60000) => {
    const end = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > end) throw new Error(`${name}: no ${what} within ${ms / 1000} s`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  await loaded;
  const stageEnd = () => lines.some((line) => /\[lazy\] idle load (done|stopped)/.test(line));
  if (early) {
    await waitFor(
      () => lines.some((line) => /console PROBED|console WRONG/.test(line)),
      'probe result',
    );
    await waitFor(stageEnd, 'end of the idle load');
    return { lines, probeAt: 0 };
  }
  await waitFor(stageEnd, 'end of the idle load');
  const probeAt = lines.length;
  if (!saveData) {
    engine._bl_eval_script(
      1,
      engine.stringToNewUTF8(`${PROBE}.then((result) => console.log(result))`),
    );
    await waitFor(
      () => lines.slice(probeAt).some((line) => /console (PROBED|WRONG)/.test(line)),
      'probe result',
    );
  }
  return { lines, probeAt };
}

const PAGE = '<!DOCTYPE html><title>Lazy idle</title><p>A page that loads quickly.</p>';
const RUNS = {
  early: {
    html: `${PAGE}<script>addEventListener('load', () => ${PROBE}.then((result) => console.log(result)))</script>`,
    early: true,
  },
  late: { html: PAGE },
  busy: {
    html: `${PAGE}<script>addEventListener('load', () => setTimeout(() => {
      const end = Date.now() + 8000;
      while (Date.now() < end);
      ${PROBE}.then((result) => console.log(result));
    }))</script>`,
    early: true,
  },
  'save-data': { html: PAGE, saveData: true },
};

// Each run in an engine of its own (a child process), which sends back its log lines
if (process.env.LAZY_IDLE_RUN) {
  const name = process.env.LAZY_IDLE_RUN;
  process.send(await run({ name, ...RUNS[name] }), () => process.exit(0));
} else {
  const runChild = (name) =>
    new Promise((resolve, reject) => {
      const child = fork(import.meta.filename, [enginePath], {
        env: { ...process.env, LAZY_IDLE_RUN: name },
        stdio: 'ignore',
      });
      child.once('message', resolve);
      child.once('exit', (code) =>
        reject(new Error(`run ${name} ended with ${code} before its result`)),
      );
    });

  const failed = [];
  const check = (name, ok, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (${detail})`}`);
    if (!ok) failed.push(name);
  };

  // 1. Probe at the load event: before the stage, the files are read synchronously
  const early = await runChild('early');
  const earlyReads = early.lines.map(syncRead).filter(Boolean);
  check(
    'the probe gives the right result',
    early.lines.includes('console PROBED'),
    early.lines.filter((line) => /console/.test(line)).join(' | '),
  );
  check(
    'before the stage the probe reads emoji, Thai and ICU names synchronously',
    ['emoji/Noto-COLRv1.000', 'emoji/Noto-COLRv1.008', 'NotoSansThai', 'lang/', 'region/'].every(
      (part) => earlyReads.some((path) => path.includes(part)),
    ),
    earlyReads.join(', '),
  );

  // 2. Probe after the stage: no synchronous read at all
  const late = await runChild('late');
  const done = late.lines.find((line) => /\[lazy\] idle load done/.test(line)) ?? '';
  const files = Number(/: (\d+) files/.exec(done)?.[1] ?? 0);
  const preloaded = late.lines
    .slice(0, late.probeAt)
    .filter((line) => /in memory ahead of its first read/.test(line));
  check(
    'the idle load finished with its files in memory',
    files > 0 && preloaded.length >= files,
    done,
  );
  const lateReads = late.lines.slice(late.probeAt).map(syncRead).filter(Boolean);
  const lateResult = late.lines
    .slice(late.probeAt)
    .find((line) => /console (PROBED|WRONG)/.test(line));
  check(
    'after the stage the probe gives the same result',
    lateResult === 'console PROBED',
    lateResult,
  );
  check(
    'after the stage the probe reads no lazy file synchronously',
    lateReads.length === 0,
    lateReads.join(', '),
  );

  // 3. Probe in a long task after the load: the stage went on beside it
  const busy = await runChild('busy');
  const busyReads = busy.lines.map(syncRead).filter(Boolean);
  check(
    'in a long task after the load the probe gives the same result',
    busy.lines.includes('console PROBED'),
    busy.lines.filter((line) => /console/.test(line)).join(' | '),
  );
  check(
    'in a long task after the load the probe reads no lazy file synchronously',
    busyReads.length === 0,
    busyReads.join(', '),
  );

  // 4. Save-Data: the stage stops before its first file
  const saving = await runChild('save-data');
  check(
    'with Save-Data the idle load stops',
    saving.lines.some((line) => /idle load stopped for Save-Data: 0 files/.test(line)),
    saving.lines.filter((line) => /idle load/.test(line)).join(' | '),
  );

  if (failed.length) {
    console.log(`${failed.length} failed`);
    process.exit(1);
  }
  console.log('all ok');
  process.exit(0);
}
