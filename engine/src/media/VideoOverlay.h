// Video overlay (#232): a <video> with a host element shows the host's own <video> behind the
// view canvas instead of frames copied into the engine. Its composited layer holds a hole punch
// buffer (MediaPlayerPrivateWasm); where the compositor punches that hole (patch 0047) this file
// records the transform, and after a shown frame it tells the host where each video of the view
// goes ("place"). A hole the compositor cannot punch straight into the view (inside an offscreen
// surface of an effect, with opacity, a blend mode, a color filter or perspective) is refused:
// the player goes back to copied frames.
// Without WebGL no compositor draws the page: there the engine thread paints it on the CPU and the
// video clears its hole into those pixels (#768). Then a playing video needs no painting either.
#pragma once

#include <wtf/Vector.h>

class SkCanvas;

namespace WebCore {
class FloatRect;
class IntRect;
class IntSize;
class Region;
}

namespace BrowserLite::VideoOverlay {

// Registers the compositor callback; before the compositor starts
void initialize();

// One frame of a view, composited (compositor thread) or painted on the CPU (engine thread): holes
// punched into target while it lives are placements of this frame
class Frame {
public:
    // Part: a damage tile (DamageTiles.h), which places no video: a hole punched into it where
    // the tile shows it marks the frame as one to show whole. Holes outside the tile do not count.
    enum class Kind : bool { Whole, Part };
    Frame(int viewId, SkCanvas& target, Kind = Kind::Whole);
    // Painted on the CPU into these pixels
    Frame(int viewId, SkCanvas& target, const void* pixels);
    ~Frame();
    // The frame was shown: placements that changed since the last shown frame go to the host. painted:
    // the device pixels drawn anew, null for all; videos elsewhere in the view keep their holes.
    void shown(const WebCore::Region* painted = nullptr);
    // A part with a hole in it
    bool punched() const;
};

// Whether this thread paints a frame of a view on the CPU now, not a canvas of a page or a snapshot
bool isPainting();
// Then: clears rect of the canvas for the video; a hole that is refused goes to the player
void paint(int playerId, SkCanvas&, const WebCore::FloatRect&);

// Where the last frame shown punched holes, in device pixels of the view and clipped to it (on the
// thread that shows it). A damage tile there shows a whole frame instead: through a hole of its own
// it would show that frame's content over the video, and without one the host would keep the
// video where it no longer is (placements change only with whole frames).
Vector<WebCore::IntRect> holes(int viewId);

// The pixels of area moved by delta in the frame painted on the CPU, and the holes in them along (out
// of the area: gone). Returns where they are now: painted again, they tell the host their new place.
Vector<WebCore::IntRect> moveHoles(int viewId, const WebCore::IntRect& area, const WebCore::IntSize& delta);

// The view is gone: forget its placements (on the thread that shows it)
void forgetView(int viewId);

} // namespace BrowserLite::VideoOverlay
