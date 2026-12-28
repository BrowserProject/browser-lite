// WebView: one page (view) with its own WebCore::Page, rendering into a pixel
// buffer and input events.
#pragma once

#include "AccessibilityTree.h"
#include "ErrorPage.h"
#include "PinchZoom.h"
#include "ScrollingWasm.h"
#include "TouchSelection.h"
#include <WebCore/DragActions.h>
#include <WebCore/IntRect.h>
#include <WebCore/IntSize.h>
#include <WebCore/LayoutMilestone.h>
#include <WebCore/PlatformWheelEvent.h>
#include <WebCore/PointerID.h>
#include <WebCore/ScrollingCoordinatorTypes.h>
#include <WebCore/Region.h>
#include <WebCore/WasmPlatform.h>
#include <skia/core/SkRefCnt.h>
#include <wtf/CheckedRef.h>
#include <wtf/CompletionHandler.h>
#include <wtf/Deque.h>
#include <wtf/Function.h>
#include <wtf/MonotonicTime.h>
#include <wtf/RefCounted.h>
#include <wtf/RefPtr.h>
#include <wtf/URL.h>
#include <wtf/Vector.h>
#include <wtf/WeakPtr.h>
#include <wtf/text/WTFString.h>

class SkSurface;

namespace WebCore {
enum class PointerLockRequestResult : uint8_t;
class FileChooser;
class GraphicsLayer;
class Document;
class GraphicsLayerFactory;
class HitTestResult;
class LocalFrame;
class LocalFrameView;
class Page;
class ScrollingCoordinator;
class Settings;
class WeakPtrImplWithEventTargetData;
}

namespace BrowserLite {

class LayerTreeHostWasm;

class WebView : public RefCounted<WebView>, public CanMakeWeakPtr<WebView> {
public:
    static Ref<WebView> create(int id, WebCore::IntSize, float deviceScaleFactor);
    // Open views belong to the engine until close() releases them again
    static WebView& open(int id, WebCore::IntSize, float deviceScaleFactor);
    // New view the engine opens itself (window.open, target=_blank,
    // clients.openWindow): ID from 2^20 on (the host counts from 1), the host
    // gets "new-view". openerId 0 = without a view behind it
    static WebView& openFromEngine(int openerId, WebCore::IntSize, float deviceScaleFactor);
    static void close(int id);
    ~WebView();

    static WebView* fromID(int);
    // Not closed yet; after close() a dialog of its page may still hold the view
    bool isOpen() const;
    static void forEach(const Function<void(WebView&)>&);
    void setDarkAppearance(bool);

    // Host settings for all views (bl_set_preferences), set on the engine thread, read on any
    enum class Preference : uint8_t {
        NoJavaScript = 1 << 0,
        NoImages = 1 << 1,
        GlobalPrivacyControl = 1 << 2,
        SaveData = 1 << 3,
        NoSpellChecking = 1 << 4,
    };
    static void setPreferences(OptionSet<Preference>);
    static OptionSet<Preference> preferences();
    // What pages may use: the same in every view, and in the realm of InterfaceObjects.cpp
    static void enableWebFeatures(WebCore::Settings&);
    // Also for the page of the warm-up (WarmUp.cpp)
    static void setDefaultFonts(WebCore::Settings&);

    int id() const { return m_id; }
    void exitFullscreen();

    WebCore::Page& page() { return *m_page; }
    WebCore::LocalFrame* mainFrame() const;
    WebCore::LocalFrameView* mainFrameView() const;

    // Loading
    // The address loadURL loads for this text (invalid: none)
    static URL typedAddress(const String&);
    void loadURL(const String&, int linkSource);
    void loadHTML(const String& html, const String& baseURL);
    // Back (negative) or forward by offset entries; an offset outside the history does nothing
    void go(int offset);
    // Puts the view's history back and loads the current entry:
    // {"entries":[{"url":..,"title":..}],"index":n}
    void restoreHistory(const String&);
    void reload(bool fromOrigin);
    void stop();
    String currentURL() const;
    // No page yet: the document it starts with, or an address like about:blank without content (an
    // empty tab)
    bool isEmpty() const;
    String title() const;

