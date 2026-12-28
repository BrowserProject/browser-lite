// Network loader for single-process WebCore.
//
// In WebKit2 loads run in the network process (NetworkDataTaskCurl). We have
// no own process: every WebCore ResourceLoader gets a CurlRequest directly
// here. Structure based on NetworkDataTaskCurl (WebKit) and BibResourceLoad
// from github.com/theogbob/WebkitWasm (BSD-2-Clause, Copyright (c) 2026
// theogbob).

#include "config.h"
#include "LoaderStrategy.h"
#include "ServiceWorkerWasm.h"
#include "SyncLoad.h"
#include "ViewSource.h"

#include "Engine.h"
#include "FramePause.h"
#include "Host.h"
#include "HttpAuth.h"
#include "HttpCache.h"
#include "Preconnect.h"
#include "Prewarm.h"
#include "SiteData.h"
#include "Strategies.h"
#include "WebView.h"

#include <WebCore/AuthenticationChallenge.h>
#include <WebCore/BlobRegistry.h>
#include <WebCore/BlobRegistryImpl.h>
#include <WebCore/BlobResourceHandle.h>
#include <WebCore/CachedResource.h>
#include <WebCore/ContentSecurityPolicy.h>
#include <WebCore/CrossOriginAccessControl.h>
#include <WebCore/CrossOriginPreflightResultCache.h>
#include <WebCore/CurlRequest.h>
#include <WebCore/CurlRequestClient.h>
#include <WebCore/CurlResponse.h>
#include <WebCore/DNS.h>
#include <WebCore/DataURLDecoder.h>
#include <WebCore/DocumentInlines.h>
#include <WebCore/DocumentPage.h>
#include <WebCore/FrameLoader.h>
#include <WebCore/HTTPHeaderNames.h>
#include <WebCore/LoaderStrategy.h>
#include <WebCore/LocalFrame.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/MIMETypeRegistry.h>
#include <WebCore/NetworkLoadMetrics.h>
#include <WebCore/NetworkStateNotifier.h>
#include <WebCore/NetworkStorageSession.h>
#include <WebCore/OriginAccessPatterns.h>
#include <WebCore/Page.h>
#include <WebCore/ResourceError.h>
#include <WebCore/ResourceLoader.h>
#include <WebCore/ResourceRequest.h>
#include <WebCore/ResourceResponse.h>
#include <WebCore/SecurityOrigin.h>
#include <WebCore/SharedBuffer.h>
#include <WebCore/SubresourceLoader.h>
#include <WebCore/TimingAllowOrigin.h>
#include <WebCore/UserAgent.h>
#include <atomic>
#include <pal/text/DecodeEscapeSequences.h>
#include <wtf/Deque.h>
#include <wtf/Expected.h>
#include <wtf/FileSystem.h>
#include <wtf/HashMap.h>
#include <wtf/MonotonicTime.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/text/MakeString.h>

