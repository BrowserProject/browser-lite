// BroadcastChannel between the pages, frames and workers of an origin. WebCore's empty registry
// drops every message; like WebKitLegacy's (WebBroadcastChannelRegistry) this one runs on the
// engine thread and hands each message to the other channels of the same origin, top origin and
// name.

#include "config.h"
#include "BroadcastChannels.h"

#include <WebCore/BroadcastChannel.h>
#include <WebCore/PartitionedSecurityOrigin.h>
#include <WebCore/SerializedScriptValue.h>
#include <wtf/CallbackAggregator.h>
#include <wtf/HashMap.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/Vector.h>
#include <wtf/text/StringHash.h>

namespace BrowserLite {

using namespace WebCore;

namespace {

class Registry final : public BroadcastChannelRegistry {
public:
    static Ref<Registry> create() { return adoptRef(*new Registry); }

private:
    void registerChannel(const PartitionedSecurityOrigin& origin, const String& name, BroadcastChannelIdentifier channel) final
    {
        m_channels.ensure(origin, [] { return ChannelsByName { }; }).iterator->value
            .ensure(name, [] { return Vector<BroadcastChannelIdentifier> { }; }).iterator->value.append(channel);
    }

    void unregisterChannel(const PartitionedSecurityOrigin& origin, const String& name, BroadcastChannelIdentifier channel) final
    {
        auto ofOrigin = m_channels.find(origin);
        if (ofOrigin == m_channels.end())
            return;
        auto ofName = ofOrigin->value.find(name);
        if (ofName == ofOrigin->value.end())
            return;
        ofName->value.removeFirst(channel);
        if (!ofName->value.isEmpty())
            return;
        ofOrigin->value.remove(ofName);
        if (ofOrigin->value.isEmpty())
            m_channels.remove(ofOrigin);
    }

    void postMessage(const PartitionedSecurityOrigin& origin, const String& name, BroadcastChannelIdentifier source, Ref<SerializedScriptValue>&& message, CompletionHandler<void()>&& completionHandler) final
    {
        // Runs the handler once every receiver has its message
        auto delivered = CallbackAggregator::create(WTF::move(completionHandler));
        auto ofOrigin = m_channels.find(origin);
        if (ofOrigin == m_channels.end())
            return;
        auto receivers = ofOrigin->value.get(name);
        receivers.removeFirst(source);
        for (size_t i = 0; i < receivers.size(); ++i) {
            // Reading a message uses it up, so every receiver but the last gets a copy
            auto copy = i + 1 < receivers.size() ? message->clone() : message.copyRef();
            BroadcastChannel::dispatchMessageTo(receivers[i], WTF::move(copy), [delivered] { });
        }
    }

    using ChannelsByName = HashMap<String, Vector<BroadcastChannelIdentifier>>;
    HashMap<PartitionedSecurityOrigin, ChannelsByName> m_channels;
};

} // namespace

Ref<BroadcastChannelRegistry> broadcastChannelRegistry()
{
    static NeverDestroyed<Ref<Registry>> registry = Registry::create();
    return registry.get();
}

} // namespace BrowserLite
