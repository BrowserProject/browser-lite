#include "config.h"
#include "LayerTreeHostWasm.h"

#include "Compositor.h"
#include "DamageTiles.h"
#include "Engine.h"
#include "EngineConfig.h"
#include "GpuRaster.h"
#include "ScrollingWasm.h"
#include "VideoOverlay.h"
#include "WebGLFrames.h"
#include "WebView.h"
#include <EGL/egl.h>
#include "GLDisplay.h"
#include <WebCore/ColorBlending.h>
#include <WebCore/CoordinatedImageBackingStore.h>
#include <WebCore/Damage.h>
#include <WebCore/Document.h>
#include <WebCore/GraphicsLayerCoordinated.h>
#include <WebCore/LocalFrameView.h>
#include <WebCore/NativeImage.h>
#include <WebCore/Page.h>
#include <WebCore/PlatformDisplay.h>
#include <WebCore/ScrollingThread.h>
#include <WebCore/Settings.h>
#include <wtf/Threading.h>
#include <WebCore/SkiaCompositingLayer.h>
#include <WebCore/SkiaPaintingEngine.h>
#include <emscripten/emscripten.h>
#include <skia/core/SkCanvas.h>
#include <skia/core/SkSurface.h>
#include <skia/gpu/ganesh/GrDirectContext.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/RunLoop.h>
#include <wtf/Scope.h>
#include <wtf/text/MakeString.h>