namespace BrowserLite {

using namespace WebCore;

// When a load of the pages last started, got an answer or data, or ended; written on the engine
// thread, read on any (sinceNetworkActivity)
static std::atomic<MonotonicTime> s_lastNetworkActivity { -MonotonicTime::infinity() };

static void noteNetworkActivity()
{
    s_lastNetworkActivity = MonotonicTime::now();
}

Seconds sinceNetworkActivity()
{
    return MonotonicTime::now() - s_lastNetworkActivity.load();
}

static void addCookieHeader(ResourceRequest& request)
{
    auto& session = networkStorageSession();
    auto includeSecureCookies = request.url().protocolIs("https"_s) ? IncludeSecureCookies::Yes : IncludeSecureCookies::No;
    auto [cookies, secureCookiesAccessed] = session.cookieRequestHeaderFieldValue(request.firstPartyForCookies(), SameSiteInfo::create(request), request.url(), std::nullopt, std::nullopt, includeSecureCookies, ApplyTrackingPrevention::No, ShouldRelaxThirdPartyCookieBlocking::No, IsKnownCrossSiteTracker::No);
    UNUSED_PARAM(secureCookiesAccessed);
    if (!cookies.isEmpty())
        request.setHTTPHeaderField(HTTPHeaderName::Cookie, cookies);
}

// allowCookies is false for credentials: 'omit' or foreign CSP reports; it also decides about
// the stored HTTP credentials
Ref<CurlRequest> createCurlRequest(ResourceRequest&& request, CurlRequestClient& client)
{
    if (request.httpUserAgent().isEmpty())
        request.setHTTPUserAgent(standardUserAgent());
    if (WebView::preferences().contains(WebView::Preference::GlobalPrivacyControl))
        request.setHTTPHeaderField("Sec-GPC"_s, "1"_s);
    if (WebView::preferences().contains(WebView::Preference::SaveData))
        request.setHTTPHeaderField("Save-Data"_s, "on"_s);
    // The positions of a range are those of the file: https://fetch.spec.whatwg.org/#http-network-or-cache-fetch
    if (request.hasHTTPHeaderField(HTTPHeaderName::Range))
        request.setHTTPHeaderField(HTTPHeaderName::AcceptEncoding, "identity"_s);
    if (request.allowCookies())
        addCookieHeader(request);
    Ref curlRequest = CurlRequest::create(request, client);
    HttpAuth::applyStoredCredential(curlRequest, request);
    return curlRequest;
}

void storeCookies(const ResourceRequest& request, const CurlResponse& response)
{
    if (!request.allowCookies())
        return;
    static constexpr auto setCookie = "set-cookie:"_s;
    for (auto& header : response.headers) {
        if (!header.startsWithIgnoringASCIICase(setCookie))
            continue;
        String value = header.substring(setCookie.length()).trim(isASCIIWhitespace<char16_t>);
        networkStorageSession().setCookiesFromHTTPResponse(request.firstPartyForCookies(), SameSiteInfo::create(request), response.url, value);
    }
}

// With the timing of the load up to its headers, like NetworkDataTaskCurl: performance.timing
// and PerformanceNavigation read it from the document's response
ResourceResponse networkResponse(CurlResponse& curlResponse)
{
    ResourceResponse response(curlResponse);
    response.setDeprecatedNetworkLoadMetrics(Box<NetworkLoadMetrics>::create(curlResponse.networkLoadMetrics));
    if (response.mimeType().isEmpty()) {
        auto type = MIMETypeRegistry::mimeTypeForPath(response.url().path());
        response.setMimeType(type.isEmpty() || type == "application/octet-stream"_s ? "text/html"_s : WTF::move(type));
    }
    return response;
}

std::optional<LoadErrorCode> refusedReason(const URL& url)
{
    if (!ResourceLoader::isPortAllowed(url))
        return LoadErrorCode::UnsafePort;
    if (isIPAddressDisallowed(url))
        return LoadErrorCode::AddressInvalid;
    return std::nullopt;
}

ResourceError refusedError(const URL& url, LoadErrorCode reason)
{
    auto message = reason == LoadErrorCode::UnsafePort ? "Restricted network port"_s : "Address not allowed"_s;
    return ResourceError(loadErrorDomain, static_cast<int>(reason), url, message, ResourceError::Type::AccessControl);
}

bool isRefusedAddress(const ResourceError& error)
{
    auto code = static_cast<LoadErrorCode>(error.errorCode());
    return error.domain() == loadErrorDomain && (code == LoadErrorCode::UnsafePort || code == LoadErrorCode::AddressInvalid);
}

bool isRedirect(const ResourceResponse& response)
{
    return response.isRedirection() && !response.httpHeaderField(HTTPHeaderName::Location).isEmpty();
}

static bool redirectAsGET(const ResourceRequest& request, const ResourceResponse& response, bool crossOrigin)
{
    if (request.httpMethod() == "GET"_s || request.httpMethod() == "HEAD"_s)
        return false;
    if (!request.url().protocolIsInHTTPFamily() || response.isSeeOther())
        return true;
    if ((response.isMovedPermanently() || response.isFound()) && request.httpMethod() == "POST"_s)
        return true;
    return crossOrigin && request.httpMethod() == "DELETE"_s;
}

Expected<ResourceRequest, ResourceError> redirectedRequest(const ResourceRequest& current, const ResourceResponse& response, unsigned redirectCount)
{
    if (redirectCount > 20)
        return makeUnexpected(ResourceError(loadErrorDomain, static_cast<int>(LoadErrorCode::TooManyRedirects), response.url(), "Too many redirects"_s));

    URL target { response.url(), response.httpHeaderField(HTTPHeaderName::Location) };
    // A web page may never redirect to local files in the WASM file system
    if (target.protocolIsFile())
        return makeUnexpected(ResourceError(loadErrorDomain, static_cast<int>(LoadErrorCode::UnsafeRedirect), response.url(), "Redirect to file: blocked"_s));
    if (auto reason = refusedReason(target))
        return makeUnexpected(refusedError(target, *reason));

    ResourceRequest request = current;
    if (!target.hasFragmentIdentifier() && request.url().hasFragmentIdentifier())
        target.setFragmentIdentifier(request.url().fragmentIdentifier());

    bool crossOrigin = !protocolHostAndPortAreEqual(request.url(), target);
    // A redirect to another site makes the request cross-site for good (SameSite cookies), like in
    // CachedResourceLoader::updateRequestAfterRedirection
    if (!SecurityOrigin::create(target)->isSameSiteAs(SecurityOrigin::create(request.url())))
        request.setIsSameSite(false);
    request.setURL(WTF::move(target));
    if (redirectAsGET(request, response, crossOrigin)) {
        request.setHTTPMethod("GET"_s);
        request.setHTTPBody(nullptr);
        request.clearHTTPContentType();
        request.removeHTTPHeaderField(HTTPHeaderName::ContentEncoding);
        request.removeHTTPHeaderField(HTTPHeaderName::ContentLanguage);
        request.removeHTTPHeaderField(HTTPHeaderName::ContentLocation);
        request.removeHTTPHeaderField(HTTPHeaderName::ContentLength);
    }
    request.removeCredentials();
    if (crossOrigin) {
        request.clearHTTPAuthorization();
        request.clearHTTPOrigin();
    }
    // createCurlRequest sets the cookies for the new target
    request.removeHTTPHeaderField(HTTPHeaderName::Cookie);
    return request;
}

ResourceError followRedirect(RefPtr<CurlRequest>& curlRequest, CurlRequestClient& client, const ResourceRequest& current, const ResourceResponse& response, unsigned& redirectCount)
{
    auto next = redirectedRequest(current, response, ++redirectCount);
    if (auto old = std::exchange(curlRequest, nullptr)) {
        old->cancel();
        old->invalidateClient();
    }
    if (!next)
        return next.error();
    if (!next->url().protocolIsInHTTPFamily())
        return ResourceError(loadErrorDomain, 0, response.url(), "Redirect to unsupported URL"_s);
    curlRequest = createCurlRequest(WTF::move(*next), client);
    curlRequest->resume();
    return { };
}

void loadLocalResource(const URL& url, ResourceError& error, ResourceResponse& response, Vector<uint8_t>& data)
{
    if (url.protocolIsData()) {
        if (auto result = DataURLDecoder::decode(url)) {
            response = ResourceResponse::dataURLResponse(url, *result);
            data = WTF::move(result->data);
        } else
            error = ResourceError(loadErrorDomain, 0, url, "Invalid data: URL"_s);
    } else {
        RefPtr blob = blobRegistry()->blobRegistryImpl()->blobDataFromURL(url);
        BlobResourceHandle::loadResourceSynchronously(blob.get(), ResourceRequest { URL { url } }, error, response, data);
    }
    if (response.url().isEmpty())
        response.setURL(URL { url });
}

// One load: one ResourceLoader, one CurlRequest (several in turn with redirects)
class ResourceLoad final : public RefCounted<ResourceLoad>, public CurlRequestClient {
public:
    // workerStart: when the service worker got the request, if one had it before
    static Ref<ResourceLoad> create(ResourceLoader& loader, MonotonicTime workerStart, Function<void(ResourceLoad&)>&& done)
    {
        return adoptRef(*new ResourceLoad(loader, workerStart, WTF::move(done)));
    }

    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

    ResourceLoader* loader() const { return m_loader.get(); }

    void start(ResourceRequest&& request)
    {
        noteNetworkActivity();
        debugLog("loading %s", request.url().string().utf8().data());
        // A redirect can change the partition of a navigation.
        m_partition = HttpCache::partition(*m_loader);
        HttpCache::lookupForLoad(m_partition, WTF::move(request), false, [this, protectedThis = Ref { *this }](HttpCache::Lookup&& lookup) mutable {
            deliver([this, protectedThis = WTF::move(protectedThis), lookup = WTF::move(lookup)]() mutable {
                if (!m_loader)
                    return;
                if (lookup.fresh)
                    return serveFromCache(WTF::move(lookup.entry), ResourceResponse::Source::DiskCache);
                // Only from the cache: fetch's only-if-cached, and the first try
                // of back/forward to a form result, which must not send the form
                // again by itself (WebCore asks again with FormResubmitted). In
                // a later task like a failure from the network: the lookup may
                // answer within start(), before WebCore knows the loader.
                if (m_loader->request().cachePolicy() == ResourceRequestCachePolicy::ReturnCacheDataDontLoad)
                    return failLater(ResourceError(loadErrorDomain, 0, m_loader->request().url(), "Not in the cache"_s));
                // curl reports a response for file: before it opens the file
                // (CurlRequest::invokeDidReceiveResponseForFile), so a missing
                // file would become an empty download instead of an error
                const auto& url = lookup.request.url();
                if (url.protocolIsFile() && FileSystem::fileTypeFollowingSymlinks(url.fileSystemPath()) != FileSystem::FileType::Regular)
                    return failLater(ResourceError(loadErrorDomain, static_cast<int>(LoadErrorCode::FileNotFound), url, "File not found"_s));
                m_cachedEntry = WTF::move(lookup.entry);
                startNetwork(WTF::move(lookup.request));
            });
        });
    }

    void cancel()
    {
        m_loader = nullptr;
        m_deferred.clear();
        if (auto ticket = std::exchange(m_authTicket, 0))
            HttpAuth::withdraw(ticket);
        if (auto request = std::exchange(m_curlRequest, nullptr)) {
            request->cancel();
            request->invalidateClient();
        }
    }

