// The marks of senders that found the mailbox of a thread closed, and a nested event loop's use of the
// mailbox (engine/js/thread-mailbox.js). In Safari a mailbox is closed while its thread works, also in
// a nested event loop. Elsewhere it is always open and a sender notifies the thread's pthread address,
// where Emscripten waits (thread_mailbox.c).
#include "config.h"
#include "ThreadMailbox.h"

#include <array>
#include <atomic>
#include <emscripten/emscripten.h>
#include <pthread.h>

// From Emscripten (system/lib/pthread/thread_mailbox.c): what the JS event loop does on a notification
extern "C" void _emscripten_check_mailbox();

EM_JS(int, bl_closes_mailboxes, (), { return blClosesMailboxes ? 1 : 0; });
EM_JS(void, bl_close_mailbox, (), { blTurnBegins(); });

namespace BrowserLite {

// Counters that nobody resets, as threads may share one: news for the other only make a thread check
// its empty mailbox
static std::array<std::atomic<int>, 256> s_marks;
// The mark at the last checkMail()
static thread_local int s_seenMark;

static int* markOf(pthread_t thread)
{
    return reinterpret_cast<int*>(&s_marks[reinterpret_cast<uintptr_t>(thread) / 16 % s_marks.size()]);
}

static bool closesMailboxes()
{
    static const bool value = bl_closes_mailboxes();
    return value;
}

void closeMailbox()
{
    bl_close_mailbox();
}

void checkMail()
{
    s_seenMark = __atomic_load_n(markOf(pthread_self()), __ATOMIC_SEQ_CST);
    _emscripten_check_mailbox();
}

void waitForMail(double milliseconds)
{
    auto self = pthread_self();
    int* address = closesMailboxes() ? markOf(self) : reinterpret_cast<int*>(self);
    int expected = closesMailboxes() ? s_seenMark : static_cast<int>(reinterpret_cast<uintptr_t>(self));
    __builtin_wasm_memory_atomic_wait32(address, expected, static_cast<int64_t>(milliseconds * 1e6));
}

extern "C" EMSCRIPTEN_KEEPALIVE int* bl__mail_mark(uintptr_t thread)
{
    return markOf(reinterpret_cast<pthread_t>(thread));
}

} // namespace BrowserLite
