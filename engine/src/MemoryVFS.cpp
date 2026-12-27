// SQLite databases under /data in WASM memory.
//
// SQLite writes every WAL page separately, with a seek before: loading CNN
// caused about 7000 file accesses just for the cookie database. /data is in
// the OPFS, every access is a detour through the WasmFS worker.
//
// So database, -journal and -wal live here in memory (in blocks, Content), as
// does the shared memory (shm) for WAL mode. Only the database goes to disk,
// as a whole and with all committed pages from the WAL like after a checkpoint
// (flushFamily), through a copy and a rename (FileReplacement in Storage.h).
// Replacing database and WAL separately would not be atomic: if it breaks off
// in between, SQLite replays an old WAL into a new database.
//
// Writing happens when no write transaction is running:
// - shortly after a change (flushDelay, a big database less often), on the
//   storage thread (storageQueue), never on the engine thread,
// - when the host asks for it (bl_storage_flush), also on the storage thread,
// - when the last connection to a database closes. Afterwards everything is
//   read from disk again, so it is right even when WebKit deletes the files
//   itself (e.g. indexedDB.deleteDatabase).
// A full write takes a copy of the database under its lock (copy on write,
// Content::share) and writes it without the lock, in pieces of 1 MB.
//
// Until then a commit is in the commit log of its database (LogState, CommitLog.h),
// which a thread of its own writes (logQueue), and what is not on disk yet when
// the page is left goes to the host (keepUnsavedCommits).
//
// Lock order: the I/O lock of a database (ioMutex), that of its log (logMutex),
// its lock, logStateMutex. File accesses never under the last two.

#include "config.h"
#include "MemoryVFS.h"

#include "CommitLog.h"
#include "Engine.h"
#include "EngineConfig.h"
#include "HostWait.h"
#include "Storage.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <new>
#include <optional>
#include <sqlite3.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <unordered_map>
#include <unordered_set>
#include <vector>
#include <wtf/FileSystem.h>
#include <wtf/MonotonicTime.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/WorkQueue.h>
#include <wtf/text/WTFString.h>

namespace BrowserLite {

namespace {

constexpr char rootPrefix[] = "/data/";

// Biggest file in memory (BL_DATABASE_MAX_MB, default 512 MB). The VFS does
// not open bigger ones instead of loading them: WASM memory has at most 4 GB
// for everything. IndexedDB has a smaller limit per origin only for writing
// (Storage.cpp), this one applies when opening too and for all others.
uint64_t maximumFileSize()
{
    return engineConfig().databaseMaxMB << 20;
}

// Content of a file in blocks of fixed size. Growing copies nothing (a
// std::vector needs old and new space for that, with doubling up to three
// times the file), and when memory is missing SQLite gets SQLITE_FULL instead
// of the engine crashing. share() gives a copy that shares the blocks: a block
// that more than one content holds is copied before it is written (copy on
// write), so a full write (flushFamily) works on a copy without the lock of the
// database and costs memory only for the blocks changed meanwhile.
class Content {
public:
    Content() = default;
    Content(Content&& other)
        : m_blocks(std::exchange(other.m_blocks, { }))
        , m_size(std::exchange(other.m_size, 0))
    {
    }
    Content& operator=(Content&& other)
    {
        resize(0);
        m_blocks = std::exchange(other.m_blocks, { });
        m_size = std::exchange(other.m_size, 0);
        return *this;
    }
    ~Content() { resize(0); }

    uint64_t size() const { return m_size; }

    // Under the lock of the database, like every change of this content
    Content share() const
    {
        Content copy;
        copy.m_blocks = m_blocks;
        copy.m_size = m_size;
        for (auto* block : m_blocks)
            block->references.fetch_add(1, std::memory_order_relaxed);
        return copy;
    }

    // false: too big or no memory, then everything stays as it was
    bool resize(uint64_t size)
    {
        if (size > maximumFileSize())
            return false;
        size_t count = (size + blockSize - 1) / blockSize;
        size_t before = m_blocks.size();
        while (m_blocks.size() < count) {
            auto* block = Block::create(nullptr);
            if (!block) {
                while (m_blocks.size() > before) {
                    Block::release(m_blocks.back());
                    m_blocks.pop_back();
                }
                return false;
            }
            m_blocks.push_back(block);
        }
        // Behind the end there are always zeros: if the file grows again,
        // SQLite reads nothing old there
        if (size < m_size && size % blockSize && !own(count - 1))
            return false;
        while (m_blocks.size() > count) {
            Block::release(m_blocks.back());
            m_blocks.pop_back();
        }
        if (size < m_size && size % blockSize)
            memset(m_blocks.back()->data + size % blockSize, 0, blockSize - size % blockSize);
        m_size = size;
        return true;
    }

    bool write(const uint8_t* data, size_t length, uint64_t offset)
    {
        if (offset + length > m_size && !resize(offset + length))
            return false;
        // All blocks first: on a missing block nothing is written
        for (uint64_t index = offset / blockSize; length && index <= (offset + length - 1) / blockSize; ++index) {
            if (!own(index))
                return false;
        }
        while (length) {
            size_t start = offset % blockSize;
            size_t part = std::min<uint64_t>(length, blockSize - start);
            memcpy(m_blocks[offset / blockSize]->data + start, data, part);
            data += part;
            offset += part;
            length -= part;
        }
        return true;
    }

    // Reads at most up to the end, returns the length read
    size_t read(uint8_t* data, size_t length, uint64_t offset) const
    {
        if (offset >= m_size)
            return 0;
        length = std::min<uint64_t>(length, m_size - offset);
        forEach(offset, length, [&](const uint8_t* block, size_t part) {
            memcpy(data, block, part);
            data += part;
        });
        return length;
    }

    // The pieces of [offset, offset + length) in order (within size()). They
    // start and end at multiples of 8 if offset and length do
    template<typename Function>
    void forEach(uint64_t offset, uint64_t length, Function&& function) const
    {
        while (length) {
            size_t start = offset % blockSize;
            size_t part = std::min<uint64_t>(length, blockSize - start);
            function(static_cast<const uint8_t*>(m_blocks[offset / blockSize]->data) + start, part);
            offset += part;
            length -= part;
        }
    }

private:
    static constexpr size_t blockSize = 64 << 10;

    struct Block {
        std::atomic<uint32_t> references { 1 };
        uint8_t data[blockSize];

        // Zeros, or a copy of from. nullptr: no memory
        static Block* create(const Block* from)
        {
            void* memory = from ? malloc(sizeof(Block)) : calloc(1, sizeof(Block));
            if (!memory)
                return nullptr;
            auto* block = new (memory) Block;
            if (from)
                memcpy(block->data, from->data, blockSize);
            return block;
        }

        // The last release frees it. Acquire and release: the reads of a
        // shared copy are done before its former sharer writes in place
        static void release(Block* block)
        {
            if (block->references.fetch_sub(1, std::memory_order_acq_rel) != 1)
                return;
            block->~Block();
            free(block);
        }
    };

    // The block at index belongs to this content alone. false: no memory
    bool own(size_t index)
    {
        auto* block = m_blocks[index];
        if (block->references.load(std::memory_order_acquire) == 1)
            return true;
        auto* copy = Block::create(block);
        if (!copy)
            return false;
        Block::release(block);
        m_blocks[index] = copy;
        return true;
    }

    std::vector<Block*> m_blocks;
    uint64_t m_size { 0 };
};

// Committed frames of a WAL (committedFrames)
struct WalFrames {
    uint32_t pageSize { 0 };
    uint32_t count { 0 }; // frames up to the last commit
    uint32_t databasePages { 0 }; // pages of the database after this commit
    // To go on from there (commit log): salt of the WAL and the chained checksum after frame count
    uint8_t salt[8] { };
    uint32_t sum[2] { 0, 0 };
};

struct Node {
    std::string path;
    Content content;
    bool loaded { false }; // content (or "does not exist") is known
    bool exists { false };
};

// The commit log of a database, under logStateMutex. The page main thread takes the waiting commits
// when the page is left: nobody holds that lock for longer than it takes to change these values
struct LogState {
    // Longer than this and longer than its database it does not wait for the next full write any more
    static constexpr size_t minimumFlushSize = 64 << 20;
    // How much more fits into it until that is done: in Firefox it takes seconds
    static constexpr size_t maximumGrowth = 192 << 20;

    LogBase base; // the database file on disk
    std::optional<LogBase> nextBase; // the one that replaces it right now (flushFamily)
    size_t end { 0 }; // where the next entry belongs in the log on disk, 0: it starts anew
    uint64_t lastLogged { 0 }; // number of the last commit in the log
    size_t flushSize { minimumFlushSize }; // from this end on the next full write is due at once
    // Then the commits wait for the full write, which has them too
    bool isFull() const { return end > maximumGrowth && end - maximumGrowth > flushSize; }
    std::optional<MonotonicTime> nextTry; // the last append failed, not before then again
    // Not on disk yet, in order, the size of their pages and those pages, each as the last one left it
    Commits waiting;
    size_t waitingSize { 0 };
    Commit::Pages waitingPages;
    MonotonicTime waitingSince; // no waiting commit is older

