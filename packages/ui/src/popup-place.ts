import type { Rect, View } from '@browser-lite/core';
import { viewportRect } from './options.js';

/** Fits a list below the field, or above it when it needs the extra room. */
function place(popup: HTMLElement, anchor: Rect, win: Window): void {
  const visual = win.visualViewport;
  const left = Math.max(0, visual?.offsetLeft ?? 0) + 4;
  const top = Math.max(0, visual?.offsetTop ?? 0) + 8;
  const right = Math.min(win.innerWidth, visual ? visual.offsetLeft + visual.width : Infinity) - 4;
  const bottom =
    Math.min(win.innerHeight, visual ? visual.offsetTop + visual.height : Infinity) - 8;
  const width = Math.max(0, right - left);
  const aboveEnd = Math.min(bottom, anchor.y);
  const belowStart = Math.max(top, anchor.y + anchor.height);
  const above = aboveEnd - top;
  const below = bottom - belowStart;
  const style = popup.style;
  style.position = 'fixed';
  style.boxSizing = 'border-box';
  style.minWidth = `${Math.min(width, anchor.width)}px`;
  style.maxWidth = `${width}px`;
  style.overflowY = 'auto';
  // Keep the existing scroll position when the keyboard moves.
  const height = popup.scrollHeight + popup.offsetHeight - popup.clientHeight;
  const openAbove = height > below && above > below;
  // With a tall field in landscape, overlap the field to leave room for a choice.
  const room = Math.min(Math.max(80, openAbove ? above : below), Math.max(0, bottom - top));
  style.maxHeight = `${room}px`;
  const y = openAbove
    ? aboveEnd - popup.offsetHeight
    : Math.min(belowStart, bottom - popup.offsetHeight);
  style.left = `${Math.max(left, Math.min(anchor.x, right - popup.offsetWidth))}px`;
  style.top = `${Math.max(top, y)}px`;
}

/**
 * Follow the field while the on-screen keyboard moves the visual viewport or resizes the
 * window. A change of the window width cancels the request as the page may have reflowed.
 */
export function trackField(
  popup: HTMLElement,
  request: { view: View; rect: Rect },
  win: Window,
  close: () => void,
): () => void {
  const width = win.innerWidth;
  const visual = win.visualViewport;
  const fit = () => place(popup, viewportRect(request.view, request.rect), win);
  let frame: number | undefined;
  const update = () => {
    if (win.innerWidth !== width) return close();
    if (frame !== undefined) return;
    frame = win.requestAnimationFrame(() => {
      frame = undefined;
      const row = popup.querySelector<HTMLElement>('[data-bl-highlighted]');
      const visible =
        row &&
        row.offsetTop + row.offsetHeight > popup.scrollTop &&
        row.offsetTop < popup.scrollTop + popup.clientHeight;
      fit();
      if (visible) row.scrollIntoView({ block: 'nearest' });
    });
  };
  fit();
  win.addEventListener('resize', update);
  visual?.addEventListener('resize', update);
  visual?.addEventListener('scroll', update);
  return () => {
    win.removeEventListener('resize', update);
    visual?.removeEventListener('resize', update);
    visual?.removeEventListener('scroll', update);
    if (frame !== undefined) win.cancelAnimationFrame(frame);
  };
}
