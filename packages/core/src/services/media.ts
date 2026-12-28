import { webkitHost } from '../util.js';
import type { ViewImpl } from '../view.js';
import { FrameReader } from './frame-reader.js';
import { mediaSourceClass } from './host-apis.js';
import { FrameQuality } from './media-quality.js';
import { MediaUnlock } from './media-unlock.js';
import { installPictureInPicture } from './pip.js';
import { Service, type ServiceContext } from './service.js';
import { StoppedVideo } from './stopped-video.js';
import { placeVideo, unplaceVideo, type VideoPlacement } from './video-overlay.js';

const STATE_EVENTS = [
  'loadedmetadata',
  'durationchange',
  'loadeddata',
  'canplay',
  'canplaythrough',
  'playing',
  'play',
  'pause',
  'waiting',
  'seeking',
  'ended',
  'seeked',
  'progress',
  'resize',
  'stalled',
  'emptied',
  'ratechange',
  'suspend',
  'timeupdate',
];

interface PlayerOptions {
  hidden?: boolean;
  preload?: string;
  muted?: boolean;
  volume?: number;
  rate?: number;
  mse?: boolean;
  overlay?: boolean;
}

type Operation = (() => void) & { retry?: boolean };

// The longest a seek waits for the first data of a host that has the metadata
const FIRST_DATA_MS = 1000;

/** The parts of a host <video> that tell whether it has sound; only some browsers have each. */
interface AudioProbe {
  audioTracks?: { length: number };
  mozHasAudio?: boolean;
  webkitAudioDecodedByteCount?: number;
}

// Whether the host found an audio track. WebKit pauses video without one when its page is hidden
// (patch 0042), so a guess must err towards sound. audioTracks: Safari; mozHasAudio: Firefox;
// Chrome has only the decoded audio bytes, from the first data on: until then media without a
// picture counts as sound.
function hasAudioTrack(video: HTMLVideoElement): boolean {
  if (video.readyState < HTMLMediaElement.HAVE_METADATA) return false;
  const probe = video as HTMLVideoElement & AudioProbe;
  if (probe.audioTracks) return probe.audioTracks.length > 0;
  if (typeof probe.mozHasAudio === 'boolean') return probe.mozHasAudio;
  if (typeof probe.webkitAudioDecodedByteCount === 'number')
    return probe.webkitAudioDecodedByteCount > 0 || !video.videoWidth;
  return true;
}

/** Media of the browser instance: hidden <video> elements of the host, one per engine player. */
export interface MediaHost {
  readonly ctx: ServiceContext;
  readonly container: HTMLElement;
  readonly players: Map<number, Player>;
  readonly unlock: MediaUnlock;
  readonly frames: FrameReader;
  /** Stops of all players so far, so that also a new <video> of a player has higher numbers. */
  stops: number;
  mediaUrl(player: number): string;
  view(id: number): ViewImpl | undefined;
}

/**
 * One engine media player: a <video> of the host plays it. Its bytes come through the service
 * worker from the engine (or MSE commands). With the overlay (#232) it lies behind the view canvas
 * where the engine punched its hole ("place"), and frames are copied only while the page reads
 * them ("frames"); otherwise it is hidden and every frame is copied into WASM memory, where the
 * engine paints it into the page. The sound comes straight from this <video>.
 */
export class Player {
  readonly video: HTMLVideoElement;
  frames = 0;
  pipHooked = false;
  private presentation = { width: 0, height: 0 };
  private frameInFlight = false;
  private lastTime = -1;
  private presentedAt = -Infinity;
  private newFrame = false;
  private forceFrame = true;
  private hidden: boolean;
  private raf = 0;
  private readonly mediaSource: MediaSource | null = null;
  private readonly sourceBuffers = new Map<number, SourceBuffer>();
  private readonly queue: Operation[] = [];
  private overlay: boolean;
  private copyFrames: boolean;
  private placement: VideoPlacement | null = null;
  private destroyed = false;
  private readonly quality = new FrameQuality();
  private readonly stopped: StoppedVideo;
  /** Number of the last stop (paused, ended, seek finished): the engine tells late frames by it. */
  private stop: number;
  /** Number of the last play or pause of the engine, sent back with every state (stale ones). */
  private playCommand = 0;
  /** The host takes every seek at once: it had its first data or got a seek before. */
  private takesSeeks: boolean;
  /** The time of the last seek, while it waits for the host (`holdsSeek`). */
  private heldSeek: number | undefined;
  private holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** The element may play for a later player: what listens to it or its data ends with this one. */
  private readonly listening = new AbortController();

