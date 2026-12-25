// The mailboxes of the threads (--js-library): replaces Emscripten's functions of the same names
// (src/lib/libpthread.js), for Safari.
//
// A sender wakes the thread through an Atomics.waitAsync at its mailbox. In Safari a timer of the
// browser answers that, and a timer that comes due during a long task costs the thread a second after
// it (engine/js/overdue-timers.js). So while a thread is in a turn of its event loop its mailbox is
// closed (waiting_async is 0): a sender only counts up a mark (engine/src/ThreadMailbox.cpp), and the
// thread looks at the end of the turn whether it changed. No timer of ours is set then, and
// blTimersDueNow can move the browser's. Threads may share a mark, so nobody ever resets it.
//
// blTurnBegins: called first in what the event loop of a thread calls and may take long. The turn ends
// in a microtask, when the call has returned. It does nothing outside Safari and on the page main thread.
addToLibrary({
  // awaited: the thread whose mailbox has an open Atomics.waitAsync, 0 for none. seen: the mark of
  // `thread` when it checked its mailbox last, null before
  $blMailbox: '={ awaited: 0, inTurn: false, thread: 0, seen: null, channel: null }',

  $blClosesMailboxes__deps: ['$waitAsyncPolyfilled'],
  $blClosesMailboxes: '=blWebKitHost && !waitAsyncPolyfilled',

  // Indices in HEAP32: whether the mailbox is open, and the mark of senders that find it closed
  $blMailboxOpen: (thread) => (thread + {{{ C_STRUCTS.pthread.waiting_async }}}) >>> 2,
  $blMailMark: (thread) => Module._bl__mail_mark(thread) >>> 2,

  $blTurnBegins__deps: ['$blMailbox', '$blClosesMailboxes', '$blMailboxOpen', '$blMailMark', '$checkMailbox'],
  $blTurnBegins: () => {
    if (!blClosesMailboxes || !ENVIRONMENT_IS_PTHREAD || blMailbox.inTurn) return;
    var thread = _pthread_self();
    if (!thread) return;
    var start = performance.now();
    if (blMailbox.thread !== thread) {
      blMailbox.thread = thread;
      blMailbox.seen = null;
    }
    blMailbox.inTurn = true;
    Atomics.store(HEAP32, blMailboxOpen(thread), 0);
    queueMicrotask(() => {
      blMailbox.inTurn = false;
      if (performance.now() - start > BL_LONG_TURN_MS) blTimersDueNow();
      // The thread may have ended meanwhile, its memory is another one's then
      if (_pthread_self() !== thread) return;
      if (blMailbox.awaited === thread) Atomics.store(HEAP32, blMailboxOpen(thread), 1);
      // After the mailbox is open: a sender looks the other way round
      var mark = Atomics.load(HEAP32, blMailMark(thread));
      if (mark === blMailbox.seen) return;
      blMailbox.seen = mark;
      if (!blMailbox.channel) {
        blMailbox.channel = new MessageChannel();
        blMailbox.channel.port2.onmessage = checkMailbox;
      }
      blMailbox.channel.port1.postMessage(0);
    });
  },

  _emscripten_thread_mailbox_await__deps: ['$checkMailbox', '$waitAsyncPolyfilled', '$blMailbox', '$blMailboxOpen', '$blTurnBegins'],
  _emscripten_thread_mailbox_await: (pthread_ptr) => {
    if (waitAsyncPolyfilled) return;
    // One open wait is enough: marks and messages have the mailbox checked too
    if (blMailbox.awaited !== pthread_ptr) {
      blMailbox.awaited = pthread_ptr;
      Atomics.waitAsync(HEAP32, pthread_ptr >>> 2, pthread_ptr).value.then(() => {
        if (blMailbox.awaited === pthread_ptr) blMailbox.awaited = 0;
        checkMailbox();
      });
    }
    // Also the first turn of a thread
    blTurnBegins();
    if (!blMailbox.inTurn) Atomics.store(HEAP32, blMailboxOpen(pthread_ptr), 1);
  },

  // For a thread whose mailbox is closed
  _emscripten_notify_mailbox_postmessage__deps: ['$checkMailbox', '$blClosesMailboxes', '$blMailboxOpen', '$blMailMark', 'emscripten_main_runtime_thread_id'],
  _emscripten_notify_mailbox_postmessage: (targetThread, currThreadId) => {
    if (blClosesMailboxes && targetThread !== _emscripten_main_runtime_thread_id() >>> 0) {
      var mark = blMailMark(targetThread);
      Atomics.add(HEAP32, mark, 1);
      // A nested event loop waits there (waitForMail)
      Atomics.notify(HEAP32, mark);
      // The turn may have ended before the mark was there
      if (Atomics.load(HEAP32, blMailboxOpen(targetThread))) Atomics.notify(HEAP32, targetThread >>> 2);
    } else if (targetThread == currThreadId) {
      setTimeout(checkMailbox);
    } else if (ENVIRONMENT_IS_PTHREAD) {
      postMessage({ targetThread, cmd: {{{ CMD_CHECK_MAILBOX }}} });
    } else {
      PThread.pthreads[targetThread]?.postMessage({ cmd: {{{ CMD_CHECK_MAILBOX }}} });
    }
  },
});
