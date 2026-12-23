// Choosers the browser shows itself: the list of a <select>, color
// (<input type=color>), date/time (<input type=date> etc.) and the suggestions
// of <input list>. The engine sends the data to the host, which shows its own
// chooser and returns the result through bl_popup_choose / bl_color_chosen /
// bl_datetime_chosen / bl_datalist_choose.
#pragma once

#include <WebCore/ColorChooser.h>
#include <WebCore/DataListSuggestionPicker.h>
#include <WebCore/DateTimeChooser.h>
#include <WebCore/PopupMenu.h>
#include <WebCore/SearchPopupMenu.h>
#include <wtf/Forward.h>

namespace WebCore {
class Color;
class ColorChooserClient;
class DataListSuggestionsClient;
class DateTimeChooserClient;
class Page;
class PopupMenuClient;
}

namespace BrowserLite {

class WebView;

RefPtr<WebCore::PopupMenu> createPopupMenu(WebView&, WebCore::PopupMenuClient&);
RefPtr<WebCore::SearchPopupMenu> createSearchPopupMenu(WebView&, WebCore::PopupMenuClient&);
RefPtr<WebCore::ColorChooser> createColorChooser(WebView&, WebCore::ColorChooserClient&, const WebCore::Color&);
RefPtr<WebCore::DateTimeChooser> createDateTimeChooser(WebView&, WebCore::DateTimeChooserClient&);
RefPtr<WebCore::DataListSuggestionPicker> createDataListSuggestionPicker(WebView&, WebCore::DataListSuggestionsClient&);
// Whether the view shows a date or time picker (the click on the field opened it already)
bool hasDateTimeChooser(int viewId);

// Opens the picker of the page's focused field for the user, as the browser and not the page (no
// user activation needed): DateTime only that of a date or time input without an open one, Any
// also the chooser of a color input and the list of a <select>. Nothing for other or immutable
// fields
enum class FocusedPicker : bool { DateTime, Any };
void showPickerOfFocusedField(int viewId, WebCore::Page&, FocusedPicker);

// Answers of the host (engine thread). index -1 / empty value = cancelled, list = number of the
// list the host showed
void choosePopupItem(int viewId, int list, int index);
void chooseColor(int viewId, const String& color, bool done);
void chooseDateTime(int viewId, const String& value, bool done);
// null value = the list closed without a choice
void chooseDataListSuggestion(int viewId, const String& value);

// Closes everything, e.g. when the view closes
void closeChoosers(int viewId);

} // namespace BrowserLite
