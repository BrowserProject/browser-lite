// Tests of the format of the commit logs (engine/src/CommitLog.h), part of the native tests: after a
// replay the database always is as it was after one of its commits, whatever happened to the log and
// to what the host kept, and no commit that surely was on the disk is missing.
#include "CommitLog.h"

#include "native-tests.h"
#include <algorithm>
#include <map>

using namespace BrowserLite;

namespace {

using Bytes = std::vector<uint8_t>;

constexpr uint32_t pageSize = 512;

uint32_t randomNumber(uint32_t limit)
{
    static uint64_t state = 88172645463325252ull;
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;
    return state % limit;
}

uint64_t hashOf(const Bytes& data)
{
    StreamHash hash;
    hash.add(data);
    return hash.finish();
}

void add(Bytes& data, const Bytes& more)
{
    data.insert(data.end(), more.begin(), more.end());
}

// A database file and the commit it is at
struct Database {
    Bytes content;
    LogPosition position;

    LogBase base() const { return { hashOf(content), position }; }

    // Changes the first page and some others, grows or shrinks
    std::shared_ptr<const Commit> commit()
    {
        int before = content.size() / pageSize;
        int pages = std::clamp(before + static_cast<int>(randomNumber(5)) - 2, 1, 12);
        content.resize(pages * pageSize);
        std::vector<uint32_t> changed;
        for (int page = 1; page <= pages; ++page) {
            if (page == 1 || page > before || !randomNumber(3))
                changed.push_back(page);
        }
        auto commit = std::make_shared<Commit>(pageSize, changed.size(), pages);
        for (auto page : changed) {
            auto* target = content.data() + (page - 1) * pageSize;
            std::generate_n(target, pageSize, [] { return randomNumber(256); });
            std::copy_n(target, pageSize, commit->addPage(page).begin());
        }
        commit->finish(position);
        return commit;
    }

    // Its log on top of it. Returns the replay
    LogReplay replay(const Bytes& log)
    {
        auto result = *replayLog(log, hashOf(content), [&](const LogRecord& record) {
            content.resize(std::max<size_t>(content.size(), record.databasePages * pageSize));
            record.forEachPage([&](uint32_t page, std::span<const uint8_t> source) {
                std::ranges::copy(source, content.begin() + (page - 1) * pageSize);
                return true;
            });
            content.resize(record.databasePages * pageSize);
            return true;
        });
        position = result.position;
        return result;
    }
};

Bytes recordsOf(const Commits& commits)
{
    Bytes records;
    appendRecords(records, commits);
    return records;
}

Bytes baseOf(const Database& database)
{
    Bytes entry;
    appendBase(entry, database.base());
    return entry;
}

Bytes contentAfter(Database database, const Bytes& log)
{
    database.replay(log);
    return database.content;
}

// A database with its commits, each also as a record, and what it was after each of them
struct History {
    Database start;
    Commits commits;
    std::vector<Bytes> records;
    std::vector<Database> states;

    explicit History(size_t count)
    {
        start.content.resize(3 * pageSize, 7);
        start.position = LogBase::ofFile(hashOf(start.content)).position;
        states.push_back(start);
        for (size_t index = 0; index < count; ++index) {
            auto next = states.back();
            commits.push_back(next.commit());
            records.push_back(recordsOf({ commits.back() }));
            states.push_back(next);
        }
    }

    // Logs that start from the first state
    Bytes join(std::initializer_list<size_t> order) const
    {
        Bytes data = baseOf(start);
        for (auto index : order)
            add(data, records[index - 1]);
        return data;
    }

    Bytes join(size_t first, size_t last) const
    {
        Bytes data = baseOf(start);
        for (; first <= last; ++first)
            add(data, records[first - 1]);
        return data;
    }

    Commits range(size_t first, size_t last) const { return { commits.begin() + first - 1, commits.begin() + last }; }

    // Whether a replay on the first state ends in the state after commit number expected
    bool endsAt(const Bytes& data, size_t expected) const
    {
        auto database = start;
        database.replay(data);
        return isState(database, expected);
    }

