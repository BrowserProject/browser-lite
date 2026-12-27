// <video>/<audio> for browser-lite.
//
// Playback happens in a hidden <video> of the host browser (it can play all of
// its formats). The host fetches the data through a service worker from the
// engine, which loads it with curl through the transport (range requests,
// piece by piece), blob: and data: from memory. With compositing the host shows
// its <video> behind the view canvas where the compositor punches a hole into
// the page (#232, VideoOverlay.cpp) and copies frames only while the page reads
// them (canvas, WebGL, VideoFrame); otherwise it copies every frame into WASM
// memory and the engine paints them at the right place of the page (#217).
// The sound comes directly from the host <video>.
#pragma once

#include <WebCore/BlobData.h>
#include <WebCore/CoordinatedPlatformLayerBufferProxy.h>
#include <WebCore/MediaPlayerPrivate.h>
#include <WebCore/PlatformMediaDecodingType.h>
#include <WebCore/PlatformTimeRanges.h>
#include <WebCore/VideoFrameMetadata.h>
#include <WebCore/VideoPlaybackQualityMetrics.h>
#include <wtf/MonotonicTime.h>
#include <wtf/RefCounted.h>
#include <wtf/WeakPtr.h>

namespace WebCore {
class ContentType;
class Document;
class HTMLMediaElement;
}

