// Read-only files of the engine folder that load on first read: the ICU data beyond the core
// linked into the engine (tools/icu-data.mjs) and the fonts of deps/recipes/lazyfonts.sh. Sizes come
// from an index, so stat() and the directory listing need no request. A file is fetched whole into
// engine memory by the page main thread (every engine thread is a worker), in node (engine tests)
// read from the file system: ahead of need, or by its first read, which waits for it. A read of a
// file that is on the way waits for that request instead of sending its own, so each file is
// requested once also where the host's HTTP cache does not answer. A file a read had to go on
// without is fetched again in the background if its request failed, and no read waits for it again
// before. Every read that waited is a log
// line "[lazy] <path> <bytes> bytes in <ms> ms", with the debug log also the thread and, in a build
// with function names, the API of the page or the library that read (tests count these lines). A
// WasmFS backend: its classes come from Emscripten's system/lib/wasmfs.
#include "config.h"
#include "LazyFiles.h"

#include "Engine.h"

#include <algorithm>
#include <atomic>
#include <backend.h>
#include <cctype>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <optional>
#include <map>
#include <mutex>
#include <climits>
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>
#include <memory_backend.h>
#include <string>
#include <sys/stat.h>
#include <vector>
#include <wasmfs.h>
#include <wtf/RunLoop.h>

// From emscripten/wasmfs.h, which declares backend_t as another type than the classes here
extern "C" int wasmfs_create_directory(const char* path, mode_t, wasmfs::backend_t);

// What read a lazy file synchronously, from the stack of the read: the API of the page (the
// binding, "CanvasRenderingContext2D.fillText", or of Intl, "constructIntlDisplayNames"), else
// the innermost WebCore function (the layout's font fallback), and the library below it
// ("ures_openWithType"). Needs the function names of the build (not in engine-dist); null without
// any. The caller frees the text.
EM_JS(char*, bl_lazy_caller, (), {
    var limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 400;
    var stack = new Error().stack || "";
    Error.stackTraceLimit = limit;
    var frame = new RegExp("^ *at (?:engine[.]wasm[.])?(.+) [(][^ ]*wasm-function");
    var api = new RegExp("WebCore::js([A-Z][A-Za-z0-9_]*?)(?:PrototypeFunction|InstanceFunction|ConstructorFunction)?_([A-Za-z0-9_]+)[(]|JSC::(Intl[A-Za-z]+)::([A-Za-z0-9_]+)[(]|JSC::((?:construct|call)Intl[A-Za-z]+|intl[A-Za-z]+)[(]");
    var lib = new RegExp("[ .]((?:Fc|u_|ucol_|ubrk_|ures_|udata_|uprv_)[A-Za-z0-9_]*)[(]");
    var binding = null;
    var library = null;
    var inner = null;
    for (var line of stack.split("\n")) {
        var name = frame.exec(line);
        if (!name)
            continue;
        var call = api.exec(name[1]);
        if (call && !binding)
            binding = call[1] ? call[1] + "." + call[2] : call[3] ? call[3] + "." + call[4] : call[5];
        var below = lib.exec(" " + name[1]);
        if (below && !library)
            library = below[1];
        if (!inner && name[1].startsWith("WebCore::"))
            inner = name[1].split("(")[0];
    }
    var caller = [binding || inner, library].filter(Boolean).join(" via ");
    return caller ? stringToNewUTF8(caller) : 0;
});

// Fetches a file on the page main thread into buffer (size bytes) and hands it to the file
// (bl__lazy_fetched), whether it worked or not. On that thread also because the fetch of a worker
// goes out only once it runs its event loop again (bbc.com: 0.55 s later).
static void bl_lazy_fetch(const char* path, uint8_t* buffer, size_t size, void* file, bool low)
{
    MAIN_THREAD_ASYNC_EM_ASM({
        var url = locateFile(UTF8ToString($0));
        _free($0);
        var done = (data) => {
            // After the end of the engine
            if (ABORT)
                return;
            var ok = !!data && data.length == $2;
            if (ok)
                HEAPU8.set(data, $1);
            _bl__lazy_fetched($3, ok);
        };
        if (ENVIRONMENT_IS_NODE)
            return require('fs').readFile(url, (error, data) => done(data));
        fetch(url, { priority: $4 ? 'low' : 'auto' })
            .then((response) => response.ok ? response.arrayBuffer() : null)
            .then((data) => data && new Uint8Array(data), () => null)
            .then(done);
    }, strdup(path), buffer, size, file, low);
}

