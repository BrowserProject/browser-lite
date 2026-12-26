// When a thread runs the calls other threads queued for it (QueuedCalls.cpp).
#pragma once

namespace BrowserLite {

// While it lives, a wait of this thread also runs the calls queued for it, any call of the engine
// and JavaScript of the host among them: only without a lock, and for something that may need them.
class QueuedCallsWhileWaiting {
public:
    QueuedCallsWhileWaiting();
    ~QueuedCallsWhileWaiting();
    QueuedCallsWhileWaiting(const QueuedCallsWhileWaiting&) = delete;
    QueuedCallsWhileWaiting& operator=(const QueuedCallsWhileWaiting&) = delete;
};

} // namespace BrowserLite
