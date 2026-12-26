// Module.blShutdown (engine/js/engine-pre.js) terminates the web workers of all threads. Safari
// ends a terminated worker only once its WebAssembly code calls JavaScript: compiled code does not
// look for the end, and a wait for a futex is not even interrupted. A thread that waits in a loop,
// like all idle threads of WebKit, went on forever and kept the engine memory: after three to five
// starts in one tab iOS ended the page.
//
// So the threads end themselves first: every wait of the C library, WTF and the engine for a futex
// (mutexes, conditions, proxied calls) goes through here (linker option --wrap in engine.cmake) and
// is listed while it lasts. bl__stop_threads wakes them all, and a thread that woke up or wants to
// wait returns to its worker's event loop, where the end of the worker reaches it.
#include "config.h"
#include "ThreadStop.h"

#include "ThreadGarbage.h"

#include <array>
#include <atomic>
#include <climits>
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>

extern "C" int __real_emscripten_futex_wait(volatile void*, uint32_t, double);

namespace BrowserLite {

// How long the page main thread waits until no thread waits any more (ms)
static constexpr double maximumStop = 100;

static std::atomic<bool> s_stopping;
// The addresses threads wait for. More waits than places (none of an engine so far): the others
// are not woken.
static std::array<std::atomic<volatile void*>, 256> s_waits;

void endThreadIfStopping()
{
    if (s_stopping.load())
        emscripten_unwind_to_js_event_loop();
}

static std::atomic<volatile void*>* listWait(volatile void* address)
{
    // A thread finds the place of its last wait free again
    static thread_local size_t place;
    for (size_t tries = 0; tries < s_waits.size(); ++tries) {
        volatile void* none = nullptr;
        if (s_waits[place].compare_exchange_strong(none, address))
            return &s_waits[place];
        place = (place + 1) % s_waits.size();
    }
    return nullptr;
}

extern "C" int __wrap_emscripten_futex_wait(volatile void* address, uint32_t value, double milliseconds)
{
    // The page main thread never blocks, its waits are short and spin
    if (emscripten_is_main_browser_thread())
        return __real_emscripten_futex_wait(address, value, milliseconds);
    auto* wait = listWait(address);
    int result = s_stopping.load() ? 0 : waitForFutex(address, value, milliseconds);
    if (wait)
        wait->store(nullptr);
    endThreadIfStopping();
    return result;
}

extern "C" EMSCRIPTEN_KEEPALIVE void bl__stop_threads()
{
    s_stopping = true;
    // Again until none is left: a thread may have listed its wait without waiting yet
    double end = emscripten_get_now() + maximumStop;
    for (bool waiting = true; waiting && emscripten_get_now() < end;) {
        waiting = false;
        for (auto& wait : s_waits) {
            if (auto* address = wait.load()) {
                waiting = true;
                emscripten_futex_wake(address, INT_MAX);
            }
        }
    }
}

} // namespace BrowserLite