namespace BrowserLite {

using wasmfs::DataFile;
using wasmfs::Directory;
using wasmfs::File;
using wasmfs::MemoryDirectory;
using wasmfs::Symlink;
using wasmfs::backend_t;
using wasmfs::oflags_t;

namespace {

// How long a read waits for its file (ms), before the core reports the engine as unresponsive after
// 10 s: the read fails, ICU falls back to the root locale and text to other fonts
constexpr double maximumWait = 8000;
// A request that failed and that a read had needed is sent again after this time, then after twice
// as long each time up to the maximum, so it comes soon after the network is back
constexpr Seconds firstRetry = 5_s;
constexpr Seconds maximumRetryDelay = 30_s;
// Once the first of the files the text went on without is there, the others may take this long
// before the text is laid out again without them
constexpr Seconds arrivalWindow = 1_s;
// At most this much in memory that no read took yet: files beyond it are not fetched ahead. The 20
// frequent slices of a CJK font are up to 1.1 MB, the files of lazy-idle.txt 4.5 MB.
constexpr size_t maximumUnread = 12 << 20;
std::atomic<size_t> s_unread { 0 };

// Files that are usually needed together (the most frequent slices of a CJK font, the data of an
// ICU locale): the first read of one fetches the others in parallel
struct Group {
    std::atomic<bool> started { false };
    std::vector<std::string> paths;

    void fetchAhead()
    {
        // Fonts behind the other requests: the text does not wait for them long (setLazyWaitLimit)
        if (!started.exchange(true))
            fetchLazyFiles(paths, paths.front().rfind("lazy/fonts/", 0) ? LazyPriority::Normal : LazyPriority::Low);
    }
};

// The groups of all mounted indexes by name, for fetchLazyGroup
struct GroupRegistry {
    std::mutex lock;
    std::map<std::string, std::shared_ptr<Group>> groups;
};

GroupRegistry& groupRegistry()
{
    static auto* registry = new GroupRegistry;
    return *registry;
}

// How the reads of a mount wait (setLazyMissHandler, setLazyWaitLimit)
struct ReadPolicy {
    void (*miss)(const char* path) { nullptr };
    double budget { -1 }; // ms, negative: no limit
    void (*arrived)() { nullptr };
    bool (*waitsFully)() { nullptr }; // reads that wait like the others meanwhile

    // A read waited as long as any may, for nothing: the others fail at once until a file arrives
    std::atomic<bool> stalled { false };
    std::atomic<unsigned> lateArrivals { 0 }; // files that arrived after a read had failed

    // Only on the engine thread
    double deadline { 0 }; // of the current burst of limited reads
    double lastArrival { 0 };
    unsigned pending { 0 }; // files on the way that a read waited for
    bool reportQueued { false };
    unsigned givenUp { 0 }; // limited reads that failed, ever

    bool isLimited() const { return budget >= 0; }

    void reportArrival()
    {
        reportQueued = false;
        if (arrived)
            arrived();
    }

    void reportArrivalSoon()
    {
        if (!pending)
            return reportArrival();
        if (std::exchange(reportQueued, true))
            return;
        RunLoop::mainSingleton().dispatchAfter(arrivalWindow, [this] {
            if (reportQueued)
                reportArrival();
        });
    }
};

// Reads that failed on this thread, ever (failedLazyReads)
thread_local unsigned t_failedReads;

class LazyFile final : public DataFile {
public:
    LazyFile(backend_t backend, std::string url, off_t size, std::shared_ptr<Group> group, ReadPolicy* policy)
        : DataFile(S_IRUGO, backend)
        , m_url(std::move(url))
        , m_size(size)
        , m_group(std::move(group))
        , m_policy(policy)
    {
    }

