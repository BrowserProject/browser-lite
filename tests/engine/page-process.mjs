// One engine in a process of its own that loads a page, for tests that watch what the engine does in
// idle time (interface-objects-test.mjs, warm-up-test.mjs).
import { fork } from 'node:child_process';
import { runEngine } from './engine-node.mjs';

/**
 * Loads `html` in a new engine, with `emptyFirst` only an empty page (about:blank), and runs
 * `steps(tools)`: the lines the engine and the console printed, waitFor, load (`html` again),
 * evaluate, key, documents and sleep.
 */
export async function runPage(
  name,
  { enginePath, html, emptyFirst = false, saveData = false },
  steps,
) {
  const lines = [];
  let engine = null;
  let loads = 0;
  runEngine({
    enginePath,
    html: emptyFirst ? undefined : html,
    url: emptyFirst ? 'about:blank' : `https://${name}.test/`,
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
        engine.stringToNewUTF8(html),
        engine.stringToNewUTF8(`https://${name}.test/`),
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

/** Runs `file` again as a child process with `env` and resolves with the message it sends. */
export const runChild = (file, args, env) =>
  new Promise((resolve, reject) => {
    const child = fork(file, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      silent: true,
    });
    child.once('message', resolve);
    child.once('exit', (code) =>
      reject(new Error(`${JSON.stringify(env)} ended with ${code} before its result`)),
    );
  });
