#include "config.h"
#include "AccessibilityTree.h"

#include "Engine.h"
#include "Host.h"
#include "WebView.h"

#include <WebCore/AXObjectCache.h>
#include <WebCore/AXObjectCacheInlines.h>
#include <WebCore/AccessibilityObject.h>
#include <WebCore/AccessibilityObjectInlines.h>
#include <WebCore/DocumentInlines.h>
#include <WebCore/DocumentPage.h>
#include <WebCore/DocumentView.h>
#include <WebCore/ElementInlines.h>
#include <WebCore/EventHandler.h>
#include <WebCore/FocusController.h>
#include <WebCore/FrameDestructionObserverInlines.h>
#include <WebCore/HTMLInputElement.h>
#include <WebCore/HTMLNames.h>
#include <WebCore/HTMLSelectElement.h>
#include <WebCore/HTMLTextFormControlElement.h>
#include <WebCore/HitTestResult.h>
#include <WebCore/LocalFrameInlines.h>
#include <WebCore/LocalFrameView.h>
#include <WebCore/NodeInlines.h>
#include <WebCore/Page.h>
#include <WebCore/RenderObject.h>
#include <WebCore/RenderObjectInlines.h>
#include <wtf/HashSet.h>
#include <wtf/TZoneMallocInlines.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/StringBuilder.h>

namespace BrowserLite {
using namespace WebCore;

WTF_MAKE_TZONE_ALLOCATED_IMPL(AccessibilityTree);

// The most nodes the host gets. A page with more is mirrored around the part in view, from three
// view heights above it to as many below, and follows it as it scrolls; where even that has more
// nodes, less far. In view itself the first ones count
static constexpr size_t maximumNodes = 5000;
static constexpr float windowHeights[] = { 3, 1, 0 };
// Deeper elements are left out: the walk is recursive
static constexpr unsigned maximumDepth = 200;
static constexpr unsigned maximumTextLength = 10000;
static constexpr unsigned maximumNameLength = 1000;
// Nodes per event, so that the host applies a page in several short tasks
static constexpr size_t nodesPerEvent = 500;
// The changes of one task and what follows it at once go together
static constexpr Seconds settleTime = 20_ms;
static constexpr unsigned restPerUpdate = 10;
// Not the first walk of a page with tens of thousands of elements, which makes their objects: the
// next one is much shorter
static constexpr Seconds maximumRest = 2_s;

static bool s_enabled;

namespace {

struct Relation {
    ASCIILiteral name;
    Vector<uint64_t> targets;
};

struct Node {
    uint64_t id { 0 };
    // Only text, no element of the page
    bool isText { false };
    StringBuilder json;
    // Only without children
    String text;
    Vector<uint64_t> children;
    Vector<Relation> relations;
};

// One walk over the tree
class Walk {
public:
    // heights: view heights around the view, no value for the whole page
    Walk(IntSize viewSize, std::optional<float> heights)
        : m_heights(heights)
        , m_window(0, -heights.value_or(0) * viewSize.height(), viewSize.width(), (2 * heights.value_or(0) + 1) * viewSize.height())
    {
    }

    // The id of the root, 0 when that part has more nodes than the host gets
    uint64_t run(AccessibilityObject& root)
    {
        Vector<uint64_t> ids;
        add(root, { }, { }, ids, 0);
        return m_overflow || ids.isEmpty() ? 0 : ids.first();
    }

    Vector<Node>& nodes() { return m_nodes; }
    Vector<AccessibilityTree::Document>& documents() { return m_documents; }
    bool has(uint64_t id) const { return m_ids.contains(id); }

private:
    void add(AccessibilityObject&, IntPoint parentOrigin, IntPoint documentOrigin, Vector<uint64_t>& siblings, unsigned depth);
    void addChildren(AccessibilityObject&, IntPoint origin, IntPoint documentOrigin, Vector<uint64_t>& siblings, unsigned depth);

