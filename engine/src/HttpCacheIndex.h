// Which resources the persistent HTTP cache may hold (HttpCacheIndex.cpp).
#pragma once

#include <span>

namespace BrowserLite::HttpCacheIndex {

// Whether the cache may have an entry of this URL (without fragment) in this partition, both in
// UTF-8. False only when the main thread's list of entries has none; true also by chance, while
// the list is not read yet and while it is read again. On any thread, without waiting.
bool mayContain(std::span<const char> partition, std::span<const char> url);

} // namespace BrowserLite::HttpCacheIndex
