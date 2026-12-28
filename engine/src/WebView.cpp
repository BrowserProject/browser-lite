#include "config.h"
#include "WebView.h"
#include "Choosers.h"
#include "DeviceClients.h"

#include "BackForwardList.h"
#include "BroadcastChannels.h"
#include "Clients.h"
#include "EditorClient.h"
#include "Engine.h"
#include "EngineConfig.h"
#include "CacheStorageWasm.h"
#include "CollationData.h"
#include "Compositor.h"
#include "CryptoKeys.h"
#include "CookieJarWasm.h"
#include "GpuRaster.h"
#include "HiddenViews.h"
#include "InterfaceObjects.h"
#include "LayerTreeHostWasm.h"
#include "LazyIdleLoad.h"
#include "MemoryWatch.h"
#include "ScreenGeometry.h"
#include "ScrollingWasm.h"
#include "ServiceWorkerWasm.h"
#include "Spelling.h"
#include "UserContent.h"
#include "VideoOverlay.h"
#include "VisitedLinks.h"
#include "WebPlatformExtras.h"
#include "WebCodecsWasm.h"
#if ENABLE(MEDIA_STREAM)
#include "MediaStreamWasm.h"
#endif
#include "MediaMenu.h"
#include "SpellingMenu.h"
#include "Host.h"
#include "Preconnect.h"
#include "LoaderStrategy.h"
#include "WasmSocketProvider.h"
#include "Storage.h"

#include <WebCore/VisitedLinkStore.h>
#include <WebCore/BackForwardController.h>
#include <WebCore/CookieJar.h>
#include <WebCore/DatabaseProvider.h>
#include <WebCore/Cursor.h>
#include <WebCore/DocumentFullscreen.h>
#include <WebCore/DocumentInlines.h>
#include <WebCore/DocumentLoader.h>
#include <WebCore/DocumentView.h>
#include <WebCore/Editor.h>
#include <WebCore/EventHandler.h>
#include <WebCore/ContainerNodeInlines.h>
#include <WebCore/ContextMenuController.h>
#include <WebCore/FileChooser.h>
#include <WebCore/HTMLBodyElement.h>
#include <WebCore/HTMLInputElement.h>
#include <WebCore/HitTestResult.h>
#include <WebCore/Image.h>
#include <WebCore/ImageUtilities.h>
#include <WebCore/NativeImage.h>
#include <WebCore/HistoryController.h>
#include <WebCore/FindRevealAlgorithms.h>
#include <WebCore/FocusController.h>
#include <WebCore/FrameInlines.h>
#include <WebCore/FrameLoadRequest.h>
#include <WebCore/FrameLoader.h>
#include <WebCore/FrameSelection.h>
#include <WebCore/GraphicsContextSkia.h>
#include <WebCore/HandleUserInputEventResult.h>
#include <WebCore/LinkIconCollector.h>
#include <WebCore/LinkIconType.h>
#include <WebCore/LocalFrame.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/LocalFrameView.h>
#include <WebCore/NodeInlines.h>
#include <WebCore/OriginAccessPatterns.h>
#include <WebCore/Page.h>
#include <WebCore/CacheStorageProvider.h>
#include <WebCore/CompositionUnderline.h>
#include <WebCore/DragController.h>
#include <WebCore/DragData.h>
#include <WebCore/PageConfiguration.h>
#include <WebCore/SpeechRecognitionProvider.h>
#include <WebCore/ScreenOrientationManager.h>
#include <WebCore/StorageProvider.h>
#include <WebCore/UserContentProvider.h>
#include <WebCore/MouseEvent.h>
#include <WebCore/PlatformKeyboardEvent.h>
#include <WebCore/PlatformMouseEvent.h>
#include <WebCore/PlatformWheelEvent.h>
#include <WebCore/PointerLockController.h>
#include <WebCore/ProgressTracker.h>
#include <WebCore/PlatformTouchEvent.h>
#include <WebCore/PlatformTouchPoint.h>
#include <WebCore/WasmPlatform.h>
#include <WebCore/Range.h>
#include <WebCore/RemoteFrameGeometryTransformer.h>
#include <WebCore/PointerCaptureController.h>
#include <WebCore/PointerEvent.h>
#include <WebCore/PointerEventTypeNames.h>
#include <WebCore/RenderElementStyleInlines.h>
#include <WebCore/RenderLayerCompositor.h>
#include <WebCore/RenderLayerScrollableArea.h>
#include "RenderListBox.h"
#include <WebCore/RenderObjectInlines.h>
#include <WebCore/RenderView.h>
#include <WebCore/RenderWidget.h>
#include <WebCore/ResourceRequest.h>
#include <WebCore/ResourceResponse.h>
#include <WebCore/ScrollingCoordinatorTypes.h>
#include <WebCore/SecurityPolicy.h>
#include <WebCore/Settings.h>
#include <WebCore/StyleComputedStyle+GettersInlines.h>
#include <WebCore/SharedBuffer.h>
#include <WebCore/StorageNamespaceProvider.h>
#include <WebCore/SubstituteData.h>
#include <WebCore/TextIterator.h>
#include <WebCore/WindowEventLoop.h>
#include <pal/SessionID.h>
#include <optional>
#include <skia/core/SkCanvas.h>
#include <skia/core/SkImage.h>
#include <skia/core/SkPaint.h>
#include <skia/core/SkSurface.h>
#include <atomic>
#include <wtf/HashMap.h>
#include <wtf/JSONValues.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/RunLoop.h>
#include <wtf/Scope.h>
#include <wtf/SetForScope.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/StringBuilder.h>

