// The mailboxes of the threads in Safari (engine/js/thread-mailbox.js): whatever moment a sender hits,
// a thread gets its mail without the page main thread, which stands still here, and its mailbox is
// closed while it works. In other browsers a sender finds an open wait, as with Emscripten's functions.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const SAFARI =
  'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/604.1';
const FIREFOX = 'Mozilla/5.0 Gecko/20100101 Firefox/140.0';
// Two mails go round three threads, which do nothing else: a lost wake-up stops them
const THREADS = 3;
const ROUND = 2;
const MAILS = 2000;
// Indices of words: how many threads started, how many mails were sent
const [STARTED, HOPS] = [0, 1];
// Each thread: its address (what Emscripten waits for), waiting_async, the mailbox's state, how many
// mails are in it, its mark; the page main thread is at 4096
const MAIN = 4096;
const address = (thread) => 8192 + thread * 256;
const [OPEN, STATE, SENT, MARK] = [112, 128, 132, 140];
const [NONE, PENDING, RECEIVED] = [0, 1, 2];

const macros = (text) =>
  text
    .replaceAll('{{{ C_STRUCTS.pthread.waiting_async }}}', String(OPEN))
    .replaceAll('{{{ CMD_CHECK_MAILBOX }}}', "'checkMailbox'");
const read = (name) =>
  macros(readFileSync(new URL(`../../engine/js/${name}`, import.meta.url), 'utf8'));

// The library's functions like Emscripten puts them into engine.js, for the thread at `self`
function library({ userAgent, self, mark, words, check, post }) {
  // A sender takes a while between its look at the mailbox and its mark: the turn may end there
  const slowMarks = {
    add(array, index, value) {
      const end = performance.now() + Math.random() * 0.3;
      while (performance.now() < end);
      return Atomics.add(array, index, value);
    },
  };
  for (const name of ['load', 'store', 'notify', 'waitAsync']) slowMarks[name] = Atomics[name];
  const context = vm.createContext({
    Atomics: slowMarks,
    Int32Array,
    SharedArrayBuffer,
    MessageChannel,
    ENVIRONMENT_IS_PTHREAD: self !== MAIN,
    ENVIRONMENT_IS_NODE: false,
    HEAP32: words,
    Module: { _bl__mail_mark: (thread) => (mark === 'shared' ? MAIN : thread) + MARK },
    PThread: { pthreads: {} },
    _emscripten_main_runtime_thread_id: () => MAIN,
    _pthread_self: () => self,
    blWebKitHost: /AppleWebKit/.test(userAgent),
    navigator: { userAgent },
    performance,
    postMessage: post,
    queueMicrotask,
    setTimeout,
    waitAsyncPolyfilled: false,
  });
  vm.runInContext(read('overdue-timers.js').replaceAll('!ENVIRONMENT_IS_NODE', 'true'), context);
  context.addToLibrary = (functions) => {
    for (const [name, value] of Object.entries(functions)) {
      if (name.endsWith('__deps')) continue;
      const global = name.startsWith('$') ? name.slice(1) : `_${name}`;
      const source = typeof value === 'string' ? value.slice(1) : value.toString();
      vm.runInContext(`var ${global} = ${source};`, context);
    }
  };
  vm.runInContext(read('thread-mailbox.js'), context);
  context.checkMailbox = () => {
    context.__emscripten_thread_mailbox_await(self);
    check();
  };
  return context;
}

// emscripten_thread_mailbox_send and _emscripten_check_mailbox (thread_mailbox.c)
function send(context, words, thread) {
  Atomics.add(words, (thread + SENT) >> 2, 1);
  if (Atomics.exchange(words, (thread + STATE) >> 2, PENDING) === PENDING) return;
  if (Atomics.load(words, (thread + OPEN) >> 2)) Atomics.notify(words, thread >> 2);
  else context.__emscripten_notify_mailbox_postmessage(thread, context._pthread_self());
}
function take(words, self) {
  Atomics.store(words, (self + STATE) >> 2, RECEIVED);
  const mails = Atomics.exchange(words, (self + SENT) >> 2, 0);
  Atomics.compareExchange(words, (self + STATE) >> 2, RECEIVED, NONE);
  return mails;
}

if (!isMainThread) {
  const { memory, index, userAgent, mark } = workerData;
  const words = new Int32Array(memory);
  const self = address(index);
  let messages = 0;
  let closed = 0;
  let turns = 0;
  const busy = (ms) => {
    const end = performance.now() + ms;
    while (performance.now() < end);
  };
  const pass = () => {
    if (Atomics.add(words, HOPS, 1) < MAILS) send(context, words, address((index + 1) % THREADS));
  };
  const context = library({
    userAgent,
    self,
    mark,
    words,
    check() {
      turns++;
      if (!Atomics.load(words, (self + OPEN) >> 2)) closed++;
      for (let mails = take(words, self); mails; mails--) {
        busy(Math.random() * 0.3);
        pass();
      }
    },
    post: () => messages++,
  });
  context.__emscripten_thread_mailbox_await(self);
  // Together: before its first wait a thread is only reached by a message of the page main thread
  Atomics.add(words, STARTED, 1);
  const start = () => {
    if (Atomics.load(words, STARTED) < THREADS) setTimeout(start, 1);
    else if (index < ROUND) pass();
  };
  start();
  parentPort.on('message', () => parentPort.postMessage({ messages, closed, turns }));
} else {
  // Also with one mark for all threads: the engine has 256 for any number
  for (const [userAgent, mark] of [
    [SAFARI, 'own'],
    [SAFARI, 'shared'],
    [FIREFOX, 'own'],
  ]) {
    const safari = userAgent === SAFARI;
    const memory = new SharedArrayBuffer(16384);
    const words = new Int32Array(memory);
    for (let i = 0; i < THREADS; i++) words[address(i) >> 2] = address(i);
    const workers = Array.from({ length: THREADS }, (_, index) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { memory, index, userAgent, mark },
      });
      worker.on('error', (error) => {
        throw error;
      });
      return worker;
    });
    while (Atomics.load(words, STARTED) < THREADS)
      await new Promise((resolve) => setTimeout(resolve, 5));
    // This thread stands still like a busy host page: the others go on without it
    const end = performance.now() + 20000;
    while (Atomics.load(words, HOPS) < MAILS && performance.now() < end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    assert.ok(
      Atomics.load(words, HOPS) >= MAILS,
      `stopped after ${words[HOPS]} mails: ${userAgent}, ${mark} mark`,
    );
    for (const worker of workers) {
      worker.postMessage(0);
      const [{ messages, closed, turns }] = await once(worker, 'message');
      assert.equal(messages, 0, 'nothing goes through the page main thread');
      assert.equal(closed, safari ? turns : 0, 'closed in every turn, in Safari only');
    }
    // A thread that rests has an open mailbox
    await new Promise((resolve) => setTimeout(resolve, 50));
    const all = (offset) =>
      Array.from({ length: THREADS }, (_, i) => Atomics.load(words, (address(i) + offset) >> 2));
    assert.deepEqual(all(OPEN), [1, 1, 1]);
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
  console.log('ok   every thread gets its mail while the page main thread stands still');
}
