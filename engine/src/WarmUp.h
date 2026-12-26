// The engine's code warmed up before the first page (WarmUp.cpp).
#pragma once

namespace BrowserLite {

// The engine runs: a page of its own does what pages commonly do, in short steps while the engine
// thread has nothing else to do, until a visible view has a page. On the engine thread, once.
void startWarmUp();

} // namespace BrowserLite