    // Size in CSS pixels, deviceScaleFactor for HiDPI
    void resize(WebCore::IntSize, float deviceScaleFactor);
    WebCore::IntSize size() const { return m_size; }
    float deviceScaleFactor() const { return m_deviceScaleFactor; }

    // Rendering
    void addDamage(const WebCore::IntRect&);
    void scrollDamage(const WebCore::IntSize& delta, const WebCore::IntRect& rectToScroll, const WebCore::IntRect& clipRect);
    void scheduleRenderingUpdate();
    // Asked between two tasks: a page that hides itself until a script or a timer shows it (the
    // snippets of A/B testing tools) changed its styles before it painted. Then its rendering
    // update runs next. It came into view only after the task behind the one that shows it, which
    // on a slow device renders the whole page for seconds.
    static bool hiddenPageMayShow();
    // Link under the mouse (ChromeClient): a press on it connects to its origin ahead
    void setHoveredLink(const String& link) { m_hoveredLink = link; }
    // The last mouse event came from a tap: a finger hovers no link for the host (ChromeClient)
    bool pointerIsTouch() const { return m_pointerIsTouch; }
    // Rendering update (rAF, style, layout) and repaint what is damaged.
    // Returns true if pixels changed.
    bool renderFrame(WebCore::IntRect* dirtyOut = nullptr);
    void framePresented()
    {
        m_frameInFlight = false;
        m_pixelsInFlight = { };
    }
    bool frameInFlight() const { return m_frameInFlight; }
    // Rendering updates of all views so far
    static unsigned renderingUpdateCount();
    // Whether the visible views (not below a dialog) showed a frame whose rendering update began
    // after renderingUpdateCount() was `since`, or have none due: work that may wait for the
    // frame of what came before (a memory release, a paused frame's script) goes after it
    static bool frameShownSince(unsigned since);
    void presentIfNeeded();
    // The host gave the canvas to the engine worker: show everything again
    void canvasAttached();

    // Compositing with layers (LayerTreeHostWasm.h), with GPU, unless BL_COMPOSITING=0
    bool isCompositing() const { return m_compositing; }
    LayerTreeHostWasm* layerTreeHost() const { return m_compositing ? m_layerTreeHost.get() : nullptr; }
    WebCore::GraphicsLayerFactory* graphicsLayerFactory() const;
    void attachRootGraphicsLayer(WebCore::GraphicsLayer*);
    void attachViewOverlayGraphicsLayer(WebCore::GraphicsLayer*);
    // Composite the layers again (without a rendering update)
    void requestComposite();
    // From the compositor thread: the last rendering update is shown
    void didComposite();
    void compositorLost();
    // From any thread: the first frame after the first visible layout is shown
    static void firstPaintShown(int id);
    // GPU of the engine worker lost or back (GpuRaster.cpp)
    void gpuLost() { dropGpuSurface(); }
    // true if the view paints on the GPU again
    bool gpuRestored();

    const uint8_t* pixels() const { return m_pixels.span().data(); }
    WebCore::IntSize pixelSize() const { return m_pixelSize; }

