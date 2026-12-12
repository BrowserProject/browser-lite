// Index of the persistent HTTP cache in the engine's memory: a table of bits, one set for the
// hash of each stored resource (partition and URL). The entries and their list belong to the main
// thread (engine/js/http-cache.js), which fills the table and is its only writer; the engine
// thread reads it, so a script's request without an entry goes to the network without asking (HttpCache.cpp).
//
// Bits are only added: another entry may have the same one. When entries went away in numbers
// (cleanup, clearing) the main thread empties the table and adds the whole list again. A bit that is
// set without an entry costs the question to the main thread, an entry without its bit (stored by
// another tab, or looked up during such a refill) a request to the network.
#include "config.h"
#include "HttpCacheIndex.h"

#include <array>
#include <atomic>
#include <emscripten/emscripten.h>
#include <string_view>
#include <wtf/ASCIICType.h>

namespace BrowserLite::HttpCacheIndex {

// 64 KB: about 2 % of the bits set with 10000 entries
static constexpr unsigned bitCount = 1 << 19;
static std::array<std::atomic<uint32_t>, bitCount / 32> s_bits;
// The table holds every entry of the main thread's list
static std::atomic<bool> s_ready { false };

// FNV-1a over partition, separator and URL
class Hash {
public:
    void add(char character) { m_value = (m_value ^ static_cast<uint8_t>(character)) * 1099511628211u; }
    void add(std::span<const char> text)
    {
        for (char character : text)
            add(character);
    }
    void addSeparator() { add('\n'); }
    // FNV's low bits see little of the last characters, the high ones all
    unsigned bit() const { return (m_value ^ (m_value >> 32)) % bitCount; }

private:
    uint64_t m_value { 14695981039346656037u };
};

bool mayContain(std::span<const char> partition, std::span<const char> url)
{
    if (!s_ready.load(std::memory_order_acquire))
        return true;
    Hash hash;
    hash.add(partition);
    hash.addSeparator();
    hash.add(url);
    auto bit = hash.bit();
    return s_bits[bit / 32].load(std::memory_order_relaxed) & (1u << (bit % 32));
}

// The value of a field of a form encoded query ("p=...&u=...")
static std::string_view field(std::string_view query, std::string_view name)
{
    while (!query.empty()) {
        auto pair = query.substr(0, query.find('&'));
        if (pair.starts_with(name) && pair.substr(name.size()).starts_with('='))
            return pair.substr(name.size() + 1);
        query.remove_prefix(std::min(query.size(), pair.size() + 1));
    }
    return { };
}

static void addDecoded(Hash& hash, std::string_view value)
{
    for (size_t i = 0; i < value.size(); ++i) {
        if (value[i] == '%' && i + 2 < value.size() && isASCIIHexDigit(value[i + 1]) && isASCIIHexDigit(value[i + 2])) {
            hash.add(static_cast<char>(toASCIIHexValue(value[i + 1], value[i + 2])));
            i += 2;
        } else
            hash.add(value[i] == '+' ? ' ' : value[i]);
    }
}

} // namespace BrowserLite::HttpCacheIndex

using namespace BrowserLite;

extern "C" {

// From the main thread (engine/js/http-cache.js). keys: the keys of entries, one per line; the
// key of a range has the same fields p (partition) and u (URL) as its resource
EMSCRIPTEN_KEEPALIVE void bl__http_cache_index_add(const char* keys)
{
    std::string_view rest { keys };
    while (!rest.empty()) {
        auto key = rest.substr(0, rest.find('\n'));
        rest.remove_prefix(std::min(rest.size(), key.size() + 1));
        auto query = key.substr(std::min(key.size(), key.find('?') + 1));
        HttpCacheIndex::Hash hash;
        HttpCacheIndex::addDecoded(hash, HttpCacheIndex::field(query, "p"));
        hash.addSeparator();
        HttpCacheIndex::addDecoded(hash, HttpCacheIndex::field(query, "u"));
        auto bit = hash.bit();
        HttpCacheIndex::s_bits[bit / 32].fetch_or(1u << (bit % 32), std::memory_order_relaxed);
    }
}

// ready: the table holds every entry of the list. Not ready: empty, every lookup asks
EMSCRIPTEN_KEEPALIVE void bl__http_cache_index_set_ready(int ready)
{
    HttpCacheIndex::s_ready.store(ready, std::memory_order_release);
    if (ready)
        return;
    for (auto& bits : HttpCacheIndex::s_bits)
        bits.store(0, std::memory_order_relaxed);
}

} // extern "C"