  constructor(
    private readonly host: MediaHost,
    readonly id: number,
    options: PlayerOptions,
  ) {
    this.stop = ++host.stops;
    this.hidden = !!options.hidden;
    this.overlay = !!options.overlay;
    this.copyFrames = !this.overlay;
    this.takesSeeks = !options.mse;
    const video = host.unlock.take();
    this.video = video;
    this.stopped = new StoppedVideo(video, () => {
      this.newFrame = true;
      this.schedulePump();
      // Firefox moves the time by some ms after the last event of a pause
      this.sendState('timeupdate');
    });
    video.playsInline = true;
    video.preload = (options.preload || 'auto') as HTMLVideoElement['preload'];
    video.muted = !!options.muted;
    video.volume = Math.min(1, Math.max(0, options.volume ?? 1));
    video.playbackRate = options.rate || 1;
    video.preservesPitch = true;
    this.listen('loadedmetadata', () => this.seekHeld());
    this.listen('loadeddata', () => this.seekNow());
    // A stopped video shows the frame of its time from now on: before the state goes to the engine
    for (const type of ['pause', 'ended', 'seeked'])
      this.listen(type, () => {
        this.stop = ++host.stops;
        if (type === 'seeked') this.forceFrame = true;
        else this.newFrame = true;
        this.schedulePump();
        this.stopped.stopped();
      });
    for (const type of STATE_EVENTS) this.listen(type, () => this.sendState(type));
    this.listen('loadeddata', () => {
      this.forceFrame = true;
      this.schedulePump();
    });
    for (const type of ['playing', 'resize']) this.listen(type, () => this.schedulePump());
    this.listen('error', () => {
      this.send({ type: 'error', code: video.error?.code || 4 });
    });
    host.container.append(video);
    const hostSource = options.mse ? mediaSourceClass() : undefined;
    // Safari opens a managed Media Source only without AirPlay
    video.disableRemotePlayback = !!hostSource?.managed;
    if (hostSource) {
      // MSE: own MediaSource, the engine sends the data (SourceBufferPrivateWasm)
      this.mediaSource = new hostSource.Source();
      this.mediaSource.addEventListener('sourceopen', () => this.runQueue(), {
        once: true,
        signal: this.listening.signal,
      });
      video.src = URL.createObjectURL(this.mediaSource);
    } else if (options.mse) {
      queueMicrotask(() => this.send({ type: 'error', code: 4 }));
    } else {
      video.src = host.mediaUrl(id);
    }
    this.schedulePump();
    this.watchPresentedFrames();
  }

  private listen(type: string, listener: () => void): void {
    this.video.addEventListener(type, listener, { signal: this.listening.signal });
  }

  // The frames the host shows: with the overlay for requestVideoFrameCallback of the page,
  // otherwise to find the ones never copied (getVideoPlaybackQuality)
  private watchPresentedFrames(): void {
    const video = this.video;
    if (typeof video.requestVideoFrameCallback !== 'function') return;
    const { ctx } = this.host;
    const webkit = webkitHost();
    let request = 0;
    const watch = () => {
      request = video.requestVideoFrameCallback(presented);
    };
    const presented = (now: number, metadata: VideoFrameCallbackMetadata) => {
      if (this.destroyed || ctx.signal.aborted) return;
      this.presentedAt = now;
      this.newFrame = true;
      this.quality.presented(metadata.presentedFrames);
      // Safari shows the frame of a stop by itself, and its callbacks end there
      if (!webkit) this.stopped.presented(metadata.mediaTime);
      if (this.overlay) ctx.module._bl_media_presented(this.id, metadata.mediaTime);
      // The last frames before a stop can come after it, when no pump runs any more
      if (this.copyFrames) this.schedulePump();
      watch();
    };
    if (!webkit) {
      watch();
      return;
    }
    // While a callback waits, Safari keeps the frame of an earlier seek of a paused video for good when
    // seeks come quickly (#938). So none waits then, and the page hears of the frame with these events
    this.listen('play', watch);
    this.listen('pause', () => video.cancelVideoFrameCallback(request));
    for (const type of ['loadeddata', 'seeked'])
      this.listen(type, () => {
        if (video.paused && this.overlay && !ctx.signal.aborted)
          ctx.module._bl_media_presented(this.id, video.currentTime);
      });
  }

