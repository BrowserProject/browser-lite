// The page main thread waits for something another thread does, only for calls that need it, like
// those while the page is left.
#pragma once

#include "QueuedCalls.h"

#include <atomic>
#include <climits>
#include <emscripten/threading.h>
#include <wtf/MonotonicTime.h>
#include <wtf/ThreadSafeRefCounted.h>

namespace BrowserLite {

class HostWait : public ThreadSafeRefCounted<HostWait> {
public:
    static Ref<HostWait> create() { return adoptRef(*new HostWait); }

    void done()
    {
        m_done.store(1);
        emscripten_futex_wake(&m_done, INT_MAX);
    }

    // false: not done in time. The other thread may need the caller for what it does first, and the
    // calls it queued for the caller before done() have run when this returns true
    bool waitUntil(MonotonicTime deadline)
    {
        QueuedCallsWhileWaiting takeCalls;
        while (!m_done.load()) {
            auto left = deadline - MonotonicTime::now();
            if (left <= 0_s)
                return false;
            emscripten_futex_wait(&m_done, 0, left.milliseconds());
        }
        emscripten_current_thread_process_queued_calls();
        return true;
    }

private:
    HostWait() = default;

    std::atomic<uint32_t> m_done { 0 };
};

} // namespace BrowserLite
