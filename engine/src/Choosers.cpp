#include "config.h"
#include "Choosers.h"

#include "Engine.h"
#include "Host.h"
#include "WebView.h"
#include <WebCore/Color.h>
#include <WebCore/ColorChooserClient.h>
#include <WebCore/ColorSerialization.h>
#include <WebCore/ContainerNodeInlines.h>
#include <WebCore/DataListSuggestionInformation.h>
#include <WebCore/DataListSuggestionsClient.h>
#include <WebCore/DateTimeChooserClient.h>
#include <WebCore/DateTimeChooserParameters.h>
#include <WebCore/Document.h>
#include <WebCore/ElementAncestorIteratorInlines.h>
#include <WebCore/FocusController.h>
#include <WebCore/HTMLInputElement.h>
#include <WebCore/HTMLOptGroupElement.h>
#include <WebCore/HTMLOptionElement.h>
#include <WebCore/HTMLSelectElement.h>
#include <WebCore/InputType.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/LocalFrameView.h>
#include <WebCore/Page.h>
#include <WebCore/PopupMenuClient.h>
#include <cmath>
#include <wtf/HashCountedSet.h>
#include <wtf/HashMap.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/text/MakeString.h>
#include <wtf/TZoneMallocInlines.h>
#include <wtf/text/StringBuilder.h>
#include <wtf/text/StringToIntegerConversion.h>

using namespace WebCore;

namespace BrowserLite {

static String rectJSON(const IntRect& rect)
{
    return makeString("\"x\":"_s, rect.x(), ",\"y\":"_s, rect.y(), ",\"width\":"_s, rect.width(), ",\"height\":"_s, rect.height());
}

class PopupMenuWasm;
class ColorChooserWasm;
class DateTimeChooserWasm;
class DataListPickerWasm;

// At most one chooser of each kind per view
template<typename T> static HashMap<int, RefPtr<T>>& openChoosers()
{
    static NeverDestroyed<HashMap<int, RefPtr<T>>> choosers;
    return choosers;
}

template<typename T> static void forgetChooser(int viewId, T& chooser)
{
    auto& map = openChoosers<T>();
    auto it = map.find(viewId);
    if (it != map.end() && it->value.get() == &chooser)
        map.remove(it);
}

// List of a <select>. The view keeps the last one after it closed: the user may have chosen in it
// before the host learned that the page closed it.
class PopupMenuWasm final : public PopupMenu {
public:
    // Without an element it never shows
    static Ref<PopupMenuWasm> create(WebView& view, HTMLSelectElement* select) { return adoptRef(*new PopupMenuWasm(view, select)); }

    // The answer to the list the host showed. The page may have changed its options since: the
    // choice counts for the option the user saw, wherever it is now, or for none.
    void choose(int list, int entryId)
    {
        if (list != m_list)
            return;
        Ref protectedThis { *this };
        close();
        RefPtr select = m_select.get();
        if (!select)
            return;
        identifyEntries(*select);
        size_t index = m_entries.findIf([&](auto& entry) { return entry.id == entryId; });
        if (index != notFound && select->itemIsEnabled(index))
            select->valueChanged(index);
    }

    // Also tells the host, which may just be opening the list again for changed options
    void close()
    {
        if (!m_shown)
            return;
        m_shown = false;
        notifyHost(m_viewId, "popup-hide");
        if (RefPtr select = m_select.get())
            select->popupDidHide();
    }

private:
    struct Entry {
        // What the user sees and what the page gets: the text, the group above it and the value
        String meaning;
        // From 1, in the whole engine new for each entry the user has not seen before
        int id { 0 };
    };

    PopupMenuWasm(WebView& view, HTMLSelectElement* select)
        : m_viewId(view.id())
        , m_select(select)
    {
    }

    void show(const IntRect& rect, LocalFrameView& view, int) final
    {
        static int lastList = 0;
        RefPtr select = m_select.get();
        if (!select)
            return;
        // showPicker() opens a second list without taking the focus from the first
        auto& popups = openChoosers<PopupMenuWasm>();
        if (RefPtr other = popups.get(m_viewId); other && other != this)
            other->close();
        popups.set(m_viewId, this);
        m_shown = true;
        m_list = ++lastList;
        m_rect = view.contentsToRootView(rect);
        identifyEntries(*select);
        m_items = itemsJSON(*select);
        send();
    }

