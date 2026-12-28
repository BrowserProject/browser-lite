// The mailboxes of the threads in Safari (engine/js/thread-mailbox.js):
// - whatever moment a sender hits, a thread gets its mail without the page main thread, which stands
//   still here, and its mailbox is closed while it works
// - a thread also gets its mail when the browser loses every answer of Atomics.waitAsync
// - a thread at rest has no timer
// - a thread that takes the worker and the address of one that ended gets its mail, also the one sent
//   before it started
// In other browsers a sender finds an open wait, as with Emscripten's functions.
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
// When each answer is lost a mail takes up to 40 ms
const MAILS_WHEN_LOST = 100;
// Indices of words: how many threads started, how many mails were sent, how many to send
const [STARTED, HOPS, GOAL] = [0, 1, 2];
// Each thread: its address (what Emscripten waits for), waiting_async, the state of Emscripten's
// queue, how many mails are in it, where our mailbox is (0 for none), whether the thread waits for an
// answer, whether that was lost, two places for our mailbox (mark and state); the page main thread is
// at 4096
const MAIN = 4096;
const address = (thread) => 8192 + thread * 256;
const [OPEN, QUEUE, SENT, BOX, WAITING, LOST] = [112, 128, 132, 140, 144, 148];
const BOXES = [160, 176];
const [NONE, PENDING, RECEIVED] = [0, 1, 2];
const [CLOSED, RESTING] = [0, 2];

const macros = (text) =>
  text
    .replaceAll('{{{ C_STRUCTS.pthread.waiting_async }}}', String(OPEN))
    .replaceAll('{{{ CMD_CHECK_MAILBOX }}}', "'checkMailbox'");

// A browser whose run loop sleeps through every answer until it goes round for another reason, at the
// thread `self`: after(call) is a call for which it goes round
function losingBrowser(words, self) {
  let answer = null;
  return {
    waitAsync(_array, index) {
      const value = new Promise((resolve) => {
        answer = resolve;
      });
      Atomics.store(words, ((index << 2) + WAITING) >> 2, 1);
      return { value };
    },
    notify(array, index) {
      const thread = index << 2;
      const waits = (thread - address(0)) % 256 === 0 && thread < address(THREADS);
      if (!waits) return Atomics.notify(array, index);
      if (Atomics.exchange(words, (thread + WAITING) >> 2, 0))
        Atomics.store(words, (thread + LOST) >> 2, 1);
      return 0;
    },
    after:
      (call) =>
      (...args) => {
        call(...args);
        if (Atomics.exchange(words, (self + LOST) >> 2, 0)) answer('ok');
      },
  };
}
const read = (name) =>
  macros(readFileSync(new URL(`../../engine/js/${name}`, import.meta.url), 'utf8'));

// Like engine/src/ThreadMailbox.cpp: a thread that starts gets a mailbox, here in the other place
const ends = new Map();
function ownMailbox(words, self) {
  const box = (self + BOX) >> 2;
  if (!Atomics.load(words, box)) {
    const place = self + BOXES[(ends.get(self) ?? 0) % 2];
    Atomics.add(words, place >> 2, 1);
    Atomics.store(words, box, place);
  }
  return Atomics.load(words, box);
}
function endThread(words, self) {
  ends.set(self, (ends.get(self) ?? 0) + 1);
  Atomics.store(words, (self + BOX) >> 2, 0);
}

