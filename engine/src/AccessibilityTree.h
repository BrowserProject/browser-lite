// The accessibility tree of a view for the host (event 'accessibility', bl_set_accessibility):
// WebCore's AXObjectCache of the shown document and its frames, which the core mirrors as
// invisible elements over the canvas. Off (the default) WebCore makes no accessibility objects
// and nothing here runs.
//
// An update walks the tree, writes each node as JSON and sends the nodes whose text differs from
// the one sent last, and the ids that are gone: the host always has exactly the tree of the last
// walk, whatever WebCore reports or forgets to report. A notification of WebCore or a rendering
// update only asks for a walk; between two walks the engine thread gets ten times as long for its
// other work as the last one took, at most two seconds. The focus and the scroll positions, which take no walk, go to
// the host at once meanwhile.
#pragma once

#include <WebCore/IntPoint.h>
#include <wtf/HashMap.h>
#include <wtf/MonotonicTime.h>
#include <wtf/RunLoop.h>
#include <wtf/Seconds.h>
#include <wtf/TZoneMalloc.h>
#include <wtf/Vector.h>
#include <wtf/WeakPtr.h>
#include <wtf/text/WTFString.h>

namespace WebCore {
class AccessibilityObject;
class LocalFrameView;
}

namespace BrowserLite {

class WebView;

class AccessibilityTree {
    WTF_MAKE_TZONE_ALLOCATED(AccessibilityTree);
public:
    // A document of the tree with the scroll position the host has
    struct Document {
        uint64_t id;
        SingleThreadWeakPtr<WebCore::LocalFrameView> view;
        std::optional<WebCore::IntPoint> sentScroll;
    };

    // For all views, also later ones
    static void setEnabled(bool);
    static bool isEnabled();
    // What the host shows of a password: a bullet per character
    static String maskedText(const String&);

    explicit AccessibilityTree(WebView&);

    // Something of the page may have changed, or the view became visible
    void changed();
    void scrolledTo(WebCore::AccessibilityObject&);
    // The host's assistive technology acts on a node (bl_accessibility_action)
    void perform(uint64_t node, const String& action, double x, double y);

private:
    void timerFired();
    void update();
    void sendMoves();
    String movesJSON();
    uint64_t focusedNode();
    RefPtr<WebCore::AccessibilityObject> objectFor(uint64_t node) const;

    WebView& m_view;
    RunLoop::Timer m_timer;
    // Node id to its JSON as the host has it
    HashMap<uint64_t, String> m_sent;
    // No value: the host waits for the outcome of its own change
    std::optional<uint64_t> m_sentFocus { 0 };
    // Where a link into the page led to, 0 once an element has the focus
    uint64_t m_target { 0 };
    Vector<Document> m_documents;
    // The root of a document with more nodes than the host gets
    uint64_t m_largeDocument { 0 };
    // The changes of one task and what follows it at once go together
    bool m_settling { false };
    MonotonicTime m_updatedAt;
    Seconds m_updateTime;
};

} // namespace BrowserLite
