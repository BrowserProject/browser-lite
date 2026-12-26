// The host's browser compiles engine.wasm while it runs: V8 compiles a function at its first call, on
// the engine thread, and once more, better, after it ran for a while. The first page after a start
// calls ten thousand functions for the first time and has two thousand of them compiled again, on
// all cores of a phone: it took two to six times the time of the next page. A user who starts with
// a new tab types an address first, for some seconds in which the engine did nothing.
//
// So a page of the engine's own runs meanwhile what most pages do: engine/js/warm-up.js (in the
// data package) adds style sheets, markup and scripts to its document, in steps. It has no view, no
// network and no storage, no page can reach it, and it goes away afterwards; the compiled code
// belongs to the engine.wasm of all pages and stays.
//
// It never competes with a page: it runs only while every visible view is empty, also between a
// navigation and the answer of its server, and ends for good with the first page a visible view has.
// It waits for the chunks of a split engine, so no step waits for a request.
#include "config.h"
#include "WarmUp.h"

#include "Engine.h"
#include "EngineConfig.h"
#include "HiddenViews.h"
#include "LoaderStrategy.h"
#include "MemoryWatch.h"
#include "WebView.h"

#include <JavaScriptCore/JSCInlines.h>
#include <WebCore/CommonVM.h>
#include <WebCore/DOMWrapperWorld.h>
#include <WebCore/Document.h>
#include <WebCore/DocumentLoader.h>
#include <WebCore/DocumentView.h>
#include <WebCore/DocumentWriter.h>
#include <WebCore/EmptyClients.h>
#include <WebCore/FrameLoader.h>
#include <WebCore/JSDOMWindow.h>
#include <WebCore/JSExecState.h>
#include <WebCore/LocalFrame.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/LocalFrameView.h>
#include <WebCore/Page.h>
#include <WebCore/PageConfiguration.h>
#include <WebCore/SandboxFlags.h>
#include <WebCore/ScriptController.h>
#include <WebCore/Settings.h>
#include <WebCore/WindowProxy.h>
#include <cstdio>
#include <pal/SessionID.h>
#include <wtf/FileSystem.h>
#include <wtf/MonotonicTime.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/RunLoop.h>

