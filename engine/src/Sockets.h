// The engine's sockets go through the host's transport (Sockets.cpp).
#pragma once

#include <wtf/MonotonicTime.h>

namespace BrowserLite {

// When the transport last ended an open connection because it lost its own (the relay is gone); 0
// before the first time. The socket reports it like a reset by the server, so curl sends a request
// again on a new connection where that is allowed.
MonotonicTime lastTransportLoss();

} // namespace BrowserLite