    void addWaiting(std::shared_ptr<const Commit>&& commit)
    {
        if (waiting.empty())
            waitingSince = MonotonicTime::now();
        waitingSize += commit->size();
        commit->mergeInto(waitingPages);
        waiting.push_back(WTF::move(commit));
    }

    // The first waiting commits, at most maximumSize but at least one
    Commits firstWaiting(size_t maximumSize) const
    {
        size_t size = 0;
        auto end = std::ranges::find_if(waiting, [&](auto& commit) {
            size += commit->size();
            return size > maximumSize && commit != waiting.front();
        });
        return { waiting.begin(), end };
    }

    // The commits up to this one are on disk, the others count as waiting since then: commits of a
    // page that had to wait come in a burst afterwards. Returns them, to be freed without the lock
    Commits removeWaiting(uint64_t last, MonotonicTime since)
    {
        auto end = std::ranges::find_if(waiting, [&](auto& commit) { return commit->position().number > last; });
        Commits removed(std::make_move_iterator(waiting.begin()), std::make_move_iterator(end));
        Commits left(std::make_move_iterator(end), std::make_move_iterator(waiting.end()));
        waiting.clear();
        waitingPages.clear();
        waitingSize = 0;
        for (auto& commit : left)
            addWaiting(WTF::move(commit));
        waitingSince = since;
        return removed;
    }

    bool isWaiting(uint64_t commit) const { return !waiting.empty() && waiting.front()->position().number <= commit; }
    // What the log and the host need for the waiting commits, which make one record
    size_t mergedSize() const { return waiting.empty() ? 0 : waitingPages.size() * waiting.front()->pageSize(); }
};

struct Family {
    std::string name; // path of the database
    std::mutex mutex;
    // The file accesses to the database one after the other, and those to its log
    std::mutex ioMutex;
    std::mutex logMutex;
    int logFile { -1 }; // the log while it is open (writeLog), under logMutex
    std::vector<std::unique_ptr<Node>> nodes; // database, -journal, -wal
    int openCount { 0 };
    bool dirty { false }; // changed since the last full write began
    bool writing { false }; // a full write is under way (flushFamily)
    // Do not rewrite a big database completely all the time (flushFamily)
    MonotonicTime nextWrite;
    // The last commit and the committed WAL frames up to it
    LogPosition lastCommit;
    WalFrames loggedFrames;
    LogState log;
    bool commitsLeftOut { false }; // more than maximumWaitingSize waited

    // Locks on the database (rollback journal)
    int sharedCount { 0 };
    bool reserved { false };
    bool pending { false };
    bool exclusive { false };
    // Shared memory for the WAL index
    std::vector<uint8_t*> shmRegions;
    int shmRefs { 0 };
    uint16_t shmShared[SQLITE_SHM_NLOCK] { };
    bool shmExclusive[SQLITE_SHM_NLOCK] { };

    Node* find(const std::string& path)
    {
        for (auto& node : nodes) {
            if (node->path == path)
                return node.get();
        }
        return nullptr;
    }

    Node& findOrCreate(const std::string& path)
    {
        if (auto* node = find(path))
            return *node;
        nodes.push_back(std::make_unique<Node>());
        nodes.back()->path = path;
        return *nodes.back();
    }

    bool writeLocked() const
    {
        if (reserved || pending || exclusive)
            return true;
        for (bool locked : shmExclusive) {
            if (locked)
                return true;
        }
        return false;
    }
};

struct MemoryFile {
    sqlite3_file base;
    Family* family;
    Node* node;
    int lockLevel;
    uint16_t shmSharedMask;
    uint16_t shmExclusiveMask;
    bool shmMapped;
};

sqlite3_vfs* baseVFS;
sqlite3_vfs memoryVFS;
std::mutex registryMutex;
std::unordered_map<std::string, std::shared_ptr<Family>>* families;
// For the LogState of all databases. databasesWithLog: those that were read from disk
std::mutex logStateMutex;
std::condition_variable logStateChanged; // waiting, nextTry, leaving, openingLog or leftCommits
std::map<std::string, std::shared_ptr<Family>>* databasesWithLog;
// What the host kept at the last leave: waits for the log thread (restoreCommits), or could not be
// written. Under logStateMutex
std::vector<LeftCommits>* leftCommits;
std::vector<LeftCommits>* notRestored;
// The page is left: nobody waits for the disk any more
bool leaving;
bool openingLog; // writeLog
// The host has commits for the next start: from then on no database file may be replaced by one that
// it does not know as their base
bool commitsKept;
// Databases that memoryAccess found missing, until they are opened: a page that stores its first
// value and is left right then has no time for the disk (keepUnsavedCommits). Only this engine
// makes files here, and only for an open database: forgottenFamilies tells whether one was dropped
// since the look at the disk. Both under registryMutex
std::unordered_set<std::string>* missingDatabases;
unsigned forgottenFamilies;

bool inMemoryDomain(const char* path)
{
    return path && !strncmp(path, rootPrefix, sizeof(rootPrefix) - 1);
}

bool endsWith(const std::string& text, const char* suffix)
{
    size_t length = strlen(suffix);
    return text.size() > length && !text.compare(text.size() - length, length, suffix);
}

// "x-journal" and "x-wal" belong to the database "x"
std::string familyName(const std::string& path)
{
    if (endsWith(path, "-journal"))
        return path.substr(0, path.size() - 8);
    if (endsWith(path, "-wal"))
        return path.substr(0, path.size() - 4);
    return path;
}

std::shared_ptr<Family> findFamily(const std::string& name)
{
    std::lock_guard registryLock(registryMutex);
    auto it = families->find(name);
    return it == families->end() ? nullptr : it->second;
}

// ---------------------------------------------------------------- Writing

// WAL format: https://www.sqlite.org/fileformat2.html#walformat
constexpr uint64_t walHeaderSize = 32;
constexpr uint64_t walFrameHeaderSize = 24;

uint32_t get32(const uint8_t* data)
{
    return static_cast<uint32_t>(data[0]) << 24 | data[1] << 16 | data[2] << 8 | data[3];
}

// walChecksumBytes in wal.c, length is a multiple of 8
void walChecksum(bool bigEndian, const uint8_t* data, size_t length, uint32_t sum[2])
{
    for (size_t i = 0; i < length; i += 8) {
        uint32_t first;
        uint32_t second;
        memcpy(&first, data + i, 4);
        memcpy(&second, data + i + 4, 4);
        if (bigEndian) {
            first = __builtin_bswap32(first);
            second = __builtin_bswap32(second);
        }
        sum[0] += first + sum[1];
        sum[1] += second + sum[0];
    }
}

// Like the recovery in SQLite (walIndexRecover in wal.c): frames with the salt
// from the header and a chained checksum are valid, everything up to the last
// frame with a commit is committed. With from (an earlier result for the same
// WAL) only the frames after it are checked.
WalFrames committedFrames(const Content& wal, const WalFrames& from = { })
{
    uint8_t header[walHeaderSize];
    if (wal.read(header, sizeof(header), 0) < sizeof(header))
        return { };
    uint32_t magic = get32(header);
    uint32_t pageSize = get32(header + 8);
    if ((magic & ~1u) != 0x377f0682 || get32(header + 4) != 3007000 || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)))
        return { };
    bool bigEndian = magic & 1;
    WalFrames result { pageSize };
    memcpy(result.salt, header + 16, sizeof(result.salt));
    uint32_t sum[2] = { 0, 0 };
    uint64_t index = 0;
    if (from.count && from.pageSize == pageSize && !memcmp(from.salt, result.salt, sizeof(result.salt))) {
        result = from;
        index = from.count;
        memcpy(sum, from.sum, sizeof(sum));
    } else {
        walChecksum(bigEndian, header, 24, sum);
        if (sum[0] != get32(header + 24) || sum[1] != get32(header + 28))
            return { };
        memcpy(result.sum, sum, sizeof(sum));
    }

    uint64_t frameSize = walFrameHeaderSize + pageSize;
    for (; walHeaderSize + (index + 1) * frameSize <= wal.size(); ++index) {
        uint64_t offset = walHeaderSize + index * frameSize;
        uint8_t frame[walFrameHeaderSize];
        wal.read(frame, sizeof(frame), offset);
        if (memcmp(frame + 8, header + 16, 8) || !get32(frame))
            break;
        walChecksum(bigEndian, frame, 8, sum);
        wal.forEach(offset + walFrameHeaderSize, pageSize, [&](const uint8_t* data, size_t length) {
            walChecksum(bigEndian, data, length, sum);
        });
        if (sum[0] != get32(frame + 16) || sum[1] != get32(frame + 20))
            break;
        if (uint32_t pages = get32(frame + 4)) {
            result.count = index + 1;
            result.databasePages = pages;
            memcpy(result.sum, sum, sizeof(sum));
        }
    }
    return result;
}