namespace BrowserLite {

class MediaSourcePrivateWasm;
class MediaStreamPlayback;

class MediaPlayerPrivateWasm final
    : public WebCore::MediaPlayerPrivateInterface
    , public CanMakeWeakPtr<MediaPlayerPrivateWasm>
    , public RefCounted<MediaPlayerPrivateWasm> {
public:
    explicit MediaPlayerPrivateWasm(WebCore::MediaPlayer&);
    ~MediaPlayerPrivateWasm();

    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

    static void registerMediaEngine(WebCore::MediaEngineRegistrar);
    static MediaPlayerPrivateWasm* fromId(int);
    // Host player for Picture in picture and Copy video frame, 0 without a host element.
    static int hostPlayerId(WebCore::HTMLMediaElement&);
    // The part of a type question the engine answers itself: the media feature and for MSE a
    // container our parsers know. The host browser answers for the codecs: synchronously for
    // canPlayType and isTypeSupported, asynchronously for MediaCapabilities (MediaCapabilitiesWasm.cpp)
    static bool takesType(WebCore::PlatformMediaDecodingType, const WebCore::ContentType&);
    // MSE: container our parsers know and the host browser plays
    static bool supportsMediaSourceType(const WebCore::ContentType&);

    // Messages from the host (Exports.cpp)
    void hostEvent(const String& json);
    // stop: the host's number of the last stop (paused, ended, seek finished) before it was taken
    void hostFrame(uint8_t* pixels, int width, int height, int stop);
    // Answer to a "read" command, on any thread; pixels null without a frame
    static void hostReadDone(int request, uint8_t* pixels, int width, int height, int stop);
    // Overlay: the host showed a frame of its <video> (requestVideoFrameCallback data)
    void hostFramePresented(double mediaTime);
    // Overlay: the compositor cannot punch the hole straight into the view (effects, offscreen
    // surface, perspective); frames are copied from now on
    void overlayRefused();

    int id() const { return m_id; }
    // false with srcObject = MediaStream (then there is no <video> in the host)
    bool hasHostElement() const
    {
#if ENABLE(MEDIA_STREAM)
        return !m_stream;
#else
        return true;
#endif
    }
    const URL& url() const { return m_url; }
    // Bytes of blob: and data:, otherwise nullptr (loaded with curl)
    WebCore::BlobData* blob() const { return m_blob.get(); }
    String referrer() const;
    // The document of the element
    RefPtr<WebCore::Document> document() const;
    // HLS playlists and DASH manifests name further resources the player loads itself: the
    // engine plays neither (the host <video> gets exactly one resource through the media
    // service worker)
    static bool isStreamingManifest(const WebCore::ContentType&);
    // The response turned out to be a streaming manifest: MEDIA_ERR_SRC_NOT_SUPPORTED, the host
    // <video> goes away
    void sourceNotSupported();
    // HTTP cache partition of the document of the element
    String httpCachePartition() const;
    // Whether url() belongs to the site of that document (SameSite cookies)
    bool isSameSite() const;
    // The crossorigin attribute of the element at the load: null without one
    const String& crossOriginMode() const { return m_crossOriginMode; }
    // A response came from another origin than the page's and without a check
    void didReceiveForeignData() { m_hasForeignData = true; }

    // From MediaSourcePrivateWasm
    void activeSourceBuffersChanged();
    void mediaSourceDurationChanged();

    // From MediaStreamPlayback (srcObject = MediaStream)
    void streamChanged();
    void streamFrameAvailable();

private:
    constexpr WebCore::MediaPlayerType mediaPlayerType() const final { return m_isMediaSource ? WebCore::MediaPlayerType::WasmMSE : WebCore::MediaPlayerType::Wasm; }

    void load(const String&) final;
    void load(const URL&, const LoadOptions&) final;
#if ENABLE(MEDIA_SOURCE)
    void load(const URL&, const LoadOptions&, WebCore::MediaSourcePrivateClient&) final;
    void readyStateFromMediaSourceChanged() final;
    void characteristicsFromMediaSourceChanged() final;
    void mediaSourceHasRetrievedAllData() final;
#endif
#if ENABLE(MEDIA_STREAM)
    void load(WebCore::MediaStreamPrivate&) final;
#endif
    void cancelLoad() final;
    void setPreload(WebCore::MediaPlayer::Preload) final;
    void prepareToPlay() final;

    void play() final;
    void pause() final;

    WebCore::FloatSize naturalSize() const final { return m_naturalSize; }
    bool hasVideo() const final;
    bool hasAudio() const final;
    void setPageIsVisible(bool) final;

    MediaTime duration() const final;
    MediaTime currentTime() const final;
    Ref<WebCore::MediaTimePromise> seekToTarget(const WebCore::SeekTarget&) final;
    bool paused() const final { return m_paused; }

    void setRate(float) final;
    double rate() const final { return m_rate; }
    void setVolume(float) final;
    void setMuted(bool) final;
    void setPreservesPitch(bool) final;

    WebCore::MediaPlayer::NetworkState networkState() const final { return m_networkState; }
    WebCore::MediaPlayer::ReadyState readyState() const final;

    const WebCore::PlatformTimeRanges& seekable() const final { return m_seekable; }
    MediaTime maxTimeSeekable() const final { return m_duration.isFinite() ? m_duration : MediaTime::zeroTime(); }
    const WebCore::PlatformTimeRanges& buffered() const final { return m_buffered; }
    bool didLoadingProgress() const final;

    void setPresentationSize(const WebCore::IntSize&) final;
    // Element fullscreen of the <video>: webkitEnterFullscreen() and the fullscreen button of the
    // media controls, which without it is hidden inline and in fullscreen
    bool supportsFullscreen() const final { return true; }
    // Open and Save video as of the context menu: a file at an http(s) address, not MSE or a
    // stream, like WebKit's GStreamer player and Chrome's
    bool canSaveMediaData() const final { return hasHostElement() && !m_isMediaSource && m_url.protocolIsInHTTPFamily(); }
    bool supportsAcceleratedRendering() const final { return !!m_overlay; }
    PlatformLayer* platformLayer() const final { return m_overlay.get(); }
    void paint(WebCore::GraphicsContext&, const WebCore::FloatRect&) final;
    void paintCurrentFrameInContext(WebCore::GraphicsContext&, const WebCore::FloatRect&) final;
    RefPtr<WebCore::NativeImage> nativeImageForCurrentTime() final;
    // new VideoFrame(video) (WebCodecs)
    RefPtr<WebCore::VideoFrame> videoFrameForCurrentTime() final;
    WebCore::DestinationColorSpace colorSpace() final;
    bool hasAvailableVideoFrame() const final;
    // requestVideoFrameCallback: data of the newest frame, only once per frame
    std::optional<WebCore::VideoFrameMetadata> videoFrameMetadata() final;
    // getVideoPlaybackQuality()
    std::optional<WebCore::VideoPlaybackQualityMetrics> videoPlaybackQualityMetrics() final;

    // With a crossorigin attribute every response has to allow the page to read it, or the load
    // fails (MediaFetch). Without one, frames and sound of another origin are not the page's to read
    bool didPassCORSAccessCheck() const final { return !m_crossOriginMode.isNull(); }
    std::optional<bool> isCrossOrigin(const WebCore::SecurityOrigin&) const final { return m_hasForeignData; }

    void send(ASCIILiteral type, const String& json = "{}"_s);
    // play or pause for the host <video>, numbered (m_playCommand)
    void sendPlaying(bool);
    void startOverlay();
    bool hasOverlay() const { return m_overlay || m_paintsHole; }
    void updateOverlayBuffer();
    void setHostHasFrame(bool);
    // A reader of frames (canvas, WebGL, VideoFrame) in overlay mode: the host copies frames
    // until 2 s after the last read
    void framesWanted();
    void readStoppedFrame();
    void frameOutdated();
    void setFrame(uint8_t* pixels, int width, int height, int stop);
    void seekHost(const MediaTime&);
    void setNetworkState(WebCore::MediaPlayer::NetworkState);

    ThreadSafeWeakPtr<WebCore::MediaPlayer> m_player;
    const int m_id;
    URL m_url;
    RefPtr<WebCore::BlobData> m_blob;
    WebCore::MediaPlayer::Preload m_preload { WebCore::MediaPlayer::Preload::Auto };
    String m_crossOriginMode;
    bool m_hasForeignData { false };
    bool m_isMediaSource { false };
#if ENABLE(MEDIA_SOURCE)
    RefPtr<MediaSourcePrivateWasm> m_mediaSource;
#endif
#if ENABLE(MEDIA_STREAM)
    RefPtr<MediaStreamPlayback> m_stream;
    WebCore::IntSize m_streamSize;
    MonotonicTime m_streamStart;
#endif

    WebCore::MediaPlayer::NetworkState m_networkState { WebCore::MediaPlayer::NetworkState::Empty };
    WebCore::MediaPlayer::ReadyState m_readyState { WebCore::MediaPlayer::ReadyState::HaveNothing };
    bool m_paused { true };
    // Number of the last play or pause sent. The host's reports name the last one it applied: one
    // that is older still has the paused of before and must not undo the newer command (a pause of
    // WebCore that a report of the host's earlier play turned into playing with sound, #578)
    unsigned m_playCommand { 0 };
    float m_streamVolume { 1 };
    bool m_streamMuted { false };
    bool m_ended { false };
    // Looping: the host <video> stopped at the end and was told to play on
    bool m_loopRestart { false };
    bool m_hasVideo { false };
    bool m_hasAudio { false };
    double m_rate { 1 };
    MediaTime m_duration { MediaTime::invalidTime() };
    WebCore::FloatSize m_naturalSize;
    WebCore::PlatformTimeRanges m_buffered;
    WebCore::PlatformTimeRanges m_seekable;
    mutable MediaTime m_lastBufferedEnd;

    // Time from the host and when it came (in between we compute ourselves)
    double m_hostTime { 0 };
    MonotonicTime m_hostTimeStamp;
    bool m_seeking { false };
    std::optional<WebCore::MediaTimePromise::AutoRejectProducer> m_seekPromise;

    // Immutable: recordings for the tile threads hold the image themselves
    RefPtr<WebCore::NativeImage> m_frame;
    // The host's number of the last stop (paused, ended, seek finished) at its last state, -1 while a
    // new one is on its way, and the one m_frame was taken at
    int m_stop { -1 };
    int m_frameStop { 0 };
    // m_frame may be older than what the host shows: the next reader waits for that frame
    bool m_readsFrame { true };
    unsigned m_presentedFrames { 0 };
    unsigned m_lastMetadataFrame { 0 };
    MonotonicTime m_frameArrival;
    // Frame counts of the host <video> (decoded, dropped, corrupted); the host counts the frames
    // it showed but never copied into the page as dropped (media.ts)
    std::optional<WebCore::VideoPlaybackQualityMetrics> m_hostQuality;
    double m_frameMediaTime { 0 };
    WebCore::IntSize m_presentationSize;
    bool m_pageIsVisible { true };

    // Overlay (#232): the contents of the composited video layer, a hole punch buffer once the
    // host has a frame; null when frames are copied
    RefPtr<WebCore::CoordinatedPlatformLayerBufferProxy> m_overlay;
    // Overlay without WebGL (#768): painting the video clears its hole
    bool m_paintsHole { false };
    bool m_overlayRefused { false };
    bool m_hostCopiesFrames { true };
    // The host <video> has shown a frame since the last load (its readyState reached
    // HAVE_CURRENT_DATA): only then the overlay punches its hole
    bool m_hostHasFrame { false };
    MonotonicTime m_framesWantedUntil;
};

} // namespace BrowserLite
