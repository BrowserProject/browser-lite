// Firefox changes the picture up to about 50 ms after the pause event, mostly without a callback
const SETTLE_MS = 200;
// How far the picture may lie behind a pause: Chromium shows a frame up to two refreshes late
const PAUSE_SECONDS = 0.1;
// So far before the time of the stop goes the first seek: close enough to be in the same frame
const STEP_SECONDS = 0.001;

/**
 * Brings the picture of a host `<video>` that paused or ended to the frame of its time (#903).
 *
 * Chromium decides by its clock which frame it shows. When the frames do not get to the screen for a
 * while and the video stops meanwhile, it keeps the last one that did and never shows the later ones,
 * up to a second before the end. Two seeks show the frame, one to just before the time where the video
 * stands and one to that time: alone the second changes nothing in Chromium from 161 on, and at the end
 * the last frame can end where the video does, so a seek there shows none, or start there. They wait
 * for a frame of the host page, as seeks while nothing gets to the screen show nothing either. The
 * engine must not see them, so their events are left out (`report`).
 */
export class StoppedVideo {
  private shownTime = -1;
  /** The shortest time between two shown frames. */
  private frameSeconds = Infinity;
  private settling: ReturnType<typeof setTimeout> | undefined;
  /** The animation frame of the host page the seeks wait for. */
  private frame: number | undefined;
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
    this.stopWaiting();
    if (this.seeks.length) return;
    this.settling = setTimeout(() => {
      if (this.isLate()) this.frame = requestAnimationFrame(() => this.showFrame());
      this.settled();
    }, SETTLE_MS);
  }

  private showFrame(): void {
    this.frame = undefined;
    if (!this.isLate()) return;
    const { currentTime } = this.video;
    this.sought = true;
    this.seeks = [currentTime - STEP_SECONDS, currentTime];
    this.video.currentTime = this.seeks[0] as number;
  }

  private stopWaiting(): void {
    clearTimeout(this.settling);
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
  }

  /** The page seeks: events of a seek are its own from now on. */
  pageSeeks(): void {
    this.seeks = [];
    this.stopWaiting();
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
    this.stopWaiting();
  }

  // Not without a presented frame (a hidden host page shows none) and not where the video cannot seek
  // to where it stands: a live stream, or a file whose server knows no ranges, where every seek of
  // Chromium goes to the start (#937)
  private isLate(): boolean {
    const { video, shownTime, frameSeconds } = this;
    if (!video.paused || this.sought) return false;
    if (shownTime < 0 || video.seeking || !Number.isFinite(video.duration)) return false;
    const { seekable } = video;
    const seekableEnd = seekable.length ? seekable.end(seekable.length - 1) : 0;
    if (seekableEnd < video.currentTime - STEP_SECONDS) return false;
    if (document.visibilityState !== 'visible') return false;
    const frame = 1.5 * (Number.isFinite(frameSeconds) ? frameSeconds : PAUSE_SECONDS);
    return video.currentTime - shownTime > (video.ended ? frame : Math.max(PAUSE_SECONDS, frame));
  }
}
