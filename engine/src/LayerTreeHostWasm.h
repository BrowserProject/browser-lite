// Compositing with layers (Coordinated Graphics), after WebKit2 (LayerTreeHost,
// CoordinatedSceneState, ThreadedCompositor).
//
// WebCore splits the page into layers (GraphicsLayerCoordinated). Every layer
// paints its tiles itself (SkiaPaintingEngine, CPU in background threads). The
// compositor thread (Compositor.h) composites the tiles with Skia on the GPU
// (SkiaCompositingLayer) and shows the frame. Animations of transform/opacity
// keep running there even while the engine thread is busy with the page's JS.
//
// Flow per frame: the engine thread does the rendering update and flush(), the
// compositor takes the new state on the next frame (rAF in its worker) once
// all tiles are painted, and reports "done" back. Only then the next rendering
// update comes.
//
// Damage tracking like WPE (#220): the layers report what changed, a frame
// without a change is neither composited nor shown, a frame with a small change
// shows only the damage tiles it touches (DamageTiles.h). Layers that only
// animate their opacity are shown by the host itself (HostLayers.h).
#pragma once

#include "DamageTiles.h"
#include "HostLayers.h"
#include "PinchZoom.h"
#include <WebCore/CoordinatedCompositionReason.h>
#include <WebCore/CoordinatedPlatformLayer.h>
#include <WebCore/Damage.h>
#include <WebCore/GraphicsLayerFactory.h>
#include <WebCore/IntSize.h>
#include <atomic>
#include <optional>
#include <wtf/HashMap.h>
#include <wtf/HashSet.h>
#include <wtf/Lock.h>
#include <wtf/MonotonicTime.h>
#include <wtf/OptionSet.h>
#include <wtf/RunLoop.h>
#include <wtf/TZoneMallocInlines.h>
#include <wtf/ThreadSafeRefCounted.h>
#include <wtf/ThreadSafeWeakHashSet.h>
#include <wtf/WeakPtr.h>

namespace WebCore {
class CoordinatedImageBackingStore;
class GraphicsLayer;
class NativeImage;
class SkiaPaintingEngine;
}

namespace BrowserLite {

class WebView;

// Shared state of engine and compositor thread (like CoordinatedSceneState)
class CompositorScene final : public ThreadSafeRefCounted<CompositorScene> {
public:
    // damageMode: how frames collect their damage, nullopt = composite the whole view every frame
    static Ref<CompositorScene> create(int viewId, std::optional<WebCore::Damage::Mode> damageMode) { return adoptRef(*new CompositorScene(viewId, damageMode)); }
    // From any thread: state of the view while it paints with layers
    static RefPtr<CompositorScene> forView(int viewId);

    const int viewId;
    const Ref<WebCore::CoordinatedPlatformLayer> rootLayer;
    const std::optional<WebCore::Damage::Mode> damageMode;

    // Taking the layer state (flushPendingState) and reading it
    // (flushPositionChanges) never at the same time: engine, scrolling and compositor thread
    Lock stateLock;
    // Held by the compositor thread while a frame takes over the layers: holdLayerStates() waits for
    // its end. Before the other locks
    Lock takeoverLock;

    Lock lock;
    HashSet<Ref<WebCore::CoordinatedPlatformLayer>> pendingLayers WTF_GUARDED_BY_LOCK(lock);
    bool hasPendingLayers WTF_GUARDED_BY_LOCK(lock) { false };
    HashSet<Ref<WebCore::CoordinatedPlatformLayer>> pendingLayersToRemove WTF_GUARDED_BY_LOCK(lock);
    WebCore::IntSize pixelSize WTF_GUARDED_BY_LOCK(lock);
    float deviceScaleFactor WTF_GUARDED_BY_LOCK(lock) { 1 };
    OptionSet<WebCore::CompositionReason> reasons WTF_GUARDED_BY_LOCK(lock);
    bool frameScheduled WTF_GUARDED_BY_LOCK(lock) { false };
    // A rendering update waits for tiles: the last finished tile brings
    // the frame
    bool waitingForTiles WTF_GUARDED_BY_LOCK(lock) { false };
    // Another painting engine paints its tiles again (LayerTreeHostWasm::watchPainting): not twice, so
    // a drawing step that only takes long gets done
    bool paintingRestarted WTF_GUARDED_BY_LOCK(lock) { false };
    bool notifyEngine WTF_GUARDED_BY_LOCK(lock) { false };
    // Answers (didComposite) sent and not yet taken by the engine thread
    std::atomic<unsigned> answersOnTheWay { 0 };
    // Report "first paint" with this state (WebView::firstPaintShown)
    bool firstPaint WTF_GUARDED_BY_LOCK(lock) { false };
    bool invalidated WTF_GUARDED_BY_LOCK(lock) { false };
    // Hidden view (WebView::setVisible): no frames, what is pending comes when shown
    bool hidden WTF_GUARDED_BY_LOCK(lock) { false };
    // The tiles were released (LayerTreeHostWasm::releaseTiles): no frame is shown until the
    // rendering update that paints them again
    bool tilesReleased WTF_GUARDED_BY_LOCK(lock) { false };
    // The page shown is being taken apart (LayerTreeHostWasm::holdLayerStates): no frame is shown
    // until the next flush()
    bool held WTF_GUARDED_BY_LOCK(lock) { false };
    // Composite and show the whole view on the next frame (new canvas)
    bool repaintAll WTF_GUARDED_BY_LOCK(lock) { false };
    // Next frame even without new content (tick for the scrolling thread)
    bool scrollingTick WTF_GUARDED_BY_LOCK(lock) { false };
    std::atomic<unsigned> pendingTiles { 0 };
    // The last frame of a WebGL canvas that belongs to the rendering update (WebGLFrames.h)
    int pendingWebGLFrame WTF_GUARDED_BY_LOCK(lock) { 0 };
    // Where the compositor thread is in a frame (stall diagnostics, stallState): 0 idle, 1 frame
    // state taken, 2 layers flushed, 3 painting, 4 GPU submit, 5 showing
    std::atomic<uint8_t> framePhase { 0 };
    // MonotonicTime seconds of the last phase change, else of the creation of the scene
    std::atomic<double> framePhaseSince;
    // Phase 13: index of the layer being flushed, -1 the root layer
    std::atomic<int> flushingLayer { -1 };
    // View of the last rendering update (pinch zoom): the layer the main frame
    // moves for scrolling, and the last gesture taken over
    PinchViewport pendingViewport WTF_GUARDED_BY_LOCK(lock);
    RefPtr<WebCore::CoordinatedPlatformLayer> pendingScrollLayer WTF_GUARDED_BY_LOCK(lock);
    // Background of the page (opaque ARGB): what areas without painted tiles show
    uint32_t pendingBackground WTF_GUARDED_BY_LOCK(lock) { 0xffffffff };
    unsigned pendingPinchCommit WTF_GUARDED_BY_LOCK(lock) { 0 };

