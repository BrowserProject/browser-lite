// Native tests of Skia fixes in engine/patches, part of the program of wtf-tests.cpp.
#include "src/core/SkBlitter.h"
#include "src/core/SkPathRaw.h"
#include "src/core/SkRasterClip.h"
#include "src/core/SkScan.h"

#include <algorithm>
#include <cstdint>
#include <vector>

namespace {

// Takes what a fill draws and looks for writes beside the memory it asked for and for spans
// beside the bounds of the path
class WatchingBlitter final : public SkBlitter {
public:
    explicit WatchingBlitter(const SkIRect& bounds)
        : m_bounds(bounds)
    {
    }

    bool isFine() const
    {
        // A small path goes through a mask on the stack and asks for no memory
        return m_inside && (m_memory.empty() || (std::all_of(m_memory.begin(), m_memory.begin() + guard, isGuard) && std::all_of(m_memory.end() - guard, m_memory.end(), isGuard)));
    }

    int area() const { return m_area; }

private:
    static constexpr size_t guard = 4096;
    static bool isGuard(uint8_t byte) { return byte == 0xa5; }

    void* allocBlitMemory(size_t size) override
    {
        m_memory.assign(size + 2 * guard, 0xa5);
        return m_memory.data() + guard;
    }
    void add(int x, int y, int width, int height)
    {
        m_area += width * height;
        if (width > 0 && height > 0)
            m_inside &= m_bounds.contains(SkIRect::MakeXYWH(x, y, width, height));
        else
            m_inside &= !width || !height;
    }
    void blitH(int x, int y, int width) override { add(x, y, width, 1); }
    void blitV(int x, int y, int height, SkAlpha) override { add(x, y, 1, height); }
    void blitRect(int x, int y, int width, int height) override { add(x, y, width, height); }
    void blitAntiRect(int x, int y, int width, int height, SkAlpha left, SkAlpha right) override
    {
        add(left ? x : x + 1, y, width + !!left + !!right, height);
    }
    void blitAntiH(int x, int y, const SkAlpha alpha[], const int16_t runs[]) override
    {
        for (int i = 0; runs[i]; i += runs[i]) {
            if (runs[i] < 0) {
                m_inside = false;
                return;
            }
            if (alpha[i])
                add(x + i, y, runs[i], 1);
        }
    }
    void blitMask(const SkMask&, const SkIRect& clip) override { add(clip.x(), clip.y(), clip.width(), clip.height()); }

    SkIRect m_bounds;
    std::vector<uint8_t> m_memory;
    bool m_inside { true };
    int m_area { 0 };
};

} // namespace

// Patch 0279: a point far from its curve, as Safari on macOS computed it, puts an edge beside the
// bounds of the path. Here the points are right and the bounds too small. false: the fill wrote
// beside them (before, it mostly never ended or trapped).
bool fillsStayInsideTheirPath()
{
    static constexpr SkPathVerb verbs[] = { SkPathVerb::kMove, SkPathVerb::kLine, SkPathVerb::kLine, SkPathVerb::kLine, SkPathVerb::kClose };
    unsigned random = 1;
    auto coordinate = [&](float size) {
        random = random * 1664525 + 1013904223;
        return 100 + size * (random >> 8) / 0x1000000;
    };
    for (int i = 0; i < 20000; ++i) {
        // Small ones go through a mask, large ones through runs
        float size = i & 1 ? 20 : 120;
        SkPoint points[4];
        for (auto& point : points)
            point = { coordinate(size), coordinate(size) };
        // One point beside the bounds of the others
        points[i % 4] = { coordinate(size) + (i & 8 ? size : -size), coordinate(size) + (i & 16 ? size : 0) - (i & 32 ? size : 0) };
        SkRect bounds = SkRect::MakeLTRB(100, 100, 100 + size, 100 + size);
        auto convexity = i & 64 ? SkPathConvexity::kConvex_CW : SkPathConvexity::kConcave;
        SkPathRaw path { points, verbs, { }, bounds, SkPathFillType::kWinding, convexity, kLine_SkPathSegmentMask };
        WatchingBlitter blitter(bounds.roundOut());
        SkScan::AntiFillPath(path, SkRasterClip(SkIRect::MakeWH(400, 400)), &blitter);
        if (!blitter.isFine())
            return false;
    }
    return true;
}

// Patch 0279: the bounds of a path may be wider than SkFixed holds (32767), its fill inside the clip
// must not vanish. false: a wide path is not drawn.
bool widePathsAreDrawn()
{
    static constexpr SkPathVerb verbs[] = { SkPathVerb::kMove, SkPathVerb::kLine, SkPathVerb::kLine, SkPathVerb::kLine, SkPathVerb::kClose };
    for (float width : { 1000.f, 32767.f, 40000.f, 100000.f }) {
        for (auto convexity : { SkPathConvexity::kConvex_CW, SkPathConvexity::kConcave }) {
            // Slanted, or it is drawn as a rectangle
            SkPoint points[] = { { -width, 101 }, { width, 100 }, { width, 200 }, { -width, 201 } };
            SkRect bounds = SkRect::MakeLTRB(-width, 100, width, 201);
            SkPathRaw path { points, verbs, { }, bounds, SkPathFillType::kWinding, convexity, kLine_SkPathSegmentMask };
            WatchingBlitter blitter(SkIRect::MakeWH(400, 400));
            SkScan::AntiFillPath(path, SkRasterClip(SkIRect::MakeWH(400, 400)), &blitter);
            // The 99 full rows at least
            if (!blitter.isFine() || blitter.area() < 99 * 400)
                return false;
        }
    }
    return true;
}
