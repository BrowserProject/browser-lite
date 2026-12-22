// Read-only files of the engine folder that load on first read: the ICU data beyond the core
// linked into the engine (tools/icu-data.mjs) and the fonts of deps/recipes/lazyfonts.sh. Sizes come from an index, so stat() and the
// directory listing need no request. The first read of a file fetches it whole with a
// synchronous XMLHttpRequest on the thread that reads (every engine thread is a worker), in node
// (engine tests) from the file system, unless preloadLazyFiles fetched it into memory before. The
// host's HTTP cache keeps the files like the other engine files. Every synchronous read is a log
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
#include <emscripten/emscripten.h>
#include <memory_backend.h>
#include <string>
#include <sys/stat.h>
#include <vector>
#include <wasmfs.h>

// Fetches <engine folder>/<path> into buffer (size bytes); returns false when the file is
// missing, has another size or did not arrive within timeout ms (at most 8 s, before the core
// reports the engine as unresponsive after 10 s: the read fails, ICU falls back to the root locale
// and text to other fonts; the next read tries again)
EM_JS(bool, bl_lazy_fetch, (const char* path, uint8_t* buffer, size_t size, double timeout), {
    path >>>= 0; buffer >>>= 0;
    var url = locateFile(UTF8ToString(path));
    var data;
    try {
        if (ENVIRONMENT_IS_NODE) {
            data = require('fs').readFileSync(url);
        } else {
            var request = new XMLHttpRequest();
            request.open('GET', url, false);
            request.timeout = Math.max(1, Math.round(timeout));
            request.responseType = 'arraybuffer';
            blSendSync(request);
            if (request.status != 200)
                return false;
            data = new Uint8Array(request.response);
        }
    } catch (e) {
        return false;
    }
    if (data.length != size)
        return false;
    HEAPU8.set(data, buffer);
    return true;
});

// From emscripten/wasmfs.h, which declares backend_t as another type than the classes here
extern "C" int wasmfs_create_directory(const char* path, mode_t, wasmfs::backend_t);

// Starts fetching files (paths separated by newlines) without waiting, so the requests of the
// reads that follow find them in the HTTP cache or already on the way. On the page main thread:
// the thread that reads waits in its synchronous request right after, and the fetches of a worker
// went out only once it ran its event loop again (bbc.com: 0.55 s later)
static void bl_lazy_prefetch(const char* paths, bool low)
{
    MAIN_THREAD_ASYNC_EM_ASM({
        var paths = UTF8ToString($0);
        _free($0);
        if (ENVIRONMENT_IS_NODE)
            return;
        for (var path of paths.split('\n'))
            fetch(locateFile(path), { priority: $1 ? 'low' : 'auto' }).then((response) => response.arrayBuffer()).catch(() => {});
    }, strdup(paths), low);
}

// Fetches a file on the page main thread and reports its arrival (bl__lazy_arrived) to the
// thread that started it, whether it worked or not
static void bl_lazy_fetch_then_report(const char* path, void* file)
{
    MAIN_THREAD_ASYNC_EM_ASM({
        var url = locateFile(UTF8ToString($0));
        _free($0);
        var report = () => _bl__lazy_arrived($1);
        if (ENVIRONMENT_IS_NODE)
            return report();
        fetch(url).then((response) => response.arrayBuffer()).catch(() => {}).then(report);
    }, strdup(path), file);
}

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