uint64_t contentHash(const Content& content)
{
    StreamHash hash;
    content.forEach(0, content.size(), [&](const uint8_t* data, size_t length) {
        hash.add({ data, length });
    });
    return hash.finish();
}

// The pieces of the database as SQLite would have it after a full checkpoint,
// in order: every page in its latest committed version from the WAL, otherwise
// from the file (zeros behind its end). size: frames.databasePages pages, or
// the file without a committed WAL
template<typename Function>
void forEachCheckpointPiece(const Content& database, const Content* wal, const WalFrames& frames, uint64_t size, Function&& function)
{
    if (!frames.count) {
        database.forEach(0, size, function);
        return;
    }
    // Frame of the latest version of each page, 0: none
    std::vector<uint32_t> latest(frames.databasePages);
    uint64_t frameSize = walFrameHeaderSize + frames.pageSize;
    for (uint32_t index = 0; index < frames.count; ++index) {
        uint8_t header[walFrameHeaderSize];
        wal->read(header, sizeof(header), walHeaderSize + index * frameSize);
        uint32_t page = get32(header);
        if (page && page <= frames.databasePages)
            latest[page - 1] = index + 1;
    }
    std::vector<uint8_t> zeros(frames.pageSize);
    for (uint32_t page = 0; page < frames.databasePages; ++page) {
        if (latest[page]) {
            wal->forEach(walHeaderSize + (latest[page] - 1) * frameSize + walFrameHeaderSize, frames.pageSize, function);
            continue;
        }
        uint64_t start = static_cast<uint64_t>(page) * frames.pageSize;
        uint64_t available = start < database.size() ? std::min<uint64_t>(frames.pageSize, database.size() - start) : 0;
        database.forEach(start, available, function);
        if (available < frames.pageSize)
            function(static_cast<const uint8_t*>(zeros.data()), frames.pageSize - available);
    }
}

// Every write to the OPFS is a round trip to its worker (in Chrome's incognito
// an IPC to the browser process): the file goes out in pieces this big, not page
// by page (a WAL of 1000 frames of a 24 KB cookie database took 1000 writes)
constexpr size_t writePieceSize = 1 << 20;

// All threads share that worker, and to open a log takes several turns of it, a commit waits for that:
// after each piece it may go first, for as long as the piece took
void writePiece(FileReplacement& file, std::span<const uint8_t> piece, uint64_t offset)
{
    auto start = MonotonicTime::now();
    file.write(piece, offset);
    auto duration = MonotonicTime::now() - start;
    std::unique_lock lock(logStateMutex);
    logStateChanged.wait_for(lock, std::chrono::duration<double>(duration.seconds()), [] { return leaving || !openingLog; });
}

// Writes the database after a full checkpoint (forEachCheckpointPiece) into the
// new file, returns the hash of what it wrote (StreamHash)
uint64_t writeDatabase(FileReplacement& file, const Content& database, const Content* wal)
{
    auto frames = wal ? committedFrames(*wal) : WalFrames { };
    uint64_t size = frames.count ? static_cast<uint64_t>(frames.databasePages) * frames.pageSize : database.size();
    StreamHash hash;
    std::vector<uint8_t> piece;
    piece.reserve(std::min<uint64_t>(size, writePieceSize));
    uint64_t offset = 0;
    auto nextPiece = [&] {
        writePiece(file, piece, offset);
        offset += piece.size();
        piece.clear();
    };
    forEachCheckpointPiece(database, wal, frames, size, [&](const uint8_t* data, size_t length) {
        hash.add({ data, length });
        while (length) {
            size_t part = std::min(length, writePieceSize - piece.size());
            piece.insert(piece.end(), data, data + part);
            data += part;
            length -= part;
            if (piece.size() == writePieceSize)
                nextPiece();
        }
    });
    if (!piece.empty())
        nextPiece();
    return hash.finish();
}

// ---------------------------------------------------------------- Commit log

// The whole database goes to disk only some time after a change (flushDelay): a tab closed or
// reloaded meanwhile lost the change. So a thread of its own appends the new WAL frames of every
// commit to the log of the database right away, also while the database or another one is written;
// opening the database applies them. The log is hidden (.<name>-bllog, not part of a synced profile)
// and belongs to one database file: it does not apply when that was replaced or deleted without it.
//
// A log stays open from its first commit until its database is closed or replaces it: to open and
// close it takes 50 ms in Firefox, seconds while its disk is busy, a write less than one. What an open
// log holds is there for the next page however this one ends, but nobody can replace or delete it.
//
// A thread that commits runs at most this far ahead of the disk (the pages of the waiting commits,
// each once, and the time since the first of them), then it waits until its commit is there: a page
// closed without an event loses no more. The engine thread, which commits cookies, never waits for
// the time, that would stop its pages.
constexpr size_t maximumAhead = 4 << 20;
constexpr Seconds maximumLead = 50_ms;
constexpr char logSuffix[] = "-bllog";

// A longer row of commits goes to the log in several writes, those of the other databases between them
constexpr size_t maximumAppendSize = 1 << 20;

// A log with commits that are newer than its database keeps the older ones too up to this size: to
// shorten it means to close and to replace it, meanwhile no commit gets in
constexpr size_t maximumOldLogSize = 1 << 20;

// After a failed append
constexpr Seconds logRetryDelay = 500_ms;

// More than this only waits while the disk fails. Later commits are in no log then and wait for the
// next full write
constexpr size_t maximumWaitingSize = 32 << 20;

std::string logPath(const std::string& database)
{
    auto slash = database.rfind('/') + 1;
    return database.substr(0, slash) + '.' + database.substr(slash) + logSuffix;
}

// Under the lock of the family: the next commit does not follow the ones before, so no replay takes
// it on top of them. After changes that are in no commit, until the next full write
void leaveGapInLog(Family& family)
{
    ++family.lastCommit.number;
}

// Under the lock of the family, when it was read from disk
void startLog(const std::shared_ptr<Family>& family, const LogReplay& replay)
{
    family->lastCommit = replay.position;
    std::lock_guard lock(logStateMutex);
    family->log.base = replay.base;
    family->log.end = replay.end;
    family->log.lastLogged = replay.position.number;
    (*databasesWithLog)[family->name] = family;
}

// Under the lock of the family, when a connection ends its write transaction (releases the WAL
// write lock): the frames committed since the last time become a commit for the log. Its number, 0:
// nothing for the log
uint64_t captureCommit(Family& family)
{
    Node* wal = nullptr;
    for (auto& node : family.nodes) {
        if (endsWith(node->path, "-wal") && node->exists)
            wal = node.get();
    }
    if (!wal)
        return 0;
    auto frames = committedFrames(wal->content, family.loggedFrames);
    bool sameWal = family.loggedFrames.count && frames.pageSize == family.loggedFrames.pageSize
        && !memcmp(frames.salt, family.loggedFrames.salt, sizeof(frames.salt));
    uint32_t first = sameWal ? family.loggedFrames.count : 0;
    if (frames.count <= first)
        return 0;
    family.loggedFrames = frames;
    uint64_t frameSize = walFrameHeaderSize + frames.pageSize;
    uint32_t count = frames.count - first;
    size_t waitingSize;
    {
        std::lock_guard lock(logStateMutex);
        waitingSize = family.log.waitingSize;
    }
    if (waitingSize > maximumWaitingSize) {
        if (!std::exchange(family.commitsLeftOut, true))
            log("Storage: %zu MB of commits wait for the log of %s, later ones wait for a full write", waitingSize >> 20, family.name.c_str());
        leaveGapInLog(family);
        return 0;
    }
    auto commit = std::make_shared<Commit>(frames.pageSize, count, frames.databasePages);
    for (uint32_t index = first; index < frames.count; ++index) {
        uint64_t frame = walHeaderSize + index * frameSize;
        uint8_t header[walFrameHeaderSize];
        wal->content.read(header, sizeof(header), frame);
        auto page = commit->addPage(get32(header));
        wal->content.read(page.data(), page.size(), frame + walFrameHeaderSize);
    }
    commit->finish(family.lastCommit);
    std::lock_guard lock(logStateMutex);
    family.log.addWaiting(WTF::move(commit));
    return family.lastCommit.number;
}

// Opens the log of a database, which begins anew at offset 0. -1: see errno
int openLog(const std::string& database, size_t offset)
{
    return open(logPath(database).c_str(), O_WRONLY | O_CREAT | (offset ? 0 : O_TRUNC), 0644);
}

// false: not all, see errno
bool writeAt(int file, std::span<const uint8_t> data, size_t offset)
{
    errno = 0;
    while (!data.empty()) {
        ssize_t result = pwrite(file, data.data(), data.size(), offset);
        if (result < 0 && errno == EINTR)
            continue;
        if (result <= 0)
            return false;
        data = data.subspan(result);
        offset += result;
    }
    return true;
}

