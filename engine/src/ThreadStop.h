// The end of all engine threads when the host drops the engine (ThreadStop.cpp).
#pragma once

namespace BrowserLite {

// For a thread that waits other than with emscripten_futex_wait: after each wait. Does not return
// once the engine stops.
void endThreadIfStopping();

} // namespace BrowserLite