  private place(placement: VideoPlacement): void {
    const view = placement.matrix ? this.host.view(placement.view) : undefined;
    this.placement = view ? placement : null;
    // A page that is left counts as hidden for its videos while the view goes on showing it
    if (view && (view.visibleNow || !this.hidden)) placeVideo(this.video, view, placement);
    else unplaceVideo(this.video, this.host.container);
  }

  private send(object: Record<string, unknown>): void {
    const { ctx } = this.host;
    if (!ctx.signal.aborted) ctx.module._bl_media_event(this.id, ctx.text(JSON.stringify(object)));
  }

  // iOS Safari loads only the metadata until play() even with preload auto and suspends; WebKit's
  // autoplay of the page waits for enough data, so the video never started. Suspended like that,
  // the element can play as soon as it is asked: enough data for the engine.
  private waitsForPlay(): boolean {
    const video = this.video;
    return (
      video.preload === 'auto' &&
      video.paused &&
      video.readyState === HTMLMediaElement.HAVE_METADATA &&
      video.networkState === HTMLMediaElement.NETWORK_IDLE
    );
  }

  private readyState(): number {
    return this.waitsForPlay() ? HTMLMediaElement.HAVE_ENOUGH_DATA : this.video.readyState;
  }

  // Safari loses a seek of Media Source before the metadata, and one before the first data of the
  // current time leaves a video standing that plays already (#915). So only the first seek waits: for
  // the metadata, for the data sent before it and, when that covers the current time, for a frame.
  // Later the host is at its metadata again in every seek, and there a new one must not wait.
  private holdsSeek(): boolean {
    const { readyState, currentTime, buffered } = this.video;
    if (this.takesSeeks || readyState > HTMLMediaElement.HAVE_METADATA) return false;
    if (readyState < HTMLMediaElement.HAVE_METADATA || this.queue.length || this.busy())
      return true;
    for (let i = 0; i < buffered.length; i++)
      if (buffered.start(i) <= currentTime && currentTime < buffered.end(i)) return true;
    return false;
  }

  private seek(time: number): void {
    const video = this.video;
    if (this.holdsSeek()) {
      this.heldSeek = time;
      // Whatever becomes of the data, the page gets its seek
      if (video.readyState) this.holdTimer ??= setTimeout(() => this.seekNow(), FIRST_DATA_MS);
      return;
    }
    this.heldSeek = undefined;
    this.takesSeeks = true;
    // play() of a video that ended seeks to the start itself. The same seek again brings Safari back
    // to the end, where the engine pauses it (#915)
    if (video.seeking && video.currentTime === time) return;
    // While the element waits for play() (waitsForPlay), WebKit has nothing that could seek: the seek
    // never ends and every later one waits for it. Only below preload auto a seek starts the loading
    // (#914)
    const waits = !video.seeking && this.waitsForPlay();
    if (waits) video.preload = 'metadata';
    video.currentTime = time;
    if (waits) video.preload = 'auto';
  }

  private seekHeld(): void {
    if (this.heldSeek !== undefined) this.seek(this.heldSeek);
  }

  private seekNow(): void {
    clearTimeout(this.holdTimer);
    this.takesSeeks = true;
    this.seekHeld();
  }

