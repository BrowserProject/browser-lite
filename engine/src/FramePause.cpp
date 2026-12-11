// The script of a cross-site frame pauses while the user needs the engine thread (#589). All views
// and frames share the engine thread, and an anti-bot challenge in a frame (Cloudflare's Turnstile
// on srf.ch) runs single entries of 10 to 30 s here; input and calls to its page waited that long
// and the watchdog stopped the challenge. Chrome runs a cross-site frame in another process (site
// isolation), so its page answers meanwhile.
//
// Here the frame's script pauses at its next safepoint (patch 0149), like a hidden view's
// (HiddenViews.cpp) or a script in WebKit's debugger, while the nested event loop of dialogs does
// the work of the other frames and views. Only a long task pauses, a script that has run for
// 100 ms (scriptRunsLong; the watchdog brings it to a safepoint at the latest then): a short one
// keeps the user waiting no longer than its end, and pausing it froze a frame with a little
// script per animation frame (a game, a map, a player's controls) for as long as the user typed. What pauses is the site's agent: every document of its
// event loop (WebKit keeps one per site, `WindowEventLoop`). A site with a top-level document in
// any view does not pause (input and calls go to the top-level documents), nor does a script with
// frames of another site's script below it. Meanwhile the paused documents run nothing: their
// scheduled tasks and parsers are suspended and their loads deferred, their frames' scripts are
// paused (WebCore runs no event listener and no script of a paused frame, as in the debugger),
// and the rendering update leaves out the steps that run their script (patch 0152). Work that
// comes for them meanwhile waits instead of being dropped: an event of the engine (the load of a
// frame, focus) and a javascript: URL wait in a task of their event loop (patch 0191), a load that
// starts in a paused frame is deferred too, and a document the agent gets meanwhile (a frame's
// srcdoc, a new frame of the site) is suspended with the others. The resume undoes exactly that,
// per frame also when the frame changed its document.
//
// A pause ends once the urgent work is done and its frame shown (after a grace of 50 ms for more
// input, at most 500 ms), then the script runs a slice as long as the pause, 100 to 500 ms, so
// under steady input the frame's script and loads go on with about half of the engine thread
// (#628, #694).
//
// Input of the user waits for the paused script when it would reach a paused frame (the focus is
// in one, it lands in one, the pointer leaves one or the finger of a touch went down in one; only
// a finger going down is hit tested): the pause ends, the script goes on and the
// input runs after it, in order with later input of its view, like input to a busy frame in
// Chrome. A paused frame whose document goes away meanwhile (its page navigates, the frame is
// removed) stops its script once it goes on, as Chrome drops the work of a frame it leaves.
#include "config.h"
#include "FramePause.h"

#include "Engine.h"
#include "HiddenViews.h"
#include "WebView.h"

#include <algorithm>
#include <JavaScriptCore/CodeBlock.h>
#include <JavaScriptCore/JSCJSValueInlines.h>
#include <JavaScriptCore/StackVisitor.h>
#include <WebCore/ActiveDOMObject.h>
#include <WebCore/CommonVM.h>
#include <WebCore/Document.h>
#include <WebCore/DocumentParser.h>
#include <WebCore/DocumentInlines.h>
#include <WebCore/DocumentPage.h>
#include <WebCore/DocumentView.h>
#include <WebCore/DoublePoint.h>
#include <WebCore/EventHandler.h>
#include <WebCore/FocusController.h>
#include <WebCore/FrameDestructionObserverInlines.h>
#include <WebCore/FrameLoader.h>
#include <WebCore/FrameTree.h>
#include <WebCore/HitTestResult.h>
#include <WebCore/JSDOMGlobalObject.h>
#include <WebCore/LocalFrame.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/LocalFrameView.h>
#include <WebCore/NodeInlines.h>
#include <WebCore/Page.h>
#include <WebCore/ResourceLoader.h>
#include <WebCore/ScriptController.h>
#include <WebCore/ThreadGlobalData.h>
#include <WebCore/WindowEventLoop.h>
#include <wtf/Deque.h>
#include <wtf/HashMap.h>
#include <wtf/HashSet.h>
#include <wtf/MonotonicTime.h>