    void hide() final
    {
        Ref protectedThis { *this };
        close();
    }

    // WebCore calls this for each option that changes and for every restyle of the element (hover,
    // a transition). A new list takes the place of the one under the user's pointer, so the host
    // gets it once per task and only when an entry differs.
    void updateFromElement() final
    {
        if (!m_shown || std::exchange(m_updates, true))
            return;
        runNextOnEngineThread([protectedThis = Ref { *this }] {
            protectedThis->update();
        });
    }

    void disconnectClient() final
    {
        m_select = nullptr;
        hide();
    }

    void update()
    {
        m_updates = false;
        RefPtr select = m_select.get();
        if (!m_shown || !select)
            return;
        identifyEntries(*select);
        auto items = itemsJSON(*select);
        if (items == m_items)
            return;
        m_items = WTF::move(items);
        send();
    }

    void identifyEntries(const HTMLSelectElement&);
    String itemsJSON(const HTMLSelectElement&) const;
    void send();

    int m_viewId;
    WeakPtr<HTMLSelectElement, WeakPtrImplWithEventTargetData> m_select;
    IntRect m_rect;
    // Number of the opened list, 0 before the first
    int m_list { 0 };
    // The list items of the element when identifyEntries() last ran
    Vector<Entry> m_entries;
    // What the host shows
    String m_items;
    bool m_shown { false };
    bool m_updates { false };
};

// The text as the page wrote it: without the text-transform, which comes and goes with the style
static String meaningOf(const HTMLElement& element)
{
    if (auto* option = dynamicDowncast<HTMLOptionElement>(element)) {
        RefPtr group = ancestorsOfType<HTMLOptGroupElement>(*option).first();
        return makeString(option->textIndentedToRespectGroupLabel(), '\0', group ? group->groupLabelText() : emptyString(), '\0', option->value());
    }
    if (auto* group = dynamicDowncast<HTMLOptGroupElement>(element))
        return makeString(group->groupLabelText(), '\0');
    return emptyString();
}

// An entry keeps its id wherever it is as long as it means the same. The elements say nothing: pages
// reuse them for other options, for example the times of the next day, and write the same options
// again with new ones. Entries with the same meaning differ only by their place, so each of them
// counts as the same one only while all entries above it stay.
void PopupMenuWasm::identifyEntries(const HTMLSelectElement& select)
{
    static int lastEntryId = 0;
    auto before = std::exchange(m_entries, WTF::map(select.listItems(), [](auto& element) {
        return Entry { meaningOf(*element) };
    }));

    // 0 for a meaning of several entries
    auto uniqueIds = [](const Vector<Entry>& entries) {
        HashMap<String, int> ids;
        for (auto& entry : entries) {
            auto result = ids.add(entry.meaning, entry.id);
            if (!result.isNewEntry)
                result.iterator->value = 0;
        }
        return ids;
    };
    auto oldIds = uniqueIds(before);
    HashCountedSet<String> meanings;
    for (auto& entry : m_entries)
        meanings.add(entry.meaning);

    bool sameAbove = true;
    for (size_t i = 0; i < m_entries.size(); ++i) {
        auto& entry = m_entries[i];
        sameAbove = sameAbove && i < before.size() && before[i].meaning == entry.meaning;
        if (sameAbove)
            entry.id = before[i].id;
        else if (meanings.count(entry.meaning) == 1)
            entry.id = oldIds.get(entry.meaning);
        if (!entry.id)
            entry.id = ++lastEntryId;
    }
}

String PopupMenuWasm::itemsJSON(const HTMLSelectElement& select) const
{
    int selectedIndex = -1;
    StringBuilder items;
    for (size_t i = 0; i < m_entries.size(); ++i) {
        if (i)
            items.append(',');
        if (select.itemIsSeparator(i)) {
            items.append("{\"separator\":true}"_s);
            continue;
        }
        bool selected = select.itemIsSelected(i);
        if (selected && selectedIndex < 0)
            selectedIndex = i;
        items.append("{\"id\":"_s, m_entries[i].id, ",\"text\":\""_s, jsonEscape(select.itemText(i)),
            "\",\"tooltip\":\""_s, jsonEscape(select.itemToolTip(i)),
            "\",\"enabled\":"_s, select.itemIsEnabled(i) ? "true"_s : "false"_s,
            ",\"label\":"_s, select.itemIsLabel(i) ? "true"_s : "false"_s,
            ",\"selected\":"_s, selected ? "true"_s : "false"_s, '}');
    }
    return makeString("\"selectedIndex\":"_s, selectedIndex, ",\"items\":["_s, items.toString(), ']');
}

void PopupMenuWasm::send()
{
    notifyHost(m_viewId, "popup", makeString("{\"list\":"_s, m_list, ',', rectJSON(m_rect), ',', m_items, '}'));
}

// The recent searches of <input type=search>: not kept, so their list never shows
class SearchPopupMenuWasm final : public SearchPopupMenu {
public:
    explicit SearchPopupMenuWasm(WebView& view)
        : m_popup(PopupMenuWasm::create(view, nullptr))
    {
    }

private:
    PopupMenu* popupMenu() final { return m_popup.ptr(); }
    void saveRecentSearches(const AtomString&, const Vector<RecentSearch>&) final { }
    void loadRecentSearches(const AtomString&, Vector<RecentSearch>&) final { }
    bool enabled() final { return false; }