// With the lock of the log. Before anything else happens to its file
void closeLog(Family& family)
{
    if (family.logFile >= 0)
        close(std::exchange(family.logFile, -1));
}

// With the lock of the log: writes data at offset, at 0 the log begins anew. false: not all, see errno
bool writeLog(Family& family, std::span<const uint8_t> data, size_t offset)
{
    bool written;
    if (family.logFile < 0) {
        auto setOpening = [](bool value) {
            {
                std::lock_guard lock(logStateMutex);
                openingLog = value;
            }
            logStateChanged.notify_all();
        };
        setOpening(true);
        family.logFile = openLog(family.name, offset);
        setOpening(false);
        written = family.logFile >= 0;
    } else
        written = offset || !ftruncate(family.logFile, 0);
    if (written && writeAt(family.logFile, data, offset))
        return true;
    int error = errno;
    closeLog(family);
    errno = error;
    return false;
}

void flushLongLogs();

enum class Append : uint8_t { Scheduled, Now };

// With the lock of the log: appends the first waiting commits in one write. If that fails they go on
// waiting, a later append writes them to the same place. Scheduled: not right after a failure, nor into
// a log that is full. true: more wait and can go on at once
bool appendLog(Family& family, Append mode)
{
    Commits commits;
    std::vector<uint8_t> data;
    size_t end;
    bool failing;
    bool full;
    auto now = MonotonicTime::now();
    auto since = now; // no commit that this append leaves waiting is older
    {
        std::lock_guard lock(logStateMutex);
        failing = family.log.nextTry.has_value();
        if (failing && mode == Append::Scheduled && now < *family.log.nextTry)
            return false;
        full = family.log.isFull() && mode == Append::Scheduled;
        commits = family.log.firstWaiting(maximumAppendSize);
        if (commits.size() < family.log.waiting.size())
            since = family.log.waitingSince;
        end = family.log.end;
        if (!end)
            appendBase(data, family.log.base);
    }
    if (commits.empty())
        return false;
    if (full) {
        flushLongLogs();
        return false;
    }
    appendRecords(data, commits);
    bool written = writeLog(family, data, end);
    if (!written && !failing)
        log("Storage: cannot write the commit log of %s (error %d)", family.name.c_str(), errno);
    uint64_t last = commits.back()->position().number;
    bool more;
    bool tooLong;
    Commits removed;
    {
        // Only now: the page may be left meanwhile (keepUnsavedCommits)
        std::lock_guard lock(logStateMutex);
        if (written) {
            family.log.end = end + data.size();
            family.log.lastLogged = last;
            family.log.nextTry = std::nullopt;
            removed = family.log.removeWaiting(last, since);
        } else
            family.log.nextTry = MonotonicTime::now() + logRetryDelay;
        more = written && !family.log.waiting.empty();
        tooLong = family.log.end > family.log.flushSize;
    }
    logStateChanged.notify_all();
    if (tooLong)
        flushLongLogs();
    return more;
}

// What a full write puts on disk, taken under the lock of the family: the database (if it
// exists) and its WAL share their blocks with the open database (Content::share), the last commit
// in it and how much of the log is not newer
struct Snapshot {
    bool exists { false };
    Content database;
    std::optional<Content> wal;
    LogPosition lastCommit;
    size_t logEnd { 0 };
    bool logTooLong { false };
};

Snapshot takeSnapshot(Family& family)
{
    Snapshot snapshot;
    for (auto& node : family.nodes) {
        if (node->path == family.name && node->exists) {
            snapshot.exists = true;
            snapshot.database = node->content.share();
        } else if (endsWith(node->path, "-wal") && node->exists)
            snapshot.wal = node->content.share();
    }
    snapshot.lastCommit = family.lastCommit;
    std::lock_guard lock(logStateMutex);
    snapshot.logEnd = family.log.end;
    snapshot.logTooLong = family.log.end > family.log.flushSize;
    return snapshot;
}

// With the I/O lock of the family, once the database on disk is base: the log keeps only what it has
// from start on, where the newer commits are. In one step, so they are on disk all the time. The log
// goes on while most of that is copied
void shortenLog(Family& family, const LogBase& base, size_t start)
{
    auto path = logPath(family.name);
    int log = open(path.c_str(), O_RDONLY);
    if (log < 0)
        return;
    FileReplacement file;
    std::vector<uint8_t> piece;
    appendBase(piece, base);
    file.write(piece, 0);
    size_t size = piece.size();
    auto left = [&] {
        std::lock_guard lock(logStateMutex);
        return family.log.end - start;
    };
    // false: the log cannot be read
    auto copy = [&](size_t length) {
        while (length) {
            piece.resize(std::min(length, writePieceSize));
            if (pread(log, piece.data(), piece.size(), start) != static_cast<ssize_t>(piece.size()))
                return false;
            file.write(piece, size);
            size += piece.size();
            start += piece.size();
            length -= piece.size();
        }
        return true;
    };
    bool copied = true;
    // A page that writes as fast as this copies ends it too
    for (int round = 0; copied && round < 8 && left() > writePieceSize; ++round)
        copied = copy(left());
    std::lock_guard logLock(family.logMutex);
    copied = copied && copy(left());
    close(log);
    closeLog(family);
    if (!copied || !file.commit(path.c_str()))
        return;
    std::lock_guard lock(logStateMutex);
    family.log.end = size;
}

// With the I/O lock of the family: the copy (none if the database was deleted) replaces the database in
// one step. Whatever is on disk before and after that has a log with all commits that reached the
// disk: the log goes on while the copy is written, and learns the new file before that is there.
// false: not written
bool replaceDatabase(Family& family, const Snapshot& snapshot)
{
    std::optional<FileReplacement> file;
    LogBase base { contentHash({ }), snapshot.lastCommit };
    if (snapshot.exists) {
        file.emplace();
        base.hash = writeDatabase(*file, snapshot.database, snapshot.wal ? &*snapshot.wal : nullptr);
        if (!file->ok())
            return false;
    }
    std::unique_lock logLock(family.logMutex);
    size_t logEnd;
    bool newerInLog;
    {
        std::lock_guard lock(logStateMutex);
        if (commitsKept)
            return false;
        logEnd = family.log.end;
        newerInLog = family.log.lastLogged > snapshot.lastCommit.number;
        family.log.nextBase = base;
    }
    bool written = true;
    if (newerInLog) {
        std::vector<uint8_t> entry;
        appendBase(entry, base);
        written = writeLog(family, entry, logEnd);
        logEnd += entry.size();
    }
    if (written)
        written = file ? file->commit(family.name.c_str()) : !unlink(family.name.c_str()) || errno == ENOENT;
    Commits removed;
    {
        std::lock_guard lock(logStateMutex);
        family.log.nextBase = std::nullopt;
        if (!written)
            return false;
        family.log.base = base;
        family.log.end = newerInLog ? logEnd : 0;
        family.log.nextTry = std::nullopt; // the disk works again
        removed = family.log.removeWaiting(snapshot.lastCommit.number, family.log.waitingSince);
    }
    logStateChanged.notify_all();
    if (newerInLog) {
        logLock.unlock();
        if (logEnd > maximumOldLogSize)
            shortenLog(family, base, snapshot.logEnd);
        return true;
    }
    // Emptied rather than deleted (deleting a file runs code the start otherwise never needs, split
    // engine #238), it goes with its database
    if (!snapshot.exists) {
        closeLog(family);
        unlink(logPath(family.name).c_str());
    } else if (logEnd)
        writeLog(family, { }, 0);
    return true;
}

enum class Flush : uint8_t { Scheduled, Now };

void markDirty(Family&);
void scheduleLogs();

// One database to disk. The lock of the family is only held to take the snapshot and to note the
// result: SQLite goes on reading and committing while the file is written. false: not yet (write
// transaction, too early or error)
bool flushFamily(Family& family, Flush mode)
{
    std::lock_guard io(family.ioMutex);
    Snapshot snapshot;
    {
        std::lock_guard lock(family.mutex);
        if (!family.dirty)
            return true;
        if (family.writeLocked())
            return false;
        snapshot = takeSnapshot(family);
        if (mode == Flush::Scheduled && MonotonicTime::now() < family.nextWrite && !snapshot.logTooLong)
            return false;
        // A change from now on makes it dirty again and schedules the next write
        family.dirty = false;
        family.writing = true;
    }
    auto start = MonotonicTime::now();
    bool written = replaceDatabase(family, snapshot);
    auto end = MonotonicTime::now();
    {
        std::lock_guard lock(logStateMutex);
        family.log.flushSize = written ? std::max<size_t>(LogState::minimumFlushSize, snapshot.database.size()) : std::numeric_limits<size_t>::max();
    }
    // Those the log thread passed over meanwhile
    scheduleLogs();
    std::lock_guard lock(family.mutex);
    family.writing = false;
    // Spend at most a fifth of the time writing unless the log gets too long, even if it keeps
    // failing (e.g. OPFS full)
    family.nextWrite = end + (end - start) * 4;
    if (!written)
        markDirty(family);
    return written;
}