    // A navigation that became a download (convertMainResourceLoadToDownload)
    struct HandOver {
        // The running request, paused after the response
        RefPtr<CurlRequest> request;
        // Or the whole body, from the HTTP cache
        RefPtr<FragmentedSharedBuffer> body;
    };
    // Lets the ResourceLoader go without stopping the request: its further
    // callbacks go to download. Nothing (and no change) before the response.
    HandOver handOver(CurlRequestClient& download)
    {
        if (!m_loader || !m_responseDelivered || (!m_curlRequest && !m_cachedBody))
            return { };
        m_loader = nullptr;
        m_done = nullptr;
        m_deferred.clear();
        if (auto body = std::exchange(m_cachedBody, nullptr))
            return { nullptr, WTF::move(body) };
        m_download = &download;
        return { std::exchange(m_curlRequest, nullptr), nullptr };
    }

    // The page defers loading while one of its dialogs is open (#258,
    // Page::setDefersLoading): what arrives waits and comes in order afterwards
    void runDeferred()
    {
        while (!m_deferred.isEmpty() && !isDeferred())
            m_deferred.takeFirst()();
    }

private:
    ResourceLoad(ResourceLoader& loader, MonotonicTime workerStart, Function<void(ResourceLoad&)>&& done)
        : m_loader(&loader)
        , m_workerStart(workerStart)
        , m_done(WTF::move(done))
    {
    }

    bool isDeferred() const { return m_loader && m_loader->defersLoading(); }

    void deliver(Function<void()>&& callback)
    {
        if (isDeferred() || !m_deferred.isEmpty()) {
            m_deferred.append(WTF::move(callback));
            return;
        }
        callback();
    }

    void failLater(ResourceError&& error)
    {
        runOnEngineThread([this, protectedThis = Ref { *this }, error = WTF::move(error)] {
            if (m_loader)
                fail(error);
        });
    }

    void startNetwork(ResourceRequest&& request)
    {
        m_curlRequest = createCurlRequest(WTF::move(request), *this);
        m_curlRequest->resume();
    }

    void serveFromCache(std::unique_ptr<HttpCache::Entry>&& entry, ResourceResponse::Source source)
    {
        debugLog("from the cache %s", m_loader->request().url().string().utf8().data());
        m_response = entry->response;
        m_response.setSource(source);
        m_cachedBody = entry->body.copyRef();
        m_responseDelivered = true;
        checkTimingAccess();
        m_loader->didReceiveResponse(ResourceResponse { m_response }, [this, protectedThis = Ref { *this }] {
            RefPtr body = std::exchange(m_cachedBody, nullptr);
            if (!m_loader || !body)
                return;
            RefPtr loader = m_loader;
            if (body->size())
                loader->didReceiveBuffer(*body, body->size(), DataPayloadBytes);
            if (!m_loader)
                return;
            finish();
            NetworkLoadMetrics metrics;
            addTimingAccess(metrics);
            metrics.markComplete();
            loader->didFinishLoading(metrics);
        });
    }

    void finish()
    {
        // The paused request of a prompt can still fail (connection closed)
        if (auto ticket = std::exchange(m_authTicket, 0))
            HttpAuth::withdraw(ticket);
        if (auto done = std::exchange(m_done, nullptr))
            done(*this);
    }

    // Whether the document that asked for a resource may read its timing: every response of a chain
    // of redirects has to be of its origin or to allow it (Timing-Allow-Origin). Like NetworkDataTaskCurl,
    // but a page always reads that of its own document, as its response is what allows it
    void checkTimingAccess()
    {
        if (m_failsTimingCheck)
            return;
        RefPtr<const SecurityOrigin> origin;
        if (RefPtr frame = m_loader->frame(); frame && m_loader->options().mode == FetchOptions::Mode::Navigate) {
            RefPtr parent = dynamicDowncast<LocalFrame>(frame->tree().parent());
            if (RefPtr document = parent ? parent->document() : nullptr)
                origin = &document->securityOrigin();
        } else if (auto* resource = m_loader->cachedResource())
            origin = resource->origin();
        m_failsTimingCheck = origin && !passesTimingAllowOriginCheck(m_response, *origin);
    }

    void addTimingAccess(NetworkLoadMetrics& metrics) const
    {
        metrics.failsTAOCheck = m_failsTimingCheck;
        metrics.workerStart = m_workerStart;
        metrics.hasCrossOriginRedirect = m_hasCrossOriginRedirect;
        metrics.redirectStart = m_redirectStart ? m_redirectStart : metrics.fetchStart;
        metrics.redirectCount = m_redirects.size();
        // A document learns of redirects of other origins when all of them allow its origin
        if (!m_hasCrossOriginRedirect || m_loader->options().mode != FetchOptions::Mode::Navigate)
            return;
        Ref origin = SecurityOrigin::create(m_response.url());
        if (!m_redirects.containsIf([&](auto& response) { return !passesTimingAllowOriginCheck(response, origin); }))
            return;
        metrics.redirectStart = metrics.fetchStart;
        metrics.redirectCount = 0;
    }

    // The ResourceLoader decides about the new target (CORS, CSP, service worker)
    void redirect()
    {
        checkTimingAccess();
        if (auto* metrics = m_response.deprecatedNetworkLoadMetricsOrNull(); metrics && !m_redirectStart)
            m_redirectStart = metrics->fetchStart;
        m_redirects.append(m_response);
        auto request = redirectedRequest(m_loader->request(), m_response, m_redirects.size());
        if (!request) {
            fail(request.error());
            return;
        }
        m_hasCrossOriginRedirect |= !protocolHostAndPortAreEqual(m_response.url(), request->url());

        m_loader->willSendRequest(WTF::move(*request), ResourceResponse { m_response }, [this, protectedThis = Ref { *this }](ResourceRequest&& newRequest) mutable {
            if (auto old = std::exchange(m_curlRequest, nullptr)) {
                old->cancel();
                old->invalidateClient();
            }
            if (newRequest.isNull() || !m_loader) {
                finish();
                return;
            }
            // The new URL of a navigation can have a service worker of its own
            if (m_loader->options().mode == FetchOptions::Mode::Navigate) {
                ServiceWorkers::startFetchAfterRedirect(*m_loader, [this, protectedThis = WTF::move(protectedThis), newRequest = WTF::move(newRequest)](MonotonicTime workerStart) mutable {
                    m_workerStart = workerStart;
                    if (m_loader)
                        start(WTF::move(newRequest));
                });
                return;
            }
            start(WTF::move(newRequest));
        });
    }

    void fail(const ResourceError& error)
    {
        RefPtr loader = m_loader;
        finish();
        if (loader)
            loader->didFail(error);
    }

    // CurlRequestClient (calls arrive on the engine thread)
    void curlDidSendData(CurlRequest&, unsigned long long sent, unsigned long long total) final
    {
        if (m_download)
            return;
        deliver([this, protectedThis = Ref { *this }, sent, total] {
            if (m_loader)
                m_loader->didSendData(sent, total);
        });
    }

