/** How many unlocked elements wait for new players. */
const SPARES = 2;

/**
 * Safari plays a media element with sound only after a `play()` of that element inside a user
 * gesture of the host page; the engine's play commands come later, from the engine thread. So
 * every gesture unlocks the elements of the players that were never unlocked (play and pause at
 * once) and keeps a few unlocked spare elements for players the page creates afterwards. A page
 * that goes on to its next source gets a new player, so the unlocked element of the last one becomes a
 * spare again: a playlist plays on without another gesture (#916). In Chromium the user activation of
 * the page is enough; the calls cost nothing there.
 */
export class MediaUnlock {
  private readonly spares: HTMLVideoElement[] = [];
  private pending = 0;
  private readonly unlocked = new WeakSet<HTMLVideoElement>();
  /** Those of them known to play with sound, not only muted. */
  private readonly withSound = new WeakSet<HTMLVideoElement>();

  /** A video element for a new player: an unlocked spare if there is one. */
  take(): HTMLVideoElement {
    return this.spares.pop() ?? document.createElement('video');
  }

  /** Takes back the empty element of a player that is gone. */
  give(video: HTMLVideoElement): void {
    if (!this.withSound.has(video) || this.spares.length >= SPARES) return;
    video.style.cssText = '';
    this.spares.push(video);
  }

  /** The element played, with or without sound (a play command succeeded). */
  played(video: HTMLVideoElement, sound: boolean): void {
    this.unlocked.add(video);
    if (sound) this.withSound.add(video);
  }

  /** Runs inside the activation events of the host page. */
  gesture(videos: Iterable<HTMLVideoElement>): void {
    for (const video of videos) {
      if (this.unlocked.has(video)) continue;
      if (!video.paused) this.unlocked.add(video);
      else this.unlock(video, () => {});
    }
    while (this.spares.length + this.pending < SPARES) {
      const video = document.createElement('video');
      this.pending++;
      this.unlock(video, (ok) => {
        this.pending--;
        if (ok) this.spares.push(video);
      });
    }
  }

  private unlock(video: HTMLVideoElement, done: (ok: boolean) => void): void {
    // The play and pause events of the unlock are not the page's: they stop here (capture
    // listeners of the target run first)
    const swallow = (event: Event) => event.stopImmediatePropagation();
    const options = { capture: true, once: true };
    video.addEventListener('play', swallow, options);
    video.addEventListener('pause', swallow, options);
    // Rejected at once with NotAllowedError outside a gesture (iOS: pointerdown of a finger),
    // otherwise pause() aborts the playback and the restriction of the element is gone
    video.play().then(
      () => {
        this.played(video, true);
        done(true);
      },
      (error: unknown) => {
        const ok = (error as Error | null)?.name !== 'NotAllowedError';
        if (ok) this.played(video, true);
        else {
          video.removeEventListener('play', swallow, options);
          video.removeEventListener('pause', swallow, options);
        }
        done(ok);
      },
    );
    video.pause();
  }
}
