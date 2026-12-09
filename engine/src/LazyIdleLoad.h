// The lazy files of engine/lazy-idle.txt in memory ahead of their first read, loaded in idle time
// (LazyIdleLoad.cpp).
#pragma once

namespace BrowserLite {

// A view's page fired its load event: the first call starts loading the files of
// engine/lazy-idle.txt into memory, one after the other, each once the pages' loads and the
// user were quiet for a second. Later calls do nothing. On the engine thread.
void startLazyIdleLoad();

} // namespace BrowserLite