    Ref<PopupMenuWasm> m_popup;
};

RefPtr<PopupMenu> createPopupMenu(WebView& view, PopupMenuClient& client)
{
    // Its only caller is HTMLSelectElement::showPopup
    return PopupMenuWasm::create(view, &static_cast<HTMLSelectElement&>(client));
}

RefPtr<SearchPopupMenu> createSearchPopupMenu(WebView& view)
{
    return adoptRef(*new SearchPopupMenuWasm(view));
}

void choosePopupItem(int viewId, int list, int entryId)
{
    if (RefPtr popup = openChoosers<PopupMenuWasm>().get(viewId))
        popup->choose(list, entryId);
}

// Color: <input type=color>
class ColorChooserWasm final : public ColorChooser, public RefCounted<ColorChooserWasm> {
    WTF_MAKE_TZONE_ALLOCATED_INLINE(ColorChooserWasm);
public:
    static Ref<ColorChooserWasm> create(WebView& view, ColorChooserClient& client, const Color& color) { return adoptRef(*new ColorChooserWasm(view, client, color)); }

    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

    void choose(const Color& color, bool done)
    {
        Ref protectedThis { *this };
        if (!m_client)
            return;
        if (color.isValid())
            m_client->didChooseColor(color);
        if (done) {
            if (auto* client = std::exchange(m_client, nullptr))
                client->didEndChooser();
        }
    }

    void show(const Color& color)
    {
        if (!m_client)
            return;
        notifyHost(m_viewId, "color-picker", makeString('{', rectJSON(m_client->elementRectRelativeToRootView()),
            ",\"value\":\""_s, serializationForHTML(color), "\"}"_s));
    }

private:
    ColorChooserWasm(WebView& view, ColorChooserClient& client, const Color&)
        : m_viewId(view.id())
        , m_client(&client)
    {
    }

    void reattachColorChooser(const Color& color) final { show(color); }
    void setSelectedColor(const Color&) final { }
    void endChooser() final
    {
        if (!m_client)
            return;
        m_client = nullptr;
        Ref protectedThis { *this };
        forgetChooser(m_viewId, *this);
        notifyHost(m_viewId, "picker-hide");
    }

    int m_viewId;
    ColorChooserClient* m_client;
};

RefPtr<ColorChooser> createColorChooser(WebView& view, ColorChooserClient& client, const Color& color)
{
    auto chooser = ColorChooserWasm::create(view, client, color);
    openChoosers<ColorChooserWasm>().set(view.id(), chooser.ptr());
    chooser->show(color);
    return chooser;
}

static Color parseHexColor(const String& string)
{
    if (string.length() != 7 || string[0] != '#')
        return { };
    auto value = parseInteger<uint32_t>(StringView(string).substring(1), 16);
    if (!value)
        return { };
    return SRGBA<uint8_t> { static_cast<uint8_t>(*value >> 16), static_cast<uint8_t>(*value >> 8), static_cast<uint8_t>(*value), 255 };
}

void chooseColor(int viewId, const String& color, bool done)
{
    RefPtr<ColorChooserWasm> chooser;
    if (done)
        chooser = openChoosers<ColorChooserWasm>().take(viewId);
    else
        chooser = openChoosers<ColorChooserWasm>().get(viewId);
    if (chooser)
        chooser->choose(parseHexColor(color), done);
}

// Date and time: <input type=date|time|datetime-local|month|week>
class DateTimeChooserWasm final : public DateTimeChooser, public RefCounted<DateTimeChooserWasm> {
    WTF_MAKE_TZONE_ALLOCATED_INLINE(DateTimeChooserWasm);
public:
    static Ref<DateTimeChooserWasm> create(WebView& view, DateTimeChooserClient& client) { return adoptRef(*new DateTimeChooserWasm(view, client)); }

    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

