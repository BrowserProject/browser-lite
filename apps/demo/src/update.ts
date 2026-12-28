import { restartUI } from './reload.js';
import { profile } from './runtime.js';
import { byId } from './util.js';

const INTERVAL = 5 * 60 * 1000;
const REMIND_AFTER = 60 * 60 * 1000;

// Vite names the entry script by content, including the engine folder. Read just the
// HTML so that a check also works against an earlier release after a rollback.
function entry(page: Document): string | null {
  return page.querySelector('script[type="module"][src]')?.getAttribute('src') ?? null;
}

/** Offer to restart this window with its tabs when the server has a different build. */
export function watchUpdates(): void {
  const running = entry(document);
  if (!running) return;
  const notice = byId('update-notice');
  const restart = byId('update-restart');
  const message = byId('update-message');
  const prompt = message.textContent;
  let later = 0;
  let checking = false;
  let requested = false;
  async function check(accept = false): Promise<void> {
    if (document.hidden || Date.now() < later) return;
    if (accept) requested = true;
    if (checking) return;
    checking = true;
    try {
      const response = await fetch('./', {
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error();
      const available = entry(new DOMParser().parseFromString(await response.text(), 'text/html'));
      if (!available) throw new Error();
      if (Date.now() < later) return;
      notice.hidden = available === running;
      message.textContent = prompt;
      if (requested && !notice.hidden) {
        await profile.prefsSaved();
        if (requested) restartUI();
      }
    } catch {
      if (requested) message.textContent = 'Cannot reach the update. Try again later.';
    } finally {
      checking = false;
      requested = false;
    }
  }
  restart.addEventListener('click', () => void check(true));
  byId('update-later').addEventListener('click', () => {
    requested = false;
    later = Date.now() + REMIND_AFTER;
    notice.hidden = true;
  });
  const poll = () => void check();
  setInterval(poll, INTERVAL);
  addEventListener('online', poll);
  document.addEventListener('visibilitychange', poll);
}
