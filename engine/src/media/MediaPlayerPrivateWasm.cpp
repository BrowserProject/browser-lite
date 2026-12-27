#include "config.h"
#include "MediaPlayerPrivateWasm.h"

#include "Compositor.h"
#include "Engine.h"
#include "EngineConfig.h"
#include "Host.h"
#include "HttpCache.h"
#include "MediaSourceWasm.h"
#include "VideoFrameWasm.h"
#include "VideoOverlay.h"
#if ENABLE(MEDIA_STREAM)
#include "MediaStreamWasm.h"
#endif

#include <WebCore/BlobRegistry.h>
#include <WebCore/BlobRegistryImpl.h>
#include <WebCore/CachedResourceLoader.h>
#include <WebCore/CachedResourceRequest.h>
#include <WebCore/ContentSecurityPolicy.h>
#include <WebCore/ContentType.h>
#include <WebCore/CoordinatedPlatformLayerBufferHolePunch.h>
#include <WebCore/DataURLDecoder.h>
#include <WebCore/Document.h>
#include <WebCore/FrameDestructionObserverInlines.h>
#include <WebCore/GraphicsContext.h>
#include <WebCore/HTMLMediaElement.h>
#include <WebCore/LocalFrame.h>
#include <WebCore/MediaSourcePrivateClient.h>
#include <WebCore/MediaPlayer.h>
#include <WebCore/MediaResourceLoader.h>
#include <WebCore/MixedContentChecker.h>
#include <WebCore/NativeImage.h>
#include <WebCore/SharedBuffer.h>
#include <atomic>
#include <climits>
#include <cstdlib>
#include <emscripten/emscripten.h>
#include <emscripten/proxying.h>
#include <emscripten/threading.h>
#include <memory>
#include <skia/core/SkData.h>
#include <skia/core/SkImage.h>
#include <skia/core/SkPixmap.h>
#include <wtf/HashMap.h>
#include <wtf/JSONValues.h>
#include <wtf/Lock.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/RunLoop.h>
#include <wtf/text/StringToIntegerConversion.h>
#include <wtf/TZoneMallocInlines.h>
#include <wtf/text/MakeString.h>

// Runs on the main thread (prefetchHostAnswers)
EM_JS(void, blJsPrefetchHostAnswers, (), {
    if (typeof document === 'undefined')
        return;
    var play = ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-matroska',
        'video/ogg; codecs="theora"', 'video/ogg; codecs="theora, vorbis"',
        'video/mp4; codecs="avc1.42E01E"', 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
        'video/mp4; codecs="avc1.4D401E"', 'video/mp4; codecs="avc1.64001E"', 'video/mp4; codecs="hev1"',
        'video/mp4; codecs="hvc1"', 'video/mp4; codecs="av01.0.05M.08"', 'video/mp4; codecs="mp4v.20.8"',
        'video/webm; codecs="vp8, vorbis"', 'video/webm; codecs="vp8"', 'video/webm; codecs="vp9"',
        'video/webm; codecs="vp9, opus"', 'video/webm; codecs="vp09.00.10.08"', 'video/webm; codecs="av01.0.05M.08"',
        'audio/mpeg', 'audio/mpeg;', 'audio/mp3', 'audio/mp4', 'audio/mp4; codecs="mp4a.40.2"',
        'audio/aac', 'audio/aac;', 'audio/x-aac', 'audio/x-m4a', 'audio/x-m4a;', 'audio/m4a', 'audio/ogg', 'audio/ogg; codecs="vorbis"',
        'audio/ogg; codecs="opus"', 'audio/ogg; codecs="flac"', 'audio/webm', 'audio/webm; codecs="opus"', 'audio/webm; codecs="vorbis"',
        'audio/wav', 'audio/wav; codecs="1"', 'audio/x-wav', 'audio/flac', 'audio/x-flac', 'audio/opus', 'audio/3gpp', 'video/3gpp'];
    var mse = ['video/mp4; codecs="avc1.42E01E"', 'video/mp4; codecs="avc1.4D401E"', 'video/mp4; codecs="avc1.4d401f"',
        'video/mp4; codecs="avc1.640028"', 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/mp4; codecs="av01.0.05M.08"',
        'video/mp4; codecs="hev1.1.6.L93.B0"', 'audio/mp4; codecs="mp4a.40.2"', 'audio/mp4; codecs="mp4a.40.5"',
        'video/webm; codecs="vp8"', 'video/webm; codecs="vp9"', 'video/webm; codecs="vp09.00.10.08"',
        'video/webm; codecs="vp8, vorbis"', 'audio/webm; codecs="opus"', 'audio/webm; codecs="vorbis"',
        'video/mp4', 'video/webm', 'audio/mp4', 'audio/webm'];
    var video = document.createElement('video');
    // iPhone Safari has only ManagedMediaSource
    var Source = self.MediaSource || self.ManagedMediaSource;
    var lines = [];
    play.forEach(function(type) {
        var answer = video.canPlayType(type);
        lines.push('play:' + type + '\t' + (answer === 'probably' ? 2 : answer === 'maybe' ? 1 : 0));
    });
    mse.forEach(function(type) {
        var supported = Source && Source.isTypeSupported(type);
        lines.push('mse:' + type + '\t' + (supported ? 1 : 0));
    });
    var text = stringToNewUTF8(lines.join('\n'));
    Module['_bl__media_host_answers'](text);
    Module['_free'](text);
});

namespace BrowserLite {

using namespace WebCore;

static HashMap<int, WeakPtr<MediaPlayerPrivateWasm>>& players()
{
    static NeverDestroyed<HashMap<int, WeakPtr<MediaPlayerPrivateWasm>>> map;
    return map;
}

static int nextPlayerId = 1;

MediaPlayerPrivateWasm* MediaPlayerPrivateWasm::fromId(int id)
{
    return players().get(id);
}

int MediaPlayerPrivateWasm::hostPlayerId(HTMLMediaElement& element)
{
    RefPtr player = element.player();
    auto* backend = player ? player->playerPrivate() : nullptr;
    if (backend) {
        for (auto& entry : players()) {
            if (entry.value.get() == backend && entry.value->hasHostElement())
                return entry.key;
        }
    }
    return 0;
}

// A read of the host's current frame the engine thread waits for (readStoppedFrame)
struct HostRead {
    std::atomic<uint32_t> done { 0 };
    uint8_t* pixels { nullptr };
    int width { 0 };
    int height { 0 };
    int stop { 0 };