    Vector<Node> m_nodes;
    HashSet<uint64_t> m_ids;
    Vector<AccessibilityTree::Document> m_documents;
    const std::optional<float> m_heights;
    const FloatRect m_window;
    bool m_overflow { false };
};

}

static uint64_t idOf(const AXCoreObject& object)
{
    return object.objectID().toRawValue();
}

static void appendText(StringBuilder& json, ASCIILiteral name, const String& value, unsigned maximumLength = maximumNameLength)
{
    if (!value.isEmpty())
        json.append(",\""_s, name, "\":\""_s, jsonEscape(value.left(maximumLength)), '"');
}

static void appendFlag(StringBuilder& json, ASCIILiteral name, bool value)
{
    json.append(",\""_s, name, "\":"_s, value ? "true"_s : "false"_s);
}

static void appendNumber(StringBuilder& json, ASCIILiteral name, double value)
{
    if (std::isfinite(value))
        json.append(",\""_s, name, "\":"_s, value);
}

static void appendState(StringBuilder& json, ASCIILiteral name, AccessibilityButtonState state)
{
    json.append(",\""_s, name, "\":\""_s, state == AccessibilityButtonState::On ? "true"_s : state == AccessibilityButtonState::Mixed ? "mixed"_s : "false"_s, '"');
}

static String languageOf(Document& document)
{
    RefPtr element = document.documentElement();
    auto language = element ? element->attributeWithoutSynchronization(HTMLNames::langAttr) : nullAtom();
    return language.isEmpty() ? document.contentLanguage() : language;
}

// Where the object is in its document. Not elementRect(), which unites the places of everything in an
// element, for each of its ancestors again: 5000 nodes took a second
static IntRect placeOf(const AccessibilityObject& object)
{
    CheckedPtr renderer = object.renderer();
    if (!renderer || object.isAccessibilitySVGObjectInstance())
        return snappedIntRect(object.elementRect());
    return renderer->absoluteBoundingBoxRect();
}

// Parts that ARIA has no role for and that another node stands for
static bool isLeftOut(AccessibilityRole role)
{
    switch (role) {
    case AccessibilityRole::Column:
    case AccessibilityRole::MenuListPopup:
    case AccessibilityRole::ScrollBar:
    case AccessibilityRole::SliderThumb:
    case AccessibilityRole::SpinButtonPart:
    case AccessibilityRole::TableHeaderContainer:
        return true;
    default:
        return false;
    }
}

static HTMLInputElement* numberField(const AccessibilityObject& object)
{
    auto* input = dynamicDowncast<HTMLInputElement>(object.node());
    return input && input->isNumberField() ? input : nullptr;
}

// The root of a contenteditable without a role of its own
static bool isEditableRoot(const AccessibilityObject& object)
{
    return object.isNonNativeTextControl() || object.hasContentEditableAttributeSet();
}

static bool isTextField(const AccessibilityObject& object)
{
    return object.isNativeTextControl() || isEditableRoot(object);
}

static bool isMenuList(const AccessibilityObject& object)
{
    return object.role() == AccessibilityRole::PopUpButton && is<HTMLSelectElement>(object.node());
}

// The ARIA role, "text" for text, empty for an element without a role
static String roleOf(const AccessibilityObject& object)
{
    switch (object.role()) {
    case AccessibilityRole::WebArea:
        return "document"_s;
    case AccessibilityRole::StaticText:
    case AccessibilityRole::ListMarker:
        return "text"_s;
    case AccessibilityRole::PopUpButton:
        return isMenuList(object) ? "combobox"_s : "button"_s;
    case AccessibilityRole::ColorWell:
    case AccessibilityRole::Summary:
        return "button"_s;
    case AccessibilityRole::Canvas:
    case AccessibilityRole::Image:
        return "img"_s;
    case AccessibilityRole::Caption:
        // Not the one of a figure
        return object.elementName() == ElementName::HTML_figcaption ? emptyString() : "caption"_s;
    case AccessibilityRole::Audio:
    case AccessibilityRole::DateTime:
    case AccessibilityRole::Details:
    case AccessibilityRole::Video:
        return "group"_s;
    default:
        break;
    }
    if (numberField(object))
        return "spinbutton"_s;
    // WebKit takes a list without markers for a layout, as Safari's users expect; its items stay
    // items, and Chrome, Firefox and valid ARIA have the list around them
    if (object.isUnorderedList() || object.isOrderedList())
        return "list"_s;
    auto role = object.computedRoleString();
    if (isEditableRoot(object) && (role.isEmpty() || role == "generic"_s || role == "group"_s))
        return "textbox"_s;
    return role == "generic"_s ? emptyString() : role;
}

static bool takesDisabledState(const AccessibilityObject& object)
{
    return object.isControl() || object.isImplicitlyInteractive() || object.hasAttribute(HTMLNames::aria_disabledAttr);
}

// The text of a field as the host shows it: a password only by its length
static String fieldValue(const AccessibilityObject& object)
{
    RefPtr control = dynamicDowncast<HTMLTextFormControlElement>(object.node());
    if (!control)
        return object.stringValue();
    String value = control->value();
    return object.isSecureField() ? AccessibilityTree::maskedText(value) : value;
}

// Most elements of most pages: their role and content say everything, so nothing asks for the names
// and states that only attributes, form controls and tables have
static bool isPlain(const AccessibilityObject& object)
{
    switch (object.role()) {
    case AccessibilityRole::DescriptionList:
    case AccessibilityRole::DescriptionListDetail:
    case AccessibilityRole::DescriptionListTerm:
    case AccessibilityRole::DocumentArticle:
    case AccessibilityRole::Emphasis:
    case AccessibilityRole::Generic:
    case AccessibilityRole::Heading:
    case AccessibilityRole::Link:
    case AccessibilityRole::List:
    case AccessibilityRole::ListItem:
    case AccessibilityRole::Paragraph:
    case AccessibilityRole::Strong:
    case AccessibilityRole::Subscript:
    case AccessibilityRole::Superscript:
    case AccessibilityRole::TextGroup:
        break;
    default:
        return false;
    }
    RefPtr element = object.element();
    if (!element || !element->hasAttributesWithoutUpdate())
        return true;
    for (auto& attribute : element->attributes()) {
        auto& name = attribute.localName();
        if (name == "title"_s || name == "contenteditable"_s || name == "popovertarget"_s || name == "commandfor"_s || name.startsWith("aria-"_s))
            return false;
    }
    return true;
}

static void appendStates(StringBuilder& json, AccessibilityObject& object)
{
    auto role = object.role();
    switch (role) {
    case AccessibilityRole::Checkbox:
    case AccessibilityRole::MenuItemCheckbox:
    case AccessibilityRole::MenuItemRadio:
    case AccessibilityRole::RadioButton:
    case AccessibilityRole::Switch:
        appendState(json, "checked"_s, object.checkboxOrRadioValue());
        break;
    case AccessibilityRole::ToggleButton:
        appendState(json, "pressed"_s, object.checkboxOrRadioValue());
        break;
    case AccessibilityRole::ListBoxOption:
    case AccessibilityRole::Tab:
        appendFlag(json, "selected"_s, object.isSelected());
        break;
    case AccessibilityRole::ColumnHeader:
    case AccessibilityRole::GridCell:
    case AccessibilityRole::Row:
    case AccessibilityRole::RowHeader:
    case AccessibilityRole::TreeItem:
        if (object.hasAttribute(HTMLNames::aria_selectedAttr))
            appendFlag(json, "selected"_s, object.isSelected());
        if (role == AccessibilityRole::TreeItem && object.supportsCheckedState())
            appendState(json, "checked"_s, object.checkboxOrRadioValue());
        break;
    case AccessibilityRole::Heading:
        appendNumber(json, "level"_s, object.headingLevel());
        break;
    case AccessibilityRole::TextArea:
        appendFlag(json, "multiline"_s, true);
        break;
    default:
        break;
    }
    if (role == AccessibilityRole::TreeItem || object.ariaLevel()) {
        if (role != AccessibilityRole::Heading && object.hierarchicalLevel())
            appendNumber(json, "level"_s, object.hierarchicalLevel());
    }
    if (role == AccessibilityRole::Summary || object.supportsExpanded())
        appendFlag(json, "expanded"_s, object.isExpanded());
    if (!object.isEnabled() && takesDisabledState(object))
        appendFlag(json, "disabled"_s, true);
    if (object.supportsRequiredAttribute() && object.isRequired())
        appendFlag(json, "required"_s, true);
    if (isTextField(object) ? object.isEnabled() && !object.canSetValueAttribute() : object.supportsReadOnly() && object.readOnlyValue() == "true"_s)
        appendFlag(json, "readonly"_s, true);
    if (object.isControl() || isTextField(object)) {
        if (auto status = object.invalidStatus(); status != "false"_s)
            appendText(json, "invalid"_s, status);
    }
    if (object.isMultiSelectable())
        appendFlag(json, "multiselectable"_s, true);
    if (object.isModalNode())
        appendFlag(json, "modal"_s, true);
    if (object.isBusy())
        appendFlag(json, "busy"_s, true);
    if (role != AccessibilityRole::ComboBox && object.hasPopup())
        appendText(json, "haspopup"_s, object.popupValueString());
    if (object.supportsCurrent() && object.currentState() != AccessibilityCurrentState::False)
        appendText(json, "current"_s, object.currentValue());
    if (object.supportsAutoComplete())
        appendText(json, "autocomplete"_s, object.explicitAutoCompleteValue());
    if (auto orientation = object.explicitOrientation(); orientation && *orientation != AccessibilityOrientation::Undefined)
        appendText(json, "orientation"_s, *orientation == AccessibilityOrientation::Vertical ? "vertical"_s : "horizontal"_s);
    switch (object.sortDirection()) {
    case AccessibilitySortDirection::Ascending:
        appendText(json, "sort"_s, "ascending"_s);
        break;
    case AccessibilitySortDirection::Descending:
        appendText(json, "sort"_s, "descending"_s);
        break;
    case AccessibilitySortDirection::Other:
        appendText(json, "sort"_s, "other"_s);
        break;
    default:
        break;
    }
    if (object.supportsPosInSet())
        appendNumber(json, "posinset"_s, object.posInSet());
    if (object.supportsSetSize())
        appendNumber(json, "setsize"_s, object.setSize());
    if (RefPtr input = numberField(object)) {
        appendNumber(json, "valuenow"_s, input->valueAsNumber());
        if (input->hasAttributeWithoutSynchronization(HTMLNames::minAttr))
            appendNumber(json, "valuemin"_s, input->minimum());
        if (input->hasAttributeWithoutSynchronization(HTMLNames::maxAttr))
            appendNumber(json, "valuemax"_s, input->maximum());
    }
    // A progress bar without a value is indeterminate
    if (object.supportsRangeValue()) {
        auto now = object.valueForRange();
        auto minimum = object.minValueForRange();
        auto maximum = object.maxValueForRange();
        if (now >= minimum || !object.isProgressIndicator())
            appendNumber(json, "valuenow"_s, now);
        // The parts of a date field have the largest numbers as their range
        if (maximum > minimum && maximum < std::numeric_limits<float>::max()) {
            appendNumber(json, "valuemin"_s, minimum);
            appendNumber(json, "valuemax"_s, maximum);
        }
        appendText(json, "valuetext"_s, object.valueDescription());
    }
    if (object.isTable()) {
        if (int count = object.axColumnCount())
            appendNumber(json, "colcount"_s, count);
        if (int count = object.axRowCount())
            appendNumber(json, "rowcount"_s, count);
    }
    if (auto index = object.axColumnIndex())
        appendNumber(json, "colindex"_s, *index);
    if (auto index = object.axRowIndex())
        appendNumber(json, "rowindex"_s, *index);
    if (object.isExposedTableCell()) {
        if (auto span = object.columnIndexRange().second; span > 1)
            appendNumber(json, "colspan"_s, span);
        if (auto span = object.rowIndexRange().second; span > 1)
            appendNumber(json, "rowspan"_s, span);
    }
    // The roles with a live region of their own (alert, status, log) have it in the host as well
    appendText(json, "live"_s, object.explicitLiveRegionStatus());
    appendText(json, "relevant"_s, object.explicitLiveRegionRelevant());
    if (object.hasAttribute(HTMLNames::aria_atomicAttr))
        appendFlag(json, "atomic"_s, object.liveRegionAtomic());
    appendText(json, "keyshortcuts"_s, object.keyShortcuts());
    appendText(json, "roledescription"_s, object.ariaRoleDescription());
    appendText(json, "placeholder"_s, object.placeholderValue());
}

// What names and describes the object. Returns the name that is its own text (a button's label, a
// link's or heading's text): only for a node without children, whose text says the same
static String appendNames(StringBuilder& json, const AccessibilityObject& object)
{
    Vector<AccessibilityText> texts;
    object.accessibilityText(texts);
    String name;
    String content;
    String description;
    for (auto& text : texts) {
        if (text.text.isEmpty())
            continue;
        switch (text.textSource) {
        case AccessibilityTextSource::Children:
        case AccessibilityTextSource::Visible:
            if (name.isEmpty() && content.isEmpty())
                content = text.text;
            break;
        case AccessibilityTextSource::Help:
        case AccessibilityTextSource::Summary:
            if (description.isEmpty())
                description = text.text;
            break;
        case AccessibilityTextSource::TitleTag:
        case AccessibilityTextSource::Placeholder:
            if (name.isEmpty() && content.isEmpty())
                name = text.text;
            else if (description.isEmpty() && text.textSource == AccessibilityTextSource::TitleTag && text.text != name && text.text != content)
                description = text.text;
            break;
        default:
            if (name.isEmpty())
                name = text.text;
            break;
        }
    }
    appendText(json, "name"_s, name);
    appendText(json, "description"_s, description);
    return name.isEmpty() ? content : String();
}

static void addRelation(Vector<Relation>& relations, ASCIILiteral name, const AXCoreObject::AccessibilityChildrenVector& objects)
{
    if (!objects.isEmpty())
        relations.append({ name, WTF::map(objects, [](auto& object) { return idOf(object); }) });
}

void Walk::addChildren(AccessibilityObject& object, IntPoint origin, IntPoint documentOrigin, Vector<uint64_t>& siblings, unsigned depth)
{
    if (depth > maximumDepth)
        return;
    AXCoreObject::AccessibilityChildrenVector children { object.unignoredChildren() };
    for (auto& child : children) {
        if (m_overflow)
            return;
        add(downcast<AccessibilityObject>(child.get()), origin, documentOrigin, siblings, depth);
    }
}

// parentOrigin: of the mirrored parent in the coordinates of its document, documentOrigin: of the
// document in the view
void Walk::add(AccessibilityObject& object, IntPoint parentOrigin, IntPoint documentOrigin, Vector<uint64_t>& siblings, unsigned depth)
{
    auto axRole = object.role();
    if (isLeftOut(axRole))
        return;
    // The view of a frame: its document takes its place
    RefPtr scrollView = object.scrollView();
    if (scrollView) {
        auto frameOrigin = snappedIntRect(object.elementRect()).location();
        for (auto& child : AXCoreObject::AccessibilityChildrenVector { object.unignoredChildren() }) {
            if (child->isWebArea())
                add(downcast<AccessibilityObject>(child.get()), parentOrigin, documentOrigin + toIntSize(frameOrigin), siblings, depth);
        }
        return;
    }

    bool isDocument = object.isWebArea();
    RefPtr frameView = isDocument ? object.documentFrameView() : nullptr;
    IntRect rect;
    if (frameView) {
        rect = { parentOrigin, frameView->frameRect().size() };
        if (depth)
            rect.setLocation(frameView->frameRect().location());
    } else
        rect = placeOf(object);
    if (m_heights && depth && !rect.isEmpty()) {
        FloatRect inView = rect;
        if (isDocument)
            inView.setLocation(documentOrigin);
        else
            inView.moveBy(documentOrigin);
        if (inView.maxY() < m_window.y() || inView.y() > m_window.maxY())
            return;
    }

    if (m_nodes.size() >= maximumNodes) {
        m_overflow = m_heights != 0.f;
        return;
    }
    auto id = idOf(object);
    if (!m_ids.add(id).isNewEntry)
        return;
    siblings.append(id);
    size_t index = m_nodes.size();
    m_nodes.append({ });

    Node node;
    node.id = id;
    auto role = roleOf(object);
    auto relative = rect.location() - parentOrigin;
    node.json.append("{\"id\":"_s, id, ",\"rect\":["_s, relative.width(), ',', relative.height(), ',', rect.width(), ',', rect.height(), ']');
    appendText(node.json, "role"_s, role);
    appendText(node.json, "lang"_s, isDocument ? languageOf(*object.document()) : object.language());
    if (role == "text"_s) {
        node.isText = true;
        node.text = object.stringValue();
        m_nodes[index] = WTF::move(node);
        return;
    }

    bool editable = isTextField(object);
    if (object.canSetFocusAttribute())
        appendFlag(node.json, "focusable"_s, true);
    if (editable)
        appendFlag(node.json, "editable"_s, true);
    // The value of these; what is inside belongs to the browser
    bool isField = object.isNativeTextControl() || axRole == AccessibilityRole::ColorWell || isMenuList(object);
    if (!isField && axRole != AccessibilityRole::PopUpButton) {
        auto childOrigin = rect.location();
        auto childDocumentOrigin = documentOrigin;
        if (frameView) {
            auto size = frameView->contentsSize();
            node.json.append(",\"size\":["_s, size.width(), ',', size.height(), ']');
            m_documents.append({ id, *frameView, std::nullopt });
            childOrigin = { };
            childDocumentOrigin = documentOrigin - toIntSize(frameView->scrollPosition());
        }
        addChildren(object, childOrigin, childDocumentOrigin, node.children, depth + 1);
        if (!isDocument && node.children.size() == 1 && m_nodes.last().isText && m_nodes.last().id == node.children.first()) {
            // Half the nodes of most pages: a paragraph, link or cell with nothing but its text
            auto text = m_nodes.takeLast();
            m_ids.remove(text.id);
            node.text = text.text;
            node.children.clear();
        }
    }

    bool hasContent = !node.children.isEmpty() || !node.text.isEmpty();
    if (!hasContent || !isPlain(object)) {
        auto content = appendNames(node.json, object);
        if (!hasContent)
            node.text = isField ? fieldValue(object) : content;
        appendStates(node.json, object);
        addRelation(node.relations, "activedescendant"_s, object.relatedObjects(AXRelation::ActiveDescendant));
        addRelation(node.relations, "controls"_s, object.controlledObjects());
        addRelation(node.relations, "details"_s, object.detailedByObjects());
        addRelation(node.relations, "errormessage"_s, object.errorMessageObjects());
        addRelation(node.relations, "flowto"_s, object.flowToObjects());
    } else if (axRole == AccessibilityRole::Heading)
        appendNumber(node.json, "level"_s, object.headingLevel());
    m_nodes[index] = WTF::move(node);
}

// The JSON of the nodes of a walk, relations only to nodes the host has
static String finish(Node& node, const Walk& walk)
{
    appendText(node.json, "text"_s, node.text, maximumTextLength);
    if (!node.children.isEmpty()) {
        node.json.append(",\"children\":["_s);
        for (size_t i = 0; i < node.children.size(); i++)
            node.json.append(i ? ","_s : ""_s, node.children[i]);
        node.json.append(']');
    }
    for (auto& relation : node.relations) {
        relation.targets.removeAllMatching([&](auto id) { return !walk.has(id); });
        if (relation.targets.isEmpty())
            continue;
        node.json.append(",\""_s, relation.name, "\":["_s);
        for (size_t i = 0; i < relation.targets.size(); i++)
            node.json.append(i ? ","_s : ""_s, relation.targets[i]);
        node.json.append(']');
    }
    node.json.append('}');
    return node.json.toString();
}

String AccessibilityTree::maskedText(const String& text)
{
    constexpr char16_t bullet = 0x2022;
    StringBuilder masked;
    for (unsigned i = 0; i < text.length(); i++)
        masked.append(bullet);
    return masked.toString();
}

bool AccessibilityTree::isEnabled()
{
    return s_enabled;
}

void AccessibilityTree::setEnabled(bool enabled)
{
    if (enabled == s_enabled)
        return;
    s_enabled = enabled;
    if (enabled)
        AXObjectCache::enableAccessibility();
    else
        AXObjectCache::disableAccessibilityForTesting();
    WebView::forEach([](WebView& view) {
        view.accessibilityChanged();
        RefPtr frame = view.mainFrame();
        if (RefPtr document = frame && !s_enabled ? frame->document() : nullptr)
            document->clearAXObjectCache();
    });
}

AccessibilityTree::AccessibilityTree(WebView& view)
    : m_view(view)
    , m_timer(RunLoop::mainSingleton(), "AccessibilityTree"_s, [this] { timerFired(); })
{
    changed();
}

void AccessibilityTree::changed()
{
    if (m_settling)
        return;
    m_settling = true;
    m_timer.startOneShot(settleTime);
}

// Every change ends with a walk: right away or, while the last one is too recent, at its time
void AccessibilityTree::timerFired()
{
    m_settling = false;
    auto due = m_updatedAt + std::min(m_updateTime * restPerUpdate, maximumRest);
    auto now = MonotonicTime::now();
    if (now >= due) {
        update();
        return;
    }
    sendMoves();
    m_timer.startOneShot(due - now);
}

// The node for the focused element, or the nearest one around it, 0 without a focus
uint64_t AccessibilityTree::focusedNode() const
{
    RefPtr frame = m_view.page().focusController().focusedOrMainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    RefPtr element = document ? document->focusedElement() : nullptr;
    CheckedPtr cache = element ? document->axObjectCache() : nullptr;
    RefPtr object = cache ? cache->getOrCreate(*element) : nullptr;
    while (object && !m_sent.contains(idOf(*object)))
        object = object->parentObject();
    return object ? idOf(*object) : 0;
}

// Where the documents are scrolled and which node has the focus, as far as the host does not know it
String AccessibilityTree::movesJSON()
{
    StringBuilder json;
    auto focus = focusedNode();
    if (focus != std::exchange(m_sentFocus, focus))
        json.append(",\"focus\":"_s, focus);
    StringBuilder scrolls;
    for (auto& document : m_documents) {
        RefPtr view = document.view.get();
        if (!view || document.sentScroll == view->scrollPosition())
            continue;
        document.sentScroll = view->scrollPosition();
        scrolls.append(scrolls.isEmpty() ? ""_s : ","_s, '[', document.id, ',', document.sentScroll->x(), ',', document.sentScroll->y(), ']');
    }
    if (!scrolls.isEmpty())
        json.append(",\"scroll\":["_s, scrolls.toString(), ']');
    return json.toString();
}

void AccessibilityTree::sendMoves()
{
    if (!m_view.isVisible() || m_view.isBlockedByDialog())
        return;
    if (auto moves = movesJSON(); !moves.isEmpty())
        notifyHost(m_view.id(), "accessibility", makeString("{\"nodes\":[]"_s, moves, '}'));
}

void AccessibilityTree::update()
{
    RefPtr frame = m_view.mainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    // A view that becomes visible, the end of a dialog and the first layout ask again
    if (!m_view.isVisible() || m_view.isBlockedByDialog() || !document || !document->view() || !document->hasLivingRenderTree() || !document->haveStylesheetsLoaded())
        return;
    auto start = MonotonicTime::now();
    CheckedPtr cache = document->axObjectCache();
    if (!cache)
        return;
    // With it the layout of all frames is up to date
    cache->performDeferredCacheUpdate(ForceLayout::Yes);
    RefPtr root = cache->rootWebArea();
    if (!root)
        return;
    cache->startCachingComputedObjectAttributesUntilTreeMutates();

    // A document that had too many nodes once is not tried again as a whole
    uint64_t documentID = idOf(*root);
    std::optional<Walk> walk;
    uint64_t rootID = 0;
    if (m_largeDocument != documentID)
        rootID = walk.emplace(m_view.size(), std::nullopt).run(*root);
    for (float heights : windowHeights) {
        if (rootID)
            break;
        m_largeDocument = documentID;
        rootID = walk.emplace(m_view.size(), heights).run(*root);
    }

    HashMap<uint64_t, String> current;
    Vector<String> changedNodes;
    for (auto& node : walk->nodes()) {
        auto json = finish(node, *walk);
        if (auto sent = m_sent.find(node.id); sent == m_sent.end() || sent->value != json)
            changedNodes.append(json);
        current.set(node.id, WTF::move(json));
    }
    StringBuilder removed;
    for (auto id : m_sent.keys()) {
        if (!current.contains(id))
            removed.append(removed.isEmpty() ? ""_s : ","_s, id);
    }
    m_sent = WTF::move(current);
    for (auto& document : walk->documents()) {
        if (auto index = m_documents.findIf([&](auto& sent) { return sent.id == document.id; }); index != notFound)
            document.sentScroll = m_documents[index].sentScroll;
    }
    m_documents = WTF::move(walk->documents());

    size_t next = 0;
    while (changedNodes.size() - next > nodesPerEvent) {
        notifyHost(m_view.id(), "accessibility", makeString("{\"nodes\":["_s, makeStringByJoining(changedNodes.subspan(next, nodesPerEvent), ","_s), "]}"_s));
        next += nodesPerEvent;
    }
    // The last event completes the update
    auto moves = movesJSON();
    if (next < changedNodes.size() || !removed.isEmpty() || !moves.isEmpty()) {
        notifyHost(m_view.id(), "accessibility", makeString("{\"nodes\":["_s, makeStringByJoining(changedNodes.subspan(next), ","_s),
            "],\"removed\":["_s, removed.toString(), "],\"root\":"_s, rootID, moves, '}'));
    }
    m_updatedAt = MonotonicTime::now();
    m_updateTime = m_updatedAt - start;
    debugLog("View %d: accessibility tree of %zu nodes, %zu changed, %.1f ms", m_view.id(), m_sent.size(), changedNodes.size(), m_updateTime.milliseconds());
}

RefPtr<AccessibilityObject> AccessibilityTree::objectFor(uint64_t node) const
{
    RefPtr frame = m_view.mainFrame();
    RefPtr document = frame ? frame->document() : nullptr;
    CheckedPtr cache = document ? document->axObjectCache() : nullptr;
    if (!cache || !m_sent.contains(node))
        return nullptr;
    return cache->objectForID(AXID { node });
}

// Like a user's click where the element is and shows, with all its pointer and mouse events (menus
// that open on pointerdown); an element that something covers or that has no size (a checkbox
// hidden behind a drawn one) gets WebCore's click without a place. The page's scripts may open a
// dialog meanwhile, below which the host turns the tree off: nothing of it is used here
static void press(WebView& view, AccessibilityObject& object)
{
    Ref protectedView { view };
    object.scrollToMakeVisible();
    RefPtr element = object.element();
    RefPtr document = object.document();
    RefPtr frameView = document ? document->view() : nullptr;
    RefPtr mainFrame = view.mainFrame();
    if (element && frameView && mainFrame && !object.elementRect().isEmpty()) {
        document->updateLayoutIgnorePendingStylesheets();
        auto point = frameView->contentsToRootView(object.clickPoint());
        constexpr OptionSet<HitTestRequest::Type> hitType { HitTestRequest::Type::ReadOnly, HitTestRequest::Type::Active, HitTestRequest::Type::AllowChildFrameContent };
        auto hit = mainFrame->eventHandler().hitTestResultAtPoint(LayoutPoint { mainFrame->view()->rootViewToContents(point) }, hitType);
        RefPtr target = hit.innerNonSharedNode();
        if (target && (target == element || target->isShadowIncludingDescendantOf(*element)) && !isTextField(object)) {
            view.mouseEvent(2, -1, 0, point.x(), point.y(), 0, 0);
            view.mouseEvent(0, 0, 1, point.x(), point.y(), 1, 0);
            view.mouseEvent(1, 0, 0, point.x(), point.y(), 1, 0);
            return;
        }
    }
    if (object.canSetFocusAttribute())
        object.setFocused(true);
    if (object.role() == AccessibilityRole::ListBoxOption && object.canSetSelectedAttribute())
        object.setSelected(!object.isSelected());
    else
        object.press();
}

void AccessibilityTree::perform(uint64_t node, const String& action, double x, double y)
{
    RefPtr object = objectFor(node);
    if (!object)
        return;
    if (action == "press"_s)
        press(m_view, *object);
    else if (action == "focus"_s) {
        if (object->isWebArea()) {
            if (RefPtr document = object->document())
                document->setFocusedElement(nullptr);
        } else if (object->canSetFocusAttribute() && !object->isFocused())
            object->setFocused(true);
    } else if (action == "scroll"_s) {
        if (RefPtr view = object->isWebArea() ? object->documentFrameView() : nullptr)
            view->setScrollPosition({ static_cast<int>(x), static_cast<int>(y) });
    } else if (action == "select"_s) {
        auto range = object->selectedTextRange();
        auto start = std::max<double>(0, range.location + x);
        auto end = std::max<double>(start, range.location + range.length + y);
        object->setSelectedTextRange(CharacterRange(start, end - start));
    }
}

} // namespace BrowserLite