    // Fetches the file into memory in the background unless it is there or on the way, or too much
    // waits there for its first read (any thread). done runs on the page main thread once the
    // fetch ended, or at once when there was nothing to fetch.
    void fetchAhead(LazyPriority priority, Function<void()>&& done = nullptr)
    {
        if (s_unread.load() + static_cast<size_t>(m_size) > maximumUnread || !startFetch(priority, WTF::move(done))) {
            if (done)
                done();
        }
    }

    // The fetch ended (page main thread)
    void fetched(bool ok)
    {
        auto done = std::exchange(m_done, nullptr);
        if (ok) {
            debugLog("[lazy] %s %lld bytes in memory", m_url.c_str(), static_cast<long long>(m_size));
            m_policy->stalled = false;
        } else
            dropBuffer();
        m_stalled = false;
        m_fetch.store(ok ? Fetch::Arrived : Fetch::None);
        emscripten_futex_wake(&m_fetch, INT_MAX);
        // After the state, which miss() reads after setting this: one of the two sees the other
        bool missed = m_missed.load();
        if (ok && missed)
            ++m_policy->lateArrivals;
        // Before fetchEnded(): the text it lays out again then does not wait for a new fetch
        if (!ok && missed)
            retryLater();
        bool awaited = m_awaited.exchange(false);
        if (awaited || (ok && missed) || m_textIsBlank)
            runOnEngineThread([this, ok, awaited] { fetchEnded(ok, awaited); });
        if (done)
            done();
    }

    off_t size() const { return m_size; }

    // Whether the file may still arrive soon. If its fetch then fails, the text is laid out again
    // too (engine thread).
    bool isOnTheWay()
    {
        if (m_fetch.load() == Fetch::None)
            return false;
        m_textIsBlank = true;
        return true;
    }

private:
    // The fetch of a file that a read waited for or had to go on without ended (engine thread)
    void fetchEnded(bool ok, bool awaited)
    {
        if (awaited)
            --m_policy->pending;
        bool textIsBlank = m_textIsBlank.exchange(false);
        if (!ok) {
            if (textIsBlank)
                m_policy->reportArrivalSoon();
            return;
        }
        m_policy->lastArrival = emscripten_get_now();
        if (m_missed.exchange(false))
            m_policy->reportArrivalSoon();
    }

    // Fetches the file again after a while, on any thread
    void retryLater()
    {
        if (m_retryQueued.exchange(true))
            return;
        runOnEngineThread([this] {
            RunLoop::mainSingleton().dispatchAfter(m_retryDelay, [this] {
                m_retryQueued = false;
                if (startFetch(LazyPriority::Normal))
                    awaitArrival();
            });
            m_retryDelay = std::min(m_retryDelay * 2, maximumRetryDelay);
        });
    }

    int open(oflags_t) final { return 0; }
    int close() final { return 0; }
    int flush() final { return 0; }
    off_t getSize() final { return m_size; }
    ssize_t write(const uint8_t*, size_t, off_t) final { return -EACCES; }
    int setSize(off_t) final { return -EACCES; }

    // WasmFS holds the lock of this file while it reads
    ssize_t read(uint8_t* buffer, size_t length, off_t offset) final
    {
        if (m_data.empty() && m_size && !takeFetched() && !waitForFile())
            return -EIO;
        if (offset >= m_size)
            return 0;
        size_t count = std::min<size_t>(length, m_size - offset);
        memcpy(buffer, m_data.data() + offset, count);
        return count;
    }

    // Takes the bytes of a fetch that ended. WasmFS holds the lock of this file (read).
    bool takeFetched()
    {
        if (m_fetch.load() != Fetch::Arrived)
            return false;
        m_data = std::move(m_buffer);
        dropBuffer();
        m_fetch.store(Fetch::Taken);
        return true;
    }

