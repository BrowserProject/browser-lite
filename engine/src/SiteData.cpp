#include "config.h"
#include "SiteData.h"

#include "CacheStorageWasm.h"
#include "Engine.h"
#include "FileSystemStorageWasm.h"
#include "HttpCache.h"
#include "ServiceWorkerWasm.h"
#include "Storage.h"
#include "Strategies.h"

#include <WebCore/BackForwardCache.h>
#include <WebCore/ClientOrigin.h>
#include <WebCore/HTTPParsers.h>
#include <WebCore/MemoryCache.h>
#include <WebCore/NetworkStorageSession.h>
#include <WebCore/RegistrableDomain.h>
#include <WebCore/ResourceResponse.h>
#include <WebCore/SecurityOrigin.h>
#include <WebCore/SecurityOriginHash.h>

namespace BrowserLite {

using namespace WebCore;

// Those of the whole site, a cookie can count for every host of it
static void deleteCookies(const RegistrableDomain& site)
{
    auto& session = networkStorageSession();
    HashSet<String> hosts;
    session.getHostnamesWithCookies(hosts);
    Vector<String> ofSite;
    for (auto& host : hosts) {
        // The domain of a cookie for subdomains begins with a dot
        if (site.matches(SecurityOriginData { "https"_s, host.startsWith('.') ? host.substring(1) : host, std::nullopt }))
            ofSite.append(host);
    }
    session.deleteCookiesForHostnames(ofSite.span(), [] { });
}

static void clearSiteData(const URL& url, const URL& firstParty, OptionSet<ClearSiteDataValue> types)
{
    Ref origin = SecurityOrigin::create(url);
    auto top = SecurityOriginData::fromURL(firstParty);
    ClientOrigin client { top.isNull() || top.isOpaque() ? origin->data() : top, origin->data() };
    debugLog("Clear-Site-Data of %s", client.clientOrigin.toString().utf8().data());

    if (types.contains(ClearSiteDataValue::Cookies))
        deleteCookies(RegistrableDomain { client.clientOrigin });
    if (types.contains(ClearSiteDataValue::Cache)) {
        HttpCache::clear(client.clientOrigin);
        MemoryCache::singleton().removeResourcesWithOrigin(origin);
        // Back after signing out loads the page again
        if (client.topOrigin == client.clientOrigin)
            BackForwardCache::singleton().clearEntriesForOrigins({ origin.copyRef() });
    }
    if (types.contains(ClearSiteDataValue::Storage)) {
        clearPageStorage(client);
        clearCacheStorage(client);
        clearFileSystem(client);
        ServiceWorkers::clear(client);
    }
}

void clearSiteData(const ResourceResponse& response, const URL& firstParty)
{
    if (auto types = parseClearSiteDataHeader(response))
        clearSiteData(response.url(), firstParty, types);
}

void clearSiteData(const URL& url)
{
    if (url.isValid() && url.protocolIsInHTTPFamily())
        clearSiteData(url, url, { ClearSiteDataValue::Cookies, ClearSiteDataValue::Cache, ClearSiteDataValue::Storage });
}

} // namespace BrowserLite