    // Input (coordinates in CSS pixels relative to the view)
    // buttons: the pressed buttons after the event like MouseEvent.buttons (1 left, 2 right,
    // 4 middle). tapPointer: the mouse events of a tap by that touch pointer, after its pointer
    // events (no second pointerdown, click of type "touch"). moves: the host's moves a move
    // stands for, oldest first (PointerEvent.getCoalescedEvents; x, y the last, movement their sum)
    struct MouseMove {
        double x { 0 };
        double y { 0 };
        double movementX { 0 };
        double movementY { 0 };
        MonotonicTime time;
    };
    void mouseEvent(int type, int button, int buttons, double x, double y, int clickCount, int modifiers, double movementX = 0, double movementY = 0, std::optional<WebCore::PointerID> tapPointer = std::nullopt, std::span<const MouseMove> moves = { });
    void wheelEvent(double x, double y, double deltaX, double deltaY, double wheelDeltaX, double wheelDeltaY, int modifiers);
    // Drag and drop: from the page (DragClient) and from the host (bl_drag,
    // phase 0 = over the page, 1 = left, 2 = drop, 3 = the page's drag dropped
    // outside the view; data as JSON)
    void startPageDrag(Ref<WebCore::WasmPlatform::DragContent>&&, OptionSet<WebCore::DragOperation> sourceOperations);
    void hostDrag(int phase, double x, double y, int modifiers, const String& data);
    void cancelDrag();
    static WebCore::PlatformWheelEvent makeWheelEvent(int id, double x, double y, double deltaX, double deltaY, double wheelDeltaX, double wheelDeltaY, int modifiers);
    // A finger scrolls (bl_touch_scroll): phase 0 down, 1 first move, 2 move (DOM deltas), 3 lifted
    // (deltas: velocity in px/s, 0 without a fling)
    static WebCore::PlatformWheelEvent makeTouchScrollEvent(double x, double y, double deltaX, double deltaY, int phase);
    // Also from the scrolling thread (ScrollingWasm.cpp), with the steps still missing
    void dispatchWheelEvent(const WebCore::PlatformWheelEvent&, OptionSet<WebCore::WheelEventProcessingSteps>);
    // A finger moves: scrolls what is under it without a DOM wheel event (pages that zoom or
    // page on wheel must not see it); from the scrolling thread when it cannot scroll there
    void touchScroll(const WebCore::PlatformWheelEvent&);
    // Ctrl + wheel: only the DOM event, no scrolling. With cancelable the
    // engine reports "wheel-result", whether the page called preventDefault
    void zoomWheelEvent(const WebCore::PlatformWheelEvent&, bool cancelable);
    // ChromeClient: scrolling in its own thread when with layers
    RefPtr<WebCore::ScrollingCoordinator> createScrollingCoordinator(WebCore::Page&) const;
#if ENABLE(POINTER_LOCK)
    void requestPointerLock(CompletionHandler<void(WebCore::PointerLockRequestResult)>&&);
    void requestPointerUnlock();
    // Answer/end from the host: false = not granted or lost (Esc)
    void pointerLockResult(bool locked);
#endif
    // The points of touchEvent's JSON where a finger goes down, on any thread
    static Vector<WebCore::DoublePoint> pressedTouchPoints(const String& json);
    // The documents the fingers that are down went down in: their events go there (FramePause.h)
    Vector<Ref<WebCore::Document>> touchDocuments() const;
    void touchEvent(int type, const String& pointsJSON, int modifiers, bool tap);
    // Every keydown is answered with "key-result": handled false when the page did not handle it
    // (no preventDefault, no editing command, no default action like scrolling), for the host's
    // browser shortcuts. The host holds later keys until the answer, like Chrome's input router
    void keyEvent(int type, const String& key, const String& code, const String& text, int keyCode, bool repeat, int modifiers);
    static void keyResult(int id, bool handled, const String& key, const String& code, int modifiers);
    void insertText(const String&);
    // Text input with preview (IME, dead keys): underlined text in the page
    void setComposition(const String&, unsigned selectionStart, unsigned selectionEnd);
    void confirmComposition(const String&);
    // Right click: first the page's contextmenu event, then (if the page does
    // not handle it) information for the host's menu
    void contextMenu(double x, double y);
    // Copy image of the menu: the image at the point as PNG, empty without one
    Vector<uint8_t> copyImageAt(double x, double y);
    // Loop, Show controls, Picture in picture of the menu for the media element at the point
    void mediaActionAt(double x, double y, const String& action, bool enable);
    // A correction ("replace") or Add to dictionary ("add") of the menu for its misspelled word
    void spellingAction(const String& action, const String& word, const String& replacement);
    // Save image as, Save link as: a download of the address as requested by the page
    void download(const String& url);
    // Save page as (Ctrl+S): a download of the page's address, named after its title
    void savePage();
    // Editor command like "Copy", "Paste", "SelectAll"
    void executeCommand(const String&);
    // Selection handles (TouchSelection.h)
    TouchSelection& touchSelection() { return m_touchSelection; }
    // A handle of the host moved the start (end false) or end of the selection to the point; done:
    // the finger lifted, the menu of the selection opens like Chrome's after a handle drag
    void selectionHandle(bool end, double x, double y, bool done);
    void setFocused(bool);
    // Where the last input of a pointer landed (FramePause.h)
    std::optional<WebCore::DoublePoint> lastPointerPoint() const { return m_lastPointerPoint; }
    void setLastPointerPoint(WebCore::DoublePoint point) { m_lastPointerPoint = point; }
    // Background view or host tab hidden: the page is hidden
    // (visibilityState, no rAF, timers throttled) and does not paint
    void setVisible(bool);
    bool isVisible() const { return m_visible; }
    // Became visible with a frame due (a page that changed or loaded while hidden) and has not
    // made it yet (with layers: the compositor has not shown it yet); hidden views wait for it
    // (HiddenViews.h). Not below a dialog, which shows nothing new until it closes.
    bool waitsForFrameSinceShown() const { return m_frameDueSinceShown && m_visible && !m_dialogBlocks; }
    // The page plays sound: hidden, its timers are not throttled (like Chrome)
    void setAudible(bool);
    // Hidden and without sound, the page waits while the user works in a visible view
    // (HiddenViews.h); a dialog of its page group decides while it is open
    void updateWaitForUser();
    // Its running script may pause for the user: hidden, without sound, not below a dialog
    bool canPauseScriptForUser() const;
    // At a safepoint of its running script: the page waits and the view holds back like below a
    // dialog until the user no longer needs the engine thread, a command for the view comes or
    // it closes (HiddenViews.h)
    void pauseScriptForUser();
    void focusInitial(bool forward);
    void setZoom(float);
    // Pinch zoom (PinchZoom.h): only scale the view, the layout stays. pinch()
    // only without the compositor, otherwise the compositor thread does the
    // gesture and hands over at the end with setPageScale() (commit for LayerTreeHostWasm)
    void pinch(PinchPhase, float factor, WebCore::FloatPoint focus);
    void setPageScale(float scale, WebCore::FloatPoint scrollPosition, unsigned pinchCommit = 0);
    PinchViewport pinchViewport() const;
    // The scale of the page that is there now
    void resetPinchZoom();
    // The tree of the page for the host (AccessibilityTree.h), null while it is off
    AccessibilityTree* accessibilityTree() const { return m_accessibilityTree.get(); }
    void accessibilityChanged();
    void find(const String&, bool backwards, bool again);
    void stopFind();

