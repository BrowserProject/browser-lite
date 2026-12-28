// C interface for the host (JS on the main thread of the page). Every function
// may be called from any thread; the work happens asynchronously on the engine
// thread. The caller passes strings as UTF-8 (e.g. with stringToNewUTF8), the
// engine frees them with free().

#include "config.h"

#include "AccessibilityTree.h"
#include "Choosers.h"
#include "Compositor.h"
#include "DeviceClients.h"
#include "Printing.h"
#include "EditorClient.h"
#include "Engine.h"
#include "EngineConfig.h"
#include "FramePause.h"
#include "Gamepad.h"
#include "HiddenViews.h"
#include "Host.h"
#include "HostClipboard.h"
#include "HostWait.h"
#include "HttpAuth.h"
#include "Preconnect.h"
#include "QueuedCalls.h"
#include "LayerTreeHostWasm.h"
#include "LazyFiles.h"
#include "MediaFetch.h"
#include "MediaPlayerPrivateWasm.h"
#include "MemoryVFS.h"
#include "ScreenGeometry.h"
#include "Scrollbars.h"
#include "ScrollingWasm.h"
#include "SiteData.h"
#include "Speech.h"
#include "Spelling.h"
#include "Storage.h"
#include "UserContent.h"
#include "UserNavigation.h"
#include "VisitedLinks.h"
#include "WebPlatformExtras.h"
#include "LoaderStrategy.h"
#include "WebView.h"

#include <JavaScriptCore/DeferGCInlines.h>
#include <JavaScriptCore/JSCJSValueInlines.h>
#include <JavaScriptCore/HeapInlines.h>
#include <JavaScriptCore/HeapSnapshotBuilder.h>
#include <JavaScriptCore/JSLock.h>
#include <wtf/HashMap.h>
#include <wtf/Lock.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/ThreadSafeRefCounted.h>
#include <JavaScriptCore/MarkedVector.h>
#include <JavaScriptCore/Options.h>
#include <WebCore/ANGLEShimWasm.h>
#include <WebCore/MediaProducer.h>
#include <WebCore/Page.h>
#include <WebCore/Theme.h>
#include <WebCore/CommonVM.h>
#include <WebCore/Document.h>
#include <WebCore/FrameDestructionObserverInlines.h>
#include <WebCore/FrameLoader.h>
#include <WebCore/IDBTransaction.h>
#include <WebCore/MemoryCache.h>
#include <WebCore/MemoryRelease.h>
#include <WebCore/WasmPlatform.h>
#include <malloc.h>
#include <algorithm>
#include <wtf/HashSet.h>
#include <wtf/FileSystem.h>
#include <wtf/Language.h>
#include <wtf/text/MakeString.h>
#include <WebCore/DOMWrapperWorld.h>
#include <WebCore/JSDOMWindowBase.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/ScriptController.h>
#include <emscripten/emscripten.h>
#include <emscripten/heap.h>
#include <emscripten/stack.h>
#include <emscripten/threading.h>
#include <wtf/JSONValues.h>

using namespace BrowserLite;

// How long bl_storage_leave waits for transactions of IndexedDB, which a page can keep open
static constexpr Seconds maximumTransactionWait = 100_ms;

static String takeString(char* utf8)
{
    if (!utf8)
        return { };
    String string = String::fromUTF8(utf8);
    free(utf8);
    return string;
}

// A command for a view. While a dialog of its page group is open (#258) it
// runs only afterwards, in order, like in Chrome where the page's thread waits.
template<typename Function>
static void withView(int id, Function&& function)
{
    runOnEngineThread([id, function = std::forward<Function>(function)]() mutable {
        if (auto* view = WebView::fromID(id))
            view->runWhenNotBlocked(WTF::move(function));
    });
}

// A navigation of the host (address bar, new tab, back, forward, reload): the user waits for it.
// Like input, hidden views wait from the end of the running task on, not only once the command
// runs after a long pass of the engine (HiddenViews.h). A view the host has not created yet will
// be created visible. With a request (userNavigationRequested, on this thread) a running script
// of the page it leaves stops (UserNavigation.h) until the command runs.
template<typename Function>
static void withNavigation(int id, std::optional<uint64_t> request, Function&& function)
{
    runUrgentOnEngineThread([id] {
        auto* view = WebView::fromID(id);
        if (!view || view->isVisible())
            userWorksInVisibleView();
    });
    runOnEngineThread([id, request, function = std::forward<Function>(function)]() mutable {
        if (request)
            userNavigationTaken(*request);
        if (auto* view = WebView::fromID(id)) {
            // Also when it waited for a dialog and runs in a later step
            view->runWhenNotBlocked([function = WTF::move(function)](WebView& view) mutable {
                nameEngineStep("navigation");
                function(view);
            });
        }
    });
}

// Mouse moves the engine has not handled yet; newer ones join them and they reach the page as
// one move at the newest position (Blink sends one per frame), with all of them as its coalesced
// events. Each move hit tests the page, which lays it out first: while a page loads that took
// 300 ms and more, and a hovering mouse queued moves faster than they ran. Only on the host's
// main thread (the bl_* calls) and in the task that handles it.
struct PendingMove : ThreadSafeRefCounted<PendingMove> {
    PendingMove(Vector<WebView::MouseMove>&& moves, int modifiers)
        : moves(WTF::move(moves))
        , modifiers(modifiers)
    {
    }
    Vector<WebView::MouseMove> moves;
    int modifiers;
};
static Lock s_movesLock;
static HashMap<int, Ref<PendingMove>>& openMoves() WTF_REQUIRES_LOCK(s_movesLock)
{
    static NeverDestroyed<HashMap<int, Ref<PendingMove>>> moves;
    return moves;
}

// Other input of the view comes after the waiting move: later moves must not join it
static void closeMove(int id)
{
    Locker locker { s_movesLock };
    openMoves().remove(id);
}

// Input for a view: dropped while a dialog of its page group is open, like Chrome. Hidden views
// wait while the user works in a visible one (HiddenViews.h). Input that reaches a paused frame
// waits for its script (FramePause.h); points and reach: where a pointer input lands.
// `dropped` runs instead when there is no such view or a dialog blocks it.
template<typename Function, typename Dropped = void (*)()>
static void withInput(int id, Function&& function, UserInput input = UserInput::Other, Dropped&& dropped = [] { }, Vector<WebCore::DoublePoint>&& points = { }, PointerReach reach = PointerReach::Hover)
{
    closeMove(id);
    runUrgentOnEngineThread([id, input, function = std::forward<Function>(function), dropped = std::forward<Dropped>(dropped), points = WTF::move(points), reach]() mutable {
        auto* view = WebView::fromID(id);
        if (!view || view->isBlockedByDialog()) {
            dropped();
            return;
        }
        if (view->isVisible())
            userWorksInVisibleView(input);
        if (inputWaitsForPausedFrame(*view, points, reach)) {
            holdInputForPausedFrame(*view, WTF::move(function), WTF::move(dropped));
            return;
        }
        function(*view);
    });
}

// Input of a pointer at these points of the view
template<typename Function>
static void withPointerInput(int id, Vector<WebCore::DoublePoint>&& points, Function&& function, PointerReach reach = PointerReach::Hover)
{
    withInput(id, std::forward<Function>(function), UserInput::Other, [] { }, WTF::move(points), reach);
}

// The button a move drags or selects with (like MouseEvent.button, -1 = none)
static int dragButton(int buttons)
{
    return buttons & 1 ? 0 : buttons & 4 ? 1 : buttons & 2 ? 2 : -1;
}

// One move to the page for the host's moves, at the newest position with the movement of all
static void dispatchMove(WebView& view, std::span<const WebView::MouseMove> moves, int buttons, int modifiers)
{
    double movementX = 0;
    double movementY = 0;
    for (auto& move : moves) {
        movementX += move.movementX;
        movementY += move.movementY;
    }
    view.mouseEvent(2, dragButton(buttons), buttons, moves.back().x, moves.back().y, 0, modifiers, movementX, movementY, std::nullopt, moves);
}