// The library's functions like Emscripten puts them into engine.js, for the thread at `self`
function library({ userAgent, self, words, check, post, browser }) {
  const timeout = (call, ms) => setTimeout(browser?.after(call) ?? call, ms);
  // A sender takes a while between its look at the mailbox and its mark: the turn may end there
  const slowMarks = {
    add(array, index, value) {
      const end = performance.now() + Math.random() * 0.3;
      while (performance.now() < end);
      return Atomics.add(array, index, value);
    },
  };
  for (const name of ['load', 'store', 'notify', 'waitAsync'])
    slowMarks[name] = browser?.[name] ?? Atomics[name];
  const context = vm.createContext({
    Atomics: slowMarks,
    Int32Array,
    SharedArrayBuffer,
    MessageChannel,
    ENVIRONMENT_IS_PTHREAD: self !== MAIN,
    ENVIRONMENT_IS_NODE: false,
    HEAP32: words,
    Module: {
      _bl__own_mailbox: () => ownMailbox(words, self),
      _bl__mailbox: (thread) => Atomics.load(words, (thread + BOX) >> 2),
    },
    PThread: { pthreads: {} },
    _emscripten_main_runtime_thread_id: () => MAIN,
    _pthread_self: () => self,
    blBrowserTimeout: timeout,
    blWebKitHost: /AppleWebKit/.test(userAgent),
    navigator: { userAgent },
    performance,
    postMessage: post,
    queueMicrotask,
    setTimeout: timeout,
    waitAsyncPolyfilled: false,
    wasmMemory: { buffer: words.buffer },
  });
  vm.runInContext(read('thread-garbage.js'), context);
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

const state = (words, thread) =>
  Atomics.load(words, (Atomics.load(words, (thread + BOX) >> 2) >> 2) + 1);

// emscripten_thread_mailbox_send and _emscripten_check_mailbox (thread_mailbox.c)
function send(context, words, thread) {
  Atomics.add(words, (thread + SENT) >> 2, 1);
  if (Atomics.exchange(words, (thread + QUEUE) >> 2, PENDING) === PENDING) return;
  if (Atomics.load(words, (thread + OPEN) >> 2)) Atomics.notify(words, thread >> 2);
  else context.__emscripten_notify_mailbox_postmessage(thread, context._pthread_self());
}
function take(words, self) {
  Atomics.store(words, (self + QUEUE) >> 2, RECEIVED);
  const mails = Atomics.exchange(words, (self + SENT) >> 2, 0);
  Atomics.compareExchange(words, (self + QUEUE) >> 2, RECEIVED, NONE);
  return mails;
}

if (!isMainThread) {
  const { memory, index, userAgent, loses } = workerData;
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
    if (Atomics.add(words, HOPS, 1) < words[GOAL])
      send(context, words, address((index + 1) % THREADS));
  };
  const browser = loses ? losingBrowser(words, self) : null;
  const context = library({
    userAgent,
    self,
    words,
    browser,
    check() {
      turns++;
      if (state(words, self) === CLOSED) closed++;
      for (let mails = take(words, self); mails; mails--) {
        busy(Math.random() * 0.3);
        pass();
      }
    },
    post(message) {
      messages++;
      parentPort.postMessage(message);
    },
  });
  // Emscripten's messages and those of the test
  const receive = (message) => {
    if (message.cmd) context.checkMailbox();
    else if (message.pass) pass();
    else if (message.end) endThread(words, self);
    else if (message.start) context.__emscripten_thread_mailbox_await(self);
    else parentPort.postMessage({ messages, closed, turns });
  };
  parentPort.on('message', browser?.after(receive) ?? receive);
  context.__emscripten_thread_mailbox_await(self);
  // Together: before its first wait a thread is only reached by a message of the page main thread
  Atomics.add(words, STARTED, 1);
  const start = () => {
    if (Atomics.load(words, STARTED) < THREADS) setTimeout(start, 1);
    else if (index < ROUND) pass();
  };
  start();
} else {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const [userAgent, loses] of [
    [SAFARI, false],
    [SAFARI, true],
    [FIREFOX, false],
  ]) {
    const safari = userAgent === SAFARI;
    const mails = loses ? MAILS_WHEN_LOST : MAILS;
    const memory = new SharedArrayBuffer(16384);
    const words = new Int32Array(memory);
    words[GOAL] = mails;
    for (let i = 0; i < THREADS; i++) words[address(i) >> 2] = address(i);
    const workers = Array.from({ length: THREADS }, (_, index) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { memory, index, userAgent, loses },
      });
      worker.on('error', (error) => {
        throw error;
      });
      // Like Emscripten: the message of a thread for another one
      worker.on('message', ({ targetThread, cmd }) => {
        if (cmd) workers[(targetThread - address(0)) / 256].postMessage({ cmd });
      });
      return worker;
    });
    while (Atomics.load(words, STARTED) < THREADS) await sleep(5);
    // This thread stands still like a busy host page: the others go on without it. Only an answer
    // that is lost for a thread at rest needs it
    const arrived = async (count) => {
      const end = performance.now() + 20000;
      while (Atomics.load(words, HOPS) < count && performance.now() < end)
        if (loses) await sleep(5);
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      assert.ok(
        Atomics.load(words, HOPS) >= count,
        `stopped after ${words[HOPS]} mails: ${userAgent}, loses ${loses}`,
      );
    };
    await arrived(mails);
    let sum = 0;
    for (const worker of workers) {
      worker.postMessage({});
      let stats;
      do [stats] = await once(worker, 'message');
      while (stats.cmd);
      sum += stats.messages;
      if (safari) assert.equal(stats.closed, stats.turns, 'closed in every turn');
    }
    if (!safari) assert.equal(sum, 0, 'only Safari needs messages');
    // Rarely a thread rests in between
    else if (!loses) assert.ok(sum < mails / 10, `${sum} messages`);

    await sleep(200);
    const all = (value) => Array.from({ length: THREADS }, (_, i) => value(address(i)));
    if (safari) {
      const states = all((thread) => state(words, thread));
      assert.deepEqual(states, [RESTING, RESTING, RESTING], 'no timer at rest');
    }
    const flags = all((thread) => Atomics.load(words, (thread + OPEN) >> 2));
    assert.deepEqual(flags, safari ? [0, 0, 0] : [1, 1, 1]);
    // Twice more round all threads, which rest now
    const rounds = async (between) => {
      words[GOAL] = words[HOPS] + 2 * THREADS;
      workers[0].postMessage({ pass: true });
      await between?.();
      await arrived(words[GOAL]);
    };
    await rounds();
    if (safari) {
      workers[1].postMessage({ end: true });
      await sleep(50);
      await rounds(async () => {
        await sleep(50);
        workers[1].postMessage({ start: true });
        // It takes the message while the page main thread is there
        await sleep(20);
      });
    }
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
  console.log('ok   every thread gets its mail, also when the browser loses every answer');
}
