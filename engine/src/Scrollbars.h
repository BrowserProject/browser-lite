#pragma once

namespace WebCore {
class ScrollableArea;
}

namespace BrowserLite::Scrollbars {

// The controller of the area's scrollbars (ChromeClient::ensureScrollbarsController)
void install(WebCore::ScrollableArea&);

// Whether the scrollbars show only while they are used, as the host's overlay scrollbars do
// (bl_set_screen), or always, as classic ones
void setHideWhenUnused(bool);

} // namespace BrowserLite::Scrollbars
