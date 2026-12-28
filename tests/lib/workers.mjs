// Functions of a test that run in the web workers of the page: the threads of the engine.
import fs from 'node:fs';
import path from 'node:path';
import { BROWSER } from './browser.mjs';

const CHANNEL = 'bl-test-workers';

// Firefox 162 ends the page when Playwright runs a script in a worker whose thread waits (1.66). There
// the engine's script itself listens for the functions of the tests (engineThatListens)
const LISTENS = BROWSER === 'firefox';

/**
 * Runs `fn` in every worker of page. Resolves with the results of those that answer within `ms`:
 * threads of the engine that wait do not.
 */
export async function inWorkers(page, fn, ms = 2000) {
  if (LISTENS)
    return page.evaluate(
      async ([name, call, ms]) => {
        const channel = new BroadcastChannel(name);
        const id = Math.random();
        const answers = [];
        channel.onmessage = ({ data }) => {
          if (data.id === id && 'answer' in data) answers.push(data.answer);
        };
        channel.postMessage({ id, call });
        await new Promise((resolve) => setTimeout(resolve, ms));
        channel.close();
        return answers;
      },
      [CHANNEL, `(${fn})()`, ms],
    );
  const silent = Symbol('silent');
  const answers = await Promise.all(
    page
      .workers()
      .map((worker) =>
        Promise.race([
          worker.evaluate(fn).catch(() => silent),
          new Promise((resolve) => setTimeout(resolve, ms, silent)),
        ]),
      ),
  );
  return answers.filter((answer) => answer !== silent);
}

/** Runs `fn` in every worker of page that starts from now on. Call it before the page loads. */
export async function inNewWorkers(page, fn) {
  if (!LISTENS) {
    page.on('worker', (worker) => worker.evaluate(fn).catch(() => {}));
    return;
  }
  await page.addInitScript(
    ([name, call]) => {
      const channel = new BroadcastChannel(name);
      channel.onmessage = ({ data }) => {
        // Not the message of another function to a new worker
        if (data.started && !data.call) channel.postMessage({ started: data.started, call });
      };
    },
    [CHANNEL, `(${fn})()`],
  );
}

/** Runs in a worker after engine.js. */
function listen(name) {
  if (typeof importScripts !== 'function') return;
  const channel = new BroadcastChannel(name);
  const self = Math.random();
  channel.onmessage = async ({ data: { id, started = self, call } }) => {
    // biome-ignore lint/security/noGlobalEval: a function of the test
    if (call && started === self) channel.postMessage({ id, answer: await (0, eval)(call) });
  };
  channel.postMessage({ started: self });
}

/** The engine folder for a site: `engine`, or in `dir` one of links whose engine.js listens. */
export function engineForWorkerCalls(engine, dir) {
  if (!LISTENS) return engine;
  fs.mkdirSync(dir);
  for (const name of fs.readdirSync(engine)) {
    // Compressed variants of the original script would take precedence over the listener.
    if (name === 'engine.js' || name.startsWith('engine.js.')) continue;
    fs.symlinkSync(path.resolve(engine, name), path.join(dir, name));
  }
  const script = fs.readFileSync(path.join(engine, 'engine.js'), 'utf8');
  fs.writeFileSync(
    path.join(dir, 'engine.js'),
    `${script}\n;(${listen})(${JSON.stringify(CHANNEL)});\n`,
  );
  return dir;
}
