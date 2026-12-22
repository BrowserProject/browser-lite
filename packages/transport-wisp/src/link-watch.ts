const SILENCE_MS = 10000;
const ANSWER_MS = 5000;
/** A timer this late means a throttled or suspended page. */
const LATE_MS = 200;

/** The WebSocket as {@link LinkWatch} sees it. */
export interface WatchedLink {
  /** True while streams are open: the relay then has to be heard. */
  active(): boolean;
  /** Bytes the WebSocket has handed to the network so far. */
  drained(): number;
  /** Bytes still waiting in the WebSocket. */
  buffered(): number;
  /** Sends a question the relay answers at once. */
  ask(): void;
  /** The link is dead. */
  drop(): void;
}

/**
 * Notices a link that went silent without closing (sleep, network change, a frozen route).
 * While streams are open our relay sends something at least every 3 s, so after 10 s of silence
 * the watch asks and gives the answer 5 s. The question would queue behind everything still in
 * the WebSocket buffer (slow upload): while that drains the link lives, and it is only asked once
 * the buffer is empty.
 *
 * A packet only notes the time, one timer per interval compares: cheap in a busy download, and
 * without open streams there is no timer at all. Hidden tabs fire timers once a minute, a
 * suspended page fires them before the messages that arrived meanwhile: a late timer never drops
 * the link at once.
 */
export class LinkWatch {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private asked = false;
  /** Last sign of life, and what had drained by then. */
  private since = 0;
  private drainedThen = 0;
  /** The sign of life may wait behind a late timer: granted once per silence. */
  private extended = false;

  constructor(private readonly link: WatchedLink) {}

  /** A stream sent something: the relay has to be heard from now on. */
  start(): void {
    if (this.timer) return;
    this.alive();
    this.wait(SILENCE_MS);
  }

  /** A packet arrived. */
  heard(): void {
    this.alive();
    if (!this.asked) return;
    this.stop();
    if (this.link.active()) this.wait(SILENCE_MS);
  }

  /** Asks now instead of after the silence (the host browser changed the network). */
  check(): void {
    if (this.asked) return;
    this.stop();
    if (this.link.buffered() > 0) this.start();
    else this.ask();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.asked = false;
  }

  private alive(): void {
    this.since = Date.now();
    this.drainedThen = this.link.drained();
    this.extended = false;
  }

  private ask(): void {
    this.asked = true;
    this.wait(ANSWER_MS);
    this.link.ask();
  }

  private wait(ms: number): void {
    const due = Date.now() + ms;
    this.timer = setTimeout(() => {
      this.timer = null;
      const late = Date.now() - due > LATE_MS;
      if (this.asked) this.giveUp(late);
      else if (this.link.active()) this.compare(late);
    }, ms);
  }

  private compare(late: boolean): void {
    // The clock of the device may also be set back
    const rest = SILENCE_MS - Math.max(0, Date.now() - this.since);
    if (rest > 0) this.wait(rest);
    else if (this.link.buffered() === 0) this.ask();
    else if (this.link.drained() > this.drainedThen) this.start();
    else this.giveUp(late);
  }

  private giveUp(late: boolean): void {
    if (late && !this.extended) {
      this.extended = true;
      this.wait(ANSWER_MS);
    } else {
      this.link.drop();
    }
  }
}