std::vector<std::shared_ptr<Family>> listFamilies()
{
    std::lock_guard registryLock(registryMutex);
    std::vector<std::shared_ptr<Family>> all;
    all.reserve(families->size());
    for (auto& [name, family] : *families)
        all.push_back(family);
    return all;
}

// false: not everything written
bool flushAll(Flush mode)
{
    if (!families)
        return true;
    bool complete = true;
    for (auto& family : listFamilies())
        complete = flushFamily(*family, mode) && complete;
    return complete;
}

// Full writes run on a thread of their own, shortly after a change: every access to the OPFS
// waits for its worker (in Chrome's incognito for an IPC to the browser process, in Safari for the
// page main thread), the engine thread with input, layout and JS must never wait for that. Created
// with the VFS on the engine thread (a new thread may need the host's main thread to start its worker)
WorkQueue& storageQueue()
{
    static NeverDestroyed<Ref<WorkQueue>> queue = WorkQueue::create("Storage"_s);
    return queue.get();
}

// The commit logs have another one: a full write of a big database takes seconds
WorkQueue& logQueue()
{
    static NeverDestroyed<Ref<WorkQueue>> queue = WorkQueue::create("Storage logs"_s);
    return queue.get();
}

// The database with the least waiting data comes first: the cookies do not wait for big ones
std::vector<std::shared_ptr<Family>> listFamiliesForLogs()
{
    std::vector<std::pair<size_t, std::shared_ptr<Family>>> sizes;
    auto all = listFamilies();
    {
        std::lock_guard lock(logStateMutex);
        for (auto& family : all)
            sizes.emplace_back(family->log.waitingSize, family);
    }
    std::ranges::stable_sort(sizes, { }, [](auto& entry) { return entry.first; });
    std::ranges::transform(sizes, all.begin(), [](auto& entry) { return entry.second; });
    return all;
}

void retryLogs();

// Not those whose database is replaced right now: flushFamily calls scheduleLogs afterwards
void appendLogs()
{
    bool more = false;
    bool failing = false;
    for (auto& family : listFamiliesForLogs()) {
        std::unique_lock lock(family->logMutex, std::try_to_lock);
        if (!lock)
            continue;
        more |= appendLog(*family, Append::Scheduled);
        std::lock_guard stateLock(logStateMutex);
        failing |= family->log.nextTry.has_value();
    }
    if (more)
        scheduleLogs();
    if (failing)
        retryLogs();
}

std::atomic<bool> logsScheduled;
std::atomic<bool> logRetryScheduled;

void scheduleLogs()
{
    if (logsScheduled.exchange(true))
        return;
    logQueue().dispatch([] {
        logsScheduled = false;
        appendLogs();
    });
}

void retryLogs()
{
    if (logRetryScheduled.exchange(true))
        return;
    logQueue().dispatchAfter(logRetryDelay, [] {
        logRetryScheduled = false;
        appendLogs();
    });
}

// Without a lock, after the commit with this number: unless it is not far ahead, until the disk has
// it or cannot take it
void waitForLog(Family& family, uint64_t commit)
{
    auto start = MonotonicTime::now();
    std::unique_lock lock(logStateMutex);
    logStateChanged.wait(lock, [&] {
        auto& log = family.log;
        if (leaving || log.nextTry || !log.isWaiting(commit))
            return true;
        return log.mergedSize() <= maximumAhead && (isMainThread() || start - log.waitingSince <= maximumLead);
    });
}

constexpr Seconds flushDelay = 1_s;
std::atomic<bool> flushScheduled;

void scheduleFlush()
{
    if (flushScheduled.exchange(true))
        return;
    storageQueue().dispatchAfter(flushDelay, [] {
        flushScheduled = false;
        if (!flushAll(Flush::Scheduled))
            scheduleFlush();
    });
}

std::atomic<bool> longLogFlushScheduled;

// Those longer than their flushSize: a page that writes 100 MB each second would fill the disk until
// the next full write, and the next start reads the whole log
void flushLongLogs()
{
    if (longLogFlushScheduled.exchange(true))
        return;
    storageQueue().dispatch([] {
        longLogFlushScheduled = false;
        flushAll(Flush::Scheduled);
    });
}

// Under the lock of the family
void markDirty(Family& family)
{
    if (!std::exchange(family.dirty, true))
        scheduleFlush();
}

// ---------------------------------------------------------------- Files

// Before a look at a database or its log on disk: what the host kept of it is in the log
void waitForLeftCommits(const std::string& database)
{
    std::unique_lock lock(logStateMutex);
    logStateChanged.wait(lock, [&] {
        return std::ranges::find(*leftCommits, database, &LeftCommits::path) == leftCommits->end();
    });
}

std::shared_ptr<Family> familyFor(Family* family)
{
    std::lock_guard registryLock(registryMutex);
    for (auto& [name, candidate] : *families) {
        if (candidate.get() == family)
            return candidate;
    }
    return nullptr;
}

// No open connection anymore and everything written: forget it, read it from
// disk again on the next open
void dropIfUnused(Family* family)
{
    std::lock_guard registryLock(registryMutex);
    std::lock_guard lock(family->mutex);
    if (family->openCount || family->dirty || family->writing)
        return;
    for (auto it = families->begin(); it != families->end(); ++it) {
        if (it->second.get() == family) {
            {
                std::lock_guard logLock(logStateMutex);
                databasesWithLog->erase(it->first);
            }
            families->erase(it);
            ++forgottenFamilies;
            return;
        }
    }
}

int memoryClose(sqlite3_file* file)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    auto family = familyFor(memory->family);
    bool last;
    {
        std::lock_guard lock(family->mutex);
        if (memory->lockLevel >= SQLITE_LOCK_SHARED)
            family->sharedCount--;
        if (memory->lockLevel >= SQLITE_LOCK_RESERVED)
            family->reserved = false;
        if (memory->lockLevel >= SQLITE_LOCK_PENDING)
            family->pending = false;
        if (memory->lockLevel >= SQLITE_LOCK_EXCLUSIVE)
            family->exclusive = false;
        memory->lockLevel = SQLITE_LOCK_NONE;
        last = !--family->openCount;
    }
    file->pMethods = nullptr;
    if (last) {
        // Last connection: write now (WebKit may delete the files itself
        // afterwards, e.g. with indexedDB.deleteDatabase)
        flushFamily(*family, Flush::Now);
        {
            std::lock_guard logLock(family->logMutex);
            closeLog(*family);
        }
        dropIfUnused(family.get());
    }
    return SQLITE_OK;
}

int memoryRead(sqlite3_file* file, void* buffer, int amount, sqlite3_int64 offset)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    std::lock_guard lock(memory->family->mutex);
    auto* data = static_cast<uint8_t*>(buffer);
    size_t available = memory->node->content.read(data, amount, offset);
    if (available < static_cast<size_t>(amount)) {
        memset(data + available, 0, amount - available);
        return SQLITE_IOERR_SHORT_READ;
    }
    return SQLITE_OK;
}

int memoryWrite(sqlite3_file* file, const void* buffer, int amount, sqlite3_int64 offset)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    std::lock_guard lock(memory->family->mutex);
    auto& node = *memory->node;
    if (!node.content.write(static_cast<const uint8_t*>(buffer), amount, offset))
        return SQLITE_FULL;
    node.exists = true;
    markDirty(*memory->family);
    return SQLITE_OK;
}

int memoryTruncate(sqlite3_file* file, sqlite3_int64 size)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    std::lock_guard lock(memory->family->mutex);
    if (!memory->node->content.resize(size))
        return SQLITE_FULL;
    markDirty(*memory->family);
    return SQLITE_OK;
}

int memorySync(sqlite3_file*, int)
{
    return SQLITE_OK;
}

int memoryFileSize(sqlite3_file* file, sqlite3_int64* size)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    std::lock_guard lock(memory->family->mutex);
    *size = memory->node->content.size();
    return SQLITE_OK;
}

// Locks like os_unix.c, but only within the process
int memoryLock(sqlite3_file* file, int level)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    auto& family = *memory->family;
    std::lock_guard lock(family.mutex);
    if (memory->lockLevel >= level)
        return SQLITE_OK;
    if (level == SQLITE_LOCK_SHARED) {
        if (family.pending || family.exclusive)
            return SQLITE_BUSY;
        family.sharedCount++;
        memory->lockLevel = SQLITE_LOCK_SHARED;
        return SQLITE_OK;
    }
    if (level == SQLITE_LOCK_RESERVED || memory->lockLevel < SQLITE_LOCK_RESERVED) {
        if (family.reserved)
            return SQLITE_BUSY;
        family.reserved = true;
        memory->lockLevel = SQLITE_LOCK_RESERVED;
        if (level == SQLITE_LOCK_RESERVED)
            return SQLITE_OK;
    }
    // EXCLUSIVE (through PENDING): wait until all other readers are gone
    family.pending = true;
    memory->lockLevel = SQLITE_LOCK_PENDING;
    if (family.sharedCount > 1)
        return SQLITE_BUSY;
    family.exclusive = true;
    memory->lockLevel = SQLITE_LOCK_EXCLUSIVE;
    return SQLITE_OK;
}