    // Fetches the file, or waits for the fetch on the way, and what is needed next alongside
    bool waitForFile()
    {
        if (m_retryQueued)
            return miss();
        double start = emscripten_get_now();
        bool tried = startFetch(LazyPriority::Normal);
        if (m_group)
            m_group->fetchAhead();
        if (m_policy->miss)
            m_policy->miss(m_url.c_str());
        bool limited = false;
        double wait = waitLimit(limited);
        if (!wait)
            return miss();
        double end = start + wait;
        for (double left = end - start; left > 0 && !takeFetched(); left = end - emscripten_get_now()) {
            if (m_fetch.load() == Fetch::Running)
                emscripten_futex_wait(&m_fetch, Fetch::Running, left);
            else if (m_fetch.load() == Fetch::None) {
                // The fetch failed: one ahead of need gets a second try, by this read
                if (std::exchange(tried, true))
                    break;
                startFetch(LazyPriority::Normal);
                if (m_policy->isLimited() && isEngineThread())
                    awaitArrival();
            }
        }
        if (!m_data.empty() || takeFetched()) {
            logWait(emscripten_get_now() - start);
            return true;
        }
        if (m_fetch.load() == Fetch::None)
            log("[lazy] %s could not be loaded", m_url.c_str());
        else if (limited) {
            ++m_policy->givenUp;
            debugLog("[lazy] %s still on the way, the text goes on without it", m_url.c_str());
        } else {
            m_stalled = true;
            m_policy->stalled = m_policy->isLimited();
            log("[lazy] %s did not arrive within %.0f s", m_url.c_str(), maximumWait / 1000);
        }
        return miss();
    }

    // The read goes on without the file
    bool miss()
    {
        ++t_failedReads;
        m_missed = true;
        int state = m_fetch.load();
        if (state == Fetch::None)
            retryLater();
        else if (state == Fetch::Arrived)
            ++m_policy->lateArrivals;
        return false;
    }

    // How long this read may wait (ms): 8 s, or on the engine thread of a mount with a limit until
    // the deadline of the burst of such reads; then the file goes on loading in the background. 0
    // when a read waited in full before and nothing came.
    double waitLimit(bool& limited)
    {
        auto& policy = *m_policy;
        double wait = m_stalled || policy.stalled ? 0 : maximumWait;
        if (!policy.isLimited() || !isEngineThread())
            return wait;
        if (wait && !(policy.waitsFully && policy.waitsFully())) {
            limited = true;
            double now = emscripten_get_now();
            // A new burst once the files of the last one came, or while others come
            if (now > policy.deadline && (!policy.pending || policy.lastArrival > policy.deadline))
                policy.deadline = now + policy.budget;
            // 1: a file that is there is taken, and the read counts as given up
            wait = std::clamp(policy.deadline - now, 1., maximumWait);
        }
        awaitArrival();
        return wait;
    }

    // The fetch on the way reports its end with fetchEnded(), unless it ended before it could see
    // this (engine thread)
    void awaitArrival()
    {
        if (!m_awaited.exchange(true))
            ++m_policy->pending;
        if (m_fetch.load() != Fetch::Running && m_awaited.exchange(false))
            --m_policy->pending;
    }

    // Starts the fetch unless the file is there or on the way; done moves along only then
    bool startFetch(LazyPriority priority, Function<void()>&& done = nullptr)
    {
        int none = Fetch::None;
        if (!m_size || !m_fetch.compare_exchange_strong(none, Fetch::Running))
            return false;
        s_unread += m_size;
        m_buffer.resize(m_size);
        m_done = WTF::move(done);
        bl_lazy_fetch(m_url.c_str(), m_buffer.data(), m_size, this, priority == LazyPriority::Low);
        return true;
    }

    void dropBuffer()
    {
        std::vector<uint8_t>().swap(m_buffer);
        s_unread -= m_size;
    }

    void logWait(double wait) const
    {
        if (!debugEnabled())
            return log("[lazy] %s %lld bytes in %.0f ms", m_url.c_str(), static_cast<long long>(m_size), wait);
        char* caller = bl_lazy_caller();
        log("[lazy] %s %lld bytes in %.0f ms on %s, from %s", m_url.c_str(), static_cast<long long>(m_size), wait,
            isEngineThread() ? "the engine thread" : "a worker", caller ? caller : "-");
        free(caller);
    }

    // m_buffer belongs to the fetch while Running, to the read once Arrived
    enum Fetch : int { None, Running, Arrived, Taken };

