// The commit logs (see CommitLog.h)
#include "CommitLog.h"

#include <algorithm>
#include <bit>
#include <concepts>
#include <cstring>
#include <variant>

namespace BrowserLite {

namespace {

constexpr uint8_t baseMagic[4] = { 'B', 'L', 'B', '3' };
constexpr uint8_t recordMagic[4] = { 'B', 'L', 'R', '3' };
constexpr size_t positionSize = 16;
constexpr size_t recordHeaderSize = 20;
constexpr size_t checksumSize = 8;
constexpr size_t pageNumberSize = 4;

void append(std::vector<uint8_t>& data, std::unsigned_integral auto value)
{
    auto* bytes = reinterpret_cast<const uint8_t*>(&value);
    data.insert(data.end(), bytes, bytes + sizeof(value));
}

void append(std::vector<uint8_t>& data, std::span<const uint8_t> bytes)
{
    data.insert(data.end(), bytes.begin(), bytes.end());
}

void append(std::vector<uint8_t>& data, const LogPosition& position)
{
    append(data, position.number);
    append(data, position.checksum);
}

// Takes values from the front of a span. Behind its end they are 0 or empty, and it is broken
class Reader {
public:
    explicit Reader(std::span<const uint8_t> data)
        : m_data(data)
    {
    }

    bool atEnd() const { return m_data.empty(); }
    size_t left() const { return m_data.size(); }
    bool broken() const { return m_broken; }

    std::span<const uint8_t> bytes(size_t size)
    {
        if (size > m_data.size()) {
            m_broken = true;
            m_data = { };
            return { };
        }
        auto front = m_data.first(size);
        m_data = m_data.subspan(size);
        return front;
    }

    template<typename T>
    T value()
    {
        T value { };
        if (auto source = bytes(sizeof(value)); !source.empty())
            memcpy(&value, source.data(), sizeof(value));
        return value;
    }

    LogPosition position()
    {
        LogPosition position;
        position.number = value<uint64_t>();
        position.checksum = value<uint64_t>();
        return position;
    }