    bool isState(const Database& database, size_t expected) const
    {
        return database.position == states[expected].position && database.content == states[expected].content;
    }
};

void replayTakesOnlyWhatFollows()
{
    History history(6);
    auto all = history.join(1, 6);
    size_t base = baseOf(history.start).size();
    report("log-whole", history.endsAt(all, 6) && logEnd(all) == all.size(), "not all commits are there");

    bool cut = true;
    size_t whole = 0;
    size_t end = base + history.records[0].size();
    for (size_t length = 0; length <= all.size(); ++length) {
        if (length == end && ++whole < 6)
            end += history.records[whole].size();
        // Every length near the ends of a record, some in between
        if (length % 97 && end - length > 40 && length > 40)
            continue;
        cut = cut && history.endsAt({ all.begin(), all.begin() + length }, whole);
    }
    report("log-cut", cut, "a log that was cut off does not end at its last whole commit");

    report("log-doubled", history.endsAt(history.join({ 1, 1, 2, 3, 3, 4, 5, 6, 6 }), 6)
        && history.endsAt(history.join({ 1, 2, 3, 4, 5, 6, 2, 3, 4 }), 6)
        && history.endsAt(history.join({ 1, 2, 3, 4, 2, 3, 4, 5, 6 }), 6), "commits that are there twice change the result");
    report("log-reordered", history.endsAt(history.join({ 1, 3, 2, 4, 5, 6 }), 6)
        && history.endsAt(history.join({ 6, 5, 4, 3, 2, 1 }), 6)
        && history.endsAt(history.join({ 3, 1, 5, 2, 6 }), 3), "commits in another order give another database");
    report("log-missing", history.endsAt(history.join({ 2, 3, 4, 5, 6 }), 0)
        && history.endsAt(history.join({ 1, 2, 4, 5, 6 }), 2)
        && history.endsAt(history.join({ 1, 2, 3, 4, 6 }), 4), "a commit behind a missing one was taken");

    bool broken = true;
    for (size_t offset = base; offset < all.size(); offset += 1 + randomNumber(60)) {
        size_t record = 0;
        for (size_t end = base; (end += history.records[record].size()) <= offset;)
            ++record;
        auto damaged = all;
        damaged[offset] ^= 1 << randomNumber(8);
        broken = broken && history.endsAt(damaged, record);
    }
    for (size_t offset = 0; offset < base; ++offset) {
        auto damaged = all;
        damaged[offset] ^= 1 << randomNumber(8);
        broken = broken && history.start.content == contentAfter(history.start, damaged);
    }
    report("log-broken", broken, "a commit with a wrong bit was taken, or one behind it");

    // Several commits in one record
    auto merged = baseOf(history.start);
    add(merged, recordsOf(history.range(1, 4)));
    bool smaller = merged.size() < history.join(1, 4).size();
    add(merged, recordsOf(history.range(5, 5)));
    add(merged, recordsOf(history.range(6, 6)));
    report("log-merged", smaller && history.endsAt(merged, 6), "commits in one record give another database");
    auto withGap = history.range(1, 3);
    withGap.push_back(history.commits[4]);
    withGap.push_back(history.commits[5]);
    auto gapLog = baseOf(history.start);
    add(gapLog, recordsOf(withGap));
    report("log-merged-gap", history.endsAt(gapLog, 3), "commits behind a missing one were merged");
    // The log had some of the commits already
    bool overlaps = true;
    for (size_t reached = 0; reached <= 6; ++reached) {
        auto log = history.join(1, reached);
        add(log, recordsOf(history.range(3, 6)));
        overlaps = overlaps && history.endsAt(log, reached < 2 ? reached : 6);
    }
    report("log-merged-overlap", overlaps, "a record does not go on top of each of its commits");

    // Two engines went on from the same file: their commits have the same numbers
    auto other = history.start;
    auto others = baseOf(other);
    for (int index = 0; index < 3; ++index)
        add(others, recordsOf({ other.commit() }));
    add(others, all);
    bool refused = contentAfter(history.start, others) == other.content;
    auto mixed = history.join(1, 3);
    add(mixed, recordsOf({ other.commit() }));
    report("log-other-commits", refused && history.endsAt(mixed, 3), "commits of another engine were taken");
}

// Commits go on while the database is written: the log learns the new file before that is there
void logOfReplacedDatabase()
{
    History history(6);
    bool whole = true;
    // The file holds the commits up to written, the log had those up to before then
    for (size_t written = 0; written <= 6; ++written) {
        for (size_t before = written; before <= 6; ++before) {
            for (bool merged : { false, true }) {
                auto log = baseOf(history.start);
                if (merged && before)
                    add(log, recordsOf(history.range(1, before)));
                else
                    log = history.join(1, before);
                add(log, baseOf(history.states[written]));
                if (before < 6)
                    add(log, recordsOf(history.range(before + 1, 6)));
                auto file = history.states[written];
                file.replay(log);
                whole = whole && history.endsAt(log, 6) && history.isState(file, 6);
            }
        }
    }
    report("log-replaced", whole, "commits are missing for the file before or the one after a full write");
}

void leftCommitsGoWhereTheyFollow()
{
    History history(9);
    std::vector<LogBase> bases { history.start.base(), history.states[4].base() };
    constexpr size_t enough = 1 << 20;
    LeftCommits kept { "/data/a.db", { } };
    bool four = kept.take(bases, history.range(5, 8), enough) == 4;

    // What the next start has with this log and the kept commits behind it
    auto startWith = [&](const Database& file, const Bytes& log, const LeftCommits& commits) {
        auto restored = log;
        restored.resize(logEnd(log));
        add(restored, commits.log);
        auto database = file;
        database.replay(restored);
        // Once more changes nothing: left again during the start
        auto again = file;
        add(restored, commits.log);
        again.replay(restored);
        return again.content == database.content && again.position == database.position ? database : Database { };
    };
    auto file = history.start;

    report("left-behind-log", four && history.isState(startWith(file, history.join(1, 4), kept), 8), "the commits behind those of the log are missing");
    report("left-also-in-log", history.isState(startWith(file, history.join(1, 6), kept), 8)
        && history.isState(startWith(file, history.join(1, 9), kept), 9), "commits that reached the log too were taken twice, or newer ones lost");
    auto mergedLog = history.join(1, 4);
    add(mergedLog, recordsOf(history.range(5, 7)));
    report("left-also-in-log-merged", history.isState(startWith(file, mergedLog, kept), 8), "commits that reached the log in one record hide those of the host");
    auto torn = history.join(1, 6);
    torn.resize(torn.size() - 100);
    report("left-behind-torn-log", history.isState(startWith(file, torn, kept), 8), "a commit that was cut off in the log hides those of the host");
    report("left-with-gap", history.isState(startWith(file, history.join(1, 3), kept), 3)
        && history.isState(startWith(file, { }, kept), 0), "commits behind a missing one were taken");

    auto written = history.states[4];
    auto laterLog = baseOf(written);
    add(laterLog, recordsOf(history.range(5, 6)));
    report("left-while-written", history.isState(startWith(written, history.join(1, 4), kept), 8)
        && history.isState(startWith(written, { }, kept), 8)
        && history.isState(startWith(written, laterLog, kept), 8), "the commits do not follow the database that was written meanwhile");
    report("left-for-other-file", startWith(history.states[6], { }, kept).content == history.states[6].content, "commits for another file were taken");

    // The next engine could not write them to the log, but had them and went on from there
    auto ahead = history.join(1, 4);
    add(ahead, recordsOf(history.range(9, 9)));
    report("left-before-later-commits", history.isState(startWith(file, ahead, kept), 9), "commits that go on from those of the host are missing");

    // The next engine could not restore them and went on without
    for (auto log : { history.join(1, 4), Bytes { } }) {
        auto other = log.empty() ? written : file;
        auto start = other;
        // It does not know the number of the last commit in the file
        if (log.empty()) {
            other.position = LogBase::ofFile(hashOf(other.content)).position;
            log = baseOf(other);
        } else
            other.replay(log);
        for (int index = 0; index < 2; ++index)
            add(log, recordsOf({ other.commit() }));
        report("left-for-other-commits", startWith(start, log, kept).content == other.content, "commits took the place of those of a later engine");
    }

    // Not all fit: the first of them
    bool first = true;
    size_t most = 0;
    for (size_t size = 0; size < 2 * kept.log.size(); size += 100) {
        LeftCommits some;
        size_t count = some.take({ &bases[1], 1 }, history.range(5, 8), size);
        first = first && (!count || some.log.size() <= size) && count >= most && history.isState(startWith(written, { }, some), 4 + count);
        most = count;
    }
    report("left-first", first && most == 4, "commits that do not fit are not the newest");

    Bytes data;
    kept.appendTo(data);
    LeftCommits { "/data/b.db", { 1, 2, 3 } }.appendTo(data);
    auto read = LeftCommits::readAll(data);
    bool same = read.size() == 2 && read[0].path == kept.path && read[0].log == kept.log
        && read[1].path == "/data/b.db" && read[1].log == Bytes { 1, 2, 3 };
    for (size_t length = 0; length < data.size(); length += 1 + randomNumber(50))
        same = same && LeftCommits::readAll({ data.data(), length }).size() <= 1;
    report("left-format", same, "what the host keeps is not read as it was written");
}

// Engines one after the other on one disk, whose writes fail and are cut off, with commits left at
// the host, like MemoryVFS.cpp uses them
void leavesNeverDamage()
{
    Bytes file;
    Bytes log;
    std::vector<LeftCommits> host;
    // Every state a database had, by its hash: how many there were before
    std::map<uint64_t, uint64_t> states { { hashOf(file), 0 } };
    uint64_t onDisk = 0;
    unsigned damaged = 0;
    unsigned incomplete = 0;
    // The newest commit at the host
    uint64_t atHost = 0;

    // The first length bytes of data arrive, a log at offset 0 begins anew
    auto writeLog = [&](size_t offset, const Bytes& data, size_t length) {
        if (!offset)
            log.clear();
        log.resize(std::max(log.size(), offset + length));
        std::copy_n(data.begin(), length, log.begin() + offset);
    };

    for (int engine = 0; engine < 5000; ++engine) {
        std::vector<LeftCommits> failed;
        for (auto& commits : host) {
            bool whole = randomNumber(8);
            writeLog(logEnd(log), commits.log, whole ? commits.log.size() : randomNumber(commits.log.size()));
            if (!whole)
                failed.push_back(commits);
        }
        if (failed.empty())
            onDisk = std::max(onDisk, atHost);
        atHost = 0;
        // Sometimes this start ends before the host forgets them
        bool endsEarly = !randomNumber(8);
        if (!endsEarly)
            host = failed;

        Database database { file, { } };
        auto replay = database.replay(log);
        auto base = replay.base;
        size_t end = replay.end;
        auto state = states.find(hashOf(database.content));
        if (state == states.end()) {
            ++damaged;
            break;
        }
        if (state->second < onDisk)
            ++incomplete;
        onDisk = std::max(onDisk, state->second);
        if (endsEarly)
            continue;

        Commits pending;
        uint64_t logged = 0;
        auto commit = [&] {
            pending.push_back(database.commit());
            states.emplace(hashOf(database.content), states.size());
        };
        auto pendingLog = [&] {
            Bytes data;
            if (!end)
                appendBase(data, base);
            appendRecords(data, pending);
            return data;
        };
        // Returns whether it arrived
        auto appendPending = [&] {
            if (pending.empty())
                return true;
            auto data = pendingLog();
            if (!randomNumber(3)) {
                writeLog(end, data, randomNumber(data.size()));
                return false;
            }
            writeLog(end, data, data.size());
            end += data.size();
            logged = pending.back()->position().number;
            pending.clear();
            onDisk = states[hashOf(database.content)];
            return true;
        };
        // The engine ends in the middle of a full write
        bool ended = false;
        for (auto steps = randomNumber(20); steps && !ended; --steps) {
            auto step = randomNumber(8);
            if (step < 4)
                commit();
            else if (step < 7)
                appendPending();
            else {
                auto snapshot = database;
                size_t snapshotEnd = end;
                for (auto count = randomNumber(4); count; --count) {
                    commit();
                    if (randomNumber(2))
                        appendPending();
                }
                bool newerInLog = logged > snapshot.position.number;
                if (newerInLog) {
                    auto entry = baseOf(snapshot);
                    if (!randomNumber(6)) {
                        writeLog(end, entry, randomNumber(entry.size()));
                        continue;
                    }
                    writeLog(end, entry, entry.size());
                    end += entry.size();
                }
                if (!randomNumber(6))
                    continue;
                file = snapshot.content;
                base = snapshot.base();
                onDisk = std::max(onDisk, states[hashOf(file)]);
                std::erase_if(pending, [&](auto& commit) { return commit->position().number <= snapshot.position.number; });
                if (!newerInLog)
                    end = 0;
                ended = !randomNumber(6);
                if (ended || !randomNumber(6))
                    continue;
                if (newerInLog) {
                    auto shorter = baseOf(snapshot);
                    add(shorter, { log.begin() + snapshotEnd, log.begin() + end });
                    log = shorter;
                    end = log.size();
                } else
                    log.clear();
            }
        }

        // The page is left: the host gets the first of the waiting commits, the engine goes on until
        // it ends in the middle of a write. What an engine before left there goes behind them
        if (!pending.empty() && randomNumber(4)) {
            LeftCommits left { "/data/a.db", { } };
            if (size_t count = left.take({ &base, 1 }, pending, randomNumber(3) ? 1 << 20 : randomNumber(20000))) {
                if (count == pending.size())
                    atHost = states[hashOf(database.content)];
                host = { left };
                host.insert(host.end(), failed.begin(), failed.end());
            }
        }
        for (auto count = randomNumber(3); count; --count)
            commit();
        if (!pending.empty() && randomNumber(4)) {
            auto data = pendingLog();
            writeLog(end, data, randomNumber(data.size() + 1));
        }
    }
    report("leaves-whole", !damaged, "a start found a database that never was");
    report("leaves-complete", !incomplete, "a commit that was on the disk is missing");
}

} // namespace

void commitLogTests()
{
    replayTakesOnlyWhatFollows();
    logOfReplacedDatabase();
    leftCommitsGoWhereTheyFollow();
    leavesNeverDamage();
}
