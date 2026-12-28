// WebCore clients of the engine. The pattern for FrameLoaderClient (which
// Empty methods silently break a real browser) comes from
// github.com/theogbob/WebkitWasm (BSD-2-Clause, Copyright (c) 2026 theogbob)
// and the WebKit2 WebLocalFrameLoaderClient.

#include "config.h"
#include "Clients.h"

#include "EditorClient.h"
#include "Printing.h"
#include "BackForwardList.h"
#include "Choosers.h"
#include "DeviceClients.h"

#include "Engine.h"
#include "EngineConfig.h"
#include "ErrorPage.h"
#include "HiddenViews.h"
#include "Host.h"
#include "LoaderStrategy.h"
#include "ScreenGeometry.h"
#include "Scrollbars.h"
#include "ServiceWorkerWasm.h"
#include "Spelling.h"
#include "UserContent.h"
#include "UserNavigation.h"
#include "ViewSource.h"
#include "WebPlatformExtras.h"
#include "WebView.h"
#include "WorkerGraphics.h"
#include "wasm/WasmBridge.h"

#include <JavaScriptCore/ConsoleTypes.h>
#include <WebCore/AXNotifications.h>
#include <WebCore/PlatformMouseEvent.h>
#include <WebCore/ScrollingCoordinator.h>
#include <WebCore/BackForwardController.h>
#include <WebCore/Chrome.h>
#include <WebCore/Cursor.h>
#include <WebCore/DataTransfer.h>
#include <WebCore/DragItem.h>
#include <WebCore/Pasteboard.h>
#include <WebCore/WasmPlatform.h>
#include <WebCore/WorkerClient.h>
#include <WebCore/ContainerNodeInlines.h>
#include <WebCore/DocumentInlines.h>
#include <WebCore/DocumentLoader.h>
#include <WebCore/DocumentPage.h>
#include <WebCore/DocumentView.h>
#include <WebCore/FileChooser.h>
#include <WebCore/HistoryController.h>
#include <WebCore/HistoryItem.h>
#include <WebCore/HitTestResult.h>
#include <WebCore/FrameDestructionObserverInlines.h>
#include <WebCore/FrameInlines.h>
#include <WebCore/FrameLoadRequest.h>
#include <WebCore/FrameLoader.h>
#include <WebCore/FrameTree.h>
#include <WebCore/FrameTreeSyncData.h>
#include <WebCore/HTMLFrameOwnerElement.h>
#include <WebCore/LocalFrame.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/LocalFrameView.h>
#include <WebCore/DOMWrapperWorld.h>
#include <WebCore/JSDOMGlobalObject.h>
#include <WebCore/MIMETypeRegistry.h>
#include <WebCore/ScriptController.h>
#include <WebCore/SecurityOrigin.h>
#include <WebCore/NavigationAction.h>
#include <WebCore/NodeInlines.h>
#include <WebCore/EventNames.h>
#include <WebCore/LocalDOMWindow.h>
#include <WebCore/PolicyChecker.h>
#include <WebCore/MediaProducer.h>
#include <WebCore/Page.h>
#include <WebCore/PointerLockController.h>
#include <WebCore/ProgressTracker.h>
#include <WebCore/ResourceError.h>
#include <WebCore/ResourceRequest.h>
#include <WebCore/ResourceResponse.h>
#include <WebCore/SandboxFlags.h>
#include <WebCore/Settings.h>
#include <WebCore/SharedBuffer.h>
#include <WebCore/StringWithDirection.h>
#include <WebCore/SubresourceLoader.h>
#include <WebCore/UserAgent.h>
#include <WebCore/UserGestureIndicator.h>
#include <WebCore/WindowFeatures.h>
#include <emscripten/emscripten.h>
#include <emscripten/proxying.h>
#include <emscripten/threading.h>
#if ENABLE(FULLSCREEN_API)
#include <WebCore/DocumentFullscreen.h>
#include <WebCore/Element.h>
#include <WebCore/StorageNamespaceProvider.h>
#endif
#include <wtf/MainThread.h>
#include <wtf/RunLoop.h>
#include <wtf/text/MakeString.h>
#include <memory>
#include <wtf/HashMap.h>
#include <wtf/NeverDestroyed.h>

extern "C" void bl_dialog_answer(int id, int accepted, char* text);

