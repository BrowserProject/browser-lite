// Video overlay (#232), see VideoOverlay.h. Runs on the thread that draws the frames, compositor or
// engine; refusals go to the player on the engine thread.
#include "config.h"
#include "VideoOverlay.h"

#include "Engine.h"
#include "Host.h"
#include "MediaPlayerPrivateWasm.h"

#include <WebCore/CoordinatedPlatformLayerBufferHolePunch.h>
#include <WebCore/FloatRect.h>
#include <WebCore/Region.h>
#include <array>
#include <skia/core/SkCanvas.h>
#include <skia/core/SkImageInfo.h>
#include <skia/core/SkM44.h>
#include <skia/core/SkMatrix.h>
#include <skia/core/SkPaint.h>
#include <skia/core/SkRect.h>
#include <wtf/HashMap.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/text/MakeString.h>

namespace BrowserLite::VideoOverlay {

using namespace WebCore;

// Where the hole of a player is: the 2D transform from its layer to the device pixels of the
// view canvas (a, b, c, d, e, f like CSS matrix()) and the contents rect in the layer
struct Placement {
    std::array<float, 6> matrix;
    std::array<float, 4> rect;
    bool operator==(const Placement&) const = default;
};

// A hole of a frame: its placement and the device pixels it clears in the target
struct Hole {
    Placement placement;
    IntRect rect;
};

// By player
using Holes = HashMap<int, Hole>;

struct CurrentFrame {
    int viewId;
    SkCanvas* target;
    Frame::Kind kind;
    Holes holes;
    bool punched { false };
    // The pixels of the target on the CPU: another address is a layer of an effect
    const void* pixels { nullptr };
};

static thread_local CurrentFrame* s_frame;

// By view, for the views this thread shows
static HashMap<int, Holes>& shownHoles()
{
    static thread_local NeverDestroyed<HashMap<int, Holes>> holes;
    return holes;
}

static const void* topLayerPixels(SkCanvas& canvas)
{
    SkImageInfo info;
    size_t rowBytes;
    return canvas.accessTopLayerPixels(&info, &rowBytes);
}

static void refuse(int playerId)
{
    runOnEngineThread([playerId] {
        if (auto* player = MediaPlayerPrivateWasm::fromId(playerId))
            player->overlayRefused();
    });
}

static bool punch(uint64_t client, SkCanvas& canvas, const FloatRect& rect, bool hasEffects)
{
    int playerId = static_cast<int>(client);
    auto m = canvas.getLocalToDevice();
    bool affine = !m.rc(3, 0) && !m.rc(3, 1) && m.rc(3, 3) == 1;
    if (!s_frame || &canvas != s_frame->target || hasEffects || !affine) {
        refuse(playerId);
        return false;
    }
    // The pixels the hole clears in the target. Composited: the compositor walks every layer for each
    // damage tile, also those outside it; one more pixel around for antialiased edges. On the CPU: also
    // those outside of the damage painted now, a repaint of the video's box covers them.
    auto mapped = m.asM33().mapRect(SkRect::MakeXYWH(rect.x(), rect.y(), rect.width(), rect.height()));
    auto cleared = s_frame->pixels ? mapped.roundIn() : mapped.roundOut().makeOutset(1, 1);
    if (!cleared.intersect(s_frame->pixels ? SkIRect::MakeSize(canvas.getBaseLayerSize()) : canvas.getDeviceClipBounds()))
        cleared.setEmpty();
    if (s_frame->kind == Frame::Kind::Part) {
        s_frame->punched |= !cleared.isEmpty();
        return true;
    }
    s_frame->punched = true;
    s_frame->holes.set(playerId, Hole { {
        { m.rc(0, 0), m.rc(1, 0), m.rc(0, 1), m.rc(1, 1), m.rc(0, 3), m.rc(1, 3) },
        { rect.x(), rect.y(), rect.width(), rect.height() },
    }, IntRect(cleared.x(), cleared.y(), cleared.width(), cleared.height()) });
    return true;
}

bool isPainting()
{
    return s_frame && s_frame->pixels;
}

void paint(int playerId, SkCanvas& canvas, const FloatRect& rect)
{
    if (!punch(playerId, canvas, rect, topLayerPixels(canvas) != s_frame->pixels))
        return;
    SkPaint clear;
    clear.setBlendMode(SkBlendMode::kClear);
    clear.setAntiAlias(true);
    canvas.drawRect(SkRect::MakeXYWH(rect.x(), rect.y(), rect.width(), rect.height()), clear);
}

void initialize()
{
    CoordinatedPlatformLayerBufferHolePunch::setPunchCallback(punch);
}

Frame::Frame(int viewId, SkCanvas& target, Kind kind)
{
    s_frame = new CurrentFrame { viewId, &target, kind, { }, false, nullptr };
}

Frame::Frame(int viewId, SkCanvas& target, const void* pixels)
{
    s_frame = new CurrentFrame { viewId, &target, Kind::Whole, { }, false, pixels };
}

bool Frame::punched() const
{
    return s_frame->punched;
}

Vector<IntRect> holes(int viewId)
{
    Vector<IntRect> rects;
    if (auto it = shownHoles().find(viewId); it != shownHoles().end()) {
        for (auto& hole : it->value.values()) {
            if (!hole.rect.isEmpty())
                rects.append(hole.rect);
        }
    }
    return rects;
}

Frame::~Frame()
{
    delete std::exchange(s_frame, nullptr);
}

static String placementJSON(int viewId, const Placement& placement)
{
    auto& [a, b, c, d, e, f] = placement.matrix;
    auto& [x, y, width, height] = placement.rect;
    return makeString("{\"view\":"_s, viewId, ",\"matrix\":["_s, a, ',', b, ',', c, ',', d, ',', e, ',', f,
        "],\"rect\":["_s, x, ',', y, ',', width, ',', height, "]}"_s);
}

Vector<IntRect> moveHoles(int viewId, const IntRect& area, const IntSize& delta)
{
    Vector<IntRect> moved;
    auto it = shownHoles().find(viewId);
    if (it == shownHoles().end())
        return moved;
    for (auto& hole : it->value.values()) {
        auto inside = intersection(hole.rect, area);
        if (inside.isEmpty())
            continue;
        bool whole = inside == hole.rect;
        inside.move(delta);
        inside.intersect(area);
        // The box of what moved and of what stayed outside the area
        hole.rect = whole ? inside : unionRect(hole.rect, inside);
        moved.append(hole.rect);
    }
    return moved;
}

void Frame::shown(const Region* painted)
{
    auto viewId = s_frame->viewId;
    auto size = s_frame->target->getBaseLayerSize();
    IntRect view { 0, 0, size.width(), size.height() };
    auto& shown = shownHoles().add(viewId, Holes { }).iterator->value;
    // Holes no longer in the view (scrolled away, removed, refused, below a view that got smaller)
    shown.removeIf([&](auto& entry) {
        auto rect = intersection(entry.value.rect, view);
        if (s_frame->holes.contains(entry.key) || (painted && !rect.isEmpty() && !painted->contains(rect)))
            return false;
        notifyMedia(entry.key, "place"_s, makeString("{\"view\":"_s, viewId, '}'));
        return true;
    });
    for (const auto& [playerId, hole] : s_frame->holes) {
        auto it = shown.find(playerId);
        if (it == shown.end() || it->value.placement != hole.placement)
            notifyMedia(playerId, "place"_s, placementJSON(viewId, hole.placement));
        shown.set(playerId, hole);
    }
}

void forgetView(int viewId)
{
    shownHoles().remove(viewId);
}

} // namespace BrowserLite::VideoOverlay
