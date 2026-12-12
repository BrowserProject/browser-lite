// PlatformStrategies for single-process WebCore: network, clipboard, blobs,
// media. In WebKit2 the other processes do that through IPC, here everything
// runs directly on the engine thread. Blob registry like WebKitLegacy
// (WebBlobRegistry) or github.com/theogbob/WebkitWasm (BSD-2-Clause,
// Copyright (c) 2026 theogbob).

#include "config.h"
#include "Strategies.h"

#include "Host.h"
#include "LoaderStrategy.h"
#include "Storage.h"

#if ENABLE(WEB_AUDIO)
#include <WebCore/AudioDestination.h>
#endif
#include <WebCore/BlobDataFileReference.h>
#include <WebCore/BlobPart.h>
#include <WebCore/BlobRegistry.h>
#include <WebCore/BlobRegistryImpl.h>
#include <WebCore/Color.h>
#include <WebCore/CookieJarDB.h>
#include <WebCore/LoaderStrategy.h>
#include <WebCore/MediaStrategy.h>
#include <WebCore/NetworkStorageSession.h>
#include <WebCore/Pasteboard.h>
#include <WebCore/PasteboardCustomData.h>
#include <WebCore/PasteboardItemInfo.h>
#include <WebCore/PasteboardStrategy.h>
#include <WebCore/PlatformPasteboard.h>
#include <WebCore/PlatformStrategies.h>
#include <WebCore/PolicyContainer.h>
#include <WebCore/SharedBuffer.h>
#include <WebCore/WasmPlatform.h>
#include <pal/SessionID.h>
#include <wtf/NeverDestroyed.h>

namespace BrowserLite {

using namespace WebCore;

NetworkStorageSession& networkStorageSession()
{
    // Cookies in SQLite under /data (see Storage.h)
    static NeverDestroyed<std::unique_ptr<NetworkStorageSession>> session = [] {
        auto session = makeUnique<NetworkStorageSession>(PAL::SessionID::defaultSessionID(), String { });
        session->setCookieDatabase(makeUniqueRef<CookieJarDB>(cookieDatabasePath()));
        return session;
    }();
    return *session.get();
}

class WasmBlobRegistry final : public BlobRegistry {
    void registerInternalFileBlobURL(const URL& url, Ref<BlobDataFileReference>&& file, const String&, const String& contentType) final
    {
        m_impl.registerInternalFileBlobURL(url, WTF::move(file), contentType);
    }
    void registerInternalBlobURL(const URL& url, Vector<BlobPart>&& parts, const String& contentType) final
    {
        m_impl.registerInternalBlobURL(url, WTF::move(parts), contentType);
    }
    void registerBlobURL(const URL& url, const URL& srcURL, const PolicyContainer& policyContainer, const std::optional<SecurityOriginData>& topOrigin) final
    {
        m_impl.registerBlobURL(url, srcURL, policyContainer, topOrigin);
    }
    void registerInternalBlobURLOptionallyFileBacked(const URL& url, const URL& srcURL, RefPtr<BlobDataFileReference>&& file, const String& contentType) final
    {
        m_impl.registerInternalBlobURLOptionallyFileBacked(url, srcURL, WTF::move(file), contentType, { });
    }
    void registerInternalBlobURLForSlice(const URL& url, const URL& srcURL, long long start, long long end, const String& contentType) final
    {
        m_impl.registerInternalBlobURLForSlice(url, srcURL, start, end, contentType);
    }
    void unregisterBlobURL(const URL& url, const std::optional<SecurityOriginData>& topOrigin) final
    {
        m_impl.unregisterBlobURL(url, topOrigin);
    }
    void registerBlobURLHandle(const URL& url, const std::optional<SecurityOriginData>& topOrigin) final
    {
        m_impl.registerBlobURLHandle(url, topOrigin);
    }
    void unregisterBlobURLHandle(const URL& url, const std::optional<SecurityOriginData>& topOrigin) final
    {
        m_impl.unregisterBlobURLHandle(url, topOrigin);
    }
    String blobType(const URL& url) final { return m_impl.blobType(url); }
    unsigned long long blobSize(const URL& url) final { return m_impl.blobSize(url); }
    void writeBlobsToTemporaryFilesForIndexedDB(const Vector<String>& blobURLs, CompletionHandler<void(Vector<String>&&)>&& completion) final
    {
        m_impl.writeBlobsToTemporaryFilesForIndexedDB(blobURLs, WTF::move(completion));
    }
    BlobRegistryImpl* blobRegistryImpl() final { return &m_impl; }

