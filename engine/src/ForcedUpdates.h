// Style and layout that script forces, counted per engine step for the debug log
// (ForcedUpdates.cpp).
#pragma once

namespace BrowserLite {

// With the debug log and BL_FORCED_UPDATES=1: WebCore reports every forced update and style
// invalidation (patch 0190)
void installForcedUpdateLog();

// At the end of an outermost engine step: a long one (logged) prints what script forced in it,
// every step starts the count anew
void forcedUpdatesStepEnded(bool logged);

} // namespace BrowserLite
