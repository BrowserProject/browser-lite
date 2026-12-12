// A window makes its about 700 interface objects (HTMLElement, Event, ...) on their first read. The
// first page that walks over all names of its window (a challenge's fingerprint does) runs about
// 2000 functions of the bindings that nothing ran before, and the host's browser compiles each at
// its first call: 95 to 170 ms in one script on a desktop, several times that on a phone, against
// 10 ms in every later realm. So once a view's page fired its load event and the engine is idle, the
// engine reads them itself in a realm no page can reach, which goes away afterwards: the compiled
// code belongs to the engine.wasm of all realms and stays.
//
// The realm is the window of an empty document without script, view, network or storage, as the
// pages of workers have it (ServiceWorkerWasm.cpp). Never a page's own: its objects would stay, and
// the page may have replaced a name. Only names like those of interfaces are read: an attribute
// (indexedDB, caches, navigator) may start something.
#include "config.h"
#include "InterfaceObjects.h"

#include "Engine.h"
#include "EngineConfig.h"
#include "HiddenViews.h"
#include "LoaderStrategy.h"
#include "MemoryWatch.h"
#include "WebView.h"

#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/PropertyNameArray.h>
#include <JavaScriptCore/TopExceptionScope.h>
#include <WebCore/AdvancedPrivacyProtections.h>
#include <WebCore/CommonVM.h>
#include <WebCore/DOMWrapperWorld.h>
#include <WebCore/EmptyClients.h>
#include <WebCore/FrameLoader.h>
#include <WebCore/JSDOMWindow.h>
#include <WebCore/LocalFrame.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/Page.h>
#include <WebCore/PageConfiguration.h>
#include <WebCore/SandboxFlags.h>
#include <WebCore/ScriptController.h>
#include <WebCore/SecurityOriginData.h>
#include <WebCore/Settings.h>
#include <emscripten/emscripten.h>
#include <pal/SessionID.h>
#include <wtf/MonotonicTime.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/RunLoop.h>

// engine/js/deferred.js
EM_JS(int, blJsDeferredArrived, (), { return blDeferredArrived() ? 1 : 0; });

namespace BrowserLite {

using namespace WebCore;

// How long the pages' loads and the user must have been quiet before a slice
static constexpr Seconds quietTime = 1_s;
// The work of one slice (and one read beyond it): input that comes waits no longer
static constexpr Seconds sliceTime = 4_ms;
// How soon to look again when the engine thread has other work
static constexpr Seconds busyTime = 50_ms;

namespace {

struct Reading {
    RefPtr<Page> page;
    Vector<JSC::Identifier> names;
    size_t next { 0 };
    unsigned slices { 0 };
    Seconds work;
    // Making the realm (page, window, list of names), each step in one go
    Seconds longestStep;
    Seconds longestSlice;
    MonotonicTime start;
};

} // namespace

static Reading& reading()
{
    static NeverDestroyed<Reading> reading;
    return reading;
}

static void readSlice();

static void finish(const char* why)
{
    auto& state = reading();
    debugLog("[interfaces] %s: %zu of %zu names read in %u slices, %.0f ms (longest %.1f ms, making the realm %.1f ms), %.0f ms after the load event", why,
        state.next, state.names.size(), state.slices, state.work.milliseconds(), state.longestSlice.milliseconds(), state.longestStep.milliseconds(),
        (MonotonicTime::now() - state.start).milliseconds());
    state.names = { };
    // Like a view's page (WebView.cpp): else the frame and its window keep the document
    if (RefPtr page = std::exchange(state.page, nullptr)) {
        if (RefPtr frame = page->localMainFrame())
            frame->loader().detachFromParent();
    }
}

// The chunks of a split engine are there, so no read asks for one
static bool deferredCodeArrived()
{
    static bool arrived;
    return arrived || (arrived = blJsDeferredArrived());
}

// A page like the views' for what a window exposes (settings, secure origin)
static Ref<Page> createRealmPage()
{
    auto configuration = pageConfigurationWithEmptyClients(PageIdentifier::generate(), PAL::SessionID::defaultSessionID());
    if (auto* parameters = std::get_if<PageConfiguration::LocalMainFrameCreationParameters>(&configuration.mainFrameCreationParameters))
        parameters->effectiveSandboxFlags = { };
    Ref page = Page::create(WTF::move(configuration));
    page->settings().setScriptEnabled(false);
    WebView::enableWebFeatures(page->settings());
    URL url { "https://interfaces.invalid/"_s };
    page->setupForRemoteWorker(url, SecurityOriginData::fromURL(url), { }, { });
    return page;
}

static JSDOMWindow* realm(Page& page)
{
    RefPtr frame = page.localMainFrame();
    return downcast<JSDOMWindow>(frame->script().globalObject(mainThreadNormalWorldSingleton()));
}

static void collectNames(JSDOMWindow& window)
{
    auto& vm = window.vm();
    JSC::PropertyNameArrayBuilder names(vm, JSC::PropertyNameMode::Strings, JSC::PrivateSymbolMode::Exclude);
    window.methodTable()->getOwnPropertyNames(&window, &window, names, JSC::DontEnumPropertiesMode::Include);
    for (auto& name : names) {
        if (name.length() && isASCIIUpper(name.string()[0]))
            reading().names.append(name);
    }
}

// Whether the next slice may run now; otherwise it is due later, or the reading ended
static bool mayRead()
{
    if (WebView::preferences().contains(WebView::Preference::SaveData)) {
        finish("stopped for Save-Data");
        return false;
    }
    if (memoryIsShort()) {
        finish("stopped, memory is short");
        return false;
    }
    auto wait = std::max(quietTime - sinceNetworkActivity(), quietTime - sinceUserWorked());
    bool loading = false;
    WebView::forEach([&](WebView& view) { loading |= view.isLoading(); });
    // Not inside a script that waits for a dialog, and without a read of a chunk of deferred code
    if (wait <= 0_s && (loading || inNestedEventLoop() || !deferredCodeArrived()))
        wait = quietTime;
    if (wait <= 0_s && !engineThreadIdleFor(sliceTime))
        wait = busyTime;
    if (wait <= 0_s)
        return true;
    RunLoop::mainSingleton().dispatchAfter(wait, [] { readSlice(); });
    return false;
}

static void readSlice()
{
    if (!mayRead())
        return;
    nameEngineStep("interface objects");
    auto& state = reading();
    auto start = MonotonicTime::now();
    auto& vm = commonVM();
    JSC::JSLockHolder lock(vm);
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    bool reads = !state.names.isEmpty();
    // An engine that ran no script yet makes its first window here (30 to 45 ms on a desktop), which
    // the next page would make otherwise (Prewarm.cpp)
    if (!state.page)
        state.page = createRealmPage();
    else if (auto* window = realm(*state.page); !reads)
        collectNames(*window);
    else {
        do {
            window->get(window, state.names[state.next++]);
            scope.clearException();
        } while (state.next < state.names.size() && MonotonicTime::now() - start < sliceTime && !urgentWorkWaiting());
    }
    auto time = MonotonicTime::now() - start;
    auto& longest = reads ? state.longestSlice : state.longestStep;
    longest = std::max(longest, time);
    ++state.slices;
    state.work += time;
    if (reads && state.next == state.names.size())
        return finish("done");
    runOnEngineThread([] { readSlice(); });
}

void startInterfaceObjects()
{
    static bool started;
    if (std::exchange(started, true) || !engineConfig().idleInterfaceObjects)
        return;
    reading().start = MonotonicTime::now();
    RunLoop::mainSingleton().dispatchAfter(quietTime, [] { readSlice(); });
}

} // namespace BrowserLite