int memoryUnlock(sqlite3_file* file, int level)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    auto& family = *memory->family;
    std::lock_guard lock(family.mutex);
    if (memory->lockLevel <= level)
        return SQLITE_OK;
    if (memory->lockLevel >= SQLITE_LOCK_EXCLUSIVE)
        family.exclusive = false;
    if (memory->lockLevel >= SQLITE_LOCK_PENDING)
        family.pending = false;
    if (memory->lockLevel >= SQLITE_LOCK_RESERVED)
        family.reserved = false;
    if (level == SQLITE_LOCK_NONE)
        family.sharedCount--;
    memory->lockLevel = level;
    return SQLITE_OK;
}

int memoryCheckReservedLock(sqlite3_file* file, int* result)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    std::lock_guard lock(memory->family->mutex);
    *result = memory->family->reserved || memory->family->pending || memory->family->exclusive;
    return SQLITE_OK;
}

int memoryFileControl(sqlite3_file*, int, void*)
{
    return SQLITE_NOTFOUND;
}

int memorySectorSize(sqlite3_file*)
{
    return 4096;
}

int memoryDeviceCharacteristics(sqlite3_file*)
{
    return SQLITE_IOCAP_POWERSAFE_OVERWRITE | SQLITE_IOCAP_SAFE_APPEND | SQLITE_IOCAP_SEQUENTIAL;
}

void releaseShmLocks(MemoryFile& memory, uint16_t mask)
{
    auto& family = *memory.family;
    for (int i = 0; i < SQLITE_SHM_NLOCK; ++i) {
        uint16_t bit = 1 << i;
        if (!(mask & bit))
            continue;
        if (memory.shmExclusiveMask & bit)
            family.shmExclusive[i] = false;
        if (memory.shmSharedMask & bit)
            family.shmShared[i]--;
    }
    memory.shmExclusiveMask &= ~mask;
    memory.shmSharedMask &= ~mask;
}

int memoryShmMap(sqlite3_file* file, int region, int regionSize, int extend, void volatile** pointer)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    auto& family = *memory->family;
    std::lock_guard lock(family.mutex);
    if (!memory->shmMapped) {
        memory->shmMapped = true;
        family.shmRefs++;
    }
    while (static_cast<int>(family.shmRegions.size()) <= region) {
        if (!extend) {
            *pointer = nullptr;
            return SQLITE_OK;
        }
        auto* data = static_cast<uint8_t*>(calloc(1, regionSize));
        if (!data)
            return SQLITE_NOMEM;
        family.shmRegions.push_back(data);
    }
    *pointer = family.shmRegions[region];
    return SQLITE_OK;
}

int memoryShmLock(sqlite3_file* file, int offset, int count, int flags)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    auto& family = *memory->family;
    uint16_t mask = (1 << (offset + count)) - (1 << offset);
    if (flags & SQLITE_SHM_UNLOCK) {
        // The end of a write transaction (WAL_WRITE_LOCK, slot 0 in wal.c): log its commit
        uint64_t commit = 0;
        {
            std::lock_guard lock(family.mutex);
            bool endsWrite = mask & memory->shmExclusiveMask & 1;
            releaseShmLocks(*memory, mask);
            if (endsWrite)
                commit = captureCommit(family);
        }
        if (commit) {
            scheduleLogs();
            waitForLog(family, commit);
        }
        return SQLITE_OK;
    }
    std::lock_guard lock(family.mutex);
    if (flags & SQLITE_SHM_SHARED) {
        if (memory->shmSharedMask & mask)
            return SQLITE_OK;
        if (family.shmExclusive[offset])
            return SQLITE_BUSY;
        family.shmShared[offset]++;
        memory->shmSharedMask |= mask;
        return SQLITE_OK;
    }
    for (int i = offset; i < offset + count; ++i) {
        uint16_t bit = 1 << i;
        int otherShared = family.shmShared[i] - ((memory->shmSharedMask & bit) ? 1 : 0);
        if ((family.shmExclusive[i] && !(memory->shmExclusiveMask & bit)) || otherShared > 0)
            return SQLITE_BUSY;
    }
    for (int i = offset; i < offset + count; ++i)
        family.shmExclusive[i] = true;
    memory->shmExclusiveMask |= mask;
    return SQLITE_OK;
}

void memoryShmBarrier(sqlite3_file*)
{
    std::atomic_thread_fence(std::memory_order_seq_cst);
}

int memoryShmUnmap(sqlite3_file* file, int)
{
    auto* memory = reinterpret_cast<MemoryFile*>(file);
    auto& family = *memory->family;
    std::lock_guard lock(family.mutex);
    releaseShmLocks(*memory, 0xffff);
    if (!memory->shmMapped)
        return SQLITE_OK;
    memory->shmMapped = false;
    if (!--family.shmRefs) {
        for (auto* region : family.shmRegions)
            free(region);
        family.shmRegions.clear();
    }
    return SQLITE_OK;
}

const sqlite3_io_methods memoryMethods = {
    2,
    memoryClose,
    memoryRead,
    memoryWrite,
    memoryTruncate,
    memorySync,
    memoryFileSize,
    memoryLock,
    memoryUnlock,
    memoryCheckReservedLock,
    memoryFileControl,
    memorySectorSize,
    memoryDeviceCharacteristics,
    memoryShmMap,
    memoryShmLock,
    memoryShmBarrier,
    memoryShmUnmap,
    nullptr,
    nullptr,
};

// ---------------------------------------------------------------- VFS

int memoryOpen(sqlite3_vfs*, const char* name, sqlite3_file* file, int flags, int* outFlags)
{
    if (!inMemoryDomain(name) || !(flags & (SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_WAL)))
        return baseVFS->xOpen(baseVFS, name, file, flags, outFlags);

    file->pMethods = nullptr;
    std::string path(name);
    std::shared_ptr<Family> family;
    bool missing;
    {
        std::lock_guard registryLock(registryMutex);
        missing = missingDatabases->erase(path);
        auto& slot = (*families)[familyName(path)];
        if (!slot) {
            slot = std::make_shared<Family>();
            slot->name = familyName(path);
        }
        family = slot;
        std::lock_guard lock(family->mutex);
        family->openCount++; // keeps the family in the list
        family->findOrCreate(path);
    }

    auto release = [&] {
        {
            std::lock_guard lock(family->mutex);
            family->openCount--;
        }
        dropIfUnused(family.get());
    };

    bool loaded;
    {
        std::lock_guard lock(family->mutex);
        loaded = family->find(path)->loaded;
    }
    if (!loaded && (missing || path != family->name)) {
        // -journal and -wal only live in memory (flushFamily)
        std::lock_guard lock(family->mutex);
        family->find(path)->loaded = true;
        if (missing) {
            auto base = LogBase::ofFile(contentHash({ }));
            startLog(family, { base, base.position, 0 });
        }
    } else if (!loaded) {
        waitForLeftCommits(path);
        // Read from disk without the lock. On a read error (also too little
        // memory) do not open: otherwise an empty database would overwrite the
        // real one
        struct stat info;
        if (!stat(path.c_str(), &info) && static_cast<uint64_t>(info.st_size) > maximumFileSize()) {
            log("Storage: %s has %llu MB, too big for memory, not opened", path.c_str(), static_cast<unsigned long long>(info.st_size >> 20));
            release();
            return SQLITE_CANTOPEN;
        }
        Content content;
        auto result = readWholeFile(path.c_str(), scopedLambda<bool(std::span<const uint8_t>)>([&](std::span<const uint8_t> chunk) {
            return content.write(chunk.data(), chunk.size(), content.size());
        }));
        if (result == ReadResult::Failed) {
            log("Storage: cannot read %s (%s)", path.c_str(), strerror(errno));
            release();
            return SQLITE_IOERR;
        }
        // Commits after the last full write (commit log)
        std::vector<uint8_t> logged;
        auto logResult = readWholeFile(logPath(path).c_str(), logged);
        // Commits the host kept that could not be written to the log: the next full write takes them
        std::vector<uint8_t> withKept;
        {
            std::lock_guard lock(logStateMutex);
            for (auto& commits : *notRestored) {
                if (commits.path != path)
                    continue;
                if (withKept.empty())
                    withKept.assign(logged.begin(), logged.begin() + logEnd(logged));
                withKept.insert(withKept.end(), commits.log.begin(), commits.log.end());
            }
        }
        uint64_t hash = contentHash(content);
        auto replay = replayLog(withKept.empty() ? logged : withKept, hash, [&](const LogRecord& record) {
            return record.forEachPage([&](uint32_t page, std::span<const uint8_t> data) {
                return content.write(data.data(), data.size(), static_cast<uint64_t>(page - 1) * record.pageSize);
            }) && content.resize(static_cast<uint64_t>(record.databasePages) * record.pageSize);
        });
        if (logResult == ReadResult::Failed || !replay) {
            log("Storage: cannot read the log of %s (%s)", path.c_str(), replay ? strerror(errno) : "replay");
            release();
            return SQLITE_IOERR;
        }
        if (!withKept.empty())
            replay->end = replayLog(logged, hash, [](auto&) { return true; })->end;
        bool fromLog = replay->position != replay->base.position;
        std::lock_guard lock(family->mutex);
        auto* node = family->find(path);
        if (!node->loaded) {
            node->content = WTF::move(content);
            node->exists = result == ReadResult::Done || fromLog;
            node->loaded = true;
            startLog(family, *replay);
            // The next full write takes the commits into the database and empties the log
            if (fromLog)
                markDirty(*family);
        }
    }

    Node* node;
    {
        std::lock_guard lock(family->mutex);
        node = family->find(path);
        if (!node->exists) {
            if (!(flags & SQLITE_OPEN_CREATE)) {
                node = nullptr;
            } else {
                node->exists = true;
                node->content.resize(0);
                // An empty -journal or -wal changes nothing on disk
                if (path == family->name)
                    markDirty(*family);
            }
        }
    }
    if (!node) {
        release();
        return SQLITE_CANTOPEN;
    }

    auto* memory = reinterpret_cast<MemoryFile*>(file);
    memory->family = family.get();
    memory->node = node;
    memory->lockLevel = SQLITE_LOCK_NONE;
    memory->shmSharedMask = 0;
    memory->shmExclusiveMask = 0;
    memory->shmMapped = false;
    file->pMethods = &memoryMethods;
    if (outFlags)
        *outFlags = flags;
    return SQLITE_OK;
}