    BlobRegistryImpl m_impl;
};

// Clipboard: directly to PlatformPasteboard (platform/wasm/PlatformPasteboardWasm.cpp)
class WasmPasteboardStrategy final : public PasteboardStrategy {
    String readStringFromPasteboard(size_t index, const String& type, const String& name, const PasteboardContext*) final
    {
        return PlatformPasteboard(name).readString(index, type);
    }
    RefPtr<SharedBuffer> readBufferFromPasteboard(std::optional<size_t>, const String&, const String&, const PasteboardContext*) final { return nullptr; }
    URL readURLFromPasteboard(size_t, const String&, String&, const PasteboardContext*) final { return { }; }
    std::optional<PasteboardItemInfo> informationForItemAtIndex(size_t index, const String& name, int64_t changeCount, const PasteboardContext*) final
    {
        return PlatformPasteboard(name).informationForItemAtIndex(index, changeCount);
    }
    std::optional<Vector<PasteboardItemInfo>> allPasteboardItemInfo(const String& name, int64_t changeCount, const PasteboardContext*) final
    {
        return PlatformPasteboard(name).allPasteboardItemInfo(changeCount);
    }
    int getPasteboardItemsCount(const String&, const PasteboardContext*) final { return 1; }
    Vector<String> typesSafeForDOMToReadAndWrite(const String& name, const String& origin, const PasteboardContext*) final
    {
        return PlatformPasteboard(name).typesSafeForDOMToReadAndWrite(origin);
    }
    int64_t writeCustomData(const Vector<PasteboardCustomData>& data, const String& name, const PasteboardContext*) final
    {
        // PlatformPasteboard stores only strings. Send WebCore's sanitized PNG together
        // with the other representations so a second host write cannot replace it.
        if (data.size() == 1) {
            if (auto png = data[0].readBuffer("image/png"_s); png && png->size()) {
                auto text = data[0].readString("text/plain"_s);
                auto html = data[0].readString("text/html"_s);
                WasmPlatform::ClipboardItems items;
                if (!text.isNull())
                    items.append({ "text/plain;charset=utf-8"_s, text });
                if (!html.isNull())
                    items.append({ "text/html"_s, html });
                WasmPlatform::setClipboardFromHost(WTF::move(items), { });
                sendClipboardImage(png->span(), text, html);
                return PlatformPasteboard(name).changeCount() + 1;
            }
        }
        return PlatformPasteboard(name).write(data);
    }
    bool containsStringSafeForDOMToReadForType(const String&, const String&, const PasteboardContext*) final { return false; }
    void getTypes(Vector<String>& types) final
    {
        PlatformPasteboard().getTypes(types);
    }
    void writeToPasteboard(const PasteboardWebContent& content) final
    {
        PlatformPasteboard().write(content);
    }
    void writeToPasteboard(const String& type, const String& text) final
    {
        PlatformPasteboard().write(type, text);
    }
};

class WasmMediaStrategy final : public MediaStrategy {
#if ENABLE(WEB_AUDIO)
    // Sound output: platform/audio/wasm/AudioDestinationWasm.cpp
    Ref<AudioDestination> createAudioDestination(const AudioDestinationCreationOptions& options) final
    {
        return AudioDestination::create(options);
    }
#endif
};

class WasmPlatformStrategies final : public PlatformStrategies {
    WebCore::LoaderStrategy* createLoaderStrategy() final { return &BrowserLite::loaderStrategy(); }
    PasteboardStrategy* createPasteboardStrategy() final
    {
        static NeverDestroyed<WasmPasteboardStrategy> strategy;
        return &strategy.get();
    }
    MediaStrategy* createMediaStrategy() final
    {
        static NeverDestroyed<WasmMediaStrategy> strategy;
        return &strategy.get();
    }
    BlobRegistry* createBlobRegistry() final
    {
        static NeverDestroyed<WasmBlobRegistry> registry;
        return &registry.get();
    }
};

void installPlatformStrategies()
{
    static NeverDestroyed<WasmPlatformStrategies> strategies;
    setPlatformStrategies(&strategies.get());
}

} // namespace BrowserLite
