// The header Clear-Site-Data: a server has the data of its origin deleted, for example when the user
// signs out (https://w3c.github.io/webappsec-clear-site-data/). In WebKit2 the network process does it
// (NetworkResourceLoader::processClearSiteDataHeader).
#pragma once

#include <wtf/Forward.h>

namespace WebCore {
class ResourceResponse;
}

namespace BrowserLite {

// Before the page gets the response. firstParty: the address of the page, whose site has a storage of
// its own for frames of other sites
void clearSiteData(const WebCore::ResourceResponse&, const URL& firstParty);

// Host command for a top-level origin and the cookies of its site.
void clearSiteData(const URL&);

} // namespace BrowserLite