    void curlDidReceiveResponse(CurlRequest& request, CurlResponse&& curlResponse) final
    {
        noteNetworkActivity();
        // The next part of a multipart response: the download takes it as more data
        if (m_download)
            return request.completeDidReceiveResponse();
        deliver([this, protectedThis = Ref { *this }, request = Ref { request }, curlResponse = WTF::move(curlResponse)]() mutable {
            receiveResponse(request, WTF::move(curlResponse));
        });
    }

    void receiveResponse(CurlRequest& request, CurlResponse&& curlResponse)
    {
        if (!m_loader || m_curlRequest != &request)
            return;

        m_response = networkResponse(curlResponse);
        debugLog("response %d %s", m_response.httpStatusCode(), m_response.url().string().utf8().data());
        storeCookies(request.resourceRequest(), curlResponse);
        clearSiteData(m_response, request.resourceRequest().firstPartyForCookies());

        // Before the cache: a retry with credentials stays conditional
        if (m_response.isUnauthorized() && curlResponse.availableHttpAuth) {
            authenticate(AuthenticationChallenge(curlResponse, m_authFailures, m_response));
            return;
        }
        if (!m_response.isUnauthorized())
            HttpAuth::rememberCredentialsOfAddress(request.resourceRequest());

        // Conditional request from the cache: 304 means the stored content is still right
        if (auto entry = std::exchange(m_cachedEntry, nullptr); entry && m_response.httpStatusCode() == 304) {
            if (auto old = std::exchange(m_curlRequest, nullptr)) {
                old->cancel();
                old->invalidateClient();
            }
            HttpCache::didRevalidate(m_partition, m_loader->request(), *entry, m_response);
            serveFromCache(WTF::move(entry), ResourceResponse::Source::DiskCacheAfterValidation);
            return;
        }

        if (isRedirect(m_response)) {
            redirect();
            return;
        }

        deliverResponse();
    }

    // HTTP authentication like NetworkDataTaskCurl::tryHttpAuthentication: credentials of the
    // address once (curl sent them as Basic already), then the stored ones unless they were just
    // refused, then the user (HttpAuth.cpp). Without credentials the page gets the 401.
    void authenticate(const AuthenticationChallenge& challenge)
    {
        static constexpr unsigned maxAttempts = 5;
        const auto& space = challenge.protectionSpace();
        const auto& request = m_curlRequest->resourceRequest();
        Credential sent { m_curlRequest->user(), m_curlRequest->password(), CredentialPersistence::None };
        ++m_authFailures;
        if (!request.allowCookies() || request.hasHTTPHeaderField(HTTPHeaderName::Authorization) || m_authFailures > maxAttempts)
            return deliverResponse();

        const auto& url = request.url();
        if (url.hasCredentials()) {
            if (m_authFailures == 1 && space.authenticationScheme() != ProtectionSpace::AuthenticationScheme::HTTPBasic)
                return retry(space, Credential { url.user(), url.password(), CredentialPersistence::None });
        } else if (auto stored = HttpAuth::stored(space); !stored.isEmpty()) {
            if (stored.user() != sent.user() || stored.password() != sent.password())
                return retry(space, stored);
            HttpAuth::forget(space);
        }

        int viewId = HttpAuth::viewToAsk(*m_loader);
        if (!viewId)
            return deliverResponse();
        m_authTicket = HttpAuth::ask(viewId, m_response.url(), space, !sent.isEmpty(), [this, protectedThis = Ref { *this }, space](std::optional<Credential>&& credential) {
            m_authTicket = 0;
            if (!m_loader || !m_curlRequest)
                return;
            if (!credential)
                return deliverResponse();
            retry(space, *credential);
        });
    }

    // The same request again with a user name and password; curl answers the challenge
    void retry(const ProtectionSpace& space, const Credential& credential)
    {
        auto request = m_curlRequest->resourceRequest();
        if (auto old = std::exchange(m_curlRequest, nullptr)) {
            old->cancel();
            old->invalidateClient();
        }
        m_curlRequest = createCurlRequest(WTF::move(request), *this);
        m_curlRequest->setAuthenticationScheme(space.authenticationScheme());
        m_curlRequest->setUserPass(credential.user(), credential.password());
        m_curlRequest->resume();
    }

    void deliverResponse()
    {
        // Cacheable? Then write the content along (HttpCache.cpp)
        m_cacheWriter.start(m_partition, m_loader->request(), m_response);

        checkTimingAccess();
        if (auto* metrics = m_response.deprecatedNetworkLoadMetricsOrNull()) {
            auto shown = Box<NetworkLoadMetrics>::create(*metrics);
            addTimingAccess(*shown);
            m_response.setDeprecatedNetworkLoadMetrics(WTF::move(shown));
        }
        m_responseDelivered = true;
        m_loader->didReceiveResponse(ResourceResponse { m_response }, [this, protectedThis = Ref { *this }] {
            if (m_curlRequest && m_loader)
                m_curlRequest->completeDidReceiveResponse();
        });
    }

    void curlDidReceiveData(CurlRequest& request, Ref<SharedBuffer>&& buffer) final
    {
        noteNetworkActivity();
        if (RefPtr download = m_download)
            return download->curlDidReceiveData(request, WTF::move(buffer));
        deliver([this, protectedThis = Ref { *this }, request = Ref { request }, buffer = WTF::move(buffer)] {
            if (!m_loader || m_curlRequest != request.ptr())
                return;
            m_cacheWriter.append(buffer.get());
            m_loader->didReceiveBuffer(buffer.get(), buffer->size(), DataPayloadBytes);
        });
    }

    void curlDidComplete(CurlRequest& request, NetworkLoadMetrics&& metrics) final
    {
        noteNetworkActivity();
        if (RefPtr download = m_download)
            return download->curlDidComplete(request, WTF::move(metrics));
        deliver([this, protectedThis = Ref { *this }, request = Ref { request }, metrics = WTF::move(metrics)]() mutable {
            if (!m_loader || m_curlRequest != request.ptr())
                return;
            RefPtr loader = m_loader;
            addTimingAccess(metrics);
            debugLog("done %s", loader->url().string().utf8().data());
            m_cacheWriter.finish();
            finish();
            loader->didFinishLoading(metrics);
        });
    }

    void curlDidFailWithError(CurlRequest& request, ResourceError&& error, CertificateInfo&& certificate) final
    {
        noteNetworkActivity();
        if (RefPtr download = m_download)
            return download->curlDidFailWithError(request, WTF::move(error), WTF::move(certificate));
        log("Load failed (%d): %s %s", error.errorCode(), error.failingURL().string().utf8().data(), error.localizedDescription().utf8().data());
        deliver([this, protectedThis = Ref { *this }, request = Ref { request }, error = WTF::move(error)] {
            if (!m_loader || m_curlRequest != request.ptr())
                return;
            fail(error);
        });
    }