namespace BrowserLite {

using namespace WebCore;

static HashMap<int, WeakPtr<WebView>>& viewsByID()
{
    static NeverDestroyed<HashMap<int, WeakPtr<WebView>>> views;
    return views;
}

WebView* WebView::fromID(int id)
{
    return viewsByID().get(id);
}

// Open views. The host opens and closes them, popups (window.open,
// target=_blank) are opened by the engine itself.
// Rendering updates of all views (renderingUpdateCount)
static unsigned s_renderingUpdateCount;

static HashMap<int, Ref<WebView>>& openViews()
{
    static NeverDestroyed<HashMap<int, Ref<WebView>>> views;
    return views;
}

// Also read on other threads (preferences())
static std::atomic<OptionSet<WebView::Preference>> currentPreferences;

OptionSet<WebView::Preference> WebView::preferences()
{
    return currentPreferences.load();
}

static void applyPreferences(Settings& settings)
{
    auto preferences = WebView::preferences();
    bool script = !preferences.contains(WebView::Preference::NoJavaScript);
    settings.setScriptEnabled(script);
    // Otherwise a registered service worker intercepts navigations and runs its script.
    // Applies from the next navigation on (DocumentLoader::startLoadingMainResource)
    settings.setServiceWorkersEnabled(script);
    settings.setLoadsImagesAutomatically(!preferences.contains(WebView::Preference::NoImages));
    settings.setGlobalPrivacyControlEnabled(preferences.contains(WebView::Preference::GlobalPrivacyControl));
}

void WebView::setDefaultFonts(Settings& settings)
{
    settings.setDefaultFontSize(16);
    settings.setDefaultFixedFontSize(13);
    settings.setStandardFontFamily("Noto Sans"_s);
    settings.setSansSerifFontFamily("Noto Sans"_s);
    settings.setSerifFontFamily("Noto Serif"_s);
    settings.setFixedFontFamily("Noto Sans Mono"_s);
}

void WebView::enableWebFeatures(Settings& settings)
{
    settings.setLocalStorageEnabled(true);
    settings.setSessionStorageEnabled(true);
    settings.setRequestIdleCallbackEnabled(true);
    // <link rel=preconnect> (Preconnect.cpp)
    settings.setLinkPreconnectEnabled(true);
    // Without the audio feature there is no AudioContext, like a browser without Web Audio
    settings.setWebAudioEnabled(featureEnabled(Feature::Audio));
#if ENABLE(WEBGL)
    settings.setWebGLEnabled(true);
    // On the worker's own thread (WorkerGraphics.cpp)
    settings.setAllowWebGLInWorkers(true);
#endif
#if ENABLE(FULLSCREEN_API)
    settings.setFullScreenEnabled(true);
#endif
    // Muted (or silent) autoplay plays only while the video is in the view, like Chrome and
    // Safari on iOS: teasers below the fold otherwise each keep a host player decoding
    settings.setInvisibleAutoplayNotPermitted(true);
    // Media with sound and Web Audio start only once the user activated the page, sticky for the
    // document like Chrome's autoplay policy (patch 0147); muted video autoplays as before
    settings.setRequiresUserGestureForAudioPlayback(true);
    settings.setMediaUserGestureInheritsFromDocument(true);
#if ENABLE(MEDIA_SOURCE)
    settings.setMediaSourceEnabled(featureEnabled(Feature::Media));
    // ManagedMediaSource needs hints from the system (startstreaming) we do not
    // have. hls.js and co. would take MMS and wait forever.
    settings.setManagedMediaSourceEnabled(false);
#endif
    // Features WebKit browsers (WPE/GTK/Safari) turn on, but that are off for
    // WebCore alone (UnifiedWebPreferences.yaml, default "WebCore")
    settings.setCompressionStreamEnabled(true);
    settings.setNavigationAPIEnabled(true);
    // Done in WebKit, only the defaults for WebCore alone are off (yardstick
    // tests/fixtures/features.html)
    settings.setCanvasFiltersEnabled(true);
    settings.setMoveBeforeEnabled(true);
    settings.setSelectShowPickerEnabled(true);
    settings.setCSSScrollbarColorEnabled(true);
    // Paint worklet: loading the script comes from patch 0034
    settings.setCSSPaintingAPIEnabled(true);
    settings.setStorageAPIEnabled(true);
    settings.setCacheAPIEnabled(true);
    // Whole fields (pasted text, a field that gets the focus) are checked for spelling through
    // WebCore's SpellChecker, which needs this (EditorClient::requestCheckingOfString)
    settings.setAsynchronousSpellCheckingEnabled(true);
    ServiceWorkers::enableIn(settings);
    WebCodecs::enableIn(settings);
#if ENABLE(MEDIA_STREAM)
    MediaStreams::enableIn(settings);
#endif
    settings.setSpeechRecognitionEnabled(featureEnabled(Feature::Speech));
    settings.setSpeechSynthesisAPIEnabled(featureEnabled(Feature::Speech));
    // Origin private file system (FileSystemStorageWasm.cpp)
    settings.setFileSystemEnabled(true);
    settings.setFileSystemWritableStreamEnabled(true);
    settings.setAccessHandleEnabled(true);
    settings.setStorageAPIEstimateEnabled(true);
    settings.setScreenOrientationAPIEnabled(true);
    settings.setScreenOrientationLockingAPIEnabled(true);
    settings.setScreenWakeLockAPIEnabled(true);
    settings.setPermissionsAPIEnabled(true);
    settings.setUserActivationAPIEnabled(true);
    settings.setLazyImageLoadingEnabled(true);
    settings.setLazyIframeLoadingEnabled(true);
    settings.setVisualViewportAPIEnabled(true);
    settings.setBeaconAPIEnabled(true);
    settings.setDataListElementEnabled(true);
    settings.setAsyncClipboardAPIEnabled(featureEnabled(Feature::Clipboard));
    settings.setGenericCueAPIEnabled(true);
    settings.setInputTypeColorEnabled(true);
    settings.setInputTypeDateEnabled(true);
    settings.setInputTypeDateTimeLocalEnabled(true);
    settings.setInputTypeTimeEnabled(true);
    settings.setInputTypeMonthEnabled(true);
    settings.setInputTypeWeekEnabled(true);
    settings.setDateTimeInputsEditableComponentsEnabled(true);
    settings.setInteractiveFormValidationEnabled(true);
    settings.setTextAreasAreResizable(true);
    settings.setShouldRespectImageOrientation(true);
    settings.setNeedsSiteSpecificQuirks(true);
    settings.setDataTransferItemsEnabled(true);
    settings.setDirectoryUploadEnabled(true);
    settings.setDownloadAttributeEnabled(true);
    settings.setClearSiteDataHTTPHeaderEnabled(true);
    settings.setCrossOriginEmbedderPolicyEnabled(true);
    settings.setCrossOriginOpenerPolicyEnabled(true);
    settings.setMediaCapabilitiesEnabled(true);
    settings.setRequestVideoFrameCallbackEnabled(true);
    settings.setHiddenPageDOMTimerThrottlingEnabled(true);
    settings.setHiddenPageCSSAnimationSuspensionEnabled(true);
    // Need the feature switches in OptionsWasm.cmake
#if ENABLE(OFFSCREEN_CANVAS)
    settings.setOffscreenCanvasEnabled(true);
#endif
#if ENABLE(OFFSCREEN_CANVAS_IN_WORKERS)
    settings.setOffscreenCanvasInWorkersEnabled(true);
#endif
#if ENABLE(POINTER_LOCK)
    settings.setPointerLockEnabled(true);
#endif
#if ENABLE(GAMEPAD)
    settings.setGamepadsEnabled(true);
    settings.setGamepadVibrationActuatorEnabled(true);
#endif
}

void WebView::setPreferences(OptionSet<Preference> preferences)
{
    currentPreferences = preferences;
    forEach([](WebView& view) { applyPreferences(view.page().settings()); });
    Spelling::setEnabled(!preferences.contains(Preference::NoSpellChecking));
}

WebView& WebView::open(int id, IntSize size, float deviceScaleFactor)
{
    Ref view = create(id, size, deviceScaleFactor);
    auto& result = view.get();
    openViews().set(id, WTF::move(view));
    // The host often sends the canvas before the view exists here
    if (hasWorkerCanvas(id))
        result.canvasAttached();
    return result;
}

WebView& WebView::openFromEngine(int openerId, IntSize size, float deviceScaleFactor)
{
    static int nextID = 1 << 20;
    int id = nextID++;
    auto& view = open(id, size, deviceScaleFactor);
    notifyHost(id, "new-view", makeString("{\"opener\":"_s, openerId, '}'));
    return view;
}

void WebView::close(int id)
{
    // Its open dialogs end with the default answer; until their script is
    // done the dialog keeps the view and closes its choosers (Clients.cpp)
    dismissDialogs(id);
    if (auto* view = fromID(id); !view || !view->isBlockedByDialog())
        closeChoosers(id);
    openViews().remove(id);
    detachDeviceClients(id);
    viewClosed();
}

bool WebView::isOpen() const
{
    auto entry = openViews().find(m_id);
    return entry != openViews().end() && entry->value.ptr() == this;
}

void WebView::unblockAfterDialog()
{
    ASSERT(m_dialogBlocks);
    if (--m_dialogBlocks)
        return;
    // After the task of the dialog's script
    runOnEngineThread([weakThis = WeakPtr { *this }] {
        if (RefPtr view = weakThis.get())
            view->runHeldCommands();
    });
}

void WebView::runWhenNotBlocked(Function<void(WebView&)>&& command)
{
    if (m_dialogBlocks || !m_heldCommands.isEmpty()) {
        m_heldCommands.append(WTF::move(command));
        return;
    }
    command(*this);
}

void WebView::runHeldCommands()
{
    Ref protectedThis { *this };
    if (!isOpen()) {
        m_heldCommands.clear();
        return;
    }
    // A command may open a dialog again, then the rest waits once more
    while (!m_dialogBlocks && !m_heldCommands.isEmpty())
        m_heldCommands.takeFirst()(*this);
    updateWaitForUser();
    if (m_accessibilityTree)
        m_accessibilityTree->changed();
    // A frame wanted while blocked
    if (!m_dialogBlocks && m_frameRequested && m_visible)
        requestFrameFromHost(m_id);
}

Ref<WebView> WebView::create(int id, IntSize size, float deviceScaleFactor)
{
    return adoptRef(*new WebView(id, size, deviceScaleFactor));
}

WebView::WebView(int id, IntSize size, float deviceScaleFactor)
    : m_id(id)
    , m_size(size)
    , m_deviceScaleFactor(deviceScaleFactor)
{
    viewsByID().set(id, *this);
    debugLog("View %d: create", id);

    auto configuration = pageConfigurationWithEmptyClients(PageIdentifier::generate(), PAL::SessionID::defaultSessionID());
    configuration.chromeClient = makeUniqueRef<ChromeClient>(*this);
    configuration.editorClient = makeUniqueRef<EditorClient>(m_id);
    configuration.dragClient = makeUnique<DragClient>(*this);
    configuration.speechRecognitionProvider = createSpeechRecognitionProvider(m_id);
    configuration.backForwardClient = BackForwardList::create();
    configuration.progressTrackerClient = makeUniqueRef<ProgressTrackerClient>(*this);
    configuration.cookieJar = createCookieJar();
    configuration.storageNamespaceProvider = &storageNamespaceProvider();
    configuration.databaseProvider = &databaseProvider();
    configuration.socketProvider = createSocketProvider();
    configuration.storageProvider = createStorageProvider();
    configuration.cacheStorageProvider = createCacheStorageProvider();
    configuration.cryptoClient = createCryptoClient();
    configuration.screenOrientationManager = screenOrientationManager();
    // :visited (VisitedLinks.cpp), one store for all views
    configuration.visitedLinkStore = &visitedLinkStore();
    configuration.broadcastChannelRegistry = broadcastChannelRegistry();

    // The empty configuration is meant for SVG images: everything sandboxed, no
    // script. For real pages: without sandbox and with our FrameLoaderClient.
    if (auto* parameters = std::get_if<PageConfiguration::LocalMainFrameCreationParameters>(&configuration.mainFrameCreationParameters)) {
        parameters->effectiveSandboxFlags = { };
        parameters->clientCreator = [this](auto&, auto& frameLoader) -> UniqueRef<LocalFrameLoaderClient> {
            return makeUniqueRefWithoutRefCountedCheck<FrameLoaderClient>(frameLoader, *this);
        };
    }

    m_page = Page::create(WTF::move(configuration));
    debugLog("View %d: page created", id);
    // Scripts and styles of the host's extensions, if there are any
    attachUserContent(*m_page);
    // Report the first visible layout (host, measurements in tests/core)
    m_page->addLayoutMilestones({ LayoutMilestone::DidFirstVisuallyNonEmptyLayout });
    attachDeviceClients(*this, *m_page);
#if ENABLE(MEDIA_STREAM)
    // getUserMedia/getDisplayMedia through camera and screen of the host
    MediaStreams::attachTo(m_id, *m_page);
#endif
    m_page->setUseColorAppearance(WasmPlatform::screenInfo().prefersDarkMode, false);

    auto& settings = m_page->settings();
    auto& config = engineConfig();
    // The HTML parser works up to 500 ms in one go (WebKit's default, made for native speed), here
    // 5 to 10 times as much work: parser chunks with their inline scripts blocked taps and frames
    settings.setMaxParseDuration(0.05);
    // Popups are blocked in ChromeClient::createWindow, which tells the host
    settings.setJavaScriptCanOpenWindowsAutomatically(true);
    // Also without our compositor: in Firefox without WebGL some pages still got layers, whose
    // tiles asked for the display and ended the engine (codepen.io, airbnb.com, soundcloud.com)
    LayerTreeHostWasm::ensureDisplay();
    // Compositing with layers when the GPU works (BL_COMPOSITING=0 turns it off)
    if (config.compositing && LayerTreeHostWasm::isAvailable()) {
        // Damage tracking like WPE (LayerTreeHostWasm reads it). The damage stays
        // in rectangles: unified into one box (WPE) it serves the platform, here
        // nothing but the compositor reads it.
        settings.setPropagateDamagingInformation(true);
        settings.setUseDamagingInformationForCompositing(true);
        m_layerTreeHost = makeUnique<LayerTreeHostWasm>(*this);
        m_compositing = true;
    }
    settings.setAcceleratedCompositingEnabled(m_compositing);
    settings.setForceCompositingMode(m_compositing);
    settings.setAcceleratedCompositingForFixedPositionEnabled(m_compositing);
#if ENABLE(ASYNC_SCROLLING) && ENABLE(SCROLLING_THREAD)
    // Scrolling in its own thread (ScrollingWasm.h), needs the layers.
    // BL_ASYNC_SCROLLING=0 turns it off.
    bool useAsyncScrolling = m_compositing && config.asyncScrolling;
    settings.setScrollingCoordinatorEnabled(useAsyncScrolling);
    settings.setAsyncFrameScrollingEnabled(useAsyncScrolling);
    settings.setAsyncOverflowScrollingEnabled(useAsyncScrolling);
#endif
    // Large images decode on the shared decoder thread (patch 0024, #241)
    settings.setLargeImageAsyncDecodingEnabled(config.asyncImageDecoding);
    settings.setAnimatedImageAsyncDecodingEnabled(config.asyncImageDecoding);
    // Images drawn small decode small (patch 0054, #270)
    settings.setImageSubsamplingEnabled(config.imageSubsampling);
    enableWebFeatures(settings);

    setDefaultFonts(settings);
    // Last, overrides ServiceWorkers::enableIn
    applyPreferences(settings);

    m_page->setDeviceScaleFactor(m_deviceScaleFactor);
    debugLog("View %d: settings applied", id);

    RefPtr frame = m_page->localMainFrame();
    RELEASE_ASSERT(frame);
    frame->setView(LocalFrameView::create(*frame, m_size));
    frame->init();
    debugLog("View %d: frame ready", id);
    if (RefPtr view = frame->view()) {
        view->resize(m_size);
        view->setCanHaveScrollbars(true);
    }

    createSurface();
    accessibilityChanged();
    setFocused(true);
    addDamage(IntRect { { }, m_size });
    debugLog("View %d: done", id);
}

WebView::~WebView()
{
    viewsByID().remove(m_id);
    ScreenGeometry::forgetView(m_id);
    VideoOverlay::forgetView(m_id);
    forgetWorkerCanvas(m_id);
    if (m_page) {
        if (RefPtr frame = m_page->localMainFrame())
            frame->loader().detachFromParent();
    }
    // The layers belong to the page, so tear down the compositor only afterwards
    m_page = nullptr;
    if (m_layerTreeHost)
        Scrolling::finishThread();
    m_layerTreeHost = nullptr;
}

LocalFrame* WebView::mainFrame() const
{
    return m_page ? m_page->localMainFrame() : nullptr;
}

LocalFrameView* WebView::mainFrameView() const
{
    auto* frame = mainFrame();
    return frame ? frame->view() : nullptr;
}

void WebView::createSurface()
{
    m_pendingScrolls.clear();
    m_pixelSize = IntSize { static_cast<int>(std::ceil(m_size.width() * m_deviceScaleFactor)), static_cast<int>(std::ceil(m_size.height() * m_deviceScaleFactor)) };
    if (m_frameInFlight)
        m_pixelsInFlight = std::exchange(m_pixels, { });
    m_pixels.fill(0, static_cast<size_t>(m_pixelSize.width()) * m_pixelSize.height() * 4);
    auto info = SkImageInfo::Make(m_pixelSize.width(), m_pixelSize.height(), kRGBA_8888_SkColorType, kPremul_SkAlphaType);
    m_surface = SkSurfaces::WrapPixels(info, m_pixels.mutableSpan().data(), m_pixelSize.width() * 4);
    RELEASE_ASSERT(m_surface);
    m_gpuSurface = nullptr;
    createGpuSurfaceIfPossible();
    if (m_layerTreeHost)
        m_layerTreeHost->sizeDidChange(m_pixelSize, m_deviceScaleFactor);
}

// With a canvas in the engine worker and WebGL 2 Skia paints on the GPU
// (GpuRaster.h). The surface is new and empty, so repaint everything.
void WebView::createGpuSurfaceIfPossible()
{
    // With the compositor thread the engine worker has no canvas and no GPU
    if (m_gpuSurface || !m_canvasAttached || m_pixelSize.isEmpty() || Compositor::isRunning())
        return;
    Gpu::Scope scope;
    if (!scope)
        return;
    m_gpuSurface = Gpu::createSurface(m_pixelSize.width(), m_pixelSize.height());
    if (m_gpuSurface)
        addDamage(IntRect { { }, m_size });
}

// Back to the CPU (GPU lost): the pixel buffer is stale, repaint everything
void WebView::dropGpuSurface()
{
    if (!m_gpuSurface)
        return;
    m_gpuSurface = nullptr;
    stopCompositing();
    m_pendingScrolls.clear();
    addDamage(IntRect { { }, m_size });
}

bool WebView::gpuRestored()
{
    createGpuSurfaceIfPossible();
    return !!m_gpuSurface;
}

// The text begins with a scheme and its colon, like "http:" (URL standard)
static bool hasScheme(StringView text)
{
    if (text.isEmpty() || !isASCIIAlpha(text[0]))
        return false;
    for (auto character : text.codeUnits()) {
        if (character == ':')
            return true;
        if (!isASCIIAlphanumeric(character) && character != '+' && character != '-' && character != '.')
            return false;
    }
    return false;
}

URL WebView::typedAddress(const String& text)
{
    URL url { text };
    // Without a scheme: https:// in front like in every browser. With one the
    // prefix would make the scheme the host (https://http//...).
    if (!url.isValid() && !hasScheme(text))
        url = URL { makeString("https://"_s, text) };
    return url;
}

void WebView::loadURL(const String& urlString, int linkSource)
{
    RefPtr frame = mainFrame();
    if (!frame)
        return;
    URL url = typedAddress(urlString);
    // Like Chrome, an invalid address (a port above 65535) loads nothing
    if (!url.isValid()) {
        debugLog("loadURL: invalid address ignored");
        return;
    }
    // Input in the address bar: like in other browsers this may also be a
    // data: URL (pages themselves may not navigate there)
    ResourceRequest resourceRequest { WTF::move(url) };
    // A link still belongs to its source site even when the host opens a separate view.
    auto* source = linkSource ? fromID(linkSource) : nullptr;
    RefPtr sourceFrame = source ? source->mainFrame() : nullptr;
    RefPtr document = sourceFrame ? sourceFrame->document() : nullptr;
    resourceRequest.setIsSameSite(!linkSource || (document && document->isSameSiteForCookies(resourceRequest.url())));
    FrameLoadRequest request { *frame, WTF::move(resourceRequest) };
    request.setIsRequestFromClientOrUserInput();
    frame->loader().load(WTF::move(request));
}

void WebView::loadHTML(const String& html, const String& baseURL)
{
    RefPtr frame = mainFrame();
    if (!frame)
        return;
    auto utf8 = html.utf8();
    URL base { baseURL.isEmpty() ? "about:blank"_s : baseURL };
    ResourceResponse response { URL { base }, "text/html"_s, static_cast<long long>(utf8.length()), "UTF-8"_s };
    SubstituteData data { SharedBuffer::create(utf8.span()), URL { }, WTF::move(response), SubstituteData::SessionHistoryVisibility::Hidden };
    frame->loader().load(FrameLoadRequest { *frame, ResourceRequest { WTF::move(base) }, WTF::move(data) });
}

// Like Chrome's back/forward list menu: a jump over several entries is a back or forward load of
// the entry, as WebKit's goBack and goForward are for the next one
void WebView::go(int offset)
{
    RefPtr item = offset ? m_page->backForward().itemAtIndex(offset) : nullptr;
    RefPtr frame = mainFrame();
    if (item && frame)
        m_page->goToItem(*frame, *item, offset < 0 ? FrameLoadType::Back : FrameLoadType::Forward, ShouldTreatAsContinuingLoad::No);
}

void WebView::reload(bool fromOrigin)
{
    if (RefPtr frame = mainFrame())
        frame->loader().reload(fromOrigin ? OptionSet<ReloadOption> { ReloadOption::FromOrigin } : OptionSet<ReloadOption> { });
}

void WebView::stop()
{
    if (RefPtr frame = mainFrame())
        frame->loader().stopAllLoaders();
}

String WebView::currentURL() const
{
    RefPtr frame = mainFrame();
    if (!frame || !frame->document())
        return { };
    return frame->document()->url().string();
}

bool WebView::isEmpty() const
{
    RefPtr frame = mainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    if (!document)
        return true;
    RefPtr body = document->bodyOrFrameset();
    return (document->url().isEmpty() || document->url().protocolIsAbout()) && (!body || !body->firstChild());
}

String WebView::title() const
{
    RefPtr frame = mainFrame();
    if (!frame || !frame->document())
        return { };
    return frame->document()->title();
}

void WebView::resize(IntSize size, float deviceScaleFactor)
{
    if (size == m_size && deviceScaleFactor == m_deviceScaleFactor)
        return;
    bool shorter = size.height() < m_size.height();
    m_size = size;
    m_deviceScaleFactor = deviceScaleFactor;
    m_page->setDeviceScaleFactor(deviceScaleFactor);
    if (RefPtr view = mainFrameView()) {
        // A scroll position the new size clamps is no scroll by the user (event scroll)
        ScrollTypeScope scope(*view, ScrollType::Programmatic);
        view->resize(size);
    }
    // An on-screen keyboard of the host covers the lower part: keep the field being typed in
    // visible, like Chrome
    if (shorter) {
        RefPtr focused = m_page->focusController().focusedOrMainFrame();
        if (focused && focused->selection().selection().isContentEditable())
            focused->selection().revealSelection();
    }
    createSurface();
    if (m_compositing) {
        scheduleRenderingUpdate();
        return;
    }
    addDamage(IntRect { { }, m_size });
}

void WebView::addDamage(const IntRect& rect)
{
    // With compositing the layers paint themselves (setNeedsDisplay)
    if (m_compositing)
        return;
    IntRect clipped = intersection(rect, IntRect { { }, m_size });
    if (clipped.isEmpty())
        return;
    m_damage.unite(Region { clipped });
    requestFrame();
}

void WebView::scrollDamage(const IntSize& delta, const IntRect& rectToScroll, const IntRect& clipRect)
{
    if (m_compositing)
        return;
    IntRect area = intersection(intersection(rectToScroll, clipRect), IntRect { { }, m_size });
    if (area.isEmpty())
        return;
    // Only whole device pixels can be moved, otherwise repaint
    float deviceX = delta.width() * m_deviceScaleFactor;
    float deviceY = delta.height() * m_deviceScaleFactor;
    if (deviceX != std::round(deviceX) || deviceY != std::round(deviceY) || std::abs(delta.width()) >= area.width() || std::abs(delta.height()) >= area.height()) {
        addDamage(area);
        return;
    }

    // What still needs repainting moves with the content
    Region moved = intersect(m_damage, Region { area });
    m_damage.subtract(area);
    moved.translate(delta);
    moved.intersect(Region { area });
    m_damage.unite(moved);

    m_pendingScrolls.append({ delta, area });

    // The freed strip needs repainting
    IntRect kept = intersection(area, IntRect { area.location() + delta, area.size() });
    Region exposed { area };
    exposed.subtract(kept);
    for (auto& rect : exposed.rects())
        addDamage(rect);
    requestFrame();
}

// Moves the pixels in the buffer (device pixels). presented gets the area the
// host has to copy again.
void WebView::applyPendingScrolls(IntRect& presented)
{
    const size_t stride = static_cast<size_t>(m_pixelSize.width()) * 4;
    for (auto& [delta, area] : std::exchange(m_pendingScrolls, { })) {
        IntRect deviceArea = area;
        deviceArea.scale(m_deviceScaleFactor);
        deviceArea.intersect(IntRect { { }, m_pixelSize });
        int dx = std::lround(delta.width() * m_deviceScaleFactor);
        int dy = std::lround(delta.height() * m_deviceScaleFactor);
        IntRect target = intersection(deviceArea, IntRect { deviceArea.location() + IntSize { dx, dy }, deviceArea.size() });
        if (target.isEmpty())
            continue;
        if (m_gpuSurface) {
            // On the GPU: take the area as an image and put it back moved
            IntRect source = target;
            source.move(-dx, -dy);
            auto image = m_gpuSurface->makeImageSnapshot(SkIRect::MakeXYWH(source.x(), source.y(), source.width(), source.height()));
            if (image) {
                SkPaint paint;
                paint.setBlendMode(SkBlendMode::kSrc);
                m_gpuSurface->getCanvas()->drawImage(image, target.x(), target.y(), SkSamplingOptions { }, &paint);
            }
            presented.unite(deviceArea);
            continue;
        }
        auto pixels = m_pixels.mutableSpan();
        size_t rowBytes = static_cast<size_t>(target.width()) * 4;
        auto copyRow = [&](int y) {
            size_t to = static_cast<size_t>(y) * stride + static_cast<size_t>(target.x()) * 4;
            size_t from = static_cast<size_t>(y - dy) * stride + static_cast<size_t>(target.x() - dx) * 4;
            memmove(pixels.data() + to, pixels.data() + from, rowBytes);
        };
        // When moving down copy from the bottom, otherwise we overwrite the source
        if (dy > 0) {
            for (int y = target.maxY() - 1; y >= target.y(); --y)
                copyRow(y);
        } else {
            for (int y = target.y(); y < target.maxY(); ++y)
                copyRow(y);
        }
        presented.unite(deviceArea);
        for (FloatRect hole : VideoOverlay::moveHoles(m_id, deviceArea, { dx, dy })) {
            hole.scale(1 / m_deviceScaleFactor);
            m_damage.unite(enclosingIntRect(hole));
        }
    }
}

void WebView::requestFrame()
{
    if (std::exchange(m_frameRequested, true) || !m_visible)
        return;
    requestFrameFromHost(m_id);
}

void WebView::scheduleRenderingUpdate()
{
    m_renderingUpdateRequested = true;
    requestFrame();
    if (!std::exchange(m_stallCheckPending, true)) {
        m_renderingUpdatesAtStallCheck = m_renderingUpdates;
        RunLoop::mainSingleton().dispatchAfter(2_s, [id = m_id] {
            if (auto* view = fromID(id))
                view->checkRenderingStall();
        });
    }
}

void WebView::checkRenderingStall()
{
    m_stallCheckPending = false;
    if (!m_renderingUpdateRequested)
        return;
    if (m_renderingUpdates != m_renderingUpdatesAtStallCheck || !m_visible || m_dialogBlocks) {
        m_stallChecksMissed = 0;
        scheduleRenderingUpdate();
        return;
    }
    // Once can be a busy engine thread (the check came late)
    if (++m_stallChecksMissed >= 2 && !std::exchange(m_stallLogged, true)) {
        log("View %d: no rendering update for 2 s (frame requested %d, in flight %d, compositing %d, frame missed %d, %s)", m_id, m_frameRequested, m_frameInFlight,
            m_compositing, m_compositedFrameMissed, m_layerTreeHost ? m_layerTreeHost->stallState().utf8().data() : "no layers");
    }
    // Rare: the view waited for the compositor while it had nothing of ours pending and no answer
    // on the way. Go on as if it had answered, else the page gets no rendering update any more.
    if (m_stallChecksMissed >= 2 && m_compositing && m_layerTreeHost && m_layerTreeHost->compositorIdleWhileWaiting()) {
        log("View %d: the compositor's answer got lost, going on", m_id);
        didComposite();
    }
    m_frameRequested = false;
    scheduleRenderingUpdate();
}

// Before the first paint: whether the page hides all of its content
static bool pageHidesItself(LocalFrame* frame)
{
    RefPtr document = frame ? frame->document() : nullptr;
    if (!document)
        return false;
    auto hides = [](Element* element) {
        CheckedPtr renderer = element ? element->renderer() : nullptr;
        return renderer && (!renderer->opacity() || renderer->style().usedVisibility() != Visibility::Visible);
    };
    return hides(document->documentElement()) || hides(document->body());
}

// The view whose page has not painted because it hides itself, as of its last rendering update
static int s_viewHidingItself;

void WebView::renderingUpdateEnded(MonotonicTime start)
{
    if (m_earlyWheels)
        resumeWheelEventsAfterLayout();
    FrameLoaderClient::updatePDFs(*this);
    m_renderingUpdatedAt = MonotonicTime::now();
    m_renderingUpdateTime = m_renderingUpdatedAt - start;
    if (m_accessibilityTree)
        m_accessibilityTree->changed();
    if (m_firstPaint == FirstPaint::WaitingForLayout && engineConfig().firstPaintEarly && pageHidesItself(mainFrame()))
        s_viewHidingItself = m_id;
    else if (s_viewHidingItself == m_id)
        s_viewHidingItself = 0;
}

bool WebView::hiddenPageMayShow()
{
    auto* view = s_viewHidingItself ? fromID(s_viewHidingItself) : nullptr;
    return view && view->updateBeforeWaitingTasks();
}

bool WebView::updateBeforeWaitingTasks()
{
    // The waiting tasks get at least as much time as such updates
    static constexpr Seconds shortUpdate = 4_ms;
    if (m_firstPaint != FirstPaint::WaitingForLayout || !m_visible || m_inRenderingUpdate || m_updateAhead)
        return false;
    RefPtr frame = mainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    if (!document || !document->needsStyleRecalc() || MonotonicTime::now() - m_renderingUpdatedAt < m_renderingUpdateTime - shortUpdate)
        return false;
    m_updateAhead = true;
    scheduleRenderingUpdate();
    runFrameAnswerOnEngineThread([id = m_id] {
        if (auto* view = fromID(id)) {
            view->m_updateAhead = false;
            view->presentIfNeeded();
        }
    });
    return true;
}

void WebView::requestComposite()
{
    requestFrame();
}

GraphicsLayerFactory* WebView::graphicsLayerFactory() const
{
    return m_compositing ? m_layerTreeHost.get() : nullptr;
}

void WebView::attachRootGraphicsLayer(GraphicsLayer* layer)
{
    if (m_layerTreeHost) {
        // A page that goes into the back/forward cache loses its layers before the commit
        if (!layer)
            holdLastFrame();
        m_layerTreeHost->setRootCompositingLayer(layer);
        return;
    }
    // Not expected: view transitions made layers here (#306) and no longer do (patch 0248, #863).
    // Should another way be left, renderFrame paints them flattened into the view
    if (layer && !m_layersWithoutCompositor)
        log("View %d: layers without the compositor, painted flattened", m_id);
    m_layersWithoutCompositor = layer;
    addDamage(IntRect { { }, m_size });
}

void WebView::attachViewOverlayGraphicsLayer(GraphicsLayer* layer)
{
    if (m_layerTreeHost)
        m_layerTreeHost->setViewOverlayRootLayer(layer);
}

// Back to painting without layers (GPU lost). WebCore tears down the layers,
// the compositor stays until the end of the view (the layers point to it).
void WebView::stopCompositing()
{
    if (!m_compositing)
        return;
    debugLog("View %d: compositing off", m_id);
    m_compositing = false;
    if (m_layerTreeHost)
        m_layerTreeHost->detachScene();
    auto& settings = m_page->settings();
    settings.setForceCompositingMode(false);
    settings.setAcceleratedCompositingEnabled(false);
    settings.setAcceleratedCompositingForFixedPositionEnabled(false);
#if ENABLE(ASYNC_SCROLLING) && ENABLE(SCROLLING_THREAD)
    // Without layers the engine thread scrolls again
    settings.setAsyncFrameScrollingEnabled(false);
    settings.setAsyncOverflowScrollingEnabled(false);
    Scrolling::stopForView(m_id);
#endif
    // Otherwise the setting only takes effect with the next real change to
    // style or layout: end compositing in all frames right away
    for (RefPtr<Frame> frame = m_page->mainFrame(); frame; frame = frame->tree().traverseNext()) {
        RefPtr localFrame = dynamicDowncast<LocalFrame>(*frame);
        if (CheckedPtr renderView = localFrame ? localFrame->contentRenderer() : nullptr) {
            auto& compositor = renderView->compositor();
            compositor.willRecalcStyle(); // reads the settings again
            // Tear down the layer backings, otherwise WebCore does not paint their content itself
            compositor.clearBackingForAllLayers();
            compositor.enableCompositingMode(false);
        }
    }
    m_page->setNeedsRecalcStyleInAllFrames();
    m_repaintAfterCompositingStopped = true;
    addDamage(IntRect { { }, m_size });
    scheduleRenderingUpdate();
}

// Like WebKit2 (LayerTreeHost::updateRendering): rendering update and the
// layer state to the compositor thread. It shows the frame itself and reports
// back with didComposite(); only then the next rendering update comes.
bool WebView::renderCompositedFrame(IntRect*)
{
    auto& host = *m_layerTreeHost;
    if (std::exchange(m_needsFullPresent, false))
        host.forceRepaint();
    if (!m_renderingUpdateRequested)
        return false;
    if (host.isWaitingForCompositor()) {
        // The frame comes before the compositor showed the last one (engine
        // busy): didComposite catches up instead of waiting for a new one
        m_compositedFrameMissed = true;
        return false;
    }
    auto start = MonotonicTime::now();
    m_renderingUpdateRequested = false;
    ++m_renderingUpdates;
    ++s_renderingUpdateCount;
    {
        SetForScope inRenderingUpdate(m_inRenderingUpdate, true);
        m_page->updateRendering();
        m_page->finalizeRenderingUpdate({ FinalizeRenderingUpdateFlags::ApplyScrollingTreeLayerPositions });
    }
    renderingUpdateEnded(start);
    m_touchSelection.update(*m_page);
    // The compositor keeps showing the page left; the layers keep their state until the flush
    // after the hold
    if (m_paintHeld) {
        m_page->didUpdateRendering();
        host.updateShowsOldState();
        didComposite();
        return false;
    }
    bool firstPaint = m_firstPaint == FirstPaint::WaitingForUpdate;
    if (firstPaint)
        debugLog("View %d: first paint goes to the compositor", m_id);
    host.flush(firstPaint);
    if (firstPaint && host.isWaitingForCompositor())
        m_firstPaint = FirstPaint::None;
    m_page->didUpdateRendering();
    host.updateShowsOldState();
    // Nothing to show: the frame is "done" anyway
    if (!host.isWaitingForCompositor())
        didComposite();
    auto milliseconds = (MonotonicTime::now() - start).milliseconds();
    if (milliseconds > 30)
        debugLog("View %d: rendering update %.0f ms", m_id, milliseconds);
    return false;
}

void WebView::didComposite()
{
    m_frameDueSinceShown = false;
    if (m_layerTreeHost)
        m_layerTreeHost->didComposite();
    m_page->didCompleteRenderingUpdateDisplay();
    m_page->didCompleteRenderingFrame();
    if (std::exchange(m_compositedFrameMissed, false))
        presentIfNeeded();
    else if (m_renderingUpdateRequested)
        requestComposite();
}

// The compositor thread lost its GPU: keep painting without layers
void WebView::compositorLost()
{
    if (m_layerTreeHost)
        m_layerTreeHost->didComposite();
    stopCompositing();
}

bool WebView::renderFrame(IntRect* dirtyOut)
{
    m_frameRequested = false;
    if (m_compositing)
        return renderCompositedFrame(dirtyOut);
    auto start = MonotonicTime::now();

    // After the frame like WebKit2: work WebCore defers until then (media controls)
    bool renderingUpdated = std::exchange(m_renderingUpdateRequested, false);
    auto didUpdateRendering = makeScopeExit([&] {
        if (renderingUpdated)
            m_page->didUpdateRendering();
    });
    if (renderingUpdated) {
        ++m_renderingUpdates;
        ++s_renderingUpdateCount;
        // requestAnimationFrame callbacks, animations, style, layout, ...
        m_page->updateRendering();
        m_page->finalizeRenderingUpdate({ });
        renderingUpdateEnded(start);
        m_touchSelection.update(*m_page);
        // Changes inside layers damage only the layers
        if (m_layersWithoutCompositor)
            addDamage(IntRect { { }, m_size });
        // After stopCompositing: as long as WebCore still has layers it does
        // not paint the content itself. Once they are gone, repaint everything.
        if (m_repaintAfterCompositingStopped) {
            RefPtr frameView = mainFrameView();
            CheckedPtr renderView = frameView ? frameView->renderView() : nullptr;
            if (renderView && !renderView->usesCompositing()) {
                m_repaintAfterCompositingStopped = false;
                addDamage(IntRect { { }, m_size });
            } else
                scheduleRenderingUpdate();
        }
    }

    RefPtr view = mainFrameView();
    if (!view)
        return false;
    view->updateLayoutAndStyleIfNeededRecursive();
    auto layoutDone = MonotonicTime::now();
    // The buffer keeps the page left, the damage waits for the end of the hold
    if (m_paintHeld)
        return false;

    // On the GPU Skia creates textures (images) already while painting: the
    // own GL context has to be current the whole time
    std::optional<Gpu::Scope> gpuScope;
    if (m_gpuSurface)
        gpuScope.emplace();

    IntRect presented;
    applyPendingScrolls(presented);
    if (std::exchange(m_needsFullPresent, false))
        presented = IntRect { { }, m_pixelSize };

    if (m_damage.isEmpty() && presented.isEmpty())
        return false;

    auto damage = std::exchange(m_damage, Region { });
    SkCanvas* canvas = m_gpuSurface ? m_gpuSurface->getCanvas() : m_surface->getCanvas();
    auto paintBehavior = view->paintBehavior();
    if (m_layersWithoutCompositor)
        view->setPaintBehavior(paintBehavior | PaintBehavior::FlattenCompositingLayers);
    auto restorePaintBehavior = makeScopeExit([&] {
        view->setPaintBehavior(paintBehavior);
    });
    // Videos the host shows behind the canvas clear their holes into the frame
    std::optional<VideoOverlay::Frame> videoFrame;
    if (!m_gpuSurface)
        videoFrame.emplace(m_id, *canvas, m_pixels.span().data());
    Region painted;
    for (auto& rect : damage.rects()) {
        FloatRect device = rect;
        device.scale(m_deviceScaleFactor);
        painted.unite(enclosingIntRect(device));
        canvas->save();
        canvas->scale(m_deviceScaleFactor, m_deviceScaleFactor);
        canvas->clipRect(SkRect::MakeXYWH(rect.x(), rect.y(), rect.width(), rect.height()));
        canvas->drawColor(SK_ColorWHITE);
        GraphicsContextSkia context(*canvas, RenderingMode::Unaccelerated, RenderingPurpose::Unspecified);
        view->paint(context, rect);
        canvas->restore();
    }
    if (videoFrame)
        videoFrame->shown(&painted);

    m_page->didCompleteRenderingUpdateDisplay();
    m_page->didCompleteRenderingFrame();
    if (m_firstPaint == FirstPaint::WaitingForUpdate) {
        m_firstPaint = FirstPaint::None;
        firstPaintShown(m_id);
    }

    auto end = MonotonicTime::now();
    if ((end - start).milliseconds() > 30)
        debugLog("View %d: frame %.0f ms (layout %.0f ms, paint %.0f ms)", m_id, (end - start).milliseconds(), (layoutDone - start).milliseconds(), (end - layoutDone).milliseconds());

    if (dirtyOut) {
        IntRect bounds = damage.bounds();
        if (!bounds.isEmpty()) {
            bounds.scale(m_deviceScaleFactor);
            bounds.inflate(1);
        }
        bounds.unite(presented);
        *dirtyOut = intersection(bounds, IntRect { { }, m_pixelSize });
    }
    return true;
}

void WebView::presentIfNeeded()
{
    // A frame can run long callbacks of the page. Let waiting input go first,
    // but give the frame its turn even if more input arrives meanwhile.
    if (!m_frameDueSinceShown && userWorkWaiting()) {
        if (!std::exchange(m_frameAfterInput, true)) {
            runFrameAnswerOnEngineThread([id = m_id] {
                if (auto* view = fromID(id); view && std::exchange(view->m_frameAfterInput, false))
                    view->presentFrame();
            });
        }
        return;
    }
    m_frameAfterInput = false;
    presentFrame();
}

void WebView::presentFrame()
{
    // Hidden we do not paint, not even for a frame the host still sends from
    // before: setVisible(true) catches up. Blocked by a dialog: the rendering
    // update would run the waiting page's script (observers), runHeldCommands
    // catches up
    if (!m_visible || m_dialogBlocks) {
        m_frameRequested = true;
        return;
    }
    if (m_frameInFlight) {
        // The host still paints the last frame. As soon as it is done,
        // bl_frame_presented arrives and we are called again.
        m_frameRequested = true;
        return;
    }
    if (m_gpuSurface && !Gpu::context())
        dropGpuSurface();
    IntRect dirty;
    bool painted = renderFrame(&dirty);
    // Made, or nothing to make; with layers once the compositor has shown it (didComposite)
    if (!m_compositing || !m_layerTreeHost->isWaitingForCompositor())
        m_frameDueSinceShown = false;
    if (!painted)
        return;
    if (m_gpuSurface) {
        auto start = MonotonicTime::now();
        Gpu::Scope scope;
        if (scope && Gpu::present(m_id, *m_gpuSurface)) {
            auto milliseconds = (MonotonicTime::now() - start).milliseconds();
            if (milliseconds > 30)
                debugLog("View %d: GPU submit %.0f ms", m_id, milliseconds);
            return;
        }
        // Did not work (context gone): from now on on the CPU, everything in the next frame
        log("View %d: frame not brought to the GPU, painting on the CPU", m_id);
        dropGpuSurface();
        return;
    }
    // With the compositor thread its worker also shows the frames without
    // layers; until it is done the pixel buffer must not change. Without a
    // canvas there (the engine tests in node) the host gets the pixels.
    if (Compositor::isRunning() && m_canvasAttached) {
        m_frameInFlight = true;
        presentFrameOnCompositor(m_id, pixels(), m_pixelSize.width(), m_pixelSize.height(), dirty.x(), dirty.y(), dirty.width(), dirty.height());
        return;
    }
    // The worker may already have the canvas while canvasAttached() still waits
    // behind this frame. A 2D context now would rule out the GPU for good.
    if (m_canvasAttached && presentFrameInWorker(m_id, pixels(), m_pixelSize.width(), m_pixelSize.height(), dirty.x(), dirty.y(), dirty.width(), dirty.height()))
        return;
    m_frameInFlight = true;
    presentFrameToHost(m_id, pixels(), m_pixelSize.width(), m_pixelSize.height(), dirty.x(), dirty.y(), dirty.width(), dirty.height());
}

void WebView::canvasAttached()
{
    m_canvasAttached = true;
    createGpuSurfaceIfPossible();
    m_needsFullPresent = true;
    requestFrame();
}

static OptionSet<PlatformEvent::Modifier> modifiersFromBits(int bits)
{
    OptionSet<PlatformEvent::Modifier> modifiers;
    if (bits & 1)
        modifiers.add(PlatformEvent::Modifier::ShiftKey);
    if (bits & 2)
        modifiers.add(PlatformEvent::Modifier::ControlKey);
    if (bits & 4)
        modifiers.add(PlatformEvent::Modifier::AltKey);
    if (bits & 8)
        modifiers.add(PlatformEvent::Modifier::MetaKey);
    if (bits & 16)
        modifiers.add(PlatformEvent::Modifier::CapsLockKey);
    return modifiers;
}

namespace {
// buttons (MouseEvent.buttons, also PointerEvent.pressure) and movementX/Y come from the host
// (with pointer lock the only movement)
class MouseEventWasm final : public PlatformMouseEvent {
public:
    MouseEventWasm(const DoublePoint& position, const DoublePoint& screenPosition, MouseButton button, unsigned short buttons, PlatformEvent::Type type, int clickCount, OptionSet<PlatformEvent::Modifier> modifiers, DoublePoint movement, std::optional<PointerID> tapPointer = std::nullopt, MonotonicTime time = MonotonicTime::now())
        : PlatformMouseEvent(position, screenPosition, button, type, clickCount, modifiers, time, 0, tapPointer ? SyntheticClickType::OneFingerTap : SyntheticClickType::NoTap, MouseEventInputSource::UserDriven, tapPointer.value_or(mousePointerID))
    {
        m_buttons = buttons;
        m_movementDelta = movement;
        if (tapPointer)
            m_pointerType = touchPointerEventType();
    }