  private sendState(event: string): void {
    const type = this.stopped.report(event);
    if (!type) return;
    const video = this.video;
    const buffered: number[] = [];
    for (let i = 0; i < video.buffered.length; i++)
      buffered.push(video.buffered.start(i), video.buffered.end(i));
    const duration = video.duration;
    this.send({
      type,
      time: video.currentTime,
      // JSON has no NaN/Infinity: -1 = infinite (live), missing = unknown
      duration: Number.isFinite(duration) ? duration : duration === Infinity ? -1 : undefined,
      width: video.videoWidth,
      height: video.videoHeight,
      hasVideo: video.videoWidth > 0,
      hasAudio: hasAudioTrack(video),
      paused: video.paused,
      command: this.playCommand,
      stop: this.stop,
      // WebKit can report ended at a provisional WebM duration while still playing.
      // Passing that on would make the page pause the host before the actual end.
      ended: video.paused && video.ended,
      readyState: this.readyState(),
      frame: video.readyState >= 2,
      loading: video.networkState === HTMLMediaElement.NETWORK_LOADING,
      buffered,
      quality: this.quality.counts(video),
    });
  }

  // MSE: one operation after the other, each only when no SourceBuffer is updating

  private enqueue(operation: Operation): void {
    this.queue.push(operation);
    this.runQueue();
  }

  private busy(): boolean {
    for (const buffer of this.sourceBuffers.values()) if (buffer.updating) return true;
    return false;
  }

  private runQueue(): void {
    const source = this.mediaSource;
    if (!source) return;
    this.runOperations(source);
    this.seekHeld();
  }

  private runOperations(source: MediaSource): void {
    while (this.queue.length && source.readyState !== 'closed' && !this.busy()) {
      const operation = this.queue.shift() as Operation;
      try {
        operation();
      } catch (error) {
        if ((error as Error).name === 'QuotaExceededError' && operation.retry) {
          // Full: drop what lies far behind the current time, then try again
          operation.retry = false;
          this.queue.unshift(operation);
          const end = Math.max(0, this.video.currentTime - 10);
          for (const buffer of this.sourceBuffers.values())
            if (end > 0 && !buffer.updating) buffer.remove(0, end);
          if (end <= 0) this.queue.shift();
          return;
        }
        console.warn('[browser-lite] MSE in the host:', error);
      }
    }
  }

  private mseCommand(
    type: string,
    data: Record<string, unknown>,
    bytes: Uint8Array<ArrayBuffer> | null,
  ): boolean {
    const source = this.mediaSource as MediaSource;
    const fromTime = (value: unknown) => (value === -1 ? Infinity : (value as number));
    const buffer = () => this.sourceBuffers.get(data.sb as number);
    switch (type) {
      case 'sb-add':
        this.enqueue(() => {
          const added = source.addSourceBuffer(data.type as string);
          added.addEventListener('updateend', () => this.runQueue(), {
            signal: this.listening.signal,
          });
          added.addEventListener('error', () => console.warn('[browser-lite] SourceBuffer error'));
          this.sourceBuffers.set(data.sb as number, added);
        });
        return true;
      case 'sb-append': {
        const operation: Operation = () => {
          const target = buffer();
          if (!target || !bytes) return;
          if (target.timestampOffset !== data.offset)
            target.timestampOffset = data.offset as number;
          const windowEnd = fromTime(data.windowEnd);
          if (
            target.appendWindowStart !== data.windowStart ||
            target.appendWindowEnd !== windowEnd
          ) {
            target.appendWindowStart = 0;
            target.appendWindowEnd = windowEnd;
            target.appendWindowStart = data.windowStart as number;
          }
          target.appendBuffer(bytes);
        };
        operation.retry = true;
        this.enqueue(operation);
        return true;
      }
      case 'sb-abort':
        this.enqueue(() => {
          const target = buffer();
          if (target && source.readyState === 'open') target.abort();
        });
        return true;
      case 'sb-remove':
        this.enqueue(() => {
          const target = buffer();
          // In "ended" remove() sets the MediaSource back to "open" by itself
          if (!target || source.readyState === 'closed' || Number.isNaN(source.duration)) return;
          // Like WebCore: not beyond the duration
          const start = Math.min(data.start as number, source.duration);
          const end = fromTime(data.end);
          if (end > start) target.remove(start, end);
        });
        return true;
      case 'sb-type':
        this.enqueue(() => buffer()?.changeType(data.type as string));
        return true;
      case 'sb-remove-buffer':
        this.enqueue(() => {
          const target = buffer();
          this.sourceBuffers.delete(data.sb as number);
          if (target) source.removeSourceBuffer(target);
        });
        return true;
      case 'ms-duration':
        this.enqueue(() => {
          if (source.readyState === 'open') source.duration = fromTime(data.duration);
        });
        return true;
      case 'ms-eos':
        this.enqueue(() => {
          if (source.readyState === 'open')
            source.endOfStream((data.error as EndOfStreamError) || undefined);
        });
        return true;
    }
    return false;
  }

