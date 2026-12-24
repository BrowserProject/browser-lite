/** A keyboard covers more of the window than a browser's own bars that come and go. */
const KEYBOARD_MIN_HEIGHT = 120;
/** At the latest this long after the edit the page gets its size, keyboard or not (ms). */
const KEYBOARD_CLOSES_WITHIN = 1000;

/** Height of the window above an on-screen keyboard, also where it only covers the page (iOS). */
function heightAboveKeyboard(): number {
  const visual = window.visualViewport;
  return Math.min(window.innerHeight, visual ? visual.height * visual.scale : Infinity);
}

/**
 * Like Chrome, an on-screen keyboard for a field of the browser itself (address bar, panels,
 * dialogs) covers the page instead of making it smaller: the page area `pages` keeps the height
 * it had when such a field took the focus and the rest is cut off at the bottom, so the page is
 * not laid out again when the keyboard opens and once more when it closes. The edit ends before the
 * keyboard is gone (Enter), so the height stays until then. Fields in the page area (the pages'
 * own, the find bar) still make it smaller, so the engine keeps the field visible above the
 * keyboard. A rotation (another window width) gives the size free at once.
 */
export function keepPageSizeWhileEditing(pages: HTMLElement): void {
  let held: { width: number; height: number } | null = null;
  let closing: ReturnType<typeof setTimeout> | undefined;
  const textField = (target: EventTarget | null): target is HTMLElement =>
    target instanceof HTMLElement &&
    target.matches('input, textarea, [contenteditable]:not([contenteditable="false"])');
  const browserField = (target: EventTarget | null) => textField(target) && !pages.contains(target);
  const keyboardOpen = () => !!held && held.height - heightAboveKeyboard() > KEYBOARD_MIN_HEIGHT;
  const hold = () => {
    clearTimeout(closing);
    closing = undefined;
    if (held) return;
    held = { width: window.innerWidth, height: heightAboveKeyboard() };
    pages.style.minHeight = `${pages.getBoundingClientRect().height}px`;
  };
  const release = () => {
    clearTimeout(closing);
    closing = undefined;
    held = null;
    pages.style.minHeight = '';
  };
  const releaseWithKeyboard = () => {
    if (!keyboardOpen()) release();
    else closing ??= setTimeout(release, KEYBOARD_CLOSES_WITHIN);
  };
  document.addEventListener('focusin', ({ target }) => {
    if (browserField(target)) hold();
    // The text field of a view opens no keyboard while no field of its page has the focus
    else if (textField(target) && target.inputMode !== 'none') release();
    else releaseWithKeyboard();
  });
  document.addEventListener('focusout', (e) => {
    if (!browserField(e.relatedTarget)) releaseWithKeyboard();
  });
  const resized = () => {
    if (held && (window.innerWidth !== held.width || (closing && !keyboardOpen()))) release();
  };
  addEventListener('resize', resized);
  window.visualViewport?.addEventListener('resize', resized);
}