    std::string m_url;
    off_t m_size;
    std::shared_ptr<Group> m_group;
    ReadPolicy* m_policy;
    std::atomic<int> m_fetch { Fetch::None };
    std::vector<uint8_t> m_buffer;
    Function<void()> m_done;
    std::atomic<bool> m_awaited { false }; // a read of the engine thread waits for the arrival
    std::atomic<bool> m_missed { false }; // a read failed for want of the file
    std::atomic<bool> m_textIsBlank { false }; // text shows nothing for want of the file (isOnTheWay)
    std::atomic<bool> m_stalled { false }; // a read waited in full for the fetch that runs
    std::atomic<bool> m_retryQueued { false };
    Seconds m_retryDelay { firstRetry }; // engine thread
    std::vector<uint8_t> m_data; // the file once a read took it
};

// The files of all mounted indexes by path in the engine folder
struct FileRegistry {
    std::mutex lock;
    std::map<std::string, std::shared_ptr<LazyFile>> files;
};

FileRegistry& fileRegistry()
{
    static auto* registry = new FileRegistry;
    return *registry;
}

class LazyDirectory final : public MemoryDirectory {
public:
    LazyDirectory(backend_t backend)
        : MemoryDirectory(S_IRUGO | S_IXUGO, backend)
    {
    }

    std::shared_ptr<LazyDirectory> directory(const std::string& name)
    {
        if (auto child = getChild(name))
            return std::static_pointer_cast<LazyDirectory>(child);
        auto child = std::make_shared<LazyDirectory>(getBackend());
        insertChild(name, child);
        return child;
    }

    void add(const std::string& name, std::shared_ptr<File> file) { insertChild(name, std::move(file)); }

private:
    // Read only
    std::shared_ptr<DataFile> insertDataFile(const std::string&, mode_t) final { return nullptr; }
    std::shared_ptr<Directory> insertDirectory(const std::string&, mode_t) final { return nullptr; }
    std::shared_ptr<Symlink> insertSymlink(const std::string&, const std::string&) final { return nullptr; }
    int removeChild(const std::string&) final { return -EACCES; }
    int insertMove(const std::string&, std::shared_ptr<File>) final { return -EACCES; }
};

// Its only directory is the mount point, built from the index
class LazyBackend final : public wasmfs::Backend {
public:
    LazyBackend(const char* urlFolder, std::string index)
        : m_urlFolder(urlFolder)
        , m_index(std::move(index))
    {
    }

    std::shared_ptr<DataFile> createFile(mode_t) final { return nullptr; }
    std::shared_ptr<Symlink> createSymlink(std::string) final { return nullptr; }
    std::shared_ptr<Directory> createDirectory(mode_t) final
    {
        auto root = std::make_shared<LazyDirectory>(this);
        std::map<std::string, std::shared_ptr<Group>> groups;
        for (const char* line = m_index.c_str(); *line;) {
            const char* end = strchr(line, '\n');
            if (!end)
                end = line + strlen(line);
            std::string entry(line, end);
            line = *end ? end + 1 : end;
            // "<path> <size>" or "<path> <size> <group>"
            char path[512];
            char groupName[128] = "";
            long long size;
            if (sscanf(entry.c_str(), "%511s %lld %127s", path, &size, groupName) < 2)
                continue;
            std::string url = m_urlFolder + '/' + path;
            std::shared_ptr<Group> group;
            if (*groupName) {
                auto& found = groups[groupName];
                if (!found) {
                    found = std::make_shared<Group>();
                    auto& registry = groupRegistry();
                    std::lock_guard lock(registry.lock);
                    registry.groups[groupName] = found;
                }
                group = found;
                group->paths.push_back(url);
            }
            std::string relative(path);
            auto directory = root;
            size_t start = 0;
            for (size_t slash; (slash = relative.find('/', start)) != std::string::npos; start = slash + 1)
                directory = directory->directory(relative.substr(start, slash - start));
            auto file = std::make_shared<LazyFile>(this, url, size, group, &m_policy);
            {
                auto& registry = fileRegistry();
                std::lock_guard lock(registry.lock);
                registry.files[url] = file;
            }
            directory->add(relative.substr(start), std::move(file));
        }
        return root;
    }