namespace BrowserLite {

using namespace WebCore;

// How long the user and loads outside the visible views must have been quiet before a slice
static constexpr Seconds quietTime = 500_ms;
// How soon to look again for the chunks of a split engine
static constexpr Seconds chunkTime = 200_ms;
// A slice waits for what the engine thread has to do now or within this time
static constexpr Seconds busyTime = 5_ms;
// Steps run in slices of this time and at most one step more, then input and answers get in between
static constexpr Seconds sliceTime = 8_ms;
// Longer steps go to the debug log by name
static constexpr Seconds longStep = 25_ms;
// The size of a phone's page
static constexpr IntSize pageSize { 412, 840 };

namespace {

struct Work {
    RefPtr<Page> page;
    // Runs the next step and returns its name, undefined after the last one
    JSC::Strong<JSC::JSObject> step;
    unsigned steps { 0 };
    Seconds time;
    Seconds longest;
    MonotonicTime start;
};

} // namespace

static Work& work()
{
    static NeverDestroyed<Work> work;
    return work;
}

static void finish(const char* why)
{
    auto& state = work();
    debugLog("[warm-up] %s: %u steps, %.0f ms (longest %.0f ms), %.0f ms after its start", why, state.steps, state.time.milliseconds(), state.longest.milliseconds(), (MonotonicTime::now() - state.start).milliseconds());
    state.step.clear();
    if (RefPtr page = std::exchange(state.page, nullptr)) {
        if (RefPtr frame = page->localMainFrame()) {
            // What querySelectorAll found in an element that was removed since would keep the document
            if (RefPtr document = frame->document())
                document->clearQuerySelectorAllResults();
            frame->loader().detachFromParent();
        }
    }
}

// An empty document with a size and a style, as SVGImage makes one
static RefPtr<Page> createPage()
{
    auto configuration = pageConfigurationWithEmptyClients(std::nullopt, PAL::SessionID::defaultSessionID());
    if (auto* parameters = std::get_if<PageConfiguration::LocalMainFrameCreationParameters>(&configuration.mainFrameCreationParameters))
        parameters->effectiveSandboxFlags = { };
    RefPtr page = Page::create(WTF::move(configuration));
    // Off for WebCore alone
    page->settings().setScriptEnabled(true);
    WebView::enableWebFeatures(page->settings());
    WebView::setDefaultFonts(page->settings());
    page->settings().setAcceleratedCompositingEnabled(false);
    RefPtr frame = page->localMainFrame();
    frame->setView(LocalFrameView::create(*frame));
    frame->init();
    frame->view()->resize(pageSize);
    RefPtr loader = frame->loader().activeDocumentLoader();
    loader->writer().setMIMEType("text/html"_s);
    loader->writer().begin(URL { "https://warm-up.invalid/"_s });
    loader->writer().insertDataSynchronously("<!doctype html><html lang=\"en\"><title>Warm-up</title><body></body></html>"_s);
    loader->writer().end();
    return page;
}

// The function of warm-up.js that runs the next step, null when the script failed
static JSC::JSObject* loadSteps(LocalFrame& frame)
{
    auto source = FileSystem::readEntireFile("/usr/share/browser-lite/warm-up.js"_s);
    if (!source) {
        log("[warm-up] no script");
        return nullptr;
    }
    auto result = frame.script().executeUserAgentScriptInWorld(mainThreadNormalWorldSingleton(), String::fromUTF8(source->span()), false);
    if (!result || !result.value().isObject()) {
        log("[warm-up] script failed: %s", result ? "no steps" : result.error().message.utf8().data());
        return nullptr;
    }
    return result.value().getObject();
}

enum class Outcome : uint8_t { More, Done, Failed };

static Outcome callStep(LocalFrame& frame)
{
    auto start = MonotonicTime::now();
    auto* globalObject = frame.script().globalObject(mainThreadNormalWorldSingleton());
    auto& vm = globalObject->vm();
    JSC::JSLockHolder lock(vm);
    auto* step = work().step.get();
    JSC::MarkedArgumentBuffer arguments;
    NakedPtr<JSC::Exception> exception;
    auto name = JSExecState::profiledCall(globalObject, JSC::ProfilingReason::Other, step, JSC::getCallData(step), JSC::jsUndefined(), arguments, exception);
    if (exception) {
        log("[warm-up] step %u failed: %s", work().steps, exception->value().toWTFString(globalObject).utf8().data());
        return Outcome::Failed;
    }
    if (!name.isString())
        return Outcome::Done;
    if (auto time = MonotonicTime::now() - start; time > longStep)
        debugLog("[warm-up] step %u (%s) took %.0f ms", work().steps, name.toWTFString(globalObject).utf8().data(), time.milliseconds());
    return Outcome::More;
}

static void runSlice();

static void runSliceAfter(Seconds delay)
{
    RunLoop::mainSingleton().dispatchAfter(delay, [] { runSlice(); });
}

// Whether a slice may run now; otherwise it is due later, or the warm-up ended
static bool mayGoOn()
{
    if (WebView::preferences().contains(WebView::Preference::SaveData) || memoryIsShort()) {
        finish("not with Save-Data or short memory");
        return false;
    }
    bool pageShown = false;
    bool navigates = false;
    bool hiddenLoads = false;
    WebView::forEach([&](WebView& view) {
        if (!view.isVisible())
            hiddenLoads |= view.isLoading();
        else {
            pageShown |= !view.isEmpty();
            navigates |= view.isLoading();
        }
    });
    if (pageShown) {
        finish("a page is there");
        return false;
    }
    Seconds wait;
    if (!deferredCodeArrived())
        wait = chunkTime;
    else if (hiddenLoads || inNestedEventLoop())
        wait = quietTime;
    // The input and the requests of the navigation are done, the engine only waits for its answer
    else if (!navigates)
        wait = std::max(quietTime - sinceNetworkActivity(), quietTime - sinceUserWorked());
    if (wait <= 0_s && !engineThreadIdleFor(busyTime))
        wait = busyTime;
    if (wait <= 0_s)
        return true;
    runSliceAfter(wait);
    return false;
}

// Making the page, its window and the steps are steps too
static Outcome runStep()
{
    auto& state = work();
    if (!state.page) {
        debugLog("[warm-up] starts");
        state.page = createPage();
        return Outcome::More;
    }
    Ref frame = *state.page->localMainFrame();
    if (state.step)
        return callStep(frame);
    auto& world = mainThreadNormalWorldSingleton();
    if (!frame->windowProxy().existingJSWindowProxy(world)) {
        frame->script().globalObject(world);
        return Outcome::More;
    }
    auto* step = loadSteps(frame);
    if (!step)
        return Outcome::Failed;
    state.step.set(commonVM(), step);
    return Outcome::More;
}

static void runSlice()
{
    if (!mayGoOn())
        return;
    nameEngineStep("warm-up");
    auto& state = work();
    auto start = MonotonicTime::now();
    auto stepStart = start;
    Outcome outcome;
    do {
        outcome = runStep();
        auto now = MonotonicTime::now();
        state.longest = std::max(state.longest, now - stepStart);
        stepStart = now;
        ++state.steps;
    } while (outcome == Outcome::More && stepStart - start < sliceTime && !urgentWorkWaiting());
    state.time += stepStart - start;
    if (outcome == Outcome::More)
        return runOnEngineThread([] { runSlice(); });
    finish(outcome == Outcome::Done ? "done" : "failed");
}

void startWarmUp()
{
    if (!engineConfig().warmUp)
        return;
    runOnEngineThread([] {
        work().start = MonotonicTime::now();
        runSlice();
    });
}

} // namespace BrowserLite