  command(
    type: string,
    data: Record<string, unknown>,
    bytes: Uint8Array<ArrayBuffer> | null,
  ): void {
    if (this.mediaSource && this.mseCommand(type, data, bytes)) return;
    const video = this.video;
    switch (type) {
      case 'play':
        this.playCommand = data.command as number;
        video.play().then(
          () => this.host.unlock.played(video, !video.muted && hasAudioTrack(video)),
          () => this.sendState('pause'),
        );
        break;
      case 'pause':
        this.playCommand = data.command as number;
        video.pause();
        break;
      case 'seek':
        this.stopped.pageSeeks();
        this.seek(data.time as number);
        break;
      case 'rate':
        video.playbackRate = (data.rate as number) || 1;
        break;
      case 'volume':
        video.volume = Math.min(1, Math.max(0, data.volume as number));
        break;
      case 'muted':
        video.muted = !!data.muted;
        break;
      case 'pitch':
        video.preservesPitch = !!data.preservesPitch;
        break;
      case 'frame':
        this.frameInFlight = false;
        this.schedulePump();
        break;
      case 'frames':
        this.copyFrames = !this.overlay || !!data.copy;
        this.forceFrame = true;
        this.schedulePump();
        break;
      case 'read':
        this.answerRead(data.request as number);
        break;
      case 'overlay':
        this.overlay = false;
        this.copyFrames = true;
        this.forceFrame = true;
        this.schedulePump();
        this.place({ view: 0 });
        break;
      case 'place':
        this.place(data as unknown as VideoPlacement);
        break;
      case 'visible':
        this.hidden = !data.visible;
        this.forceFrame = true;
        this.schedulePump();
        if (this.placement) this.place(this.placement);
        break;
      case 'preload':
        // A higher value applies by itself in Chrome; load() would start over
        video.preload = data.preload as HTMLVideoElement['preload'];
        // iOS suspended at the metadata: the engine learns that it can play now (readyState())
        this.sendState('progress');
        break;
      case 'size':
        this.presentation = { width: data.width as number, height: data.height as number };
        this.forceFrame = true;
        this.schedulePump();
        break;
    }
  }

  // Frame size: as large as on screen, at most as large as the video
  private frameSize(): [number, number] {
    const video = this.video;
    let width = video.videoWidth;
    let height = video.videoHeight;
    const target = this.presentation.width * devicePixelRatio;
    if (target > 0 && target < width) {
      height = Math.max(1, Math.round((height * target) / width));
      width = Math.max(1, Math.round(target));
    }
    return [width, height];
  }

  // A frame on the next display refresh, only while the video plays or a frame is due: a loop per
  // player kept the host's main thread busy every frame (pages with several paused players)
  private schedulePump(): void {
    if (this.raf || this.destroyed) return;
    this.raf = requestAnimationFrame((now) => {
      this.raf = 0;
      this.pump(now);
    });
  }

  private pump(now: number): void {
    const video = this.video;
    // The answer to a frame in flight, new data and visibility schedule again
    if (!this.copyFrames || this.hidden || this.frameInFlight) return;
    // Audio only (metadata without a picture) needs no frames; a picture later comes with resize
    const picture = video.readyState < 1 || video.videoWidth > 0;
    if (!video.paused && picture) this.schedulePump();
    if (video.readyState < 2 || !video.videoWidth) return;
    // currentTime advances on every refresh even when the decoded picture has not changed.
    // Fall back to the media clock if the host stops reporting presentations.
    if (
      !this.forceFrame &&
      !this.newFrame &&
      (now - this.presentedAt < 250 || video.currentTime === this.lastTime)
    )
      return;
    this.newFrame = false;
    this.lastTime = video.currentTime;
    const restart = this.forceFrame;
    this.forceFrame = false;
    if (!this.overlay) this.quality.copied(restart);
    this.copyFrame();
  }