    // What is visible right now (the scroll position comes from the layer)
    PinchViewport viewport WTF_GUARDED_BY_LOCK(lock);
    RefPtr<WebCore::CoordinatedPlatformLayer> scrollLayer WTF_GUARDED_BY_LOCK(lock);
    uint32_t background WTF_GUARDED_BY_LOCK(lock) { 0xffffffff };
    // Target of the gesture until a rendering update shows it
    std::optional<PinchZoom> pinchZoom WTF_GUARDED_BY_LOCK(lock);
    bool pinchActive WTF_GUARDED_BY_LOCK(lock) { false };
    // It belongs to the page left, which shows until then (dropPinch)
    bool pinchDropped WTF_GUARDED_BY_LOCK(lock) { false };
    unsigned pinchCommit WTF_GUARDED_BY_LOCK(lock) { 0 };
    // Target for the engine thread while it has not picked it up yet
    struct PinchRequest {
        float scale;
        WebCore::FloatPoint scrollPosition;
        unsigned commit;
    };
    std::optional<PinchRequest> pinchRequest WTF_GUARDED_BY_LOCK(lock);

    // Only on the compositor thread
    HashSet<Ref<WebCore::CoordinatedPlatformLayer>> committedLayers;
    DamageTiles damageTiles { viewId };
    HostLayers hostLayers { viewId };
    // The size of the last frame shown
    WebCore::IntSize shownSize;

    // From any thread, the host calls directly: pinch gesture. The target goes
    // from here to the engine thread, so later host input (clicks) only arrives
    // there after the takeover.
    void pinch(PinchPhase, float factor, WebCore::FloatPoint focus);
    // From any thread: the wheel (DOM deltas) moves the scaled view while a
    // gesture runs or the engine thread does not show it yet.
    // false = no gesture, the wheel goes to the scrolling thread as usual
    bool scrollPinch(WebCore::FloatSize delta);

    // From any thread: composite on the next compositor frame
    void requestComposition(WebCore::CompositionReason);
    // The compositor's next frame, once what it waits for is there: a WebGL frame by its number
    // (WebGLFrames.h) or the tiles
    static constexpr int tiles = -1;
    void scheduleFrameLocked(int awaited = 0) WTF_REQUIRES_LOCK(lock);
    // From any thread: tick the scrolling thread on the next frame
    // (ScrollingWasm.h), even if nothing new needs compositing
    void requestScrollingTick();
    void setHidden(bool);

private:
    CompositorScene(int viewId, std::optional<WebCore::Damage::Mode>);
    void commitPinchLocked() WTF_REQUIRES_LOCK(lock);
};

class LayerTreeHostWasm final : public WebCore::GraphicsLayerFactory, public WebCore::CoordinatedPlatformLayer::Client {
    WTF_MAKE_TZONE_ALLOCATED_INLINE(LayerTreeHostWasm);
public:
    explicit LayerTreeHostWasm(WebView&);
    ~LayerTreeHostWasm();

    // Only with the compositor thread (Compositor.h)
    static bool isAvailable();
    // The display WebCore asks for whenever a frame has layers, also when the view paints
    // without them. Engine thread, before the first page
    static void ensureDisplay();

