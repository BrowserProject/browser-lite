// Style and layout updates that script forces (a read of geometry or computed style after a DOM
// or CSSOM change), counted per engine step. With the debug log and BL_FORCED_UPDATES=1 every
// logged step gets a line "forced updates: ..." with their number, what they did (style, full
// style rebuilds, style sheet updates, layouts, subtree layouts), their time, and the
// invalidations and layout roots that cost the most: the last style invalidation before an
// update (its kind and element) in the document whose style took longest names what dirtied it,
// a full style rebuild names itself. Patch 0190 reports them
// (WebCore/dom/ForcedUpdateHook.h).
#include "config.h"
#include "ForcedUpdates.h"

#include "Engine.h"
#include "EngineConfig.h"
#include "ForcedUpdateHook.h"
#include <WebCore/Document.h>
#include <WebCore/ElementInlines.h>
#include <WebCore/Node.h>
#include <WebCore/SpaceSplitString.h>
#include <WebCore/StyleValidity.h>
#include <algorithm>
#include <wtf/HashMap.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/StringBuilder.h>

namespace BrowserLite {

namespace {

struct Cost {
    unsigned count { 0 };
    double ms { 0 };
};

struct StepCounts {
    unsigned updates { 0 };
    unsigned styleOnly { 0 };
    unsigned styleRan { 0 };
    unsigned fullStyleRebuilds { 0 };
    unsigned styleSheetUpdates { 0 };
    unsigned layoutsRan { 0 };
    unsigned subtreeLayouts { 0 };
    unsigned dirtyBeforeStyle { 0 };
    double styleMs { 0 };
    double layoutMs { 0 };
    HashMap<String, Cost> dirtiers;
    HashMap<String, Cost> layoutRoots;
};

StepCounts& counts()
{
    static NeverDestroyed<StepCounts> counts;
    return counts;
}

// The last style invalidation of each document since the last forced update
HashMap<const WebCore::Document*, String>& lastInvalidations()
{
    static NeverDestroyed<HashMap<const WebCore::Document*, String>> invalidations;
    return invalidations;
}
// What dirtied the last update that resolved style
String s_lastDirtier;

const char* validityName(WebCore::Style::Validity validity, WebCore::Style::InvalidationMode mode)
{
    if (mode == WebCore::Style::InvalidationMode::InsertedIntoAncestor)
        return "inserted";
    switch (validity) {
    case WebCore::Style::Validity::Valid:
        return "renderer";
    case WebCore::Style::Validity::AnimationInvalid:
        return "animation";
    case WebCore::Style::Validity::InlineStyleInvalid:
        return "inline-style";
    case WebCore::Style::Validity::ElementInvalid:
        return "element";
    case WebCore::Style::Validity::SubtreeInvalid:
        return "subtree";
    }
    return "?";
}

String describe(const WebCore::Node& node)
{
    auto* element = dynamicDowncast<WebCore::Element>(node);
    if (!element)
        return node.nodeName();
    StringBuilder builder;
    builder.append(element->localName());
    if (element->hasID())
        builder.append('#', element->getIdAttribute());
    if (element->hasClass()) {
        auto& classes = element->classNames();
        for (unsigned i = 0; i < std::min(classes.size(), 2u); ++i)
            builder.append('.', classes[i]);
    }
    return builder.toString();
}

void styleInvalidated(const WebCore::Node& node, WebCore::Style::Validity validity, WebCore::Style::InvalidationMode mode)
{
    lastInvalidations().set(&node.document(), makeString(String::fromLatin1(validityName(validity, mode)), ' ', describe(node)));
}

void add(HashMap<String, Cost>& map, const String& key, double ms)
{
    auto& cost = map.add(key, Cost { }).iterator->value;
    ++cost.count;
    cost.ms += ms;
}

void forcedUpdate(const WebCore::ForcedUpdate& update)
{
    auto& step = counts();
    double styleMs = update.style.milliseconds();
    double layoutMs = std::max(0.0, (update.total - update.style).milliseconds());
    ++step.updates;
    step.styleOnly += !update.layout;
    step.styleRan += update.styleRan;
    step.fullStyleRebuilds += update.fullStyleRebuild;
    step.styleSheetUpdates += update.styleSheetUpdate;
    step.layoutsRan += update.layoutRan;
    step.subtreeLayouts += update.layoutRan && update.layoutRootRenderer;
    step.dirtyBeforeStyle += update.layoutRan && update.layoutDirtyBeforeStyle;
    step.styleMs += styleMs;
    step.layoutMs += layoutMs;
    // A layout of its own (a computed style read updates style, then layout) goes to what dirtied
    // the style update before it
    if (update.styleRan) {
        if (update.fullStyleRebuild)
            s_lastDirtier = "full style rebuild"_s;
        else if (auto invalidation = lastInvalidations().get(update.styleDocument); !invalidation.isNull())
            s_lastDirtier = invalidation;
        else
            s_lastDirtier = "no invalidation"_s;
    }
    if (update.styleRan || !s_lastDirtier.isNull())
        add(step.dirtiers, s_lastDirtier, styleMs + layoutMs);
    else
        add(step.dirtiers, "layout only"_s, layoutMs);
    if (update.layoutRan) {
        String root = "view"_s;
        if (update.layoutRoot)
            root = makeString(String::fromLatin1(update.layoutRootRenderer ? update.layoutRootRenderer : "?"), ' ', describe(*update.layoutRoot));
        else if (update.layoutRootRenderer)
            root = String::fromLatin1(update.layoutRootRenderer);
        add(step.layoutRoots, root, layoutMs);
    }
    lastInvalidations().clear();
}

String top(const HashMap<String, Cost>& map, size_t limit)
{
    Vector<std::pair<String, Cost>> entries;
    for (auto& entry : map)
        entries.append({ entry.key, entry.value });
    std::ranges::sort(entries, [](auto& a, auto& b) { return a.second.ms > b.second.ms; });
    StringBuilder builder;
    for (size_t i = 0; i < std::min(limit, entries.size()); ++i)
        builder.append(i ? "; "_s : ""_s, entries[i].first, " "_s, entries[i].second.count, "x "_s, static_cast<unsigned>(entries[i].second.ms), " ms"_s);
    return builder.toString();
}

} // namespace

void installForcedUpdateLog()
{
    if (!engineConfig().forcedUpdates)
        return;
    WebCore::forcedUpdateHook = forcedUpdate;
    WebCore::styleInvalidationHook = styleInvalidated;
}

void forcedUpdatesStepEnded(bool logged)
{
    if (!WebCore::forcedUpdateHook)
        return;
    auto& step = counts();
    if (logged && step.updates) {
        debugLog("forced updates: %u (%u style only), style %u (%u full, %u sheets) %.0f ms, layout %u (%u subtree, %u dirty before style) %.0f ms; dirtied by: %s; layout roots: %s",
            step.updates, step.styleOnly, step.styleRan, step.fullStyleRebuilds, step.styleSheetUpdates, step.styleMs,
            step.layoutsRan, step.subtreeLayouts, step.dirtyBeforeStyle, step.layoutMs,
            top(step.dirtiers, 4).utf8().data(), top(step.layoutRoots, 3).utf8().data());
    }
    step = { };
    s_lastDirtier = { };
}

} // namespace BrowserLite
