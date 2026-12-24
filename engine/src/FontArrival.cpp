// Lazy fonts that the text went on without (setLazyWaitLimit in LazyFiles.cpp) arrived. A family
// whose file was missing shows with Noto Sans until then (FontCache::createFontPlatformData, patch
// 0198), so WebKit forgets its fonts and every style gets its fonts again, like after a web font
// loaded (patch 0148). When only fallback fonts per character were missing (other scripts, CJK,
// emoji), it forgets just these, and only the elements with text outside the fonts of engine.data
// get new fonts and are laid out again: on the HTML standard laying out everything took seconds per
// arrival (#401).
#include "config.h"
#include "FontArrival.h"

#include "Engine.h"
#include "FontPrefetch.h"

#include <WebCore/Document.h>
#include <WebCore/DocumentInlines.h>
#include <WebCore/FontCache.h>
#include <WebCore/FontCascade.h>
#include <WebCore/FontCascadeCache.h>
#include <WebCore/FontCascadeFonts.h>
#include <WebCore/RenderElement.h>
#include <WebCore/RenderObjectInlines.h>
#include <WebCore/RenderText.h>
#include <WebCore/RenderView.h>
#include <WebCore/StyleComputedStyle.h>
#include <WebCore/SystemFallbackFontCache.h>
#include <wtf/HashMap.h>
#include <wtf/HashSet.h>
#include <wtf/text/StringView.h>

namespace BrowserLite {

using namespace WebCore;

namespace {

bool hasCharacterOfLazyFont(StringView text)
{
    // Latin-1 only: all of it is in the fonts of engine.data
    if (text.is8Bit())
        return false;
    for (char32_t c : text.codePoints()) {
        if (needsLazyFont(c))
            return true;
    }
    return false;
}

// The elements with text that may take another font now get their style again with new fonts,
// like after a change of their font: their text is measured anew (also whether it can take the
// fast path of the primary font, decided while the fonts were missing). Returns their number.
unsigned layOutTextAgain(Document& document)
{
    CheckedPtr view = document.renderView();
    if (!view)
        return 0;
    HashSet<const RenderElement*> done;
    // Renderers that shared fonts share the new ones
    HashMap<const FontCascadeFonts*, Ref<FontCascadeFonts>> newFonts;
    for (CheckedPtr<RenderObject> renderer = view.get(); renderer; renderer = renderer->nextInPreOrder()) {
        CheckedPtr text = dynamicDowncast<RenderText>(*renderer);
        if (!text)
            continue;
        CheckedPtr parent = text->parent();
        if (!parent || done.contains(parent.get()) || !hasCharacterOfLazyFont(text->text()))
            continue;
        done.add(parent.get());
        auto style = Style::ComputedStyle::clone(parent->style());
        FontCascade fontCascade = style.fontCascade();
        RefPtr fonts = fontCascade.fonts();
        if (!fonts || fonts->isForPlatformFont())
            continue;
        fontCascade.updateFonts(newFonts.ensure(fonts.get(), [] {
            return FontCascadeFonts::create();
        }).iterator->value.copyRef());
        style.setFontCascade(WTF::move(fontCascade));
        parent->setStyle(WTF::move(style));
    }
    return done.size();
}

} // namespace

bool forgetMissingFonts()
{
    if (FontCache::forCurrentThread().forgetMissingFamilies())
        return true;
    // The fallbacks per character (also the ones that found no font), their glyphs and the
    // widths and shapes measured with them
    if (auto* fallbacks = SystemFallbackFontCache::forCurrentThreadIfExists())
        fallbacks->clear();
    FontCache::forCurrentThread().purgeInactiveFontData();
    FontCascadeCache::forCurrentThread().clearMeasurementCaches();
    return false;
}

void lazyFontsArrived()
{
    if (forgetMissingFonts()) {
        debugLog("Lazy fonts arrived: all text gets its fonts again");
        return;
    }

    unsigned elements = 0;
    for (auto& entry : Document::allDocuments()) {
        Ref document = entry.get();
        // A page in the back/forward cache gets all its style again when it comes back
        // (CachedPage::restore)
        if (document->backForwardCacheState() == Document::NotInBackForwardCache)
            elements += layOutTextAgain(document);
    }
    debugLog("Lazy fonts arrived: text of %u elements laid out again", elements);
}

} // namespace BrowserLite
