// The garbage of a thread that sleeps, in WebKit hosts (that of one that works:
// engine/js/thread-garbage.js). WebKit collects while the thread goes on, and between the steps it
// waits until the thread allocates or returns to its event loop. A thread that sleeps in WebAssembly
// does neither. Its collection stays open and keeps one of the few threads that WebKit has for the
// marking in all workers together. With enough such sleepers no worker of the process finished a
// collection any more: their garbage grew for good, and what waits for a collection stood still.
//
// So a thread takes a step before it sleeps, and further ones while it sleeps, each after twice the
// time: they are soon rare, an idle page wakes a thread about 20 times in a day.
#include "config.h"
#include "ThreadGarbage.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <emscripten/emscripten.h>

EM_JS(int, bl_host_is_webkit, (), { return blWebKitHost ? 1 : 0; });
EM_JS(void, bl_step_collection, (), { blStepCollection(); });

extern "C" int __real_emscripten_futex_wait(volatile void*, uint32_t, double);

namespace BrowserLite {

// Between two steps of a thread, at least (ms)
static constexpr double shortestPause = 10;

static bool hostIsWebKit()
{
    // No static local: its guard may wait for a futex
    static std::atomic<int> s_answer { -1 };
    if (s_answer.load() < 0)
        s_answer = bl_host_is_webkit();
    return s_answer.load();
}

int waitForFutex(volatile void* address, uint32_t value, double milliseconds)
{
    if (!hostIsWebKit())
        return __real_emscripten_futex_wait(address, value, milliseconds);

    static thread_local double nextStep;
    double now = emscripten_get_now();
    double end = now + milliseconds;
    if (now >= nextStep)
        bl_step_collection();
    // A wake-up between two of the waits is not lost: it comes with another value at the address
    for (double pause = shortestPause;; pause *= 2) {
        nextStep = now + shortestPause;
        int result = __real_emscripten_futex_wait(address, value, std::min(pause, end - now));
        now = emscripten_get_now();
        if (result != -ETIMEDOUT || now >= end)
            return result;
        bl_step_collection();
    }
}

} // namespace BrowserLite
