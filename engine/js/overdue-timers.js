// WebKit lets a worker run the timers of the browser for a whole second before its next message when
// the next of them is overdue by more than a second (WorkerDedicatedRunLoop::runInMode). That is
// mostly the timer of its garbage collection, so in Safari a thread stood still for a second after
// each long task and in each synchronous request (#886).
//
// blTimersDueNow sets that timer to now, as any new one does: here an answered Atomics.waitAsync. That
// needs no other answer on its way, else the timer is set already and stays (thread-mailbox.js). It
// takes up to 0.2 ms on an iPhone 15.
const BL_LONG_TURN_MS = 500;
var blTimersDueNow = () => {};

if (ENVIRONMENT_IS_PTHREAD && !ENVIRONMENT_IS_NODE && blWebKitHost && Atomics.waitAsync) {
  const word = new Int32Array(new SharedArrayBuffer(4));
  blTimersDueNow = () => {
    Atomics.waitAsync(word, 0, 0);
    Atomics.notify(word, 0);
  };
}
