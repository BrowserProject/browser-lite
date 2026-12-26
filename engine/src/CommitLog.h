// The commit logs: what SQLite committed since the last full write of a database, on the disk next to
// it and at the host after its page was left. MemoryVFS.cpp makes, writes and reads them.
//
// Every commit has a number, one more than that of the commit before, and a checksum over its content
// and the checksum of the commit before (LogPosition). A log is a row of entries of two kinds:
// - a base: the database file with this hash holds the commits up to this position (LogBase),
// - a record: one or more commits in a row, every page once, with the position before the first and
//   after each of them.
// A replay starts at the first base of the file it has and takes a record only on top of one of the
// commits it names, whose pages it has all in a newer version (replayLog), wherever it is in the log.
// So it cannot damage a database, whatever was cut off, is missing or is there twice: the newest
// commits may be missing then, never one in between. What the host kept is a piece of log too and
// goes behind the last entry, whether the log reached none, some or all of its commits.
//
// All numbers are little endian. Base: "BLB3", hash, position. Record: "BLR3", page size, number of
// pages in it, pages of the database after it, number of positions (uint32), the positions, the pages
// (number, content). Both end with the StreamHash of all that; the log ends at the first entry that is
// cut off or broken.
//
// Only the standard library, tests/engine/commit-log-tests.cpp runs without WebKit.
#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace BrowserLite {

// 64-bit hash of a byte stream taken in words, whatever the pieces
class StreamHash {
public:
    void add(std::span<const uint8_t>);
    uint64_t finish();

private:
    void mix(uint64_t word);

    uint64_t m_hash { 0xcbf29ce484222325ull };
    uint64_t m_size { 0 };
    uint8_t m_buffer[8];
    size_t m_pending { 0 };
};

// A commit in the order of all commits of a database
struct LogPosition {
    uint64_t number { 0 };
    uint64_t checksum { 0 };

    bool operator==(const LogPosition&) const = default;
};

// A database file: the hash of its content and the last commit in it
struct LogBase {
    uint64_t hash { 0 };
    LogPosition position;

    // A file whose commits are not known. The commits after it follow only this content
    static LogBase ofFile(uint64_t hash) { return { hash, { 0, hash } }; }
};

// One commit: the pages it changed
class Commit {
public:
    Commit(uint32_t pageSize, uint32_t pageCount, uint32_t databasePages);

    // Room for the content of the next page, pageCount times
    std::span<uint8_t> addPage(uint32_t number);
    // After all pages: it follows last, which then is this one
    void finish(LogPosition& last);

    size_t size() const { return m_pages.size(); }
    uint32_t pageSize() const { return m_pageSize; }
    uint32_t databasePages() const { return m_databasePages; }
    const LogPosition& previous() const { return m_previous; }
    const LogPosition& position() const { return m_position; }

    // Its pages take the place of those of the commits before
    using Pages = std::map<uint32_t, std::span<const uint8_t>>;
    void mergeInto(Pages&) const;

private:
    uint32_t m_pageSize;
    uint32_t m_databasePages;
    LogPosition m_previous;
    LogPosition m_position;
    std::vector<uint8_t> m_pages; // each with its number before the content
    size_t m_end { 0 };
};

using Commits = std::vector<std::shared_ptr<const Commit>>;

void appendBase(std::vector<uint8_t>& log, const LogBase&);
// Adds commits as records, one for all that follow each other
void appendRecords(std::vector<uint8_t>& log, const Commits&);

// A record within a log
struct LogRecord {
    uint32_t pageSize;
    uint32_t databasePages;
    std::vector<LogPosition> positions; // before the first commit, then after each of them
    std::span<const uint8_t> pages;

    // function(page number, content) for each page the database has afterwards, until it returns
    // false. false: it did
    bool forEachPage(const std::function<bool(uint32_t, std::span<const uint8_t>)>&) const;
};

// Where the next entry belongs in a log
size_t logEnd(std::span<const uint8_t> log);

// The commits of a log for the database file with this hash: gives apply the records to put on top of
// it, in order. nullopt: apply returned false
struct LogReplay {
    // The file, its position unknown to the log if that has no base of it
    LogBase base;
    LogPosition position; // the last commit
    size_t end { 0 }; // logEnd, 0 without a base: a new log starts
};
std::optional<LogReplay> replayLog(std::span<const uint8_t> log, uint64_t databaseHash, const std::function<bool(const LogRecord&)>& apply);

// What the host keeps of one database when its page is left
struct LeftCommits {
    std::string path;
    std::vector<uint8_t> log; // goes behind the last entry of the log on disk (logEnd)

    // The first of the waiting commits, as many as fit in maximumSize, with the files that may be on
    // disk at the next start (one, or two while one replaces the other). Returns how many
    size_t take(std::span<const LogBase>, const Commits&, size_t maximumSize);

    void appendTo(std::vector<uint8_t>& data) const;
    // Reads what appendTo wrote, up to the first broken entry
    static std::vector<LeftCommits> readAll(std::span<const uint8_t> data);
};

} // namespace BrowserLite