namespace BrowserLite {

using namespace WebCore;

// ------------------------------------------------------------ Compositor thread

// Next frame in the compositor's worker, bl__compositor_frame (engine/js/compositor-frames.js),
// after what it waits for: the WebGL frame of this number, its tiles (CompositorScene::tiles), 0 for nothing
EM_JS(void, bl_compositor_request_frame, (void* scene, int awaited), {
    scene >>>= 0;
    blCompositorFrames.request(scene, awaited);
});

EM_JS(void, bl_compositor_tiles_painted, (void* scene), {
    scene >>>= 0;
    blCompositorFrames.tilesPainted(scene);
});

// Frames put on screen by all views (bl_frames_shown_for_testing)
static std::atomic<unsigned> s_framesShown { 0 };

static void setFramePhase(CompositorScene& scene, uint8_t phase)
{
    scene.framePhase.store(phase, std::memory_order_relaxed);
    scene.framePhaseSince.store(MonotonicTime::now().secondsSinceEpoch().value(), std::memory_order_relaxed);
}

// Phases 131 and 132 (stall diagnostics): another thread holds the lock of a layer before its
// flush (131) or right after it (132, hasPendingBackingStoreTileUpdates takes the lock of a layer
// that has no Skia target yet); logs its index if that took 1 s. Otherwise phase 13 waits inside the
// flush (the step of patch 0062 tells where).
static void waitForLayerLock(CompositorScene& scene, CoordinatedPlatformLayer& layer, size_t index, uint8_t phase = 131)
{
    if (!layer.lock().isLocked())
        return;
    setFramePhase(scene, phase);
    auto start = MonotonicTime::now();
    layer.lock().lock();
    layer.lock().unlock();
    if (auto waited = MonotonicTime::now() - start; waited > 1_s) {
        log("Compositor: layer %zu (of %u, scrolling layer %d) was locked by another thread for %.1f s (phase %u)", index,
            scene.committedLayers.size(), scene.scrollLayer.get() == &layer ? 1 : 0, waited.seconds(), phase);
    }
    setFramePhase(scene, 13);
}

// Areas without painted tiles yet (scrolled into view before the engine painted them) show the
// background of the page instead of white, like Chromium: dark pages do not flash white
static SkColor backgroundOf(const LocalFrameView& frameView)
{
    auto color = frameView.documentBackgroundColor();
    if (!color.isValid())
        return SK_ColorWHITE;
    auto [red, green, blue, alpha] = blendSourceOver(Color::white, color).toColorTypeLossy<SRGBA<uint8_t>>().resolved();
    return SkColorSetARGB(255, red, green, blue);
}

// Composites the frame into the damage tiles, each translated to its place. false: the frame
// goes whole into the view canvas instead (a video hole in a tile, a canvas missing)
static bool compositeTiles(CompositorScene& scene, SkiaCompositingLayer& rootLayer, const Vector<DamageTiles::Tile>& tiles, SkColor background, bool& hasRunningAnimations)
{
    auto* grContext = Gpu::context();
    for (auto& tile : tiles) {
        auto surface = Gpu::framebufferSurface(scene.viewId, tile.rect.width(), tile.rect.height(), Gpu::FrameSize::SharedByTiles);
        if (!surface)
            return false;
        auto* canvas = surface->getCanvas();
        VideoOverlay::Frame overlayFrame(scene.viewId, *canvas, VideoOverlay::Frame::Kind::Part);
        canvas->save();
        canvas->translate(-tile.rect.x(), -tile.rect.y());
        hasRunningAnimations |= rootLayer.drawFrame(*canvas, background);
        canvas->restore();
        if (overlayFrame.punched())
            return false;
        grContext->flushAndSubmit(surface.get());
        if (!scene.damageTiles.show(tile))
            return false;
    }
    return true;
}

// The next rendering update waits for this answer: not behind the page's work (Engine.h)
static void answerEngine(CompositorScene& scene)
{
    runFrameAnswerOnEngineThread([scene = Ref { scene }] {
        --scene->answersOnTheWay;
        if (auto* view = WebView::fromID(scene->viewId))
            view->didComposite();
    });
}

// false when the frame waits for its tiles or WebGL frames and is asked for again
static bool compositeScene(CompositorScene& scene)
{
    auto idle = makeScopeExit([&] { setFramePhase(scene, 0); });
    ASSERT(Compositor::isCompositorThread());
    // Tick for the scrolling thread: it applies new scroll positions when the
    // engine thread does not do a rendering update in time, and continues
    // scroll animations. If one runs, the next frame is needed too.
    bool keepTicking = Scrolling::displayDidRefresh(scene.viewId);
    auto tickAgain = makeScopeExit([&] {
        if (keepTicking)
            scene.requestScrollingTick();
    });
    OptionSet<CompositionReason> reasons;
    bool notify = false;
    bool firstPaint = false;
    bool repaintAll = false;
    IntSize pixelSize;
    float deviceScaleFactor = 1;
    HashSet<Ref<CoordinatedPlatformLayer>> layersToRemove;
    RefPtr<CoordinatedPlatformLayer> scrollLayer;
    SkColor background = SK_ColorWHITE;
    bool pinching = false;
    Locker takeoverLocker { scene.takeoverLock };
    {
        Locker locker { scene.lock };
        scene.frameScheduled = false;
        scene.scrollingTick = false;
        if (scene.invalidated) {
            keepTicking = false;
            return true;
        }
        // Without its tiles the frame would show the layers empty: the view keeps its last frame
        // and the state stays pending until the rendering update that paints them again. The same
        // while the page is taken apart, until the next one has a frame.
        if (scene.tilesReleased || scene.held) {
            keepTicking = false;
            if (std::exchange(scene.notifyEngine, false)) {
                ++scene.answersOnTheWay;
                answerEngine(scene);
            }
            return true;
        }
        // Only show the rendering update when all its tiles are painted (the
        // last finished tile schedules the next frame), like WPE. Until then no
        // frame: animations and scrolling wait as long as the painting takes
        // (#220). The upload would wait for them anyway (patch 0025), but
        // blocking this thread, without ticks for the scrolling thread.
        // Tiles painted ahead of the view (out of view, or new while it moves, patch 0097) do not
        // count: each shows when it is done (didPrepaintTile).
        if (scene.reasons.contains(CompositionReason::RenderingUpdate)) {
            if (scene.pendingTiles.load()) {
                scene.waitingForTiles = true;
                // At the latest look again in the next display frame
                scene.scheduleFrameLocked(CompositorScene::tiles);
                return false;
            }
            // The same for the bitmaps of its WebGL canvases, which bring the frame when they arrive
            if (!WebGLFrames::arrived(scene.pendingWebGLFrame)) {
                scene.waitingForTiles = false;
                scene.scheduleFrameLocked(scene.pendingWebGLFrame);
                return false;
            }
        }
        scene.waitingForTiles = false;
        reasons = std::exchange(scene.reasons, { });
        notify = std::exchange(scene.notifyEngine, false);
        // Every way out of this frame below answers
        if (notify)
            ++scene.answersOnTheWay;
        // Report the first paint with the rendering update that brings it: its
        // tiles are in the frame
        if (reasons.contains(CompositionReason::RenderingUpdate)) {
            firstPaint = std::exchange(scene.firstPaint, false);
            scene.paintingRestarted = false;
        }
        repaintAll = std::exchange(scene.repaintAll, false);
        layersToRemove = std::exchange(scene.pendingLayersToRemove, { });
        if (std::exchange(scene.hasPendingLayers, false))
            scene.committedLayers = std::exchange(scene.pendingLayers, { });
        if (reasons.contains(CompositionReason::RenderingUpdate)) {
            scene.viewport = { scene.pendingViewport.scale, scene.viewport.scrollPosition, scene.pendingViewport.documentRect, scene.pendingViewport.visibleSize };
            scene.scrollLayer = scene.pendingScrollLayer;
            scene.background = scene.pendingBackground;
            // The engine thread shows the target of the gesture itself now
            if (scene.pinchZoom && !scene.pinchActive && scene.pendingPinchCommit >= scene.pinchCommit) {
                scene.pinchZoom = std::nullopt;
                scene.pinchDropped = false;
            }
        }
        scrollLayer = scene.scrollLayer;
        background = scene.background;
        pinching = !!scene.pinchZoom;
        pixelSize = scene.pixelSize;
        deviceScaleFactor = scene.deviceScaleFactor;
    }
    // During a gesture read the scroll position from the layers every frame
    if (pinching && !reasons.isEmpty())
        reasons.add(CompositionReason::AsyncScrolling);

    auto notifyEngine = [&] {
        if (notify)
            answerEngine(scene);
    };
    // A frame that shows nothing (no GPU, no canvas yet) leaves the first paint and its rendering
    // update to the next frame, which the arriving canvas schedules (forceRepaint)
    auto skipFrame = [&] {
        if (firstPaint) {
            Locker locker { scene.lock };
            scene.firstPaint = true;
            scene.reasons.add(CompositionReason::RenderingUpdate);
        }
        notifyEngine();
    };

    // Phases for the stall diagnostics (stallState): 1 GPU context, 11 removed layers, 12 state
    // lock, 13 compositing state (131 and 132 a layer's lock, 135 its flush, 133 and 134 after
    // it), 14 tile updates, 2 to 5 below
    setFramePhase(scene, 1);
    Gpu::Scope scope;
    setFramePhase(scene, 11);
    for (auto& layer : layersToRemove)
        layer->invalidateTarget();
    layersToRemove.clear();

    auto* grContext = Gpu::context();
    if (!scope || !grContext || Compositor::isLost() || reasons.isEmpty()) {
        skipFrame();
        return true;
    }

    std::optional<FloatPoint> shownScrollPosition;
    setFramePhase(scene, 12);
    {
        Locker stateLocker { scene.stateLock };
        scene.rootLayer->flushPositionChanges(reasons, true);
        for (auto& layer : scene.committedLayers)
            layer->flushPositionChanges(reasons, true);
        // Positions are now as shown (otherwise the same as in the last frame)
        if (scrollLayer && reasons.containsAny({ CompositionReason::RenderingUpdate, CompositionReason::AsyncScrolling })) {
            Locker locker { scrollLayer->lock() };
            auto position = scrollLayer->position();
            shownScrollPosition = FloatPoint { -position.x(), -position.y() };
        }
    }
    // Pinch gesture: scale and move the shown tiles until the engine thread
    // took over the target
    std::optional<PinchViewport> shown;
    std::optional<PinchViewport> target;
    {
        Locker locker { scene.lock };
        if (shownScrollPosition)
            scene.viewport.scrollPosition = *shownScrollPosition;
        if (scene.pinchZoom) {
            shown = scene.viewport;
            target = scene.pinchZoom->target();
        }
    }

    Vector<Ref<CoordinatedPlatformLayer>, 16> layersWithTileUpdates;
    setFramePhase(scene, 13);
    scene.flushingLayer.store(-1, std::memory_order_relaxed);
    scene.rootLayer->flushCompositingState(reasons, true);
    size_t index = 0;
    for (auto& layer : scene.committedLayers) {
        scene.flushingLayer.store(index, std::memory_order_relaxed);
        waitForLayerLock(scene, layer.get(), index);
        // 135: the call of the layer's flush (inside it the step of patch 0062 says more)
        setFramePhase(scene, 135);
        layer->flushCompositingState(reasons, true);
        waitForLayerLock(scene, layer.get(), index++, 132);
        // 133: asks for tile updates (the layer's lock without a Skia target), 134: appends (malloc)
        setFramePhase(scene, 133);
        bool tileUpdates = layer->hasPendingBackingStoreTileUpdates();
        setFramePhase(scene, 134);
        if (tileUpdates)
            layersWithTileUpdates.append(layer);
        setFramePhase(scene, 13);
    }
    takeoverLocker.unlockEarly();
    setFramePhase(scene, 14);
    for (auto& layer : layersWithTileUpdates)
        layer->processPendingBackingStoreTileUpdates();

    setFramePhase(scene, 2);
    // Without a canvas (not there yet) only take the state
    if (!Gpu::hasCanvas(scene.viewId)) {
        skipFrame();
        return true;
    }

    auto& rootLayer = scene.rootLayer->ensureSkiaTarget();
    TransformationMatrix matrix;
    matrix.scale(deviceScaleFactor);
    if (target) {
        float factor = target->scale / shown->scale;
        matrix.translate(factor * shown->scrollPosition.x() - target->scrollPosition.x(), factor * shown->scrollPosition.y() - target->scrollPosition.y());
        matrix.scale(factor);
    }
    rootLayer.setTransform(matrix);

    // Damage tracking (#220): prepareFrame() collects what changed first. A frame
    // without a change is neither composited nor shown, the canvas keeps the
    // last one. A frame that changes only a few damage tiles composites only
    // those, each into its own canvas over the view canvas (DamageTiles.h).
    // Otherwise the whole view is composited into the framebuffer, which is new
    // every frame. A new size (new canvas) and forceRepaint() show the whole view.
    repaintAll |= pixelSize != scene.shownSize;
    std::optional<Damage> frameDamage;
    if (scene.damageMode)
        frameDamage.emplace(pixelSize, *scene.damageMode);
    // BL_DAMAGE=0 (reference of tests/core/damage-test.mjs): every frame is
    // composited and shown whole
    bool skipUnchanged = engineConfig().skipUnchangedFrames;
    setFramePhase(scene, 3);
    auto prepared = rootLayer.prepareFrame(pixelSize, frameDamage);
    bool hasRunningAnimations = prepared.hasRunningAnimations;
    auto finishFrame = makeScopeExit([&] {
        rootLayer.finishFrame();
    });
    // Layers the host shows itself (HostLayers.h): which go to the host or come back adds damage.
    // Not while the view gets a new size or a pinch gesture moves everything.
    bool hostLayersAllowed = skipUnchanged && !repaintAll && !pinching && engineConfig().hostLayers;
    scene.hostLayers.update(prepared.embedderLayers, frameDamage ? &*frameDamage : nullptr, hostLayersAllowed);
    bool changed = repaintAll || !frameDamage || !frameDamage->isEmpty();
    if (changed || !skipUnchanged) {
        std::optional<Vector<DamageTiles::Tile>> tiles;
        // Video holes are placed by whole frames (VideoOverlay.h): tiles stay off them
        if (!repaintAll && frameDamage && skipUnchanged) {
            prepared.rectsDrawnWhole.appendVector(VideoOverlay::holes(scene.viewId));
            tiles = scene.damageTiles.tilesFor(pixelSize, deviceScaleFactor, *frameDamage, prepared.rectsDrawnWhole);
        }
        if (tiles && !compositeTiles(scene, rootLayer, *tiles, background, hasRunningAnimations))
            tiles = std::nullopt;
        if (tiles)
            scene.damageTiles.didShowTiles();
        if (!tiles) {
            auto surface = Gpu::framebufferSurface(scene.viewId, pixelSize.width(), pixelSize.height());
            if (!surface) {
                skipFrame();
                return true;
            }
            auto* canvas = surface->getCanvas();
            // Holes of videos the host shows behind the canvas (#232)
            VideoOverlay::Frame overlayFrame(scene.viewId, *canvas);
            hasRunningAnimations |= rootLayer.drawFrame(*canvas, background);
            setFramePhase(scene, 4);
            grContext->flushAndSubmit(surface.get());
            setFramePhase(scene, 5);
            Gpu::showFramebuffer(scene.viewId);
            overlayFrame.shown();
            scene.damageTiles.didShowWholeFrame();
        }
        scene.shownSize = pixelSize;
        s_framesShown.fetch_add(1, std::memory_order_relaxed);
    } else {
        // Tile uploads of the rendering update
        grContext->flushAndSubmit();
    }
    // In the same task as the frame: the host shows both together
    scene.hostLayers.present(rootLayer);
    if (firstPaint)
        WebView::firstPaintShown(scene.viewId);

    if (hasRunningAnimations)
        scene.requestComposition(CompositionReason::Animation);
    notifyEngine();
    return true;
}

extern "C" EMSCRIPTEN_KEEPALIVE int bl__compositor_frame(CompositorScene* scenePointer, int late)
{
    // The reference from scheduleFrameLocked()
    Ref scene = adoptRef(*scenePointer);
    static std::atomic<bool> loggedLate;
    if (late && !loggedLate.exchange(true))
        log("Compositor: no animation frame for 500 ms, frame from a timer");
    return compositeScene(scene);
}

void CompositorScene::pinch(PinchPhase phase, float factor, FloatPoint focus)
{
    Locker locker { lock };
    switch (phase) {
    case PinchPhase::Begin:
        if (!scrollLayer || pinchDropped)
            return;
        // If the engine thread does not show the last gesture yet, continue from its target
        pinchZoom.emplace(pinchZoom ? pinchZoom->target() : viewport, focus);
        pinchActive = true;
        return;
    case PinchPhase::Update:
        if (!pinchActive)
            return;
        pinchZoom->update(factor, focus);
        break;
    case PinchPhase::End:
    case PinchPhase::Cancel:
        if (!pinchActive)
            return;
        pinchActive = false;
        if (phase == PinchPhase::Cancel)
            pinchZoom->cancel();
        commitPinchLocked();
        break;
    }
    reasons.add(CompositionReason::AsyncScrolling);
    scheduleFrameLocked();
}

bool CompositorScene::scrollPinch(FloatSize delta)
{
    Locker locker { lock };
    if (!pinchZoom || pinchDropped)
        return false;
    pinchZoom->scrollBy(delta);
    if (!pinchActive)
        commitPinchLocked();
    reasons.add(CompositionReason::AsyncScrolling);
    scheduleFrameLocked();
    return true;
}

// After the gesture the engine thread takes over the target (tiles are
// repainted sharp, the page gets the visualViewport events). If a new target
// arrives before that, it only takes the last one.
void CompositorScene::commitPinchLocked()
{
    bool scheduled = pinchRequest.has_value();
    pinchRequest = PinchRequest { pinchZoom->target().scale, pinchZoom->target().scrollPosition, ++pinchCommit };
    if (scheduled)
        return;
    runOnEngineThread([scene = Ref { *this }] {
        std::optional<PinchRequest> request;
        {
            Locker locker { scene->lock };
            request = std::exchange(scene->pinchRequest, std::nullopt);
        }
        auto* view = WebView::fromID(scene->viewId);
        if (request && view)
            view->setPageScale(request->scale, request->scrollPosition, request->commit);
    });
}

// ------------------------------------------------------------ CompositorScene

static Lock s_scenesLock;

static HashMap<int, RefPtr<CompositorScene>>& scenes() WTF_REQUIRES_LOCK(s_scenesLock)
{
    static NeverDestroyed<HashMap<int, RefPtr<CompositorScene>>> map;
    return map;
}

RefPtr<CompositorScene> CompositorScene::forView(int viewId)
{
    Locker locker { s_scenesLock };
    return scenes().get(viewId);
}

CompositorScene::CompositorScene(int viewId, std::optional<Damage::Mode> damageMode)
    : viewId(viewId)
    , rootLayer(CoordinatedPlatformLayer::create())
    , damageMode(damageMode)
    , framePhaseSince(MonotonicTime::now().secondsSinceEpoch().value())
{
}

void CompositorScene::requestComposition(CompositionReason reason)
{
    Locker locker { lock };
    reasons.add(reason);
    scheduleFrameLocked();
}

void CompositorScene::requestScrollingTick()
{
    Locker locker { lock };
    scrollingTick = true;
    scheduleFrameLocked();
}

void CompositorScene::setHidden(bool value)
{
    Locker locker { lock };
    hidden = value;
    if (!hidden && (!reasons.isEmpty() || scrollingTick || notifyEngine))
        scheduleFrameLocked();
}

void CompositorScene::scheduleFrameLocked(int awaited)
{
    if (frameScheduled || invalidated || hidden)
        return;
    frameScheduled = true;
    Compositor::dispatch([scene = Ref { *this }, awaited]() mutable {
        bl_compositor_request_frame(&scene.leakRef(), awaited);
    });
}

// ------------------------------------------------------------ Engine thread

// WebCore asks for the compositor context through PlatformDisplay::sharedDisplay().
// There is no real EGL context (skiaGLContext() is always nullptr on PORT=Wasm),
// the display only needs Emscripten's EGL replacement, no WebGL.
class PlatformDisplayWasm final : public PlatformDisplay {
public:
    explicit PlatformDisplayWasm(Ref<GLDisplay>&& display)
        : PlatformDisplay(WTF::move(display))
    {
    }

private:
    Type type() const final { return Type::Surfaceless; }
};

static bool ensureSharedDisplay()
{
    if (PlatformDisplay::sharedDisplayIfExists())
        return true;
    auto display = GLDisplay::create(eglGetDisplay(EGL_DEFAULT_DISPLAY));
    if (!display)
        return false;
    PlatformDisplay::setSharedDisplay(makeUnique<PlatformDisplayWasm>(display.releaseNonNull()));
    return true;
}

bool LayerTreeHostWasm::isAvailable()
{
    return Compositor::composites() && ensureSharedDisplay();
}

void LayerTreeHostWasm::ensureDisplay()
{
    if (!ensureSharedDisplay())
        log("No EGL display: pages with layers would end the engine");
}

// Like WPE (LayerTreeHost): the damage settings of the page
static std::optional<Damage::Mode> frameDamageMode(const Settings& settings)
{
    if (!settings.propagateDamagingInformation() || !settings.useDamagingInformationForCompositing())
        return std::nullopt;
    return settings.unifyDamagedRegions() ? Damage::Mode::BoundingBox : Damage::Mode::Rectangles;
}

LayerTreeHostWasm::LayerTreeHostWasm(WebView& view)
    : m_view(view)
    , m_scene(CompositorScene::create(view.id(), frameDamageMode(view.page().settings())))
    , m_damagePropagation(view.page().settings().propagateDamagingInformation())
    , m_releaseTilesTimer(RunLoop::mainSingleton(), "LayerTreeHostWasm::releaseTiles"_s, [this] { releaseTiles(); })
    , m_paintingWatch(RunLoop::mainSingleton(), "LayerTreeHostWasm::watchPainting"_s, [this] { watchPainting(); })
{
    m_scene->rootLayer->setDamagePropagationEnabled(m_damagePropagation);
    {
        Locker locker { m_scene->rootLayer->lock() };
        m_scene->rootLayer->setAnchorPoint(FloatPoint3D(0, 0, 0));
        m_scene->rootLayer->setSize(FloatSize(view.size()));
    }
    {
        Locker locker { m_scene->lock };
        m_scene->pixelSize = view.pixelSize();
        m_scene->deviceScaleFactor = view.deviceScaleFactor();
    }
    {
        Locker locker { s_scenesLock };
        scenes().set(view.id(), m_scene.ptr());
    }
    // The CPU paints tiles (PlatformDisplay has no GL context for background
    // threads), only DDL needs the proxy
    m_paintingEngine = SkiaPaintingEngine::create(nullptr);
    if (auto delay = Seconds::fromMilliseconds(engineConfig().slowTileMs))
        m_paintingEngine->delayNextTileForTesting(delay);
}

LayerTreeHostWasm::~LayerTreeHostWasm()
{
    detachScene();
    // From here on no painting job reaches us through its layer
    SkiaPaintingEngine::retire(WTF::move(m_paintingEngine));
    // Layers can outlive us (detached ones too, held by jobs, buffer proxies or the compositor)
    m_clientLayers.forEach([](auto& layer) {
        layer.invalidateClient();
    });
    HashSet<Ref<CoordinatedPlatformLayer>> layers;
    {
        Locker locker { m_layersLock };
        layers = WTF::move(m_layers);
    }
    layers.addAll(std::exchange(m_layersToRemove, { }));
    {
        Locker locker { m_scene->lock };
        m_scene->invalidated = true;
        layers.addAll(std::exchange(m_scene->pendingLayers, { }));
        layers.addAll(std::exchange(m_scene->pendingLayersToRemove, { }));
        m_scene->pendingScrollLayer = nullptr;
        m_scene->scrollLayer = nullptr;
    }
    // The targets (textures) belong to the compositor thread
    Compositor::dispatch([scene = m_scene.copyRef(), layers = WTF::move(layers)]() mutable {
        Gpu::Scope scope;
        for (auto& layer : layers)
            layer->invalidateTarget();
        for (auto& layer : std::exchange(scene->committedLayers, { }))
            layer->invalidateTarget();
        scene->rootLayer->invalidateTarget();
    });
}

void LayerTreeHostWasm::updateRootLayer()
{
    Vector<Ref<CoordinatedPlatformLayer>> children;
    if (m_rootCompositingLayer) {
        children.append(downcast<GraphicsLayerCoordinated>(m_rootCompositingLayer)->coordinatedPlatformLayer());
        if (m_overlayCompositingLayer)
            children.append(downcast<GraphicsLayerCoordinated>(m_overlayCompositingLayer)->coordinatedPlatformLayer());
    }
    {
        Locker locker { m_scene->rootLayer->lock() };
        m_scene->rootLayer->setChildren(WTF::move(children));
    }
    m_layersChanged = true;
}

void LayerTreeHostWasm::setRootCompositingLayer(GraphicsLayer* layer)
{
    if (m_rootCompositingLayer == layer)
        return;
    m_rootCompositingLayer = layer;
    updateRootLayer();
}

void LayerTreeHostWasm::setViewOverlayRootLayer(GraphicsLayer* layer)
{
    if (m_overlayCompositingLayer == layer)
        return;
    m_overlayCompositingLayer = layer;
    updateRootLayer();
}

void LayerTreeHostWasm::sizeDidChange(IntSize pixelSize, float deviceScaleFactor)
{
    if (m_view) {
        Locker locker { m_scene->rootLayer->lock() };
        m_scene->rootLayer->setSize(FloatSize(m_view->size()));
    }
    {
        Locker locker { m_scene->lock };
        m_scene->pixelSize = pixelSize;
        m_scene->deviceScaleFactor = deviceScaleFactor;
    }
    m_compositionRequired = true;
}

void LayerTreeHostWasm::forceRepaint()
{
    Locker locker { m_scene->lock };
    m_scene->repaintAll = true;
    m_scene->reasons.add(CompositionReason::Animation);
    m_scene->scheduleFrameLocked();
}

// A hidden view gives back the memory of its tiles, which in a browser without a GPU of its own
// (SwiftShader, integrated GPUs of phones and Chromebooks) is system memory: about 25 MB for a
// simple page, often 100 MB and more for a news site. Like Chrome, which drops the tiles of
// background tabs. Long enough that switching back and forth between two tabs keeps them.
static constexpr Seconds releaseTilesDelay = 10_s;

void LayerTreeHostWasm::setVisible(bool visible)
{
    m_scene->setHidden(!visible);
    if (visible)
        m_releaseTilesTimer.stop();
    else
        m_releaseTilesTimer.startOneShot(releaseTilesDelay);
}

// Hidden there is no rendering update, so no layer gets tiles again before the view is shown. The
// textures go back to the BitmapTexturePool, which frees them after 3 s unused; Skia's cache
// drops what no view drew since.
void LayerTreeHostWasm::releaseTiles()
{
    // First, so that no frame takes over or shows a layer without its tiles
    m_tilesReleased = true;
    {
        Locker locker { m_scene->lock };
        m_scene->tilesReleased = true;
    }
    Vector<Ref<CoordinatedPlatformLayer>> layers;
    {
        Locker locker { m_layersLock };
        layers = copyToVector(m_layers);
    }
    layers.removeAllMatching([](auto& layer) {
        return !layer->releaseTiles();
    });
    Compositor::dispatch([layers = WTF::move(layers)] {
        Gpu::Scope scope;
        for (auto& layer : layers)
            layer->releaseTargetTiles();
        if (auto* context = scope ? Gpu::context() : nullptr)
            context->performDeferredCleanup(std::chrono::milliseconds(static_cast<long long>(releaseTilesDelay.milliseconds())));
    });
    debugLog("View %d: tiles of %zu layers released", m_scene->viewId, layers.size());
    // Hidden, the frame that was due paints them again when shown (WebView::setVisible)
    if (m_view)
        m_view->scheduleRenderingUpdate();
}

void LayerTreeHostWasm::detachScene()
{
    {
        Locker locker { s_scenesLock };
        if (scenes().get(m_scene->viewId) == m_scene.ptr())
            scenes().remove(m_scene->viewId);
    }
    Compositor::dispatch([viewId = m_scene->viewId] {
        VideoOverlay::forgetView(viewId);
        DamageTiles::forgetView(viewId);
        HostLayers::forgetView(viewId);
    });
}

void LayerTreeHostWasm::didApplyPinch(unsigned commit)
{
    m_pinchCommit = commit;
    m_compositionRequired = true;
}

void LayerTreeHostWasm::dropPinch()
{
    unsigned commit;
    {
        Locker locker { m_scene->lock };
        if (!m_scene->pinchZoom)
            return;
        m_scene->pinchActive = false;
        m_scene->pinchDropped = true;
        m_scene->pinchRequest = std::nullopt;
        commit = ++m_scene->pinchCommit;
    }
    didApplyPinch(commit);
}

String LayerTreeHostWasm::stallState() const
{
    Locker locker { m_scene->lock };
    auto flag = [](bool value) { return value ? '1' : '0'; };
    return makeString("waiting "_s, flag(m_waitingForCompositor), ", frame scheduled "_s, flag(m_scene->frameScheduled), ", waiting for tiles "_s, flag(m_scene->waitingForTiles),
        " ("_s, m_scene->pendingTiles.load(), "), hidden "_s, flag(m_scene->hidden), ", reasons "_s, m_scene->reasons.toRaw(), ", notify "_s, flag(m_scene->notifyEngine), ", answers on the way "_s, m_scene->answersOnTheWay.load(),
        ", compositor phase "_s, static_cast<unsigned>(m_scene->framePhase.load()), " for "_s, static_cast<int>(MonotonicTime::now().secondsSinceEpoch().value() - m_scene->framePhaseSince.load()), " s, layer "_s,
        m_scene->flushingLayer.load(), " of "_s, m_scene->committedLayers.size(), " at step "_s,
        CoordinatedPlatformLayer::flushStepForDiagnostics().load(std::memory_order_relaxed));
}

// A tile whose painting never ends (Safari on macOS computed such edges, #917) would hold up the
// frame, and so the view, for good. Counted in checks and not in time: a computer that slept or a
// browser that stopped its workers makes one check late, not all of them.
static constexpr Seconds paintingCheckInterval = 2_s;

void LayerTreeHostWasm::watchPainting()
{
    // A long tile makes drawing steps, only one that is stuck in a step (or that takes that long for
    // one) does not
    bool painted = m_paintingEngine->paintedSinceLastAsked();
    if (!m_waitingForCompositor) {
        m_paintingWatch.stop();
        return;
    }
    {
        Locker locker { m_scene->lock };
        if (painted || !m_scene->waitingForTiles || m_scene->paintingRestarted) {
            m_checksWithoutPainting = 0;
            return;
        }
        if (++m_checksWithoutPainting < m_checksUntilRestart)
            return;
        // The compositor waits, so no frame is taking over the layers, and from here on none does
        // before the flush() that has the new tiles
        m_scene->tilesReleased = true;
        m_scene->waitingForTiles = false;
        m_scene->paintingRestarted = true;
    }
    log("View %d: no tile painted for %.0f s (%u wait), painting them all again", m_scene->viewId,
        (paintingCheckInterval * m_checksWithoutPainting).seconds(), m_scene->pendingTiles.load());
    // The step may only take that long: the later frames of this view get more time
    m_checksUntilRestart *= 4;
    m_checksWithoutPainting = 0;
    SkiaPaintingEngine::retire(std::exchange(m_paintingEngine, SkiaPaintingEngine::create(nullptr)));
    // Nobody counts down the tiles of the retired engine
    m_scene->pendingTiles = 0;
    releaseTiles();
}

bool LayerTreeHostWasm::compositorIdleWhileWaiting() const
{
    if (!m_waitingForCompositor || m_scene->framePhase.load() || m_scene->answersOnTheWay.load())
        return false;
    Locker locker { m_scene->lock };
    return !m_scene->frameScheduled && !m_scene->notifyEngine && !m_scene->waitingForTiles && m_scene->reasons.isEmpty() && !m_scene->hidden;
}

void LayerTreeHostWasm::flushLayerStates()
{
    Locker stateLocker { m_scene->stateLock };
    Locker layersLocker { m_layersLock };
    for (auto& layer : m_layers)
        layer->flushPendingState();
}

void LayerTreeHostWasm::holdLayerStates()
{
    // The next flush() has something to say even if no layer changes
    m_layersChanged = true;
    Locker takeoverLocker { m_scene->takeoverLock };
    Locker locker { m_scene->lock };
    m_scene->held = true;
}

void LayerTreeHostWasm::updateShowsOldState()
{
    m_showsOldState = false;
    if (m_view) {
        m_view->page().forEachDocument([&](Document& document) {
            m_showsOldState |= document.renderingIsSuppressedForViewTransition();
        });
    }
}

void LayerTreeHostWasm::flush(bool firstPaint)
{
    updateShowsOldState();
    if (!m_showsOldState) {
        for (auto& layer : std::exchange(m_layersOfOldState, { }))
            removeLayer(layer);
    }

    flushLayerStates();

    if (std::exchange(m_layersChanged, false)) {
        Locker locker { m_scene->lock };
        {
            Locker layersLocker { m_layersLock };
            m_scene->pendingLayers = m_layers;
        }
        m_scene->hasPendingLayers = true;
        m_scene->pendingLayersToRemove.addAll(std::exchange(m_layersToRemove, { }));
        m_compositionRequired = true;
    }

    // Release images that are only held here
    m_imageBackingStores.removeIf([](auto& entry) {
        return entry.value->hasOneRef();
    });

    // The first rendering update since the tiles were released brings them again
    if (!std::exchange(m_compositionRequired, false) && !m_tilesReleased)
        return;
    m_waitingForCompositor = true;
    if (!m_paintingWatch.isActive()) {
        m_checksWithoutPainting = 0;
        m_paintingWatch.startRepeating(paintingCheckInterval);
    }
    RefPtr<CoordinatedPlatformLayer> scrollLayer;
    PinchViewport viewport;
    SkColor background = SK_ColorWHITE;
    if (m_view) {
        viewport = m_view->pinchViewport();
        auto* frameView = m_view->mainFrameView();
        if (auto* layer = frameView ? frameView->graphicsLayerForScrolledContents() : nullptr)
            scrollLayer = &downcast<GraphicsLayerCoordinated>(*layer).coordinatedPlatformLayer();
        if (frameView)
            background = backgroundOf(*frameView);
    }
    Locker locker { m_scene->lock };
    m_scene->pendingViewport = viewport;
    m_scene->pendingScrollLayer = WTF::move(scrollLayer);
    m_scene->pendingBackground = background;
    m_scene->pendingPinchCommit = m_pinchCommit;
    m_scene->held = false;
    m_scene->reasons.add(CompositionReason::RenderingUpdate);
    m_scene->pendingWebGLFrame = WebGLFrames::lastSent();
    m_scene->notifyEngine = true;
    m_scene->firstPaint |= firstPaint;
    if (std::exchange(m_tilesReleased, false)) {
        m_scene->tilesReleased = false;
        m_scene->repaintAll = true;
    }
    m_scene->scheduleFrameLocked();
}

Ref<CoordinatedImageBackingStore> LayerTreeHostWasm::imageBackingStore(Ref<NativeImage>&& nativeImage)
{
    auto nativeImageID = nativeImage->uniqueID();
    return m_imageBackingStores.ensure(nativeImageID, [&] {
        return CoordinatedImageBackingStore::create(WTF::move(nativeImage));
    }).iterator->value;
}

void LayerTreeHostWasm::attachLayer(CoordinatedPlatformLayer& layer)
{
    layer.setDamagePropagationEnabled(m_damagePropagation);
    m_clientLayers.add(layer);
    {
        Locker locker { m_layersLock };
        m_layers.add(layer);
    }
    m_layersToRemove.remove(layer);
    m_layersChanged = true;
}

// The page let go of the layer. In a view transition it is still part of the old state the view shows, and
// the compositor may not even have taken its tiles yet: it goes once the frame renders again (flush).
void LayerTreeHostWasm::detachLayer(CoordinatedPlatformLayer& layer)
{
    if (m_showsOldState)
        m_layersOfOldState.add(layer);
    else
        removeLayer(layer);
}

void LayerTreeHostWasm::removeLayer(CoordinatedPlatformLayer& layer)
{
    layer.purgeBackingStores();
    {
        Locker locker { m_layersLock };
        m_layers.remove(layer);
    }
    m_layersToRemove.add(layer);
    m_layersChanged = true;
}

void LayerTreeHostWasm::notifyCompositionRequired()
{
#if ENABLE(SCROLLING_THREAD)
    if (ScrollingThread::isCurrentThread()) {
        m_compositionRequiredInScrollingThread = true;
        return;
    }
#endif
    m_compositionRequired = true;
}

void LayerTreeHostWasm::requestComposition(CompositionReason reason)
{
#if ENABLE(SCROLLING_THREAD)
    // Like WebKit2: the scrolling thread moved layers, take the new state right
    // here (the engine thread may be blocked)
    if (ScrollingThread::isCurrentThread()) {
        flushLayerStates();
        if (!m_compositionRequiredInScrollingThread.exchange(false))
            return;
    }
#endif
    m_scene->requestComposition(reason);
}

RunLoop* LayerTreeHostWasm::compositingRunLoop() const
{
    return &RunLoop::mainSingleton();
}

void LayerTreeHostWasm::didPaintTile()
{
    // Comes from the painting threads. The last finished tile wakes the compositor.
    if (--m_scene->pendingTiles)
        return;
    Locker locker { m_scene->lock };
    if (!std::exchange(m_scene->waitingForTiles, false))
        return;
    Compositor::dispatch([scene = m_scene] {
        bl_compositor_tiles_painted(scene.ptr());
    });
}

void LayerTreeHostWasm::didPrepaintTile()
{
    // From the painting threads: a tile painted ahead of the view is done, the next frame takes it
    // (nothing waited for it, SkiaPaintingEngine::prepaint)
    m_scene->requestComposition(CompositionReason::Animation);
}

Ref<GraphicsLayer> LayerTreeHostWasm::createGraphicsLayer(GraphicsLayer::Type layerType, GraphicsLayerClient& client)
{
    return adoptRef(*new GraphicsLayerCoordinated(layerType, client, CoordinatedPlatformLayer::create(*this)));
}

} // namespace BrowserLite

// For tests, only with BL_TEST_HOOKS=1 (-1 otherwise): frames put on screen
// so far (tests/core/damage-test.mjs)
extern "C" EMSCRIPTEN_KEEPALIVE int bl_frames_shown_for_testing()
{
    if (!BrowserLite::engineConfig().testHooks)
        return -1;
    return static_cast<int>(BrowserLite::s_framesShown.load(std::memory_order_relaxed));
}