    void setRootCompositingLayer(WebCore::GraphicsLayer*);
    void setViewOverlayRootLayer(WebCore::GraphicsLayer*);
    void sizeDidChange(WebCore::IntSize pixelSize, float deviceScaleFactor);

    // After page->finalizeRenderingUpdate(): layer state to the compositor.
    // firstPaint: it reports WebView::firstPaintShown with the frame that shows
    // this state
    void flush(bool firstPaint = false);
    // After page->didUpdateRendering(), and by flush(): whether a view transition changes a frame now,
    // while the view keeps showing it as it was before. The layers the frame removes then stay
    void updateShowsOldState();
    // Before the layers of the page shown are taken apart: the view keeps its last frame until the
    // next flush(). A frame due would show layers without their children and contents
    void holdLayerStates();
    // The last rendering update is not shown yet
    bool isWaitingForCompositor() const { return m_waitingForCompositor; }
    // From the compositor (engine thread)
    void didComposite() { m_waitingForCompositor = false; }
    // State of the frame pipeline for the log of a view that stopped rendering
    String stallState() const;
    // Waiting for the compositor while it has no frame of ours scheduled, running, to report or
    // reported: its answer got lost (WebView::checkRenderingStall goes on without it)
    bool compositorIdleWhileWaiting() const;
    // Show everything again (e.g. new canvas)
    void forceRepaint();
    // Hidden, the compositor does not composite the view (no animations either); hidden for
    // releaseTilesDelay, the tiles are released
    void setVisible(bool);
    // The layers drop their tiles and the compositor their textures, the view keeps showing its
    // last frame; the next rendering update paints them again
    void releaseTiles();
    // The view keeps painting without layers: nothing through the compositor anymore
    void detachScene();
    // The engine thread took over the target of a pinch gesture
    void didApplyPinch(unsigned commit);
    // Another page is there: a gesture of the last one ends without a target for the new one
    void dropPinch();

private:
    void updateRootLayer();
    // While the compositor has a frame of ours: once it waits for tiles and their painting stands
    // still, a new painting engine paints all tiles again (#918)
    void watchPainting();

    // CoordinatedPlatformLayer::Client
    WebCore::SkiaPaintingEngine& paintingEngine() const override { return *m_paintingEngine; }
    Ref<WebCore::CoordinatedImageBackingStore> imageBackingStore(Ref<WebCore::NativeImage>&&) override;
    void attachLayer(WebCore::CoordinatedPlatformLayer&) override;
    void detachLayer(WebCore::CoordinatedPlatformLayer&) override;
    void notifyCompositionRequired() override;
    bool isCompositionRequiredOrOngoing() const override { return m_compositionRequired || m_waitingForCompositor; }
    void requestComposition(WebCore::CompositionReason) override;
    RunLoop* compositingRunLoop() const override;
    int maxTextureSize() const override { return 4096; }
    void willPaintTile() override { ++m_scene->pendingTiles; }
    void didPaintTile() override;
    void didPrepaintTile() override;

    // GraphicsLayerFactory
    Ref<WebCore::GraphicsLayer> createGraphicsLayer(WebCore::GraphicsLayer::Type, WebCore::GraphicsLayerClient&) override;

    void flushLayerStates();
    void removeLayer(WebCore::CoordinatedPlatformLayer&);

    WeakPtr<WebView> m_view;
    Ref<CompositorScene> m_scene;
    // Also read by the scrolling thread (requestComposition)
    Lock m_layersLock;
    HashSet<Ref<WebCore::CoordinatedPlatformLayer>> m_layers WTF_GUARDED_BY_LOCK(m_layersLock);
    HashSet<Ref<WebCore::CoordinatedPlatformLayer>> m_layersToRemove;
    // Detached, but still shown until the view transition of their frame has changed the page
    HashSet<Ref<WebCore::CoordinatedPlatformLayer>> m_layersOfOldState;
    bool m_showsOldState { false };
    // Every layer that names us as its client, attached or not
    ThreadSafeWeakHashSet<WebCore::CoordinatedPlatformLayer> m_clientLayers;
    WebCore::GraphicsLayer* m_rootCompositingLayer { nullptr };
    WebCore::GraphicsLayer* m_overlayCompositingLayer { nullptr };
    std::unique_ptr<WebCore::SkiaPaintingEngine> m_paintingEngine;
    HashMap<uint64_t, Ref<WebCore::CoordinatedImageBackingStore>> m_imageBackingStores;
    bool m_compositionRequired { false };
    bool m_layersChanged { false };
    bool m_waitingForCompositor { false };
    // Layers report what changed (Settings::propagateDamagingInformation)
    bool m_damagePropagation { false };
    unsigned m_pinchCommit { 0 };
    // The scrolling thread moved layers
    std::atomic<bool> m_compositionRequiredInScrollingThread { false };
    RunLoop::Timer m_releaseTilesTimer;
    bool m_tilesReleased { false };
    RunLoop::Timer m_paintingWatch;
    unsigned m_checksWithoutPainting { 0 };
    unsigned m_checksUntilRestart { 5 };
};

} // namespace BrowserLite
