// The Cookie Store API on curl's cookie database. WebKit's CookieJar rejects it unless the port
// implements it (WebKit2 does through the network process, curl's NetworkStorageSession has only
// FIXMEs), so cookieStore existed but every call failed with a bare TypeError (Airbnb's consent
// code, found in a sweep). Reading takes the cookies document.cookie would see; writing goes
// through the same check as document.cookie (no HttpOnly cookies, domain must match).
//
// document.cookie is here too for SameSite: WebKit's CookieJar takes how the document itself was
// loaded, which says nothing for the page of a worker and an empty frame or window.

#include "config.h"
#include "CookieJarWasm.h"

#include "Strategies.h"

#include <WebCore/Cookie.h>
#include <WebCore/CookieChangeListener.h>
#include <WebCore/CookieJar.h>
#include <WebCore/CookieJarDB.h>
#include <WebCore/CookieStoreGetOptions.h>
#include <WebCore/Document.h>
#include <WebCore/NetworkStorageSession.h>
#include <WebCore/SameSiteInfo.h>
#include <WebCore/StorageSessionProvider.h>
#include <cmath>
#include <wtf/NeverDestroyed.h>
#include <wtf/WallTime.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/StringBuilder.h>

namespace BrowserLite {

using namespace WebCore;

namespace {

class SessionProvider final : public StorageSessionProvider {
public:
    static Ref<SessionProvider> create() { return adoptRef(*new SessionProvider); }
    NetworkStorageSession* storageSession() const final { return &networkStorageSession(); }
};

class CookieJarWasm final : public CookieJar {
public:
    static Ref<CookieJarWasm> create() { return adoptRef(*new CookieJarWasm); }

    String cookies(Document& document, const URL& url) const final
    {
        auto [cookies, secureCookiesAccessed] = networkStorageSession().cookiesForDOM(document.firstPartyForCookies(), BrowserLite::sameSiteInfo(document, url), url, std::nullopt, std::nullopt, shouldIncludeSecureCookies(url), ApplyTrackingPrevention::Yes, ShouldRelaxThirdPartyCookieBlocking::No, IsKnownCrossSiteTracker::No);
        if (secureCookiesAccessed)
            document.setSecureCookiesAccessed();
        return cookies;
    }

    void setCookies(Document& document, const URL& url, const String& line) final
    {
        networkStorageSession().setCookiesFromDOM(document.firstPartyForCookies(), BrowserLite::sameSiteInfo(document, url), url, std::nullopt, document.pageID(), ApplyTrackingPrevention::Yes, RequiresScriptTrackingPrivacy::No, line, ShouldRelaxThirdPartyCookieBlocking::No, IsKnownCrossSiteTracker::No);
    }

    void getCookiesAsync(Document& document, const URL& url, const CookieStoreGetOptions& options, CompletionHandler<void(std::optional<Vector<Cookie>>&&)>&& completionHandler) const final
    {
        Vector<Cookie> all;
        Vector<Cookie> visible;
        if (networkStorageSession().getRawCookies(document.firstPartyForCookies(), BrowserLite::sameSiteInfo(document, url), url, std::nullopt, std::nullopt, ApplyTrackingPrevention::Yes, ShouldRelaxThirdPartyCookieBlocking::No, all)) {
            bool secure = shouldIncludeSecureCookies(url) == IncludeSecureCookies::Yes;
            for (auto& cookie : all) {
                if (!cookie.httpOnly && (secure || !cookie.secure) && (options.name.isNull() || cookie.name == options.name))
                    visible.append(WTF::move(cookie));
            }
        }
        completionHandler(WTF::move(visible));
    }