    ~HostRead() { free(pixels); }
};

static Lock hostReadsLock;
static HashMap<int, std::shared_ptr<HostRead>>& hostReads() WTF_REQUIRES_LOCK(hostReadsLock)
{
    static NeverDestroyed<HashMap<int, std::shared_ptr<HostRead>>> reads;
    return reads;
}

void MediaPlayerPrivateWasm::hostReadDone(int request, uint8_t* pixels, int width, int height, int stop)
{
    std::shared_ptr<HostRead> read;
    {
        Locker locker { hostReadsLock };
        read = hostReads().take(request);
    }
    // Nobody waits any more
    if (!read) {
        free(pixels);
        return;
    }
    read->pixels = pixels;
    read->width = width;
    read->height = height;
    read->stop = stop;
    read->done.store(1);
    emscripten_futex_wake(&read->done, INT_MAX);
}

static ASCIILiteral preloadName(MediaPlayer::Preload preload)
{
    switch (preload) {
    case MediaPlayer::Preload::None: return "none"_s;
    case MediaPlayer::Preload::MetaData: return "metadata"_s;
    case MediaPlayer::Preload::Auto: return "auto"_s;
    }
    return "auto"_s;
}

// Remembers the host's answers: every question goes synchronously through the
// main thread and waits until the host has time (on CNN ad scripts asked so
// often that the engine waited almost 1 s). The answers never change.
static Lock hostAnswersLock;

static HashMap<String, int>& hostAnswers() WTF_REQUIRES_LOCK(hostAnswersLock)
{
    static NeverDestroyed<HashMap<String, int>> answers;
    return answers;
}

template<typename Ask>
static int cachedHostAnswer(const String& key, Ask&& ask)
{
    {
        Locker locker { hostAnswersLock };
        auto it = hostAnswers().find(key);
        if (it != hostAnswers().end())
            return it->value;
    }
    debugLog("Media: asking the host synchronously (%s)", key.utf8().data());
    int answer = ask();
    Locker locker { hostAnswersLock };
    hostAnswers().set(key.isolatedCopy(), answer);
    return answer;
}

// Has frequent questions answered at start, asynchronously: the first
// synchronous question otherwise waited in the middle of loading until the
// main thread was free (CNN: 0.5 s at canPlayType). Types like in Modernizr
// and common players.
static void prefetchHostAnswers()
{
    emscripten_proxy_async(emscripten_proxy_get_system_queue(), emscripten_main_runtime_thread_id(), [](void*) {
        blJsPrefetchHostAnswers();
    }, nullptr);
}

// MSE: can the MediaSource of the host browser do that? (synchronous)
static bool hostMediaSourceSupports(const String& type)
{
    return cachedHostAnswer(makeString("mse:"_s, type), [&] {
        auto utf8 = type.utf8();
        return MAIN_THREAD_EM_ASM_INT({
            try {
                var Source = self.MediaSource || self.ManagedMediaSource;
                return Source && Source.isTypeSupported(UTF8ToString($0)) ? 1 : 0;
            } catch (e) {
                return 0;
            }
        }, utf8.data());
    });
}

bool MediaPlayerPrivateWasm::isStreamingManifest(const ContentType& type)
{
    auto container = type.containerType();
    auto slash = container.find('/');
    if (slash == notFound)
        return false;
    auto subtype = StringView { container }.substring(slash + 1);
    return equalLettersIgnoringASCIICase(subtype, "vnd.apple.mpegurl"_s)
        || equalLettersIgnoringASCIICase(subtype, "mpegurl"_s)
        || equalLettersIgnoringASCIICase(subtype, "x-mpegurl"_s)
        || equalLettersIgnoringASCIICase(container, "application/dash+xml"_s);
}

bool MediaPlayerPrivateWasm::takesType(PlatformMediaDecodingType platformType, const ContentType& type)
{
    switch (platformType) {
    case PlatformMediaDecodingType::MediaStream:
#if ENABLE(MEDIA_STREAM)
        // Without the media feature too: a stream needs no host <video>
        return true;
#else
        return false;
#endif
    case PlatformMediaDecodingType::FileOrHLS:
        // The host <video> gets exactly one resource through the media service worker, the
        // playlists and segments a manifest names would not go through the engine's network.
        // Pages then stream through MSE (hls.js, video.js VHS, Shaka), as on Firefox
        return featureEnabled(Feature::Media) && !isStreamingManifest(type);
    case PlatformMediaDecodingType::MediaSource: {
#if ENABLE(MEDIA_SOURCE)
        if (!featureEnabled(Feature::Media))
            return false;
        auto container = type.containerType().convertToASCIILowercase();
        return container == "video/mp4"_s || container == "audio/mp4"_s || container == "video/webm"_s || container == "audio/webm"_s;
#else
        return false;
#endif
    }
    }
    return false;
}

bool MediaPlayerPrivateWasm::supportsMediaSourceType(const ContentType& type)
{
    return takesType(PlatformMediaDecodingType::MediaSource, type) && hostMediaSourceSupports(type.raw());
}

// Can the host browser play that? (synchronous through the main thread)
static MediaPlayer::SupportsType hostCanPlayType(const String& type)
{
    int result = cachedHostAnswer(makeString("play:"_s, type), [&] {
        auto utf8 = type.utf8();
        return MAIN_THREAD_EM_ASM_INT({
            try {
                var answer = document.createElement('video').canPlayType(UTF8ToString($0));
                return answer === 'probably' ? 2 : answer === 'maybe' ? 1 : 0;
            } catch (e) {
                return 0;
            }
        }, utf8.data());
    });
    return result == 2 ? MediaPlayer::SupportsType::IsSupported : result == 1 ? MediaPlayer::SupportsType::MayBeSupported : MediaPlayer::SupportsType::IsNotSupported;
}

// srcObject = MediaStream: then there is no host <video>
#if ENABLE(MEDIA_STREAM)
#define BL_IF_STREAM(...) if (m_stream) { __VA_ARGS__; }
#else
#define BL_IF_STREAM(...)
#endif

class MediaPlayerFactoryWasm final : public MediaPlayerFactory {
    WTF_MAKE_TZONE_ALLOCATED_INLINE(MediaPlayerFactoryWasm);
    WTF_OVERRIDE_DELETE_FOR_CHECKED_PTR(MediaPlayerFactoryWasm);
private:
    MediaPlayerEnums::MediaEngineIdentifier identifier() const final { return MediaPlayerEnums::MediaEngineIdentifier::Wasm; }