// Fetches a file on the page main thread with low priority into buffer (size bytes) and hands it
// to the file (bl__lazy_preloaded), whether it worked or not; in node from the file system
static void bl_lazy_preload(const char* path, uint8_t* buffer, size_t size, void* file)
{
    MAIN_THREAD_ASYNC_EM_ASM({
        var url = locateFile(UTF8ToString($0));
        _free($0);
        var done = (ok) => _bl__lazy_preloaded($3, ok);
        if (ENVIRONMENT_IS_NODE) {
            require('fs').readFile(url, (error, data) => {
                var ok = !error && data.length == $2;
                if (ok)
                    HEAPU8.set(data, $1);
                done(ok);
            });
            return;
        }
        fetch(url, { priority: 'low' }).then((response) => response.ok ? response.arrayBuffer() : null).then((data) => {
            var ok = !!data && data.byteLength == $2;
            if (ok)
                HEAPU8.set(new Uint8Array(data), $1);
            done(ok);
        }, () => done(false));
    }, strdup(path), buffer, size, file);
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

// Files that are usually needed together (the most frequent slices of a CJK font, the data of an
// ICU locale): the first read of one fetches the others in parallel
struct Group {
    std::atomic<bool> started { false };
    std::string paths;

    void prefetch()
    {
        // Fonts behind the other requests: the text does not wait for them long (setLazyWaitLimit)
        if (!started.exchange(true))
            bl_lazy_prefetch(paths.c_str(), !paths.rfind("lazy/fonts/", 0));
    }
};

// The groups of all mounted indexes by name, for prefetchLazyGroup
struct GroupRegistry {
    std::mutex lock;
    std::map<std::string, std::shared_ptr<Group>> groups;
};

GroupRegistry& groupRegistry()
{
    static auto* registry = new GroupRegistry;
    return *registry;
}

// How the reads of a mount wait (setLazyMissHandler, setLazyWaitLimit). The wait limit state is
// only used on the engine thread.
struct ReadPolicy {
    void (*miss)(const char* path) { nullptr };
    std::vector<std::string> limitedFolders; // URL prefixes
    double budget { -1 }; // ms, negative: no limit
    void (*arrived)() { nullptr };
    bool (*waitsFully)() { nullptr }; // reads that wait like the others meanwhile
    double deadline { 0 };
    unsigned pending { 0 }; // files on the way that a limited read started
    bool gaveUp { false }; // a read failed since the last arrived()
    unsigned givenUp { 0 }; // reads that failed, ever
};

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

    // Fetches the file into memory in the background unless it is there or on the way (any
    // thread); its first read takes it from there. done runs on the page main thread once the
    // fetch ended, or at once when there was nothing to fetch.
    void preload(Function<void()>&& done = nullptr)
    {
        int idle = Preload::None;
        if (m_loaded || !m_size || !m_preload.compare_exchange_strong(idle, Preload::Fetching)) {
            if (done)
                done();
            return;
        }
        m_preloadBuffer = new std::vector<uint8_t>(m_size);
        m_preloadDone = WTF::move(done);
        bl_lazy_preload(m_url.c_str(), m_preloadBuffer->data(), m_size, this);
    }

    // The fetch of preload() ended (page main thread)
    void preloaded(bool ok)
    {
        auto done = std::exchange(m_preloadDone, nullptr);
        int fetching = Preload::Fetching;
        if (ok && m_preload.compare_exchange_strong(fetching, Preload::Arrived))
            debugLog("[lazy] %s %lld bytes in memory ahead of its first read", m_url.c_str(), static_cast<long long>(m_size));
        else {
            // Failed, or a read fetched the file meanwhile
            dropPreloadBuffer();
            int stillFetching = Preload::Fetching;
            m_preload.compare_exchange_strong(stillFetching, Preload::None);
        }
        if (done)
            done();
    }

    off_t size() const { return m_size; }

    // The fetch of a limited read finished (engine thread)
    void arrived()
    {
        m_arrived = true;
        auto& policy = *m_policy;
        if (--policy.pending || !std::exchange(policy.gaveUp, false))
            return;
        if (policy.arrived)
            policy.arrived();
    }

private:
    int open(oflags_t) final { return 0; }
    int close() final { return 0; }
    int flush() final { return 0; }
    off_t getSize() final { return m_size; }
    ssize_t write(const uint8_t*, size_t, off_t) final { return -EACCES; }
    int setSize(off_t) final { return -EACCES; }

    // WasmFS holds the lock of this file while it reads
    ssize_t read(uint8_t* buffer, size_t length, off_t offset) final
    {
        int arrived = Preload::Arrived;
        if (m_data.empty() && m_size && m_preload.compare_exchange_strong(arrived, Preload::Taken)) {
            m_data = std::move(*m_preloadBuffer);
            dropPreloadBuffer();
            m_loaded = true;
        }
        if (m_data.empty() && m_size) {
            if (m_group)
                m_group->prefetch();
            if (m_policy->miss)
                m_policy->miss(m_url.c_str());
            double start = emscripten_get_now();
            bool limited = false;
            double timeout = waitLimit(limited);
            m_data.resize(m_size);
            if (timeout <= 0 || !bl_lazy_fetch(m_url.c_str(), m_data.data(), m_size, timeout)) {
                m_data.clear();
                if (limited) {
                    m_policy->gaveUp = true;
                    ++m_policy->givenUp;
                    debugLog("[lazy] %s still on the way, the text goes on without it", m_url.c_str());
                } else
                    log("[lazy] %s could not be loaded", m_url.c_str());
                return -EIO;
            }
            m_loaded = true;
            if (m_preload.exchange(Preload::Taken) == Preload::Arrived)
                dropPreloadBuffer();
            double wait = emscripten_get_now() - start;
            if (debugEnabled()) {
                char* caller = bl_lazy_caller();
                log("[lazy] %s %lld bytes in %.0f ms on %s, from %s", m_url.c_str(), static_cast<long long>(m_size), wait,
                    isEngineThread() ? "the engine thread" : "a worker", caller ? caller : "-");
                free(caller);
            } else
                log("[lazy] %s %lld bytes in %.0f ms", m_url.c_str(), static_cast<long long>(m_size), wait);
        }
        if (offset >= m_size)
            return 0;
        size_t count = std::min<size_t>(length, m_size - offset);
        memcpy(buffer, m_data.data() + offset, count);
        return count;
    }

    // How long this read may wait (ms): 8 s, or for a limited folder on the engine thread until
    // the deadline of the burst of such reads; then the file goes on loading in the background
    double waitLimit(bool& limited)
    {
        constexpr double maximum = 8000;
        auto& policy = *m_policy;
        if (m_arrived || policy.budget < 0 || !isEngineThread() || !inLimitedFolder() || (policy.waitsFully && policy.waitsFully()))
            return maximum;
        limited = true;
        double now = emscripten_get_now();
        if (!policy.pending && now > policy.deadline)
            policy.deadline = now + policy.budget;
        if (!std::exchange(m_fetching, true)) {
            ++policy.pending;
            bl_lazy_fetch_then_report(m_url.c_str(), this);
        }
        return std::min(maximum, policy.deadline - now);
    }

    bool inLimitedFolder() const
    {
        return std::ranges::any_of(m_policy->limitedFolders, [&](auto& prefix) { return !m_url.rfind(prefix, 0); });
    }

    void dropPreloadBuffer()
    {
        delete std::exchange(m_preloadBuffer, nullptr);
    }

    // Where the fetch of preload() is; m_preloadBuffer belongs to whoever moves it out of Fetching
    // or Arrived
    enum Preload { None, Fetching, Arrived, Taken };

    std::string m_url;
    off_t m_size;
    std::shared_ptr<Group> m_group;
    ReadPolicy* m_policy;
    bool m_fetching { false };
    bool m_arrived { false };
    std::vector<uint8_t> m_data;
    std::atomic<bool> m_loaded { false }; // m_data holds the file
    std::atomic<int> m_preload { Preload::None };
    std::vector<uint8_t>* m_preloadBuffer { nullptr }; // the buffer preload() fetches into
    Function<void()> m_preloadDone;
};

