#pragma once

#include <wtf/Forward.h>
#include <wtf/Ref.h>

namespace WebCore {
class CookieJar;
class Document;
struct SameSiteInfo;
}

namespace BrowserLite {

// Cookie jar of pages and service workers on the shared session (networkStorageSession), with
// the Cookie Store API (cookieStore.get, getAll, set, delete), which curl's session leaves out.
Ref<WebCore::CookieJar> createCookieJar();

// Which SameSite cookies of the address the document's scripts and WebSockets may use: all when
// the page, every frame above it and the address belong to one site, else none
WebCore::SameSiteInfo sameSiteInfo(const WebCore::Document&, const URL&);

} // namespace BrowserLite