namespace BrowserLite {

using namespace WebCore;

namespace {

struct PausedFrame {
    Ref<LocalFrame> frame;
    Ref<Document> document;
    // Whether the pause suspended it: a document a hidden view's hold suspended stays with it
    bool suspended;
    // Whether the pause deferred the frame's loads (once per frame)
    bool defersLoads;
};

struct PausedAgent {
    Ref<WindowEventLoop> eventLoop;
    Vector<PausedFrame> frames;
    HashSet<int> viewIds;
    // Loads that started in its frames meanwhile, deferred by the pause
    Vector<Ref<ResourceLoader>> loads;
};

struct HeldInput {
    Function<void(WebView&)> input;
    Function<void()> dropped;
};

} // namespace

// A pause ends once the urgent work is done and the frame that shows its answer is shown, after a
// grace for more input (the next key of a series, the release of a tap): it lasted while input kept
// coming within 1 s (userJustWorked), so a tap every second (Turnstile on a phone, #694) left the
// frame a sixth of the engine thread and its challenge never finished. Without a frame due it
// waits the grace, for the frame at most pauseFrameWait.
static constexpr Seconds pauseGrace = 50_ms;
static constexpr Seconds pauseFrameWait = 250_ms;

// While input keeps coming, a pause ends after this long anyway: input every few hundred ms (a
// person tapping, scrolling or typing through a page load) kept a frame paused for as long,
// Stripe's frame on edition.cnn.com for a minute, with its loads deferred and so the page's load
// event.
static constexpr Seconds pauseWhileUserWorks = 500_ms;

// After every pause the script runs a slice without pausing, as long as the pause (#628): under
// steady input the frame gets about half of the engine thread, and input that comes meanwhile
// waits at most one slice. At least the interval of the script watchdog, like input early in a
// long task (scriptRunsLong).
static constexpr Seconds shortestSlice = 100_ms;
static constexpr Seconds longestSlice = 500_ms;

static PausedAgent* s_paused;
static MonotonicTime s_sliceEnd;
// Per view: input that waits for a paused frame's script. The entry stays while its input runs,
// so input that comes meanwhile queues behind it.
static HashMap<int, Deque<HeldInput>>& heldInput()
{
    static NeverDestroyed<HashMap<int, Deque<HeldInput>>> held;
    return held;
}
static bool s_heldInputScheduled;

static WindowEventLoop* eventLoopOf(JSC::JSGlobalObject* globalObject)
{
    auto* domGlobalObject = dynamicDowncast<JSDOMGlobalObject>(globalObject);
    RefPtr document = dynamicDowncast<Document>(domGlobalObject ? domGlobalObject->scriptExecutionContext() : nullptr);
    return document ? &document->windowEventLoop() : nullptr;
}

// Whether every frame of the running script belongs to the agent: another site's script below it
// (an event it dispatched to the frame) would run again inside the pause
static bool onlyAgentOnStack(JSC::VM& vm, WindowEventLoop& eventLoop)
{
    bool only = true;
    JSC::StackVisitor::visit(vm.topCallFrame, vm, [&](JSC::StackVisitor& visitor) {
        JSC::JSGlobalObject* globalObject = nullptr;
        if (auto* codeBlock = visitor->codeBlock())
            globalObject = codeBlock->globalObject();
        else if (auto callee = visitor->callee(); callee.isCell()) {
            if (auto* object = dynamicDowncast<JSC::JSObject>(callee.asCell()))
                globalObject = object->structure()->realm();
        }
        if (globalObject && eventLoopOf(globalObject) != &eventLoop) {
            only = false;
            return IterationStatus::Done;
        }
        return IterationStatus::Continue;
    });
    return only;
}

// Adds the agent's documents it does not have yet: all at the start, later the documents it got
// meanwhile. Whether none is top-level (else it must not pause, or the pause ends).
static bool addDocuments(PausedAgent& agent)
{
    bool topLevel = false;
    WebView::forEach([&](WebView& view) {
        for (RefPtr<Frame> frame = &view.page().mainFrame(); frame; frame = frame->tree().traverseNext()) {
            RefPtr localFrame = dynamicDowncast<LocalFrame>(*frame);
            RefPtr document = localFrame ? localFrame->document() : nullptr;
            if (!document || &document->windowEventLoop() != agent.eventLoop.ptr())
                continue;
            if (localFrame->isMainFrame()) {
                topLevel = true;
                continue;
            }
            bool known = false, deferred = false;
            for (auto& paused : agent.frames) {
                known = known || paused.document.ptr() == document.get();
                deferred = deferred || (paused.frame.ptr() == localFrame.get() && paused.defersLoads);
            }
            if (known)
                continue;
            bool suspend = !document->activeDOMObjectsAreSuspended();
            agent.frames.append({ *localFrame, *document, suspend, suspend && !deferred });
            agent.viewIds.add(view.id());
        }
    });
    return !topLevel;
}

// Pauses the frames from index from on
static void pauseFrames(PausedAgent& agent, size_t from)
{
    for (size_t i = from; i < agent.frames.size(); ++i) {
        auto& paused = agent.frames[i];
        paused.frame->script().setPaused(true);
        if (!paused.suspended)
            continue;
        // What PageGroupLoadDeferrer does for a page, for one frame. A reason of its own, so a
        // dialog or a hold that ends meanwhile does not resume these documents.
        paused.document->suspendScheduledTasks(ReasonForSuspension::JavaScriptDebuggerPaused);
        if (RefPtr parser = paused.document->parser())
            parser->suspendScheduledTasks();
        if (paused.defersLoads)
            paused.frame->loader().setDefersLoading(true);
    }
}

static bool hasHeldInput(const HashSet<int>& viewIds)
{
    for (auto& [id, inputs] : heldInput()) {
        if (!inputs.isEmpty() && viewIds.contains(id))
            return true;
    }
    return false;
}

static void runHeldInput()
{
    s_heldInputScheduled = false;
    // Not inside a pause: the input waits for that script; the pause schedules it again
    if (s_paused)
        return;
    auto& held = heldInput();
    while (!held.isEmpty()) {
        auto entry = held.begin();
        int id = entry->key;
        if (entry->value.isEmpty()) {
            held.remove(entry);
            continue;
        }
        auto item = entry->value.takeFirst();
        RefPtr view = WebView::fromID(id);
        if (!view || view->isBlockedByDialog())
            item.dropped();
        else
            item.input(*view);
        // The input may have paused a frame again, whose loop ran input of other views
        if (auto again = held.find(id); again != held.end() && again->value.isEmpty())
            held.remove(again);
    }
}

// Once the script that kept the input waiting ended (the outermost entry into JS), urgent like
// input: before the next task
static void scheduleHeldInput()
{
    if (s_heldInputScheduled || heldInput().isEmpty())
        return;
    s_heldInputScheduled = true;
    commonVM().whenIdle([] {
        runUrgentOnEngineThread(runHeldInput);
    });
}

bool pauseFrameScriptForUser()
{
    if (s_paused || !scriptRunsLong())
        return false;
    if (MonotonicTime::now() < s_sliceEnd)
        return false;
    auto& vm = commonVM();
    auto* globalObject = dynamicDowncast<JSDOMGlobalObject>(threadGlobalDataSingleton().currentState());
    RefPtr document = dynamicDowncast<Document>(globalObject ? globalObject->scriptExecutionContext() : nullptr);
    RefPtr page = document ? document->page() : nullptr;
    // Not while the page goes away (unload, pagehide), nor a document a hold already suspended
    if (!page || !page->arePromptsAllowed() || !document->frame() || document->activeDOMObjectsAreSuspended())
        return false;
    Ref eventLoop = document->windowEventLoop();
    PausedAgent agent { eventLoop.copyRef(), { }, { }, { } };
    if (!addDocuments(agent) || agent.frames.isEmpty() || !onlyAgentOnStack(vm, eventLoop))
        return false;
    pauseFrames(agent, 0);
    eventLoop->setAgentMicrotasksPaused(true);
    auto start = MonotonicTime::now();
    s_paused = &agent;
    // Without a hold only what the user waits for runs meanwhile, during one everything else (the
    // hold of hidden views lasts up to 10 s after typing, a challenge in a frame of the form the
    // user fills in would wait as long). Until the urgent work is done and its frame shown, at
    // most pauseWhileUserWorks. Input that waits for the script ends it once the urgent work is
    // done, and so does a call of the host without input.
    auto drained = MonotonicTime::nan();
    unsigned updatesAtDrain = 0;
    runNestedEventLoop([&] {
        if (!document->frame())
            return true;
        // A document the agent got in the last task (the srcdoc of a frame came in)
        auto known = agent.frames.size();
        bool framesOnly = addDocuments(agent);
        pauseFrames(agent, known);
        if (!framesOnly)
            return true;
        auto now = MonotonicTime::now();
        if (now - start >= pauseWhileUserWorks)
            return true;
        if (userWorkWaiting()) {
            drained = MonotonicTime::nan();
            return false;
        }
        if (hasHeldInput(agent.viewIds) || !userJustWorked())
            return true;
        if (drained.isNaN()) {
            drained = now;
            updatesAtDrain = WebView::renderingUpdateCount();
        }
        auto quiet = now - drained;
        return quiet >= pauseFrameWait || (quiet >= pauseGrace && WebView::frameShownSince(updatesAtDrain));
    }, [] {
        return !hiddenViewsWaitForUser();
    });
    s_paused = nullptr;
    eventLoop->setAgentMicrotasksPaused(false);
    bool left = !document->frame();
    auto pausedFor = MonotonicTime::now() - start;
    // The input that comes during the slice pauses the script at its end
    if (!left) {
        auto slice = std::clamp(pausedFor, shortestSlice, longestSlice);
        s_sliceEnd = MonotonicTime::now() + slice;
        requestSafepointAfter(slice);
    }
    for (auto& paused : agent.frames) {
        paused.frame->script().setPaused(false);
        if (!paused.suspended)
            continue;
        RefPtr framePage = paused.frame->page();
        bool pageWaits = framePage && framePage->defersLoading();
        // Per frame, also when it changed its document meanwhile; a removed frame stays as it is
        if (paused.defersLoads && framePage)
            paused.frame->loader().setDefersLoading(pageWaits);
        // A document that went away stays as it is
        if (paused.document->frame() != paused.frame.ptr())
            continue;
        if (RefPtr parser = paused.document->parser())
            parser->resumeScheduledTasks();
        paused.document->resumeScheduledTasks(ReasonForSuspension::JavaScriptDebuggerPaused);
        // A hidden view's hold began meanwhile
        if (pageWaits)
            paused.document->suspendScheduledTasks(ReasonForSuspension::WillDeferLoading);
        // The steps a rendering update meanwhile left out
        if (framePage && framePage->lastRenderingUpdateTimestamp() >= start)
            framePage->scheduleRenderingUpdate(allRenderingUpdateSteps);
    }
    for (auto& load : agent.loads) {
        RefPtr frame = load->frame();
        RefPtr framePage = frame ? frame->page() : nullptr;
        if (load->defersLoading() && !(framePage && framePage->defersLoading()))
            load->setDefersLoading(false);
    }
    debugLog("Frame script of %s paused %.0f ms for the user%s", document->url().host().utf8().data(), pausedFor.milliseconds(), left ? ", its document went away: stopped" : "");
    if (left)
        vm.notifyNeedTermination();
    scheduleHeldInput();
    return true;
}

bool deferLoadOfPausedFrame(ResourceLoader& loader)
{
    RefPtr frame = loader.frame();
    RefPtr document = frame ? frame->document() : nullptr;
    if (!s_paused || !document || loader.defersLoading() || &document->windowEventLoop() != s_paused->eventLoop.ptr())
        return false;
    loader.setDefersLoading(true);
    s_paused->loads.append(loader);
    return loader.defersLoading();
}

// Whether the point of the view lands in a paused frame
static bool hitsPausedFrame(WebView& view, const DoublePoint& point)
{
    RefPtr frame = view.mainFrame();
    RefPtr frameView = frame ? frame->view() : nullptr;
    if (!frameView)
        return false;
    auto result = frame->eventHandler().hitTestResultAtPoint(LayoutPoint(frameView->windowToContents(flooredIntPoint(point))), { HitTestRequest::Type::ReadOnly, HitTestRequest::Type::AllowChildFrameContent });
    RefPtr node = result.innerNode();
    return node && &node->document().windowEventLoop() == s_paused->eventLoop.ptr();
}

bool inputWaitsForPausedFrame(WebView& view, std::span<const DoublePoint> points, PointerReach reach)
{
    auto last = view.lastPointerPoint();
    if (!points.empty())
        view.setLastPointerPoint(points.back());
    if (heldInput().contains(view.id()))
        return true;
    if (!s_paused || !s_paused->viewIds.contains(view.id()))
        return false;
    RefPtr focused = view.page().focusController().localFocusedFrame();
    RefPtr focusedDocument = focused ? focused->document() : nullptr;
    if (focusedDocument && &focusedDocument->windowEventLoop() == s_paused->eventLoop.ptr()) {
        debugLog("View %d: the focus is in a paused frame", view.id());
        return true;
    }
    bool reaches = false;
    if (reach == PointerReach::Touch) {
        for (auto& document : view.touchDocuments())
            reaches = reaches || &document->windowEventLoop() == s_paused->eventLoop.ptr();
    } else if (!points.empty()) {
        // Leaving a paused frame, the pointer's events go to it too
        reaches = last && hitsPausedFrame(view, *last);
    }
    for (size_t i = 0; !reaches && i < points.size(); ++i)
        reaches = hitsPausedFrame(view, points[i]);
    if (reaches)
        debugLog("View %d: the pointer is in a paused frame", view.id());
    return reaches;
}

void holdInputForPausedFrame(WebView& view, Function<void(WebView&)>&& input, Function<void()>&& dropped)
{
    if (!heldInput().contains(view.id()))
        debugLog("View %d: input waits for the paused script of a frame", view.id());
    heldInput().ensure(view.id(), [] {
        return Deque<HeldInput> { };
    }).iterator->value.append({ WTF::move(input), WTF::move(dropped) });
    if (!s_paused)
        scheduleHeldInput();
}

} // namespace BrowserLite