  // Every frame into its own buffer, RGBA not premultiplied; the engine takes it over and frees it
  // (MediaPlayerPrivateWasm::hostFrame). We never touch it again. The engine's answer ("frame")
  // asks for the next one.
  private copyFrame(): void {
    const [width, height] = this.frameSize();
    const stop = this.stop;
    this.frameInFlight = true;
    this.host.frames.read(this.id, this.video, width, height).then((pixels) => {
      const { ctx } = this.host;
      if (this.destroyed || ctx.signal.aborted) return;
      const ptr = this.toEngine(pixels);
      if (!ptr) {
        this.frameInFlight = false;
        // The read can outlast the next animation frame. There is no engine reply to wake us.
        if (this.forceFrame || this.newFrame || !this.video.paused) this.schedulePump();
        return;
      }
      this.frames++;
      ctx.module._bl_media_frame(this.id, ptr, width, height, stop);
    });
  }

  /** Pixels in engine memory (malloc), 0 without any. */
  private toEngine(pixels: Uint8Array | null): number {
    const { module } = this.host.ctx;
    const ptr = pixels ? module._malloc(pixels.length) : 0;
    if (pixels && ptr) module.blHeap().set(pixels, ptr);
    return ptr;
  }

  // The engine thread waits for this frame: the page reads a video that stopped
  private async answerRead(request: number): Promise<void> {
    const { ctx, frames } = this.host;
    const [width, height] = this.frameSize();
    const stop = this.stop;
    const readable = this.video.readyState >= 2 && width > 0;
    const pixels = readable ? await frames.read(this.id, this.video, width, height) : null;
    if (ctx.signal.aborted) return;
    const ptr = this.toEngine(pixels);
    if (ptr) this.frames++;
    ctx.module._bl_media_read(request, ptr, width, height, stop);
  }

  /** The view whose frame has a hole for this video. */
  get placedIn(): ViewImpl | undefined {
    return this.placement ? this.host.view(this.placement.view) : undefined;
  }

  /** The engine's player is gone: nothing plays any more, the last picture stays where it is. */
  end(): void {
    this.destroyed = true;
    this.listening.abort();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.holdTimer);
    this.stopped.close();
    this.host.frames.release(this.id);
    this.video.pause();
  }

  destroy(): void {
    if (!this.destroyed) this.end();
    const video = this.video;
    if (this.mediaSource) URL.revokeObjectURL(video.src);
    video.removeAttribute('src');
    video.load();
    video.remove();
    // Picture-in-picture has listeners of its own
    if (!this.pipHooked) this.host.unlock.give(video);
  }
}

interface FetchMessage {
  bl: string;
  instance: string;
  id: number;
  player: number;
  start: number;
  end: number;
}

/** <video> and <audio> of the pages (plus picture-in-picture). */
export class MediaService extends Service {
  readonly features: readonly string[];

  constructor(private readonly pictureInPicture: boolean) {
    super('media');
    // Pages see requestPictureInPicture only when the host has it (not Firefox)
    this.pictureInPicture =
      pictureInPicture &&
      typeof HTMLVideoElement === 'function' &&
      'requestPictureInPicture' in HTMLVideoElement.prototype;
    this.features = this.pictureInPicture ? ['media', 'pip'] : ['media'];
  }