    void setCoalescedEvents(Vector<PlatformMouseEvent>&& events) { m_coalescedEvents = WTF::move(events); }
};
}

void WebView::mouseEvent(int type, int button, int buttons, double x, double y, int clickCount, int modifiers, double movementX, double movementY, std::optional<PointerID> tapPointer, std::span<const MouseMove> moves)
{
    RefPtr frame = mainFrame();
    if (!frame)
        return;
    MouseButton mouseButton = MouseButton::None;
    switch (button) {
    case 0: mouseButton = MouseButton::Left; break;
    case 1: mouseButton = MouseButton::Middle; break;
    case 2: mouseButton = MouseButton::Right; break;
    default: break;
    }
    PlatformEvent::Type eventType = type == 0 ? PlatformEvent::Type::MousePressed : type == 1 ? PlatformEvent::Type::MouseReleased : PlatformEvent::Type::MouseMoved;
    m_pointerIsTouch = tapPointer.has_value();

    // While the page drags something the mouse belongs to the drag (like a
    // system drag in Chrome: no mousemove/mouseup to the page)
    if (m_drag && m_drag->fromPage) {
        IntPoint point { static_cast<int>(x), static_cast<int>(y) };
        if (eventType == PlatformEvent::Type::MouseReleased)
            endDrag(point, true, modifiers);
        else if (eventType == PlatformEvent::Type::MouseMoved && mouseButton == MouseButton::None)
            endDrag(point, false, modifiers); // button released outside of the canvas
        else if (eventType == PlatformEvent::Type::MouseMoved)
            updateDrag(point, modifiers);
        return;
    }

    DoublePoint position { x, y };
    MouseEventWasm event { position, ScreenGeometry::toScreen(m_id, position), mouseButton, static_cast<unsigned short>(buttons), eventType, clickCount, modifiersFromBits(modifiers), { movementX, movementY }, tapPointer, moves.empty() ? MonotonicTime::now() : moves.back().time };
    // A trusted pointermove has at least one coalesced event (Pointer Events 3): the moves it
    // stands for, like WebKit2's WebPageProxy and Blink, else itself
    if (eventType == PlatformEvent::Type::MouseMoved) {
        auto coalesced = WTF::map(moves, [&](auto& move) -> PlatformMouseEvent {
            DoublePoint point { move.x, move.y };
            return MouseEventWasm { point, ScreenGeometry::toScreen(m_id, point), mouseButton, static_cast<unsigned short>(buttons), eventType, 0, modifiersFromBits(modifiers), { move.movementX, move.movementY }, tapPointer, move.time };
        });
        if (coalesced.isEmpty())
            coalesced.append(event);
        event.setCoalescedEvents(WTF::move(coalesced));
    }

    auto& handler = frame->eventHandler();
    switch (eventType) {
    case PlatformEvent::Type::MousePressed:
        // The click comes with the release, about 0.1 s later: the connection starts now
        if (mouseButton == MouseButton::Left && !m_hoveredLink.isEmpty())
            preconnect(URL { m_hoveredLink });
        handler.handleMousePressEvent(event);
        break;
    case PlatformEvent::Type::MouseReleased:
        handler.handleMouseReleaseEvent(event);
        break;
    default:
        handler.mouseMoved(event);
        break;
    }
}

// ------------------------------------------------------------ Drag and drop

// effectAllowed of HTML drag and drop for the operations of a drag
static ASCIILiteral effectAllowed(OptionSet<DragOperation> operations)
{
    bool copy = operations.contains(DragOperation::Copy);
    bool link = operations.contains(DragOperation::Link);
    bool move = operations.containsAny({ DragOperation::Move, DragOperation::Generic });
    if (copy && link && move)
        return "all"_s;
    if (copy && link)
        return "copyLink"_s;
    if (copy && move)
        return "copyMove"_s;
    if (link && move)
        return "linkMove"_s;
    return copy ? "copy"_s : link ? "link"_s : move ? "move"_s : "none"_s;
}

// The host gets the data of a drag from the page, which may leave the view for the
// elements around it (packages/core/src/drag-out.ts), like a system drag in Chrome
void WebView::startPageDrag(Ref<WasmPlatform::DragContent>&& content, OptionSet<DragOperation> sourceOperations)
{
    cancelDrag();
    auto items = JSON::Array::create();
    for (auto& [type, value] : content->strings) {
        auto item = JSON::Object::create();
        item->setString("type"_s, type);
        item->setString("data"_s, value);
        items->pushObject(WTF::move(item));
    }
    auto event = JSON::Object::create();
    event->setArray("items"_s, WTF::move(items));
    event->setString("effectAllowed"_s, effectAllowed(sourceOperations));
    m_drag = DragSession { WTF::move(content), true, sourceOperations, std::nullopt };
    notifyHost(m_id, "page-drag-start", event->toJSONString());
}

void WebView::updateDrag(IntPoint point, int modifiers)
{
    RefPtr frame = mainFrame();
    if (!frame || !m_drag)
        return;
    OptionSet<DragApplicationFlags> flags;
    if (m_drag->fromPage)
        flags.add(DragApplicationFlags::IsSource);
    if (modifiers & 2)
        flags.add(DragApplicationFlags::IsCopyKeyDown);
    // Without "Load": files or links from the host do not open the file
    // instead of the page
    DragData dragData { m_drag->content.ptr(), point, flooredIntPoint(ScreenGeometry::toScreen(m_id, point)), m_drag->sourceOperations, flags, { DragDestinationAction::DHTML, DragDestinationAction::Edit }, m_page->identifier() };
    m_drag->lastPoint = point;
    auto result = m_page->dragController().dragEnteredOrUpdated(*frame, WTF::move(dragData));
    if (m_drag) {
        auto* operation = std::get_if<std::optional<DragOperation>>(&result);
        m_drag->operation = operation ? *operation : std::nullopt;
    }
}

void WebView::endDrag(IntPoint point, bool drop, int modifiers)
{
    RefPtr frame = mainFrame();
    if (!frame || !m_drag)
        return;
    auto session = WTF::move(*m_drag);
    m_drag.reset();
    OptionSet<DragApplicationFlags> flags;
    if (session.fromPage)
        flags.add(DragApplicationFlags::IsSource);
    if (modifiers & 2)
        flags.add(DragApplicationFlags::IsCopyKeyDown);
    DragData dragData { session.content.ptr(), point, flooredIntPoint(ScreenGeometry::toScreen(m_id, point)), session.sourceOperations, flags, { DragDestinationAction::DHTML, DragDestinationAction::Edit }, m_page->identifier() };
    bool dropped = drop && session.operation;
    if (dropped)
        m_page->dragController().performDragOperation(WTF::move(dragData), *frame);
    else
        m_page->dragController().dragExited(*frame, WTF::move(dragData));
    finishDrag(session, point, modifiers, dropped ? session.operation : std::nullopt);
}

// The host dropped the page's drag on one of its elements outside the view
// (bl_drag phase 3): the page's drop target only sees it leave
void WebView::dropOutside(std::optional<DragOperation> operation)
{
    RefPtr frame = mainFrame();
    if (!frame || !m_drag || !m_drag->fromPage)
        return;
    auto session = WTF::move(*m_drag);
    m_drag.reset();
    DragData dragData { session.content.ptr(), session.lastPoint, flooredIntPoint(ScreenGeometry::toScreen(m_id, session.lastPoint)), session.sourceOperations, { DragApplicationFlags::IsSource }, { DragDestinationAction::DHTML, DragDestinationAction::Edit }, m_page->identifier() };
    m_page->dragController().dragExited(*frame, WTF::move(dragData));
    finishDrag(session, session.lastPoint, 0, operation);
}

void WebView::finishDrag(const DragSession& session, IntPoint point, int modifiers, std::optional<DragOperation> result)
{
    m_page->dragController().dragEnded();
    if (!session.fromPage)
        return;
    // dragend to the source, with the result (dropEffect)
    if (RefPtr frame = mainFrame()) {
        DoublePoint position { static_cast<double>(point.x()), static_cast<double>(point.y()) };
        MouseEventWasm event { position, ScreenGeometry::toScreen(m_id, position), MouseButton::Left, 0, PlatformEvent::Type::MouseMoved, 0, modifiersFromBits(modifiers), { } };
        frame->eventHandler().dragSourceEndedAt(event, result ? OptionSet<DragOperation> { *result } : OptionSet<DragOperation> { });
    }
    notifyHost(m_id, "page-drag-end");
}

void WebView::cancelDrag()
{
    if (m_drag)
        endDrag({ }, false, 0);
}

// Dragging from the host: data = {"text":..,"html":..,"uriList":..,"files":[paths],"fileCount":n};
// phase 3 ends the page's own drag outside the view: data = {"dropEffect":..}.
// While dragging over the page the host only knows the types and the number of
// files (as Chrome also shows them to the page), on drop everything.
void WebView::hostDrag(int phase, double x, double y, int modifiers, const String& data)
{
    IntPoint point { static_cast<int>(x), static_cast<int>(y) };
    if (phase == 3) {
        auto value = JSON::Value::parseJSON(data);
        auto object = value ? value->asObject() : nullptr;
        auto effect = object ? object->getString("dropEffect"_s) : String();
        dropOutside(effect == "copy"_s ? std::optional { DragOperation::Copy } : effect == "link"_s ? std::optional { DragOperation::Link } : effect == "move"_s ? std::optional { DragOperation::Move } : std::nullopt);
        return;
    }
    if (m_drag && m_drag->fromPage)
        return;
    if (phase == 1) {
        if (m_drag)
            endDrag(point, false, modifiers);
        return;
    }
    auto content = WasmPlatform::DragContent::create();
    auto value = JSON::Value::parseJSON(data);
    if (auto object = value ? value->asObject() : nullptr) {
        for (auto type : { "text/plain"_s, "text/html"_s, "text/uri-list"_s }) {
            auto key = type == "text/plain"_s ? "text"_s : type == "text/html"_s ? "html"_s : "uriList"_s;
            auto string = object->getString(key);
            if (!string.isNull())
                content->setString(type, string);
        }
        if (auto files = object->getArray("files"_s)) {
            for (auto& file : *files)
                content->files.append(file->asString());
        }
        content->fileCount = std::max<unsigned>(object->getInteger("fileCount"_s).value_or(0), content->files.size());
    }
    if (!m_drag)
        m_drag = DragSession { WTF::move(content), false, { DragOperation::Copy, DragOperation::Link, DragOperation::Generic }, std::nullopt };
    else
        m_drag->content = WTF::move(content);
    updateDrag(point, modifiers);
    if (phase == 2)
        endDrag(point, true, modifiers);
}

PlatformWheelEvent WebView::makeWheelEvent(int id, double x, double y, double deltaX, double deltaY, double wheelDeltaX, double wheelDeltaY, int modifiers)
{
    IntPoint position { static_cast<int>(x), static_cast<int>(y) };
    auto screenPosition = flooredIntPoint(ScreenGeometry::toScreen(id, position));
    // DOM: deltaY > 0 means scroll down. WebCore: inverted sign. Pages read the ticks as
    // wheelDelta (120 per tick): take the host's own, its ratio to the delta differs by
    // platform (Chrome 1.2 on Windows and Linux, 3 on macOS); 40 pixels per tick without.
    auto ticks = [](double wheelDelta, double delta) { return static_cast<float>(wheelDelta ? wheelDelta / 120 : -delta / 40); };
    return { position, screenPosition, static_cast<float>(-deltaX), static_cast<float>(-deltaY), ticks(wheelDeltaX, deltaX), ticks(wheelDeltaY, deltaY),
        PlatformWheelEventGranularity::ScrollByPixelWheelEvent, !!(modifiers & 1), !!(modifiers & 2), !!(modifiers & 4), !!(modifiers & 8) };
}

namespace {
// A scroll gesture with precise deltas like a touchpad's: no snapping while the finger moves, and
// at its end WebCore either snaps (to the nearest point, or the next one in the direction of a
// fling) or flings itself (ScrollAnimationKinetic). Like the touch scrolling of WebKitGTK the
// velocity of the fling goes in the deltas of the event that turns into momentum
class TouchScrollEvent final : public PlatformWheelEvent {
public:
    TouchScrollEvent(double x, double y, double deltaX, double deltaY, int phase)
        : PlatformWheelEvent(IntPoint { static_cast<int>(x), static_cast<int>(y) }, IntPoint { static_cast<int>(x), static_cast<int>(y) },
            static_cast<float>(-deltaX), static_cast<float>(-deltaY), 0, 0, PlatformWheelEventGranularity::ScrollByPixelWheelEvent, false, false, false, false)
    {
        m_hasPreciseScrollingDeltas = true;
        switch (phase) {
        case 0:
            m_deltaX = m_deltaY = 0;
            m_phase = PlatformWheelEventPhase::MayBegin;
            break;
        case 1:
            m_phase = PlatformWheelEventPhase::Began;
            break;
        case 2:
            m_phase = PlatformWheelEventPhase::Changed;
            break;
        default:
            // Where a fling of this velocity would end (snap points in its direction), and the velocity
            m_deltaX = static_cast<float>(-deltaX * flingProjection);
            m_deltaY = static_cast<float>(-deltaY * flingProjection);
            m_wheelTicksX = static_cast<float>(deltaX);
            m_wheelTicksY = static_cast<float>(deltaY);
            m_momentumPhase = PlatformWheelEventPhase::Began;
            break;
        }
    }

private:
    static constexpr double flingProjection = 0.325;
};
}

PlatformWheelEvent WebView::makeTouchScrollEvent(double x, double y, double deltaX, double deltaY, int phase)
{
    return TouchScrollEvent { x, y, deltaX, deltaY, phase };
}

// A wheel after commit belongs to the new document. A partial page can already
// scroll before it qualifies as visually non-empty (e.g. during history restore).
void WebView::resumeWheelEventsAfterLayout()
{
    if (m_isLoading && m_firstPaint == FirstPaint::WaitingForLayout) {
        RefPtr frame = mainFrame();
        RefPtr document = frame ? frame->document() : nullptr;
        RefPtr view = frame ? frame->view() : nullptr;
        if (!view || !view->didFirstLayout() || !document || !document->body() || !document->haveStylesheetsLoaded())
            return;
    }
    Scrolling::setWaitingForLayout(m_id, false);
    auto events = std::exchange(m_earlyWheels, std::nullopt);
    if (events->isEmpty())
        return;
    // Page listeners must run outside the rendering update and only in this document.
    RefPtr frame = mainFrame();
    WeakPtr<Document, WeakPtrImplWithEventTargetData> document = frame ? frame->document() : nullptr;
    runNextOnEngineThread([id = m_id, document, events = WTF::move(*events)] {
        for (auto& event : events) {
            RefPtr view = fromID(id);
            RefPtr frame = view ? view->mainFrame() : nullptr;
            if (!frame || !document || frame->document() != document.get())
                return;
            view->dispatchWheelEvent(event, { WheelEventProcessingSteps::SynchronousScrolling, WheelEventProcessingSteps::BlockingDOMEventDispatch });
        }
    });
}

void WebView::wheelEvent(double x, double y, double deltaX, double deltaY, double wheelDeltaX, double wheelDeltaY, int modifiers)
{
    dispatchWheelEvent(makeWheelEvent(m_id, x, y, deltaX, deltaY, wheelDeltaX, wheelDeltaY, modifiers), { WheelEventProcessingSteps::SynchronousScrolling, WheelEventProcessingSteps::BlockingDOMEventDispatch });
}

void WebView::dispatchWheelEvent(const PlatformWheelEvent& event, OptionSet<WheelEventProcessingSteps> steps)
{
    RefPtr frame = mainFrame();
    if (!frame || m_dialogBlocks)
        return;
    if (m_earlyWheels && steps.contains(WheelEventProcessingSteps::SynchronousScrolling)) {
        // About two seconds of a wheel. Where the layout never comes nothing should pile up
        if (m_earlyWheels->size() < 128)
            m_earlyWheels->append(event);
        return;
    }
    frame->eventHandler().handleWheelEvent(event, steps);
}

// The scrollable boxes under the point from the inside out, then the frame: the default action
// of a wheel event (EventHandler::handleWheelEventInAppropriateEnclosingBox), without the event
static bool scrollUnderFinger(LocalFrame& frame, const PlatformWheelEvent& event)
{
    RefPtr view = frame.view();
    RefPtr document = frame.document();
    if (!view || !document)
        return false;
    DoublePoint position = event.position();
    HitTestResult result(view->windowToContents(flooredIntPoint(position)));
    document->hitTest(HitTestRequest(), result);
    RefPtr node = result.innerNode();
    if (node && result.isOverWidget()) {
        if (CheckedPtr widget = dynamicDowncast<RenderWidget>(node->renderer())) {
            if (RefPtr subframeView = dynamicDowncast<LocalFrameView>(widget->widget()); subframeView && scrollUnderFinger(subframeView->frame(), event))
                return true;
        }
    }
    auto delta = event.delta();
    auto scroll = [&](ScrollableArea& area) {
        // The start of a gesture has no delta (it stops a fling)
        bool canScroll = delta.isZero();
        for (auto axis : { ScrollEventAxis::Vertical, ScrollEventAxis::Horizontal }) {
            if (auto side = ScrollableArea::targetSideForScrollDelta(-delta, axis); side && !area.isPinnedOnSide(*side))
                canScroll = true;
        }
        return canScroll && area.handleWheelEventForScrolling(event.copyWithDeltaAndVelocity(delta, { }), std::nullopt);
    };
    for (CheckedPtr<RenderBox> box = node && node->renderer() ? &node->renderer()->enclosingBox() : nullptr; box && !box->isRenderView(); box = box->containingBlock()) {
        ScrollableArea* area = nullptr;
        if (auto* listBox = dynamicDowncast<RenderListBox>(*box))
            area = listBox;
        else if (box->hasLayer())
            area = box->layer()->scrollableArea();
        if (!area)
            continue;
        if (scroll(*area))
            return true;
        delta = area->deltaForPropagation(delta);
        if (area->shouldBlockScrollPropagation(delta))
            return true;
    }
    return scroll(*view);
}

void WebView::touchScroll(const PlatformWheelEvent& event)
{
    if (RefPtr frame = m_dialogBlocks ? nullptr : mainFrame())
        scrollUnderFinger(*frame, event);
}

void WebView::zoomWheelEvent(const PlatformWheelEvent& event, bool cancelable)
{
    bool consumed = false;
    if (RefPtr frame = m_dialogBlocks ? nullptr : mainFrame()) {
        auto handling = frame->eventHandler().handleWheelEvent(event, { cancelable ? WheelEventProcessingSteps::BlockingDOMEventDispatch : WheelEventProcessingSteps::NonBlockingDOMEventDispatch }).second;
        consumed = handling.contains(EventHandling::DefaultPrevented);
    }
    if (cancelable)
        notifyHost(m_id, "wheel-result", consumed ? "{\"consumed\":true}"_s : "{\"consumed\":false}"_s);
}

RefPtr<ScrollingCoordinator> WebView::createScrollingCoordinator(Page& page) const
{
#if ENABLE(ASYNC_SCROLLING) && ENABLE(SCROLLING_THREAD)
    if (m_compositing)
        return ScrollingCoordinatorWasm::create(page, m_id);
#else
    UNUSED_PARAM(page);
#endif
    return nullptr;
}

#if ENABLE(TOUCH_EVENTS)
namespace {
// PlatformTouchEvent/-Point only have protected fields, the ports fill them themselves
class TouchPointWasm final : public PlatformTouchPoint {
public:
    TouchPointWasm(unsigned id, State state, DoublePoint position, DoublePoint screenPosition, DoubleSize radius, float force)
    {
        m_id = id;
        m_state = state;
        m_pos = position;
        m_screenPos = screenPosition;
        m_radius = radius;
        m_rotationAngle = 0;
        m_twist = 0;
        m_force = force;
    }
};

class TouchEventWasm final : public PlatformTouchEvent {
public:
    TouchEventWasm(PlatformEvent::Type type, Vector<PlatformTouchPoint>&& points, OptionSet<PlatformEvent::Modifier> modifiers, MonotonicTime time)
    {
        m_type = type;
        m_touchPoints = WTF::move(points);
        m_modifiers = modifiers;
        m_timestamp = time;
    }

