// Persistent HTTP cache of the engine (see HttpCache.cpp).
#pragma once

#include <WebCore/ResourceRequest.h>
#include <WebCore/ResourceResponse.h>
#include <WebCore/SharedBuffer.h>
#include <wtf/CompletionHandler.h>
#include <wtf/WallTime.h>

namespace WebCore {
class Document;
class ResourceLoader;
struct SecurityOriginData;
}

namespace BrowserLite::HttpCache {

struct Entry {
    WebCore::ResourceResponse response;
    WallTime responseTime;
    Ref<WebCore::FragmentedSharedBuffer> body;
    // Request headers the response varies by (Vary)
    Vector<std::pair<String, String>> varyingHeaders;
};

enum class Use { Fresh, Revalidate, None };

// Partition of the cache like the key of Chrome's HTTP cache: site of the top
// frame, site of the frame, and whether the load is the document of a subframe.
// Format "<top site> <frame site>", with "s_" in front for the document of a
// subframe; a site is scheme://registrable domain. Null for an opaque origin or
// one without a site (file:): such loads are not cached.
String partition(const WebCore::SecurityOriginData& topOrigin, const WebCore::SecurityOriginData& frameOrigin, bool isSubframeDocument);

// Partition of a running load (its current request). Top site from the origin of
// request.firstPartyForCookies() (a blob: URL: its creator), frame site from the
// origin of the context that loads (requester, the CachedResource's origin:
// document or worker), for a navigation from its target URL. If the requester is
// opaque or missing (a CORS load after a cross-origin redirect) from the frame's
// document (the placeholder document of a worker page has the worker's origin).
// Workers load through a document whose firstPartyForCookies is their top origin:
// a service worker or shared worker through the placeholder document of its own
// page (top origin of the registration or creator), a dedicated worker through
// its creator's document.
String partition(const WebCore::ResourceLoader&);

// Partition of a load of this document that WebCore's loader does not make (media)
String partition(const WebCore::Document&);

// May this request come from the cache or go into it? Of the range requests
// only those with one range from a position on (bytes=a-b, bytes=a-)
bool canUse(const WebCore::ResourceRequest&);

// The answer (nullptr: nothing there) arrives on the engine thread: right away when a script
// runs and the cache certainly has no entry (HttpCacheIndex.h), else from the main thread in a
// later task. A range request gets a 206 entry with just that range
void lookup(const String& partition, const WebCore::ResourceRequest&, CompletionHandler<void(std::unique_ptr<Entry>&&)>&&);

// What to do with an entry for this request
Use decide(const Entry&, const WebCore::ResourceRequest&);

// Headers for the conditional request (If-None-Match / If-Modified-Since), and
// without them again (they belong to the entry of this URL only)
void addValidationHeaders(WebCore::ResourceRequest&, const Entry&);
void removeValidationHeaders(WebCore::ResourceRequest&);

// Should this response be stored? (before reading the body)
bool isStorable(const String& partition, const WebCore::ResourceRequest&, const WebCore::ResourceResponse&);

// Largest body of an entry, and largest resource whose ranges are stored
constexpr size_t maximumEntrySize = 10 << 20;

// Stores asynchronously (a 206 response as a range of its resource)
void store(const String& partition, const WebCore::ResourceRequest&, const WebCore::ResourceResponse&, WallTime responseTime, const WebCore::FragmentedSharedBuffer& body);

// Writes a response from the network into the cache while it arrives
class Writer {
public:
    // A new response: stores it if isStorable allows
    void start(const String& partition, const WebCore::ResourceRequest&, const WebCore::ResourceResponse&);
    void append(const WebCore::SharedBuffer&);
    // The body is complete
    void finish();

private:
    bool m_storing { false };
    String m_partition;
    WebCore::ResourceRequest m_request;
    WebCore::ResourceResponse m_response;
    WallTime m_responseTime;
    WebCore::SharedBufferBuilder m_body;
};

// What a loader does with the cache before the network (LoaderStrategy, in the
// service worker background update and navigation preload)
struct Lookup {
    // For the network, to revalidate with If-None-Match/If-Modified-Since
    WebCore::ResourceRequest request;
    // fresh: the response. Otherwise the entry for a 304 response (or none)
    std::unique_ptr<Entry> entry;
    bool fresh { false };
};
// Arrives on the engine thread, right away without cache (canUse, reload
// without cache, null partition) or when a script asks for what has no entry (lookup).
// alwaysRevalidate: revalidate even a fresh entry
void lookupForLoad(const String& partition, WebCore::ResourceRequest&&, bool alwaysRevalidate, CompletionHandler<void(Lookup&&)>&&);

// 304 on the conditional request: entry with the new headers, which the stored
// entry gets too (its body stays)
void didRevalidate(const String& partition, const WebCore::ResourceRequest&, Entry&, const WebCore::ResourceResponse& notModified);

// Deletes what is stored of an origin, under every top site
void clear(const WebCore::SecurityOriginData&);

} // namespace BrowserLite::HttpCache
