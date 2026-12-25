// Which web workers stay for the next thread (engine/js/workers.js): all but those whose thread lent
// its machine stack (lent-stacks.js), of which only the reserve stays. A thread without a loaded
// worker waits 60 to 180 ms for a new one. And when a worker ends that still loads engine.js.
//   node tests/engine-js/workers-test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../engine/js/workers.js', import.meta.url), 'utf8');

class FakeWorker {
  listeners = [];
  addEventListener(type, listener) {
    if (type === 'message') this.listeners.push(listener);
  }
  say(data) {
    for (const listener of this.listeners) listener({ data });
  }
}

function pool(size) {
  const ended = [];
  const PThread = {
    unusedWorkers: Array.from({ length: size }, () => new FakeWorker()),
    pthreads: {},
    allocateUnusedWorker() {
      const worker = new FakeWorker();
      PThread.unusedWorkers.push(worker);
      return worker;
    },
    loadWasmModuleToWorker: (worker) => Promise.resolve(worker),
    returnWorkerToPool: (worker) => PThread.unusedWorkers.push(worker),
    terminateAllThreads() {},
  };
  const context = vm.createContext({
    ENVIRONMENT_IS_PTHREAD: false,
    ENVIRONMENT_IS_NODE: true,
    Module: {},
    PThread,
    performance,
    setTimeout: () => 1,
    clearTimeout() {},
    terminateWorker: (worker) => ended.push(worker),
  });
  vm.runInContext(source, context);
  vm.runInContext('blKeepWorkers(2)', context);
  return { PThread, ended };
}

// Threads of the start that end leave their workers to the next ones
{
  const { PThread, ended } = pool(8);
  const threads = Array.from({ length: 6 }, () => PThread.getNewWorker());
  assert.equal(PThread.unusedWorkers.length, 2);
  for (const worker of threads) PThread.returnWorkerToPool(worker);
  assert.equal(PThread.unusedWorkers.length, 8);
  assert.equal(ended.length, 0);
}

// Those that lent stacks end, but not below the reserve
{
  const { PThread, ended } = pool(2);
  const lenders = Array.from({ length: 8 }, () => PThread.getNewWorker());
  for (const worker of lenders) worker.say({ blLendsStack: true });
  assert.equal(PThread.unusedWorkers.length, 0);
  for (const worker of lenders) PThread.returnWorkerToPool(worker);
  assert.equal(PThread.unusedWorkers.length, 2);
  assert.equal(ended.length, 6);
}
// A worker of the pool that is ended before its first message, after it or after a failed load
function endedWorker(userAgent) {
  const workers = [];
  class LoadingWorker extends EventTarget {
    ended = false;
    terminate() {
      this.ended = true;
    }
  }
  const PThread = {
    unusedWorkers: [new LoadingWorker(), new LoadingWorker(), new LoadingWorker()],
    pthreads: {},
    allocateUnusedWorker: () => new LoadingWorker(),
    loadWasmModuleToWorker: (worker) => Promise.resolve(worker),
    terminateAllThreads() {
      for (const worker of PThread.unusedWorkers) worker.terminate();
    },
  };
  workers.push(...PThread.unusedWorkers);
  const context = vm.createContext({
    ENVIRONMENT_IS_PTHREAD: false,
    ENVIRONMENT_IS_NODE: false,
    ABORT: false,
    ErrorEvent: class extends Event {},
    AbortController,
    navigator: { userAgent },
    console: { warn() {} },
    Module: {},
    PThread,
  });
  vm.runInContext(source, context);
  vm.runInContext('blWatchWorkerLoads()', context);
  const [loading, runs, failed] = workers;
  runs.dispatchEvent(new Event('message'));
  PThread.terminateAllThreads();
  return { loading, runs, failed };
}

// Firefox before 162: the end waits until engine.js runs or its load failed
{
  const { loading, runs, failed } = endedWorker('Gecko/20100101 Firefox/155.0');
  assert.deepEqual([loading.ended, runs.ended, failed.ended], [false, true, false]);
  loading.dispatchEvent(new Event('message'));
  failed.dispatchEvent(new Event('error'));
  assert.deepEqual([loading.ended, failed.ended], [true, true]);
}

// Elsewhere it ends at once
for (const userAgent of ['Chrome/148.0.0.0 Safari/537.36', 'Gecko/20100101 Firefox/162.0']) {
  const { loading, runs, failed } = endedWorker(userAgent);
  assert.deepEqual([loading.ended, runs.ended, failed.ended], [true, true, true]);
}
console.log('ok   workers');
