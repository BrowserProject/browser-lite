import type { Config } from './config.js';
import type { EngineModule } from './engine.js';
import type { ColorScheme } from './types.js';

/** A pointer event of the host with its place in the window and on the screen. */
export interface ScreenPoint {
  clientX: number;
  clientY: number;
  screenX?: number;
  screenY?: number;
}

/**
 * Screen, color scheme (prefers-color-scheme), touch screen, pointer and pixel ratio for the
 * pages, all from the host: a phone or tablet (its primary pointer is coarse; Samsung Internet
 * reports hover with it) is a mobile screen, for which the engine also takes WebKitGTK's mobile user
 * agent. A touch laptop's primary pointer is its trackpad or mouse. The screen turns with the host
 * (screen.orientation and its change event). prefers-reduced-motion and prefers-contrast follow
 * the host too, and so do the scrollbars: where the host's are overlays (phones, tablets, a Mac
 * without a mouse) the pages' fade when they are not used, else they stay.
 *
 * Also where the pages lie on the screen: the host window is the window of every page
 * (window.screenX/Y, outerWidth/Height), so the browser UI around a view counts as its window's
 * chrome like in a browser; a view's screen position (screenX/Y of its input events) is the
 * host's viewport on the screen plus the view's place in the host page.
 */
export class Screen {
  colorScheme: ColorScheme;
  private readonly dark = matchMedia('(prefers-color-scheme: dark)');
  private readonly reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly moreContrast = matchMedia('(prefers-contrast: more)');
  private readonly lessContrast = matchMedia('(prefers-contrast: less)');
  private readonly coarse = matchMedia('(pointer: coarse)');
  private readonly landscape = matchMedia('(orientation: landscape)');
  private window = '';
  // The host's viewport on the screen as its last pointer event showed it (null: none yet)
  private viewport: { x: number; y: number } | null = null;

  constructor(
    private readonly module: EngineModule,
    private readonly config: Config,
    private readonly onPixelRatio: () => void,
  ) {
    this.colorScheme = config.colorScheme;
  }

  /** The host's pixel ratio up to maxPixelRatio. */
  pixelRatio(): number {
    return Math.min(devicePixelRatio || 1, this.config.maxPixelRatio);
  }

  /** A new limit of the pixel ratio: the views measure again. */
  setMaxPixelRatio(limit: number): void {
    this.config.maxPixelRatio = limit;
    this.onPixelRatio();
  }

  start(signal: AbortSignal): void {
    const queries = [
      this.dark,
      this.reducedMotion,
      this.moreContrast,
      this.lessContrast,
      this.coarse,
      this.landscape,
    ];
    for (const query of queries) query.addEventListener('change', () => this.send(), { signal });
    screen.orientation?.addEventListener('change', () => this.send(), { signal });
    // A moved window fires nothing: it is checked again with every pointer event (viewOrigin)
    for (const type of ['resize', 'focus', 'pageshow'])
      addEventListener(type, () => this.sendWindow(), { signal });
    this.watchPixelRatio(signal);
    this.send();
  }

  /**
   * Where the top left corner of a view at rect (in the host's viewport) lies on the screen,
   * taken from the host event that comes with it. Sends the window first when it moved.
   */
  viewOrigin(rect: { left: number; top: number }, e?: ScreenPoint): [number, number] {
    this.sendWindow();
    if (e?.screenX !== undefined && e.screenY !== undefined)
      this.viewport = { x: e.screenX - e.clientX, y: e.screenY - e.clientY };
    const viewport = this.viewport ?? estimatedViewport();
    return [viewport.x + rect.left, viewport.y + rect.top];
  }

  // The host window: its place and outer size
  private sendWindow(): void {
    const rect = [screenX, screenY, outerWidth || innerWidth, outerHeight || innerHeight];
    const key = rect.join();
    if (key === this.window) return;
    this.window = key;
    this.module._bl_set_window(...(rect as [number, number, number, number]));
  }

  // A monitor with another pixel ratio keeps the CSS size: ResizeObserver does not notice
  private watchPixelRatio(signal: AbortSignal): void {
    if (signal.aborted) return;
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
      'change',
      () => {
        if (signal.aborted) return;
        this.onPixelRatio();
        this.send();
        this.watchPixelRatio(signal);
      },
      { once: true, signal },
    );
  }

  send(): void {
    const dark = this.colorScheme === 'system' ? this.dark.matches : this.colorScheme === 'dark';
    const flags =
      (dark ? 1 : 0) |
      (navigator.maxTouchPoints > 0 ? 2 : 0) |
      (this.coarse.matches ? 4 : 0) |
      (this.reducedMotion.matches ? 8 : 0) |
      (this.moreContrast.matches ? 16 : 0) |
      (this.lessContrast.matches ? 32 : 0) |
      (overlayScrollbars() ? 64 : 0);
    this.window = '';
    this.sendWindow();
    // left, top (Chromium, Firefox) and availLeft, availTop (also Safari) place the screen among
    // the host's screens, like the window's screenX and screenY. iOS keeps the sizes of portrait
    // when the device turns, Android swaps them: they follow the orientation here
    const host: typeof screen & {
      left?: number;
      top?: number;
      availLeft?: number;
      availTop?: number;
    } = screen;
    const landscape = host.orientation
      ? host.orientation.type.startsWith('landscape')
      : this.landscape.matches;
    const turn = landscape !== host.width > host.height && host.width !== host.height;
    const [width, height] = turn ? [host.height, host.width] : [host.width, host.height];
    const [availWidth, availHeight] = turn
      ? [host.availHeight, host.availWidth]
      : [host.availWidth, host.availHeight];
    this.module._bl_set_screen(
      host.left ?? 0,
      host.top ?? 0,
      width,
      height,
      host.availLeft ?? 0,
      host.availTop ?? 0,
      availWidth,
      availHeight,
      flags,
    );
  }
}

// Overlay scrollbars take no room. In a shadow tree, which the styles of the host page do not reach
function overlayScrollbars(): boolean {
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;visibility:hidden';
  const box = document.createElement('div');
  box.style.cssText = 'width:100px;height:100px;overflow:scroll';
  host.attachShadow({ mode: 'closed' }).append(box);
  document.documentElement.append(host);
  const overlay = box.offsetWidth === box.clientWidth;
  host.remove();
  return overlay;
}

// Before the first pointer event: Firefox knows its viewport on the screen, other browsers have
// their frame around it, as wide on the left as on the right and below
function estimatedViewport(): { x: number; y: number } {
  const firefox = globalThis as { mozInnerScreenX?: number; mozInnerScreenY?: number };
  if (firefox.mozInnerScreenX !== undefined && firefox.mozInnerScreenY !== undefined)
    return { x: firefox.mozInnerScreenX, y: firefox.mozInnerScreenY };
  const frame = Math.max(0, (outerWidth - innerWidth) / 2);
  return { x: screenX + frame, y: screenY + Math.max(0, outerHeight - innerHeight - frame) };
}