static void moveMouse(int id, Vector<WebView::MouseMove>&& moves, int buttons, int modifiers)
{
    // With a button pressed every move counts (dragging, selecting, drag and drop fires dragover
    // per move): only hovering coalesces
    if (buttons) {
        WebCore::DoublePoint point { moves.last().x, moves.last().y };
        withPointerInput(id, { point }, [moves = WTF::move(moves), buttons, modifiers](WebView& view) { dispatchMove(view, moves, buttons, modifiers); });
        return;
    }
    Ref pending = adoptRef(*new PendingMove(WTF::move(moves), modifiers));
    {
        Locker locker { s_movesLock };
        if (auto it = openMoves().find(id); it != openMoves().end()) {
            it->value->moves.appendVector(pending->moves);
            it->value->modifiers = modifiers;
            return;
        }
        openMoves().set(id, pending.copyRef());
    }
    runUrgentOnEngineThread([id, pending = WTF::move(pending)] {
        {
            Locker locker { s_movesLock };
            // Still open: closed now, the next move queues anew
            if (auto it = openMoves().find(id); it != openMoves().end() && it->value.ptr() == pending.ptr())
                openMoves().remove(it);
        }
        auto* view = WebView::fromID(id);
        if (!view || view->isBlockedByDialog())
            return;
        auto& last = pending->moves.last();
        WebCore::DoublePoint point { last.x, last.y };
        if (inputWaitsForPausedFrame(*view, std::span { &point, 1 })) {
            holdInputForPausedFrame(*view, [pending](WebView& view) { dispatchMove(view, pending->moves, 0, pending->modifiers); }, [] { });
            return;
        }
        dispatchMove(*view, pending->moves, 0, pending->modifiers);
    });
}

