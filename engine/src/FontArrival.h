// Lazy fallback fonts that arrived after the text went on without them (FontArrival.cpp).
#pragma once

namespace BrowserLite {

// On the engine thread, once the lazy fonts the text went on without arrived (setLazyWaitLimit):
// the text that may take them looks up its fonts again and is laid out again, in every document.
void lazyFontsArrived();

// WebKit forgets the fallback fonts this thread found per character, also the characters that found
// none, and the widths measured with them, so the next text looks them up again (the layout keeps
// the fonts its styles have). True when the file of a family was missing: then it forgets all fonts,
// and every style and canvas of the thread gets its fonts again.
bool forgetMissingFonts();

} // namespace BrowserLite
