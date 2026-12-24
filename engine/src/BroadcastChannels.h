#pragma once

#include <WebCore/BroadcastChannelRegistry.h>
#include <wtf/Ref.h>

namespace BrowserLite {

// The BroadcastChannels of all views and workers: one registry for every page
Ref<WebCore::BroadcastChannelRegistry> broadcastChannelRegistry();

} // namespace BrowserLite
