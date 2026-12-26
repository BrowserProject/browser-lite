// The calls other threads queue for a thread run at the top of its event loop.
//
// Emscripten also runs them inside a wait: in each sleep of a thread, and in each wait of the page main
// thread for a futex, also for the lock of malloc. So any code that slept, waited for a lock or
// allocated could have a whole call inside it, on the page main thread with JavaScript of the host.
// - The call wanted a lock its own thread held further up: the thread waited for itself for good.
//   The compositor slept in WTF::Thread::yield with the lock of a layer, and a wheel event wanted it.
// - The call waited for a lock while its thread already waited for one, which ends the engine
//   (ParkingLot::parkConditionallyImpl): the page main thread waited in bl_pinch, an event of the view
//   came in and called bl_pinch.
//
// Both ways lead through emscripten_proxy_execute_queue, the way of the event loop does not. A wait
// leaves the calls where they are, their threads are notified as always. The linker option --wrap in
// engine.cmake puts the function below in its place.
//
// The page main thread cannot sleep and spins for a lock, now without events meanwhile. So nobody may
// hold a lock it takes while waiting for its answer (a new thread, MAIN_THREAD_EM_ASM).
// Without config.h: the WTF tests have it too (tests/engine/wtf-tests.cpp)
#include "QueuedCalls.h"

#include <emscripten/proxying.h>
#include <utility>

extern "C" void __real_emscripten_proxy_execute_queue(em_proxying_queue*);

namespace BrowserLite {

static thread_local bool s_runsCalls;

QueuedCallsWhileWaiting::QueuedCallsWhileWaiting() { s_runsCalls = true; }
QueuedCallsWhileWaiting::~QueuedCallsWhileWaiting() { s_runsCalls = false; }

extern "C" void __wrap_emscripten_proxy_execute_queue(em_proxying_queue* queue)
{
    if (!s_runsCalls)
        return;
    // What these calls wait for is theirs
    s_runsCalls = false;
    __real_emscripten_proxy_execute_queue(queue);
    s_runsCalls = true;
}

} // namespace BrowserLite