// The files of all mounted indexes by path in the engine folder, for preloadLazyFiles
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
                group->paths += (group->paths.empty() ? "" : "\n") + url;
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

void prefetchLazyGroup(const char* name)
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
    group->prefetch();
}

void prefetchLazyFiles(const char* paths, bool low)
{
    bl_lazy_prefetch(paths, low);
}

static std::shared_ptr<LazyFile> lazyFile(const std::string& path)
{
    auto& registry = fileRegistry();
    std::lock_guard lock(registry.lock);
    auto found = registry.files.find(path);
    return found == registry.files.end() ? nullptr : found->second;
}

void preloadLazyFiles(const std::vector<std::string>& paths)
{
    for (auto& path : paths) {
        if (auto file = lazyFile(path))
            file->preload();
    }
}

bool preloadLazyFile(const std::string& path, Function<void()>&& done)
{
    auto file = lazyFile(path);
    if (!file)
        return false;
    file->preload(WTF::move(done));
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

void setLazyWaitLimit(const char* mountPoint, const std::vector<std::string>& folders, double budget, void (*arrived)(), bool (*waitsFully)())
{
    auto found = backends().find(mountPoint);
    if (found == backends().end())
        return;
    auto& policy = found->second->m_policy;
    for (auto& folder : folders)
        policy.limitedFolders.push_back(found->second->m_urlFolder + '/' + folder + '/');
    policy.budget = budget;
    policy.arrived = arrived;
    policy.waitsFully = waitsFully;
}

unsigned lazyReadsGivenUp(const char* mountPoint)
{
    auto found = backends().find(mountPoint);
    return found == backends().end() ? 0 : found->second->m_policy.givenUp;
}

extern "C" EMSCRIPTEN_KEEPALIVE void bl__lazy_preloaded(void* file, bool ok)
{
    static_cast<LazyFile*>(file)->preloaded(ok);
}

extern "C" EMSCRIPTEN_KEEPALIVE void bl__lazy_arrived(void* file)
{
    runOnEngineThread([file] {
        static_cast<LazyFile*>(file)->arrived();
    });
}

} // namespace BrowserLite