int memoryDelete(sqlite3_vfs*, const char* name, int syncDirectory)
{
    if (!inMemoryDomain(name))
        return baseVFS->xDelete(baseVFS, name, syncDirectory);
    std::string path(name);
    auto family = findFamily(familyName(path));
    if (family) {
        std::lock_guard lock(family->mutex);
        if (family->openCount) {
            auto& node = family->findOrCreate(path);
            node.loaded = true;
            node.exists = false;
            node.content = { };
            if (path == family->name)
                leaveGapInLog(*family);
            markDirty(*family);
            return SQLITE_OK;
        }
    }
    // Its commit log would bring the database back
    if (path == familyName(path)) {
        waitForLeftCommits(path);
        if (family) {
            std::lock_guard logLock(family->logMutex);
            closeLog(*family);
        }
        unlink(logPath(path).c_str());
    }
    int result = baseVFS->xDelete(baseVFS, name, syncDirectory);
    return result == SQLITE_IOERR_DELETE_NOENT ? SQLITE_OK : result;
}

int memoryAccess(sqlite3_vfs*, const char* name, int flags, int* result)
{
    if (!inMemoryDomain(name))
        return baseVFS->xAccess(baseVFS, name, flags, result);
    std::string path(name);
    auto databaseName = familyName(path);
    if (auto family = findFamily(databaseName)) {
        std::lock_guard lock(family->mutex);
        if (auto* node = family->find(path); node && node->loaded) {
            *result = node->exists;
            return SQLITE_OK;
        }
    }
    // -journal and -wal only live in memory (flushFamily)
    if (path != databaseName) {
        *result = 0;
        return SQLITE_OK;
    }
    unsigned forgotten;
    {
        std::lock_guard registryLock(registryMutex);
        forgotten = forgottenFamilies;
    }
    waitForLeftCommits(path);
    int status = baseVFS->xAccess(baseVFS, name, flags, result);
    // Created and committed, but not yet fully written: only in its commit log
    struct stat log;
    if (status == SQLITE_OK && !*result && flags == SQLITE_ACCESS_EXISTS)
        *result = !stat(logPath(path).c_str(), &log) && log.st_size;
    if (status == SQLITE_OK && !*result && flags == SQLITE_ACCESS_EXISTS) {
        std::lock_guard registryLock(registryMutex);
        if (forgotten == forgottenFamilies && !families->contains(path))
            missingDatabases->insert(path);
    }
    return status;
}

int memoryFullPathname(sqlite3_vfs*, const char* name, int size, char* out)
{
    // WebKit's paths are complete, without links: no look at the disk
    if (inMemoryDomain(name)) {
        sqlite3_snprintf(size, out, "%s", name);
        return SQLITE_OK;
    }
    return baseVFS->xFullPathname(baseVFS, name, size, out);
}

int memoryRandomness(sqlite3_vfs*, int size, char* out)
{
    return baseVFS->xRandomness(baseVFS, size, out);
}

int memorySleep(sqlite3_vfs*, int microseconds)
{
    return baseVFS->xSleep(baseVFS, microseconds);
}

int memoryCurrentTime(sqlite3_vfs*, double* time)
{
    return baseVFS->xCurrentTime(baseVFS, time);
}

int memoryGetLastError(sqlite3_vfs*, int size, char* out)
{
    return baseVFS->xGetLastError(baseVFS, size, out);
}

int memoryCurrentTimeInt64(sqlite3_vfs*, sqlite3_int64* time)
{
    return baseVFS->xCurrentTimeInt64(baseVFS, time);
}

// Header of a database: https://www.sqlite.org/fileformat2.html#database_header
constexpr size_t databaseHeaderSize = 100;

// Used pages according to the header (page 1). Free pages do not count: SQLite
// never gives them back to the file (IndexedDB does no VACUUM), space of
// deleted data would never be free again otherwise. pages 0: number from the
// header. No SQLite header: fileSize
uint64_t usedDatabaseSize(const uint8_t* header, uint64_t fileSize, uint32_t pages)
{
    if (memcmp(header, "SQLite format 3", 16))
        return fileSize;
    uint32_t pageSize = header[16] << 8 | header[17];
    if (pageSize == 1)
        pageSize = 65536;
    if (pageSize < 512 || (pageSize & (pageSize - 1)))
        return fileSize;
    if (!pages && get32(header + 24) == get32(header + 92))
        pages = get32(header + 28);
    if (!pages)
        return fileSize;
    return static_cast<uint64_t>(pages - std::min(get32(header + 36), pages)) * pageSize;
}

// An open database as it would be after a checkpoint: page 1 from the last
// committed frame of the WAL, otherwise from the file
uint64_t usedDatabaseSize(const Content& database, const Content* wal)
{
    uint8_t header[databaseHeaderSize] = { };
    database.read(header, sizeof(header), 0);
    auto frames = wal ? committedFrames(*wal) : WalFrames { };
    for (uint64_t index = frames.count; index-- > 0;) {
        uint64_t frame = walHeaderSize + index * (walFrameHeaderSize + frames.pageSize);
        uint8_t frameHeader[walFrameHeaderSize];
        wal->read(frameHeader, sizeof(frameHeader), frame);
        if (get32(frameHeader) == 1) {
            wal->read(header, sizeof(header), frame + walFrameHeaderSize);
            break;
        }
    }
    uint64_t size = frames.count ? static_cast<uint64_t>(frames.databasePages) * frames.pageSize : database.size();
    return usedDatabaseSize(header, size, frames.databasePages);
}

// Files directly in directory on disk, without those in skip
uint64_t diskSize(const String& directory, const std::vector<std::string>& skip)
{
    uint64_t total = 0;
    for (auto& name : FileSystem::listDirectory(directory)) {
        auto path = FileSystem::pathByAppendingComponent(directory, name).utf8();
        if (std::find(skip.begin(), skip.end(), path.data()) != skip.end())
            continue;
        int fd = open(path.data(), O_RDONLY);
        if (fd < 0)
            continue;
        struct stat info;
        uint8_t header[databaseHeaderSize] = { };
        if (!fstat(fd, &info) && S_ISREG(info.st_mode)) {
            ssize_t length = pread(fd, header, sizeof(header), 0);
            total += length == sizeof(header) ? usedDatabaseSize(header, info.st_size, 0) : info.st_size;
        }
        close(fd);
    }
    return total;
}

// ---------------------------------------------------------------- Commits of a left page

// In Safari every access to the OPFS but reading and writing an open file goes through the page
// main thread, which waits while its page is left: a commit cannot reach its log any more. So the
// page main thread takes the waiting commits of all databases and the host keeps them until the next
// start. The log thread goes on appending them meanwhile where it can (see CommitLog.h).

// The host keeps them in the localStorage of the page that embeds the browser, in base64: at most
// this many bytes, 700,000 of its about 5 million characters
constexpr size_t maximumLeftCommits = 512 << 10;

// Safari may still have the files of the ended engine open for a moment
constexpr Seconds restoreLimit = 500_ms;
constexpr Seconds restoreRetryDelay = 50_ms;

