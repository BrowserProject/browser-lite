// Automatic hyphenation (hyphens: auto), the port's part of WebCore's Hyphenation.h (patch 0285):
// Liang's algorithm of TeX with the patterns of hyph-utf8, one file per language in
// lazy/dictionaries/hyphenation (deps/tools/hyphenation-patterns.py). A file loads in the
// background when a text first asks for its language; until then the text counts as one that cannot
// be hyphenated, afterwards it is laid out again.
#include "config.h"
#include <WebCore/Hyphenation.h>

#include "Engine.h"
#include "LazyFiles.h"

#include <WebCore/Document.h>
#include <WebCore/DocumentInlines.h>
#include <WebCore/RenderBlockFlow.h>
#include <WebCore/RenderObjectInlines.h>
#include <WebCore/RenderText.h>
#include <WebCore/RenderView.h>
#include <WebCore/StyleComputedStyle.h>
#include <array>
#include <cstdio>
#include <string>
#include <unicode/uchar.h>
#include <wtf/HashMap.h>
#include <wtf/MonotonicTime.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/Vector.h>
#include <wtf/text/AtomStringHash.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/StringToIntegerConversion.h>
#include <wtf/text/StringView.h>
#include <wtf/text/WTFString.h>

namespace BrowserLite {

using namespace WebCore;

namespace {

constexpr Seconds retryDelay = 30_s;
constexpr size_t maxWordLength = 100;

// A pattern like "hy3ph" is a path of letters whose last node has the values between them (00300);
// the word is searched with dots around it, which patterns for its start and end begin or end with
class Patterns {
public:
    // The file: the least number of letters before and after a hyphen, the patterns, then words with
    // all their hyphens written out, separated by white space
    explicit Patterns(StringView file)
    {
        m_nodes.append({ });
        unsigned index = 0;
        for (auto entry : file.split(' ')) {
            if (index < 2)
                (index ? m_minimumSuffix : m_minimumPrefix) = parseInteger<unsigned>(entry).value_or(2);
            else if (entry.contains('-'))
                m_exceptions.add(makeStringByReplacingAll(entry.toString(), '-', ""_s), entry.toString());
            else
                add(entry);
            index++;
        }
    }

    // The last place for a hyphen in the word before `before`, 0 for none. Letters are in lower case.
    size_t lastHyphen(std::span<const char16_t> word, size_t before) const
    {
        if (word.size() < m_minimumPrefix + m_minimumSuffix || word.size() > maxWordLength)
            return 0;
        size_t last = std::min(before ? before - 1 : 0, word.size() - m_minimumSuffix);
        if (last < m_minimumPrefix)
            return 0;

        std::array<uint8_t, maxWordLength + 3> values { };
        if (auto exception = m_exceptions.find(StringView(word).toString()); exception != m_exceptions.end()) {
            size_t position = 0;
            for (auto letter : StringView(exception->value).codeUnits()) {
                if (letter == '-')
                    values[position + 1] = 1;
                else
                    position++;
            }
        } else {
            Vector<char16_t, maxWordLength + 2> dotted;
            dotted.append('.');
            dotted.append(word);
            dotted.append('.');
            for (size_t start = 0; start < dotted.size(); ++start) {
                unsigned node = 0;
                for (size_t i = start; i < dotted.size() && (node = child(node, dotted[i])); ++i) {
                    if (unsigned offset = m_nodes[node].values) {
                        for (size_t k = 0; k < i - start + 2; ++k)
                            values[start + k] = std::max(values[start + k], m_values[offset + k]);
                    }
                }
            }
        }
        // values[i + 1] lies before letter i of the word
        for (size_t i = last; i >= m_minimumPrefix; --i) {
            if (values[i + 1] & 1)
                return i;
        }
        return 0;
    }

private:
    struct Node {
        char16_t letter { 0 };
        unsigned firstChild { 0 };
        unsigned nextSibling { 0 };
        unsigned values { 0 }; // in m_values, one more than letters of the pattern; 0 = no pattern ends here
    };

    unsigned child(unsigned node, char16_t letter) const
    {
        for (node = m_nodes[node].firstChild; node && m_nodes[node].letter != letter; node = m_nodes[node].nextSibling) { }
        return node;
    }

    void add(StringView pattern)
    {
        Vector<uint8_t, 32> values { 0 };
        unsigned node = 0;
        for (auto unit : pattern.codeUnits()) {
            if (isASCIIDigit(unit)) {
                values.last() = unit - '0';
                continue;
            }
            unsigned next = child(node, unit);
            if (!next) {
                next = m_nodes.size();
                m_nodes.append({ unit, 0, m_nodes[node].firstChild, 0 });
                m_nodes[node].firstChild = next;
            }
            node = next;
            values.append(0);
        }
        if (!node)
            return;
        m_nodes[node].values = m_values.size();
        m_values.appendVector(values);
    }