extern "C" {

EMSCRIPTEN_KEEPALIVE void bl_create_view(int id, int width, int height, float deviceScaleFactor)
{
    runOnEngineThread([=] {
        WebView::open(id, { width, height }, deviceScaleFactor);
    });
}

EMSCRIPTEN_KEEPALIVE void bl_destroy_view(int id)
{
    runOnEngineThread([=] {
        WebView::close(id);
    });
}

EMSCRIPTEN_KEEPALIVE void bl_load_url(int id, char* url, int linkSource)
{
    String address = takeString(url);
    auto request = userNavigationRequested(id, address);
    withNavigation(id, request, [linkSource, address = WTF::move(address)](WebView& view) {
        debugLog("bl_load_url %s", address.utf8().data());
        view.loadURL(address, linkSource);
    });
}

// An address the user is about to open (typed in the address bar): connects to its origin ahead
EMSCRIPTEN_KEEPALIVE void bl_preconnect(char* url)
{
    runOnEngineThread([url = takeString(url)] {
        preconnect(URL { url });
    });
}

EMSCRIPTEN_KEEPALIVE void bl_load_html(int id, char* html, char* baseURL)
{
    withView(id, [html = takeString(html), baseURL = takeString(baseURL)](WebView& view) {
        view.loadHTML(html, baseURL);
    });
}

EMSCRIPTEN_KEEPALIVE void bl_restore_history(int id, char* data)
{
    withView(id, [data = takeString(data)](WebView& view) { view.restoreHistory(data); });
}

EMSCRIPTEN_KEEPALIVE void bl_go(int id, int offset)
{
    withNavigation(id, offset ? std::optional { userNavigationRequested(id, offset) } : std::nullopt, [offset](WebView& view) { view.go(offset); });
}
EMSCRIPTEN_KEEPALIVE void bl_reload(int id, int fromOrigin)
{
    withNavigation(id, std::nullopt, [fromOrigin](WebView& view) { view.reload(fromOrigin); });
}
EMSCRIPTEN_KEEPALIVE void bl_stop(int id) { withView(id, [](WebView& view) { view.stop(); }); }

// Close a view: first the page's beforeunload (with a prompt), the answer
// arrives as the event "try-close"
EMSCRIPTEN_KEEPALIVE void bl_try_close(int id)
{
    runOnEngineThread([id] {
        RefPtr view = WebView::fromID(id);
        RefPtr frame = view ? view->mainFrame() : nullptr;
        // A page waiting in a dialog closes without asking, like in Chrome
        bool close = !frame || view->isBlockedByDialog() || frame->loader().shouldClose();
        notifyHost(id, "try-close", close ? "{\"close\":true}"_s : "{\"close\":false}"_s);
    });
}

EMSCRIPTEN_KEEPALIVE void bl_resize(int id, int width, int height, float deviceScaleFactor)
{
    withView(id, [=](WebView& view) { view.resize({ width, height }, deviceScaleFactor); });
}

// From the host once per requestAnimationFrame when the engine wanted a frame
EMSCRIPTEN_KEEPALIVE void bl_frame(int id)
{
    // Wall clock: the host's and the engine thread's performance.now() differ
    double sent = emscripten_date_now();
    withView(id, [id, sent](WebView& view) {
        double waited = emscripten_date_now() - sent;
        if (waited > 50)
            debugLog("View %d: frame waited %.0f ms for the engine thread", id, waited);
        view.presentIfNeeded();
    });
}

// Comes from the worker that receives the canvases (bl__presenter_thread)
EMSCRIPTEN_KEEPALIVE void bl__canvas_attached(int id)
{
    workerCanvasArrived(id);
    withView(id, [](WebView& view) { view.canvasAttached(); });
}

// pthread of the engine thread: engine-pre.js finds its worker with it
EMSCRIPTEN_KEEPALIVE int bl__engine_thread()
{
    return static_cast<int>(reinterpret_cast<uintptr_t>(engineThread()));
}

// pthread whose worker receives the canvases of the views: the compositor
// thread, otherwise the engine thread
EMSCRIPTEN_KEEPALIVE int bl__presenter_thread()
{
    return static_cast<int>(reinterpret_cast<uintptr_t>(Compositor::presenterThread()));
}

EMSCRIPTEN_KEEPALIVE void bl_download_cancel(int id)
{
    runOnEngineThread([id] { cancelDownload(id); });
}

// Debugging: runs JS in the page (even if the page's CSP forbids javascript:
// URLs), the result is printed as text to the console. Only with BL_TEST_HOOKS=1.
EMSCRIPTEN_KEEPALIVE void bl_eval_script(int id, char* source)
{
    auto script = takeString(source);
    if (!engineConfig().testHooks)
        return;
    withView(id, [source = WTF::move(script), id](WebView& view) {
        RefPtr frame = view.mainFrame();
        if (!frame)
            return;
        auto result = frame->script().executeScriptIgnoringException(source, JSC::SourceTaintedOrigin::Untainted);
        String text = result ? result.toWTFString(frame->script().globalObject(WebCore::mainThreadNormalWorldSingleton())) : "(exception)"_s;
        RefPtr document = frame->document();
        printf("[eval %d] %s (painting allowed %d, render blocking %d, view transition %d)\n", id, text.utf8().data(),
            document && document->visualUpdatesAllowed(), document && document->isRenderBlocked(),
            document && document->renderingIsSuppressedForViewTransition());
    });
}

// The host copied the last frame, the pixel buffer may be painted again
EMSCRIPTEN_KEEPALIVE void bl_frame_presented(int id)
{
    withView(id, [](WebView& view) {
        view.framePresented();
        view.presentIfNeeded();
    });
}

// buttons: the pressed buttons after the event, like MouseEvent.buttons
EMSCRIPTEN_KEEPALIVE void bl_mouse(int id, int type, int button, int buttons, double x, double y, int clickCount, int modifiers)
{
    withPointerInput(id, { { x, y } }, [=](WebView& view) { view.mouseEvent(type, button, buttons, x, y, clickCount, modifiers); });
}

// Mouse move with movementX/Y (also with pointer lock). buttons: the pressed
// buttons like in bl_mouse, without one there is no dragging/selecting. moves: the
// host's moves it stands for, if several (engine/abi.json)
EMSCRIPTEN_KEEPALIVE void bl_mouse_move(int id, double x, double y, double movementX, double movementY, int buttons, int modifiers, char* moves)
{
    auto now = MonotonicTime::now();
    Vector<WebView::MouseMove> list;
    auto value = moves ? JSON::Value::parseJSON(takeString(moves)) : nullptr;
    if (auto array = value ? value->asArray() : nullptr) {
        for (auto& item : *array) {
            if (auto move = item->asObject()) {
                auto number = [&](ASCIILiteral name) { return move->getDouble(name).value_or(0); };
                list.append({ number("x"_s), number("y"_s), number("movementX"_s), number("movementY"_s), now - Seconds::fromMilliseconds(number("age"_s)) });
            }
        }
    }
    if (list.isEmpty())
        list.append({ x, y, movementX, movementY, now });
    moveMouse(id, WTF::move(list), buttons, modifiers);
}

// Dragging from the host over the page: phase 0 = over, 1 = left, 2 = dropped.
// data: JSON with text/HTML/URI list and file paths (WebView::hostDrag)
EMSCRIPTEN_KEEPALIVE void bl_drag(int id, int phase, double x, double y, int modifiers, char* data)
{
    withPointerInput(id, { { x, y } }, [=, json = takeString(data)](WebView& view) { view.hostDrag(phase, x, y, modifiers, json); });
}

EMSCRIPTEN_KEEPALIVE void bl_pointer_lock(int id, int locked)
{
#if ENABLE(POINTER_LOCK)
    withView(id, [=](WebView& view) { view.pointerLockResult(locked); });
#else
    UNUSED_PARAM(id);
    UNUSED_PARAM(locked);
#endif
}

EMSCRIPTEN_KEEPALIVE void bl_wheel(int id, double x, double y, double deltaX, double deltaY, double wheelDeltaX, double wheelDeltaY, int modifiers)
{
    // With the compositor thread: through it to the scrolling thread (ScrollingWasm.h),
    // so the page scrolls even when its JS blocks the engine thread
    if (Compositor::composites()) {
        // Pinch zoom the engine thread does not show yet: the wheel moves the
        // scaled view, the page only gets the event to observe (like a passive
        // wheel listener)
        RefPtr scene = CompositorScene::forView(id);
        if (scene && scene->scrollPinch({ static_cast<float>(deltaX), static_cast<float>(deltaY) })) {
            withPointerInput(id, { { x, y } }, [=](WebView& view) {
                view.dispatchWheelEvent(WebView::makeWheelEvent(id, x, y, deltaX, deltaY, wheelDeltaX, wheelDeltaY, modifiers), { WebCore::WheelEventProcessingSteps::NonBlockingDOMEventDispatch });
            });
            return;
        }
        Compositor::dispatch([=] {
            Scrolling::wheelEvent(id, WebView::makeWheelEvent(id, x, y, deltaX, deltaY, wheelDeltaX, wheelDeltaY, modifiers));
        });
        return;
    }
    withPointerInput(id, { { x, y } }, [=](WebView& view) { view.wheelEvent(x, y, deltaX, deltaY, wheelDeltaX, wheelDeltaY, modifiers); });
}

// A finger scrolls: a gesture without DOM wheel events (WebView::makeTouchScrollEvent, touchScroll)
EMSCRIPTEN_KEEPALIVE void bl_touch_scroll(int id, double x, double y, double deltaX, double deltaY, int phase)
{
    auto event = WebView::makeTouchScrollEvent(x, y, deltaX, deltaY, phase);
    if (Compositor::composites()) {
        // Pinch zoom the engine thread does not show yet: the finger moves the scaled view
        RefPtr scene = CompositorScene::forView(id);
        if ((phase == 1 || phase == 2) && scene && scene->scrollPinch({ static_cast<float>(deltaX), static_cast<float>(deltaY) }))
            return;
        Compositor::dispatch([=] { Scrolling::touchScroll(id, event); });
        return;
    }
    withPointerInput(id, { { x, y } }, [=](WebView& view) { view.touchScroll(event); });
}

// Ctrl + wheel (zoom) goes to the page first like in Chrome (maps, editors
// zoom themselves). Return 1: the page may call preventDefault, the answer
// arrives as "wheel-result". 0: only sent for observing (no blocking listener
// at that point or not cancelable), the host zooms right away, even when JS
// blocks the engine thread.
EMSCRIPTEN_KEEPALIVE int bl_zoom_wheel(int id, double x, double y, double deltaX, double deltaY, double wheelDeltaX, double wheelDeltaY, int modifiers, int cancelable)
{
    auto event = WebView::makeWheelEvent(id, x, y, deltaX, deltaY, wheelDeltaX, wheelDeltaY, modifiers);
    bool blocking = cancelable && Scrolling::mayCancelWheelEvent(id, event);
    runOnEngineThread([id, event, blocking] {
        if (auto* view = WebView::fromID(id))
            view->zoomWheelEvent(event, blocking);
    });
    return blocking;
}

// Every keydown gets its "key-result", also one a dialog drops (handled): the host holds later
// keys until then
EMSCRIPTEN_KEEPALIVE void bl_key(int id, int type, char* key, char* code, char* text, int keyCode, int repeat, int modifiers)
{
    // Each lambda its own strings: they end on the engine thread
    String keyString = takeString(key);
    String codeString = takeString(code);
    auto dropped = [id, type, modifiers, key = keyString.isolatedCopy(), code = codeString.isolatedCopy()] {
        if (!type)
            WebView::keyResult(id, true, key, code, modifiers);
    };
    withInput(id, [=, key = WTF::move(keyString), code = WTF::move(codeString), text = takeString(text)](WebView& view) {
        view.keyEvent(type, key, code, text, keyCode, repeat, modifiers);
    }, UserInput::Typing, WTF::move(dropped));
}

// Preview during text input (compositionupdate) and completion (compositionend)
EMSCRIPTEN_KEEPALIVE void bl_set_composition(int id, char* text, int selectionStart, int selectionEnd)
{
    withInput(id, [=, text = takeString(text)](WebView& view) { view.setComposition(text, std::max(selectionStart, 0), std::max(selectionEnd, 0)); }, UserInput::Typing);
}

EMSCRIPTEN_KEEPALIVE void bl_confirm_composition(int id, char* text)
{
    withInput(id, [text = takeString(text)](WebView& view) { view.confirmComposition(text); }, UserInput::Typing);
}

EMSCRIPTEN_KEEPALIVE void bl_insert_text(int id, char* text)
{
    withInput(id, [text = takeString(text)](WebView& view) { view.insertText(text); }, UserInput::Typing);
}

// paths: paths in the virtual file system, separated by newlines. Empty = cancelled.
EMSCRIPTEN_KEEPALIVE void bl_choose_files(int id, char* paths)
{
    withView(id, [paths = takeString(paths)](WebView& view) {
        view.chooseFiles(paths.split('\n'));
    });
}

// Answers of the choosers (Choosers.h): list item (0 = cancelled), color
// "#rrggbb", date/time as the value of the input field, datalist suggestion
// (null = closed without a choice). done = chooser closed
EMSCRIPTEN_KEEPALIVE void bl_popup_choose(int id, int list, int item)
{
    withView(id, [=](WebView&) { choosePopupItem(id, list, item); });
}

EMSCRIPTEN_KEEPALIVE void bl_color_chosen(int id, char* color, int done)
{
    withView(id, [id, color = takeString(color), done](WebView&) { chooseColor(id, color, done); });
}

EMSCRIPTEN_KEEPALIVE void bl_datetime_chosen(int id, char* value, int done)
{
    withView(id, [id, value = takeString(value), done](WebView&) { chooseDateTime(id, value, done); });
}

EMSCRIPTEN_KEEPALIVE void bl_datalist_choose(int id, char* value)
{
    withView(id, [id, value = takeString(value)](WebView&) { chooseDataListSuggestion(id, value); });
}

EMSCRIPTEN_KEEPALIVE void bl_focus_initial(int id, int forward)
{
    withInput(id, [=](WebView& view) { view.focusInitial(forward); });
}

EMSCRIPTEN_KEEPALIVE void bl_focus_next_field(int id)
{
    withInput(id, [](WebView& view) { focusNextField(view.page()); });
}

EMSCRIPTEN_KEEPALIVE void bl_blur_field(int id)
{
    withInput(id, [](WebView& view) { blurTextInput(view.page()); });
}

EMSCRIPTEN_KEEPALIVE void bl_show_focused_picker(int id)
{
    withInput(id, [id](WebView& view) { showPickerOfFocusedField(id, view.page(), FocusedPicker::Any); });
}

EMSCRIPTEN_KEEPALIVE void bl_set_zoom(int id, float factor)
{
    withView(id, [=](WebView& view) { view.setZoom(factor); });
}

// Pinch zoom (PinchZoom.h): phase 0 begin, 1 step (factor relative to the last
// one), 2 end, 3 cancel; x/y = focus point in the view (CSS pixels). With
// layers the compositor thread scales, even when the engine thread is
// blocked.
EMSCRIPTEN_KEEPALIVE void bl_pinch(int id, int phase, double factor, double x, double y)
{
    auto pinchPhase = static_cast<PinchPhase>(std::clamp(phase, 0, 3));
    WebCore::FloatPoint focus(x, y);
    if (RefPtr scene = Compositor::composites() ? CompositorScene::forView(id) : nullptr) {
        scene->pinch(pinchPhase, factor, focus);
        return;
    }
    withPointerInput(id, { { x, y } }, [=](WebView& view) { view.pinch(pinchPhase, factor, focus); });
}

// Find: again = find next with the same input (Enter / Shift+Enter)
EMSCRIPTEN_KEEPALIVE void bl_find(int id, char* text, int backwards, int again)
{
    withView(id, [text = takeString(text), backwards, again](WebView& view) { view.find(text, backwards, again); });
}

// Mute a view (speaker icon)
EMSCRIPTEN_KEEPALIVE void bl_set_muted(int id, int muted)
{
    withView(id, [muted](WebView& view) {
        view.page().setMuted(muted ? WebCore::MediaProducerMutedStateFlags { WebCore::MediaProducerMutedState::AudioIsMuted } : WebCore::MediaProducerMutedStateFlags { });
    });
}

// Print (Ctrl+P, menu): main frame as PDF
EMSCRIPTEN_KEEPALIVE void bl_print(int id)
{
    withView(id, [id](WebView& view) {
        if (RefPtr frame = view.mainFrame())
            printFrame(id, *frame);
    });
}

// Copy image of the context menu: always answered, also when the view is gone
EMSCRIPTEN_KEEPALIVE void bl_copy_image(int id, int requestId, double x, double y)
{
    runOnEngineThread([=] {
        auto* view = WebView::fromID(id);
        if (!view) {
            sendCopiedImage(requestId, { });
            return;
        }
        view->runWhenNotBlocked([=](WebView& view) { sendCopiedImage(requestId, view.copyImageAt(x, y).span()); });
    });
}

// Loop, Show controls, Picture in picture of the context menu: action "loop", "controls" or
// "picture-in-picture" for the media element at the point, on (enable) or off
EMSCRIPTEN_KEEPALIVE void bl_media_action(int id, double x, double y, char* action, int enable)
{
    withPointerInput(id, { { x, y } }, [=, name = takeString(action)](WebView& view) { view.mediaActionAt(x, y, name, enable); });
}

// A correction or Add to dictionary of the context menu for its misspelled word: action "replace"
// (the word becomes replacement) or "add"
EMSCRIPTEN_KEEPALIVE void bl_spelling_action(int id, char* action, char* word, char* replacement)
{
    withInput(id, [action = takeString(action), word = takeString(word), replacement = takeString(replacement)](WebView& view) {
        view.spellingAction(action, word, replacement);
    });
}

// Save image as, Save link as: events download-start and download-done like other downloads
EMSCRIPTEN_KEEPALIVE void bl_download(int id, char* url)
{
    withView(id, [url = takeString(url)](WebView& view) { view.download(url); });
}

// Save page as: download-start and download-done like other downloads
EMSCRIPTEN_KEEPALIVE void bl_save_page(int id)
{
    withView(id, [](WebView& view) { view.savePage(); });
}

EMSCRIPTEN_KEEPALIVE void bl_find_done(int id)
{
    withView(id, [](WebView& view) { view.stopFind(); });
}

EMSCRIPTEN_KEEPALIVE void bl_context_menu(int id, double x, double y)
{
    withPointerInput(id, { { x, y } }, [=](WebView& view) { view.contextMenu(x, y); });
}

// A selection handle of the host (event 'touch-selection'): handle 0 moves the start, 1 the end
// of the selection to the point; done 1 when the finger lifted (opens the menu of the selection)
EMSCRIPTEN_KEEPALIVE void bl_selection_handle(int id, int handle, double x, double y, int done)
{
    withPointerInput(id, { { x, y } }, [=](WebView& view) { view.selectionHandle(handle == 1, x, y, done); });
}

EMSCRIPTEN_KEEPALIVE void bl_command(int id, char* name)
{
    withInput(id, [name = takeString(name)](WebView& view) { view.executeCommand(name); });
}

// Video/audio: state of the host <video> (JSON), new frame, data for the service worker
EMSCRIPTEN_KEEPALIVE void bl_media_event(int playerId, char* json)
{
    runOnEngineThread([playerId, json = takeString(json)] {
        if (auto* player = MediaPlayerPrivateWasm::fromId(playerId))
            player->hostEvent(json);
    });
}

EMSCRIPTEN_KEEPALIVE void bl_media_frame(int playerId, uint8_t* pixels, int width, int height, int stop)
{
    runOnEngineThread([=] {
        if (auto* player = MediaPlayerPrivateWasm::fromId(playerId))
            player->hostFrame(pixels, width, height, stop);
        else
            free(pixels);
    });
}

// The frame the engine thread waits for (MediaPlayerPrivateWasm::readStoppedFrame)
EMSCRIPTEN_KEEPALIVE void bl_media_read(int request, uint8_t* pixels, int width, int height, int stop)
{
    MediaPlayerPrivateWasm::hostReadDone(request, pixels, width, height, stop);
}

// Overlay (#232): the host <video> showed a frame
EMSCRIPTEN_KEEPALIVE void bl_media_presented(int playerId, double mediaTime)
{
    runOnEngineThread([=] {
        if (auto* player = MediaPlayerPrivateWasm::fromId(playerId))
            player->hostFramePresented(mediaTime);
    });
}

EMSCRIPTEN_KEEPALIVE void bl_media_fetch(int playerId, int fetchId, double start, double end)
{
    runOnEngineThread([=] { startMediaFetch(playerId, fetchId, start, end); });
}

EMSCRIPTEN_KEEPALIVE void bl_media_fetch_cancel(int fetchId)
{
    runOnEngineThread([=] { cancelMediaFetch(fetchId); });
}

// The host browser left fullscreen (Esc) or could not enter it
EMSCRIPTEN_KEEPALIVE void bl_exit_fullscreen(int id)
{
    withView(id, [](WebView& view) { view.exitFullscreen(); });
}

EMSCRIPTEN_KEEPALIVE void bl_focus(int id, int focused)
{
    withView(id, [=](WebView& view) { view.setFocused(focused); });
}

// View visible (1) or hidden (0): in the background or the host tab is hidden. The user waits for
// a view that becomes visible: the command comes in between two tasks like input (urgent, in its
// order with the other commands), and hidden views wait for its first frame (HiddenViews.h).
EMSCRIPTEN_KEEPALIVE void bl_set_visible(int id, int visible)
{
    runUrgentOnEngineThread([=] {
        if (auto* view = WebView::fromID(id)) {
            view->runWhenNotBlocked([=](WebView& view) {
                bool shown = visible && !view.isVisible();
                view.setVisible(visible);
                if (shown)
                    visibleViewShown(view);
            });
        }
    });
}

// flags: 1 = dark color scheme (prefers-color-scheme), 2 = touch screen,
// 4 = mobile device (primary pointer coarse), 8 = reduced motion
// (prefers-reduced-motion), 16 = more contrast, 32 = less contrast (prefers-contrast),
// 64 = scrollbars only show while they are used, like the overlays of the host
EMSCRIPTEN_KEEPALIVE void bl_set_screen(int left, int top, int width, int height, int availableLeft, int availableTop, int availableWidth, int availableHeight, int flags)
{
    runOnEngineThread([=] {
        WebCore::WasmPlatform::ScreenInfo info;
        info.rect = WebCore::FloatRect(left, top, width, height);
        info.availableRect = WebCore::FloatRect(availableLeft, availableTop, availableWidth, availableHeight);
        info.prefersDarkMode = flags & 1;
        info.hasTouch = flags & 2;
        info.mobile = flags & 4;
        info.prefersReducedMotion = flags & 8;
        info.preferredContrast = flags & 16 ? WebCore::InterfaceContrastPreference::MoreContrast
            : flags & 32 ? WebCore::InterfaceContrastPreference::LessContrast
            : WebCore::InterfaceContrastPreference::NoPreference;
        Scrollbars::setHideWhenUnused(flags & 64);
        auto& old = WebCore::WasmPlatform::screenInfo();
        bool darkChanged = info.prefersDarkMode != old.prefersDarkMode;
        bool pointerChanged = info.hasTouch != old.hasTouch || info.mobile != old.mobile;
        bool accessibilityChanged = info.prefersReducedMotion != old.prefersReducedMotion || info.preferredContrast != old.preferredContrast;
        WebCore::WasmPlatform::setScreenInfo(info);
        if (darkChanged)
            WebView::forEach([&](WebView& view) { view.setDarkAppearance(info.prefersDarkMode); });
        if (accessibilityChanged)
            WebCore::Page::forEachPage([](WebCore::Page& page) { page.accessibilitySettingsDidChange(); });
        if (pointerChanged)
            WebCore::Page::updateStyleForAllPagesAfterGlobalChangeInEnvironment();
        screenOrientationMayHaveChanged();
    });
}

// The host window on the screen (ScreenGeometry.h): synchronous, like the host's own values
EMSCRIPTEN_KEEPALIVE void bl_set_window(int x, int y, int outerWidth, int outerHeight)
{
    ScreenGeometry::setWindow({ static_cast<float>(x), static_cast<float>(y), static_cast<float>(outerWidth), static_cast<float>(outerHeight) });
}

// The screen position of the view's top left corner, before the input it came with
EMSCRIPTEN_KEEPALIVE void bl_set_view_origin(int id, double x, double y)
{
    ScreenGeometry::setViewOrigin(id, { static_cast<float>(x), static_cast<float>(y) });
}

EMSCRIPTEN_KEEPALIVE void bl_touch(int id, int type, char* points, int modifiers, int tap)
{
    String json = takeString(points);
    auto pressed = WebView::pressedTouchPoints(json);
    withPointerInput(id, WTF::move(pressed), [type, json = WTF::move(json), modifiers, tap](WebView& view) { view.touchEvent(type, json, modifiers, tap); }, PointerReach::Touch);
}

// Permissions, geolocation, notifications (DeviceClients.cpp).
// answer and decision like PermissionDecision: 1 = granted, 2 = denied,
// 0 = no decision (request gone because the view closes: not remembered)
EMSCRIPTEN_KEEPALIVE void bl_permission_answer(int requestId, int answer)
{
    runOnEngineThread([=] { answerPermission(requestId, static_cast<PermissionDecision>(std::clamp(answer, 0, 2))); });
}

// HTTP authentication (HttpAuth.cpp): username null = cancelled
EMSCRIPTEN_KEEPALIVE void bl_auth_answer(int requestId, char* username, char* password)
{
    std::optional<std::pair<String, String>> answer;
    if (username)
        answer = std::pair { takeString(username), takeString(password) };
    else
        free(password);
    runOnEngineThread([requestId, answer = WTF::move(answer)]() mutable { HttpAuth::answer(requestId, WTF::move(answer)); });
}

EMSCRIPTEN_KEEPALIVE void bl_set_permission(char* kind, char* origin, int decision)
{
    runOnEngineThread([kind = takeString(kind), origin = takeString(origin), decision] {
        setStoredPermission(kind, origin, static_cast<PermissionDecision>(std::clamp(decision, 0, 2)));
    });
}

EMSCRIPTEN_KEEPALIVE void bl_geolocation_position(int id, double latitude, double longitude, double accuracy, double altitude, double altitudeAccuracy, double heading, double speed, double timestamp)
{
    runOnEngineThread([=] { geolocationPosition(id, latitude, longitude, accuracy, altitude, altitudeAccuracy, heading, speed, timestamp); });
}

EMSCRIPTEN_KEEPALIVE void bl_geolocation_error(int id, int code, char* message)
{
    runOnEngineThread([id, code, message = takeString(message)] { geolocationError(id, code, message); });
}

// Orientation/motion from the host browser (NaN = value missing)
EMSCRIPTEN_KEEPALIVE void bl_device_orientation(int id, double alpha, double beta, double gamma, int absolute)
{
    runOnEngineThread([=] { deviceOrientation(id, alpha, beta, gamma, absolute); });
}

EMSCRIPTEN_KEEPALIVE void bl_device_motion(int id, double x, double y, double z, double gravityX, double gravityY, double gravityZ, double rotationAlpha, double rotationBeta, double rotationGamma, double interval)
{
    runOnEngineThread([=] {
        double values[9] = { x, y, z, gravityX, gravityY, gravityZ, rotationAlpha, rotationBeta, rotationGamma };
        deviceMotion(id, values, interval);
    });
}

// The host's answer to a call of the host bridge (WebPlatformExtras.h)
EMSCRIPTEN_KEEPALIVE void bl_host_call_result(double identifier, int ok, char* result)
{
    runOnEngineThread([identifier = static_cast<uint64_t>(identifier), ok, result = takeString(result)] {
        hostCallFinished(identifier, ok, result);
    });
}

// Scripts and styles of the host's extensions (UserContent.h): [{extension,
// scripts, styles}] replaces all of them
EMSCRIPTEN_KEEPALIVE void bl_set_user_content(char* json)
{
    runOnEngineThread([json = takeString(json)] { setUserContent(json); });
}

// Addresses of the host's history, separated by newlines, count as visited for :visited
EMSCRIPTEN_KEEPALIVE void bl_add_visited_links(char* urls)
{
    runOnEngineThread([urls = takeString(urls)] { addVisitedLinks(urls); });
}

EMSCRIPTEN_KEEPALIVE void bl_clear_visited_links()
{
    runOnEngineThread([] { clearVisitedLinks(); });
}

// A message (JSON) of the host to the scripts of an extension in a view
EMSCRIPTEN_KEEPALIVE void bl_extension_message(int id, char* extension, char* json)
{
    withView(id, [extension = takeString(extension), json = takeString(json)](WebView& view) {
        sendExtensionMessage(view, extension, json);
    });
}

EMSCRIPTEN_KEEPALIVE void bl_notification_event(char* notificationID, int type)
{
    runOnEngineThread([notificationID = takeString(notificationID), type] { notificationEvent(notificationID, type); });
}

// Gamepads (Gamepad.cpp) and speech (Speech.cpp)
EMSCRIPTEN_KEEPALIVE void bl_gamepad(int index, char* json)
{
    runOnEngineThread([index, json = takeString(json)] { updateGamepad(index, json); });
}

EMSCRIPTEN_KEEPALIVE void bl_speech_voices(char* json)
{
    runOnEngineThread([json = takeString(json)] { setSpeechVoices(json); });
}

EMSCRIPTEN_KEEPALIVE void bl_speech_event(double id, int type, int charIndex, int charLength)
{
    runOnEngineThread([=] { speechEvent(static_cast<uint64_t>(id), type, charIndex, charLength); });
}

EMSCRIPTEN_KEEPALIVE void bl_speech_recognition_event(double id, int type, char* json)
{
    runOnEngineThread([id, type, json = takeString(json)] { speechRecognitionEvent(static_cast<uint64_t>(id), type, json); });
}

// User agent, empty = WebKitGTK's of the screen. Before the first view
EMSCRIPTEN_KEEPALIVE void bl_set_user_agent(char* userAgent)
{
    runOnEngineThread([userAgent = takeString(userAgent)] { WebCore::WasmPlatform::setUserAgent(userAgent); });
}

// Languages of the pages (navigator.languages, Accept-Language, Intl) as a
// comma list like "de-CH,de,en", empty = default (en-US)
EMSCRIPTEN_KEEPALIVE void bl_set_languages(char* languages)
{
    runOnEngineThread([languages = takeString(languages)] {
        Vector<String> list;
        for (auto& language : languages.split(',')) {
            auto trimmed = language.trim(isASCIIWhitespace<char16_t>);
            if (!trimmed.isEmpty())
                list.append(WTF::move(trimmed));
        }
        WTF::overrideUserPreferredLanguages(list);
        // The dictionary of the first language checks the spelling of text fields
        BrowserLite::Spelling::setLanguages(list);
        // Their ICU data loads in the background (tools/icu-data.mjs groups the files of a
        // locale): "de-CH" fetches de_CH and de
        for (auto& language : list) {
            String id = makeStringByReplacingAll(language, '-', '_');
            while (!id.isEmpty()) {
                BrowserLite::fetchLazyGroup(makeString("icu:"_s, id).utf8().data());
                size_t cut = id.reverseFind('_');
                id = cut == notFound ? String() : id.left(cut);
            }
        }
    });
}

// For all views (WebView::Preference): 1 = JavaScript off, 2 = images off,
// 4 = Global Privacy Control, 8 = Save-Data, 16 = spell checking off
EMSCRIPTEN_KEEPALIVE void bl_set_preferences(int flags)
{
    runOnEngineThread([flags] {
        WebView::setPreferences(OptionSet<WebView::Preference>::fromRaw(flags & 31));
    });
}

EMSCRIPTEN_KEEPALIVE void bl_set_accessibility(int enabled)
{
    runOnEngineThread([enabled] { AccessibilityTree::setEnabled(enabled); });
}

EMSCRIPTEN_KEEPALIVE void bl_accessibility_action(int id, double node, char* action, double x, double y)
{
    withInput(id, [node, action = takeString(action), x, y](WebView& view) {
        if (auto* tree = view.accessibilityTree())
            tree->perform(static_cast<uint64_t>(node), action, x, y);
    });
}

// navigator.onLine and the online/offline events: network of the host browser
// and connection of the transport
EMSCRIPTEN_KEEPALIVE void bl_set_online(int onLine)
{
    runOnEngineThread([onLine] { WebCore::WasmPlatform::setOnLine(onLine); });
}

EMSCRIPTEN_KEEPALIVE void bl_set_clipboard_text(char* text)
{
    runOnEngineThread([text = takeString(text)] {
        WebCore::WasmPlatform::ClipboardItems items;
        items.append({ "text/plain;charset=utf-8"_s, text });
        WebCore::WasmPlatform::setClipboardFromHost(WTF::move(items), { });
    });
}

// Paste from the host: {"text":..,"html":..,"files":[paths in the engine file system]}
EMSCRIPTEN_KEEPALIVE void bl_set_clipboard(char* data)
{
    runOnEngineThread([json = takeString(data)] { setClipboardFromHost(json); });
}

// Answer to 'clipboard-read' (HostClipboard.cpp): the host clipboard like bl_set_clipboard,
// null when the host gave none
EMSCRIPTEN_KEEPALIVE void bl_clipboard_read_answer(int requestId, char* data)
{
    runOnEngineThread([requestId, json = takeString(data)] { answerClipboardRead(requestId, json); });
}

// Writes a chunk of a host file (upload, drag and drop, paste) into the engine
// file system, offset 0 creates it. Only on the engine thread:
// engine/js/engine-pre.js reads the host files there itself in chunks.
// 1: written
EMSCRIPTEN_KEEPALIVE int bl__write_file(const char* path, const uint8_t* data, int length, double offset)
{
    ASSERT(isEngineThread());
    if (!offset) {
        String directory = String::fromUTF8(path);
        size_t slash = directory.reverseFind('/');
        if (slash != notFound && slash > 0)
            FileSystem::makeAllDirectories(directory.left(slash));
    }
    FILE* file = fopen(path, offset ? "r+b" : "wb");
    if (!file) {
        debugLog("bl__write_file: %s not writable", path);
        return 0;
    }
    bool ok = !fseeko(file, static_cast<off_t>(offset), SEEK_SET) && fwrite(data, 1, length, file) == static_cast<size_t>(length);
    return !fclose(file) && ok;
}

// Deletes a file or folder (with contents), e.g. the uploads of a closed view.
// On the engine thread after everything that came before.
EMSCRIPTEN_KEEPALIVE void bl_remove_path(char* path)
{
    runOnEngineThread([path = takeString(path)] {
        if (FileSystem::fileType(path) == FileSystem::FileType::Directory)
            FileSystem::deleteNonEmptyDirectory(path);
        else
            FileSystem::deleteFile(path);
    });
}

EMSCRIPTEN_KEEPALIVE void bl_clear_site_data(char* origin)
{
    runOnEngineThread([origin = takeString(origin)] {
        clearSiteData(URL { origin });
    });
}

// Writes databases from memory into the file system (MemoryVFS.cpp), on the
// storage thread (writing to OPFS), even while the engine thread is busy. The
// host waits at most waitMilliseconds for it (when the page is hidden).
EMSCRIPTEN_KEEPALIVE void bl_storage_flush(int waitMilliseconds)
{
    if (waitMilliseconds > 0)
        flushMemoryVFSAndWait(Seconds::fromMilliseconds(waitMilliseconds));
    else
        flushMemoryVFS();
}

// The engine is about to end (page left, browser destroyed): what the pages stored last. Nothing waits
// for the disk any more. Script changes to localStorage wait up to 100 ms for their transaction, so that
// comes first, and transactions of IndexedDB that are under way need some turns of their threads. Then
// the host keeps the commits that are not on disk yet for the next start (BL_LEFT_COMMITS). Only when
// it has no room for all of them the engine tries to write them within the call, in vain in Safari (#906).
EMSCRIPTEN_KEEPALIVE void bl_storage_leave(int waitMilliseconds)
{
    auto deadline = MonotonicTime::now() + Seconds::fromMilliseconds(waitMilliseconds);
    if (!stopWaitingForDisk(deadline))
        log("Storage: the lock of the commits was taken for %d ms when the page was left", waitMilliseconds);
    Ref wait = HostWait::create();
    runUrgentOnEngineThread([wait] {
        commitLocalStorage([wait] { wait->done(); });
    });
    if (!wait->waitUntil(deadline))
        log("Storage: the engine did not commit localStorage within %d ms when the page was left", waitMilliseconds);
    auto transactionsDeadline = std::min(deadline, MonotonicTime::now() + maximumTransactionWait);
    {
        QueuedCallsWhileWaiting takeCalls;
        while (WebCore::IDBTransaction::numberOfUnfinishedWrites && MonotonicTime::now() < transactionsDeadline)
            emscripten_thread_sleep(1);
    }
    if (unsigned unfinished = WebCore::IDBTransaction::numberOfUnfinishedWrites)
        log("Storage: the page is left with %u unfinished transactions of IndexedDB", unfinished);
    // At least a moment for its lock, also behind a busy engine thread
    bool kept = keepUnsavedCommits(keepLeftCommits, std::max(deadline, MonotonicTime::now() + maximumTransactionWait));
    if (!kept && !logCommitsAndWait(deadline - MonotonicTime::now()))
        log("Storage: the commits the host has no room for did not reach the disk");
}

// The host page goes into the background or away: the scroll positions didScrollMainFrame has
// not sent yet (up to a second) reach the host now, like Chrome sends the page state of a
// renderer before it goes. With waitMilliseconds > 0 the caller (the page's main thread) waits
// until the history events ran there, or the time is up while the engine thread is busy.
EMSCRIPTEN_KEEPALIVE void bl_sync_history(int waitMilliseconds)
{
    Ref wait = HostWait::create();
    runOnEngineThread([wait] {
        WebView::forEach([](WebView& view) { view.notifyHistoryIfChanged(); });
        wait->done();
    });
    if (waitMilliseconds > 0)
        wait->waitUntil(MonotonicTime::now() + Seconds::fromMilliseconds(waitMilliseconds));
}

// Allocated memory (malloc) for tests. mallinfo walks the whole heap (about
// 25 ms on CNN) and holds the malloc lock meanwhile.
EMSCRIPTEN_KEEPALIVE double bl_memory_used()
{
    return static_cast<double>(mallinfo().uordblks);
}

// Memory report 4 (tests): what in the JS heap keeps the documents without a frame alive. A GC
// debugging snapshot of JSC, from the JS wrapper of each such document back to a root: the path
// with class names and edge names, and the reason of the root (conservative scan, strong handle,
// ...)
static void printDetachedDocumentRetainers(JSC::VM& vm)
{
    Vector<std::pair<String, String>> targets; // cell address of the wrapper, URL
    for (auto& document : WebCore::Document::allDocuments()) {
        if (document->frame() || !document->wrapper())
            continue;
        targets.append({ makeString("0x"_s, hex(reinterpret_cast<uintptr_t>(document->wrapper()), Lowercase)), document->url().string().left(80) });
    }
    if (targets.isEmpty())
        return;
    JSC::HeapSnapshotBuilder builder(vm.ensureHeapProfiler(), JSC::HeapSnapshotBuilder::SnapshotType::GCDebuggingSnapshot);
    builder.buildSnapshot();
    auto json = builder.json();
    auto parsed = JSON::Value::parseJSON(json);
    RefPtr object = parsed ? parsed->asObject() : nullptr;
    if (!object) {
        printf("[memory]   retainers: no snapshot\n");
        return;
    }
    auto array = [&](ASCIILiteral name) { return object->getArray(name); };
    RefPtr nodes = array("nodes"_s);
    RefPtr edges = array("edges"_s);
    RefPtr roots = array("roots"_s);
    RefPtr labels = array("labels"_s);
    RefPtr classNames = array("nodeClassNames"_s);
    RefPtr edgeNames = array("edgeNames"_s);
    RefPtr edgeTypes = array("edgeTypes"_s);
    if (!nodes || !edges || !roots || !labels || !classNames || !edgeNames || !edgeTypes)
        return;
    auto integer = [](JSON::Array& list, size_t index) { return list.get(index)->asInteger().value_or(0); };
    auto string = [](JSON::Array& list, size_t index) { return index < list.length() ? list.get(index)->asString() : String(); };
    HashMap<int, size_t> nodeIndex; // id -> first field
    HashMap<String, int> cellToNode;
    for (size_t i = 0; i + 6 < nodes->length(); i += 7) {
        int id = integer(*nodes, i);
        nodeIndex.add(id + 1, i);
        cellToNode.add(string(*nodes, i + 5), id);
    }
    auto describe = [&](int id) {
        auto entry = nodeIndex.find(id + 1);
        if (entry == nodeIndex.end())
            return String("?"_s);
        auto i = entry->value;
        auto label = string(*labels, integer(*nodes, i + 4));
        auto name = string(*classNames, integer(*nodes, i + 2));
        return label.isEmpty() ? name : makeString(name, '[', label.left(40), ']');
    };
    HashMap<int, String> rootReason;
    HashMap<int, String> reachability; // why a root of WeakSets counts as reachable
    for (size_t i = 0; i + 2 < roots->length(); i += 3) {
        rootReason.add(integer(*roots, i) + 1, string(*labels, integer(*roots, i + 1)));
        if (int reason = integer(*roots, i + 2))
            reachability.add(integer(*roots, i) + 1, string(*labels, reason));
    }
    // Reverse edges: to -> (from, edge index)
    HashMap<int, Vector<std::pair<int, size_t>>> referrers;
    for (size_t i = 0; i + 3 < edges->length(); i += 4)
        referrers.ensure(integer(*edges, i + 1) + 1, [] { return Vector<std::pair<int, size_t>> { }; }).iterator->value.append({ integer(*edges, i), i });
    auto edgeLabel = [&](size_t i) {
        auto type = string(*edgeTypes, integer(*edges, i + 2));
        if (type == "Property"_s || type == "Variable"_s)
            return string(*edgeNames, integer(*edges, i + 3)).left(30);
        if (type == "Index"_s)
            return makeString('[', integer(*edges, i + 3), ']');
        return String("internal"_s);
    };
    for (auto& [cell, url] : targets) {
        auto start = cellToNode.find(cell);
        if (start == cellToNode.end()) {
            printf("[memory]   retainers of %s: wrapper not in the snapshot\n", url.utf8().data());
            continue;
        }
        // Breadth first towards a root. A root "WeakSets" is a wrapper kept for an opaque root
        // (its document or window) that something else marked: first look for another root.
        auto pathToRoot = [&](bool acceptWeakSets) -> String {
            HashMap<int, std::pair<int, size_t>> cameFrom; // node -> (node it keeps alive, edge)
            Deque<int> queue;
            queue.append(start->value);
            cameFrom.add(start->value + 1, std::pair<int, size_t> { -1, 0 });
            int found = -1;
            while (!queue.isEmpty() && cameFrom.size() < 2000000) {
                int node = queue.takeFirst();
                if (auto reason = rootReason.find(node + 1); reason != rootReason.end() && (acceptWeakSets || reason->value != "WeakSets"_s)) {
                    found = node;
                    break;
                }
                auto it = referrers.find(node + 1);
                if (it == referrers.end())
                    continue;
                for (auto& [from, edge] : it->value) {
                    if (cameFrom.add(from + 1, std::pair<int, size_t> { node, edge }).isNewEntry)
                        queue.append(from);
                }
            }
            if (found < 0)
                return { };
            StringBuilder path;
            path.append("root ("_s, rootReason.get(found + 1), ") "_s);
            for (int node = found, steps = 0; node >= 0 && steps < 14; ++steps) {
                auto [next, edge] = cameFrom.get(node + 1);
                path.append(describe(node));
                if (next < 0)
                    break;
                path.append(" -"_s, edgeLabel(edge), "-> "_s);
                node = next;
            }
            return path.toString();
        };
        auto path = pathToRoot(false);
        if (path.isNull())
            path = pathToRoot(true);
        if (path.isNull())
            path = "no path to a root"_s;
        printf("[memory]   retainers of %s: %s\n", url.utf8().data(), path.utf8().data());

        // Every root that reaches the document, by class and reason: the one that keeps it is
        // mostly a rare kind among thousands of its connected nodes
        HashMap<String, unsigned> kinds;
        HashSet<int> seen;
        Deque<int> queue;
        queue.append(start->value);
        seen.add(start->value + 1);
        while (!queue.isEmpty() && seen.size() < 2000000) {
            int node = queue.takeFirst();
            if (auto reason = rootReason.find(node + 1); reason != rootReason.end()) {
                auto entry = nodeIndex.find(node + 1);
                auto name = entry == nodeIndex.end() ? String("?"_s) : string(*classNames, integer(*nodes, entry->value + 2));
                auto why = reachability.get(node + 1);
                kinds.add(makeString(name, " ("_s, reason->value, why.isEmpty() ? ""_s : ": "_s, why, ')'), 0).iterator->value++;
            }
            auto it = referrers.find(node + 1);
            if (it == referrers.end())
                continue;
            for (auto& [from, edge] : it->value) {
                if (seen.add(from + 1).isNewEntry)
                    queue.append(from);
            }
        }
        auto sorted = copyToVector(kinds);
        std::ranges::sort(sorted, [](auto& a, auto& b) { return a.value < b.value; });
        StringBuilder list;
        for (size_t i = 0; i < sorted.size() && i < 12; ++i)
            list.append(i ? ", "_s : ""_s, sorted[i].key, " x"_s, sorted[i].value);
        printf("[memory]   roots that reach %s (rarest first): %s\n", url.utf8().data(), list.toString().utf8().data());
    }
}

// What the conservative scan sees above this function (the GC's own frames are below): the words
// of the C stack that may point into the heap, by their distance from the stack's base, to match
// with the cell the verifier names "from scan of ConservativeScan roots"; and the
// MarkedArgumentBuffers on the heap, which also count as conservative roots
static void printConservativeRoots(JSC::VM& vm)
{
    auto base = emscripten_stack_get_base();
    auto top = emscripten_stack_get_current() & ~uintptr_t { 3 };
    auto heapEnd = emscripten_get_heap_size();
    printf("[memory]   C stack %u bytes\n", static_cast<unsigned>(base - top));
    StringBuilder line;
    unsigned count = 0;
    for (auto address = top; address < base; address += 4) {
        auto value = *reinterpret_cast<uint32_t*>(address);
        if (value < 0x100000 || value >= heapEnd)
            continue;
        line.append(' ', base - address, ":"_s, hex(value, Lowercase));
        if (++count % 16)
            continue;
        printf("[memory]   C stack words%s\n", line.toString().utf8().data());
        line.clear();
    }
    if (!line.isEmpty())
        printf("[memory]   C stack words%s\n", line.toString().utf8().data());
    size_t lists = 0;
    size_t values = 0;
    for (auto* list : vm.heap.markListSet()) {
        ++lists;
        values += list->size();
    }
    printf("[memory]   mark lists %zu with %zu values\n", lists, values);
}

// Who marks the documents without a frame: the snapshot has no edge for an opaque root (a
// wrapper that adds its document while marking keeps all wrappers of that document). One more
// full GC with JSC's verifier, which remembers for each cell and opaque root what marked or added
// it; its chain from the document's wrapper ends at a real root.
static void printDetachedDocumentMarkers(JSC::VM& vm)
{
    Vector<std::pair<JSC::JSCell*, String>> targets;
    for (auto& document : WebCore::Document::allDocuments()) {
        if (!document->frame() && document->wrapper())
            targets.append({ document->wrapper(), document->url().string().left(80) });
    }
    if (targets.isEmpty())
        return;
    JSC::Options::verifyGC() = true;
    JSC::Options::verboseVerifyGC() = true;
    vm.heap.setKeepVerifierSlotVisitor();
    clearStackBelow();
    vm.heap.collectNow(JSC::Sync, JSC::CollectionScope::Full);
    for (auto& [cell, url] : targets) {
        printf("[memory]   marking of %s:\n", url.utf8().data());
        fflush(stdout);
        vm.heap.dumpVerifierMarkerData(cell);
        WTF::dataFile().flush();
        printf("[memory]   marking end\n");
    }
    vm.heap.clearVerifierSlotVisitor();
    JSC::Options::verifyGC() = false;
    JSC::Options::verboseVerifyGC() = false;
    printConservativeRoots(vm);
}

static void printMemoryReport(int full)
{
    auto& vm = WebCore::commonVM();
    JSC::JSLockHolder lock(vm);
    // 3, 4: first release everything releasable like under memory pressure
    if (full >= 3)
        WebCore::releaseMemory(WTF::Critical::Yes, WTF::Synchronous::Yes);
    if (full) {
        clearStackBelow();
        vm.heap.collectNow(JSC::Sync, JSC::CollectionScope::Full);
    }
    struct mallinfo info = mallinfo();
    auto& cache = WebCore::MemoryCache::singleton();
    unsigned codeBlocks = 0;
    vm.heap.forEachCodeBlock([&](JSC::CodeBlock*) { ++codeBlocks; });
    printf("[memory] malloc used %zu MB, free %zu MB, JS heap %zu MB (capacity %zu MB), documents %u, cache %u KB, code blocks %u\n",
        static_cast<size_t>(info.uordblks) >> 20, static_cast<size_t>(info.fordblks) >> 20,
        vm.heap.size() >> 20, vm.heap.capacity() >> 20, WebCore::Document::allDocumentsMap().size(), cache.size() >> 10, codeBlocks);
    auto statistics = cache.getStatistics();
    printf("[memory]   cache images %d (%d KB, decoded %d KB), scripts %d KB, CSS %d KB, fonts %d KB\n",
        statistics.images.count, statistics.images.size >> 10, statistics.images.decodedSize >> 10,
        statistics.scripts.size >> 10, statistics.cssStyleSheets.size >> 10, statistics.fonts.size >> 10);
    if (full > 1) {
        // Live documents: references, frame, URL
        for (auto& document : WebCore::Document::allDocuments()) {
            // What keeps a detached one: nodes (JS wrappers or C++), its JS wrapper
            printf("[memory]   doc refs=%u nodes=%u frame=%d wrapper=%d %s\n", document->refCount(), document->referencingNodeCount(),
                document->frame() ? 1 : 0, document->wrapper() ? 1 : 0, document->url().string().left(100).utf8().data());
        }
    }
    if (full == 4) {
        printDetachedDocumentRetainers(vm);
        printDetachedDocumentMarkers(vm);
    }
    Compositor::printMemoryReport();
}

// Engine memory in the console (tests and debugging). Only with BL_TEST_HOOKS=1.
// full: run a full GC first.
EMSCRIPTEN_KEEPALIVE void bl_memory_report(int full)
{
    if (!engineConfig().testHooks)
        return;
    // At top level, so the GC runs before the report and the heap snapshot has a GC to record
    runOnEngineThread([full] {
        runAtTopLevel([full] { printMemoryReport(full); });
    });
}

// Why a thread crashed, for the host (Module.blCrashReason): the worker of the
// thread writes its error with the stack there (engine/js/engine-pre.js), in
// static memory because malloc may be locked by the crashed thread
struct CrashReason {
    uint32_t capacity { sizeof(text) };
    char text[4092] { };
};
static CrashReason s_crashReason;

EMSCRIPTEN_KEEPALIVE CrashReason* bl__crash_reason()
{
    return &s_crashReason;
}

// For tests, only with BL_TEST_HOOKS=1: a real crash on the engine thread.
// kind 0 = abort(), 1 = WASM trap
EMSCRIPTEN_KEEPALIVE void bl_crash_for_testing(int kind)
{
    runOnEngineThread([kind] {
        if (!engineConfig().testHooks)
            return;
        log("Crash for tests: %s", kind ? "trap" : "abort");
        if (kind)
            __builtin_trap();
        abort();
    });
}

#if ENABLE(WEBGL)
// For tests, only with BL_TEST_HOOKS=1: lose the host WebGL contexts the WebGL
// canvases of the pages draw on (ANGLEShimWasm.cpp)
EMSCRIPTEN_KEEPALIVE void bl_webgl_lose_context_for_testing()
{
    runOnEngineThread([] {
        if (engineConfig().testHooks)
            WebCore::angleShimLoseHostContextsForTesting();
    });
}
#endif
} // extern "C"