// Behind the log of its database, without a look at that: the replay takes what follows (memoryOpen).
// false: the log cannot be read or written
bool restoreDatabaseCommits(const LeftCommits& commits)
{
    std::vector<uint8_t> log;
    if (readWholeFile(logPath(commits.path).c_str(), log) == ReadResult::Failed)
        return false;
    size_t end = logEnd(log);
    int file = openLog(commits.path, end);
    // ENOENT: the folder of the database was deleted
    if (file < 0)
        return errno == ENOENT;
    bool written = writeAt(file, commits.log, end);
    int error = errno;
    bool closed = !close(file);
    errno = error;
    return written && closed;
}

// The page main thread cannot sleep for a lock
std::unique_lock<std::mutex> lockLogState(MonotonicTime deadline)
{
    std::unique_lock lock(logStateMutex, std::try_to_lock);
    while (!lock && MonotonicTime::now() < deadline)
        lock.try_lock();
    return lock;
}

std::vector<uint8_t> joinLeftCommits(const std::vector<LeftCommits>& all)
{
    std::vector<uint8_t> data;
    for (auto& commits : all)
        commits.appendTo(data);
    return data;
}

} // namespace

bool stopWaitingForDisk(MonotonicTime deadline)
{
    auto lock = lockLogState(deadline);
    if (!lock)
        return false;
    leaving = true;
    lock.unlock();
    logStateChanged.notify_all();
    return true;
}

bool keepUnsavedCommits(bool (*keep)(std::span<const uint8_t>), MonotonicTime deadline)
{
    if (!families)
        return true;
    struct Waiting {
        std::string path;
        std::vector<LogBase> bases;
        Commits commits;
        size_t size;
    };
    std::vector<Waiting> waiting;
    std::vector<LeftCommits> older;
    {
        auto lock = lockLogState(deadline);
        if (!lock) {
            log("Storage: the page is left without its last commits, their lock is taken");
            return false;
        }
        for (auto& [path, family] : *databasesWithLog) {
            auto& state = family->log;
            if (state.waiting.empty())
                continue;
            waiting.push_back({ path, { state.base }, state.waiting, state.mergedSize() });
            if (state.nextBase)
                waiting.back().bases.push_back(*state.nextBase);
        }
        // Those of before that are in no log yet
        older = *notRestored;
        older.insert(older.end(), leftCommits->begin(), leftCommits->end());
        commitsKept = !waiting.empty();
    }
    if (waiting.empty())
        return true;

    // The small ones first: a database with a lot of new data leaves room for the cookies
    std::ranges::sort(waiting, { }, &Waiting::size);
    std::vector<LeftCommits> kept;
    size_t left = maximumLeftCommits;
    size_t count = 0;
    size_t keptCount = 0;
    for (auto& entry : waiting) {
        count += entry.commits.size();
        LeftCommits commits { WTF::move(entry.path), { } };
        size_t taken = commits.take(entry.bases, entry.commits, left);
        if (!taken)
            continue;
        keptCount += taken;
        left -= commits.log.size();
        kept.push_back(WTF::move(commits));
    }
    bool all = keptCount == count;
    if (!all)
        log("Storage: the page is left with %zu of its last %zu commits, %zu KB are the limit", keptCount, count, maximumLeftCommits >> 10);
    // Behind the new ones: of two that go on from the same file the first counts
    size_t newest = kept.size();
    for (auto& commits : older) {
        if (commits.log.size() > left) {
            log("Storage: no room for the commits of %s that an earlier start could not write", commits.path.c_str());
            continue;
        }
        left -= commits.log.size();
        kept.push_back(WTF::move(commits));
    }

    // When the host has no room for all, those of the biggest are left out
    for (; !kept.empty() && !keep(joinLeftCommits(kept)); kept.pop_back()) {
        if (kept.size() <= newest)
            all = false;
    }
    if (kept.size() < newest)
        log("Storage: the host has room for the last commits of %zu of %zu databases", kept.size(), newest);
    if (kept.empty()) {
        if (auto lock = lockLogState(deadline))
            commitsKept = false;
    }
    return all;
}

void restoreCommits(std::span<const uint8_t> data, void (*keep)(std::span<const uint8_t>))
{
    if (data.empty() || !families)
        return;
    {
        std::lock_guard lock(logStateMutex);
        *leftCommits = LeftCommits::readAll(data);
        std::erase_if(*leftCommits, [](auto& commits) { return !inMemoryDomain(commits.path.c_str()); });
    }
    // Not on the engine thread: the log of a page that stored a lot has many MB
    logQueue().dispatch([keep, deadline = MonotonicTime::now() + restoreLimit] {
        std::unique_lock lock(logStateMutex);
        while (!leftCommits->empty()) {
            auto commits = leftCommits->front();
            lock.unlock();
            bool restored;
            while (!(restored = restoreDatabaseCommits(commits)) && MonotonicTime::now() < deadline)
                WTF::sleep(restoreRetryDelay);
            if (!restored)
                log("Storage: cannot write the last commits of the page before to the log of %s (error %d), kept for the next start", commits.path.c_str(), errno);
            lock.lock();
            leftCommits->erase(leftCommits->begin());
            if (!restored)
                notRestored->push_back(WTF::move(commits));
            logStateChanged.notify_all();
        }
        if (!leaving)
            keep(joinLeftCommits(*notRestored));
    });
}

void registerMemoryVFS()
{
    if (baseVFS)
        return;
    baseVFS = sqlite3_vfs_find(nullptr);
    if (!baseVFS)
        return;
    families = new std::unordered_map<std::string, std::shared_ptr<Family>>;
    databasesWithLog = new std::map<std::string, std::shared_ptr<Family>>;
    leftCommits = new std::vector<LeftCommits>;
    notRestored = new std::vector<LeftCommits>;
    missingDatabases = new std::unordered_set<std::string>;
    storageQueue();
    logQueue();
    memoryVFS = { };
    memoryVFS.iVersion = 2;
    memoryVFS.szOsFile = std::max<int>(sizeof(MemoryFile), baseVFS->szOsFile);
    memoryVFS.mxPathname = baseVFS->mxPathname;
    memoryVFS.zName = "bl-memory";
    memoryVFS.xOpen = memoryOpen;
    memoryVFS.xDelete = memoryDelete;
    memoryVFS.xAccess = memoryAccess;
    memoryVFS.xFullPathname = memoryFullPathname;
    memoryVFS.xRandomness = memoryRandomness;
    memoryVFS.xSleep = memorySleep;
    memoryVFS.xCurrentTime = memoryCurrentTime;
    memoryVFS.xGetLastError = memoryGetLastError;
    memoryVFS.xCurrentTimeInt64 = memoryCurrentTimeInt64;
    sqlite3_vfs_register(&memoryVFS, 1);
}

void flushMemoryVFS()
{
    if (!families)
        return;
    storageQueue().dispatch([] {
        flushAll(Flush::Now);
    });
}

static bool runAndWait(WorkQueue& queue, void (*work)(), Seconds timeout)
{
    Ref wait = HostWait::create();
    queue.dispatch([work, wait] {
        work();
        wait->done();
    });
    return wait->waitUntil(MonotonicTime::now() + timeout);
}

bool flushMemoryVFSAndWait(Seconds timeout)
{
    return !families || runAndWait(storageQueue(), [] { flushAll(Flush::Now); }, timeout);
}

bool logCommitsAndWait(Seconds timeout)
{
    return !families || runAndWait(logQueue(), [] {
        // Also of a database that is replaced right now
        for (auto& family : listFamiliesForLogs()) {
            std::lock_guard lock(family->logMutex);
            while (appendLog(*family, Append::Now)) { }
        }
    }, timeout);
}

uint64_t memoryVFSDirectorySize(const String& directory)
{
    std::string prefix = directory.utf8().data();
    prefix += '/';
    uint64_t total = 0;
    std::vector<std::string> inMemory;
    std::vector<std::shared_ptr<Family>> all;
    if (families)
        all = listFamilies();
    for (auto& family : all) {
        if (!family->name.starts_with(prefix) || family->name.find('/', prefix.size()) != std::string::npos)
            continue;
        // The log is no space the pages use: it is as long as the time between two full writes
        inMemory.push_back(logPath(family->name));
        std::lock_guard lock(family->mutex);
        Node* database = nullptr;
        Node* wal = nullptr;
        for (auto& node : family->nodes) {
            if (!node->loaded)
                continue;
            inMemory.push_back(node->path);
            if (!node->exists)
                continue;
            if (node->path == family->name)
                database = node.get();
            else if (endsWith(node->path, "-wal"))
                wal = node.get();
            else
                total += node->content.size();
        }
        if (database)
            total += usedDatabaseSize(database->content, wal ? &wal->content : nullptr);
    }
    // The rest is on disk: databases that are not open right now, and other
    // files (e.g. IndexedDB blobs)
    return total + diskSize(directory, inMemory);
}

} // namespace BrowserLite