    // A dialog or a synchronous load of this view's page group is open or its
    // script paused for the user (waitHoldingPageGroup in Clients.cpp, #258):
    // its script waits, so the view drops input, holds back commands and makes
    // no rendering update (the last frame stays) until unblockAfterDialog()
    void blockForDialog() { ++m_dialogBlocks; }
    void unblockAfterDialog();
    bool isBlockedByDialog() const { return m_dialogBlocks; }
    // A command of the host: runs now, while blocked afterwards in order
    void runWhenNotBlocked(Function<void(WebView&)>&&);

    // For the clients
    void didStartLoading();
    void pauseLeavingPage();
    void resumeLeavingPage();
    // The kind of the next error page (ErrorPage.cpp)
    void willCommitErrorPage(ErrorPage::Kind kind) { m_errorPageKind = kind; }
    void didCommitLoad();
    // Paint holding like Chrome and WebKit2 (WebPage::didStartPageTransition): from the commit of
    // a new page the view keeps showing the page left, until the new one is visually non-empty,
    // its load ends or paintHoldingLimit passed. Rendering updates go on, only nothing new is
    // shown
    void holdPaintForNewPage();
    // Before the layers of the page left are taken apart (LayerTreeHostWasm::holdLayerStates). Not
    // for the initial empty document: its frames get the compositor ready before the first page comes
    void holdLastFrame();
    // Back/forward cache: the commit of a cached page, then the page back in the frame
    void willRestoreFromCache();
    void didRestoreFromCache();
    // Anchor, pushState/replaceState, popstate: new address without a new document
    void didNavigateWithinPage();
    // The main frame scrolled: event scroll (coalesced per run loop turn) and event history
    // with the new position, at most once a second
    void didScrollMainFrame();
    // Event history now when it changed since the host got it last (bl_sync_history)
    void notifyHistoryIfChanged();
    void didFinishLoading();
    // Cancelled (stop, new navigation, download): no error, not finished
    void didStopLoading();
    void didReachLayoutMilestone(OptionSet<WebCore::LayoutMilestone>);
    void didFailLoading(const String& url, const String& description);
    void didChangeTitle(const String&);
    // A <link rel=icon> of the document was added, changed or removed
    void didChangeIcons();
    void didChangeProgress(double);
    void didChangeCursor(const String& cssCursor);
    void didReceiveConsoleMessage(int level, const String& message, const String& source, unsigned line);
    bool isLoading() const { return m_isLoading; }