    RefPtr<ResourceLoader> m_loader;
    RefPtr<CurlRequest> m_curlRequest;
    Function<void(ResourceLoad&)> m_done;
    ResourceResponse m_response;
    Vector<ResourceResponse> m_redirects;
    MonotonicTime m_redirectStart;
    MonotonicTime m_workerStart;
    bool m_failsTimingCheck { false };
    bool m_hasCrossOriginRedirect { false };
    // 401 answers so far and the prompt this load waits for (HttpAuth.cpp)
    unsigned m_authFailures { 0 };
    uint64_t m_authTicket { 0 };
    // HTTP cache: partition of the current request, entry being revalidated, and what is stored
    String m_partition;
    std::unique_ptr<HttpCache::Entry> m_cachedEntry;
    HttpCache::Writer m_cacheWriter;
    // From the cache: the body until the ResourceLoader takes the response
    RefPtr<FragmentedSharedBuffer> m_cachedBody;
    bool m_responseDelivered { false };
    // After handOver: the download that gets the callbacks of the request
    RefPtr<CurlRequestClient> m_download;
    Deque<Function<void()>> m_deferred;
};

// Fire-and-forget for sendBeacon, <a ping> and reports, the page does not see
// the response. Checks like NetworkLoadChecker for PingLoad in WebKit2: cookies
// by credentials, in cors mode Origin and preflight for foreign targets, on
// redirects CORS and CSP (connect-src) for the new target. WebCore already
// checked the first request against the CSP. Reports follow no redirect.
class PingLoad final : public RefCounted<PingLoad>, public CurlRequestClient {
public:
    static void start(Document& document, const ResourceRequest& request, const HTTPHeaderMap& originalHeaders, const FetchOptions& options, ContentSecurityPolicyImposition policyCheck, LoaderStrategy::PingLoadCompletionHandler&& completion)
    {
        Ref ping = adoptRef(*new PingLoad(document, request, originalHeaders, options, policyCheck, WTF::move(completion)));
        ping->m_self = ping.ptr();
        ping->check(ResourceRequest { request });
    }

    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

private:
    PingLoad(Document& document, const ResourceRequest& request, const HTTPHeaderMap& originalHeaders, const FetchOptions& options, ContentSecurityPolicyImposition policyCheck, LoaderStrategy::PingLoadCompletionHandler&& completion)
        : m_options(options)
        , m_origin(document.securityOrigin())
        , m_topOrigin(document.topOrigin())
        , m_sessionID(document.page() ? document.page()->sessionID() : PAL::SessionID::defaultSessionID())
        , m_originalHeaders(originalHeaders)
        , m_allowCookies(request.allowCookies())
        , m_credentials(options.credentials == FetchOptions::Credentials::Omit ? StoredCredentialsPolicy::DoNotUse : StoredCredentialsPolicy::Use)
        , m_completion(WTF::move(completion))
    {
        // A copy: the document may be gone before the redirect arrives
        if (auto* policy = document.contentSecurityPolicy(); policy && policyCheck == ContentSecurityPolicyImposition::DoPolicyCheck && !document.shouldBypassMainWorldContentSecurityPolicy()) {
            m_contentSecurityPolicy = makeUnique<ContentSecurityPolicy>(URL { m_origin->toRawString() }, nullptr, nullptr);
            m_contentSecurityPolicy->didReceiveHeaders(policy->responseHeaders(), String { request.httpReferrer() }, ContentSecurityPolicy::ReportParsingErrors::No);
        }
    }

    bool canRequest(const URL& url) const { return m_origin->canRequest(url, OriginAccessPatternsForWebProcess::singleton()); }

    // For preflight and the preflight cache the page's headers count, not
    // those WebCore added
    ResourceRequest withOriginalHeaders(const ResourceRequest& request) const
    {
        ResourceRequest copy { request };
        copy.setHTTPHeaderFields(HTTPHeaderMap { m_originalHeaders });
        return copy;
    }

    // NetworkLoadChecker::continueCheckingRequest and checkCORSRequest
    void check(ResourceRequest&& request)
    {
        bool sameOrigin = canRequest(request.url());
        if (m_options.credentials == FetchOptions::Credentials::SameOrigin)
            m_credentials = m_isSameOriginRequest && sameOrigin ? StoredCredentialsPolicy::Use : StoredCredentialsPolicy::DoNotUse;
        m_isSameOriginRequest = m_isSameOriginRequest && sameOrigin;
        request.setAllowCookies(m_allowCookies && m_credentials == StoredCredentialsPolicy::Use);
        if (m_options.mode != FetchOptions::Mode::Cors || m_isSameOriginRequest)
            return send(WTF::move(request));
        updateRequestForAccessControl(request, m_origin.get(), m_credentials);
        if (isSimpleCrossOriginAccessRequest(request.httpMethod(), m_originalHeaders)
            || CrossOriginPreflightResultCache::singleton().canSkipPreflight(m_sessionID, { m_topOrigin->data(), m_origin->data() }, request.url(), m_credentials, request.httpMethod(), m_originalHeaders))
            return send(WTF::move(request));
        auto preflight = createAccessControlPreflightRequest(withOriginalHeaders(request), m_origin.get(), request.httpReferrer(), true);
        m_afterPreflight = WTF::move(request);
        send(WTF::move(preflight));
    }

    // NetworkLoadChecker::checkRedirection
    void redirect()
    {
        if (m_options.redirect != FetchOptions::Redirect::Follow)
            return fail("Not allowed to follow redirects"_s);
        if (m_options.mode == FetchOptions::Mode::Cors && !m_isSameOriginRequest) {
            if (auto result = passesAccessControlCheck(m_response, m_credentials, m_origin.get(), &CrossOriginAccessControlCheckDisabler::singleton()); !result)
                return fail(makeString("Cross-origin redirection denied by Cross-Origin Resource Sharing policy: "_s, result.error()));
            if (URL { m_response.url(), m_response.httpHeaderField(HTTPHeaderName::Location) }.hasCredentials())
                return fail("Cross-origin redirection to a URL with credentials"_s);
        }
        URL previousURL = m_request->resourceRequest().url();
        String previousMethod = m_request->resourceRequest().httpMethod();
        auto next = redirectedRequest(m_request->resourceRequest(), m_response, ++m_redirectCount);
        if (!next)
            return done(next.error());
        if (!next->url().protocolIsInHTTPFamily())
            return fail("Redirect to unsupported URL"_s);
        if (m_contentSecurityPolicy) {
            m_contentSecurityPolicy->upgradeInsecureRequestIfNeeded(*next, ContentSecurityPolicy::InsecureRequestType::Load);
            if (!m_contentSecurityPolicy->allowConnectToSource(next->url(), { }, ContentSecurityPolicy::RedirectResponseReceived::Yes))
                return fail("Blocked by Content Security Policy"_s);
        }
        if (next->httpMethod() != previousMethod)
            m_originalHeaders.removeRequestBodyHeaders();
        // Fetch, HTTP-redirect fetch step 10: continue with an opaque origin
        if (m_options.mode == FetchOptions::Mode::Cors && !canRequest(previousURL) && !protocolHostAndPortAreEqual(previousURL, next->url()))
            m_origin = SecurityOrigin::createOpaque();
        check(WTF::move(*next));
    }

    void send(ResourceRequest&& request)
    {
        stop();
        m_request = createCurlRequest(WTF::move(request), *this);
        m_request->resume();
    }

    void stop()
    {
        if (auto request = std::exchange(m_request, nullptr)) {
            request->cancel();
            request->invalidateClient();
        }
    }

