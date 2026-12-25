// GPU rasterization: Skia (Ganesh) paints through the browser's WebGL 2.
//
// One WebGL 2 context per thread, each on its own OffscreenCanvas: the engine
// thread paints views without layers, the compositor thread (Compositor.h)
// composites the layers. Every view has a target surface (texture). For
// presentation it goes into the framebuffer of the context and from there via
// transferToImageBitmap without a copy into the canvas of the view
// (engine-pre.js).
//
// Our WebGL bridge (platform/wasm/angle) switches GL contexts itself. So Skia
// makes its context current before every GL call (patch 0020), everything else
// that needs GL runs inside a Gpu::Scope.
//
// After a context loss the thread paints on the CPU until the browser restores
// the context. Then Skia gets a new one.
#pragma once

#include <cstdint>
#include <optional>
#include <skia/core/SkRefCnt.h>

class GrDirectContext;
class SkSurface;

namespace BrowserLite::Gpu {

// The context of this thread, created on the first call. nullptr without
// WebGL 2, after a loss or when turned off (BL_GPU=0).
GrDirectContext* context();

// Makes Skia's GL context current and afterwards the previous one again
class Scope {
public:
    Scope();
    ~Scope();
    explicit operator bool() const { return m_active; }

private:
    int m_previous { 0 };
    bool m_active { false };
};

// Target surface for a view (texture, the content stays between frames)
sk_sp<SkSurface> createSurface(int width, int height);

// Submit and present: surface into the canvas of the view. Needs a scope.
// false if the view has no canvas in the engine worker (yet).
bool present(int viewId, SkSurface&);

// How big the framebuffer is for a frame of width x height. Exact: the view canvas and host layers
// (HostLayers.h). SharedByTiles: damage tiles and regions (DamageTiles.h), several of other sizes
// per frame, share one size, the bounding size of the tiles of the last 2 to 4 seconds; the frame
// lies in its top left corner, which is what the host's tile canvases show (object-fit: none; in
// WebKit hosts only that corner is drawn into them, Module.blShowFrame in engine-pre.js).
// Each new size reallocates the drawing buffer of WebGL.
enum class FrameSize : uint8_t { Exact, SharedByTiles };

// Paint directly into the framebuffer of the context (compositor): surface for a frame in
// the size of the view, of a damage tile or of a host layer, clipped to it, nullptr if the view has
// no canvas here. Afterwards showFramebuffer() sends the frame without a copy into the canvas of
// the view or of the tile, showFramebufferInLayer() into that of the layer.
bool hasCanvas(int viewId);
sk_sp<SkSurface> framebufferSurface(int viewId, int width, int height, FrameSize = FrameSize::Exact);
bool showFramebuffer(int viewId, std::optional<unsigned> tile = std::nullopt);
bool showFramebufferInLayer(int viewId, unsigned key);

} // namespace BrowserLite::Gpu
