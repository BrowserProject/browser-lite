// The interface objects of a window (HTMLElement, Event, ...) read ahead of the pages, in idle time
// (InterfaceObjects.cpp).
#pragma once

namespace BrowserLite {

// A view's page fired its load event: the first call starts reading the interface objects in a
// realm of the engine's own, in slices of a few ms while the engine thread, the pages' loads and
// the user are quiet. Later calls do nothing. On the engine thread.
void startInterfaceObjects();

} // namespace BrowserLite
