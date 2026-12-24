// Synchronous requests of the engine threads (engine/js/sync-requests.js): Safari runs timers and
// animation frames during the wait, the engine must get them afterwards, one per task. Before a
// request it sets the overdue timers of the browser to now (engine/js/overdue-timers.js).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = ['engine-pre.js', 'overdue-timers.js', 'sync-requests.js']
  .map((name) => readFileSync(new URL(`../../engine/js/${name}`, import.meta.url), 'utf8'))
  .join('\n');
const safari =
  'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/604.1';

// A worker with timers that run by hand
function worker(userAgent, pthread = true) {
  const due = new Map();
  let next = 1;
  const add = (callback, _delay, ...args) => {
    due.set(next, () => callback(...args));
    return next++;
  };
  const self = {
    addEventListener() {},
    setTimeout: add,
    setInterval: add,
    requestAnimationFrame: (callback) => add(callback, 0, 16),
    clearTimeout: (id) => due.delete(id),
    clearInterval: (id) => due.delete(id),
    cancelAnimationFrame: (id) => due.delete(id),
  };
  const native = self.setTimeout;
  const timers = { waits: 0, answers: 0 };
  const context = vm.createContext({
    self,
    navigator: { userAgent },
    ENVIRONMENT_IS_PTHREAD: pthread,
    ENVIRONMENT_IS_NODE: false,
    blTurnBegins() {},
    Atomics: { waitAsync: () => timers.waits++, notify: () => timers.answers++ },
  });
  vm.runInContext(code, context);
  const fire = () => {
    const calls = [...due.values()];
    due.clear();
    for (const call of calls) call();
    return calls.length;
  };
  return { self, fire, native, timers, send: (request) => context.blSendSync(request) };
}

for (const [userAgent, pthread] of [
  [`${safari} Chrome/140`, true],
  ['Mozilla/5.0 Gecko/20100101 Firefox/140.0', true],
  [safari, false],
]) {
  const { self, native, timers, send } = worker(userAgent, pthread);
  assert.equal(self.setTimeout, native);
  let sent = 0;
  send({ send: () => sent++ });
  assert.equal(sent, 1);
  assert.equal(timers.waits, 0);
}

const { self, fire, timers, send } = worker(safari);
const log = [];
self.setTimeout((...args) => log.push(args), 5, 'a', 'b');
fire();
assert.deepEqual(log, [['a', 'b']]);

// Three calls and a cancelled one come due during a request
log.length = 0;
self.setTimeout(() => log.push('timeout'));
self.requestAnimationFrame((time) => log.push(`frame ${time}`));
const cancelled = self.setTimeout(() => log.push('cancelled'));
self.setInterval(() => log.push('interval'));
send({
  send() {
    assert.deepEqual(timers, { waits: 1, answers: 1 });
    assert.equal(fire(), 4);
  },
});
assert.deepEqual(log, []);
self.clearTimeout(cancelled);
fire();
assert.deepEqual(log, ['timeout']);
fire();
assert.deepEqual(log, ['timeout', 'frame 16']);
fire();
assert.deepEqual(log, ['timeout', 'frame 16', 'interval']);
assert.equal(fire(), 0);

// A held call that waits for a request itself, and a request that fails
log.length = 0;
self.setTimeout(() => {
  send({ send: fire });
  log.push('first');
});
self.setTimeout(() => log.push('second'));
assert.throws(
  () =>
    send({
      send() {
        fire();
        throw new Error('offline');
      },
    }),
  /offline/,
);
fire();
assert.deepEqual(log, ['first']);
while (fire());
assert.deepEqual(log, ['first', 'second']);
