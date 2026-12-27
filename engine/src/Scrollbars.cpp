// The scrollbars of the pages: the thin overlays of the Adwaita theme.
//
// Where the host's scrollbars are overlays (phones, tablets, most Macs) they show while the content
// scrolls or the mouse is on them and fade a second later. A fade takes few rendering updates, and
// none follows it. On a mobile device they only show the position, like in mobile Chrome and
// Safari: they take no hit tests, so taps, touches and elementFromPoint reach the content below.

#include "config.h"
#include "Scrollbars.h"

#include <WebCore/ScrollableArea.h>
#include <WebCore/Scrollbar.h>
#include <WebCore/ScrollbarsController.h>
#include <WebCore/ScrollbarsControllerInlines.h>
#include <WebCore/Timer.h>
#include <WebCore/WasmPlatform.h>

namespace BrowserLite::Scrollbars {

using namespace WebCore;

static constexpr Seconds hideDelay { 1_s };
static constexpr Seconds fadeStepInterval { 40_ms };
static constexpr int fadeSteps = 8;

static bool s_hideWhenUnused { false };

namespace {

class Controller final : public ScrollbarsController {
    WTF_DEPRECATED_MAKE_FAST_ALLOCATED(Controller);
public:
    explicit Controller(ScrollableArea& area)
        : ScrollbarsController(area)
        , m_fadeTimer([this] { fade(); })
        , m_shown(s_hideWhenUnused ? 0 : fadeSteps)
    {
    }

private:
    void didAddVerticalScrollbar(Scrollbar* scrollbar) final { scrollbar->setOpacity(opacity()); }
    void didAddHorizontalScrollbar(Scrollbar* scrollbar) final { scrollbar->setOpacity(opacity()); }
    bool shouldScrollbarParticipateInHitTesting(Scrollbar*) final { return !WasmPlatform::screenInfo().mobile; }

    void notifyContentAreaScrolled(const FloatSize&) final { show(); }
    // Also when the mouse lets go of a scrollbar outside of it
    void mouseExitedScrollbar(Scrollbar*) const final { const_cast<Controller&>(*this).show(); }
    void mouseEnteredScrollbar(Scrollbar*) const final { const_cast<Controller&>(*this).show(); }

    // Without those that ::-webkit-scrollbar styles: they paint themselves and always show
    Vector<Ref<Scrollbar>, 2> overlays() const
    {
        Vector<Ref<Scrollbar>, 2> overlays;
        for (RefPtr scrollbar : { scrollableArea().verticalScrollbar(), scrollableArea().horizontalScrollbar() }) {
            if (scrollbar && scrollbar->isOverlayScrollbar())
                overlays.append(scrollbar.releaseNonNull());
        }
        return overlays;
    }

    void show()
    {
        if (overlays().isEmpty())
            return;
        setShown(fadeSteps);
        if (s_hideWhenUnused)
            m_fadeTimer.startOneShot(hideDelay);
    }

    void fade()
    {
        // The mouse on a scrollbar keeps both until it leaves
        if (overlays().containsIf([](auto& scrollbar) { return scrollbar->hoveredPart() != NoPart || scrollbar->pressedPart() != NoPart; }))
            return;
        setShown(m_shown - 1);
        if (m_shown)
            m_fadeTimer.startOneShot(fadeStepInterval);
    }

    float opacity() const { return static_cast<float>(m_shown) / fadeSteps; }

    void setShown(int shown)
    {
        if (std::exchange(m_shown, shown) == shown)
            return;
        for (auto& scrollbar : overlays()) {
            scrollbar->setOpacity(opacity());
            scrollbar->invalidate();
        }
    }

    Timer m_fadeTimer;
    // Of fadeSteps
    int m_shown;
};

} // namespace

void install(ScrollableArea& area)
{
    area.setScrollbarsController(makeUnique<Controller>(area));
}

void setHideWhenUnused(bool hide)
{
    s_hideWhenUnused = hide;
}

} // namespace BrowserLite::Scrollbars