    Vector<Node> m_nodes;
    Vector<uint8_t> m_values { 0 };
    HashMap<String, String> m_exceptions;
    unsigned m_minimumPrefix { 2 };
    unsigned m_minimumSuffix { 2 };
};

struct Dictionary {
    std::unique_ptr<Patterns> patterns;
    bool loading { false };
    MonotonicTime failedAt;
};

// The file of a language tag ("de-AT": "de"), null when there is none
String fileFor(const AtomString& locale)
{
    auto exists = [](const String& name) {
        return lazyFileSize(makeString("lazy/dictionaries/hyphenation/"_s, name, ".txt"_s).utf8().data()).has_value();
    };
    String name = makeStringByReplacingAll(locale.string().convertToASCIILowercase(), '_', '-');
    while (true) {
        if (name == "en"_s)
            name = "en-us"_s;
        else if (name == "nb"_s || name == "nn"_s)
            name = "no"_s;
        if (exists(name))
            return name;
        auto end = name.reverseFind('-');
        if (end == notFound)
            return { };
        name = name.left(end);
    }
}

const String& cachedFileFor(const AtomString& locale)
{
    static NeverDestroyed<HashMap<AtomString, String>> files;
    return files->ensure(locale, [&] {
        return fileFor(locale);
    }).iterator->value;
}

Dictionary& dictionary(const String& file)
{
    static NeverDestroyed<HashMap<String, std::unique_ptr<Dictionary>>> dictionaries;
    return *dictionaries->ensure(file, [] {
        return std::make_unique<Dictionary>();
    }).iterator->value;
}

void layOutTextAgain(const String& file)
{
    for (auto& entry : Document::allDocuments()) {
        Ref document = entry.get();
        CheckedPtr view = document->renderView();
        for (CheckedPtr<RenderObject> renderer = view.get(); renderer; renderer = renderer->nextInPreOrder()) {
            CheckedPtr text = dynamicDowncast<RenderText>(*renderer);
            if (!text || text->style().hyphens() != Hyphens::Auto)
                continue;
            auto locale = Style::toPlatform(text->style().computedLocale());
            if (locale.isNull() || cachedFileFor(locale) != file)
                continue;
            if (CheckedPtr block = dynamicDowncast<RenderBlockFlow>(text->containingBlock()))
                block->invalidateLineLayout(RenderBlockFlow::InvalidationReason::InsertionOrRemoval);
            text->setNeedsLayoutAndInvalidateContentLogicalWidths();
        }
    }
}

void read(const String& file)
{
    auto& entry = dictionary(file);
    entry.loading = false;
    auto start = MonotonicTime::now();
    std::string text;
    if (FILE* stream = fopen(makeString("/lazy/dictionaries/hyphenation/"_s, file, ".txt"_s).utf8().data(), "r")) {
        char buffer[4096];
        for (size_t count; (count = fread(buffer, 1, sizeof(buffer), stream));)
            text.append(buffer, count);
        fclose(stream);
    }
    if (text.empty()) {
        entry.failedAt = MonotonicTime::now();
        return;
    }
    entry.patterns = std::make_unique<Patterns>(StringView(String::fromUTF8(text.c_str())));
    debugLog("Hyphenation: %s ready, read in %.1f ms", file.utf8().data(), (MonotonicTime::now() - start).milliseconds());
    layOutTextAgain(file);
}

// The patterns for a language; when they are not there yet they start loading
const Patterns* patternsFor(const AtomString& locale)
{
    if (locale.isEmpty())
        return nullptr;
    auto& file = cachedFileFor(locale);
    if (file.isNull())
        return nullptr;
    auto& entry = dictionary(file);
    if (!entry.patterns && !entry.loading && (!entry.failedAt || MonotonicTime::now() - entry.failedAt > retryDelay)) {
        entry.loading = true;
        fetchLazyFile(makeString("lazy/dictionaries/hyphenation/"_s, file, ".txt"_s).utf8().data(), LazyPriority::Normal, [file = file.isolatedCopy()]() mutable {
            runOnEngineThread([file = WTF::move(file)] { read(file); });
        });
    }
    return entry.patterns.get();
}

// An address: a hyphen that is not part of it would mislead (Chromium divides none either)
bool isAddress(StringView string)
{
    if (string.contains('@') || string.contains("://"_s))
        return true;
    for (size_t dot = string.find('.'); dot != notFound; dot = string.find('.', dot + 1)) {
        if (dot > 1 && dot + 2 < string.length() && u_isalpha(string[dot - 1]) && u_isalpha(string[dot - 2])
            && u_isalpha(string[dot + 1]) && u_isalpha(string[dot + 2]))
            return true;
    }
    return false;
}

bool isApostrophe(char16_t c)
{
    return c == '\'' || c == 0x2019;
}

} // namespace

} // namespace BrowserLite

namespace WebCore {

bool canHyphenate(const AtomString& localeIdentifier)
{
    return BrowserLite::patternsFor(localeIdentifier);
}

size_t lastHyphenLocation(StringView string, size_t beforeIndex, const AtomString& localeIdentifier)
{
    auto* patterns = BrowserLite::patternsFor(localeIdentifier);
    if (!patterns || BrowserLite::isAddress(string))
        return 0;
    // The string may have spaces and punctuation around the word, or several words with a slash
    for (size_t end = string.length(); end;) {
        if (!u_isalpha(string[end - 1])) {
            end--;
            continue;
        }
        size_t start = end;
        while (start && (u_isalpha(string[start - 1]) || BrowserLite::isApostrophe(string[start - 1])))
            start--;
        while (BrowserLite::isApostrophe(string[start]))
            start++;
        if (start < beforeIndex) {
            Vector<char16_t, 32> word;
            for (size_t i = start; i < end; ++i)
                word.append(BrowserLite::isApostrophe(string[i]) ? u'\'' : static_cast<char16_t>(u_tolower(string[i])));
            if (size_t location = patterns->lastHyphen(word.span(), beforeIndex - start))
                return start + location;
        }
        end = start;
    }
    return 0;
}

} // namespace WebCore
