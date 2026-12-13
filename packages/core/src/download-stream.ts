/** How long the service worker may take to answer the frame of a download before it is kept in memory. */
const ANSWER_TIMEOUT = 10000;
/** A message this often keeps the worker alive while a download waits for bytes. */
const KEEP_ALIVE = 10000;
/** The frame of a download stays this long after the end, while the host browser takes over. */
const FRAME_LINGER = 10000;
const BATCH_BYTES = 128 * 1024;
const BATCH_MS = 16;

/** A download the host browser saves while its bytes arrive. */
export interface HostStream {
  /** Hands the bytes over; their buffer is transferred to the service worker. */
  write(bytes: Uint8Array<ArrayBuffer>): void;
  /** Ends the host's download; an error text makes it fail there. */
  end(error: string): void;
}

/**
 * The page side of download-sw.js: streams downloads into the downloads of the host browser.
 * A hidden frame navigates to the download's URL below `bl-download/`, the worker answers it with
 * an attachment whose body is the stream of the bytes posted here, so the host browser writes the
 * file while it arrives (and shows its own progress), and the page only batches small chunks.
 */
export class HostDownloads {
  private readonly instance = crypto.randomUUID();
  /** Downloads waiting for the worker to open the URL and start the response. */
  private readonly answers = new Map<number, (answer: 'opened' | 'started') => void>();
  /** Cancellations reach pending handshakes as well as open streams. */
  private readonly cancels = new Map<number, (error?: 'Aborted') => void>();

  constructor(
    private readonly registration: () => Promise<ServiceWorkerRegistration | null>,
    private readonly signal: AbortSignal,
  ) {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.addEventListener(
      'message',
      (event) => {
        const message = event.data as { bl?: unknown; instance?: unknown; id?: unknown } | null;
        if (message?.instance !== this.instance) return;
        const id = Number(message.id);
        if (message.bl === 'download-opened') this.answers.get(id)?.('opened');
        else if (message.bl === 'download-started') this.answers.get(id)?.('started');
        else if (message.bl === 'download-cancel') this.cancels.get(id)?.();
      },
      { signal },
    );
    signal.addEventListener('abort', () => {
      for (const cancel of [...this.cancels.values()]) cancel('Aborted');
    });
  }

  /**
   * Starts the host browser's download of a file; null when that is not possible (no service
   * worker with download-sw.js, a Content Security Policy without `frame-src 'self'`, no answer
   * within 10 s). `onCancel` reports a host cancellation or a lost worker during transfer.
   */
  async open(
    id: number,
    filename: string,
    mime: string,
    onCancel: (error?: 'Aborted') => void,
    signal: AbortSignal,
  ): Promise<HostStream | null> {
    if (signal.aborted || this.signal.aborted || typeof document === 'undefined') return null;
    // The worker registration can stall too. One deadline covers the entire handshake.
    let stop = () => {};
    const stopped = new Promise<null>((resolve) => {
      stop = () => resolve(null);
    });
    const timer = setTimeout(stop, ANSWER_TIMEOUT);
    this.cancels.set(id, onCancel);
    signal.addEventListener('abort', stop, { once: true });
    let streaming = false;
    try {
      const registration = await Promise.race([this.registration(), stopped]);
      const worker = registration?.active;
      if (!registration || !worker || signal.aborted) return null;
      const post = (message: Record<string, unknown>, transfer: Transferable[] = []) => {
        try {
          worker.postMessage({ ...message, instance: this.instance, id }, { transfer });
          return true;
        } catch {
          // A replaced worker may no longer accept messages.
          return false;
        }
      };
      const frame = document.createElement('iframe');
      frame.hidden = true;
      frame.tabIndex = -1;
      frame.setAttribute('aria-hidden', 'true');
      // URL parsing would remove the download id for a filename of "..".
      const name =
        filename === '.' || filename === '..' ? 'download' : encodeURIComponent(filename);
      const url = new URL(`bl-download/${this.instance}/${id}/${name}`, registration.scope);
      const answered = new Promise<boolean>((resolve) => {
        this.answers.set(id, (answer) => {
          if (answer === 'opened') {
            if (signal.aborted) return;
            try {
              frame.src = url.href;
              document.body.append(frame);
            } catch {
              resolve(false);
            }
            return;
          }
          resolve(true);
        });
      });
      if (!post({ bl: 'download-open', filename, mime })) return null;
      if (!(await Promise.race([answered, stopped])) || signal.aborted) {
        post({ bl: 'download-end', error: 'No answer' });
        frame.remove();
        return null;
      }
      streaming = true;
      // The bytes keep the worker alive; a server that pauses must not let it stop.
      const alive = setInterval(() => {
        if (!post({ bl: 'download-alive' })) onCancel('Aborted');
      }, KEEP_ALIVE);
      const send = (bytes: Uint8Array<ArrayBuffer>) => {
        const buffer =
          bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? bytes.buffer
            : bytes.slice().buffer;
        return post({ bl: 'download-data', bytes: buffer }, [buffer]);
      };
      const batch: Uint8Array<ArrayBuffer>[] = [];
      let used = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Start the response immediately. Batch only sustained streams.
      let direct = 2;
      const flush = () => {
        let bytes = batch[0];
        if (!bytes) return true;
        clearTimeout(timer);
        if (batch.length > 1) {
          bytes = new Uint8Array(used);
          let offset = 0;
          for (const part of batch) {
            bytes.set(part, offset);
            offset += part.length;
          }
        }
        batch.length = 0;
        used = 0;
        return send(bytes);
      };
      return {
        write: (bytes) => {
          if (direct || bytes.length >= BATCH_BYTES) {
            if (direct) direct--;
            if (!flush() || !send(bytes)) onCancel('Aborted');
            return;
          }
          if (used + bytes.length > BATCH_BYTES && !flush()) {
            onCancel('Aborted');
            return;
          }
          if (!batch.length) {
            timer = setTimeout(() => {
              if (!flush()) onCancel('Aborted');
            }, BATCH_MS);
          }
          batch.push(bytes);
          used += bytes.length;
          if ((used === BATCH_BYTES || batch.length === 32) && !flush()) onCancel('Aborted');
        },
        end: (error) => {
          clearInterval(alive);
          clearTimeout(timer);
          this.cancels.delete(id);
          const failure = error || (flush() ? '' : 'Aborted');
          batch.length = 0;
          const sent = post({ bl: 'download-end', error: failure });
          if (failure || !sent) frame.remove();
          else setTimeout(() => frame.remove(), FRAME_LINGER);
          if ((failure || !sent) && !error) onCancel('Aborted');
        },
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      this.answers.delete(id);
      if (!streaming) this.cancels.delete(id);
    }
  }
}
