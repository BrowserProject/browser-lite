// The mailboxes of the threads (--js-library): replaces Emscripten's functions of the same names
// (src/lib/libpthread.js), for Safari.
//
// A sender wakes the thread through an Atomics.waitAsync at its mailbox. In Safari a timer of the
// browser answers that, and a timer that comes due during a long task costs the thread a second after
// it (engine/js/overdue-timers.js). So while a thread is in a turn of its event loop, senders do not
// find it waiting (waiting_async is 0) and post a message instead, which is there when the turn ends.
// At the end of a long turn no timer of ours is set then, and blTimersDueNow can move the browser's.
//
// blTurnBegins: called first in what the event loop of a thread calls and may take long. The turn ends
// in a microtask, when the call has returned. It does nothing outside Safari and on the page main thread.
addToLibrary({
  // awaited: the thread whose mailbox has an open Atomics.waitAsync, 0 for none
  $blMailbox: '={ awaited: 0, inTurn: false }',

  $blTurnBegins__deps: ['$blMailbox', '$waitAsyncPolyfilled'],
  $blTurnBegins: () => {
    if (!ENVIRONMENT_IS_PTHREAD || !blWebKitHost || waitAsyncPolyfilled || blMailbox.inTurn) return;
    var thread = _pthread_self();
    if (!thread) return;
    var waits = (thread + {{{ C_STRUCTS.pthread.waiting_async }}}) >>> 2;
    var start = performance.now();
    blMailbox.inTurn = true;
    Atomics.store(HEAP32, waits, 0);
    queueMicrotask(() => {
      blMailbox.inTurn = false;
      if (performance.now() - start > BL_LONG_TURN_MS) blTimersDueNow();
      // The thread may have ended meanwhile, its memory is another one's then
      if (_pthread_self() === thread && blMailbox.awaited === thread) Atomics.store(HEAP32, waits, 1);
    });
  },

  _emscripten_thread_mailbox_await__deps: ['$checkMailbox', '$waitAsyncPolyfilled', '$blMailbox', '$blTurnBegins'],
  _emscripten_thread_mailbox_await: (pthread_ptr) => {
    if (waitAsyncPolyfilled) return;
    // Messages check the mailbox too: one open wait is enough
    if (blMailbox.awaited !== pthread_ptr) {
      blMailbox.awaited = pthread_ptr;
      Atomics.waitAsync(HEAP32, pthread_ptr >>> 2, pthread_ptr).value.then(() => {
        if (blMailbox.awaited === pthread_ptr) blMailbox.awaited = 0;
        checkMailbox();
      });
    }
    // Also the first turn of a thread
    blTurnBegins();
    if (!blMailbox.inTurn) Atomics.store(HEAP32, (pthread_ptr + {{{ C_STRUCTS.pthread.waiting_async }}}) >>> 2, 1);
  },

  _emscripten_notify_mailbox_postmessage__deps: ['$checkMailbox'],
  _emscripten_notify_mailbox_postmessage: (targetThread, currThreadId) => {
    if (targetThread == currThreadId) {
      // Not a timer, browsers let nested ones wait 4 ms
      if (!checkMailbox.channel) {
        checkMailbox.channel = new MessageChannel();
        checkMailbox.channel.port2.onmessage = checkMailbox;
      }
      checkMailbox.channel.port1.postMessage(0);
    } else if (ENVIRONMENT_IS_PTHREAD) {
      postMessage({ targetThread, cmd: {{{ CMD_CHECK_MAILBOX }}} });
    } else {
      PThread.pthreads[targetThread]?.postMessage({ cmd: {{{ CMD_CHECK_MAILBOX }}} });
    }
  },
});