    LogBase base()
    {
        LogBase base;
        base.hash = value<uint64_t>();
        base.position = position();
        return base;
    }

private:
    std::span<const uint8_t> m_data;
    bool m_broken { false };
};

uint64_t hashOf(std::span<const uint8_t> data)
{
    StreamHash hash;
    hash.add(data);
    return hash.finish();
}

size_t recordSize(size_t positionCount, size_t pageCount, size_t pageSize)
{
    return recordHeaderSize + positionCount * positionSize + pageCount * (pageNumberSize + pageSize) + checksumSize;
}

struct LogEntry {
    std::variant<LogBase, LogRecord> content;
    size_t size;
};

// The entry at the start of data, nullopt: none or a broken one
std::optional<LogEntry> readEntry(std::span<const uint8_t> data)
{
    Reader reader(data);
    auto magic = reader.bytes(sizeof(recordMagic));
    if (reader.broken())
        return std::nullopt;
    LogEntry entry;
    if (!memcmp(magic.data(), baseMagic, sizeof(baseMagic)))
        entry.content = reader.base();
    else if (!memcmp(magic.data(), recordMagic, sizeof(recordMagic))) {
        LogRecord record;
        record.pageSize = reader.value<uint32_t>();
        uint64_t pageCount = reader.value<uint32_t>();
        record.databasePages = reader.value<uint32_t>();
        uint64_t positionCount = reader.value<uint32_t>();
        if (record.pageSize < 512 || record.pageSize > 65536 || !std::has_single_bit(record.pageSize) || positionCount < 2 || positionCount > data.size() / positionSize)
            return std::nullopt;
        record.positions.reserve(positionCount);
        while (positionCount--)
            record.positions.push_back(reader.position());
        uint64_t size = pageCount * (pageNumberSize + record.pageSize);
        if (size > data.size())
            return std::nullopt;
        record.pages = reader.bytes(size);
        entry.content = std::move(record);
    } else
        return std::nullopt;
    size_t checked = data.size() - reader.left();
    auto checksum = reader.value<uint64_t>();
    if (reader.broken() || hashOf(data.first(checked)) != checksum)
        return std::nullopt;
    entry.size = checked + checksumSize;
    return entry;
}

bool follows(const Commit& commit, const Commit& before)
{
    return commit.previous() == before.position() && commit.pageSize() == before.pageSize();
}

// One record of commits that follow each other: every page as the last one left it. On top of the
// database after any of them it gives the database after the last
void appendRecord(std::vector<uint8_t>& data, std::span<const std::shared_ptr<const Commit>> commits)
{
    Commit::Pages pages;
    for (auto& commit : commits)
        commit->mergeInto(pages);
    auto& last = *commits.back();
    size_t start = data.size();
    data.reserve(start + recordSize(commits.size() + 1, pages.size(), last.pageSize()));
    append(data, recordMagic);
    append(data, last.pageSize());
    append(data, static_cast<uint32_t>(pages.size()));
    append(data, last.databasePages());
    append(data, static_cast<uint32_t>(commits.size() + 1));
    append(data, commits.front()->previous());
    for (auto& commit : commits)
        append(data, commit->position());
    for (auto& [number, content] : pages) {
        append(data, number);
        append(data, content);
    }
    append(data, hashOf(std::span(data).subspan(start)));
}

} // namespace

// ---------------------------------------------------------------- Hash

void StreamHash::add(std::span<const uint8_t> bytes)
{
    auto* data = bytes.data();
    size_t length = bytes.size();
    auto load = [](const uint8_t* source) {
        uint64_t word;
        memcpy(&word, source, 8);
        return word;
    };
    m_size += length;
    while (m_pending && length) {
        m_buffer[m_pending++] = *data++;
        --length;
        if (m_pending == 8) {
            mix(load(m_buffer));
            m_pending = 0;
        }
    }
    for (; length >= 8; data += 8, length -= 8)
        mix(load(data));
    for (; length; --length)
        m_buffer[m_pending++] = *data++;
}

uint64_t StreamHash::finish()
{
    uint64_t last = 0;
    memcpy(&last, m_buffer, m_pending);
    mix(last);
    mix(m_size);
    uint64_t hash = m_hash;
    hash ^= hash >> 33;
    hash *= 0xff51afd7ed558ccdull;
    return hash ^ (hash >> 33);
}

void StreamHash::mix(uint64_t word)
{
    m_hash = std::rotl(m_hash ^ word, 27) * 0x100000001b3ull;
}

// ---------------------------------------------------------------- Records

bool LogRecord::forEachPage(const std::function<bool(uint32_t, std::span<const uint8_t>)>& function) const
{
    Reader reader(pages);
    while (!reader.atEnd()) {
        auto number = reader.value<uint32_t>();
        auto content = reader.bytes(pageSize);
        if (number && number <= databasePages && !function(number, content))
            return false;
    }
    return true;
}

Commit::Commit(uint32_t pageSize, uint32_t pageCount, uint32_t databasePages)
    : m_pageSize(pageSize)
    , m_databasePages(databasePages)
    , m_pages(static_cast<size_t>(pageCount) * (pageNumberSize + pageSize))
{
}

std::span<uint8_t> Commit::addPage(uint32_t number)
{
    memcpy(m_pages.data() + m_end, &number, pageNumberSize);
    std::span content { m_pages.data() + m_end + pageNumberSize, m_pageSize };
    m_end += pageNumberSize + m_pageSize;
    return content;
}

void Commit::finish(LogPosition& last)
{
    m_previous = last;
    std::vector<uint8_t> identity;
    append(identity, m_pageSize);
    append(identity, m_databasePages);
    append(identity, m_previous);
    StreamHash hash;
    hash.add(identity);
    hash.add(m_pages);
    m_position = last = { m_previous.number + 1, hash.finish() };
}

void Commit::mergeInto(Pages& pages) const
{
    Reader reader(m_pages);
    while (!reader.atEnd()) {
        auto number = reader.value<uint32_t>();
        pages[number] = reader.bytes(m_pageSize);
    }
}

// ---------------------------------------------------------------- Logs

void appendBase(std::vector<uint8_t>& log, const LogBase& base)
{
    size_t start = log.size();
    append(log, baseMagic);
    append(log, base.hash);
    append(log, base.position);
    append(log, hashOf(std::span(log).subspan(start)));
}

void appendRecords(std::vector<uint8_t>& log, const Commits& commits)
{
    for (std::span rest { commits }; !rest.empty();) {
        size_t count = 1;
        while (count < rest.size() && follows(*rest[count], *rest[count - 1]))
            ++count;
        appendRecord(log, rest.first(count));
        rest = rest.subspan(count);
    }
}

size_t logEnd(std::span<const uint8_t> log)
{
    size_t end = 0;
    while (auto entry = readEntry(log.subspan(end)))
        end += entry->size;
    return end;
}

std::optional<LogReplay> replayLog(std::span<const uint8_t> log, uint64_t databaseHash, const std::function<bool(const LogRecord&)>& apply)
{
    std::vector<LogEntry> entries;
    size_t end = 0;
    while (auto entry = readEntry(log.subspan(end))) {
        end += entry->size;
        entries.push_back(std::move(*entry));
    }
    // The first base of this file: what a later one goes on from is older when an engine could not
    // take what the host kept (LeftCommits) and wrote commits of its own meanwhile
    auto isBase = [&](const LogEntry& entry) {
        auto* base = std::get_if<LogBase>(&entry.content);
        return base && base->hash == databaseHash;
    };
    auto start = std::ranges::find_if(entries, isBase);
    if (start == entries.end()) {
        auto base = LogBase::ofFile(databaseHash);
        return LogReplay { base, base.position, 0 };
    }
    LogReplay replay { std::get<LogBase>(start->content), { }, end };
    replay.position = replay.base.position;
    // All records, also those before the base: commits go into the log while their database is written.
    // Until none follows any more: what the host kept may come behind the commits that go on from it
    for (bool found = true; found;) {
        found = false;
        for (auto& entry : entries) {
            auto* record = std::get_if<LogRecord>(&entry.content);
            if (!record || record->positions.back() == replay.position || std::ranges::find(record->positions, replay.position) == record->positions.end())
                continue;
            if (!apply(*record))
                return std::nullopt;
            replay.position = record->positions.back();
            found = true;
        }
    }
    return replay;
}

// ---------------------------------------------------------------- Commits at the host

size_t LeftCommits::take(std::span<const LogBase> bases, const Commits& commits, size_t maximumSize)
{
    log.clear();
    for (auto& base : bases)
        appendBase(log, base);
    Commit::Pages pages;
    size_t count = 0;
    for (; count < commits.size() && (!count || follows(*commits[count], *commits[count - 1])); ++count) {
        commits[count]->mergeInto(pages);
        if (log.size() + recordSize(count + 2, pages.size(), commits[count]->pageSize()) > maximumSize)
            break;
    }
    if (count)
        appendRecord(log, { commits.data(), count });
    return count;
}

void LeftCommits::appendTo(std::vector<uint8_t>& data) const
{
    append(data, static_cast<uint32_t>(path.size()));
    append(data, { reinterpret_cast<const uint8_t*>(path.data()), path.size() });
    append(data, static_cast<uint32_t>(log.size()));
    append(data, log);
}

std::vector<LeftCommits> LeftCommits::readAll(std::span<const uint8_t> data)
{
    std::vector<LeftCommits> all;
    Reader reader(data);
    while (!reader.atEnd()) {
        LeftCommits commits;
        auto path = reader.bytes(reader.value<uint32_t>());
        commits.path.assign(path.begin(), path.end());
        auto log = reader.bytes(reader.value<uint32_t>());
        commits.log.assign(log.begin(), log.end());
        if (reader.broken())
            break;
        all.push_back(std::move(commits));
    }
    return all;
}

} // namespace BrowserLite
