/** A keyboard covers more of the window than a browser's own bars that come and go. */
const KEYBOARD_MIN_HEIGHT = 120;
/** The keyboard gets this long to close after the edit, then the page gets its size anyway (ms). */
const KEYBOARD_CLOSES_WITHIN = 1000;

/** Height of the window above an on-screen keyboard, also where it only covers the page (iOS). */
function heightAboveKeyboard(): number {
  const visual = window.visualViewport;
  return Math.min(window.innerHeight, visual ? visual.height * visual.scale : Infinity);
}

/** The width of the window, its height above an on-screen keyboard and the height of the page area. */
interface Size {
  width: number;
  height: number;
  pages: number;
}

const textField = (target: EventTarget | null): target is HTMLElement =>
  target instanceof HTMLElement &&
  target.matches('input, textarea, [contenteditable]:not([contenteditable="false"])');
/** The text field of a view opens no keyboard while no field of its page has the focus. */
const opensKeyboard = (target: EventTarget | null) =>
  textField(target) && target.inputMode !== 'none';

/**
 * Like Chrome, an on-screen keyboard for a field of the browser itself (address bar, panels,
 * dialogs) covers the page instead of making it smaller: the page area `pages` keeps the height
 * it had when such a field took the focus (without the keyboard, when a field of the page had it
 * open already) and the rest is cut off at the bottom, so the page is not laid out again when the
 * keyboard opens and once more when it closes. The edit ends before the keyboard is gone (Enter), so
 * the height stays until then. Fields in the page area (the pages' own, the find bar) still make it
 * smaller, so the engine keeps the field visible above the keyboard, but not the field of a page
 * that is being left (`leavingPage`): it has the focus again after Enter and keeps the keyboard
 * open, or opens it again, until the next page commits. A rotation (another window width) gives the
 * size free at once.
 */
export function keepPageSizeWhileEditing(pages: HTMLElement, leavingPage: () => boolean): void {
  const measure = (): Size => ({
    width: window.innerWidth,
    height: heightAboveKeyboard(),
    pages: pages.getBoundingClientRect().height,
  });
  // The size of the last layout, and while a keyboard is open the one before it opened
  let size = measure();
  let uncovered: Size | null = null;
  let held: Size | null = null;
  let closing: ReturnType<typeof setTimeout> | undefined;
  const browserField = (target: EventTarget | null) => textField(target) && !pages.contains(target);
  const covers = (full: Size) => full.height - heightAboveKeyboard() > KEYBOARD_MIN_HEIGHT;
  const hold = () => {
    clearTimeout(closing);
    closing = undefined;
    if (held) return;
    held = uncovered ?? measure();
    pages.style.minHeight = `${held.pages}px`;
  };
  const release = () => {
    clearTimeout(closing);
    closing = undefined;
    held = null;
    pages.style.minHeight = '';
  };
  const releaseWithKeyboard = () => {
    const leaving = leavingPage();
    if (!held || !(leaving || covers(held))) {
      release();
      return;
    }
    clearTimeout(closing);
    closing = setTimeout(leaving ? releaseWithKeyboard : release, KEYBOARD_CLOSES_WITHIN);
  };
  document.addEventListener('focusin', ({ target }) => {
    if (browserField(target)) {
      hold();
    } else if (leavingPage()) {
      hold();
      releaseWithKeyboard();
    } else if (opensKeyboard(target)) {
      release();
    } else {
      releaseWithKeyboard();
    }
  });
  document.addEventListener('focusout', (e) => {
    if (!browserField(e.relatedTarget)) releaseWithKeyboard();
  });
  const resized = () => {
    const rotated = window.innerWidth !== size.width;
    if (uncovered) {
      if (rotated || !covers(uncovered)) uncovered = null;
    } else if (
      !rotated &&
      navigator.maxTouchPoints > 0 &&
      opensKeyboard(document.activeElement) &&
      covers(size)
    )
      uncovered = size;
    if (held && (rotated || (closing && !covers(held)))) release();
  };
  addEventListener('resize', resized);
  window.visualViewport?.addEventListener('resize', resized);
  // Runs after the resize events of the same frame; the root is as high as the room above a keyboard
  const observer = new ResizeObserver(() => {
    size = measure();
  });
  observer.observe(document.documentElement);
  observer.observe(pages);
}