    Ref<MediaPlayerPrivateInterface> createMediaEnginePlayer(MediaPlayer& player) const final
    {
        return adoptRef(*new MediaPlayerPrivateWasm(player));
    }

    void getSupportedTypes(HashSet<String>& types) const final
    {
        if (!featureEnabled(Feature::Media))
            return;
        for (auto type : { "video/mp4"_s, "video/webm"_s, "video/ogg"_s, "audio/mp4"_s, "audio/mpeg"_s, "audio/mp3"_s,
            "audio/aac"_s, "audio/ogg"_s, "audio/webm"_s, "audio/wav"_s, "audio/flac"_s, "video/quicktime"_s })
            types.add(type);
    }

    MediaPlayer::SupportsType supportsTypeAndCodecs(const MediaEngineSupportParameters& parameters) const final
    {
        auto platformType = parameters.platformType;
        // With an address WebCore asks for a load, a <source> for example: like in Chromium and Firefox the
        // type then counts as in canPlayType, also at the address of a MediaSource. Without one it is
        // MediaSource.isTypeSupported, which Chromium refuses for a container without codecs.
        if (platformType == PlatformMediaDecodingType::MediaSource && !parameters.url.isEmpty())
            platformType = PlatformMediaDecodingType::FileOrHLS;
        if (!MediaPlayerPrivateWasm::takesType(platformType, parameters.type))
            return MediaPlayer::SupportsType::IsNotSupported;
        if (platformType == PlatformMediaDecodingType::MediaStream)
            return MediaPlayer::SupportsType::IsSupported;
        if (platformType == PlatformMediaDecodingType::MediaSource)
            return MediaPlayerPrivateWasm::supportsMediaSourceType(parameters.type) ? MediaPlayer::SupportsType::IsSupported : MediaPlayer::SupportsType::IsNotSupported;
        if (parameters.type.isEmpty())
            return MediaPlayer::SupportsType::MayBeSupported;
        auto answer = hostCanPlayType(parameters.type.raw());
        // Only guessed from the extension (e.g. .mov): the host browser
        // detects the format itself when loading
        if (answer == MediaPlayer::SupportsType::IsNotSupported && parameters.type.typeWasInferredFromExtension())
            return MediaPlayer::SupportsType::MayBeSupported;
        return answer;
    }
};

void MediaPlayerPrivateWasm::registerMediaEngine(MediaEngineRegistrar registrar)
{
    registrar(makeUnique<MediaPlayerFactoryWasm>());
    if (featureEnabled(Feature::Media))
        prefetchHostAnswers();
}

MediaPlayerPrivateWasm::MediaPlayerPrivateWasm(MediaPlayer& player)
    : m_player(player)
    , m_id(nextPlayerId++)
{
    players().add(m_id, *this);
}

MediaPlayerPrivateWasm::~MediaPlayerPrivateWasm()
{
    players().remove(m_id);
#if ENABLE(MEDIA_STREAM)
    if (m_stream) {
        m_stream->stop();
        return;
    }
#endif
    send("destroy"_s);
}

String MediaPlayerPrivateWasm::referrer() const
{
    if (RefPtr player = m_player.get())
        return player->referrer();
    return { };
}

RefPtr<Document> MediaPlayerPrivateWasm::document() const
{
    RefPtr player = m_player.get();
    RefPtr loader = player ? player->cachedResourceLoader() : nullptr;
    return loader ? loader->document() : nullptr;
}

String MediaPlayerPrivateWasm::httpCachePartition() const
{
    RefPtr document = this->document();
    return document ? HttpCache::partition(*document) : String { };
}

bool MediaPlayerPrivateWasm::isSameSite() const
{
    RefPtr document = this->document();
    return document && document->isSameSiteForCookies(m_url);
}

void MediaPlayerPrivateWasm::send(ASCIILiteral type, const String& json)
{
    notifyMedia(m_id, type, json);
}

void MediaPlayerPrivateWasm::setNetworkState(MediaPlayer::NetworkState state)
{
    if (m_networkState == state)
        return;
    m_networkState = state;
    if (RefPtr player = m_player.get())
        player->networkStateChanged();
}

// A src whose type (also guessed from the extension, .m3u8) the engine does not take: WebCore
// still loads it with the only engine there is (MediaPlayer::loadWithNextMediaEngine tries every
// engine in the end). The host <video> must not get it: iPhone Safari's native HLS stays at
// NETWORK_LOADING without an error, its playlists and segments outside the engine's network.
void MediaPlayerPrivateWasm::load(const URL& url, const LoadOptions& options)
{
    if (!options.contentType.isEmpty() && !takesType(PlatformMediaDecodingType::FileOrHLS, options.contentType)) {
        m_url = url;
        setNetworkState(MediaPlayer::NetworkState::FormatError);
        return;
    }
    load(url.string());
}

void MediaPlayerPrivateWasm::sourceNotSupported()
{
    if (m_networkState >= MediaPlayer::NetworkState::FormatError)
        return;
    send("destroy"_s);
    setNetworkState(MediaPlayer::NetworkState::FormatError);
}

// http: media in a page of https: loads from https:, like in other browsers and like images
// (https://www.w3.org/TR/mixed-content/#upgrade-algorithm). Other ports do so in CachedResourceLoader
static URL withoutMixedContent(const URL& url, Document* document)
{
    RefPtr frame = document ? document->frame() : nullptr;
    if (!frame || !MixedContentChecker::shouldUpgradeInsecureContent(*frame, MixedContentChecker::IsUpgradable::Yes, url, FetchOptions::Destination::Video, Initiator::EmptyString))
        return url;
    ResourceRequest request { URL { url } };
    upgradeInsecureResourceRequestIfNeeded(request, *document, ContentSecurityPolicy::AlwaysUpgradeRequest::Yes);
    return request.url();
}

void MediaPlayerPrivateWasm::load(const String& urlString)
{
    m_url = withoutMixedContent(URL { urlString }, document().get());
    // A load without a type lands here too (the engine stays registered for MediaStream)
    if (!featureEnabled(Feature::Media)) {
        setNetworkState(MediaPlayer::NetworkState::FormatError);
        return;
    }
    // MediaFetch delivers blob: and data: from these bytes, even after revokeObjectURL
    m_blob = nullptr;
    if (m_url.protocolIsBlob())
        m_blob = blobRegistry()->blobRegistryImpl()->blobDataFromURL(m_url);
    else if (m_url.protocolIsData()) {
        if (auto decoded = DataURLDecoder::decode(m_url, DataURLDecoder::ShouldValidatePadding::No)) {
            m_blob = BlobData::create(decoded->contentType);
            m_blob->appendData(DataSegment::create(WTF::move(decoded->data)));
        }
    }
    if (!m_url.protocolIsInHTTPFamily() && !m_blob) {
        setNetworkState(MediaPlayer::NetworkState::FormatError);
        return;
    }
    RefPtr player = m_player.get();
    // A player with a document has the loader of its element
    m_crossOriginMode = document() ? static_cast<MediaResourceLoader&>(player->mediaResourceLoader().get()).crossOriginMode() : String { };
    m_hasForeignData = false;
    bool muted = player && player->muted();
    double volume = player ? player->volume() : 1;
    // A new host <video>, without a frame and its counts at 0
    setHostHasFrame(false);
    frameOutdated();
    startOverlay();
    m_hostQuality = std::nullopt;
    send("create"_s, makeString("{\"muted\":"_s, muted ? "true"_s : "false"_s, ",\"volume\":"_s, volume,
        ",\"rate\":"_s, m_rate, ",\"preload\":\""_s, preloadName(m_preload), "\",\"hidden\":"_s, m_pageIsVisible ? "false"_s : "true"_s,
        ",\"overlay\":"_s, hasOverlay() ? "true"_s : "false"_s, '}'));
    setNetworkState(MediaPlayer::NetworkState::Loading);
}

void MediaPlayerPrivateWasm::setPreload(MediaPlayer::Preload preload)
{
    if (preload == m_preload)
        return;
    m_preload = preload;
    // Only remember before load(); MSE and MediaStream know no preload
    BL_IF_STREAM(return)
    if (m_url.isEmpty() || m_isMediaSource)
        return;
    send("preload"_s, makeString("{\"preload\":\""_s, preloadName(preload), "\"}"_s));
}

// play() or autoplay: load everything like AVFoundation
void MediaPlayerPrivateWasm::prepareToPlay()
{
    setPreload(MediaPlayer::Preload::Auto);
}

#if ENABLE(MEDIA_SOURCE)
// MSE: the host <video> gets its own MediaSource, the data comes through
// MediaSourcePrivateWasm/SourceBufferPrivateWasm
void MediaPlayerPrivateWasm::load(const URL& url, const LoadOptions&, MediaSourcePrivateClient& client)
{
    m_url = url;
    if (!featureEnabled(Feature::Media)) {
        setNetworkState(MediaPlayer::NetworkState::FormatError);
        return;
    }
    m_isMediaSource = true;
    RefPtr player = m_player.get();
    bool muted = player && player->muted();
    double volume = player ? player->volume() : 1;
    // Create the host player first, the SourceBuffers come right after. A new host <video>,
    // without a frame and its counts at 0
    setHostHasFrame(false);
    frameOutdated();
    startOverlay();
    m_hostQuality = std::nullopt;
    send("create"_s, makeString("{\"mse\":true,\"muted\":"_s, muted ? "true"_s : "false"_s, ",\"volume\":"_s, volume, ",\"rate\":"_s, m_rate,
        ",\"hidden\":"_s, m_pageIsVisible ? "false"_s : "true"_s, ",\"overlay\":"_s, hasOverlay() ? "true"_s : "false"_s, '}'));
    setNetworkState(MediaPlayer::NetworkState::Loading);
    if (RefPtr existing = client.mediaSourcePrivate(); existing && existing->platformType() == MediaPlatformType::Wasm) {
        // Reuse (e.g. after a player change): the host starts over
        m_mediaSource = static_cast<MediaSourcePrivateWasm*>(existing.get());
        m_mediaSource->setPlayer(this);
        client.reOpen();
    } else
        m_mediaSource = MediaSourcePrivateWasm::create(*this, client);
}

void MediaPlayerPrivateWasm::readyStateFromMediaSourceChanged()
{
    if (RefPtr player = m_player.get())
        player->readyStateChanged();
}

void MediaPlayerPrivateWasm::characteristicsFromMediaSourceChanged()
{
    if (RefPtr player = m_player.get())
        player->characteristicChanged();
}

void MediaPlayerPrivateWasm::mediaSourceHasRetrievedAllData()
{
    setNetworkState(MediaPlayer::NetworkState::Loaded);
}
#endif

#if ENABLE(MEDIA_STREAM)
// srcObject = MediaStream: frames come from WebCore (camera, screen, canvas),
// there is no host <video>
void MediaPlayerPrivateWasm::load(MediaStreamPrivate& stream)
{
    m_stream = MediaStreamPlayback::create(*this, stream);
    m_streamStart = MonotonicTime::now();
    m_duration = MediaTime::positiveInfiniteTime();
    setNetworkState(MediaPlayer::NetworkState::Idle);
    streamChanged();
}
#endif

void MediaPlayerPrivateWasm::streamChanged()
{
#if ENABLE(MEDIA_STREAM)
    if (!m_stream)
        return;
    auto& stream = m_stream->stream();
    m_hasVideo = stream.hasVideo();
    m_hasAudio = stream.hasAudio();
    // Sound only: ready right away, with video only with the first frame
    auto state = !m_hasVideo || m_stream->currentFrame() ? MediaPlayer::ReadyState::HaveEnoughData : MediaPlayer::ReadyState::HaveMetadata;
    RefPtr player = m_player.get();
    if (state != m_readyState) {
        m_readyState = state;
        if (player)
            player->readyStateChanged();
    }
    if (player)
        player->characteristicChanged();
#endif
}

void MediaPlayerPrivateWasm::streamFrameAvailable()
{
#if ENABLE(MEDIA_STREAM)
    if (!m_stream)
        return;
    RefPtr frame = m_stream->currentFrame();
    if (!frame)
        return;
    RefPtr player = m_player.get();
    auto size = frame->presentationSize();
    if (size != m_streamSize) {
        m_streamSize = size;
        m_naturalSize = size;
        if (player)
            player->sizeChanged();
    }
    ++m_presentedFrames;
    m_frameArrival = MonotonicTime::now();
    m_frameMediaTime = currentTime().toDouble();
    if (m_readyState < MediaPlayer::ReadyState::HaveEnoughData)
        streamChanged();
    if (player)
        player->repaint();
#endif
}

void MediaPlayerPrivateWasm::activeSourceBuffersChanged()
{
    if (RefPtr player = m_player.get())
        player->activeSourceBuffersChanged();
}

void MediaPlayerPrivateWasm::mediaSourceDurationChanged()
{
    if (RefPtr player = m_player.get())
        player->durationChanged();
}

bool MediaPlayerPrivateWasm::hasVideo() const
{
#if ENABLE(MEDIA_SOURCE)
    if (m_mediaSource)
        return m_mediaSource->hasVideo();
#endif
    return m_hasVideo;
}

bool MediaPlayerPrivateWasm::hasAudio() const
{
#if ENABLE(MEDIA_SOURCE)
    if (m_mediaSource)
        return m_mediaSource->hasAudio();
#endif
    return m_hasAudio;
}

MediaTime MediaPlayerPrivateWasm::duration() const
{
#if ENABLE(MEDIA_SOURCE)
    if (m_mediaSource)
        return m_mediaSource->duration();
#endif
    return m_duration;
}

MediaPlayer::ReadyState MediaPlayerPrivateWasm::readyState() const
{
#if ENABLE(MEDIA_SOURCE)
    // What WebCore knows from the data, but not more than the host can already do
    if (m_mediaSource)
        return std::min(m_mediaSource->mediaPlayerReadyState(), std::max(m_readyState, MediaPlayer::ReadyState::HaveMetadata));
#endif
    return m_readyState;
}

void MediaPlayerPrivateWasm::cancelLoad()
{
    BL_IF_STREAM(return)
    send("destroy"_s);
}

bool MediaPlayerPrivateWasm::hasAvailableVideoFrame() const
{
    BL_IF_STREAM(return !!m_stream->currentFrame())
    // Overlay: the host <video> shows the frame itself once it has one
    return m_frame || (hasOverlay() && m_hostHasFrame);
}

void MediaPlayerPrivateWasm::play()
{
    BL_IF_STREAM(m_paused = false; m_stream->setAudioState(true, m_streamVolume, m_streamMuted); return)
    m_hostTime = currentTime().toDouble();
    m_hostTimeStamp = MonotonicTime::now();
    m_paused = false;
    m_ended = false;
    m_loopRestart = false;
    sendPlaying(true);
}

void MediaPlayerPrivateWasm::pause()
{
    BL_IF_STREAM(m_paused = true; m_stream->setAudioState(false, m_streamVolume, m_streamMuted); return)
    m_hostTime = currentTime().toDouble();
    m_hostTimeStamp = MonotonicTime::now();
    m_paused = true;
    m_loopRestart = false;
    frameOutdated();
    sendPlaying(false);
}

void MediaPlayerPrivateWasm::sendPlaying(bool playing)
{
    send(playing ? "play"_s : "pause"_s, makeString("{\"command\":"_s, ++m_playCommand, '}'));
}

MediaTime MediaPlayerPrivateWasm::currentTime() const
{
    BL_IF_STREAM(return MediaTime::createWithDouble((MonotonicTime::now() - m_streamStart).seconds()))
    double time = m_hostTime;
    // Count on ourselves between two messages from the host
    if (!m_paused && !m_seeking && !m_ended && m_readyState >= MediaPlayer::ReadyState::HaveFutureData)
        time += (MonotonicTime::now() - m_hostTimeStamp).seconds() * m_rate;
    if (auto duration = this->duration(); duration.isValid() && duration.isFinite()) {
        // Only the host ends the playback. At the duration WebCore takes it as ended and pauses the
        // player: a host a few frames behind then stops before its last frame and never reports the end
        double end = duration.toDouble();
        time = m_ended ? end : std::min(time, m_paused || m_seeking ? end : end - 0.001);
    }
    return MediaTime::createWithDouble(std::max(0.0, time));
}

Ref<MediaTimePromise> MediaPlayerPrivateWasm::seekToTarget(const SeekTarget& target)
{
    if (auto previous = std::exchange(m_seekPromise, std::nullopt))
        previous->reject(PlatformMediaError::Cancelled);
    m_seeking = true;
    m_ended = false;
    m_hostTime = target.time.toDouble();
    m_hostTimeStamp = MonotonicTime::now();
    m_seekPromise.emplace(PlatformMediaError::Cancelled);
    Ref promise = m_seekPromise->promise();
#if ENABLE(MEDIA_SOURCE)
    if (m_mediaSource) {
        // First wait until WebCore has the data for the target time
        m_mediaSource->waitForTarget(target)->whenSettled(RunLoop::currentSingleton(), [weakThis = WeakPtr { *this }](auto&& result) {
            RefPtr protectedThis = weakThis.get();
            if (!protectedThis)
                return;
            if (!result) {
                if (auto promise = std::exchange(protectedThis->m_seekPromise, std::nullopt))
                    promise->reject(result.error());
                return;
            }
            protectedThis->m_hostTime = result->toDouble();
            protectedThis->m_mediaSource->reenqueueMediaForTime(*result);
            protectedThis->seekHost(*result);
        });
        return promise;
    }
#endif
    seekHost(target.time);
    return promise;
}

void MediaPlayerPrivateWasm::seekHost(const MediaTime& time)
{
    send("seek"_s, makeString("{\"time\":"_s, time.toDouble(), '}'));
}

void MediaPlayerPrivateWasm::setRate(float rate)
{
    BL_IF_STREAM(return)
    m_hostTime = currentTime().toDouble();
    m_hostTimeStamp = MonotonicTime::now();
    m_rate = rate;
    send("rate"_s, makeString("{\"rate\":"_s, rate, '}'));
}

void MediaPlayerPrivateWasm::setVolume(float volume)
{
    // Remember also before loading (WebCore sets it when creating the player)
    m_streamVolume = volume;
    BL_IF_STREAM(m_stream->setAudioState(!m_paused, volume, m_streamMuted); return)
    send("volume"_s, makeString("{\"volume\":"_s, volume, '}'));
}

void MediaPlayerPrivateWasm::setMuted(bool muted)
{
    m_streamMuted = muted;
    BL_IF_STREAM(m_stream->setAudioState(!m_paused, m_streamVolume, muted); return)
    send("muted"_s, makeString("{\"muted\":"_s, muted ? "true"_s : "false"_s, '}'));
}

void MediaPlayerPrivateWasm::setPreservesPitch(bool preservesPitch)
{
    BL_IF_STREAM(return)
    send("pitch"_s, makeString("{\"preservesPitch\":"_s, preservesPitch ? "true"_s : "false"_s, '}'));
}

bool MediaPlayerPrivateWasm::didLoadingProgress() const
{
    auto end = m_buffered.length() ? m_buffered.maximumBufferedTime() : MediaTime::zeroTime();
    bool progressed = end != m_lastBufferedEnd;
    m_lastBufferedEnd = end;
    return progressed;
}

void MediaPlayerPrivateWasm::setPresentationSize(const IntSize& size)
{
    BL_IF_STREAM(return)
    if (size == m_presentationSize)
        return;
    m_presentationSize = size;
    send("size"_s, makeString("{\"width\":"_s, size.width(), ",\"height\":"_s, size.height(), '}'));
}

// Hidden page: the host sends no frames, the sound keeps playing
void MediaPlayerPrivateWasm::setPageIsVisible(bool visible)
{
    if (visible == m_pageIsVisible)
        return;
    m_pageIsVisible = visible;
    BL_IF_STREAM(return)
    send("visible"_s, visible ? "{\"visible\":true}"_s : "{\"visible\":false}"_s);
}

void MediaPlayerPrivateWasm::paint(GraphicsContext& context, const FloatRect& rect)
{
#if ENABLE(MEDIA_STREAM)
    if (m_stream) {
        if (RefPtr frame = m_stream->currentFrame(); frame && !context.paintingDisabled())
            context.drawVideoFrame(*frame, rect, ImageOrientation::Orientation::None, true);
        return;
    }
#endif
    if (context.paintingDisabled())
        return;
    // The CPU paints the view: the hole, once the host has a frame (as in updateOverlayBuffer)
    if (hasOverlay() && VideoOverlay::isPainting()) {
        if (m_hostHasFrame)
            VideoOverlay::paint(m_id, *context.platformContext(), rect);
        return;
    }
    // Overlay: snapshots paint the video into a context
    framesWanted();
    if (!m_frame)
        return;
    context.drawNativeImage(*m_frame, rect, FloatRect { { }, m_frame->size() });
}

// canvas.drawImage(video) and createImageBitmap(video)
void MediaPlayerPrivateWasm::paintCurrentFrameInContext(GraphicsContext& context, const FloatRect& rect)
{
    if (!context.paintingDisabled())
        readStoppedFrame();
    paint(context, rect);
}

RefPtr<NativeImage> MediaPlayerPrivateWasm::nativeImageForCurrentTime()
{
#if ENABLE(MEDIA_STREAM)
    if (m_stream) {
        RefPtr frame = m_stream->currentFrame();
        return frame ? frame->copyNativeImage() : nullptr;
    }
#endif
    readStoppedFrame();
    framesWanted();
    return m_frame;
}

// Frames are copied after they were shown. While the video plays the last copy is good enough, but a
// page that draws a video in its seeked or ended event (thumbnails) means the frame of that stop, and
// one that never drew it or not for a while means the one of now: the engine thread waits for it,
// once per stop, like a browser reads the frame back.
void MediaPlayerPrivateWasm::readStoppedFrame()
{
    if (!hasHostElement() || !m_readsFrame || m_seeking || m_readyState < MediaPlayer::ReadyState::HaveCurrentData || m_naturalSize.isEmpty())
        return;
    if (m_frame && m_hostCopiesFrames && !m_paused && !m_ended)
        return;
    m_readsFrame = false;

    static int nextRequest = 1;
    int request = nextRequest++;
    auto read = std::make_shared<HostRead>();
    {
        Locker locker { hostReadsLock };
        hostReads().add(request, read);
    }
    send("read"_s, makeString("{\"request\":"_s, request, '}'));
    auto deadline = MonotonicTime::now() + 1_s;
    while (!read->done.load()) {
        auto left = deadline - MonotonicTime::now();
        if (left <= 0_s) {
            debugLog("Media %d: the host did not read its frame in time", m_id);
            Locker locker { hostReadsLock };
            hostReads().remove(request);
            return;
        }
        emscripten_futex_wait(&read->done, 0, left.milliseconds());
    }
    if (read->pixels)
        setFrame(std::exchange(read->pixels, nullptr), read->width, read->height, read->stop);
}

// The video stops or starts over: until the host tells the number of that stop, no frame is known to
// belong to it
void MediaPlayerPrivateWasm::frameOutdated()
{
    m_stop = -1;
    m_readsFrame = true;
}

void MediaPlayerPrivateWasm::framesWanted()
{
    if (!hasOverlay())
        return;
    m_framesWantedUntil = MonotonicTime::now() + 2_s;
    if (!std::exchange(m_hostCopiesFrames, true))
        send("frames"_s, "{\"copy\":true}"_s);
}

// Overlay only where the compositor punches the holes (#232) or shows what the CPU painted (#768);
// once refused, frames stay copied
void MediaPlayerPrivateWasm::startOverlay()
{
    if (hasOverlay() || m_overlayRefused || !engineConfig().videoOverlay || !Compositor::isRunning())
        return;
    m_hostCopiesFrames = false;
    if (!Compositor::composites()) {
        m_paintsHole = true;
        return;
    }
    m_overlay = CoordinatedPlatformLayerBufferProxy::create();
    updateOverlayBuffer();
    if (RefPtr player = m_player.get())
        player->renderingModeChanged();
}

// The hole only once the host <video> has a frame to show: before, the video draws nothing and
// what lies under it stays visible, like in Chrome (a hole would show the host's page there), and
// damage tiles stay possible over it (an endless loading spinner over a video that never loads)
void MediaPlayerPrivateWasm::updateOverlayBuffer()
{
    if (m_paintsHole) {
        if (RefPtr player = m_player.get())
            player->repaint();
        return;
    }
    if (!m_overlay)
        return;
    if (m_hostHasFrame)
        m_overlay->setDisplayBuffer(CoordinatedPlatformLayerBufferHolePunch::create(expandedIntSize(m_naturalSize), m_id));
    else
        m_overlay->setDisplayBuffer(nullptr);
}

void MediaPlayerPrivateWasm::setHostHasFrame(bool value)
{
    if (std::exchange(m_hostHasFrame, value) != value)
        updateOverlayBuffer();
}

void MediaPlayerPrivateWasm::overlayRefused()
{
    if (!hasOverlay())
        return;
    debugLog("Media %d: no overlay, frames are copied", m_id);
    m_overlay = nullptr;
    m_paintsHole = false;
    m_overlayRefused = true;
    m_hostCopiesFrames = true;
    send("overlay"_s, "{\"overlay\":false}"_s);
    if (RefPtr player = m_player.get())
        player->renderingModeChanged();
}

void MediaPlayerPrivateWasm::hostFramePresented(double mediaTime)
{
    ++m_presentedFrames;
    m_frameArrival = MonotonicTime::now();
    m_frameMediaTime = mediaTime;
}

RefPtr<VideoFrame> MediaPlayerPrivateWasm::videoFrameForCurrentTime()
{
    BL_IF_STREAM(return m_stream->currentFrame())
    readStoppedFrame();
    framesWanted();
    SkPixmap pixmap;
    if (!m_frame || !m_frame->platformImage()->peekPixels(&pixmap))
        return nullptr;
    return VideoFrameWasm::createRGBA(pixmap.addr8(), pixmap.rowBytes(), pixmap.width(), pixmap.height(), m_frame->platformImage()->isOpaque(), MediaTime::createWithDouble(m_frameMediaTime));
}

DestinationColorSpace MediaPlayerPrivateWasm::colorSpace()
{
    return DestinationColorSpace::SRGB();
}

// RGBA with alpha that is not premultiplied (transparent VP9 and HEVC videos).
// The buffer (malloc) belongs to the frame from now on, the host never writes
// into it again. It is freed only when the last recording of the tiles lets go
// of the frame.
void MediaPlayerPrivateWasm::setFrame(uint8_t* pixels, int width, int height, int stop)
{
    size_t rowBytes = static_cast<size_t>(width) * 4;
    auto info = SkImageInfo::Make(width, height, kRGBA_8888_SkColorType, kUnpremul_SkAlphaType);
    m_frame = NativeImage::create(SkImages::RasterFromData(info, SkData::MakeFromMalloc(pixels, rowBytes * height), rowBytes));
    m_frameStop = stop;
}

// The host sends the next frame only after "frame": never more than one on its way.
void MediaPlayerPrivateWasm::hostFrame(uint8_t* pixels, int width, int height, int stop)
{
    send("frame"_s);
    // It was on its way while readStoppedFrame got a later one
    if (stop < m_frameStop) {
        free(pixels);
        return;
    }
    setFrame(pixels, width, height, stop);
    if (stop == m_stop)
        m_readsFrame = false;
    // Overlay: frames only for their readers, the host shows the video itself
    if (hasOverlay()) {
        if (m_hostCopiesFrames && MonotonicTime::now() > m_framesWantedUntil) {
            m_hostCopiesFrames = false;
            m_readsFrame = true;
            send("frames"_s, "{\"copy\":false}"_s);
        }
        return;
    }
    ++m_presentedFrames;
    m_frameArrival = MonotonicTime::now();
    m_frameMediaTime = currentTime().toDouble();
    if (RefPtr player = m_player.get())
        player->repaint();
}

std::optional<VideoFrameMetadata> MediaPlayerPrivateWasm::videoFrameMetadata()
{
    // Overlay: the frames the host showed, mostly without a copy
    if ((!m_frame && !hasOverlay()) || m_presentedFrames == m_lastMetadataFrame)
        return std::nullopt;
    m_lastMetadataFrame = m_presentedFrames;
    VideoFrameMetadata metadata;
    // Raw MonotonicTime seconds, HTMLVideoElement converts them to the page's time
    metadata.presentationTime = m_frameArrival.secondsSinceEpoch().seconds();
    metadata.expectedDisplayTime = (m_frameArrival + 16_ms).secondsSinceEpoch().seconds();
    auto size = m_frame ? m_frame->size() : expandedIntSize(m_naturalSize);
    metadata.width = size.width();
    metadata.height = size.height();
    metadata.mediaTime = m_frameMediaTime;
    metadata.presentedFrames = m_presentedFrames;
    return metadata;
}

// The host <video> decodes and shows the frames (also when they are copied), so its counts are
// the ones adaptive players need; srcObject = MediaStream has none, there the frames the page got
std::optional<VideoPlaybackQualityMetrics> MediaPlayerPrivateWasm::videoPlaybackQualityMetrics()
{
    if (m_hostQuality)
        return m_hostQuality;
    VideoPlaybackQualityMetrics metrics;
    metrics.totalVideoFrames = m_presentedFrames;
    return metrics;
}

static MediaPlayer::ReadyState readyStateFromHost(int value)
{
    switch (value) {
    case 1: return MediaPlayer::ReadyState::HaveMetadata;
    case 2: return MediaPlayer::ReadyState::HaveCurrentData;
    case 3: return MediaPlayer::ReadyState::HaveFutureData;
    case 4: return MediaPlayer::ReadyState::HaveEnoughData;
    default: return MediaPlayer::ReadyState::HaveNothing;
    }
}

// State of the host <video> (the host sends everything on every change)
void MediaPlayerPrivateWasm::hostEvent(const String& json)
{
    RefPtr value = JSON::Value::parseJSON(json);
    RefPtr object = value ? value->asObject() : nullptr;
    if (!object)
        return;
    RefPtr player = m_player.get();
    if (!player)
        return;
    Ref protectedThis { *this };
    auto type = object->getString("type"_s);

    if (type == "error"_s) {
        auto code = object->getInteger("code"_s).value_or(4);
        setNetworkState(code == 2 ? MediaPlayer::NetworkState::NetworkError : code == 3 ? MediaPlayer::NetworkState::DecodeError : MediaPlayer::NetworkState::FormatError);
        return;
    }

    auto time = object->getDouble("time"_s).value_or(m_hostTime);
    // Seek (not just normal progress): WebCore has to know
    bool jumped = std::abs(time - currentTime().toDouble()) > 0.5;
    bool moved = std::exchange(m_hostTime, time) != time;
    m_hostTimeStamp = MonotonicTime::now();

    if (auto stop = object->getInteger("stop"_s); stop && *stop != m_stop) {
        m_stop = *stop;
        m_readsFrame = m_frameStop != m_stop;
    }

    if (type == "seeked"_s) {
        m_seeking = false;
        if (auto promise = std::exchange(m_seekPromise, std::nullopt))
            promise->resolve(MediaTime::createWithDouble(time));
        player->timeChanged();
    }

    if (auto duration = object->getDouble("duration"_s); duration && !m_isMediaSource) {
        // -1: infinite (live stream)
        auto newDuration = *duration < 0 || std::isinf(*duration) ? MediaTime::positiveInfiniteTime() : std::isnan(*duration) ? MediaTime::invalidTime() : MediaTime::createWithDouble(*duration);
        if (newDuration != m_duration) {
            m_duration = newDuration;
            m_seekable = m_duration.isValid() && m_duration.isFinite() ? PlatformTimeRanges { MediaTime::zeroTime(), m_duration } : PlatformTimeRanges { };
            player->durationChanged();
        }
    }

    FloatSize size { static_cast<float>(object->getDouble("width"_s).value_or(0)), static_cast<float>(object->getDouble("height"_s).value_or(0)) };
    bool hasVideo = object->getBoolean("hasVideo"_s).value_or(m_hasVideo);
    bool hasAudio = object->getBoolean("hasAudio"_s).value_or(m_hasAudio);
    if (size != m_naturalSize) {
        m_naturalSize = size;
        updateOverlayBuffer();
        player->sizeChanged();
    }
    if (hasVideo != m_hasVideo || hasAudio != m_hasAudio) {
        m_hasVideo = hasVideo;
        m_hasAudio = hasAudio;
        player->characteristicChanged();
    }

    if (RefPtr quality = object->getArray("quality"_s); quality && quality->length() == 3) {
        auto count = [&](size_t index) { return static_cast<uint32_t>(std::max(0.0, quality->get(index)->asDouble().value_or(0))); };
        m_hostQuality = VideoPlaybackQualityMetrics { };
        m_hostQuality->totalVideoFrames = count(0);
        m_hostQuality->droppedVideoFrames = count(1);
        m_hostQuality->corruptedVideoFrames = count(2);
    }

    if (RefPtr ranges = object->getArray("buffered"_s)) {
        PlatformTimeRanges buffered;
        for (size_t i = 0; i + 1 < ranges->length(); i += 2) {
            auto start = ranges->get(i)->asDouble().value_or(0);
            auto end = ranges->get(i + 1)->asDouble().value_or(0);
            if (end > start)
                buffered.add(MediaTime::createWithDouble(start), MediaTime::createWithDouble(end));
        }
        m_buffered = WTF::move(buffered);
    }

    // The host paused itself (end, autoplay not allowed, ...), but only a report that saw the last
    // play or pause tells
    bool current = object->getInteger("command"_s).value_or(0) == static_cast<int>(m_playCommand);
    bool paused = current ? object->getBoolean("paused"_s).value_or(m_paused) : m_paused;
    bool ended = object->getBoolean("ended"_s).value_or(false);
    bool endedNow = ended && !m_ended;
    m_ended = ended;
    // With loop the host <video> (which has no loop itself) pauses at the end, but WebCore only
    // seeks back to the start (timeChanged) and expects the playback to go on, like
    // MediaPlayerPrivateGStreamer::didEnd. Pause reports of the host until it plays again
    // belong to that end.
    if (ended && !m_paused && !m_loopRestart && player->isLooping()) {
        m_loopRestart = true;
        sendPlaying(true);
    }
    if (m_loopRestart) {
        if (!paused && !ended)
            m_loopRestart = false;
        paused = false;
    }
    if (paused != m_paused) {
        m_paused = paused;
        player->playbackStateChanged();
    }

    // Not from the ready state: a host that waits for play() counts as ready before its first frame
    // (iOS). Once it has one it keeps showing a frame while it seeks or waits for data
    bool firstFrame = !m_hostHasFrame && object->getBoolean("frame"_s).value_or(false);
    if (firstFrame)
        setHostHasFrame(true);
    auto readyState = readyStateFromHost(object->getInteger("readyState"_s).value_or(0));
    if (readyState != m_readyState) {
        m_readyState = readyState;
        player->readyStateChanged();
    }
    if (firstFrame)
        player->firstVideoFrameAvailable();

    if (m_networkState < MediaPlayer::NetworkState::FormatError && !m_isMediaSource) {
        bool loading = object->getBoolean("loading"_s).value_or(true);
        setNetworkState(m_readyState >= MediaPlayer::ReadyState::HaveEnoughData && !loading ? MediaPlayer::NetworkState::Idle : MediaPlayer::NetworkState::Loading);
    }

    // The host paused a moment before or after the page counted: its frame belongs to that time
    bool pausedLater = current && m_paused && !m_seeking && moved;
    if (endedNow || ((pausedLater || jumped) && type != "seeked"_s))
        player->timeChanged();
}

} // namespace BrowserLite

using namespace BrowserLite;

// From the main thread (prefetchHostAnswers): lines "question<TAB>answer"
extern "C" EMSCRIPTEN_KEEPALIVE void bl__media_host_answers(const char* text)
{
    auto lines = String::fromUTF8(text);
    Locker locker { hostAnswersLock };
    for (auto line : StringView(lines).split('\n')) {
        auto tab = line.find('\t');
        if (tab == notFound)
            continue;
        if (auto answer = parseInteger<int>(line.substring(tab + 1)))
            hostAnswers().add(line.left(tab).toString(), *answer);
    }
}
