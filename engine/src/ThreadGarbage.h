#pragma once

#include <cstdint>

namespace BrowserLite {

// emscripten_futex_wait() of a thread, which lets WebKit hosts go on with the thread's garbage
// collection while it sleeps
int waitForFutex(volatile void* address, uint32_t value, double milliseconds);

} // namespace BrowserLite
