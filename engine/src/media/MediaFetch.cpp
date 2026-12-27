// Data for the host <video>: the service worker asks for a piece of the file
// (Range), the engine loads it and hands head and data to the host. HTTP like
// every other load of the page (LoaderStrategy.cpp), blob: and data: from memory
// (BlobResourceHandle, can do Range). A streaming manifest (HLS, DASH) never reaches the host:
// the media fails with MEDIA_ERR_SRC_NOT_SUPPORTED.
#include "config.h"
#include "MediaFetch.h"

#include "Engine.h"
#include "Host.h"
#include "../LoaderStrategy.h"
#include "MediaPlayerPrivateWasm.h"

#include <WebCore/BlobResourceHandle.h>
#include <WebCore/ContentType.h>
#include <WebCore/HTTPHeaderNames.h>
#include <WebCore/NetworkLoadMetrics.h>
#include <WebCore/PlatformMediaResourceLoader.h>
#include <WebCore/ResourceError.h>
#include <WebCore/ResourceHandleClient.h>
#include <WebCore/ResourceRequest.h>
#include <WebCore/ResourceResponse.h>
#include <WebCore/SharedBuffer.h>
#include <wtf/HashMap.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/text/MakeString.h>

namespace BrowserLite {

using namespace WebCore;

class MediaFetch;

static HashMap<int, RefPtr<MediaFetch>>& fetches()
{
    static NeverDestroyed<HashMap<int, RefPtr<MediaFetch>>> map;
    return map;
}

class MediaFetch : public RefCounted<MediaFetch> {
public:
    virtual ~MediaFetch() = default;

    void cancel()
    {
        Ref protectedThis { *this };
        detach(true);
        fetches().remove(m_id);
    }

protected:
    MediaFetch(int id, int playerId, double start, double end)
        : m_id(id)
        , m_playerId(playerId)
    {
        if (start > 0 || end >= 0)
            m_range = end >= 0 ? makeString("bytes="_s, static_cast<uint64_t>(start), '-', static_cast<uint64_t>(end)) : makeString("bytes="_s, static_cast<uint64_t>(start), '-');
    }

    // Let go of the load (and cancel it), no callback comes afterwards
    virtual void detach(bool cancelLoad) = 0;

    ResourceRequest request(const URL& url) const
    {
        ResourceRequest request(URL { url });
        if (!m_range.isEmpty())
            request.setHTTPHeaderField(HTTPHeaderName::Range, m_range);
        return request;
    }

    // False (and the fetch ends) when the response is a streaming manifest, whose playlists or
    // segments the host would load outside the engine
    bool sendHead(const ResourceResponse& response)
    {
        if (MediaPlayerPrivateWasm::isStreamingManifest(ContentType { response.mimeType() })) {
            Ref protectedThis { *this };
            sendMediaFetch(m_id, "error"_s, "{\"message\":\"streaming manifest\"}"_s);
            detach(true);
            fetches().remove(m_id);
            if (auto* player = this->player())
                player->sourceNotSupported();
            return false;
        }
        auto header = [&](HTTPHeaderName name) {
            return jsonEscape(response.httpHeaderField(name));
        };
        sendMediaFetch(m_id, "head"_s, makeString("{\"status\":"_s, response.httpStatusCode(),
            ",\"type\":\""_s, header(HTTPHeaderName::ContentType),
            "\",\"length\":\""_s, header(HTTPHeaderName::ContentLength),
            "\",\"range\":\""_s, header(HTTPHeaderName::ContentRange),
            "\",\"acceptRanges\":\""_s, header(HTTPHeaderName::AcceptRanges), "\"}"_s));
        return true;
    }

    void sendData(std::span<const uint8_t> data)
    {
        sendMediaFetch(m_id, "data"_s, { }, data);
    }

    void finish(ASCIILiteral type, const String& json)
    {
        Ref protectedThis { *this };
        sendMediaFetch(m_id, type, json);
        detach(false);
        fetches().remove(m_id);
    }

    void fail(const ResourceError& error)
    {
        finish("error"_s, makeString("{\"message\":\""_s, jsonEscape(error.localizedDescription()), "\"}"_s));
    }

    MediaPlayerPrivateWasm* player() const { return MediaPlayerPrivateWasm::fromId(m_playerId); }

private:
    const int m_id;
    const int m_playerId;
    String m_range;
};

// Through WebCore's loader of the element: with the HTTP cache, the cookies and the service worker of
// the page, its Content Security Policy, CORS (crossorigin) and the checks of redirects
class NetworkMediaFetch final : public MediaFetch {
public:
    static Ref<NetworkMediaFetch> create(int id, int playerId, double start, double end)
    {
        return adoptRef(*new NetworkMediaFetch(id, playerId, start, end));
    }

    void load(PlatformMediaResourceLoader* loader, const URL& url)
    {
        auto request = this->request(url);
        // No gzip: the byte positions have to match the file
        request.setHTTPHeaderField(HTTPHeaderName::AcceptEncoding, "identity"_s);
        // Every range on its own, the memory cache knows only whole files
        m_resource = loader ? loader->requestResource(WTF::move(request), PlatformMediaResourceLoader::DisallowCaching) : nullptr;
        if (!m_resource)
            return fail(ResourceError(loadErrorDomain, 0, url, "The page may not load the media"_s, ResourceError::Type::AccessControl));
        m_client = Client::create(*this);
        m_resource->setClient(m_client);
    }

private:
    NetworkMediaFetch(int id, int playerId, double start, double end)
        : MediaFetch(id, playerId, start, end)
    {
    }

