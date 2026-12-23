// Text drawn or measured into a 2D canvas waits for its lazy fonts like for local fonts. The layout
// goes on without them after a while and lays the text out again once they are there (#255), but a
// canvas has no second chance: the page reads its widths (measureText) and pixels back at once. A
// fingerprint of them (hCaptcha's hsw.js) saw boxes on a
// first visit where Safari, which has these fonts, never shows any, and other values on the next
// visit. Patch 0171 marks the text of the 2D context's fillText, strokeText and measureText; while
// it runs the reads of /lazy/fonts wait like all others (at most 8 s), and the fonts a layout, or a
// worker after 8 s, went on without are looked up again.
#include "config.h"
#include "CanvasTextFonts.h"

#include "Engine.h"
#include "FontArrival.h"
#include "LazyFiles.h"

#include <WebCore/WasmPlatform.h>

namespace BrowserLite {

namespace {

thread_local unsigned depth;
thread_local unsigned changesBefore; // changes() at the last forgetMissingFonts

// What makes it worth looking up missing fonts again. The layout gives up early, and once the files
// arrive the engine thread looks them up by itself (FontArrival.cpp); a worker waits in full.
unsigned changes()
{
    return isEngineThread() ? lazyReadsGivenUp("/lazy/fonts") : lateLazyArrivals("/lazy/fonts");
}

void begin()
{
    if (depth++)
        return;
    if (unsigned now = changes(); now != changesBefore) {
        changesBefore = now;
        forgetMissingFonts();
    }
}

void end()
{
    --depth;
}

} // namespace

void installCanvasTextFonts()
{
    WebCore::WasmPlatform::setCanvasTextCallbacks({ begin, end });
}

bool canvasTextRuns()
{
    return depth;
}

} // namespace BrowserLite