    void fail(String&& message)
    {
        done(ResourceError(loadErrorDomain, 0, m_response.url(), WTF::move(message), ResourceError::Type::AccessControl));
    }

    void done(const ResourceError& error)
    {
        if (auto completion = std::exchange(m_completion, nullptr))
            completion(error, m_response);
        stop();
        m_self = nullptr; // releases us
    }

    void curlDidSendData(CurlRequest&, unsigned long long, unsigned long long) final { }
    void curlDidReceiveResponse(CurlRequest& request, CurlResponse&& response) final
    {
        Ref protectedThis { *this };
        storeCookies(request.resourceRequest(), response);
        m_response = ResourceResponse(response);
        if (auto pending = std::exchange(m_afterPreflight, std::nullopt)) {
            if (auto result = validatePreflightResponse(m_sessionID, withOriginalHeaders(*pending), m_response, m_credentials, m_topOrigin.get(), m_origin.get(), &CrossOriginAccessControlCheckDisabler::singleton()); !result)
                return fail(WTF::move(result.error()));
            return send(WTF::move(*pending));
        }
        if (isRedirect(m_response))
            return redirect();
        request.completeDidReceiveResponse();
    }
    void curlDidReceiveData(CurlRequest&, Ref<SharedBuffer>&&) final { }
    void curlDidComplete(CurlRequest&, NetworkLoadMetrics&&) final
    {
        Ref protectedThis { *this };
        done({ });
    }
    void curlDidFailWithError(CurlRequest&, ResourceError&& error, CertificateInfo&&) final
    {
        Ref protectedThis { *this };
        done(error);
    }

    FetchOptions m_options;
    Ref<SecurityOrigin> m_origin;
    Ref<SecurityOrigin> m_topOrigin;
    PAL::SessionID m_sessionID;
    HTTPHeaderMap m_originalHeaders;
    std::unique_ptr<ContentSecurityPolicy> m_contentSecurityPolicy;
    bool m_allowCookies;
    bool m_isSameOriginRequest { true };
    StoredCredentialsPolicy m_credentials;
    LoaderStrategy::PingLoadCompletionHandler m_completion;
    RefPtr<CurlRequest> m_request;
    std::optional<ResourceRequest> m_afterPreflight;
    RefPtr<PingLoad> m_self;
    ResourceResponse m_response;
    unsigned m_redirectCount { 0 };
};

// Download: the data goes piece by piece to the host, which makes a file (Blob)
// from it. A navigation that became a download continues with its load (one
// request, like NetworkResourceLoader::convertToDownload in WebKit2), <a download>
// and view source have a CurlRequest of their own. The engine already has data:
// and blob: itself, those need no network.
class Download final : public RefCounted<Download>, public CurlRequestClient {
public:
    static void start(int viewId, ResourceRequest&& request, const String& suggestedFilename)
    {
        Ref download = create(viewId, suggestedFilename);
        if (request.url().protocolIsData() || request.url().protocolIsBlob()) {
            download->loadLocally(request.url());
            return;
        }
        download->m_self = download.ptr();
        running().add(download->m_id, download.ptr());
        download->m_request = createCurlRequest(WTF::move(request), download.get());
        download->m_request->resume();
    }

    // The load of a navigation after its response: false if it cannot continue (no response yet)
    static bool takeOver(int viewId, ResourceLoad& load, const ResourceResponse& response)
    {
        Ref download = create(viewId, { });
        auto handOver = load.handOver(download.get());
        if (handOver.body) {
            download->announce(response);
            if (download->acceptsResponse(response)) {
                handOver.body->forEachSegment([&](std::span<const uint8_t> segment) { sendDownloadData(download->m_id, segment); });
                download->finish({ });
            }
            return true;
        }
        if (!handOver.request)
            return false;
        download->m_self = download.ptr();
        running().add(download->m_id, download.ptr());
        // The request has the load as its client, which passes everything on
        download->m_request = WTF::move(handOver.request);
        download->m_relay = &load;
        download->announce(response);
        if (download->acceptsResponse(response))
            download->m_request->completeDidReceiveResponse();
        return true;
    }

    static void cancel(int id)
    {
        if (RefPtr download = running().get(id))
            download->finish("Cancelled"_s);
    }

    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

private:
    // Downloads with a request of their own (bl_download_cancel)
    static HashMap<int, Download*>& running()
    {
        static NeverDestroyed<HashMap<int, Download*>> downloads;
        return downloads;
    }

    static Ref<Download> create(int viewId, const String& suggestedFilename)
    {
        static int nextID = 1;
        return adoptRef(*new Download(nextID++, viewId, suggestedFilename));
    }

    Download(int id, int viewId, const String& suggestedFilename)
        : m_id(id)
        , m_viewId(viewId)
        , m_filename(suggestedFilename)
    {
    }

    void loadLocally(const URL& url)
    {
        ResourceResponse response;
        ResourceError error;
        Vector<uint8_t> data;
        loadLocalResource(url, error, response, data);
        announce(response);
        if (!error.isNull()) {
            finish(errorText(error));
            return;
        }
        sendDownloadData(m_id, data.span());
        finish({ });
    }

    // download-start: name like in Chrome from download=, Content-Disposition
    // or the address (its last path segment, percent-encoded UTF-8 decoded), with
    // path separators and control characters replaced. A data: address has no
    // name and is often huge.
    void announce(const ResourceResponse& response)
    {
        bool isData = response.url().protocolIsData();
        String filename = m_filename;
        if (filename.isEmpty())
            filename = response.suggestedFilename();
        if (filename.isEmpty() && !isData) {
            auto segment = response.url().lastPathComponent();
            filename = String::fromUTF8(PAL::decodeURLEscapeSequencesAsData(segment).span());
            if (filename.isNull())
                filename = segment.toString();
        }
        StringBuilder safeName;
        for (auto character : StringView(filename).codeUnits())
            safeName.append(character < 0x20 || character == 0x7F || character == '/' || character == '\\' ? u'_' : character);
        filename = safeName.toString();
        if (filename.isEmpty())
            filename = "download"_s;
        notifyHost(m_viewId, "download-start", makeString("{\"id\":"_s, m_id, ",\"url\":\""_s, isData ? String { "data:"_s } : jsonEscape(response.url().string()),
            "\",\"filename\":\""_s, jsonEscape(filename), "\",\"mime\":\""_s, jsonEscape(response.mimeType()),
            "\",\"size\":"_s, response.expectedContentLength(), '}'));
    }

    static String errorText(const ResourceError& error)
    {
        return error.localizedDescription().isEmpty() ? "Error"_s : error.localizedDescription();
    }

    // Like Chrome: an error page is no file
    bool acceptsResponse(const ResourceResponse& response)
    {
        if (response.httpStatusCode() < 400)
            return true;
        finish(makeString("HTTP "_s, response.httpStatusCode()));
        return false;
    }

    void finish(const String& error)
    {
        running().remove(m_id);
        notifyHost(m_viewId, "download-done", makeString("{\"id\":"_s, m_id, ",\"error\":\""_s, jsonEscape(error), "\"}"_s));
        if (auto request = std::exchange(m_request, nullptr)) {
            request->cancel();
            request->invalidateClient();
        }
        m_relay = nullptr;
        m_self = nullptr; // releases us
    }