namespace BrowserLite {

using namespace WebCore;

// ---------------------------------------------------------------- ChromeClient

ChromeClient::ChromeClient(WebView& view)
    : m_view(view)
{
}

// The host's window, at least as big as the view (window.screenX/Y, outerWidth/Height)
FloatRect ChromeClient::windowRect() const
{
    return ScreenGeometry::window(m_view->size());
}

FloatRect ChromeClient::pageRect() const
{
    return FloatRect { { }, m_view->size() };
}

IntPoint ChromeClient::screenToRootView(const IntPoint& point) const
{
    return flooredIntPoint(ScreenGeometry::fromScreen(m_view->id(), point));
}

IntPoint ChromeClient::rootViewToScreen(const IntPoint& point) const
{
    return flooredIntPoint(ScreenGeometry::toScreen(m_view->id(), point));
}

IntRect ChromeClient::rootViewToScreen(const IntRect& rect) const
{
    return { rootViewToScreen(rect.location()), rect.size() };
}

void ChromeClient::invalidateRootView(const IntRect& rect)
{
    m_view->addDamage(rect);
}

void ChromeClient::invalidateContentsAndRootView(const IntRect& rect)
{
    m_view->addDamage(rect);
}

void ChromeClient::invalidateContentsForSlowScroll(const IntRect& rect)
{
    debugLog("Slow scroll (repaint) %dx%d", rect.width(), rect.height());
    m_view->addDamage(rect);
}

void ChromeClient::scroll(const IntSize& delta, const IntRect& rectToScroll, const IntRect& clipRect)
{
    debugLog("Fast scroll (move) %d,%d", delta.width(), delta.height());
    m_view->scrollDamage(delta, rectToScroll, clipRect);
}

void ChromeClient::contentsSizeChanged(LocalFrame&, const IntSize&) const
{
}

static ASCIILiteral cssCursorName(Cursor::Type type)
{
    switch (type) {
    case Cursor::Type::Pointer: return "default"_s;
    case Cursor::Type::Cross: return "crosshair"_s;
    case Cursor::Type::Hand: return "pointer"_s;
    case Cursor::Type::IBeam: return "text"_s;
    case Cursor::Type::Wait: return "wait"_s;
    case Cursor::Type::Help: return "help"_s;
    case Cursor::Type::EastResize: return "e-resize"_s;
    case Cursor::Type::NorthResize: return "n-resize"_s;
    case Cursor::Type::NorthEastResize: return "ne-resize"_s;
    case Cursor::Type::NorthWestResize: return "nw-resize"_s;
    case Cursor::Type::SouthResize: return "s-resize"_s;
    case Cursor::Type::SouthEastResize: return "se-resize"_s;
    case Cursor::Type::SouthWestResize: return "sw-resize"_s;
    case Cursor::Type::WestResize: return "w-resize"_s;
    case Cursor::Type::NorthSouthResize: return "ns-resize"_s;
    case Cursor::Type::EastWestResize: return "ew-resize"_s;
    case Cursor::Type::NorthEastSouthWestResize: return "nesw-resize"_s;
    case Cursor::Type::NorthWestSouthEastResize: return "nwse-resize"_s;
    case Cursor::Type::ColumnResize: return "col-resize"_s;
    case Cursor::Type::RowResize: return "row-resize"_s;
    case Cursor::Type::Move: return "move"_s;
    case Cursor::Type::VerticalText: return "vertical-text"_s;
    case Cursor::Type::Cell: return "cell"_s;
    case Cursor::Type::ContextMenu: return "context-menu"_s;
    case Cursor::Type::Alias: return "alias"_s;
    case Cursor::Type::Progress: return "progress"_s;
    case Cursor::Type::NoDrop: return "no-drop"_s;
    case Cursor::Type::Copy: return "copy"_s;
    case Cursor::Type::None: return "none"_s;
    case Cursor::Type::NotAllowed: return "not-allowed"_s;
    case Cursor::Type::ZoomIn: return "zoom-in"_s;
    case Cursor::Type::ZoomOut: return "zoom-out"_s;
    case Cursor::Type::Grab: return "grab"_s;
    case Cursor::Type::Grabbing: return "grabbing"_s;
    default: return "default"_s;
    }
}

void ChromeClient::setCursor(const Cursor& cursor)
{
    m_view->didChangeCursor(String { cssCursorName(cursor.type()) });
}

bool ChromeClient::hoverSupportedByPrimaryPointingDevice() const
{
    return !WasmPlatform::screenInfo().mobile;
}

bool ChromeClient::hoverSupportedByAnyAvailablePointingDevice() const
{
    return !WasmPlatform::screenInfo().mobile;
}

std::optional<PointerCharacteristics> ChromeClient::pointerCharacteristicsOfPrimaryPointingDevice() const
{
    return WasmPlatform::screenInfo().mobile ? PointerCharacteristics::Coarse : PointerCharacteristics::Fine;
}

OptionSet<PointerCharacteristics> ChromeClient::pointerCharacteristicsOfAllAvailablePointingDevices() const
{
    auto& screen = WasmPlatform::screenInfo();
    if (screen.mobile)
        return PointerCharacteristics::Coarse;
    if (screen.hasTouch)
        return { PointerCharacteristics::Fine, PointerCharacteristics::Coarse };
    return PointerCharacteristics::Fine;
}

void ChromeClient::addMessageToConsole(JSC::MessageSource, JSC::MessageLevel level, const String& message, unsigned lineNumber, unsigned, const String& sourceID)
{
    m_view->didReceiveConsoleMessage(static_cast<int>(level), message, sourceID, lineNumber);
}

// Dialogs (#258): Module.engineDialog(dialogId, viewId, type, origin, message,
// default) shows the dialog on the main thread, the host answers later with
// bl_dialog_answer. type: alert (0), confirm (1), prompt (2), beforeunload when
// leaving (3) or reloading (4), resubmitting a form (5). origin is the origin of
// the asking frame (like "<host> says" in Chrome). Until the answer of a page
// dialog the asking script waits in a nested event loop of the engine thread
// (runNestedEventLoop): WebCore defers the dialog's page group
// (Chrome::runJavaScriptAlert and the others), its views hold back input and
// commands (WebView::blockForDialog), all other views go on. Questions of the
// engine itself (resubmitting) stop no script: the answer goes to a function,
// meanwhile only the view holds back input and commands.
namespace {
struct DialogRequest {
    int id;
    int viewId;
    int type;
    CString origin;
    CString message;
    CString defaultValue;
};

struct OpenDialog {
    int viewId;
    bool answered { false };
    bool accepted { false };
    String text;
};

struct HostQuestion {
    WeakPtr<WebView> view;
    int viewId { 0 };
    CompletionHandler<void(bool)> answer;
};
}

// Open dialogs and questions by id (engine thread)
static HashMap<int, OpenDialog*>& openDialogs()
{
    static NeverDestroyed<HashMap<int, OpenDialog*>> dialogs;
    return dialogs;
}

static HashMap<int, HostQuestion>& hostQuestions()
{
    static NeverDestroyed<HashMap<int, HostQuestion>> questions;
    return questions;
}

static void showDialogOnMainThread(void* argument)
{
    std::unique_ptr<DialogRequest> request { static_cast<DialogRequest*>(argument) };
    int shown = EM_ASM_INT({
        if (!Module.engineDialog)
            return 0;
        try {
            Module.engineDialog($0, $1, $2, UTF8ToString($3), UTF8ToString($4), UTF8ToString($5));
            return 1;
        } catch (error) {
            console.error(error);
            return 0;
        }
    }, request->id, request->viewId, request->type, request->origin.data(), request->message.data(), request->defaultValue.data());
    if (!shown)
        bl_dialog_answer(request->id, 0, nullptr);
}

static void answerQuestion(int id, bool accepted)
{
    auto question = hostQuestions().take(id);
    if (!question.answer)
        return;
    if (RefPtr view = question.view.get())
        view->unblockAfterDialog();
    question.answer(accepted);
}

void dismissDialogs(int viewId)
{
    for (auto* dialog : openDialogs().values()) {
        if (dialog->viewId == viewId)
            dialog->answered = true;
    }
    Vector<int> questions;
    for (auto& [id, question] : hostQuestions()) {
        if (question.viewId == viewId)
            questions.append(id);
    }
    for (int id : questions)
        answerQuestion(id, false);
}

static int nextDialogID()
{
    static int nextID = 1;
    return nextID++;
}

// To the host on the main thread; false when that is not possible
static bool showDialog(int id, WebView& view, LocalFrame& frame, int type, const String& message, const String& defaultValue)
{
    RefPtr document = frame.document();
    auto* request = new DialogRequest { id, view.id(), type, (document ? document->securityOrigin().toString() : String { }).utf8(), message.utf8(), defaultValue.utf8() };
    if (emscripten_proxy_async(emscripten_proxy_get_system_queue(), emscripten_main_runtime_thread_id(), showDialogOnMainThread, request))
        return true;
    delete request;
    return false;
}

// Asks the host without waiting; answer gets true when the user accepted.
// Returns the id for withdrawQuestion, 0 when answered at once (with false).
static int askHost(WebView& view, LocalFrame& frame, int type, CompletionHandler<void(bool)>&& answer)
{
    int id = nextDialogID();
    if (!view.isOpen() || !showDialog(id, view, frame, type, { }, { })) {
        answer(false);
        return 0;
    }
    view.blockForDialog();
    hostQuestions().add(id, HostQuestion { WeakPtr { view }, view.id(), WTF::move(answer) });
    return id;
}

// The engine no longer needs the answer: the host closes the question
static void withdrawQuestion(int id)
{
    auto entry = hostQuestions().find(id);
    if (entry == hostQuestions().end())
        return;
    notifyHost(entry->value.viewId, "dialog-cancel", makeString("{\"id\":"_s, id, '}'));
    answerQuestion(id, false);
}

void waitHoldingPageGroup(Page& page, const Function<bool()>& done, const Function<bool()>& onlyUrgent)
{
    // Views of the page group (popups with their opener) share script with
    // the waiting one. They stay alive until it is done, also when closed.
    Vector<Ref<WebView>> views;
    auto& group = page.group();
    WebView::forEach([&](WebView& other) {
        if (&other.page().group() == &group)
            views.append(other);
    });
    for (auto& blocked : views)
        blocked->blockForDialog();
    runNestedEventLoop(done, onlyUrgent);
    for (auto& blocked : views) {
        blocked->unblockAfterDialog();
        // Closed meanwhile: torn down in a later task, not under the waiting script
        if (!blocked->isOpen())
            runOnEngineThread([closed = WTF::move(blocked)] { closeChoosers(closed->id()); });
    }
}

// Returns whether the user accepted; text gets the answer of a prompt
static bool runDialog(WebView& view, LocalFrame& frame, int type, const String& message, const String& defaultValue, String* text = nullptr)
{
    // Closed during an earlier dialog of the same script
    if (!view.isOpen())
        return false;
    int id = nextDialogID();
    OpenDialog dialog { view.id() };
    openDialogs().add(id, &dialog);
    if (!showDialog(id, view, frame, type, message, defaultValue))
        dialog.answered = true;
    waitHoldingPageGroup(view.page(), [&] { return dialog.answered; });
    openDialogs().remove(id);
    if (text && dialog.accepted)
        *text = WTF::move(dialog.text);
    return dialog.accepted;
}

void ChromeClient::print(LocalFrame& frame, const StringWithDirection&)
{
    // window.print(): build a PDF, the host shows the print dialog
    BrowserLite::printFrame(m_view->id(), frame);
}

void ChromeClient::isPlayingMediaDidChange(MediaProducerMediaStateFlags state)
{
    bool audible = state.contains(MediaProducerMediaState::IsPlayingAudio);
    if (audible != m_audible) {
        m_audible = audible;
        m_view->setAudible(audible);
        notifyHost(m_view->id(), "media-state", audible ? "{\"audio\":true}"_s : "{\"audio\":false}"_s);
    }
    // Camera, microphone or screen in use: red dot on the view
    bool capturing = state.containsAny({ MediaProducerMediaState::HasActiveAudioCaptureDevice, MediaProducerMediaState::HasActiveVideoCaptureDevice,
        MediaProducerMediaState::HasActiveScreenCaptureDevice, MediaProducerMediaState::HasActiveWindowCaptureDevice });
    if (capturing != m_capturing) {
        m_capturing = capturing;
        notifyHost(m_view->id(), "capture-state", capturing ? "{\"active\":true}"_s : "{\"active\":false}"_s);
    }
}

void ChromeClient::runJavaScriptAlert(LocalFrame& frame, const String& message)
{
    runDialog(m_view.get(), frame, 0, message, { });
}

bool ChromeClient::runJavaScriptConfirm(LocalFrame& frame, const String& message)
{
    return runDialog(m_view.get(), frame, 1, message, { });
}

bool ChromeClient::runJavaScriptPrompt(LocalFrame& frame, const String& message, const String& defaultValue, String& result)
{
    return runDialog(m_view.get(), frame, 2, message, defaultValue, &result);
}

// beforeunload (navigation, reload, closing the view through bl_try_close):
// like Chrome without the page's text. The host asks "leave" (3) or "reload"
// (4), 1 means continue. WebCore only asks after a user action.
bool ChromeClient::runBeforeUnloadConfirmPanel(String&&, LocalFrame& frame)
{
    RefPtr mainFrame = dynamicDowncast<LocalFrame>(frame.mainFrame());
    bool reload = mainFrame && mainFrame->loader().policyDocumentLoader() && isReload(mainFrame->loader().policyChecker().loadType());
    return runDialog(m_view.get(), frame, reload ? 4 : 3, { }, { });
}

// Only in the next step: when reported, the listener is not yet added or
// removed, and pages from the back/forward cache report nothing
void ChromeClient::reportBeforeUnload(WebView& view)
{
    runOnEngineThread([weakView = WeakPtr { view }] {
        RefPtr view = weakView.get();
        if (!view)
            return;
        RefPtr frame = view->mainFrame();
        RefPtr window = frame && frame->document() ? frame->document()->window() : nullptr;
        bool listener = window && window->hasEventListeners(eventNames().beforeunloadEvent);
        notifyHost(view->id(), "beforeunload", listener ? "{\"listener\":true}"_s : "{\"listener\":false}"_s);
    });
}

void ChromeClient::focus()
{
    notifyHost(m_view->id(), "focus");
}

// New view for window.open / target=_blank. Like WebChromeClient in
// WebKitLegacy: opener (except noopener), name and sandbox of the window.
// The popup blocker is here, not in WebCore (javaScriptCanOpenWindowsAutomatically,
// WebView.cpp), so that the host learns of a blocked popup. Like Chrome it needs a
// user gesture or the window's transient activation (5 s after a click, used up by
// the popup in LocalDOMWindow::createWindow), unless the top site has the permission
// 'popups'. A gesture alone reaches timers only for 1 s (UserGestureToken).
RefPtr<Page> ChromeClient::createWindow(LocalFrame& frame, const String& openedMainFrameName, const WindowFeatures& features, const NavigationAction& action)
{
    RefPtr document = frame.document();
    RefPtr window = document ? document->window() : nullptr;
    if (!UserGestureIndicator::processingUserGesture() && !(window && window->hasTransientActivation())) {
        auto top = document ? document->topOrigin().toString() : String();
        if (storedPermission("popups"_s, top) != PermissionDecision::Granted) {
            notifyHost(m_view->id(), "popup-blocked", makeString("{\"url\":\""_s, jsonEscape(action.url().string()), "\",\"origin\":\""_s, jsonEscape(top), "\"}"_s));
            return nullptr;
        }
    }
    auto& popup = WebView::openFromEngine(m_view->id(), m_view->size(), m_view->deviceScaleFactor());
    Ref mainFrame = popup.page().mainFrame();
    if (!features.wantsNoOpener()) {
        mainFrame->setOpenerForWebKitLegacy(&frame);
        // Opener and popup share script: one page group, a dialog defers both (#258)
        auto& opener = m_view->page();
        if (opener.groupName().isEmpty())
            opener.setGroupName(makeString("view-"_s, m_view->id()));
        popup.page().setGroupName(opener.groupName());
        opener.storageNamespaceProvider().cloneSessionStorageNamespaceForPage(opener, popup.page());
    }
    auto sandboxFlags = frame.effectiveSandboxFlags();
    if (!sandboxFlags.contains(SandboxFlag::PropagatesToAuxiliaryBrowsingContexts))
        sandboxFlags = { };
    mainFrame->updateSandboxFlags(sandboxFlags, Frame::NotifyUIProcess::No);
    mainFrame->tree().setSpecifiedName(AtomString { openedMainFrameName });
    return &popup.page();
}

void ChromeClient::runOpenPanel(LocalFrame&, FileChooser& chooser)
{
    m_view->openFileChooser(chooser);
}

// Tab past the last element: focus back to the host
void ChromeClient::takeFocus(FocusDirection direction)
{
    notifyHost(m_view->id(), "take-focus", makeString("{\"forward\":"_s, direction == FocusDirection::Backward ? "false"_s : "true"_s, '}'));
}

// The on-screen keyboard of the host follows the focus (a button takes it from a text field).
// Like Chrome the text a field already has is checked for spelling once it has the focus: after
// the focus change, which may come in the middle of a script, with the selection in the field.
void ChromeClient::focusedElementChanged(Element* element, LocalFrame* frame, FocusOptions, BroadcastFocusedElement)
{
    if (auto* client = frame ? frame->editor().client() : nullptr)
        static_cast<EditorClient*>(client)->updateTextInput(*frame);
    if (element && frame && Spelling::isEnabled()) {
        callOnMainThread([document = Ref { element->document() }] {
            Spelling::checkFocusedEditable(document);
        });
    }
}

RefPtr<PopupMenu> ChromeClient::createPopupMenu(PopupMenuClient& client) const
{
    return BrowserLite::createPopupMenu(m_view.get(), client);
}

RefPtr<SearchPopupMenu> ChromeClient::createSearchPopupMenu(PopupMenuClient&) const
{
    return BrowserLite::createSearchPopupMenu(m_view.get());
}

RefPtr<ColorChooser> ChromeClient::createColorChooser(ColorChooserClient& client, const Color& color)
{
    return BrowserLite::createColorChooser(m_view.get(), client, color);
}

RefPtr<DateTimeChooser> ChromeClient::createDateTimeChooser(DateTimeChooserClient& client)
{
    return BrowserLite::createDateTimeChooser(m_view.get(), client);
}

RefPtr<DataListSuggestionPicker> ChromeClient::createDataListSuggestionPicker(DataListSuggestionsClient& client)
{
    return BrowserLite::createDataListSuggestionPicker(m_view.get(), client);
}

#if ENABLE(POINTER_LOCK)
void ChromeClient::requestPointerLock(CompletionHandler<void(PointerLockRequestResult)>&& completionHandler)
{
    m_view->requestPointerLock(WTF::move(completionHandler));
}

void ChromeClient::requestPointerUnlock(CompletionHandler<void(bool)>&& completionHandler)
{
    m_view->requestPointerUnlock();
    completionHandler(true);
}
#endif

// Link address at the bottom left and tooltips (title attribute) like in Chrome. A finger does
// not hover: like Chrome on Android the host gets neither for the mouse events of a tap, also not
// for WebCore's fake mouse moves at the tap point after a scroll, until the mouse moves again.
void ChromeClient::mouseDidMoveOverElement(const HitTestResult& result, OptionSet<PlatformEventModifier>, const String& pointerToolTip, TextDirection)
{
    String pointerLink = result.absoluteLinkURL().string();
    m_view->setHoveredLink(pointerLink);
    bool touch = m_view->pointerIsTouch();
    String link = touch ? emptyString() : pointerLink;
    String toolTip = touch ? emptyString() : pointerToolTip;
    if (link == m_hoveredLink && toolTip == m_toolTip)
        return;
    m_hoveredLink = link;
    m_toolTip = toolTip;
    notifyHost(m_view->id(), "hover", makeString("{\"link\":\""_s, jsonEscape(link), "\",\"tooltip\":\""_s, jsonEscape(toolTip), "\"}"_s));
}

void ChromeClient::closeWindow()
{
    notifyHost(m_view->id(), "close");
}

void ChromeClient::triggerRenderingUpdate()
{
    m_view->scheduleRenderingUpdate();
}

void ChromeClient::postAccessibilityNotification(AccessibilityObject& object, AXNotification notification)
{
    auto* tree = m_view->accessibilityTree();
    if (!tree)
        return;
    if (notification == AXNotification::ScrolledToAnchor)
        tree->scrolledTo(object);
    else
        tree->changed();
}

GraphicsLayerFactory* ChromeClient::graphicsLayerFactory() const
{
    return m_view->graphicsLayerFactory();
}

RefPtr<ScrollingCoordinator> ChromeClient::createScrollingCoordinator(Page& page) const
{
    return m_view->createScrollingCoordinator(page);
}

void ChromeClient::ensureScrollbarsController(Page&, ScrollableArea& area, bool update) const
{
    if (!update)
        Scrollbars::install(area);
}

std::unique_ptr<WorkerClient> ChromeClient::createWorkerClient(SerialFunctionDispatcher&)
{
    return createWorkerGraphics();
}

void ChromeClient::attachRootGraphicsLayer(LocalFrame&, GraphicsLayer* layer)
{
    m_view->attachRootGraphicsLayer(layer);
}

void ChromeClient::attachViewOverlayGraphicsLayer(GraphicsLayer* layer)
{
    m_view->attachViewOverlayGraphicsLayer(layer);
}

bool ChromeClient::scheduleRenderingUpdate()
{
    // We have no DisplayRefreshMonitor. The next frame of the host
    // (requestAnimationFrame) runs the rendering update.
    m_view->scheduleRenderingUpdate();
    return true;
}

#if ENABLE(FULLSCREEN_API)
// Fullscreen (element.requestFullscreen()): switch the WebCore state right
// away, the host makes the view big in the host browser. The new size then
// arrives as usual through bl_resize.
void ChromeClient::enterFullScreenForElement(Element& element, HTMLMediaElementEnums::VideoFullscreenMode mode, CompletionHandler<void(ExceptionOr<void>)>&& willEnterFullscreen, CompletionHandler<bool(bool)>&& didEnterFullscreen)
{
    auto result = protect(protect(element.document())->fullscreen())->willEnterFullscreen(element, mode);
    bool failed = result.hasException();
    willEnterFullscreen(WTF::move(result));
    if (failed) {
        didEnterFullscreen(false);
        return;
    }
    notifyHost(m_view->id(), "fullscreen", "{\"on\":true}"_s);
    didEnterFullscreen(true);
}

void ChromeClient::exitFullScreenForElement(Element* element, CompletionHandler<void()>&& completionHandler)
{
    if (element)
        protect(protect(element->document())->fullscreen())->willExitFullscreen();
    notifyHost(m_view->id(), "fullscreen", "{\"on\":false}"_s);
    completionHandler();
}
#endif

// ------------------------------------------------------------ FrameLoaderClient

FrameLoaderClient::FrameLoaderClient(FrameLoader& frameLoader, WebView& view)
    : EmptyFrameLoaderClient(frameLoader)
    , m_frameLoader(frameLoader)
    , m_view(view)
{
}

// The frame owns a normal, empty document for navigation and history. Only the
// viewer gets the bytes, never the HTML parser, even on a malformed PDF.
struct PDFFrame {
    int viewId { 0 };
    int id { 0 };
    IntRect bounds;
    IntRect clip;
};

static auto& pdfFrames()
{
    static NeverDestroyed<HashMap<const FrameLoaderClient*, PDFFrame>> frames;
    return frames.get();
}

bool FrameLoaderClient::canCachePage() const
{
    RefPtr document = m_frameLoader->frame().document();
    return (!engineConfig().pdfViewer || !pdfFrames().contains(this)) && (!document || !scriptStoppedForUserNavigation(*document));
}

// One process like WebKitLegacy: the entry always starts at the main frame,
// even when an iframe navigates (WebKit2 assembles the tree in the UI process)
RefPtr<HistoryItem> FrameLoaderClient::createHistoryItemTree(bool clipAtTarget, BackForwardItemIdentifier itemID) const
{
    Ref frame = m_frameLoader->frame();
    Ref rootFrame = frame->rootFrame();
    return rootFrame->loader().history().createItemTree(frame, clipAtTarget, itemID);
}

// New window object: create WebAssembly (JSC cannot do it itself, see
// wasm/WasmBridge.h), then the page extensions with their host bridges and, in
// an error page, its retry button (ErrorPage.cpp). In the world of an
// extension its bridge (UserContent.h).
void FrameLoaderClient::dispatchDidClearWindowObjectInWorld(DOMWrapperWorld& world)
{
    Ref frame = m_frameLoader->frame();
    if (!world.isNormal()) {
        installExtensionBridge(frame, world, m_view->id());
        return;
    }
    if (auto* globalObject = frame->script().globalObject(world)) {
        installWebAssembly(*globalObject);
        installPageExtensions(*globalObject, m_view->id());
        ErrorPage::installRetry(frame, *globalObject);
    }
}

bool FrameLoaderClient::isMainFrame() const
{
    return m_frameLoader->frame().isMainFrame();
}

// Addresses the engine loads itself (view-source: in ViewSource.cpp), and
// filesystem:, which in the host browser would be the host's storage.
// Everything else (mailto:, tel:, zoommtg:, ...) can only be passed on to the
// system by the host browser.
static bool isExternalURL(const URL& url)
{
    return url.isValid() && !(url.protocolIsInHTTPFamily() || url.protocolIsFile() || url.protocolIsAbout() || url.protocolIsData()
        || url.protocolIsBlob() || url.protocolIsJavaScript() || url.protocolIs("view-source"_s) || url.protocolIs("filesystem"_s));
}

// Like Chrome only after a click or from the address bar, otherwise silently
// dropped. A sandboxed iframe needs allow-popups,
// allow-top-navigation(-to-custom-protocols) or a click with
// allow-top-navigation-by-user-activation (HTML "hand-off to external
// software", like frameSandboxAllowsOpeningExternalCustomProtocols in WebKit2).
static void openExternalURL(int viewId, LocalFrame& frame, SandboxFlags sandboxFlags, const NavigationAction& action, const URL& url)
{
    bool userGesture = action.processingUserGesture();
    if (!userGesture && !action.isRequestFromClientOrUserInput())
        return;
    if (!frame.isMainFrame() && sandboxFlags.containsAll({ SandboxFlag::Popups, SandboxFlag::TopNavigation, SandboxFlag::TopNavigationToCustomProtocols })
        && (sandboxFlags.contains(SandboxFlag::TopNavigationByUserActivation) || !userGesture)) {
        if (RefPtr document = frame.document())
            document->addConsoleMessage(MessageSource::Security, MessageLevel::Error, "Ignoring request to open an external URL from a sandboxed iframe"_s);
        return;
    }
    notifyHost(viewId, "external-url", makeString("{\"url\":\""_s, jsonEscape(url.string()), "\"}"_s));
}

// Like Chrome a view-source: page opens only in the main frame from the
// address bar or the host, and comes back with its history entry or a reload.
// A page cannot navigate there itself, not even with a redirect.
static bool mayShowSource(LocalFrame& frame, const NavigationAction& action, const URL& url, const ResourceResponse& redirectResponse)
{
    if (frame.isMainFrame() && redirectResponse.isNull()
        && (action.isRequestFromClientOrUserInput() || action.type() == NavigationType::BackForward || action.type() == NavigationType::Reload))
        return true;
    if (RefPtr document = frame.document())
        document->addConsoleMessage(MessageSource::Security, MessageLevel::Error, makeString("Not allowed to load view-source: address '"_s, url.string(), "'"_s));
    return false;
}

// Ctrl/Cmd+click, middle click or Shift+click on a link, also one with
// target=_blank: the page stays and the host opens the link, like Chrome's
// DispositionFromClick a tab in the background, with Shift in the foreground,
// Shift alone a new window. A click by a script without a user gesture
// navigates as usual (or meets the popup blocker).
static bool openTabForModifiedClick(int viewId, const NavigationAction& action, const URL& url)
{
    if (action.type() != NavigationType::LinkClicked || !url.protocolIsInHTTPFamily() || !action.processingUserGesture())
        return false;
    auto& mouse = action.mouseEventData();
    if (!mouse)
        return false;
    bool tab = mouse->ctrlKey || mouse->metaKey || mouse->button == MouseButton::Middle;
    if (!tab && !mouse->shiftKey)
        return false;
    auto disposition = !tab ? "window"_s : mouse->shiftKey ? "foreground"_s : "background"_s;
    notifyHost(viewId, "open-tab", makeString("{\"url\":\""_s, jsonEscape(url.string()), "\",\"disposition\":\""_s, disposition, "\"}"_s));
    return true;
}

void FrameLoaderClient::dispatchDecidePolicyForNavigationAction(const NavigationAction& action, const ResourceRequest& request, const ResourceResponse& redirectResponse, FormState*, const String&, std::optional<NavigationIdentifier>, std::optional<HitTestResult>&&, bool, NavigationUpgradeToHTTPSBehavior, SandboxFlags sandboxFlags, PolicyDecisionMode, FramePolicyFunction&& function)
{
    if (isExternalURL(request.url())) {
        openExternalURL(m_view->id(), m_frameLoader->frame(), sandboxFlags, action, request.url());
        function(PolicyAction::Ignore);
        return;
    }
    if (isViewSourceURL(request.url()) && !mayShowSource(m_frameLoader->frame(), action, request.url(), redirectResponse)) {
        function(PolicyAction::Ignore);
        return;
    }
    // <a download>: download right away without loading the address as a page
    // first (WebCore checks sandbox, then calls startDownload)
    if (!action.downloadAttribute().isNull()) {
        function(PolicyAction::Download);
        return;
    }
    // A form sent again (reload, or back/forward to a form result that is not
    // in a cache): like Chrome and Safari the user confirms first, otherwise
    // the page stays. Redirects of the confirmed request do not ask again.
    if (action.type() == NavigationType::FormResubmitted && redirectResponse.isNull()) {
        withdrawQuestion(std::exchange(m_resubmitQuestion, 0));
        m_resubmitQuestion = askHost(m_view.get(), m_frameLoader->frame(), 5, [function = WTF::move(function)](bool resend) mutable {
            function(resend ? PolicyAction::Use : PolicyAction::Ignore);
        });
        return;
    }
    if (openTabForModifiedClick(m_view->id(), action, request.url())) {
        function(PolicyAction::Ignore);
        return;
    }
    function(PolicyAction::Use);
}

// A new load or stop ends the open question, like WebKit's
// WebFrame::invalidatePolicyListeners (the check ends with Ignore)
void FrameLoaderClient::cancelPolicyCheck()
{
    withdrawQuestion(std::exchange(m_resubmitQuestion, 0));
}

void FrameLoaderClient::dispatchDecidePolicyForResponse(const ResourceResponse& response, const ResourceRequest&, const String&, FramePolicyFunction&& function)
{
    if (isMainFrame())
        m_view->resumeLeavingPage();
    // Download (Content-Disposition: attachment, unknown type): WebCore checks
    // sandbox and data:, then convertMainResourceLoadToDownload
    bool download = response.isAttachment() || !canShowMIMEType(response.mimeType());
    function(download ? PolicyAction::Download : PolicyAction::Use);
}

void FrameLoaderClient::startDownload(const ResourceRequest& request, const String& suggestedName, FromDownloadAttribute)
{
    BrowserLite::startDownload(m_view->id(), request, suggestedName);
}

// The running load becomes the download, so a one-time link or a form POST
// goes to the server once. Without one a request of its own; the URL of the
// response is already the target after all redirects.
void FrameLoaderClient::convertMainResourceLoadToDownload(DocumentLoader* documentLoader, const ResourceRequest& request, const ResourceResponse& response)
{
    if (RefPtr loader = documentLoader ? documentLoader->mainResourceLoader() : nullptr; loader && BrowserLite::continueAsDownload(m_view->id(), *loader, response))
        return;
    auto downloadRequest = request;
    downloadRequest.setURL(URL { response.url() });
    BrowserLite::startDownload(m_view->id(), downloadRequest, { });
}

// target=_blank and links with a new window (window.open goes through the same
// ChromeClient::createWindow). Like WebFrameLoaderClient in WebKitLegacy.
LocalFrame* FrameLoaderClient::dispatchCreatePage(const NavigationAction& action, NewFrameOpenerPolicy openerPolicy, const String& openedMainFrameName)
{
    Ref opener = m_frameLoader->frame();
    RefPtr page = opener->page();
    if (!page)
        return nullptr;
    WindowFeatures features;
    features.noopener = openerPolicy == NewFrameOpenerPolicy::Suppress;
    RefPtr newPage = page->chrome().createWindow(opener, openedMainFrameName, features, action);
    if (!newPage)
        return nullptr;
    return dynamicDowncast<LocalFrame>(newPage->mainFrame());
}

void FrameLoaderClient::dispatchDecidePolicyForNewWindowAction(const NavigationAction& action, const ResourceRequest& request, FormState*, const String&, std::optional<HitTestResult>&&, FramePolicyFunction&& function)
{
    // mailto: with target=_blank: no empty view
    if (isExternalURL(request.url())) {
        Ref frame = m_frameLoader->frame();
        openExternalURL(m_view->id(), frame, frame->effectiveSandboxFlags(), action, request.url());
        function(PolicyAction::Ignore);
        return;
    }
    if (isViewSourceURL(request.url()) && !mayShowSource(m_frameLoader->frame(), action, request.url(), { })) {
        function(PolicyAction::Ignore);
        return;
    }
    if (openTabForModifiedClick(m_view->id(), action, request.url())) {
        function(PolicyAction::Ignore);
        return;
    }
    // New windows (target=_blank, window.open) become new views, see ChromeClient::createWindow
    function(PolicyAction::Use);
}

bool FrameLoaderClient::canShowMIMEType(const String& mimeType) const
{
    if (MIMETypeRegistry::isPDFMIMEType(mimeType))
        return engineConfig().pdfViewer;
    return MIMETypeRegistry::canShowMIMEType(mimeType);
}

// Like WebLocalFrameLoaderClient in WebKit2, without plugins: None shows the
// fallback content of the <object>
ObjectContentType FrameLoaderClient::objectContentType(const URL& url, const String& mimeTypeIn)
{
    String mimeType = mimeTypeIn.convertToASCIILowercase();
    if (mimeType.isEmpty()) {
        auto path = url.path();
        auto dot = path.reverseFind('.');
        if (dot != notFound)
            mimeType = MIMETypeRegistry::mimeTypeForExtension(path.substring(dot + 1));
        if (mimeType.isEmpty())
            return ObjectContentType::Frame;
    }
    if (MIMETypeRegistry::isSupportedImageMIMEType(mimeType))
        return ObjectContentType::Image;
    if (canShowMIMEType(mimeType))
        return ObjectContentType::Frame;
    return ObjectContentType::None;
}

void FrameLoaderClient::updatePDFs(WebView& view)
{
    if (!engineConfig().pdfViewer)
        return;
    for (auto& [client, pdf] : pdfFrames()) {
        if (pdf.viewId != view.id() || client->isMainFrame())
            continue;
        Ref frame = client->m_frameLoader->frame();
        RefPtr widget = frame->view();
        IntRect bounds;
        IntRect clip;
        if (widget && widget->isVisible() && frame->ownerElement() && frame->ownerElement()->renderer()) {
            bounds = widget->convertToRootView(IntRect { { }, widget->size() });
            clip = intersection(bounds, widget->windowClipRect());
        }
        if (pdf.bounds == bounds && pdf.clip == clip)
            continue;
        pdf.bounds = bounds;
        pdf.clip = clip;
        notifyHost(pdf.viewId, "pdf-layout", makeString("{\"id\":"_s, pdf.id,
            ",\"bounds\":["_s, bounds.x(), ',', bounds.y(), ',', bounds.width(), ',', bounds.height(),
            "],\"clip\":["_s, clip.x(), ',', clip.y(), ',', clip.width(), ',', clip.height(), "]}"_s));
    }
}

void FrameLoaderClient::closePDF()
{
    if (!engineConfig().pdfViewer)
        return;
    if (auto pdf = pdfFrames().take(this); pdf.id)
        notifyHost(pdf.viewId, "pdf-close", makeString("{\"id\":"_s, pdf.id, '}'));
}

FrameLoaderClient::~FrameLoaderClient()
{
    closePDF();
}

void FrameLoaderClient::detachedFromParent2()
{
    closePDF();
}

void FrameLoaderClient::startPDF(DocumentLoader& loader)
{
    if (m_frameLoader->documentLoader() != &loader || pdfFrames().contains(this))
        return;
    static int nextID = 1;
    int id = nextID++;
    pdfFrames().add(this, PDFFrame { m_view->id(), id, { }, { } });
    auto& response = loader.response();
    notifyHost(m_view->id(), "pdf-open", makeString("{\"id\":"_s, id,
        ",\"main\":"_s, isMainFrame() ? "true"_s : "false"_s,
        ",\"url\":\""_s, response.url().protocolIsData() ? String { "data:"_s } : jsonEscape(response.url().string()),
        "\",\"filename\":\""_s, jsonEscape(response.suggestedFilename()), "\"}"_s));
    m_view->scheduleRenderingUpdate();
}

void FrameLoaderClient::committedLoad(DocumentLoader* loader, const SharedBuffer& data)
{
    if (!engineConfig().pdfViewer || !MIMETypeRegistry::isPDFMIMEType(loader->response().mimeType())) {
        loader->commitData(data);
        return;
    }
    if (!pdfFrames().contains(this)) {
        loader->commitData(SharedBuffer::create());
        startPDF(*loader);
    }
    if (auto pdf = pdfFrames().get(this); pdf.id && m_frameLoader->documentLoader() == loader)
        sendPDFData(pdf.viewId, pdf.id, data.span());
}

void FrameLoaderClient::finishedLoading(DocumentLoader* loader)
{
    if (!engineConfig().pdfViewer || !MIMETypeRegistry::isPDFMIMEType(loader->response().mimeType()))
        return;
    startPDF(*loader);
    if (auto pdf = pdfFrames().get(this); pdf.id)
        notifyHost(pdf.viewId, "pdf-end", makeString("{\"id\":"_s, pdf.id, '}'));
}

// Like WebKitGTK (WebPage::userAgent): while site specific quirks are on, a site of WebKit's user
// agent quirks gets its own user agent (UserAgentQuirks.cpp), every other one the standard one
String FrameLoaderClient::userAgent(const URL& url) const
{
    if (!url.isNull() && m_frameLoader->frame().settings().needsSiteSpecificQuirks()) {
        if (auto userAgent = standardUserAgentForURL(url); !userAgent.isNull())
            return userAgent;
    }
    return standardUserAgent();
}

RefPtr<LocalFrame> FrameLoaderClient::createFrame(const AtomString& name, HTMLFrameOwnerElement& ownerElement)
{
    RefPtr ownerFrame = ownerElement.document().frame();
    if (!ownerFrame)
        return nullptr;
    RefPtr page = ownerFrame->page();
    if (!page)
        return nullptr;

    auto sandboxFlags = ownerElement.sandboxFlags();
    sandboxFlags.add(ownerFrame->effectiveSandboxFlags());
    auto referrerPolicy = ownerElement.referrerPolicy();
    if (RefPtr topDocument = page->localTopDocument(); referrerPolicy == ReferrerPolicy::EmptyString && topDocument)
        referrerPolicy = topDocument->referrerPolicy();

    WeakPtr view { m_view.get() };
    auto subframe = LocalFrame::createSubframe(*page, [view](auto&, auto& frameLoader) -> UniqueRef<LocalFrameLoaderClient> {
        return makeUniqueRefWithoutRefCountedCheck<FrameLoaderClient>(frameLoader, *view);
    }, generateFrameIdentifier(), sandboxFlags, referrerPolicy, ownerElement, FrameTreeSyncData::create());
    subframe->tree().setSpecifiedName(name);
    subframe->init();

    // init() may run script that removes the frame right away
    if (!subframe->page())
        return nullptr;
    return subframe;
}

void FrameLoaderClient::transitionToCommittedForNewPage(InitializingIframe)
{
    closePDF();
    // Like WebKit2: a new FrameView for every new page
    Ref frame = m_frameLoader->frame();
    RefPtr oldView = frame->view();
    IntSize size = oldView ? oldView->size() : IntSize { };
    if (frame->isMainFrame()) {
        size = m_view->size();
        // createView() takes the layers of the page left apart
        m_view->holdLastFrame();
    }
    frame->createView(size, std::nullopt, { }, false);
    if (RefPtr view = frame->view())
        view->setCanHaveScrollbars(true);
    if (frame->isMainFrame()) {
        m_view->addDamage(IntRect { { }, m_view->size() });
        // Nothing to keep after the initial empty document
        if (!frame->loader().stateMachine().isDisplayingInitialEmptyDocument())
            m_view->holdPaintForNewPage();
    }
}

void FrameLoaderClient::transitionToCommittedFromCachedFrame(CachedFrame*)
{
    closePDF();
    if (isMainFrame())
        m_view->willRestoreFromCache();
}

void FrameLoaderClient::didRestoreFromBackForwardCache()
{
    if (isMainFrame())
        m_view->didRestoreFromCache();
}

void FrameLoaderClient::dispatchDidStartProvisionalLoad()
{
    if (!isMainFrame())
        return;
    m_view->didStartLoading();
    visibleViewMayNavigate(m_view.get());
    // Back/forward from the cache commits without a response: the old page must stay active
    // until the cache suspends it
    Ref frame = m_frameLoader->frame();
    if (frame->document() && !isBackForwardLoadType(frame->loader().loadType()))
        m_view->pauseLeavingPage();
}

void FrameLoaderClient::dispatchDidCommitLoad(std::optional<HasInsecureContent>, std::optional<UsedLegacyTLS>, std::optional<WasPrivateRelayed>)
{
    if (isMainFrame()) {
        m_view->didCommitLoad();
        ChromeClient::reportBeforeUnload(m_view.get());
        // The new page gets a moment for its first parsing and layout (HiddenViews.h)
        if (m_view->isVisible())
            userWorksInVisibleView();
    }
    // The focused field left with the old document without a focus change: the on-screen
    // keyboard of the host closes like in a browser after a search
    Ref frame = m_frameLoader->frame();
    if (auto* client = frame->editor().client())
        static_cast<EditorClient*>(client)->updateTextInput(frame);
}

void FrameLoaderClient::dispatchDidReceiveTitle(const StringWithDirection& title)
{
    if (isMainFrame())
        m_view->didChangeTitle(title.string);
}

// Patch 0119: only for the main frame's document
void FrameLoaderClient::dispatchDidChangeIcons()
{
    m_view->didChangeIcons();
}

// Also from iframes: their entries count for back/forward
void FrameLoaderClient::dispatchDidNavigateWithinPage()
{
    m_view->didNavigateWithinPage();
}

// pushState creates the entry only with the iframe's tree (WebKit2 completes it
// in the UI process): like createHistoryItemTree from the main frame, with the
// pushState entry in place of the iframe
void FrameLoaderClient::dispatchDidPushStateWithinPage()
{
    Ref frame = m_frameLoader->frame();
    RefPtr parent = dynamicDowncast<LocalFrame>(frame->tree().parent());
    Ref history = frame->loader().history();
    RefPtr item = history->currentItem();
    RefPtr previous = history->previousItem();
    auto& list = static_cast<BackForwardList&>(m_view->page().backForward().client());
    RefPtr root = parent && item && previous && item == list.currentItem() ? createHistoryItemTree(true, item->itemID()) : nullptr;
    if (root) {
        // createItemTree also gives the iframe a new current entry
        history->setCurrentItem(previous.releaseNonNull());
        history->setCurrentItem(*item);
        protect(parent->loader().history().currentItem())->setChildItem(*item);
        list.replaceCurrentItem(root.releaseNonNull());
    }
    m_view->didNavigateWithinPage();
}

void FrameLoaderClient::dispatchDidReplaceStateWithinPage()
{
    m_view->didNavigateWithinPage();
}

void FrameLoaderClient::didChangeScrollOffset()
{
    if (isMainFrame())
        m_view->didScrollMainFrame();
}

void FrameLoaderClient::dispatchDidFinishLoad()
{
    ServiceWorkers::frameLoadEnded(m_frameLoader->frame(), true);
    if (isMainFrame())
        m_view->didFinishLoading();
}

void FrameLoaderClient::dispatchDidReachLayoutMilestone(OptionSet<LayoutMilestone> milestones)
{
    if (isMainFrame())
        m_view->didReachLayoutMilestone(milestones);
}

void FrameLoaderClient::dispatchDidFailLoad(const ResourceError& error)
{
    if (engineConfig().pdfViewer) {
        if (auto pdf = pdfFrames().get(this); pdf.id)
            notifyHost(pdf.viewId, "pdf-end", makeString("{\"id\":"_s, pdf.id, ",\"failed\":true}"_s));
    }
    ServiceWorkers::frameLoadEnded(m_frameLoader->frame(), true);
    if (isMainFrame())
        didEndLoadWithError(error);
}

// WillContinueLoading::Yes also comes with every back/forward that fails. It
// only continues if WebCore steps in itself (HTTPS first, then HTTP).
void FrameLoaderClient::dispatchDidFailProvisionalLoad(const ResourceError& error, WillContinueLoading, WillInternallyHandleFailure willInternallyHandleFailure)
{
    if (isMainFrame())
        m_view->resumeLeavingPage();
    if (willInternallyHandleFailure == WillInternallyHandleFailure::Yes)
        return;
    ServiceWorkers::frameLoadEnded(m_frameLoader->frame(), false);
    if (isMainFrame()) {
        didEndLoadWithError(error);
        // An error page like Chrome, right here: that way WebCore takes it for the address
        if (auto kind = ErrorPage::show(m_frameLoader->frame(), error))
            m_view->willCommitErrorPage(*kind);
    }
}

// Cancelling (stop, new navigation, download) is no error, loading just ended
void FrameLoaderClient::didEndLoadWithError(const ResourceError& error)
{
    if (error.isCancellation() && !isRefusedAddress(error))
        m_view->didStopLoading();
    else
        m_view->didFailLoading(error.failingURL().string(), error.localizedDescription());
}

// -------------------------------------------------------- ProgressTrackerClient

ProgressTrackerClient::ProgressTrackerClient(WebView& view)
    : m_view(view)
{
}

void ProgressTrackerClient::progressStarted(LocalFrame&)
{
    m_view->didChangeProgress(0.1);
}

void ProgressTrackerClient::progressEstimateChanged(LocalFrame& frame)
{
    if (RefPtr page = frame.page())
        m_view->didChangeProgress(page->progress().estimatedProgress());
}

void ProgressTrackerClient::progressFinished(LocalFrame&)
{
    m_view->didChangeProgress(1.0);
}

DragClient::DragClient(WebView& view)
    : m_view(view)
{
}

void DragClient::startDrag(DragItem, DataTransfer& dataTransfer, Frame&, const std::optional<NodeIdentifier>&)
{
    // The drag pasteboard writes into a DragContent (DragWasm.cpp)
    RefPtr content = WasmPlatform::dragContent(dataTransfer.pasteboard());
    m_view->startPageDrag(content ? content.releaseNonNull() : WasmPlatform::DragContent::create(), dataTransfer.sourceOperationMask());
}

} // namespace BrowserLite

// Answer of the host to Module.engineDialog: the waiting script continues.
// text is the answer of a prompt (the engine frees it).
extern "C" EMSCRIPTEN_KEEPALIVE void bl_dialog_answer(int id, int accepted, char* text)
{
    String answer = text ? String::fromUTF8(text) : String { };
    free(text);
    BrowserLite::runOnEngineThread([id, accepted, answer = WTF::move(answer)]() mutable {
        auto* dialog = BrowserLite::openDialogs().get(id);
        if (!dialog) {
            BrowserLite::answerQuestion(id, accepted);
            return;
        }
        if (dialog->answered)
            return;
        dialog->answered = true;
        dialog->accepted = accepted;
        dialog->text = WTF::move(answer);
    });
}