    void choose(const String& value, bool done)
    {
        Ref protectedThis { *this };
        if (!m_client)
            return;
        if (!value.isNull())
            m_client->didChooseValue(value);
        if (done) {
            if (auto* client = std::exchange(m_client, nullptr))
                client->didEndChooser();
        }
    }

private:
    DateTimeChooserWasm(WebView& view, DateTimeChooserClient& client)
        : m_viewId(view.id())
        , m_client(&client)
    {
    }

    void showChooser(const DateTimeChooserParameters& parameters) final
    {
        // min/max/step as numbers like valueAsNumber; the host converts them
        notifyHost(m_viewId, "date-time-picker", makeString('{', rectJSON(parameters.anchorRectInRootView),
            ",\"type\":\""_s, jsonEscape(parameters.type), "\",\"value\":\""_s, jsonEscape(parameters.currentValue),
            "\",\"min\":"_s, std::isfinite(parameters.minimum) ? parameters.minimum : 0, ",\"max\":"_s, std::isfinite(parameters.maximum) ? parameters.maximum : 0,
            ",\"step\":"_s, std::isfinite(parameters.step) ? parameters.step : 0, '}'));
    }

    void endChooser() final
    {
        if (!m_client)
            return;
        m_client = nullptr;
        Ref protectedThis { *this };
        forgetChooser(m_viewId, *this);
        notifyHost(m_viewId, "picker-hide");
    }

    int m_viewId;
    DateTimeChooserClient* m_client;
};

RefPtr<DateTimeChooser> createDateTimeChooser(WebView& view, DateTimeChooserClient& client)
{
    auto chooser = DateTimeChooserWasm::create(view, client);
    openChoosers<DateTimeChooserWasm>().set(view.id(), chooser.ptr());
    return chooser;
}

bool hasDateTimeChooser(int viewId)
{
    return openChoosers<DateTimeChooserWasm>().contains(viewId);
}

void showPickerOfFocusedField(int viewId, Page& page, FocusedPicker kind)
{
    RefPtr frame = page.focusController().focusedOrMainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    RefPtr element = document ? document->focusedElement() : nullptr;
    // The day, month or year of a date field has the focus in the field's shadow tree
    if (RefPtr host = element ? element->shadowHost() : nullptr)
        element = WTF::move(host);
    if (!element || !element->renderer())
        return;
    if (RefPtr select = dynamicDowncast<HTMLSelectElement>(*element)) {
        if (kind == FocusedPicker::Any && select->isMutable() && select->usesMenuList() && !select->isOpen())
            select->openPickerForUserInteraction();
        return;
    }
    RefPtr input = dynamicDowncast<HTMLInputElement>(*element);
    if (!input || !input->isMutable())
        return;
    bool dateTime = input->isDateField() || input->isDateTimeLocalField() || input->isMonthField() || input->isTimeField() || input->isWeekField();
    if ((dateTime && !hasDateTimeChooser(viewId)) || (kind == FocusedPicker::Any && input->isColorControl()))
        input->inputType()->showPicker();
}

void chooseDateTime(int viewId, const String& value, bool done)
{
    RefPtr<DateTimeChooserWasm> chooser;
    if (done)
        chooser = openChoosers<DateTimeChooserWasm>().take(viewId);
    else
        chooser = openChoosers<DateTimeChooserWasm>().get(viewId);
    if (chooser)
        chooser->choose(value, done);
}

// Suggestions of <input list>. The field keeps the focus and the keys: Up and
// Down move the highlight here, Enter takes it, Escape closes. The host only
// shows the list and answers a click on an entry.
class DataListPickerWasm final : public DataListSuggestionPicker, public RefCounted<DataListPickerWasm> {
    WTF_MAKE_TZONE_ALLOCATED_INLINE(DataListPickerWasm);
public:
    static Ref<DataListPickerWasm> create(WebView& view, DataListSuggestionsClient& client) { return adoptRef(*new DataListPickerWasm(view, client)); }

    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