    ReadPolicy m_policy;
    std::string m_urlFolder;

private:
    std::string m_index;
};

// The backend of each mount point, for setLazyMissHandler
std::map<std::string, LazyBackend*>& backends()
{
    static auto* backends = new std::map<std::string, LazyBackend*>;
    return *backends;
}

} // namespace

static std::shared_ptr<LazyFile> lazyFile(const std::string& path)
{
    auto& registry = fileRegistry();
    std::lock_guard lock(registry.lock);
    auto found = registry.files.find(path);
    return found == registry.files.end() ? nullptr : found->second;
}

void fetchLazyGroup(const char* name)
{
    std::shared_ptr<Group> group;
    {
        auto& registry = groupRegistry();
        std::lock_guard lock(registry.lock);
        auto found = registry.groups.find(name);
        if (found == registry.groups.end())
            return;
        group = found->second;
    }
    group->fetchAhead();
}

void fetchLazyFiles(const std::vector<std::string>& paths, LazyPriority priority)
{
    for (auto& path : paths)
        fetchLazyFile(path, priority);
}

bool fetchLazyFile(const std::string& path, LazyPriority priority, Function<void()>&& done)
{
    auto file = lazyFile(path);
    if (!file)
        return false;
    file->fetchAhead(priority, WTF::move(done));
    return true;
}

std::optional<size_t> lazyFileSize(const std::string& path)
{
    auto file = lazyFile(path);
    return file ? std::optional<size_t>(file->size()) : std::nullopt;
}

std::vector<std::string> readLazyFileList(const char* name)
{
    std::vector<std::string> paths;
    FILE* file = fopen(name, "r");
    if (!file)
        return paths;
    char line[512];
    while (fgets(line, sizeof(line), file)) {
        std::string entry(line);
        while (!entry.empty() && isspace(static_cast<unsigned char>(entry.back())))
            entry.pop_back();
        if (!entry.empty() && entry[0] != '#')
            paths.push_back(std::move(entry));
    }
    fclose(file);
    return paths;
}

bool mountLazyFiles(const char* mountPoint, const char* urlFolder, const char* index)
{
    std::string parent(mountPoint, strrchr(mountPoint, '/') - mountPoint);
    if (!parent.empty() && mkdir(parent.c_str(), 0755) && errno != EEXIST)
        return false;
    auto lazy = std::make_unique<LazyBackend>(urlFolder, index);
    backends()[mountPoint] = lazy.get();
    backend_t backend = wasmfs::wasmFS.addBackend(std::move(lazy));
    return !wasmfs_create_directory(mountPoint, S_IRUGO | S_IXUGO, backend);
}

void setLazyMissHandler(const char* mountPoint, void (*handler)(const char* path))
{
    auto found = backends().find(mountPoint);
    if (found != backends().end())
        found->second->m_policy.miss = handler;
}

void setLazyWaitLimit(const char* mountPoint, double budget, void (*arrived)(), bool (*waitsFully)())
{
    auto found = backends().find(mountPoint);
    if (found == backends().end())
        return;
    auto& policy = found->second->m_policy;
    policy.budget = budget;
    policy.arrived = arrived;
    policy.waitsFully = waitsFully;
}

unsigned lazyReadsGivenUp(const char* mountPoint)
{
    auto found = backends().find(mountPoint);
    return found == backends().end() ? 0 : found->second->m_policy.givenUp;
}

unsigned lateLazyArrivals(const char* mountPoint)
{
    auto found = backends().find(mountPoint);
    return found == backends().end() ? 0 : found->second->m_policy.lateArrivals.load();
}

unsigned failedLazyReads()
{
    return t_failedReads;
}

bool lazyFileIsOnTheWay(const char* path)
{
    auto file = lazyFile(path + (*path == '/'));
    return file && file->isOnTheWay();
}

extern "C" EMSCRIPTEN_KEEPALIVE void bl__lazy_fetched(void* file, bool ok)
{
    static_cast<LazyFile*>(file)->fetched(ok);
}

} // namespace BrowserLite
