import { checkNamespace } from './config.js';
import { BrowserLiteError } from './errors.js';
import { bytesToBase64 } from './util.js';

/** How long another holder may take to release the lock, for example the page before a reload. */
const LOCK_TIMEOUT = 3000;

const lockName = (namespace: string) => `${namespace}-data`;

async function isHeld(name: string): Promise<boolean> {
  const { held } = await navigator.locks.query();
  return !!held?.some((lock) => lock.name === name);
}

/**
 * Holds the Web Lock of a namespace: only one browser per namespace may write its OPFS
 * directory (all tabs of the origin). Resolves with a release function, or null when another
 * tab holds it (after a page reload the old page releases it only shortly after). A lock that
 * nobody holds is waited for: on a slow device the grant itself can take seconds.
 */
export function holdStorageLock(
  namespace: string,
  lifetime: AbortSignal,
): Promise<(() => void) | null> {
  if (!navigator.locks) return Promise.resolve(() => {});
  const name = lockName(namespace);
  return new Promise((resolve) => {
    let release: () => void = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    const giveUp = new AbortController();
    const cancel = () => giveUp.abort();
    lifetime.addEventListener('abort', cancel);
    if (lifetime.aborted) cancel();
    // Aborting a granted request does nothing, so finding the own lock here is harmless
    const timer = setInterval(() => {
      isHeld(name).then((taken) => taken && cancel(), cancel);
    }, LOCK_TIMEOUT);
    const settle = (result: (() => void) | null) => {
      clearInterval(timer);
      lifetime.removeEventListener('abort', cancel);
      resolve(result);
    };
    navigator.locks
      .request(name, { signal: giveUp.signal }, () => {
        settle(release);
        return held;
      })
      .catch(() => settle(null));
  });
}

/** OPFS directory of the namespace, null without OPFS. */
export async function namespaceDirectory(
  namespace: string,
): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    return root ? await root.getDirectoryHandle(namespace, { create: true }) : null;
  } catch {
    return null;
  }
}

/**
 * Commits of the pages' databases the engine could not write any more when its page was left (in
 * Safari the OPFS needs the main thread, which waits then). localStorage takes them within the
 * event, the next start gives them back to the engine.
 */
const leftCommitsKey = (namespace: string) => `${namespace}-commits`;

/**
 * Keeps the commits of the engine that ends, or what the next one could not write to the disk; none
 * once it has them all. False when there is no room for them.
 */
export function keepCommits(namespace: string, commits: Uint8Array): boolean {
  if (!commits.length) {
    forgetLeftCommits(namespace);
    return true;
  }
  try {
    localStorage.setItem(leftCommitsKey(namespace), bytesToBase64(commits));
    return true;
  } catch {
    return false;
  }
}

/** The kept commits in base64, null without any. */
export function leftCommits(namespace: string): string | null {
  try {
    return localStorage.getItem(leftCommitsKey(namespace));
  } catch {
    return null;
  }
}

function forgetLeftCommits(namespace: string): void {
  try {
    localStorage.removeItem(leftCommitsKey(namespace));
  } catch {
    // No localStorage: nothing was kept
  }
}

/** How long the files of an engine that just ended may stay locked. */
const UNLOCK_TIMEOUT = 2000;

async function removeDirectory(parent: FileSystemDirectoryHandle, name: string): Promise<void> {
  for (const end = performance.now() + UNLOCK_TIMEOUT; ; ) {
    try {
      return await parent.removeEntry(name, { recursive: true });
    } catch (error) {
      const reason = (error as DOMException)?.name;
      if (reason === 'NotFoundError') return;
      // Safari closes the files of a terminated worker a moment later
      if (reason !== 'NoModificationAllowedError' || performance.now() > end) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/**
 * Deletes everything a browser stored under the namespace: its OPFS directory and its caches.
 * Throws BrowserLiteError('storage-locked') while a browser of this origin uses it.
 */
export async function clearStorage(namespace?: string): Promise<void> {
  const name = checkNamespace(namespace);
  const clear = async () => {
    const root = await navigator.storage?.getDirectory?.().catch(() => null);
    if (root) await removeDirectory(root, name);
    forgetLeftCommits(name);
    if (typeof caches !== 'undefined')
      for (const key of await caches.keys())
        if (key.startsWith(`${name}-`)) await caches.delete(key);
  };
  if (!navigator.locks) return clear();
  await navigator.locks.request(lockName(name), { ifAvailable: true }, async (lock) => {
    if (!lock) throw new BrowserLiteError('storage-locked', `Storage ${name} is in use`);
    await clear();
  });
}