    // The value is taken first: its input event may close the list or replace the field type
    void choose(const String& value)
    {
        Ref protectedThis { *this };
        if (m_client && !value.isNull())
            m_client->didSelectDataListOption(value);
        if (m_client)
            m_client->didCloseSuggestions();
        else
            hideList();
    }

private:
    DataListPickerWasm(WebView& view, DataListSuggestionsClient& client)
        : m_viewId(view.id())
        , m_client(&client)
    {
    }

    void displayWithActivationType(DataListSuggestionActivationType type) final
    {
        if (!m_client)
            return;
        auto suggestions = m_client->suggestions();
        if (suggestions.isEmpty()) {
            close();
            return;
        }
        if (type == DataListSuggestionActivationType::TextChanged || m_highlighted >= static_cast<int>(suggestions.size()))
            m_highlighted = -1;
        m_suggestions = WTF::move(suggestions);
        m_closing = false;
        m_shown = true;
        openChoosers<DataListPickerWasm>().set(m_viewId, this);
        send();
    }

    void handleKeydownWithIdentifier(const String& key) final
    {
        if (!m_shown)
            return;
        int count = m_suggestions.size();
        if (key == "Down"_s)
            m_highlighted = m_highlighted + 1 < count ? m_highlighted + 1 : 0;
        else if (key == "Up"_s)
            m_highlighted = m_highlighted > 0 ? m_highlighted - 1 : count - 1;
        else if (key == "Enter"_s && m_highlighted >= 0 && m_highlighted < count) {
            choose(m_suggestions[m_highlighted].value);
            return;
        } else {
            close();
            return;
        }
        send();
    }

    // Like in WebKit's UI process the field learns later that the list closed:
    // close() also comes from its destructor
    void close() final
    {
        hideList();
        if (!m_client || m_closing)
            return;
        m_closing = true;
        runOnEngineThread([protectedThis = Ref { *this }] {
            if (protectedThis->m_closing && protectedThis->m_client)
                protectedThis->m_client->didCloseSuggestions();
        });
    }

    void detach() final
    {
        m_client = nullptr;
        hideList();
    }

    void hideList()
    {
        if (!m_shown)
            return;
        m_shown = false;
        Ref protectedThis { *this };
        forgetChooser(m_viewId, *this);
        notifyHost(m_viewId, "datalist-hide");
    }

    void send()
    {
        StringBuilder items;
        for (auto& suggestion : m_suggestions) {
            if (!items.isEmpty())
                items.append(',');
            items.append("{\"value\":\""_s, jsonEscape(suggestion.value), "\",\"label\":\""_s, jsonEscape(suggestion.label), "\"}"_s);
        }
        notifyHost(m_viewId, "datalist", makeString('{', rectJSON(m_client->elementRectInRootViewCoordinates()),
            ",\"highlightedIndex\":"_s, m_highlighted, ",\"suggestions\":["_s, items.toString(), "]}"_s));
    }

    int m_viewId;
    DataListSuggestionsClient* m_client;
    Vector<DataListSuggestion> m_suggestions;
    int m_highlighted { -1 };
    bool m_shown { false };
    bool m_closing { false };
};

RefPtr<DataListSuggestionPicker> createDataListSuggestionPicker(WebView& view, DataListSuggestionsClient& client)
{
    return DataListPickerWasm::create(view, client);
}

void chooseDataListSuggestion(int viewId, const String& value)
{
    if (RefPtr picker = openChoosers<DataListPickerWasm>().get(viewId))
        picker->choose(value);
}

void closeChoosers(int viewId)
{
    if (RefPtr popup = openChoosers<PopupMenuWasm>().take(viewId))
        popup->close();
    chooseColor(viewId, { }, true);
    chooseDateTime(viewId, { }, true);
    chooseDataListSuggestion(viewId, { });
}

} // namespace BrowserLite