  setup(ctx: ServiceContext): Promise<void> {
    const instance = crypto.randomUUID();
    // The registration runs while the engine loads; players only come once the browser is
    // ready, which waits for it
    let scope = new URL('./', location.href).href;
    const registered = ctx.serviceWorker().then((registration) => {
      if (registration) scope = registration.scope;
      if ('serviceWorker' in navigator)
        navigator.serviceWorker.controller?.postMessage({ bl: 'media-hello', instance });
    });
    const players = new Map<number, Player>();
    // Players the engine let go of while the frame shown still has their hole: a page that was
    // left stays in view until the next one paints. Their last picture stays until a frame without
    // the hole ("place" without a matrix) or until the view is hidden or closed.
    const leaving = new Map<number, Player>();
    const drop = (id: number) => {
      leaving.get(id)?.destroy();
      leaving.delete(id);
    };
    // Views by id, for the video overlay (#232)
    const views = new Map<number, ViewImpl>();
    ctx.onView((view, signal) => {
      views.set(view.id, view);
      view.menuVideo = (id) => players.get(id)?.video;
      view.dropLeftVideos = () => {
        for (const [id, player] of leaving) if (player.placedIn === view) drop(id);
      };
      signal.addEventListener('abort', () => {
        view.dropLeftVideos?.();
        delete view.dropLeftVideos;
        delete view.menuVideo;
        views.delete(view.id);
      });
    });
    // Must be in the document, Chrome throttles detached videos. Not behind the page (z-index):
    // iOS Safari stops a nearly transparent video that the page covers
    const container = document.createElement('div');
    container.setAttribute('data-bl-media', '');
    container.style.cssText =
      'position:fixed;left:0;top:0;width:2px;height:2px;overflow:hidden;opacity:0.01;pointer-events:none';
    document.body.append(container);
    const unlock = new MediaUnlock();
    const frames = new FrameReader();
    ctx.onUserGesture(() => unlock.gesture([...players.values()].map((player) => player.video)));
    const host: MediaHost = {
      ctx,
      container,
      players,
      unlock,
      frames,
      stops: 0,
      mediaUrl: (player) =>
        new URL(`bl-media/${instance}/${player}/${Date.now().toString(36)}`, scope).href,
      view: (id) => views.get(id),
    };

    // Bytes for the service worker: one engine fetch per worker request
    const fetchSources = new Map<number, { source: MessageEventSource; id: number }>();
    let nextFetchId = 1;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener(
        'message',
        (event) => {
          const message = event.data as FetchMessage | null;
          if (!message || message.instance !== instance || !event.source || ctx.signal.aborted)
            return;
          if (message.bl === 'media-fetch') {
            const fetchId = nextFetchId++;
            fetchSources.set(fetchId, { source: event.source, id: message.id });
            ctx.module._bl_media_fetch(message.player, fetchId, message.start, message.end);
          } else if (message.bl === 'media-cancel') {
            for (const [fetchId, entry] of fetchSources) {
              if (entry.id === message.id && entry.source === event.source) {
                fetchSources.delete(fetchId);
                ctx.module._bl_media_fetch_cancel(fetchId);
              }
            }
          }
        },
        { signal: ctx.signal },
      );
    }
    ctx.module.onEngineMediaFetch = (fetchId, type, data, bytes) => {
      const entry = fetchSources.get(fetchId);
      if (!entry) return;
      if (type === 'end' || type === 'error') fetchSources.delete(fetchId);
      const message = {
        bl: 'media-data',
        instance,
        id: entry.id,
        type,
        data,
        bytes: bytes?.buffer,
      };
      if (bytes) entry.source.postMessage(message, { transfer: [bytes.buffer] });
      else entry.source.postMessage(message);
    };

    ctx.module.onEngineMedia = (id, type, data, bytes) => {
      if (type === 'create') {
        players.get(id)?.destroy();
        players.set(id, new Player(host, id, data as PlayerOptions));
        return;
      }
      const player = players.get(id);
      if (!player) {
        if (type === 'place' && !(data as Partial<VideoPlacement>).matrix) drop(id);
        return;
      }
      if (type === 'destroy') {
        players.delete(id);
        if (!player.placedIn?.visibleNow) player.destroy();
        else {
          player.end();
          leaving.set(id, player);
        }
        return;
      }
      player.command(type, data, bytes);
    };

    if (this.pictureInPicture) installPictureInPicture(host);

    ctx.debugState('media', () =>
      [...players.values()].map((player) => {
        const video = player.video;
        const buffered: [number, number][] = [];
        for (let i = 0; i < video.buffered.length; i++)
          buffered.push([video.buffered.start(i), video.buffered.end(i)]);
        return {
          id: player.id,
          time: video.currentTime,
          paused: video.paused,
          width: video.videoWidth,
          frames: player.frames,
          preload: video.preload,
          buffered,
        };
      }),
    );
    ctx.signal.addEventListener('abort', () => {
      for (const player of [...players.values(), ...leaving.values()]) player.destroy();
      players.clear();
      leaving.clear();
      frames.close();
      container.remove();
    });
    return registered;
  }
}