    // <input type=file>: the host shows the file dialog, writes the files into
    // the virtual file system and then calls chooseFiles()
    void openFileChooser(WebCore::FileChooser&);
    void chooseFiles(const Vector<String>& paths);

private:
    struct DragSession {
        Ref<WebCore::WasmPlatform::DragContent> content;
        bool fromPage { false };
        OptionSet<WebCore::DragOperation> sourceOperations;
        std::optional<WebCore::DragOperation> operation;
        WebCore::IntPoint lastPoint;
    };
    void updateDrag(WebCore::IntPoint, int modifiers);
    void endDrag(WebCore::IntPoint, bool drop, int modifiers);
    void dropOutside(std::optional<WebCore::DragOperation>);
    void finishDrag(const DragSession&, WebCore::IntPoint, int modifiers, std::optional<WebCore::DragOperation> result);
    // The menu key or Shift+F10 that the page did not handle: the menu of the focused element
    void contextMenuForKey();
    void showContextMenu(WebCore::DoublePoint);
    void notifyContextMenu(WebCore::DoublePoint, const WebCore::HitTestResult&, bool editable);
    WebCore::HitTestResult menuHitTest(double x, double y);
    // True when the page handled the key (also when it called preventDefault)
    bool dispatchKeyEvent(int type, const String& key, const String& code, const String& text, int keyCode, bool repeat, int modifiers);
    std::optional<DragSession> m_drag;
    std::optional<PinchZoom> m_pinch;

    WebView(int id, WebCore::IntSize, float deviceScaleFactor);
    void createSurface();
    void notifyNavigationState();
    String sessionHistory() const;
    // The last history the host got (event navigation or history)
    String m_sentHistory;
    bool m_historyUpdatePending { false };
    // Event scroll: one per run loop turn (Scrolling::mainFrameScrolled)
    bool m_scrollEventPending { false };
    Scrolling::MainFrameScrolls m_mainFrameScrolls;

    int m_id;
    TouchSelection m_touchSelection { m_id };
    std::unique_ptr<AccessibilityTree> m_accessibilityTree;
    unsigned m_dialogBlocks { 0 };
    Deque<Function<void(WebView&)>> m_heldCommands;
    void runHeldCommands();
    WebCore::IntSize m_size;
    float m_deviceScaleFactor { 1 };
    WebCore::IntSize m_pixelSize;
    RefPtr<WebCore::Page> m_page;