    void curlDidSendData(CurlRequest&, unsigned long long, unsigned long long) final { }
    void curlDidReceiveResponse(CurlRequest& request, CurlResponse&& curlResponse) final
    {
        Ref protectedThis { *this };
        storeCookies(request.resourceRequest(), curlResponse);
        ResourceResponse response(curlResponse);
        if (isRedirect(response)) {
            if (auto error = followRedirect(m_request, *this, request.resourceRequest(), response, m_redirectCount); !error.isNull()) {
                announce(response);
                finish(errorText(error));
            }
            return;
        }
        announce(response);
        if (acceptsResponse(response))
            request.completeDidReceiveResponse();
    }
    void curlDidReceiveData(CurlRequest&, Ref<SharedBuffer>&& buffer) final
    {
        sendDownloadData(m_id, buffer->span());
    }
    void curlDidComplete(CurlRequest&, NetworkLoadMetrics&&) final
    {
        Ref protectedThis { *this };
        finish({ });
    }
    void curlDidFailWithError(CurlRequest&, ResourceError&& error, CertificateInfo&&) final
    {
        Ref protectedThis { *this };
        finish(errorText(error));
    }

    int m_id;
    int m_viewId;
    String m_filename;
    unsigned m_redirectCount { 0 };
    RefPtr<CurlRequest> m_request;
    // The client of a request taken over from a ResourceLoad
    RefPtr<CurlRequestClient> m_relay;
    RefPtr<Download> m_self;
};

void startDownload(int viewId, const ResourceRequest& request, const String& suggestedFilename)
{
    auto copy = request;
    Download::start(viewId, WTF::move(copy), suggestedFilename);
}

void cancelDownload(int id)
{
    Download::cancel(id);
}

// A favicon is small: one larger is no icon
static constexpr size_t maxIconSize = 512 * 1024;

// Favicon: small, entirely in memory, goes to the caller as a whole
class IconLoad final : public RefCounted<IconLoad>, public CurlRequestClient {
public:
    using Handler = CompletionHandler<void(const String& mimeType, Vector<uint8_t>&&)>;

    static void start(const Document& document, const URL& url, Handler&& handler)
    {
        ResourceRequest request(URL { url });
        request.setHTTPHeaderField(HTTPHeaderName::Accept, "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5"_s);
        request.setFirstPartyForCookies(url);
        request.setIsSameSite(document.isSameSiteForCookies(url));
        Ref load = adoptRef(*new IconLoad(WTF::move(handler)));
        load->m_self = load.ptr();
        load->m_request = createCurlRequest(WTF::move(request), load.get());
        load->m_request->resume();
    }

    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

private:
    explicit IconLoad(Handler&& handler)
        : m_handler(WTF::move(handler))
    {
    }

    void done(bool success)
    {
        if (!success)
            m_data.clear();
        m_handler(m_mimeType, WTF::move(m_data));
        if (auto request = std::exchange(m_request, nullptr)) {
            request->cancel();
            request->invalidateClient();
        }
        m_self = nullptr; // releases us
    }

    void curlDidSendData(CurlRequest&, unsigned long long, unsigned long long) final { }
    void curlDidReceiveResponse(CurlRequest& request, CurlResponse&& curlResponse) final
    {
        Ref protectedThis { *this };
        storeCookies(request.resourceRequest(), curlResponse);
        ResourceResponse response(curlResponse);
        // /favicon.ico is often behind a redirect (http -> https, www, CDN)
        if (isRedirect(response)) {
            if (!followRedirect(m_request, *this, request.resourceRequest(), response, m_redirectCount).isNull())
                done(false);
            return;
        }
        m_ok = response.httpStatusCode() >= 200 && response.httpStatusCode() < 300;
        m_mimeType = response.mimeType();
        request.completeDidReceiveResponse();
    }
    void curlDidReceiveData(CurlRequest&, Ref<SharedBuffer>&& buffer) final
    {
        if (m_data.size() + buffer->size() > maxIconSize) {
            m_ok = false;
            return;
        }
        m_data.append(buffer->span());
    }
    void curlDidComplete(CurlRequest&, NetworkLoadMetrics&&) final
    {
        Ref protectedThis { *this };
        done(m_ok);
    }
    void curlDidFailWithError(CurlRequest&, ResourceError&&, CertificateInfo&&) final
    {
        Ref protectedThis { *this };
        done(false);
    }

    Handler m_handler;
    String m_mimeType;
    bool m_ok { false };
    unsigned m_redirectCount { 0 };
    Vector<uint8_t> m_data;
    RefPtr<CurlRequest> m_request;
    RefPtr<IconLoad> m_self;
};

void loadIcon(const Document& document, const URL& url, CompletionHandler<void(const String& mimeType, Vector<uint8_t>&&)>&& handler)
{
    // data: and blob: (icons a script draws, notification badges) need no network
    if (url.protocolIsData() || url.protocolIsBlob()) {
        ResourceError error;
        ResourceResponse response;
        Vector<uint8_t> data;
        loadLocalResource(url, error, response, data);
        if (!error.isNull() || data.size() > maxIconSize)
            return handler({ }, { });
        return handler(response.mimeType(), WTF::move(data));
    }
    if (!url.protocolIsInHTTPFamily() || refusedReason(url))
        return handler({ }, { });
    IconLoad::start(document, url, WTF::move(handler));
}

class WasmLoaderStrategy final : public LoaderStrategy {
public:
    bool continueAsDownload(int viewId, ResourceLoader& loader, const ResourceResponse& response)
    {
        RefPtr load = m_loads.get(&loader);
        if (!load || !Download::takeOver(viewId, *load, response))
            return false;
        // WebCore cancels the loader next; the request is no longer its
        m_loads.remove(&loader);
        return true;
    }

private:
    void schedule(ResourceLoader& loader)
    {
        // WebCore handles data: and blob: itself (ResourceLoader::start)
        if (loader.request().url().protocolIsData() || loader.request().url().protocolIsBlob()) {
            loader.start();
            return;
        }
        if (isViewSourceURL(loader.request().url())) {
            startViewSourceLoad(loader);
            return;
        }
        // A responsible service worker first; it can hand it back to the network
        if (ServiceWorkers::startFetch(loader, [this, loader = Ref { loader }](MonotonicTime workerStart) { startNetworkLoad(loader, workerStart); }))
            return;
        startNetworkLoad(loader, { });
    }

    void startNetworkLoad(ResourceLoader& loader, MonotonicTime workerStart)
    {
        // A request that needs a preflight goes to the page's service worker first. When that does not
        // answer it, WebCore sends the preflight (DocumentThreadableLoader::notifyFinished)
        if (loader.options().serviceWorkersMode == ServiceWorkersMode::Only) {
            runOnEngineThread([loader = Ref { loader }, error = cancelledError(loader.request())] {
                if (!loader->reachedTerminalState())
                    loader->didFail(error);
            });
            return;
        }
        auto load = ResourceLoad::create(loader, workerStart, [this](ResourceLoad& load) {
            if (auto* loader = load.loader())
                m_loads.remove(loader);
        });
        m_loads.set(&loader, load.copyRef());
        deferLoadOfPausedFrame(loader);
        load->start(ResourceRequest { loader.request() });
        if (RefPtr frame = loader.frame())
            prewarmPageExtensionsSoon(*frame);
    }