    void setCookieAsync(Document& document, const URL& url, const Cookie& cookie, CompletionHandler<void(bool)>&& completionHandler) const final
    {
        // As a Set-Cookie line. A domain with a leading dot is one for subdomains too, without it
        // the cookie is host-only. Secure only where secure cookies can be read again (the Cookie
        // Store API marks every cookie secure, it also runs on http://localhost)
        StringBuilder line;
        line.append(cookie.name, '=', cookie.value);
        if (cookie.domain.startsWith('.'))
            line.append("; Domain="_s, cookie.domain);
        if (!cookie.path.isEmpty())
            line.append("; Path="_s, cookie.path);
        if (cookie.expires) {
            auto now = WallTime::now().secondsSinceEpoch().milliseconds();
            line.append("; Max-Age="_s, static_cast<int64_t>(std::floor((*cookie.expires - now) / 1000)));
        }
        if (cookie.secure && shouldIncludeSecureCookies(url) == IncludeSecureCookies::Yes)
            line.append("; Secure"_s);
        if (cookie.sameSite != Cookie::SameSitePolicy::None)
            line.append(cookie.sameSite == Cookie::SameSitePolicy::Strict ? "; SameSite=Strict"_s : "; SameSite=Lax"_s);
        completionHandler(networkStorageSession().cookieDatabase().setCookie(document.firstPartyForCookies(), BrowserLite::sameSiteInfo(document, url), url, line.toString(), CookieJarDB::Source::Script));
    }

    void addChangeListener(const Document& document, const CookieChangeListener& listener) final { ChangeListeners::singleton().add(document, listener); }
    void removeChangeListener(const String&, const CookieChangeListener& listener) final { ChangeListeners::singleton().remove(listener); }

private:
    // The change event of cookieStore in the documents that listen to it: every cookie set or deleted that
    // document.cookie of the document shows, by whomever (its scripts, another tab, a server)
    class ChangeListeners {
    public:
        static ChangeListeners& singleton()
        {
            static NeverDestroyed<ChangeListeners> listeners;
            return listeners;
        }

        ChangeListeners()
        {
            networkStorageSession().cookieDatabase().setChangeObserver([this](const Cookie& cookie, bool isDeleted) {
                if (!cookie.httpOnly && !m_entries.isEmpty())
                    notify(cookie, isDeleted);
            });
        }

        void add(const Document& document, const CookieChangeListener& listener)
        {
            m_entries.append({ document, const_cast<CookieChangeListener&>(listener) });
        }

        void remove(const CookieChangeListener& listener)
        {
            m_entries.removeAllMatching([&](auto& entry) { return !entry.listener || entry.listener.get() == &listener; });
        }

    private:
        struct Entry {
            WeakPtr<const Document, WeakPtrImplWithEventTargetData> document;
            WeakPtr<CookieChangeListener> listener;
        };

        static bool isShown(const Cookie& cookie, const URL& url)
        {
            auto host = url.host();
            bool isOfHost = cookie.domain.startsWith('.') ? host == StringView(cookie.domain).substring(1) || host.endsWith(cookie.domain) : host == cookie.domain;
            if (!isOfHost || (cookie.secure && shouldIncludeSecureCookies(url) == IncludeSecureCookies::No))
                return false;
            // https://datatracker.ietf.org/doc/html/rfc6265#section-5.1.4
            auto path = url.path();
            return path.startsWith(cookie.path) && (path.length() == cookie.path.length() || cookie.path.endsWith('/') || path[cookie.path.length()] == '/');
        }

        // The listeners only queue the event
        void notify(const Cookie& cookie, bool isDeleted)
        {
            for (auto& entry : m_entries) {
                RefPtr document = entry.document.get();
                RefPtr listener = entry.listener.get();
                if (!document || !listener || !isShown(cookie, document->url()))
                    continue;
                auto host = document->url().host().toString();
                if (isDeleted)
                    listener->cookiesDeleted(host, { cookie });
                else
                    listener->cookiesAdded(host, { cookie });
            }
        }

        Vector<Entry> m_entries;
    };

    CookieJarWasm()
        : CookieJar(SessionProvider::create())
    {
    }
};

} // namespace

SameSiteInfo sameSiteInfo(const Document& document, const URL& url)
{
    return { document.isSameSiteForCookies(url), false, true };
}

Ref<CookieJar> createCookieJar()
{
    return CookieJarWasm::create();
}

} // namespace BrowserLite
