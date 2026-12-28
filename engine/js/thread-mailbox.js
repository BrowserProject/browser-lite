// The mailboxes of the threads (--js-library): replaces Emscripten's functions of the same names
// (src/lib/libpthread.js), for Safari.
//
// A sender wakes the thread through an Atomics.waitAsync at its mailbox. Safari has two defects there:
// - A timer of the browser answers it, and one that comes due during a long task costs the thread a
//   second after it (engine/js/overdue-timers.js).
// - The run loop of a worker looks when its next timer is due, and only then asks to be told of new
//   ones (WorkerDedicatedRunLoop::runInMode). An answer between the two is lost: the thread sleeps
//   until a message or a timer of its own comes (#911).
//
// So the mailbox of a thread has a state (engine/src/ThreadMailbox.cpp), which a sender looks at:
// - CLOSED while the thread is in a turn of its event loop. The sender only counts up a mark, and the
//   thread looks at the end of the turn whether it changed.
// - WATCHED after a turn. The sender notifies the thread. A timer of the thread is on its way, so its
//   run loop goes round soon and finds a lost answer.
// - RESTING once no turn came for BL_WATCH_MS. No timer is set. The sender notifies the thread, and a
//   message through the page main thread follows for a lost answer. Nothing waits for the message:
//   lost is only what comes in the microseconds in which the run loop falls asleep.
// A sender looks at the state again after it notified, as the thread may have gone on meanwhile.
//
// blTurnBegins: called first in what the event loop of a thread calls and may take long. The turn ends
// in a microtask, when the call has returned. It does nothing outside Safari and on the page main thread.
addToLibrary({
  // awaited: the thread whose mailbox has an open Atomics.waitAsync, 0 for none. box: the mailbox of
  // the thread, of the last one when the worker has none. seen: its mark when the thread checked it
  // last, null before. turns: how many ended. watching: whether the timer is on its way
  $blMailbox:
    '={ awaited: 0, inTurn: false, box: 0, seen: null, turns: 0, watching: false, channel: null }',

  // Also longer than a frame: a thread that works for each frame needs no messages
  $BL_WATCH_MS: 20,
  // The state in a mailbox, whose mark is the word before it
  $BL_MAILBOX: '={ CLOSED: 0, WATCHED: 1, RESTING: 2 }',

  $blClosesMailboxes__deps: ['$waitAsyncPolyfilled'],
  $blClosesMailboxes: '=blWebKitHost && !waitAsyncPolyfilled',

  $blWatchMailbox__deps: ['$blMailbox', '$BL_WATCH_MS', '$BL_MAILBOX'],
  $blWatchMailbox: () => {
    if (blMailbox.watching) return;
    blMailbox.watching = true;
    var turns = blMailbox.turns;
    blBrowserTimeout(() => {
      blMailbox.watching = false;
      // The end of the turn watches again. A thread that ended has no mailbox
      if (blMailbox.inTurn || !_pthread_self()) return;
      if (turns !== blMailbox.turns) blWatchMailbox();
      else Atomics.store(HEAP32, blMailbox.box + 1, BL_MAILBOX.RESTING);
    }, BL_WATCH_MS);
  },

  $blTurnBegins__deps: ['$blMailbox', '$blClosesMailboxes', '$BL_MAILBOX', '$blWatchMailbox', '$checkMailbox'],
  $blTurnBegins: () => {
    if (!blClosesMailboxes || !ENVIRONMENT_IS_PTHREAD || blMailbox.inTurn) return;
    var thread = _pthread_self();
    if (!thread) return;
    var start = performance.now();
    // Each time: the next thread in this worker can have the address of the last one
    var box = Module._bl__own_mailbox() >>> 2;
    if (blMailbox.box !== box) {
      blMailbox.box = box;
      blMailbox.seen = null;
    }
    blMailbox.inTurn = true;
    Atomics.store(HEAP32, box + 1, BL_MAILBOX.CLOSED);
    queueMicrotask(() => {
      blMailbox.inTurn = false;
      if (performance.now() - start > BL_LONG_TURN_MS) blTimersDueNow();
      // The thread may have ended meanwhile, its memory is another one's then
      if (_pthread_self() !== thread) return blCountTurns(BL_TURNS_OF_AN_END);
      blMailbox.turns++;
      blCountTurns(1);
      if (blMailbox.awaited === thread) {
        blWatchMailbox();
        Atomics.store(HEAP32, box + 1, BL_MAILBOX.WATCHED);
      }
      // After the mailbox is open: a sender looks the other way round
      var mark = Atomics.load(HEAP32, box);
      if (mark === blMailbox.seen) return;
      blMailbox.seen = mark;
      if (!blMailbox.channel) {
        blMailbox.channel = new MessageChannel();
        blMailbox.channel.port2.onmessage = checkMailbox;
      }
      blMailbox.channel.port1.postMessage(0);
    });
  },

  _emscripten_thread_mailbox_await__deps: ['$checkMailbox', '$waitAsyncPolyfilled', '$blMailbox', '$blClosesMailboxes', '$blTurnBegins'],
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
    // Also the first turn of a thread. In Safari Emscripten's flag stays 0, so that every sender asks
    // the function below
    if (blClosesMailboxes && ENVIRONMENT_IS_PTHREAD) blTurnBegins();
    else Atomics.store(HEAP32, (pthread_ptr + {{{ C_STRUCTS.pthread.waiting_async }}}) >>> 2, 1);
  },

  _emscripten_notify_mailbox_postmessage__deps: ['$checkMailbox', '$blClosesMailboxes', '$BL_MAILBOX', 'emscripten_main_runtime_thread_id'],
  _emscripten_notify_mailbox_postmessage: (targetThread, currThreadId) => {
    if (blClosesMailboxes && targetThread !== _emscripten_main_runtime_thread_id() >>> 0) {
      var box = Module._bl__mailbox(targetThread) >>> 2;
      // The thread starts: it checks its mailbox at the end of its first turn (OwnMailbox)
      if (!box) return;
      Atomics.add(HEAP32, box, 1);
      // A nested event loop waits there (waitForMail)
      Atomics.notify(HEAP32, box);
      if (Atomics.load(HEAP32, box + 1) === BL_MAILBOX.CLOSED) return;
      Atomics.notify(HEAP32, targetThread >>> 2);
      if (Atomics.load(HEAP32, box + 1) !== BL_MAILBOX.RESTING) return;
    }
    if (targetThread == currThreadId) {
      setTimeout(checkMailbox);
    } else if (ENVIRONMENT_IS_PTHREAD) {
      postMessage({ targetThread, cmd: {{{ CMD_CHECK_MAILBOX }}} });
    } else {
      PThread.pthreads[targetThread]?.postMessage({ cmd: {{{ CMD_CHECK_MAILBOX }}} });
    }
  },
});
