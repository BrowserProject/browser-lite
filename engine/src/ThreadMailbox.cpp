// The mailboxes of the threads in Safari (engine/js/thread-mailbox.js), and a nested event loop's use
// of them. There a mailbox is closed while its thread works, also in a nested event loop. Elsewhere it
// is always open and a sender notifies the thread's pthread address, where Emscripten waits
// (thread_mailbox.c).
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

// thread-mailbox.js reads mark and state
struct Mailbox {
    std::atomic<int> mark; // Raised by every sender
    std::atomic<int> state;
    std::atomic<uintptr_t> thread;
};

// Senders find the mailbox of a thread here without a lock: from the place of its address on, before
// the first one that nobody ever used. Far more than an engine has threads
static constexpr uintptr_t neverUsed = 0;
static constexpr uintptr_t unused = 1;
static std::array<Mailbox, 1024> s_mailboxes;

static Mailbox& mailboxAt(uintptr_t thread, size_t step)
{
    return s_mailboxes[(thread / 16 + step) % s_mailboxes.size()];
}

class OwnMailbox {
public:
    OwnMailbox()
    {
        auto self = reinterpret_cast<uintptr_t>(pthread_self());
        for (size_t step = 0; step < s_mailboxes.size(); ++step) {
            auto& mailbox = mailboxAt(self, step);
            auto thread = mailbox.thread.load();
            if (thread > unused || !mailbox.thread.compare_exchange_strong(thread, self))
                continue;
            m_mailbox = &mailbox;
            // The thread has to look for what came before
            ++mailbox.mark;
            return;
        }
        RELEASE_ASSERT_NOT_REACHED();
    }

    // What comes afterwards goes with the thread, as in Emscripten (_emscripten_thread_mailbox_shutdown)
    ~OwnMailbox() { m_mailbox->thread = unused; }

    Mailbox* operator->() const { return m_mailbox; }
    Mailbox* get() const { return m_mailbox; }

private:
    Mailbox* m_mailbox;
};

static OwnMailbox& ownMailbox()
{
    static thread_local OwnMailbox mailbox;
    return mailbox;
}

// The mark at the last checkMail()
static thread_local int s_seenMark;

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
    if (closesMailboxes())
        s_seenMark = ownMailbox()->mark;
    _emscripten_check_mailbox();
}

void waitForMail(double milliseconds)
{
    auto self = pthread_self();
    int* address = closesMailboxes() ? reinterpret_cast<int*>(&ownMailbox()->mark) : reinterpret_cast<int*>(self);
    int expected = closesMailboxes() ? s_seenMark : static_cast<int>(reinterpret_cast<uintptr_t>(self));
    __builtin_wasm_memory_atomic_wait32(address, expected, static_cast<int64_t>(milliseconds * 1e6));
}

extern "C" EMSCRIPTEN_KEEPALIVE Mailbox* bl__own_mailbox()
{
    return ownMailbox().get();
}

extern "C" EMSCRIPTEN_KEEPALIVE Mailbox* bl__mailbox(uintptr_t thread)
{
    for (size_t step = 0; step < s_mailboxes.size(); ++step) {
        auto& mailbox = mailboxAt(thread, step);
        auto owner = mailbox.thread.load();
        if (owner == thread)
            return &mailbox;
        if (owner == neverUsed)
            break;
    }
    return nullptr;
}

} // namespace BrowserLite