    Vector<uint8_t> m_pixels;
    // The buffer of the frame being shown when a new size replaced m_pixels: the presenting
    // thread still reads it
    Vector<uint8_t> m_pixelsInFlight;
    sk_sp<SkSurface> m_surface;
    // GPU rasterization (GpuRaster.h): target surface as texture, otherwise m_surface on the CPU
    sk_sp<SkSurface> m_gpuSurface;
    bool m_canvasAttached { false };
    void createGpuSurfaceIfPossible();
    void dropGpuSurface();
    std::unique_ptr<LayerTreeHostWasm> m_layerTreeHost;
    bool m_compositing { false };
    bool m_repaintAfterCompositingStopped { false };
    bool renderCompositedFrame(WebCore::IntRect* dirtyOut);
    void stopCompositing();
    WebCore::Region m_damage;
    // Scrolling: move pixels instead of repainting. Only done with the next
    // frame, because the host still copies the old frame before.
    struct PendingScroll {
        WebCore::IntSize delta;
        WebCore::IntRect area;
    };
    Vector<PendingScroll> m_pendingScrolls;
    void applyPendingScrolls(WebCore::IntRect& presented);
    bool m_renderingUpdateRequested { false };
    // A frame is wanted; hidden, only setVisible(true) asks the host
    bool m_frameRequested { false };
    bool m_frameAfterInput { false };
    void presentFrame();
    void requestFrame();
    bool m_visible { true };
    bool m_frameDueSinceShown { false };
    bool m_audible { false };
    void updateActivityState();
    bool m_waitsForUser { false };
    bool m_frameInFlight { false };
    bool m_needsFullPresent { false };
    bool m_compositedFrameMissed { false };
    // A visible view that wants a rendering update but gets none for 2 s asks for the frame
    // again, after twice its state goes to the log (once). Seen only in CI (devices-test: no
    // media query events and scrolling anymore, while scripts still ran).
    unsigned m_renderingUpdates { 0 };
    unsigned m_renderingUpdatesAtStallCheck { 0 };
    unsigned m_stallChecksMissed { 0 };
    bool m_stallCheckPending { false };
    bool m_stallLogged { false };
    bool m_layersWithoutCompositor { false };
    // The page cancelled the touchstart of the current touches: their tap does not click
    bool m_touchStartConsumed { false };
    void checkRenderingStall();
    // First frame after the first visible layout of a page (event
    // "first-paint"): the next rendering update carries it, with layers the
    // compositor thread reports it with the frame that shows it
    enum class FirstPaint : uint8_t { None, WaitingForLayout, WaitingForUpdate };
    FirstPaint m_firstPaint { FirstPaint::None };
    void resumeWheelEventsAfterLayout();
    std::optional<Vector<WebCore::PlatformWheelEvent>> m_earlyWheels;
    // After each rendering update; with the last one's end and duration
    void renderingUpdateEnded(WTF::MonotonicTime start);
    bool updateBeforeWaitingTasks();
    bool m_updateAhead { false };
    WTF::MonotonicTime m_renderingUpdatedAt;
    WTF::Seconds m_renderingUpdateTime;
    // holdPaintForNewPage: the hold that runs, counted so the limit only ends its own
    bool m_paintHeld { false };
    unsigned m_paintHolds { 0 };
    void endPaintHolding(const char* reason);
    String m_hoveredLink;
    bool m_pointerIsTouch { false };
    // In Page::updateRendering (for the debug log of the first layout)
    bool m_inRenderingUpdate { false };
    ErrorPage::Kind m_errorPageKind { ErrorPage::Kind::Network };
    void updateFavicon(bool pageLoaded);
    void notifyDocumentState();
    void repaintMatches();

    bool m_isLoading { false };
    bool m_progressShown { false };
    // The finger that is down
    std::optional<WebCore::PointerID> m_touchPointer;
    Vector<std::pair<WebCore::PointerID, WeakPtr<WebCore::Document, WebCore::WeakPtrImplWithEventTargetData>>> m_touchDocuments;
    // Where a long press asked for the context menu; it opens when the finger lifts
    std::optional<WebCore::DoublePoint> m_longPressMenu;
    std::optional<WebCore::DoublePoint> m_lastPointerPoint;
    bool m_leavingPagePaused { false };
    bool m_restoringFromCache { false };
    // The last icons loaded, newest first: a page with the same icon address, or one that switches
    // between a few icons (an unread badge), gets it without a new load
    struct Favicon {
        URL url;
        String mimeType;
        Vector<uint8_t> data;
    };
    static constexpr size_t keptFavicons = 4;
    Vector<Favicon> m_favicons;
    // Icon address of the current document (reported or loading) and the one still loading
    URL m_faviconURL;
    URL m_faviconLoading;
    bool m_faviconUpdateScheduled { false };
    RefPtr<WebCore::FileChooser> m_fileChooser;
#if ENABLE(POINTER_LOCK)
    CompletionHandler<void(WebCore::PointerLockRequestResult)> m_pointerLockHandler;
#endif
};

} // namespace BrowserLite