    class Client final : public PlatformMediaResourceClient {
    public:
        static Ref<Client> create(NetworkMediaFetch& fetch) { return adoptRef(*new Client(fetch)); }
        void detach() { m_fetch = nullptr; }

    private:
        explicit Client(NetworkMediaFetch& fetch)
            : m_fetch(&fetch)
        {
        }

        void responseReceived(PlatformMediaResource&, const ResourceResponse& response, CompletionHandler<void(ShouldContinuePolicyCheck)>&& completion) final
        {
            RefPtr fetch = m_fetch;
            // The page may not read what the element shows
            if (fetch && response.tainting() == ResourceResponse::Tainting::Opaque) {
                if (auto* player = fetch->player())
                    player->didReceiveForeignData();
            }
            completion(fetch && fetch->sendHead(response) ? ShouldContinuePolicyCheck::Yes : ShouldContinuePolicyCheck::No);
        }
        void dataReceived(PlatformMediaResource&, const SharedBuffer& buffer) final
        {
            if (RefPtr fetch = m_fetch)
                fetch->sendData(buffer.span());
        }
        void accessControlCheckFailed(PlatformMediaResource&, const ResourceError& error) final { fail(error); }
        void loadFailed(PlatformMediaResource&, const ResourceError& error) final { fail(error); }
        void loadFinished(PlatformMediaResource&, const NetworkLoadMetrics&) final
        {
            if (RefPtr fetch = m_fetch)
                fetch->finish("end"_s, { });
        }

        void fail(const ResourceError& error)
        {
            if (RefPtr fetch = m_fetch)
                fetch->fail(error);
        }

        // Until detach()
        NetworkMediaFetch* m_fetch;
    };

    void detach(bool) final
    {
        if (RefPtr client = std::exchange(m_client, nullptr))
            client->detach();
        // Cancels a load that is not finished
        if (RefPtr resource = std::exchange(m_resource, nullptr))
            resource->shutdown();
    }

    RefPtr<PlatformMediaResource> m_resource;
    RefPtr<Client> m_client;
};

class BlobMediaFetch final : public MediaFetch, public ResourceHandleClient {
public:
    static Ref<BlobMediaFetch> create(int id, int playerId, double start, double end)
    {
        return adoptRef(*new BlobMediaFetch(id, playerId, start, end));
    }

    void load(BlobData& blob, const URL& url)
    {
        Ref handle = BlobResourceHandle::createAsync(&blob, request(url), this);
        handle->start();
        m_handle = WTF::move(handle);
    }

private:
    BlobMediaFetch(int id, int playerId, double start, double end)
        : MediaFetch(id, playerId, start, end)
    {
    }

    void detach(bool cancelLoad) final
    {
        if (RefPtr handle = std::exchange(m_handle, nullptr)) {
            handle->clearClient();
            if (cancelLoad)
                handle->cancel();
        }
    }

    void willSendRequestAsync(ResourceHandle*, ResourceRequest&& request, ResourceResponse&&, CompletionHandler<void(ResourceRequest&&)>&& completion) final
    {
        completion(WTF::move(request));
    }

    void didReceiveResponseAsync(ResourceHandle*, ResourceResponse&& response, CompletionHandler<void()>&& completion) final
    {
        sendHead(response);
        completion();
    }

#if USE(PROTECTION_SPACE_AUTH_CALLBACK)
    void canAuthenticateAgainstProtectionSpaceAsync(ResourceHandle*, const ProtectionSpace&, CompletionHandler<void(bool)>&& completion) final
    {
        completion(false);
    }
#endif

    void didReceiveData(ResourceHandle*, const SharedBuffer& buffer, int) final
    {
        sendData(buffer.span());
    }

    void didFinishLoading(ResourceHandle*, const NetworkLoadMetrics&) final
    {
        finish("end"_s, { });
    }

    void didFail(ResourceHandle*, const ResourceError& error) final
    {
        fail(error);
    }

    RefPtr<ResourceHandle> m_handle;
};

void startMediaFetch(int playerId, int fetchId, double start, double end)
{
    auto* player = MediaPlayerPrivateWasm::fromId(playerId);
    if (!player) {
        sendMediaFetch(fetchId, "error"_s, "{\"message\":\"no player\"}"_s);
        return;
    }
    if (RefPtr blob = player->blob()) {
        Ref fetch = BlobMediaFetch::create(fetchId, playerId, start, end);
        fetches().set(fetchId, fetch.ptr());
        fetch->load(*blob, player->url());
        return;
    }
    Ref fetch = NetworkMediaFetch::create(fetchId, playerId, start, end);
    fetches().set(fetchId, fetch.ptr());
    fetch->load(player->resourceLoader().get(), player->url());
}

void cancelMediaFetch(int fetchId)
{
    if (RefPtr fetch = fetches().get(fetchId))
        fetch->cancel();
}

} // namespace BrowserLite
