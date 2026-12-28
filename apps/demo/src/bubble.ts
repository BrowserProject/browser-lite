import { watchClose } from '@browser-lite/ui';

/** Keeps an open toolbar bubble at its button and closes it on host back. */
export function initBubble(popover: HTMLElement, anchor: () => Element): void {
  let stop: (() => void) | undefined;
  const place = () => placeBubble(popover, anchor());
  const observer = new ResizeObserver(place);
  popover.addEventListener('beforetoggle', (event) => {
    if ((event as ToggleEvent).newState === 'open') place();
  });
  popover.addEventListener('toggle', (event) => {
    stop?.();
    observer.disconnect();
    if ((event as ToggleEvent).newState === 'open') {
      stop = watchClose(() => popover.hidePopover());
      observer.observe(document.documentElement);
    }
  });
}

/**
 * Places popover at anchor like Chrome's bubbles of the address bar: below it while the anchor is
 * in the upper half of the window, above it in the lower half (the bar of the phone layout), its
 * right edge at the anchor's.
 */
function placeBubble(popover: HTMLElement, anchor: Element): void {
  const rect = anchor.getBoundingClientRect();
  // The root follows the visual viewport even when the keyboard only covers the page.
  const height = document.documentElement.getBoundingClientRect().height;
  const below = rect.top < height / 2;
  const gap = 6;
  const margin = 8;
  const room = (below ? height - rect.bottom : rect.top) - gap - margin;
  const inset = below ? 'safe-area-inset-bottom' : 'safe-area-inset-top';
  popover.style.maxHeight = `calc(${room}px - env(${inset}))`;
  popover.style.top = below ? `${rect.bottom + gap}px` : 'auto';
  popover.style.bottom = below ? 'auto' : `${innerHeight - rect.top + gap}px`;
  const right = Math.max(margin, innerWidth - rect.right);
  popover.style.right = `${right}px`;
  popover.style.maxWidth = `${innerWidth - right - margin}px`;
}
