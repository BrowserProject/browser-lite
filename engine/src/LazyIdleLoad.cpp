// A lazy file (LazyFiles.cpp) that is not in memory lets its first read wait for a request, a round
// trip in the middle of whatever reads it: a challenge's canvas fingerprint draws emoji
// and measures fonts, Intl.DisplayNames reads ICU's names, often inside one long task. The files
// of engine/lazy-idle.txt (in the data package) are those that such probes reach on many sites.
// Once a view's page fired its load event they load into memory one after the other, each only
// when no load of the pages started, answered or ended and no input came for a second; a read
// that comes first loads its file itself as before. Not with Save-Data and not when memory is
// short. The chain runs on the page main thread: a challenge's tasks of 15 to 25 s on the engine
// thread are quiet for the network, and its reads come in them.
#include "config.h"
#include "LazyIdleLoad.h"

#include "Engine.h"
#include "EngineConfig.h"
#include "HiddenViews.h"
#include "LazyFiles.h"
#include "LoaderStrategy.h"
#include "MemoryWatch.h"
#include "WebView.h"

#include <emscripten/eventloop.h>
#include <emscripten/proxying.h>
#include <emscripten/threading.h>
#include <string>
#include <vector>
#include <wtf/MonotonicTime.h>
#include <wtf/NeverDestroyed.h>

namespace BrowserLite {

// How long the pages' loads and the user must have been quiet before the next file
static constexpr Seconds quietTime = 1_s;
// At most this much in memory (the list holds 4.5 MB); files beyond it stay on demand
static constexpr size_t maximumBytes = 9 << 19;

namespace {

// Set up on the engine thread, then only used on the page main thread
struct IdleLoad {
    std::vector<std::string> paths;
    size_t next { 0 };
    size_t files { 0 };
    size_t bytes { 0 };
    MonotonicTime start;
};

} // namespace

static IdleLoad& idleLoad()
{
    static NeverDestroyed<IdleLoad> load;
    return load;
}

static void loadNext();

static void loadNextAfter(Seconds wait)
{
    emscripten_set_timeout([](void*) { loadNext(); }, wait.milliseconds(), nullptr);
}

static void finish(const char* why)
{
    auto& load = idleLoad();
    debugLog("[lazy] idle load %s: %zu files, %zu KB in memory, %.0f ms after the load event", why, load.files, load.bytes >> 10,
        (MonotonicTime::now() - load.start).milliseconds());
    load.next = load.paths.size();
}

// On the page main thread
static void loadNext()
{
    auto& load = idleLoad();
    if (load.next >= load.paths.size())
        return;
    if (WebView::preferences().contains(WebView::Preference::SaveData))
        return finish("stopped for Save-Data");
    if (memoryIsShort())
        return finish("stopped, memory is short");
    auto wait = std::max(quietTime - sinceNetworkActivity(), quietTime - sinceUserWorked());
    if (wait > 0_s)
        return loadNextAfter(wait);
    while (load.next < load.paths.size()) {
        auto& path = load.paths[load.next++];
        auto size = lazyFileSize(path);
        if (!size) {
            log("[lazy] %s of lazy-idle.txt is no lazy file", path.c_str());
            continue;
        }
        if (load.bytes + *size > maximumBytes)
            continue;
        load.bytes += *size;
        ++load.files;
        fetchLazyFile(path, LazyPriority::Low, [] {
            if (idleLoad().next >= idleLoad().paths.size())
                return finish("done");
            loadNext();
        });
        return;
    }
    finish("done");
}

void startLazyIdleLoad()
{
    static bool started;
    if (std::exchange(started, true) || !engineConfig().lazyIdleLoad)
        return;
    auto& load = idleLoad();
    load.paths = readLazyFileList("/usr/share/browser-lite/lazy-idle.txt");
    load.start = MonotonicTime::now();
    emscripten_proxy_async(emscripten_proxy_get_system_queue(), emscripten_main_runtime_thread_id(), [](void*) {
        loadNextAfter(quietTime);
    }, nullptr);
}

} // namespace BrowserLite
