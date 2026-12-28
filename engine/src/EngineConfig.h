// Configuration of the engine from its environment (BL_*). Read once at the
// start of main() before other threads start, immutable afterwards. The only
// place in engine/src that calls getenv (engine/abi.json lists every value).
#pragma once

#include <wtf/OptionSet.h>
#include <wtf/Vector.h>
#include <wtf/text/CString.h>
#include <wtf/text/WTFString.h>

namespace BrowserLite {

// Optional parts of the web platform that need a service of the host
// (BL_FEATURES). A disabled feature looks to the page like a browser without it.
enum class Feature : uint32_t {
    Audio = 1 << 0,
    Media = 1 << 1,
    PictureInPicture = 1 << 2,
    Capture = 1 << 3,
    WebRTC = 1 << 4,
    Geolocation = 1 << 5,
    Sensors = 1 << 6,
    Gamepad = 1 << 7,
    Speech = 1 << 8,
    Notifications = 1 << 9,
    Clipboard = 1 << 10,
};

struct EngineConfig {
    bool debug { false }; // BL_DEBUG
    bool testHooks { false }; // BL_TEST_HOOKS
    // BL_FORCED_UPDATES, only with the debug log: a line per logged step on the style and layout
    // updates that script forced (engine/src/ForcedUpdates.cpp)
    bool forcedUpdates { false };
    // BL_OPFS_WRITE_DELAY_MS, only with test hooks: every write to the OPFS takes this long more,
    // like a slow disk (engine/js/wasmfs-opfs.js)
    double opfsWriteDelayMs { 0 };
    // BL_SLOW_TILE_MS, only with test hooks: the first tile of each view takes this long more, without
    // a drawing step
    double slowTileMs { 0 };
    // BL_SW_SHORT_TIMEOUT, only with test hooks: WebKit's 1 s heartbeat of service workers
    // (ShouldUseServiceWorkerShortTimeout) instead of 60 s, so a test finds a blocked one soon
    bool serviceWorkerShortTimeout { false };
    OptionSet<Feature> features; // BL_FEATURES, unset = all
    bool pdfViewer { false }; // BL_PDF_VIEWER
    bool opfs { true }; // BL_OPFS
    CString storageNamespace; // BL_STORAGE_NAMESPACE
    String errorPage; // BL_ERROR_PAGE, null = built-in template
    bool gpu { true }; // BL_GPU
    bool compositing { true }; // BL_COMPOSITING
    bool asyncScrolling { true }; // BL_ASYNC_SCROLLING
    // BL_DAMAGE, 0 only with test hooks: every frame composited and shown, the
    // reference of tests/core/damage-test.mjs (#220)
    bool skipUnchangedFrames { true };
    // BL_VIDEO_OVERLAY: the host shows its <video> behind the view canvas (#232); 0 copies the
    // frames into the engine (#217)
    bool videoOverlay { true };
    // BL_HOST_LAYERS: layers that only animate their opacity are shown by the host itself
    // (HostLayers.h); 0 composites them into the frames
    bool hostLayers { true };
    // BL_WEBGL_FRAMES: how the frame of a WebGL canvas gets to the compositor (WebGLFrames.h)
    enum class WebGLFrames : uint8_t { Auto, Read, Bitmap };
    WebGLFrames webglFrames { WebGLFrames::Auto };
    // BL_ASYNC_IMAGE_DECODING: large images decode on the decoder thread (WebKit's default);
    // 0 decodes them where they are painted
    bool asyncImageDecoding { true };
    // BL_IMAGE_SUBSAMPLING: images drawn at half their size or smaller decode smaller (JPEG,
    // patch 0054); 0 decodes every image at full size
    bool imageSubsampling { true };
    // BL_FIRST_PAINT_EARLY: the rendering update after the first visible layout runs before the
    // waiting tasks instead of with the next frame of the host
    bool firstPaintEarly { true };
    // BL_FALLBACK_FONT_WAIT: ms the text of a page waits for lazy fonts before it goes on without
    // them (main.cpp, setLazyWaitLimit); negative: until they are there
    double fallbackFontWaitMs { 300 };
    bool httpCache { true }; // BL_HTTP_CACHE
    double scriptTimeoutSeconds { 30 }; // BL_SCRIPT_TIMEOUT
    // BL_NAVIGATION_STOPS_SCRIPTS: a navigation of the user stops the running script of the page
    // it leaves (UserNavigation.h); 0 waits for it to end
    bool navigationStopsScripts { true };
    // BL_MEMORY_RELEASE_MB: for phones; the core sets 512 on hosts with 8 GB of memory or more
    size_t memoryReleaseMB { 192 };
    size_t memoryPressureMB { 3072 }; // BL_MEMORY_PRESSURE_MB
    // BL_MEMORY_RESERVE: 0 where the WASM memory can grow to its maximum (engine/js/engine-memory.js),
    // so MemoryWatch.cpp grows no reserve ahead to find a limit
    bool memoryReserve { true };
    uint64_t indexedDBQuotaMB { 256 }; // BL_INDEXEDDB_QUOTA_MB
    uint64_t databaseMaxMB { 512 }; // BL_DATABASE_MAX_MB
    uint64_t httpCacheMB { 400 }; // BL_HTTP_CACHE_MB
    bool fontconfigEarly { true }; // BL_FONTCONFIG_EARLY
    // BL_LAZY_IDLE: the files of engine/lazy-idle.txt load into memory in idle time once a page
    // loaded (LazyIdleLoad.cpp)
    bool lazyIdleLoad { true };
    // BL_IDLE_INTERFACES: the interface objects of a window are read in a realm of the engine's own
    // in idle time once a page loaded (InterfaceObjects.cpp)
    bool idleInterfaceObjects { true };
    // BL_WARM_UP: a page of the engine's own runs what most pages do until a visible view has one
    // (WarmUp.cpp)
    bool warmUp { true };
    // BL_HOST_REGEXP: regular expressions that backtrack a lot run in the host (HostRegExp.cpp):
    // "auto" (default) those measured expensive, "all" every one (tests), "off" none
    enum class HostRegExp : uint8_t { Off, Auto, All };
    HostRegExp hostRegExp { HostRegExp::Auto };
    int spareWorkers { 4 }; // BL_SPARE_WORKERS
};

// Reads the environment and writes BL_EXTRA_CA to a file (then removes it from
// the environment). Only at the start of main().
void loadEngineConfig();
const EngineConfig& engineConfig();
bool featureEnabled(Feature);
// The commits a left page could not write (BL_LEFT_COMMITS, keepUnsavedCommits in MemoryVFS.h),
// once: they do not stay in the environment
Vector<uint8_t> takeLeftCommits();
// Names of the enabled features as in BL_FEATURES (for the polyfills)
Vector<String> enabledFeatureNames();

} // namespace BrowserLite