    void loadResource(LocalFrame& frame, CachedResource& resource, ResourceRequest&& request, const ResourceLoaderOptions& options, CompletionHandler<void(RefPtr<SubresourceLoader>&&)>&& completion) final
    {
        SubresourceLoader::create(frame, resource, WTF::move(request), options, [this, completion = WTF::move(completion)](RefPtr<SubresourceLoader>&& loader) mutable {
            if (loader)
                schedule(*loader);
            completion(WTF::move(loader));
        });
    }

    void loadResourceSynchronously(FrameLoader& frameLoader, ResourceLoaderIdentifier, const ResourceRequest& request, ClientCredentialPolicy, const FetchOptions& options, const HTTPHeaderMap&, ResourceError& error, ResourceResponse& response, Vector<uint8_t>& data) final
    {
        loadSynchronously(frameLoader, request, options, error, response, data);
    }

    void pageLoadCompleted(Page&) final { }
    void browsingContextRemoved(LocalFrame&) final { }

    void remove(ResourceLoader* loader) final
    {
        if (loader) {
            ServiceWorkers::cancelFetch(*loader);
            cancelViewSourceLoad(*loader);
        }
        if (auto load = m_loads.take(loader))
            load->cancel();
    }

    void setDefersLoading(ResourceLoader& loader, bool defers) final
    {
        // In a later task: the page's script is still running when its dialog ends
        if (defers)
            return;
        if (RefPtr load = m_loads.get(&loader))
            runOnEngineThread([load = load.releaseNonNull()] { load->runDeferred(); });
        // ResourceLoader::start held a data: or blob: request before it had a handle.
        else if (!loader.deferredRequest().isNull()) {
            runOnEngineThread([loader = Ref { loader }] {
                if (loader->reachedTerminalState() || loader->defersLoading() || loader->deferredRequest().isNull())
                    return;
                loader->setRequest(loader->takeDeferredRequest());
                loader->start();
            });
        }
    }
    void crossOriginRedirectReceived(ResourceLoader*, const URL&) final { }
    void servePendingRequests(ResourceLoadPriority) final { }
    void suspendPendingRequests() final { }
    void resumePendingRequests() final { }

    void startPingLoad(LocalFrame& frame, ResourceRequest& request, const HTTPHeaderMap& originalRequestHeaders, const FetchOptions& options, ContentSecurityPolicyImposition policyCheck, PingLoadCompletionHandler&& completion) final
    {
        RefPtr document = frame.document();
        if (!document) {
            if (completion)
                completion(cancelledError(request), { });
            return;
        }
        PingLoad::start(*document, request, originalRequestHeaders, options, policyCheck, WTF::move(completion));
    }

    void preconnectTo(FrameLoader&, ResourceRequest&& request, StoredCredentialsPolicy, ShouldPreconnectAsFirstParty, PreconnectCompletionHandler&& completion) final
    {
        preconnect(request.url());
        if (completion)
            completion({ });
    }

    void setCaptureExtraNetworkLoadMetricsEnabled(bool) final { }

    bool isOnLine() const final { return NetworkStateNotifier::singleton().onLine(); }
    void addOnlineStateChangeListener(Function<void(bool)>&& listener) final
    {
        NetworkStateNotifier::singleton().addListener(WTF::move(listener));
    }

    void isResourceLoadFinished(CachedResource& resource, CompletionHandler<void(bool)>&& callback) final
    {
        RefPtr loader = resource.loader();
        callback(!loader || (!m_loads.contains(loader.get()) && !ServiceWorkers::isFetching(*loader)));
    }

    ResourceError makeError(const URL& url, ASCIILiteral message, ResourceError::Type type = ResourceError::Type::General, LoadErrorCode code = LoadErrorCode::Other) const
    {
        return ResourceError(loadErrorDomain, static_cast<int>(code), url, String { message }, type);
    }

    ResourceError cancelledError(const ResourceRequest& r) const final { return makeError(r.url(), "Load cancelled"_s, ResourceError::Type::Cancellation); }
    ResourceError blockedError(const ResourceRequest& r) const final
    {
        if (auto reason = refusedReason(r.url()))
            return refusedError(r.url(), *reason);
        return makeError(r.url(), "Load blocked"_s, ResourceError::Type::AccessControl, LoadErrorCode::Blocked);
    }
    bool isBlockedError(const ResourceError& e) const final
    {
        return isRefusedAddress(e) || (e.domain() == loadErrorDomain && e.errorCode() == static_cast<int>(LoadErrorCode::Blocked));
    }
    ResourceError blockedByContentBlockerError(const ResourceRequest& r) const final { return makeError(r.url(), "Blocked by content blocker"_s, ResourceError::Type::AccessControl); }
    ResourceError cannotShowURLError(const ResourceRequest& r) const final { return makeError(r.url(), "Cannot show URL"_s, ResourceError::Type::AccessControl, LoadErrorCode::CannotShowURL); }
    ResourceError interruptedForPolicyChangeError(const ResourceRequest& r) const final { return makeError(r.url(), "Interrupted for policy change"_s); }
    ResourceError cannotShowMIMETypeError(const ResourceResponse& r) const final { return makeError(r.url(), "Cannot show MIME type"_s); }
    ResourceError fileDoesNotExistError(const ResourceResponse& r) const final { return makeError(r.url(), "File does not exist"_s); }
    ResourceError httpsUpgradeRedirectLoopError(const ResourceRequest& r) const final { return makeError(r.url(), "HTTPS upgrade redirect loop"_s); }
    ResourceError httpNavigationWithHTTPSOnlyError(const ResourceRequest& r) const final { return makeError(r.url(), "HTTP navigation with HTTPS-only"_s); }
    bool isHttpNavigationWithHTTPSOnlyError(const ResourceError& e) const final { return e.domain() == loadErrorDomain && e.localizedDescription() == "HTTP navigation with HTTPS-only"_s; }
    ResourceError pluginWillHandleLoadError(const ResourceResponse& r) const final { return makeError(r.url(), "Plugin will handle load"_s); }
    // Like Chrome: the navigation fails and gets the error page (ErrorPage.cpp)
    ResourceError httpErrorWithoutBodyError(const ResourceResponse& r) const final
    {
        return ResourceError(loadErrorDomain, static_cast<int>(LoadErrorCode::HttpErrorWithoutBody), r.url(), makeString("HTTP error "_s, r.httpStatusCode()));
    }

    HashMap<ResourceLoader*, Ref<ResourceLoad>> m_loads;
};

static WasmLoaderStrategy& wasmLoaderStrategy()
{
    static NeverDestroyed<WasmLoaderStrategy> strategy;
    return strategy.get();
}

LoaderStrategy& loaderStrategy()
{
    return wasmLoaderStrategy();
}

bool continueAsDownload(int viewId, ResourceLoader& loader, const ResourceResponse& response)
{
    return wasmLoaderStrategy().continueAsDownload(viewId, loader, response);
}

} // namespace BrowserLite
