// Firefox changes the picture up to about 50 ms after the pause event, mostly without a callback
const SETTLE_MS = 200;
// How far the picture may lie behind a pause: Chromium shows a frame up to two refreshes late
const PAUSE_SECONDS = 0.1;
// Close enough to the end to be in the last frame, which can end where the video does
const END_SECONDS = 0.001;

/**
 * Brings the picture of a host `<video>` that paused or ended to the frame of its time (#903).
 *
 * Chromium decides by its clock which frame it shows. When the frames do not get to the screen for a
 * while and the video stops meanwhile, it keeps the last one that did and never shows the later ones,
 * up to a second before the end. A seek to the time where the video stands shows its frame. The engine
 * must not see that seek, so its events are left out (`report`).
 */
export class StoppedVideo {
  private shownTime = -1;
  /** The shortest time between two shown frames. */
  private frameSeconds = Infinity;
  private settling: ReturnType<typeof setTimeout> | undefined;
  /** The seek to the frame of this stop: done once, Firefox reports the end again after it. */
  private sought = false;
  /** The times of those seeks, the first one is on its way. */
  private seeks: number[] = [];

  /** `settled`: the picture of a stop no longer changes, except by a frame that `presented` gets. */
  constructor(
    private readonly video: HTMLVideoElement,
    private readonly settled: () => void,
  ) {}

  /** The host showed the frame of `mediaTime` (`requestVideoFrameCallback`). */
  presented(mediaTime: number): void {
    const step = mediaTime - this.shownTime;
    if (this.shownTime >= 0 && step > 0) this.frameSeconds = Math.min(this.frameSeconds, step);
    this.shownTime = mediaTime;
    if (!this.video.paused) this.sought = false;
  }

  /** The video paused, ended or finished a seek. */
  stopped(): void {
    clearTimeout(this.settling);
    if (this.seeks.length) return;
    this.settling = setTimeout(() => {
      const { video } = this;
      const { currentTime } = video;
      if (video.paused && !this.sought && this.isLate()) {
        this.sought = true;
        // The last frame can end where the video does (a seek there shows none) or start there
        this.seeks = video.ended ? [currentTime - END_SECONDS, currentTime] : [currentTime];
        video.currentTime = this.seeks[0] as number;
      }
      this.settled();
    }, SETTLE_MS);
  }

  /** The page seeks: events of a seek are its own from now on. */
  pageSeeks(): void {
    this.seeks = [];
    clearTimeout(this.settling);
  }

  /** The state to report for an event of the video, null for one the engine must not see. */
  report(type: string): string | null {
    if (!this.seeks.length) return type;
    if (type !== 'seeked') return null;
    this.seeks.shift();
    const [next] = this.seeks;
    if (next === undefined) return 'timeupdate';
    this.video.currentTime = next;
    return null;
  }

  close(): void {
    clearTimeout(this.settling);
  }

  // Not without a presented frame (a hidden host page shows none) and not where the video cannot seek
  // to where it stands: a live stream, or a file whose server knows no ranges, where every seek of
  // Chromium goes to the start (#937)
  private isLate(): boolean {
    const { video, shownTime, frameSeconds } = this;
    if (shownTime < 0 || video.seeking || !Number.isFinite(video.duration)) return false;
    const { seekable } = video;
    const seekableEnd = seekable.length ? seekable.end(seekable.length - 1) : 0;
    if (seekableEnd < video.currentTime - END_SECONDS) return false;
    if (document.visibilityState !== 'visible') return false;
    const frame = 1.5 * (Number.isFinite(frameSeconds) ? frameSeconds : PAUSE_SECONDS);
    return video.currentTime - shownTime > (video.ended ? frame : Math.max(PAUSE_SECONDS, frame));
  }
}