    void setCoalescedEvents(Vector<PlatformTouchEvent>&& events) { m_coalescedEvents = WTF::move(events); }
};

// CSS touch-action at the point: what the browser may do with the fingers there (scroll along
// an axis, zoom the view), the rest is the page's
struct TouchActions {
    bool panX { true };
    bool panY { true };
    bool pinchZoom { true };
};

// What a finger that goes down at the point reaches: the document its events go to until it
// lifts, and the touch-action there. Its hit test brings the page's style and layout up to date,
// which the touchstart's own hit test right after needs too: one forced update per touch.
struct TouchStart {
    RefPtr<Document> document;
    TouchActions allowed;
};

TouchStart touchStartAt(LocalFrame& frame, DoublePoint point)
{
    RefPtr view = frame.view();
    if (!view)
        return { };
    auto result = frame.eventHandler().hitTestResultAtPoint(LayoutPoint(view->windowToContents(flooredIntPoint(point))), { HitTestRequest::Type::ReadOnly, HitTestRequest::Type::AllowChildFrameContent });
    RefPtr node = result.innerNode();
    if (!node)
        return { };
    TouchStart start { &node->document(), { } };
    CheckedPtr renderer = node->renderer();
    if (!renderer)
        return start;
    auto touchAction = renderer->style().usedTouchAction();
    if (touchAction.isAuto() || touchAction.isManipulation())
        return start;
    auto values = touchAction.tryEnumSet();
    if (!values)
        start.allowed = { false, false, false };
    else
        start.allowed = { values->contains(Style::TouchActionValue::PanX), values->contains(Style::TouchActionValue::PanY), values->contains(Style::TouchActionValue::PinchZoom) };
    return start;
}
}
#endif

// Touch (Chromebooks): type 0 start, 1 move, 2 end, 3 cancel. Points as JSON
// [{id, x, y, state, rx, ry, force, moves}], state like PlatformTouchPoint::State, moves of a
// moved point the host's moves it stands for, if several (bl_touch in engine/abi.json).
// The host learns whether the page handled the event (then no scrolling) and on
// start whether touch-action at the new points allows pinch zoom. The click of a
// tap follows the end at once, in the same task like in a browser: otherwise the
// page's reaction to the touch (Google opens its suggestions when the field gets
// focus on touchend) was already there and took the click.
// Only a finger that goes down is hit tested: the events of the others go where theirs went
// (the touch target, the pointer captured by its pointerdown target, patch 0180), like in Chrome.
Vector<DoublePoint> WebView::pressedTouchPoints(const String& json)
{
    Vector<DoublePoint> points;
    auto value = JSON::Value::parseJSON(json);
    auto array = value ? value->asArray() : nullptr;
    if (!array)
        return points;
    for (auto& item : *array) {
        auto point = item->asObject();
        if (point && point->getInteger("state"_s).value_or(0) == static_cast<int>(PlatformTouchPoint::State::TouchPressed))
            points.append({ point->getDouble("x"_s).value_or(0), point->getDouble("y"_s).value_or(0) });
    }
    return points;
}

Vector<Ref<Document>> WebView::touchDocuments() const
{
    Vector<Ref<Document>> documents;
    for (auto& [pointer, document] : m_touchDocuments) {
        if (document)
            documents.append(*document);
    }
    return documents;
}

void WebView::touchEvent(int type, const String& json, int modifiers, bool tap)
{
#if ENABLE(TOUCH_EVENTS)
    RefPtr frame = mainFrame();
    auto value = JSON::Value::parseJSON(json);
    auto array = value ? value->asArray() : nullptr;
    if (!frame || !array)
        return;
    Vector<PlatformTouchPoint> points;
    TouchActions allowed;
    std::optional<DoublePoint> released;
    std::optional<PointerID> releasedPointer;
    Vector<PointerID> ended;
    auto touchPoint = [&](JSON::Object& point, unsigned id, PlatformTouchPoint::State state) {
        DoublePoint position { point.getDouble("x"_s).value_or(0), point.getDouble("y"_s).value_or(0) };
        return TouchPointWasm(id, state, position, ScreenGeometry::toScreen(m_id, position),
            { point.getDouble("rx"_s).value_or(1), point.getDouble("ry"_s).value_or(1) },
            static_cast<float>(point.getDouble("force"_s).value_or(0)));
    };
    RefPtr<JSON::Array> moves;
    std::optional<size_t> movedIndex;
    for (auto& item : *array) {
        auto point = item->asObject();
        if (!point)
            continue;
        auto state = static_cast<PlatformTouchPoint::State>(std::clamp(point->getInteger("state"_s).value_or(0), 0, 4));
        DoublePoint position { point->getDouble("x"_s).value_or(0), point->getDouble("y"_s).value_or(0) };
        if (state == PlatformTouchPoint::State::TouchMoved) {
            moves = point->getArray("moves"_s);
            movedIndex = points.size();
        }
        points.append(touchPoint(*point, point->getInteger("id"_s).value_or(0), state));
        auto pointerId = PointerEvent::pointerIdForTouchPoint(points.last());
        if (state == PlatformTouchPoint::State::TouchPressed) {
            auto start = touchStartAt(*frame, position);
            allowed = { allowed.panX && start.allowed.panX, allowed.panY && start.allowed.panY, allowed.pinchZoom && start.allowed.pinchZoom };
            m_touchDocuments.removeAllMatching([&](auto& entry) { return entry.first == pointerId; });
            if (start.document)
                m_touchDocuments.append({ pointerId, *start.document });
            m_touchPointer = pointerId;
        } else if ((state == PlatformTouchPoint::State::TouchReleased || state == PlatformTouchPoint::State::TouchCancelled) && m_touchPointer == pointerId)
            m_touchPointer = std::nullopt;
        if (state == PlatformTouchPoint::State::TouchReleased) {
            released = position;
            releasedPointer = pointerId;
        }
        if (state == PlatformTouchPoint::State::TouchReleased || state == PlatformTouchPoint::State::TouchCancelled)
            ended.append(pointerId);
    }
    static constexpr PlatformEvent::Type types[] = { PlatformEvent::Type::TouchStart, PlatformEvent::Type::TouchMove, PlatformEvent::Type::TouchEnd, PlatformEvent::Type::TouchCancel };
    auto now = MonotonicTime::now();
    TouchEventWasm event { types[std::clamp(type, 0, 3)], WTF::move(points), modifiersFromBits(modifiers), now };
    // The coalesced events of the pointermove: the same points, the moved one where it was
    if (movedIndex) {
        Vector<PlatformTouchEvent> coalesced;
        for (size_t i = 0; moves && i < moves->length(); ++i) {
            auto move = moves->get(i)->asObject();
            if (!move)
                continue;
            auto movePoints = event.touchPoints();
            auto& moved = movePoints[*movedIndex];
            moved = touchPoint(*move, moved.id(), moved.state());
            coalesced.append(TouchEventWasm { event.type(), WTF::move(movePoints), event.modifiers(), now - Seconds::fromMilliseconds(move->getDouble("age"_s).value_or(0)) });
        }
        if (coalesced.isEmpty())
            coalesced.append(event);
        event.setCoalescedEvents(WTF::move(coalesced));
    }
    auto result = frame->eventHandler().handleTouchEvent(event);
    bool consumed = result && *result;
    if (!type)
        m_touchStartConsumed = consumed;
    auto flag = [](bool value) { return value ? "true"_s : "false"_s; };
    notifyHost(m_id, "touch-result", makeString("{\"type\":"_s, type, ",\"consumed\":"_s, flag(consumed),
        ",\"pinch\":"_s, flag(allowed.pinchZoom), ",\"panX\":"_s, flag(allowed.panX), ",\"panY\":"_s, flag(allowed.panY), '}'));
    if (tap && type == 2 && released && !consumed && !std::exchange(m_touchStartConsumed, false)) {
        mouseEvent(2, -1, 0, released->x(), released->y(), 0, modifiers, 0, 0, releasedPointer);
        mouseEvent(0, 0, 1, released->x(), released->y(), 1, modifiers, 0, 0, releasedPointer);
        mouseEvent(1, 0, 0, released->x(), released->y(), 1, modifiers, 0, 0, releasedPointer);
        // A tap anywhere in a date or time field opens its picker, like in mobile browsers. WebKit
        // opens it only on a click on the field itself, a tap on one of its parts (day, month, ...)
        // just selects that part: without a keyboard there was no way to enter a date. Not when the
        // click opened it already: a second request replaced the first in the host, used up the
        // tap's user activation there and no picker came (Pixel 9)
        if (RefPtr page = frame->page())
            showPickerOfFocusedField(m_id, *page, FocusedPicker::DateTime);
    }
    // The pointer of a finger that lifted is gone (its state would stay forever otherwise)
    for (auto id : ended) {
        frame->page()->pointerCaptureController().touchWithIdentifierWasRemoved(id);
        m_touchDocuments.removeAllMatching([&](auto& entry) { return entry.first == id; });
    }
    // The menu of a long press, once its finger lifted
    if (!m_touchPointer && m_longPressMenu) {
        auto position = *std::exchange(m_longPressMenu, std::nullopt);
        if (type == 2)
            contextMenu(position.x(), position.y());
    }
#else
    UNUSED_PARAM(type);
    UNUSED_PARAM(json);
    UNUSED_PARAM(modifiers);
    UNUSED_PARAM(tap);
#endif
}

#if ENABLE(POINTER_LOCK)
// Pointer lock (games, 3D): the host calls requestPointerLock() on the canvas
void WebView::requestPointerLock(CompletionHandler<void(PointerLockRequestResult)>&& completionHandler)
{
    if (auto previous = std::exchange(m_pointerLockHandler, WTF::move(completionHandler)))
        previous(PointerLockRequestResult::Failure);
    notifyHost(m_id, "pointer-lock", "{\"on\":true}"_s);
}

void WebView::pointerLockResult(bool locked)
{
    if (auto completionHandler = std::exchange(m_pointerLockHandler, nullptr))
        completionHandler(locked ? PointerLockRequestResult::Success : PointerLockRequestResult::Failure);
    else if (!locked)
        m_page->pointerLockController().didLosePointerLock();
}

void WebView::requestPointerUnlock()
{
    notifyHost(m_id, "pointer-lock", "{\"on\":false}"_s);
}
#endif

void WebView::forEach(const Function<void(WebView&)>& function)
{
    for (auto& view : copyToVector(openViews().values()))
        function(view.get());
}

unsigned WebView::renderingUpdateCount()
{
    return s_renderingUpdateCount;
}

bool WebView::frameShownSince(unsigned since)
{
    bool due = false;
    bool inFlight = false;
    for (auto& view : openViews().values()) {
        if (!view->m_visible || view->m_dialogBlocks)
            continue;
        bool shownLater = view->m_frameInFlight || (view->m_compositing && view->m_layerTreeHost && view->m_layerTreeHost->isWaitingForCompositor());
        inFlight = inFlight || shownLater;
        due = due || shownLater || view->m_frameRequested;
    }
    // An animation makes the next frame due right after each one: a frame begun since and shown
    return !due || (s_renderingUpdateCount != since && !inFlight);
}

void WebView::setDarkAppearance(bool dark)
{
    m_page->setUseColorAppearance(dark, false);
}

static String keyIdentifierForKey(const String& key)
{
    if (key.length() == 1)
        return makeString("U+"_s, hex(u_toupper(key[0]), 4));
    static constexpr std::pair<ASCIILiteral, ASCIILiteral> names[] = {
        { "Backspace"_s, "U+0008"_s }, { "Tab"_s, "U+0009"_s }, { "Escape"_s, "U+001B"_s }, { "Delete"_s, "U+007F"_s },
        { "ArrowLeft"_s, "Left"_s }, { "ArrowRight"_s, "Right"_s }, { "ArrowUp"_s, "Up"_s }, { "ArrowDown"_s, "Down"_s },
    };
    for (auto& [domKey, identifier] : names) {
        if (key == domKey)
            return identifier;
    }
    return key; // Enter, Home, End, PageUp, PageDown, F1, ... have the same names
}

// The keys of the context menu, like Chrome (WebFrameWidgetImpl) on Linux and ChromeOS: the menu
// key without Shift, Ctrl, Alt or Meta, and Shift+F10, on keydown
static bool isContextMenuKey(const String& key, int modifiers)
{
    constexpr int shift = 1;
    constexpr int inputModifiers = 15;
    return (key == "ContextMenu"_s && !(modifiers & inputModifiers)) || (key == "F10"_s && (modifiers & inputModifiers) == shift);
}

void WebView::keyEvent(int type, const String& key, const String& code, const String& text, int keyCode, bool repeat, int modifiers)
{
    bool handled = dispatchKeyEvent(type, key, code, text, keyCode, repeat, modifiers);
    if (!type && !handled && isContextMenuKey(key, modifiers)) {
        contextMenuForKey();
        handled = true;
    }
    if (!type)
        keyResult(m_id, handled, key, code, modifiers);
}

void WebView::keyResult(int id, bool handled, const String& key, const String& code, int modifiers)
{
    notifyHost(id, "key-result", makeString("{\"handled\":"_s, handled ? "true"_s : "false"_s, ",\"key\":\""_s, jsonEscape(key), "\",\"code\":\""_s, jsonEscape(code), "\",\"modifiers\":"_s, modifiers, '}'));
}

bool WebView::dispatchKeyEvent(int type, const String& key, const String& code, const String& text, int keyCode, bool repeat, int modifiers)
{
    // Escape cancels a drag from the page (like in Chrome, dragend with dropEffect "none")
    if (m_drag && m_drag->fromPage && key == "Escape"_s) {
        if (!type)
            endDrag(m_drag->lastPoint, false, modifiers);
        return true;
    }
    RefPtr frame = m_page->focusController().focusedOrMainFrame();
    if (!frame)
        return false;
    bool isKeypad = code.startsWith("Numpad"_s);
    auto platformType = type == 0 ? PlatformEvent::Type::KeyDown : PlatformEvent::Type::KeyUp;
    PlatformKeyboardEvent event { platformType, text, text, key, code, keyIdentifierForKey(key), keyCode, repeat, isKeypad, false, modifiersFromBits(modifiers), MonotonicTime::now() };
    return frame->eventHandler().keyEvent(event);
}

// Like Chrome's SelectionController::HandleGestureLongPress: the word under the finger, not on a
// link or image and not white space. The text of a text field is UA shadow content and the hit goes
// into frames. In an editable element the caret goes there first, which focuses it (FrameSelection
// focuses the editable root, like a tap) and is all a long press on white space or an empty field
// does. The frame gets the focus like from a mouse press, so the menu works on its selection.
static void selectForLongPress(LocalFrame& mainFrame, const LayoutPoint& point)
{
    constexpr OptionSet<HitTestRequest::Type> hitType { HitTestRequest::Type::ReadOnly, HitTestRequest::Type::Active, HitTestRequest::Type::AllowChildFrameContent };
    auto hit = mainFrame.eventHandler().hitTestResultAtPoint(point, hitType);
    RefPtr node = hit.targetNode();
    RefPtr frame = node ? node->document().frame() : nullptr;
    if (!frame || !node->renderer() || hit.URLElement() || hit.image())
        return;
    // Not the text of a button, a date field or media controls, like a mouse press
    if (!node->canStartSelection() || (node->isInUserAgentShadowTree() && !is<HTMLTextFormControlElement>(node->shadowHost())))
        return;
    bool editable = node->hasEditableStyle();
    if (!editable && !is<Text>(*node))
        return;
    VisiblePosition position { node->renderer()->visiblePositionForPoint(hit.localPoint(), HitTestSource::User) };
    if (position.isNull())
        return;
    if (RefPtr page = frame->page())
        page->focusController().setFocusedFrame(frame.get());
    if (editable)
        frame->selection().setSelection(VisibleSelection { position }, FrameSelection::defaultSetSelectionOptions(UserTriggered::Yes));
    VisibleSelection word { position };
    word.expandUsingGranularity(TextGranularity::WordGranularity);
    auto range = word.toNormalizedRange();
    if (range && !StringView { plainText(*range) }.containsOnly<isASCIIWhitespace<char16_t>>())
        frame->eventHandler().selectClosestContextualWordOrLinkFromHitTestResult(hit, DontAppendTrailingWhitespace);
}

void WebView::contextMenu(double x, double y)
{
    RefPtr frame = mainFrame();
    RefPtr view = mainFrameView();
    if (!frame || !view)
        return;
    DoublePoint position { x, y };
    // A long press: like Chrome on phones the word under the finger is selected at once, and the
    // menu, which then offers to copy it, opens when the finger lifts: WebKit dispatches no
    // contextmenu while a touch pointer is down
    if (m_touchPointer) {
        m_touchSelection.change(*m_page, [&] {
            selectForLongPress(*frame, LayoutPoint(view->windowToContents(flooredIntPoint(position))));
        });
        m_longPressMenu = position;
        return;
    }
    PlatformMouseEvent event { position, position, MouseButton::Right, PlatformEvent::Type::MousePressed, 1, { }, MonotonicTime::now(), 0, SyntheticClickType::NoTap, MouseEventInputSource::UserDriven };
    constexpr OptionSet<HitTestRequest::Type> hitType { HitTestRequest::Type::ReadOnly, HitTestRequest::Type::Active, HitTestRequest::Type::AllowChildFrameContent };
    selectMisspellingAt(frame->eventHandler().hitTestResultAtPoint(LayoutPoint(view->windowToContents(flooredIntPoint(position))), hitType));
    // Like in WebKit2: if the page does not handle the contextmenu event,
    // WebCore's ContextMenuController builds a menu. Only then we show ours.
    auto& controller = m_page->contextMenuController();
    controller.clearContextMenu();
    frame->eventHandler().sendContextMenuEvent(event);
    showContextMenu(position);
}

// The menu key or Shift+F10, like WebKit2's WebPage::contextMenuForKeyEvent: the contextmenu event
// goes to the focused element (at its lower left corner), the end of the selection or the corner
// of the view, in the focused frame, and the menu opens there
void WebView::contextMenuForKey()
{
    RefPtr frame = m_page->focusController().focusedOrMainFrame();
    if (!frame)
        return;
    auto& controller = m_page->contextMenuController();
    controller.clearContextMenu();
    frame->eventHandler().sendContextMenuEventForKey();
    RefPtr event = dynamicDowncast<MouseEvent>(controller.context().event());
    showContextMenu(event ? event->windowLocation() : DoublePoint { });
}

// The host's menu at the point in the view, if WebCore's ContextMenuController built one: the page
// did not handle its contextmenu event
void WebView::showContextMenu(DoublePoint position)
{
    auto& controller = m_page->contextMenuController();
    bool show = controller.contextMenu();
    double x = position.x();
    double y = position.y();
    debugLog("Context menu at %.0f,%.0f: %s", x, y, show ? "show" : "the page has its own");
    if (!show)
        return;
    auto result = controller.hitTestResult();
    controller.clearContextMenu();
    notifyContextMenu(position, result, result.isContentEditable());
}

// The event 'context-menu' with what the hit test found at the point and the focused frame's
// selection and undo state
void WebView::notifyContextMenu(DoublePoint position, const HitTestResult& result, bool editable)
{
    double x = position.x();
    double y = position.y();
    String selection;
    bool canUndo = false;
    bool canRedo = false;
    if (RefPtr focused = m_page->focusController().focusedOrMainFrame()) {
        selection = focused->editor().selectedText();
        canUndo = focused->editor().canUndo();
        canRedo = focused->editor().canRedo();
    }
    auto& backForward = m_page->backForward();
    notifyHost(m_id, "context-menu", makeString("{\"x\":"_s, x, ",\"y\":"_s, y,
        ",\"link\":\""_s, jsonEscape(result.absoluteLinkURL().string()),
        "\",\"image\":\""_s, jsonEscape(result.absoluteImageURL().string()),
        "\",\"media\":"_s, mediaMenuJSON(result),
        ",\"spelling\":"_s, spellingMenuJSON(*m_page, result),
        ",\"selection\":\""_s, jsonEscape(selection.left(200)),
        "\",\"editable\":"_s, editable ? "true"_s : "false"_s,
        ",\"canUndo\":"_s, canUndo ? "true"_s : "false"_s, ",\"canRedo\":"_s, canRedo ? "true"_s : "false"_s,
        ",\"canGoBack\":"_s, backForward.canGoBackOrForward(-1) ? "true"_s : "false"_s,
        ",\"canGoForward\":"_s, backForward.canGoBackOrForward(1) ? "true"_s : "false"_s, '}'));
}

// The element at the point of the context menu (also in frames) as its commands see it, like
// ContextMenuController's hit test: what lies in the shadow tree of a control counts as the control
HitTestResult WebView::menuHitTest(double x, double y)
{
    RefPtr frame = mainFrame();
    RefPtr view = mainFrameView();
    if (!frame || !view)
        return { };
    constexpr OptionSet<HitTestRequest::Type> hitType { HitTestRequest::Type::ReadOnly, HitTestRequest::Type::Active, HitTestRequest::Type::DisallowUserAgentShadowContent, HitTestRequest::Type::AllowChildFrameContent };
    return frame->eventHandler().hitTestResultAtPoint(LayoutPoint(view->windowToContents(flooredIntPoint(DoublePoint { x, y }))), hitType);
}

void WebView::spellingAction(const String& action, const String& word, const String& replacement)
{
    spellingMenuAction(*m_page, action, word, replacement);
}

// Like Chrome's MediaPlayerActionAt: Loop, Show controls or Picture in picture of the menu for the
// <video> or <audio> at its point, hit tested again
void WebView::mediaActionAt(double x, double y, const String& action, bool enable)
{
    mediaMenuAction(menuHitTest(x, y), action, enable);
}

// Like Chrome's CopyImageAt: hit tests the point of the menu again (also in frames) and copies
// the image there decoded at full size and turned by its EXIF orientation, the current frame of
// an animation, as PNG like every browser puts images on the clipboard.
Vector<uint8_t> WebView::copyImageAt(double x, double y)
{
    auto hit = menuHitTest(x, y);
    RefPtr image = hit.image();
    if (!image)
        return { };
    RefPtr nativeImage = image->currentPreTransformedNativeImage(ImageOrientation::Orientation::FromImage);
    if (!nativeImage)
        return { };
    return encodeData(*nativeImage, "image/png"_s);
}

// Like a link with download: a request of its own from the page, with its cookies and the
// referrer its policy allows, so an image or file that needs them comes as the page shows it.
void WebView::download(const String& address)
{
    URL url { address };
    if (!url.isValid())
        return;
    ResourceRequest request { URL { url } };
    if (RefPtr frame = mainFrame(); frame && frame->document()) {
        Ref document = *frame->document();
        request.setFirstPartyForCookies(document->firstPartyForCookies());
        request.setIsSameSite(document->isSameSiteForCookies(url));
        auto referrer = SecurityPolicy::generateReferrerHeader(document->referrerPolicy(), url, frame->loader().outgoingReferrerURL(), OriginAccessPatternsForWebProcess::singleton());
        if (!referrer.isEmpty())
            request.setHTTPReferrer(referrer);
    }
    startDownload(m_id, request, { });
}

// Like Chrome's Save page as with Webpage, HTML only: the page's address is requested again as
// from the page. An HTML document is named after its title (else its host) with .html, illegal
// file name characters replaced; other documents (an image, text) keep the name of the response.
// Pages without an address of their own (loadHTML, about:) are not saved.
void WebView::savePage()
{
    RefPtr frame = mainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    RefPtr loader = frame ? frame->loader().documentLoader() : nullptr;
    if (!document || !loader || loader->substituteData().isValid())
        return;
    URL url = document->url();
    if (!url.protocolIsInHTTPFamily() && !url.protocolIsData())
        return;
    url.removeFragmentIdentifier();
    String filename;
    if (document->isHTMLDocument() || document->isXHTMLDocument()) {
        String name = document->title().simplifyWhiteSpace(isASCIIWhitespace);
        if (name.isEmpty())
            name = url.host().toString();
        auto illegal = [](char16_t character) {
            return character < 0x20 || character == '/' || character == '\\' || character == ':' || character == '*'
                || character == '?' || character == '"' || character == '<' || character == '>' || character == '|';
        };
        StringBuilder builder;
        for (auto character : StringView(name).codeUnits())
            builder.append(illegal(character) ? u'_' : character);
        name = builder.toString().left(200).trim([](char16_t character) { return character == '.' || isASCIIWhitespace(character); });
        if (!name.isEmpty())
            filename = makeString(name, document->isXHTMLDocument() ? ".xhtml"_s : ".html"_s);
    }
    ResourceRequest request { WTF::move(url) };
    request.setFirstPartyForCookies(document->firstPartyForCookies());
    request.setIsSameSite(true);
    startDownload(m_id, request, filename);
}

void WebView::executeCommand(const String& name)
{
    RefPtr frame = m_page->focusController().focusedOrMainFrame();
    if (!frame)
        return;
    // Select all of the menu of a selection with handles shows them around everything, like Chrome
    if (name == "SelectAll"_s && m_touchSelection.isActive()) {
        m_touchSelection.change(*m_page, [&] {
            frame->editor().command(name).execute();
        });
        return;
    }
    frame->editor().command(name).execute();
}

void WebView::selectionHandle(bool end, double x, double y, bool done)
{
    if (!m_touchSelection.isActive())
        return;
    m_touchSelection.moveHandle(end, FloatPoint(x, y));
    // Like Chrome's menu after a handle drag (no contextmenu event for the page): what the
    // selection offers, below the edge of the dragged end
    if (!done)
        return;
    auto point = m_touchSelection.menuPoint(end);
    // The edges of the final selection reach the host before the menu that keeps clear of them
    m_touchSelection.update(*m_page);
    if (point)
        notifyContextMenu(DoublePoint { point->x(), point->y() }, HitTestResult { }, m_touchSelection.isEditable());
}

// Finished text from the host's text input (IME, dead keys, on-screen keyboard)
void WebView::insertText(const String& text)
{
    RefPtr frame = m_page->focusController().focusedOrMainFrame();
    if (!frame || text.isEmpty())
        return;
    frame->editor().insertText(text, nullptr);
}

void WebView::setComposition(const String& text, unsigned selectionStart, unsigned selectionEnd)
{
    RefPtr frame = m_page->focusController().focusedOrMainFrame();
    if (!frame)
        return;
    Ref editor = frame->editor();
    if (text.isEmpty()) {
        if (editor->hasComposition())
            editor->cancelComposition();
        return;
    }
    Vector<CompositionUnderline> underlines { CompositionUnderline(0, text.length(), CompositionUnderlineColor::TextColor, Color::black, false) };
    editor->setComposition(text, underlines, { }, { }, std::min<unsigned>(selectionStart, text.length()), std::min<unsigned>(selectionEnd, text.length()));
}

void WebView::confirmComposition(const String& text)
{
    RefPtr frame = m_page->focusController().focusedOrMainFrame();
    if (!frame)
        return;
    Ref editor = frame->editor();
    if (editor->hasComposition()) {
        if (text.isEmpty())
            editor->cancelComposition();
        else
            editor->confirmComposition(text);
    } else if (!text.isEmpty())
        editor->insertText(text, nullptr);
}

void WebView::openFileChooser(FileChooser& chooser)
{
    if (m_fileChooser)
        m_fileChooser->cancelFileChoosing();
    m_fileChooser = &chooser;
    auto& settings = chooser.settings();
    StringBuilder accept;
    for (auto& type : settings.acceptMIMETypes)
        accept.append(accept.isEmpty() ? ""_s : ","_s, type);
    for (auto& extension : settings.acceptFileExtensions)
        accept.append(accept.isEmpty() ? ""_s : ","_s, extension);
    notifyHost(m_id, "file-chooser", makeString("{\"multiple\":"_s, settings.allowsMultipleFiles ? "true"_s : "false"_s,
        ",\"accept\":\""_s, jsonEscape(accept.toString()), "\"}"_s));
}

void WebView::chooseFiles(const Vector<String>& paths)
{
    RefPtr chooser = std::exchange(m_fileChooser, nullptr);
    if (!chooser)
        return;
    if (paths.isEmpty())
        chooser->cancelFileChoosing();
    else
        chooser->chooseFiles(paths);
}

void WebView::setFocused(bool focused)
{
    m_page->focusController().setActive(focused);
    m_page->focusController().setFocused(focused);
}

// Like WebKit2 for a hidden page (DrawingArea::visibilityDidChange): WebCore
// pauses rAF and CSS animations, throttles timers
// (HiddenPageDOMTimerThrottling) and fires visibilitychange; we do not paint
// anymore, the compositor neither. The last frame stays in the canvas; after a
// while hidden the layers release their tiles (LayerTreeHostWasm::setVisible).
void WebView::setVisible(bool visible)
{
    if (visible == m_visible)
        return;
    m_visible = visible;
    m_frameDueSinceShown = visible && m_frameRequested;
    updateActivityState();
    updateWaitForUser();
    if (m_accessibilityTree)
        m_accessibilityTree->changed();
    if (m_layerTreeHost)
        m_layerTreeHost->setVisible(visible);
    if (!m_frameDueSinceShown)
        return;
    // The frame that was due comes before the page's waiting tasks (loads and scripts it held
    // while hidden), like the first paint (didReachLayoutMilestone). Made right here, in the task
    // that released them: queued, it raced with the tasks the release scheduled on the RunLoop
    requestFrameFromHost(m_id);
    presentIfNeeded();
}

void WebView::setAudible(bool audible)
{
    m_audible = audible;
    updateActivityState();
    // The page's own script may have paused the sound: it waits only after that task
    runOnEngineThread([weakThis = WeakPtr { *this }] {
        if (RefPtr view = weakThis.get())
            view->updateWaitForUser();
    });
}

void WebView::updateWaitForUser()
{
    // Below a dialog the page waits anyway (PageGroupLoadDeferrer) or its script is on the stack;
    // runHeldCommands asks again. A closed view may still report media while it is torn down.
    if (!m_page || m_dialogBlocks || !isOpen())
        return;
    bool wait = !m_visible && !m_audible && hiddenViewsWaitForUser();
    if (wait == m_waitsForUser || (wait && m_page->defersLoading()))
        return;
    m_waitsForUser = wait;
    setPageWaits(*m_page, wait);
}

bool WebView::canPauseScriptForUser() const
{
    // A page that defers its loads for another reason (leaving it) is not held here
    return isOpen() && !m_visible && !m_audible && !m_dialogBlocks && (m_waitsForUser || !m_page->defersLoading());
}

void WebView::pauseScriptForUser()
{
    Ref protectedThis { *this };
    // Like in a hold, also before one began: the input that starts it may still wait
    if (!m_waitsForUser) {
        m_waitsForUser = true;
        setPageWaits(*m_page, true);
    }
    auto start = MonotonicTime::now();
    // Without a hold the other hidden views go on: only what the user waits for runs meanwhile
    waitHoldingPageGroup(*m_page, [this] {
        return !isOpen() || !m_heldCommands.isEmpty() || !userNeedsEngineThread();
    }, [] {
        return !hiddenViewsWaitForUser();
    });
    debugLog("View %d: script paused %.0f ms for the user", m_id, (MonotonicTime::now() - start).milliseconds());
    updateWaitForUser();
}

void WebView::updateActivityState()
{
    // Also while tearing down the page still reports media
    if (!m_page)
        return;
    auto state = m_page->activityState();
    state.set({ ActivityState::IsVisible, ActivityState::IsVisibleOrOccluded }, m_visible);
    state.set(ActivityState::IsVisuallyIdle, !m_visible && !m_audible);
    state.set(ActivityState::IsAudible, m_audible);
    m_page->setActivityState(state);
}

// Tab from the host into the page: focus the first or last element of the main frame, like
// SetInitialFocus of Chrome and WebKit, which clear the focused element first (else the search
// went on from the element the page had focused before)
void WebView::focusInitial(bool forward)
{
    setFocused(true);
    CheckedRef focus { m_page->focusController() };
    if (RefPtr frame = focus->focusedOrMainFrame()) {
        if (RefPtr document = frame->document())
            document->setFocusedElement(nullptr);
    }
    focus->setFocusedFrame(mainFrame());
    focus->setInitialFocus(forward ? FocusDirection::Forward : FocusDirection::Backward, nullptr);
}

void WebView::accessibilityChanged()
{
    m_accessibilityTree = AccessibilityTree::isEnabled() ? makeUnique<AccessibilityTree>(*this) : nullptr;
}

// Zoom like Ctrl +/- in Chrome (page including images, new layout)
void WebView::setZoom(float factor)
{
    if (RefPtr frame = mainFrame())
        frame->setPageZoomFactor(factor);
}

PinchViewport WebView::pinchViewport() const
{
    PinchViewport viewport;
    viewport.scale = m_page->pageScaleFactor();
    if (RefPtr view = mainFrameView()) {
        viewport.scrollPosition = view->scrollPosition();
        viewport.visibleSize = view->sizeForVisibleContent();
        if (CheckedPtr renderView = view->renderView())
            viewport.documentRect = renderView->unscaledDocumentRect();
    }
    return viewport;
}

void WebView::setPageScale(float scale, FloatPoint scrollPosition, unsigned pinchCommit)
{
    m_page->setPageScaleFactor(scale, roundedIntPoint(scrollPosition));
    // The end of a load that restores the last scale and scroll position leaves the user's alone
    if (RefPtr view = mainFrameView())
        view->setLastUserScrollType(LocalFrameView::UserScrollType::Explicit);
    if (pinchCommit && m_layerTreeHost)
        m_layerTreeHost->didApplyPinch(pinchCommit);
    scheduleRenderingUpdate();
}

// Without the compositor every step scales the page right away
void WebView::pinch(PinchPhase phase, float factor, FloatPoint focus)
{
    switch (phase) {
    case PinchPhase::Begin:
        m_pinch.emplace(pinchViewport(), focus);
        return;
    case PinchPhase::Update:
        if (!m_pinch)
            return;
        m_pinch->update(factor, focus);
        break;
    case PinchPhase::Cancel:
        if (!m_pinch)
            return;
        m_pinch->cancel();
        break;
    case PinchPhase::End:
        m_pinch = std::nullopt;
        return;
    }
    setPageScale(m_pinch->target().scale, m_pinch->target().scrollPosition);
    if (phase == PinchPhase::Cancel)
        m_pinch = std::nullopt;
}

// WebCore repaints only the box of a match when it marks or unmarks it, but the highlight is as high
// as the highest text of its line: a strip of it would stay. Everything shown is painted again instead
// of following how each highlight is painted (shifted text, vertical writing, frames, layers).
void WebView::repaintMatches()
{
    for (RefPtr<Frame> frame = m_page->mainFrame(); frame; frame = frame->tree().traverseNext()) {
        RefPtr localFrame = dynamicDowncast<LocalFrame>(*frame);
        if (CheckedPtr renderView = localFrame ? localFrame->contentRenderer() : nullptr)
            renderView->repaintViewAndCompositedLayers();
    }
}

// Find shows a match: the sections that hide it open first (closed <details>, hidden=until-found with
// its beforematch event), then the page scrolls to it, as the HTML standard asks of a find command.
// Handlers of the page run meanwhile and may change it, so the match is a live range until then.
static SimpleRange showMatch(const SimpleRange& match)
{
    Ref liveMatch = createLiveRange(match);
    revealClosedDetailsAndHiddenUntilFoundAncestors(match.startContainer());
    auto range = makeSimpleRange(liveMatch);
    if (RefPtr frame = range.startContainer().document().frame()) {
        // The selection found no place in the section while it was closed
        frame->selection().setSelection(VisibleSelection(range));
        frame->selection().revealSelection();
    }
    return range;
}

// Find on the page (Ctrl+F): jump to the next match, mark all matches, report "match x of y" to
// the host with the text it belongs to, so the host can drop the answer of an earlier search.
// The jump comes first, as only text of open sections can be marked. Matches in closed ones count.
// One pass lists and marks the matches; it looks for one more than the count reported, so the
// host can say "more" (Safari's "1000+"). The search keeps the same limit on Enter, so the
// cached result of WebKit's CachedMatchFinder serves the next and previous match.
void WebView::find(const String& text, bool backwards, bool again)
{
    m_page->unmarkAllTextMatches();
    if (text.isEmpty()) {
        repaintMatches();
        notifyHost(m_id, "find", "{\"text\":\"\",\"matches\":0,\"index\":0,\"more\":false}"_s);
        return;
    }
    constexpr unsigned maxMatches = 1000;
    FindOptions options { FindOption::CaseInsensitive, FindOption::WrapAround, FindOption::DoNotRevealSelection };
    if (backwards)
        options.add(FindOption::Backwards);
    if (!again)
        options.add(FindOption::StartInSelection);
    for (RefPtr<Frame> frame = m_page->mainFrame(); frame; frame = frame->tree().traverseNext()) {
        if (RefPtr localFrame = dynamicDowncast<LocalFrame>(*frame))
            localFrame->editor().setMarkedTextMatchesAreHighlighted(true);
    }
    auto shown = m_page->findString(text, options).range;
    if (shown)
        shown = showMatch(*shown);
    auto matches = m_page->findTextMatches(text, { FindOption::CaseInsensitive }, maxMatches + 1, true);
    repaintMatches();
    size_t count = std::min<size_t>(matches.ranges.size(), maxMatches);
    unsigned index = 0;
    if (shown) {
        for (size_t i = 0; i < count; i++) {
            if (matches.ranges[i] == *shown) {
                index = i + 1;
                break;
            }
        }
    }
    notifyHost(m_id, "find", makeString("{\"text\":\""_s, jsonEscape(text), "\",\"matches\":"_s, count, ",\"index\":"_s, index,
        ",\"more\":"_s, matches.ranges.size() > maxMatches ? "true"_s : "false"_s, '}'));
}

void WebView::stopFind()
{
    m_page->unmarkAllTextMatches();
    repaintMatches();
}

// History for the session (back/forward after a restart or discard). Each entry has the scroll
// position it comes back to: WebKit saves it into the item when the page is left, for the page
// shown it is the live one, except while an earlier position waits for the end of the load to be
// restored (HistoryController::restoreScrollPositionAndViewState).
String WebView::sessionHistory() const
{
    auto& list = static_cast<BackForwardList&>(m_page->backForward().client());
    RefPtr frame = mainFrame();
    RefPtr view = frame ? frame->view() : nullptr;
    RefPtr shown = frame ? frame->loader().history().currentItem() : nullptr;
    if (shown && view) {
        auto state = frame->loader().state();
        if (state == FrameState::Provisional) {
            // A pending load can leave the completed document on screen. Its restored
            // offset may already have been clamped by layout since the item was saved.
            RefPtr document = frame->document();
            if (!document || !document->loadEventFinished() || document->url().string() != shown->urlString())
                shown = nullptr;
        } else if (state != FrameState::Complete && !shown->scrollPosition().isZero())
            shown = nullptr;
    }
    StringBuilder history;
    history.append("{\"index\":"_s, list.currentIndex().value_or(0), ",\"entries\":["_s);
    bool first = true;
    for (auto& item : list.entries()) {
        auto scroll = view && item.ptr() == shown.get() ? view->scrollPosition() : item->scrollPosition();
        history.append(first ? ""_s : ","_s, "{\"url\":\""_s, jsonEscape(item->urlString()), "\",\"title\":\""_s, jsonEscape(item->title()),
            "\",\"scrollX\":"_s, scroll.x(), ",\"scrollY\":"_s, scroll.y(),
            ",\"sameSite\":"_s, item->wasSameSiteNavigation() ? "true"_s : "false"_s, '}');
        first = false;
    }
    history.append("]}"_s);
    return history.toString();
}

void WebView::notifyNavigationState()
{
    auto& backForward = m_page->backForward();
    m_sentHistory = sessionHistory();
    notifyHost(m_id, "navigation", makeString("{\"url\":\""_s, jsonEscape(currentURL()), "\",\"canGoBack\":"_s, backForward.canGoBackOrForward(-1) ? "true"_s : "false"_s,
        ",\"canGoForward\":"_s, backForward.canGoBackOrForward(1) ? "true"_s : "false"_s, ",\"loading\":"_s, m_isLoading ? "true"_s : "false"_s,
        ",\"history\":"_s, m_sentHistory, '}'));
}

// Like Chrome's page state updates: the scroll position of the current entry reaches the host
// without an event for every scrolled pixel. The event scroll lets a host hide its toolbar while
// the user scrolls, like Chrome's browser controls; a scroll by the user is one by wheel, finger,
// keys or scrollbar (also its fling), not one by the page's script or a restored position
void WebView::didScrollMainFrame()
{
    if (RefPtr view = mainFrameView()) {
        // Layout clamps the position (a shorter document) with the type of the scroll before
        bool user = view->currentScrollType() == ScrollType::User && !view->layoutContext().isInLayout();
        // Only AsyncScrollingCoordinator::reconcileScrollingState, with the positions of the
        // scrolling tree, sets a frame's position unclamped; those of the engine's own scroll
        // requests (script, restored positions) come back there with the type Programmatic
        if (user && view->scrollClamping() == ScrollClamping::Unclamped)
            m_mainFrameScrolls.fromScrollingThread = true;
        else {
            m_mainFrameScrolls.byEngine = true;
            m_mainFrameScrolls.byEngineForUser |= user;
        }
    }
    if (!std::exchange(m_scrollEventPending, true)) {
        RunLoop::mainSingleton().dispatch([id = m_id] {
            auto* view = fromID(id);
            if (!view)
                return;
            view->m_scrollEventPending = false;
            auto scrolls = std::exchange(view->m_mainFrameScrolls, { });
            if (RefPtr frameView = view->mainFrameView())
                Scrolling::mainFrameScrolled(id, frameView->scrollPosition(), scrolls);
        });
    }
    if (std::exchange(m_historyUpdatePending, true))
        return;
    RunLoop::mainSingleton().dispatchAfter(1_s, [id = m_id] {
        if (auto* view = fromID(id)) {
            view->m_historyUpdatePending = false;
            view->notifyHistoryIfChanged();
        }
    });
}

void WebView::notifyHistoryIfChanged()
{
    auto history = sessionHistory();
    if (history == m_sentHistory)
        return;
    m_sentHistory = history;
    notifyHost(m_id, "history", history);
}

void WebView::restoreHistory(const String& data)
{
    RefPtr frame = mainFrame();
    auto value = JSON::Value::parseJSON(data);
    auto object = value ? value->asObject() : nullptr;
    auto array = object ? object->getArray("entries"_s) : nullptr;
    if (!frame || !array || !array->length())
        return;
    int requested = object->getInteger("index"_s).value_or(0);
    int position = -1;
    size_t index = 0;
    Vector<Ref<HistoryItem>> items;
    for (auto& entry : *array) {
        ++position;
        auto item = entry->asObject();
        if (!item)
            continue;
        URL url { item->getString("url"_s) };
        // Only addresses one could also type
        if (!url.isValid() || !(url.protocolIsInHTTPFamily() || url.protocolIsFile() || url.protocolIsAbout()))
            continue;
        Ref historyItem = HistoryItem::create(m_page->historyItemClient(), url.string(), item->getString("title"_s));
        historyItem->setWasSameSiteNavigation(item->getBoolean("sameSite"_s).value_or(true));
        // Restored when the page of the entry has loaded, like after back and forward
        historyItem->setScrollPosition({ item->getInteger("scrollX"_s).value_or(0), item->getInteger("scrollY"_s).value_or(0) });
        // Entries left out above move the others up
        if (position <= requested)
            index = items.size();
        items.append(WTF::move(historyItem));
    }
    if (items.isEmpty())
        return;
    Ref current = items[index];
    static_cast<BackForwardList&>(m_page->backForward().client()).restore(WTF::move(items), index);
    // Like back/forward: loads the entry without creating a new one
    m_page->goToItem(*frame, current, FrameLoadType::IndexedBackForward, ShouldTreatAsContinuingLoad::No);
}

// Every navigation of the main frame to another document, also one that starts while the page
// still loads (loading stays true then): a host shows its toolbar with it like Chrome
void WebView::didStartLoading()
{
    debugLog("View %d: loading starts", m_id);
    m_isLoading = true;
    notifyHost(m_id, "navigation-start");
    notifyNavigationState();
    didChangeProgress(std::max(m_page->progress().estimatedProgress(), 0.1));
}

// A navigation away from the page: its timers, animation frames and active DOM objects pause
// until the response of the new page arrives or the navigation ends without it, so the new page
// does not wait behind the old page's script work on the one engine thread (Chrome runs them in
// different processes). On a weak phone a loading news page held the commit of the next page for
// seconds. Resumed before the commit, so the back/forward cache suspends the old page itself.
void WebView::pauseLeavingPage()
{
    if (m_leavingPagePaused)
        return;
    m_leavingPagePaused = true;
    m_page->suspendActiveDOMObjectsAndAnimations();
}

void WebView::resumeLeavingPage()
{
    if (!m_leavingPagePaused)
        return;
    m_leavingPagePaused = false;
    m_page->resumeActiveDOMObjectsAndAnimations();
}

void WebView::didCommitLoad()
{
    debugLog("View %d: commit", m_id);
    pageLeft();
    // A commit without a response (substitute data): the new document must not stay paused
    resumeLeavingPage();
    m_firstPaint = FirstPaint::WaitingForLayout;
    m_earlyWheels.emplace();
    Scrolling::setWaitingForLayout(m_id, true);
    m_faviconURL = { };
    m_faviconLoading = { };
    resetPinchZoom();
    // Error page: the address bar shows no lock, with an invalid certificate "Not secure"
    RefPtr frame = mainFrame();
    RefPtr loader = frame ? frame->loader().documentLoader() : nullptr;
    if (loader && !loader->unreachableURL().isEmpty())
        notifyHost(m_id, "commit", makeString("{\"errorPage\":\""_s, ErrorPage::name(m_errorPageKind), "\"}"_s));
    else
        notifyHost(m_id, "commit");
    // A page from the back/forward cache commits while the frame still holds the page being
    // left: its address and title follow in didRestoreFromCache
    if (std::exchange(m_restoringFromCache, false))
        return;
    notifyDocumentState();
}

// Like in Safari and Chrome a page that comes back (back, forward, reload) has the scale it was left
// with, any other page starts at 1. The document of a restored page is not there yet: the page left
// is still in the frame and keeps its scroll position. WebCore restores the one of the new page.
void WebView::resetPinchZoom()
{
    m_pinch = std::nullopt;
    if (m_layerTreeHost)
        m_layerTreeHost->dropPinch();
    RefPtr frame = mainFrame();
    RefPtr view = mainFrameView();
    if (!frame || !view)
        return;
    float scale = 1;
    auto loadType = frame->loader().loadType();
    if (RefPtr item = frame->loader().history().currentItem(); item && item->pageScaleFactor() && (isBackForwardLoadType(loadType) || isReload(loadType)))
        scale = item->pageScaleFactor();
    if (m_page->pageScaleFactor() != scale)
        m_page->setPageScaleFactor(scale, view->scrollPosition());
}

// Chrome's limit for a new page that has not painted yet (new_content_rendering_timeout): after it
// the view shows the new page as it is
static constexpr Seconds paintHoldingLimit = 4_s;

void WebView::holdLastFrame()
{
    RefPtr frame = mainFrame();
    if (m_layerTreeHost && frame && frame->loader().stateMachine().committedFirstRealDocumentLoad())
        m_layerTreeHost->holdLayerStates();
}

void WebView::holdPaintForNewPage()
{
    debugLog("View %d: holds the page left until the new one paints", m_id);
    m_paintHeld = true;
    RunLoop::mainSingleton().dispatchAfter(paintHoldingLimit, [id = m_id, hold = ++m_paintHolds] {
        if (auto* view = fromID(id); view && view->m_paintHolds == hold)
            view->endPaintHolding("limit");
    });
}

void WebView::endPaintHolding(const char* reason)
{
    if (!std::exchange(m_paintHeld, false))
        return;
    debugLog("View %d: shows the new page (%s)", m_id, reason);
    addDamage(IntRect { { }, m_size });
    if (!m_inRenderingUpdate)
        scheduleRenderingUpdate();
}

void WebView::willRestoreFromCache()
{
    m_restoringFromCache = true;
    // The cached page is laid out and paints right away
    endPaintHolding("back/forward cache");
}

void WebView::didRestoreFromCache()
{
    notifyDocumentState();
    // Its icon links are all there, and its load does not always end again (a frame started at
    // pageshow): the icon comes with the restore
    updateFavicon(false);
}

// Address and title of the new document. The title is empty until its <title> arrives (the tab
// showed the last page's title for a page without one)
void WebView::notifyDocumentState()
{
    notifyNavigationState();
    RefPtr frame = mainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    didChangeTitle(document ? document->title() : emptyString());
}

void WebView::didNavigateWithinPage()
{
    debugLog("View %d: address within the document", m_id);
    notifyNavigationState();
}

void WebView::didStopLoading()
{
    pageLoadEnded();
    endPaintHolding("load stopped");
    debugLog("View %d: loading cancelled", m_id);
    m_isLoading = false;
    didChangeProgress(1);
    notifyNavigationState();
}

void WebView::didFinishLoading()
{
    pageLoadEnded();
    endPaintHolding("loaded");
    debugLog("View %d: finished loading", m_id);
    m_isLoading = false;
    didChangeProgress(1);
    notifyNavigationState();
    notifyHost(m_id, "load");
    updateFavicon(true);
    preloadCollationData();
    startLazyIdleLoad();
    startInterfaceObjects();
}

void WebView::didReachLayoutMilestone(OptionSet<LayoutMilestone> milestones)
{
    if (!milestones.contains(LayoutMilestone::DidFirstVisuallyNonEmptyLayout))
        return;
    debugLog("View %d: first visible layout%s", m_id, m_inRenderingUpdate ? " (in a rendering update)" : "");
    notifyHost(m_id, "first-layout");
    // A page left before it showed gets its first layout because its stylesheets were stopped for the
    // next page: the view goes on holding the frame until that one paints or its load ends
    if (!m_leavingPagePaused)
        endPaintHolding("visually non-empty");
    if (m_firstPaint != FirstPaint::WaitingForLayout)
        return;
    m_firstPaint = FirstPaint::WaitingForUpdate;
    // A layout outside a rendering update (a script or the parser asked for it): show it before
    // the waiting tasks (parsing, scripts), which otherwise ran first while the frame of the host
    // waited behind them
    if (!m_inRenderingUpdate && engineConfig().firstPaintEarly) {
        scheduleRenderingUpdate();
        // Ends the current RunLoop cycle after this timer, like the rendering update of the Mac
        // and WPE ports: otherwise the parser yields for the paint, and its next chunk with a long
        // script still ran in the same cycle (YouTube: 1.9 s)
        WindowEventLoop::breakToAllowRenderingUpdate();
        runNextOnEngineThread([id = m_id] {
            if (auto* view = fromID(id))
                view->presentIfNeeded();
        });
    }
}

void WebView::firstPaintShown(int id)
{
    debugLog("View %d: first paint", id);
    notifyHost(id, "first-paint");
}

void WebView::exitFullscreen()
{
#if ENABLE(FULLSCREEN_API)
    RefPtr frame = mainFrame();
    if (RefPtr document = frame ? frame->document() : nullptr)
        protect(document->fullscreen())->fullyExitFullscreen();
#endif
}

void WebView::didChangeIcons()
{
    // The parser adds the links of a head one by one: one decision on the next task
    if (std::exchange(m_faviconUpdateScheduled, true))
        return;
    runOnEngineThread([weakThis = WeakPtr { *this }] {
        RefPtr view = weakThis.get();
        if (!view)
            return;
        view->m_faviconUpdateScheduled = false;
        view->updateFavicon(false);
    });
}

// Like Chrome the best <link rel=icon> (closest to 32 px, SVG always fits) as soon as the parser
// or a script adds, changes or removes one, also after the load (notification badges, SPAs) and
// when the page comes back from the back/forward cache; without one /favicon.ico once the page
// has loaded. The engine loads it itself, the host has no network. Reported once per document
// and icon address, also when the last page had the same icon
void WebView::updateFavicon(bool pageLoaded)
{
    RefPtr frame = mainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    if (!document || !document->url().protocolIsInHTTPFamily())
        return;
    // The error page has no icon and does not ask the site that failed, like Chrome
    if (RefPtr loader = frame->loader().documentLoader(); loader && !loader->unreachableURL().isEmpty()) {
        if (pageLoaded) {
            m_faviconLoading = { };
            sendIconData(m_id, { }, { }, { });
        }
        return;
    }
    URL best;
    unsigned bestScore = std::numeric_limits<unsigned>::max();
    for (auto& icon : LinkIconCollector(*document).iconsOfTypes({ LinkIconType::Favicon })) {
        bool isSVG = icon.mimeType == "image/svg+xml"_s || icon.url.path().endsWith(".svg"_s)
            || (icon.url.protocolIsData() && icon.url.path().startsWithIgnoringASCIICase("image/svg+xml"_s));
        unsigned score = isSVG ? 0
            : icon.size ? static_cast<unsigned>(std::abs(static_cast<int>(*icon.size) - 32)) + 1 : 20;
        if (score < bestScore) {
            bestScore = score;
            best = icon.url;
        }
    }
    if (best.isEmpty()) {
        if (!pageLoaded && !document->loadEventFinished())
            return;
        best = URL(document->url(), "/favicon.ico"_s);
    }
    if (best == m_faviconLoading)
        return;
    // An icon still loading for an address the document no longer wants is dropped
    m_faviconLoading = { };
    if (best == m_faviconURL)
        return;
    m_faviconURL = best;
    if (auto index = m_favicons.findIf([&](auto& icon) { return icon.url == best; }); index != notFound) {
        auto icon = WTF::move(m_favicons[index]);
        m_favicons.removeAt(index);
        sendIconData(m_id, best.string(), icon.mimeType, icon.data.span());
        m_favicons.insert(0, WTF::move(icon));
        return;
    }
    m_faviconLoading = best;
    loadIcon(*document, best, [id = m_id, url = best](const String& mimeType, Vector<uint8_t>&& data) {
        auto* view = fromID(id);
        // Another document or icon came meanwhile: the icon is not its icon
        if (!view || view->m_faviconLoading != url)
            return;
        view->m_faviconLoading = { };
        // Also without an icon (empty data), so the host removes the old one
        sendIconData(id, url.string(), mimeType, data.span());
        view->m_favicons.insert(0, Favicon { url, mimeType, WTF::move(data) });
        view->m_favicons.shrink(std::min(view->m_favicons.size(), keptFavicons));
    });
}

void WebView::didFailLoading(const String& url, const String& description)
{
    pageLoadEnded();
    endPaintHolding("load failed");
    m_isLoading = false;
    didChangeProgress(1);
    notifyNavigationState();
    notifyHost(m_id, "error", makeString("{\"url\":\""_s, jsonEscape(url), "\",\"description\":\""_s, jsonEscape(description), "\"}"_s));
}

void WebView::didChangeTitle(const String& title)
{
    // With an address: on back/forward the title can come before the navigation message
    notifyHost(m_id, "title", makeString("{\"title\":\""_s, jsonEscape(title), "\",\"url\":\""_s, jsonEscape(currentURL()), "\"}"_s));
}

// Only for loads of the main frame like other browsers: an iframe that navigates after the page
// loaded (ads, embeds) would otherwise show the bar again every few seconds
void WebView::didChangeProgress(double progress)
{
    if (!m_isLoading && progress < 1)
        return;
    if (progress >= 1) {
        if (!m_progressShown)
            return;
        m_progressShown = false;
    } else
        m_progressShown = true;
    notifyHost(m_id, "progress", makeString("{\"progress\":"_s, progress, '}'));
}

void WebView::didChangeCursor(const String& cssCursor)
{
    notifyHost(m_id, "cursor", makeString("{\"cursor\":\""_s, cssCursor, "\"}"_s));
}

void WebView::didReceiveConsoleMessage(int level, const String& message, const String& source, unsigned line)
{
    notifyHost(m_id, "console", makeString("{\"level\":"_s, level, ",\"message\":\""_s, jsonEscape(message), "\",\"source\":\""_s, jsonEscape(source), "\",\"line\":"_s, line, '}'));
}

} // namespace BrowserLite
