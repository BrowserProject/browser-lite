import { BrowserLiteError } from './errors.js';

/** Pauses before the second and third try of a download. */
const RETRY_DELAYS_MS = [500, 2000];

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

/**
 * Downloads an engine file and hands its response to `read`. A download that breaks off or meets
 * a server error (a phone that changes its network, a restart of the server) is tried three
 * times. An answer in the 4xx range is final.
 * @throws BrowserLiteError with code `engine-missing` for a 404, else `engine-load-failed`
 */
export async function loadEngineFile<T>(
  url: string,
  read: (response: Response) => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let failure: unknown;
    let final = false;
    try {
      const response = await fetch(url, { credentials: 'same-origin', signal });
      if (response.ok) return await read(response);
      final = response.status < 500;
      failure = new BrowserLiteError(
        response.status === 404 ? 'engine-missing' : 'engine-load-failed',
        `Could not load ${url}: HTTP ${response.status}`,
      );
    } catch (error) {
      if (signal?.aborted || error instanceof WebAssembly.CompileError) throw error;
      failure = new BrowserLiteError(
        'engine-load-failed',
        `Could not load ${url}: ${(error as Error)?.message ?? error}`,
        { cause: error },
      );
    }
    const delay = RETRY_DELAYS_MS[attempt];
    if (final || delay === undefined) throw failure;
    await pause(delay, signal);
    signal?.throwIfAborted();
  }
}
