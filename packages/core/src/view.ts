import { AccessibilityMirror, accessibilityButton } from './accessibility.js';
import { HttpFallback, httpFallback, typedAddress } from './address.js';
import type { Config } from './config.js';
import type { ImageCopies } from './copy-image.js';
import type { PageDrag } from './drag-out.js';
import { Emitter } from './emitter.js';
import type { EngineModule } from './engine.js';
import type { Fullscreen } from './fullscreen.js';
import { attachPointerInput } from './input.js';
import { KeyQueue } from './key-queue.js';
import {
  attachFieldArrows,
  createImeField,
  type FieldText,
  focusOpensKeyboard,
  hasNextKey,
  type ImeTraits,
  imeTraitsOf,
  onKeyboardDone,
  opensNextField,
  textInputOf,
  unhandledKey,
} from './keyboard.js';
import { menuMedia } from './menu-media.js';
import { menuSpelling } from './menu-spelling.js';
import { PdfDocuments } from './pdf.js';
import { PendingNavigation } from './pending.js';
import { PointerSurface } from './pointer-surface.js';
import type { Requests } from './requests.js';
import type { Screen, ScreenPoint } from './screen.js';
import { SelectionHandles } from './selection-handles.js';
import type {
  AccessibilityState,
  ClipboardWriteRequest,
  ContextMenuInfo,
  EditCommand,
  MediaAction,
  PasteContent,
  SessionHistory,
  Unsubscribe,
  View,
  ViewEvents,
  ViewOptions,
} from './types.js';
import { type Uploads, uploadDirectory } from './uploads.js';
import { hostLayerRequests } from './view-host-layers.js';
import { type TileRegion, ViewTiles } from './view-tiles.js';
import type { Watchdog } from './watchdog.js';

// Like Chrome: a page that does not answer beforeunload in time (its engine thread is busy)
// closes without asking, so that closing a tab never waits on a busy page
const BEFOREUNLOAD_TIMEOUT_MS = 500;
// How long closing a view waits for its last scroll position from a busy engine thread
const CLOSE_HISTORY_WAIT_MS = 50;

/** What a view needs from its browser. */
export interface ViewHost {
  readonly module: EngineModule;
  readonly config: Config;
  /** True while the engine runs (not crashed, not destroyed). */
  readonly ready: boolean;
  readonly watchdog: Watchdog;
  readonly requests: Requests;
  text(value: string | null | undefined): number;
  pixelRatio(): number;
  readonly screen: Screen;
  presenter(): Worker | null;
  pageHidden(): boolean;
  defaultSize(): { width: number; height: number };
  readonly uploads: Uploads;
  readonly fullscreen: Fullscreen;
  readonly imageCopies: ImageCopies;
  /** Writes through the handler `clipboardWrite`. */
  writeClipboard(request: ClipboardWriteRequest): void;
  gesture(): void;
  focusView(view: ViewImpl): void;
  removeView(view: ViewImpl): void;
  /** Whether assistive technology gets the pages, and the way to turn it on. */
  readonly accessibility: AccessibilityState;
  setAccessibility(state: AccessibilityState): void;
  /** Lets the views send their `history` events not sent yet, waiting up to the given time. */
  syncHistory(waitMilliseconds: number): void;
}

interface Caret {
  x: number;
  y: number;
  height: number;
}

/** One page (tab or popup) of the engine with its canvas, keyboard field and input. */
export class ViewImpl implements View {
  url = '';
  title = '';
  loading = false;
  canGoBack = false;
  canGoForward = false;
  history: SessionHistory | null = null;
  zoom = 1;
  muted = false;
  audible = false;
  closed = false;
  readonly canvas: HTMLCanvasElement;
  /** @internal Inline PDFs of the main frame and its descendants. */
  readonly pdfs?: PdfDocuments;
  /** @internal Mouse, pen, fingers and wheel of the view. */
  readonly surface: PointerSurface;
  /** @internal Damage tiles over the canvas (only when the canvas went to the engine worker). */
  readonly tiles: ViewTiles | null = null;
  /** @internal */ onWheelResult: ((consumed: boolean) => void) | null = null;
  /** @internal The page started a drag (null: it ended). */ onPageDrag:
    | ((drag: PageDrag | null) => void)
    | null = null;
  /** @internal */ hasBeforeUnload = false;
  /** @internal */ userActivated = false;
  /** @internal Keyboard input in order, held while a keydown waits for its answer. */
  readonly keys = new KeyQueue(() => this.focused);
  /** @internal The last key sent was the Tab of a field arrow (attachFieldArrows). */
  tabFromFieldArrow = false;
  /** @internal The on-screen keyboard's Enter key moves to the next field (opensNextField). */
  nextFieldOnEnter = false;
  private readonly nextKey = hasNextKey();
  /**
   * @internal The last context menu request came from a finger (long press), not a right click
   * or a key (the menu key, Shift+F10): the engine answers the latest request, a long press only
   * once the finger lifts.
   */
  menuByTouch = false;
  /** @internal Host element for Copy video frame, installed by the media service. */
  menuVideo?: (id: number) => HTMLVideoElement | undefined;
  /** @internal Removes the last pictures of the page left, installed by the media service. */
  dropLeftVideos?: () => void;
  private menuGeneration = 0;
  private readonly ime: HTMLTextAreaElement;
  private readonly forgetImeText: () => void;
  private readonly setImeContext: (text: FieldText) => void;
  private readonly forwardInput: (element: HTMLElement) => void;
  private readonly openKeyboard: () => void;
  private readonly setImeTraits: (traits: ImeTraits) => void;
  private readonly fieldArrows: { place: () => void; remove: () => void };
  private readonly selectionHandles: SelectionHandles;
  /** The page for assistive technology, only while it is on. */
  private mirror: AccessibilityMirror | null = null;
  /** Turns it on (option `accessibility` 'auto'). */
  private accessibilityButton: HTMLButtonElement | null = null;
  private imeModeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly events = new Emitter<ViewEvents>();
  private readonly pending = new PendingNavigation();
  private readonly fallback = new HttpFallback();
  private readonly lifetime = new AbortController();
  private readonly resizeObserver: ResizeObserver;
  private readonly context2d: CanvasRenderingContext2D | null = null;
  private container: HTMLElement | null = null;
  private visible: boolean;
  private engineVisible: boolean;
  private size = { width: 0, height: 0 };
  private canvasRatio = 0;
  private screenOrigin: [number, number] = [0, 0];
  private frameRequested = false;
  private caret: Caret | null = null;
  private closing: Promise<boolean> | null = null;
  private resolveClosing: ((closed: boolean) => void) | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    /** @internal */ readonly host: ViewHost,
    readonly id: number,
    options: ViewOptions,
    fromEngine: boolean,
  ) {
    if (host.config.pdfViewer) this.pdfs = new PdfDocuments(this, host.config.pdfViewer);
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('data-bl-view', String(id));
    this.surface = new PointerSurface(this.canvas, this.lifetime.signal);
    // position:relative: video overlays (#232) lie before the canvas, underneath it
    this.canvas.style.cssText =
      'display:block;position:relative;outline:none;touch-action:none;' +
      'object-fit:none;object-position:0 0;transform-origin:0 0;';
    this.fitCanvas();
    // The canvas goes to the worker that paints (compositor or engine thread); only where
    // that is impossible the pixels are copied here (presentFrame)
    const worker =
      typeof this.canvas.transferControlToOffscreen === 'function' ? host.presenter() : null;
    if (worker) {
      const offscreen = this.canvas.transferControlToOffscreen();
      worker.postMessage({ blCanvas: offscreen, viewId: id }, [offscreen]);
    } else {
      this.context2d = this.canvas.getContext('2d');
    }
    const ime = createImeField(this, this.lifetime.signal);
    this.ime = ime.field;
    if (worker) this.tiles = new ViewTiles(this.canvas, this.ime, worker, id);
    this.forgetImeText = ime.forget;
    this.setImeContext = ime.setContext;
    this.setImeTraits = ime.setTraits;
    this.forwardInput = ime.forward;
    this.openKeyboard = ime.openKeyboard;
    this.fieldArrows = attachFieldArrows(this, this.ime, this.lifetime.signal);
    const blurField = () => this.call((m) => m._bl_blur_field(this.id));
    onKeyboardDone(this.ime, this.lifetime.signal, () =>
      this.keys.run({ page: blurField, host: blurField }),
    );
    this.selectionHandles = new SelectionHandles(this, this.ime, this.lifetime.signal);
    attachPointerInput(this);
    this.resizeObserver = new ResizeObserver(() => this.measure());

    this.visible = options.visible !== false;
    this.updateAccessibility();
    if (options.container) this.place(options.container);
    const { width, height } = this.measureNow() ?? host.defaultSize();
    this.size = { width, height };
    this.placeAccessibility();
    const { module } = host;
    if (fromEngine) {
      this.engineVisible = true;
      module._bl_resize(id, width, height, host.pixelRatio());
    } else {
      this.engineVisible = true;
      // The first request waits for the new view (seconds on a slow phone): its connection opens
      // meanwhile
      const history = options.history;
      const first = history?.entries?.length ? history.entries[history.index]?.url : options.url;
      if (first) module._bl_preconnect(host.text(first));
      module._bl_create_view(id, width, height, host.pixelRatio());
    }
    this.updateVisibility();
    const zoom = options.zoom ?? 1;
    if (zoom !== 1 || !fromEngine) this.setZoom(zoom);
    if (options.history?.entries?.length) this.restoreHistory(options.history);
    else if (options.html) this.loadHTML(options.html.html, options.html.baseURL);
    else if (options.url) this.loadAddress(options.url, options.linkSource?.id ?? 0);
  }

  /**
   * @internal The state of the browser changed: with 'on' the elements of the mirror stand for the
   * page, else it is a picture with a name, with 'auto' behind the button that turns it on.
   */
  updateAccessibility(): void {
    const state = this.host.accessibility;
    const { focused } = this;
    this.mirror?.remove();
    this.mirror = null;
    this.accessibilityButton?.remove();
    this.accessibilityButton = null;
    if (state === 'on') {
      this.mirror = new AccessibilityMirror(this.canvas, {
        id: this.id,
        field: this.ime,
        isFocused: () => this.focused,
        act: (node, action, x = 0, y = 0) =>
          this.call((m) => m._bl_accessibility_action(this.id, node, this.host.text(action), x, y)),
        contextMenu: (x, y, touch) => {
          this.userInput(false);
          this.requestContextMenu(x, y, touch);
        },
        forwardInput: this.forwardInput,
        surface: this.surface,
        fieldChanged: this.forgetImeText,
        expectField: () => {
          const closed = this.ime.inputMode === 'none';
          this.openKeyboard();
          if (!closed) return;
          clearTimeout(this.imeModeTimer);
          // Until the engine tells the mode ('text-input'), or that the field took no focus
          this.imeModeTimer = setTimeout(() => {
            this.ime.inputMode = 'none';
          }, 1000);
        },
        userInput: () => {
          this.host.focusView(this);
          this.userInput(false);
        },
      });
    } else if (state === 'auto') {
      this.accessibilityButton = accessibilityButton(this.host.config.accessibilityLabel, () => {
        this.host.setAccessibility('on');
        this.focus();
      });
    }
    this.placeAccessibility();
    this.showLabel();
    if (focused && this.alive) this.focus();
  }

  /** @internal Moves the ends of the selection in the page's field by UTF-16 code units. */
  moveSelection(start: number, end: number): void {
    this.mirror?.moveSelection(start, end);
  }

  private placeAccessibility(): void {
    this.mirror?.place(this.size.width, this.size.height);
    if (!this.accessibilityButton || !this.container) return;
    this.accessibilityButton.style.display = this.visible ? '' : 'none';
    this.canvas.before(this.accessibilityButton);
  }

  /** The canvas for assistive technology: a named picture while the page itself is not there. */
  private showLabel(): void {
    const { canvas } = this;
    if (this.mirror) {
      canvas.setAttribute('aria-hidden', 'true');
      canvas.removeAttribute('role');
      canvas.removeAttribute('aria-label');
      return;
    }
    canvas.removeAttribute('aria-hidden');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', this.host.config.viewLabel(this.title));
  }

  /** @internal True while calls into the engine are allowed. */
  get alive(): boolean {
    return !this.closed && this.host.ready;
  }

  /** @internal Visible for the page right now. */
  get visibleNow(): boolean {
    return this.engineVisible;
  }

  /**
   * @internal Position of a pointer event in CSS pixels of the view. The engine learns first
   * where the view lies on the screen, for the screen coordinates of the input.
   */
  position(e: ScreenPoint): [number, number] {
    const rect = this.canvas.getBoundingClientRect();
    const [x, y] = this.host.screen.viewOrigin(rect, e);
    if (x !== this.screenOrigin[0] || y !== this.screenOrigin[1]) {
      this.screenOrigin = [x, y];
      this.host.module._bl_set_view_origin(this.id, x, y);
    }
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  /** @internal A right click (touch false) or long press (touch true) asks for the context menu. */
  requestContextMenu(x: number, y: number, touch: boolean): void {
    this.menuByTouch = touch;
    this.host.module._bl_context_menu(this.id, x, y);
  }

  /**
   * @internal A selection handle moved the start (0) or end (1) of the selection to the point;
   * done when the finger lifted, then the engine opens the menu of the selection.
   */
  selectionHandle(handle: 0 | 1, x: number, y: number, done: boolean): void {
    if (done) this.menuByTouch = true;
    this.call((m) => m._bl_selection_handle(this.id, handle, x, y, done ? 1 : 0));
  }

  /** @internal Click, key or text into the page. */
  userInput(focus = true): void {
    if (focus) {
      // A click or tap can move the caret
      this.forgetImeText();
      this.focus();
    }
    this.host.gesture();
    if (!this.userActivated) {
      this.userActivated = true;
      this.emit('user-activation', {});
    }
  }

  /** @internal */
  emit<K extends keyof ViewEvents>(type: K, event: ViewEvents[K]): void {
    this.events.emit(type, event);
  }

  on<K extends keyof ViewEvents>(type: K, listener: (event: ViewEvents[K]) => void): Unsubscribe {
    return this.events.on(type, listener);
  }

  attach(container: HTMLElement): void {
    if (this.closed || container === this.container) return;
    // Moved elements lose the focus
    const { focused } = this;
    this.place(container);
    if (focused) this.focus();
    this.measure();
    this.updateVisibility();
  }

  detach(): void {
    if (!this.container) return;
    this.resizeObserver.disconnect();
    this.pdfs?.place(null, false);
    this.canvas.remove();
    this.tiles?.place();
    this.ime.remove();
    this.fieldArrows.remove();
    this.selectionHandles.place();
    this.accessibilityButton?.remove();
    this.container = null;
    this.placeAccessibility();
    this.updateVisibility();
  }

  private place(container: HTMLElement): void {
    this.resizeObserver.disconnect();
    container.append(this.canvas, this.ime);
    this.container = container;
    this.pdfs?.place(container, this.visible);
    this.resizeObserver.observe(this.canvas);
    this.canvas.style.display = this.visible ? 'block' : 'none';
    this.tiles?.place();
    this.selectionHandles.place();
    this.placeAccessibility();
  }

  /** @internal Container while attached (fullscreen). */
  get element(): HTMLElement | null {
    return this.container;
  }

  private measureNow(): { width: number; height: number } | null {
    let rect = this.container ? this.canvas.getBoundingClientRect() : null;
    if (rect && (!rect.width || !rect.height) && this.container)
      rect = this.container.getBoundingClientRect();
    if (!rect?.width || !rect.height) return null;
    return {
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
  }

  /**
   * The canvas shows its frame pixel for pixel at the view's pixel ratio, anchored at the top
   * left: its box is `ratio` times the view, shrunk back with a transform, and the frame keeps
   * its natural size in it (`object-fit: none`). A frame of another size (after a rotation or
   * an on-screen keyboard, until the engine painted the new size) is cut off or leaves the rest
   * empty instead of being stretched, like Chrome.
   */
  private fitCanvas(): void {
    const ratio = this.host.pixelRatio();
    if (ratio === this.canvasRatio) return;
    this.canvasRatio = ratio;
    const style = this.canvas.style;
    style.width = `${ratio * 100}%`;
    style.height = `${ratio * 100}%`;
    style.transform = `scale(${1 / ratio})`;
    this.tiles?.place();
  }

  /** @internal Sends the current size (resize, pixel ratio change). */
  measure(force = false): void {
    this.fitCanvas();
    this.selectionHandles.place();
    const size = this.measureNow();
    if (!size || !this.alive) return;
    if (!force && size.width === this.size.width && size.height === this.size.height) return;
    this.size = size;
    this.placeAccessibility();
    this.host.module._bl_resize(this.id, size.width, size.height, this.host.pixelRatio());
  }

  /** @internal Last size sent to the engine. */
  get viewSize(): { width: number; height: number } {
    return this.size;
  }

  /** @internal */
  updateVisibility(): void {
    const visible = this.visible && !!this.container && !this.host.pageHidden();
    if (visible === this.engineVisible || !this.alive) return;
    this.engineVisible = visible;
    this.tiles?.setVisible(visible);
    this.host.module._bl_set_visible(this.id, visible ? 1 : 0);
    if (!visible) this.dropLeftVideos?.();
  }

  // A view with an open dialog answers only after it (the engine holds its calls back)
  private call(fn: (module: EngineModule) => void, expectAnswer = false): void {
    if (!this.alive) return;
    if (expectAnswer && !this.host.requests.hasDialog(this)) this.host.watchdog.expectAnswer();
    fn(this.host.module);
  }

  // Like Chrome, a navigation first ends the open dialogs of the view with their default answer
  private navigate(fn: (module: EngineModule) => void, expectAnswer = false): void {
    if (!this.alive) return;
    this.fallback.start('');
    this.host.requests.closeDialogs(this);
    this.call(fn, expectAnswer);
  }

  get pendingURL(): string {
    return this.pending.url;
  }

  load(url: string): void {
    this.loadAddress(url, 0);
  }

  private loadAddress(url: string, linkSource: number): void {
    const address = typedAddress(url);
    this.pending.start(address);
    // Without a document address (mailto:, an invalid one) the engine decides as for a link
    this.loadFromPage(address || url, linkSource);
    this.fallback.start(httpFallback(url));
  }

  /** @internal An address a page asked for (a popup nobody shows): no pending address. */
  loadFromPage(url: string, linkSource = this.id): void {
    this.navigate((m) => m._bl_load_url(this.id, this.host.text(url), linkSource), true);
  }

  loadHTML(html: string, baseURL: string): void {
    this.navigate(
      (m) => m._bl_load_html(this.id, this.host.text(html), this.host.text(baseURL)),
      true,
    );
  }

  reload({ bypassCache = false }: { bypassCache?: boolean } = {}): void {
    this.navigate((m) => m._bl_reload(this.id, Number(bypassCache)), true);
  }

  stop(): void {
    this.fallback.start('');
    this.call((m) => m._bl_stop(this.id));
    this.endPending();
  }

  back(): void {
    this.go(-1);
  }

  forward(): void {
    this.go(1);
  }

  go(offset: number): void {
    if (!Number.isInteger(offset) || offset === 0) return;
    this.pending.start(this.historyEntry(offset));
    this.navigate((m) => m._bl_go(this.id, offset));
  }

  // Address of the back/forward entry at offset from the current one, '' when unknown
  private historyEntry(offset: number): string {
    const history = this.history;
    return history ? typedAddress(history.entries[history.index + offset]?.url ?? '') : '';
  }

  /** @internal The pending navigation ended without an engine event (stop, beforeunload stays). */
  endPending(): void {
    if (this.pending.end()) this.emitNavigation();
  }

  private emitNavigation(): void {
    this.emit('navigation', {
      url: this.url,
      pendingURL: this.pending.url,
      canGoBack: this.canGoBack,
      canGoForward: this.canGoForward,
      loading: this.loading,
      history: this.history,
    });
  }

  restoreHistory(history: SessionHistory): void {
    const { entries, index } = history;
    this.pending.start(
      typedAddress(entries[Math.min(Math.max(index, 0), entries.length - 1)]?.url ?? ''),
    );
    this.navigate(
      (m) => m._bl_restore_history(this.id, this.host.text(JSON.stringify(history))),
      true,
    );
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.pdfs?.place(this.container, visible);
    this.canvas.style.display = visible ? 'block' : 'none';
    this.tiles?.place();
    this.selectionHandles.place();
    this.placeAccessibility();
    this.updateVisibility();
    if (visible) this.measure();
  }

  /**
   * Opens the on-screen keyboard for the page's field that just got an input mode, only while the
   * user's tap still counts (transient activation), so a page cannot open it by itself. Chrome opens
   * it at a tap only when the focused element wants one at that moment, but the page's field comes
   * from the engine after the tap; a focus by script after a tap opens it too, and Chrome closes
   * such a keyboard for none. (One from VirtualKeyboard.show() stayed open after none and blur().)
   * A later tap while the mode is set opens it again without help.
   */
  private showKeyboard(): void {
    if (!focusOpensKeyboard() || document.activeElement !== this.ime) return;
    if (!navigator.userActivation?.isActive) return;
    this.ime.blur();
    this.ime.focus({ preventScroll: true });
  }

  get focused(): boolean {
    const { activeElement } = document;
    return this.alive && (activeElement === this.ime || !!this.mirror?.contains(activeElement));
  }

  focus(): void {
    if (!this.alive) return;
    this.host.focusView(this);
    if (this.mirror) this.mirror.moveFocus();
    else this.ime.focus({ preventScroll: true });
  }

  /** @internal Engine focus flag of the page (one focused view at a time). */
  setEngineFocus(focused: boolean): void {
    this.call((m) => m._bl_focus(this.id, focused ? 1 : 0));
  }

  focusFirstElement(forward: boolean): void {
    this.focus();
    this.call((m) => m._bl_focus_initial(this.id, forward ? 1 : 0));
  }

  setZoom(zoom: number): void {
    if (!(zoom > 0) || !Number.isFinite(zoom)) return;
    const changed = zoom !== this.zoom;
    this.zoom = zoom;
    if (changed) this.pdfs?.main?.controls?.zoom?.(zoom);
    this.call((m) => m._bl_set_zoom(this.id, zoom));
    if (changed) this.emit('zoom', { zoom });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.call((m) => m._bl_set_muted(this.id, muted ? 1 : 0));
  }

  find(text: string, options?: { backwards?: boolean; again?: boolean }): void {
    const controls = this.pdfs?.main?.controls;
    if (controls?.find) {
      controls.find(text, options);
      return;
    }
    this.call(
      (m) =>
        m._bl_find(
          this.id,
          this.host.text(text),
          options?.backwards ? 1 : 0,
          options?.again ? 1 : 0,
        ),
      true,
    );
  }

  stopFind(): void {
    const controls = this.pdfs?.main?.controls;
    if (controls?.find) {
      controls.find('');
      return;
    }
    this.call((m) => m._bl_find_done(this.id));
  }

  print(): void {
    const pdf = this.pdfs?.main;
    if (pdf) {
      if (pdf.controls?.print) {
        pdf.controls.print();
        return;
      }
      void pdf.ready.then((file) => {
        if (file && this.pdfs?.main === pdf)
          this.emit('print', { pdf: file, title: file.name.replace(/\.pdf$/i, '') });
      });
      return;
    }
    this.call((m) => m._bl_print(this.id));
  }

  copyImage(x: number, y: number): void {
    if (!this.alive) return;
    // The write starts now with the image still on the way, so it keeps the click's permission
    this.host.writeClipboard({
      text: '',
      html: '',
      image: this.host.imageCopies.request(this.id, x, y),
    });
  }

  mediaAction(x: number, y: number, action: MediaAction, enable: boolean): void {
    this.call((m) => m._bl_media_action(this.id, x, y, this.host.text(action), enable ? 1 : 0));
  }

  replaceMisspelling(word: string, replacement: string): void {
    this.spellingAction('replace', word, replacement);
  }

  addToDictionary(word: string): void {
    this.spellingAction('add', word, '');
  }

  private spellingAction(action: 'replace' | 'add', word: string, replacement: string): void {
    this.call((m) =>
      m._bl_spelling_action(
        this.id,
        this.host.text(action),
        this.host.text(word),
        this.host.text(replacement),
      ),
    );
  }

  download(url: string): void {
    this.call((m) => m._bl_download(this.id, this.host.text(url)));
  }

  savePage(): void {
    if (this.pdfs?.main) {
      this.pdfs.main.save();
      return;
    }
    this.call((m) => m._bl_save_page(this.id));
  }

  viewSource(): void {
    if (/^https?:/.test(this.url))
      this.emit('open-tab', { url: `view-source:${this.url}`, disposition: 'foreground' });
  }

  command(name: EditCommand): void {
    this.call((m) => m._bl_command(this.id, this.host.text(name)));
  }

  paste(content: string | PasteContent): void {
    const { text, html } = typeof content === 'string' ? { text: content } : content;
    this.call((m) => {
      if (html) m._bl_set_clipboard(this.host.text(JSON.stringify({ text, html })));
      else m._bl_set_clipboard_text(this.host.text(text));
      m._bl_command(this.id, this.host.text('Paste'));
    });
  }

  exitFullscreen(): void {
    this.host.fullscreen.setFullscreen(this, false);
    this.call((m) => m._bl_exit_fullscreen(this.id));
  }

  close(options?: { force?: boolean }): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    if (!this.alive || options?.force || !this.hasBeforeUnload) {
      this.closeNow();
      return Promise.resolve(true);
    }
    if (!this.closing) {
      this.closing = new Promise((resolve) => {
        this.resolveClosing = resolve;
      });
      this.call((m) => m._bl_try_close(this.id), true);
      // An open beforeunload question waits for the user, the answer comes as 'try-close'
      this.closeTimer = setTimeout(() => {
        if (!this.host.requests.hasDialog(this, 'beforeunload')) this.closeNow();
      }, BEFOREUNLOAD_TIMEOUT_MS);
    }
    return this.closing;
  }

  // Closing by the host: like Chrome takes the page state of a tab it closes, view.history
  // holds the scroll position of the last second when 'close' comes (Ctrl+Shift+T, sessions)
  private closeNow(): void {
    if (this.alive) this.host.syncHistory(CLOSE_HISTORY_WAIT_MS);
    this.dispose();
  }

  /** @internal Closes the view (also after window.close() or when the browser ends). */
  dispose(): void {
    if (this.closed) return;
    const alive = this.alive;
    this.closed = true;
    clearTimeout(this.imeModeTimer);
    clearTimeout(this.closeTimer);
    this.lifetime.abort();
    this.keys.clear();
    this.host.requests.closeView(this);
    this.host.fullscreen.setFullscreen(this, false);
    if (alive) {
      const { module } = this.host;
      module._bl_destroy_view(this.id);
      module._bl_remove_path(this.host.text(uploadDirectory(this.id)));
    }
    this.resizeObserver.disconnect();
    this.canvas.remove();
    this.pdfs?.remove();
    this.tiles?.remove();
    this.ime.remove();
    this.mirror?.remove();
    this.accessibilityButton?.remove();
    this.container = null;
    this.resolveClosing?.(true);
    this.resolveClosing = null;
    this.host.removeView(this);
    this.emit('close', {});
    this.events.clear();
  }

  /** @internal Aborted when the view closes. */
  get signal(): AbortSignal {
    return this.lifetime.signal;
  }

  /** @internal The engine needs a new frame: on the next display refresh. */
  needsFrame(): void {
    if (this.frameRequested || this.closed) return;
    this.frameRequested = true;
    requestAnimationFrame(() => {
      this.frameRequested = false;
      if (this.alive) this.host.module._bl_frame(this.id);
    });
  }

  /** @internal A frame is ready in shared memory (only without OffscreenCanvas transfer). */
  presentFrame(
    ptr: number,
    width: number,
    height: number,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    const context = this.context2d;
    if (!context) return;
    this.host.module.blPutFrame(context, ptr, width, height, x, y, w, h);
  }

  // Input field at the caret: the input method shows its suggestions there
  private placeIme(): void {
    const caret = this.caret;
    if (!caret || !this.container) return;
    const rect = this.canvas.getBoundingClientRect();
    this.ime.style.left = `${rect.left + caret.x}px`;
    this.ime.style.top = `${rect.top + caret.y}px`;
    this.ime.style.height = `${Math.max(caret.height, 10)}px`;
    this.fieldArrows.place();
  }

  /** @internal Engine event of this view (other types are ignored). */
  engineEvent(type: string, data: Record<string, unknown>): void {
    switch (type) {
      case 'pdf-open':
      case 'pdf-layout':
      case 'pdf-end':
      case 'pdf-close':
        this.pdfs?.event(type, data);
        return;
      case 'navigation-start':
        this.emit('navigation-start', {});
        return;
      case 'navigation': {
        const url = String(data.url ?? '');
        const history = (data.history as SessionHistory | undefined) ?? null;
        this.url = url;
        this.canGoBack = !!data.canGoBack;
        this.canGoForward = !!data.canGoForward;
        this.loading = !!data.loading;
        if (history) this.history = history;
        this.pending.update(url, this.loading);
        this.emitNavigation();
        return;
      }
      case 'history':
        this.history = data as unknown as SessionHistory;
        this.emit('history', { history: this.history });
        return;
      case 'scroll':
        this.emit('scroll', {
          x: Number(data.x) || 0,
          y: Number(data.y) || 0,
          user: !!data.user,
        });
        return;
      case 'title':
        this.title = String(data.title ?? '');
        this.showLabel();
        this.emit('title', { title: this.title, url: String(data.url ?? this.url) });
        return;
      case 'progress':
        this.emit('progress', { value: Number(data.progress) || 0 });
        return;
      case 'commit': {
        // A new document (its navigation event follows): no user activation yet, the questions
        // of the page left are dismissed
        const errorPage = (data.errorPage as string | undefined) || null;
        this.host.requests.closePermissions(this);
        this.pending.end();
        this.fallback.commit(errorPage);
        this.userActivated = false;
        this.menuGeneration++;
        this.emit('commit', { errorPage });
        return;
      }
      case 'first-layout':
      case 'first-paint':
        this.emit(type, {});
        return;
      case 'load': {
        this.loading = false;
        this.emit('load', {});
        const fallback = this.fallback.load();
        if (fallback) this.load(fallback);
        return;
      }
      case 'error':
        this.loading = false;
        this.fallback.error();
        this.pending.end();
        this.emit('error', { description: String(data.description ?? '') });
        return;
      case 'hover':
        this.canvas.title = String(data.tooltip ?? '');
        this.emit('hover', { url: (data.link as string) || null });
        return;
      case 'find':
        this.emit('find', {
          text: String(data.text ?? ''),
          matches: Number(data.matches) || 0,
          index: Number(data.index) || 0,
          more: !!data.more,
        });
        return;
      case 'fullscreen':
        this.host.fullscreen.setFullscreen(this, !!data.on);
        this.emit('fullscreen', { active: !!data.on });
        return;
      case 'pointer-lock':
        this.host.fullscreen.setPointerLock(this, !!data.on);
        return;
      case 'media-state':
        this.audible = !!data.audio;
        this.emit('media-state', { audible: this.audible });
        return;
      case 'capture-state':
        this.emit('capture-state', { active: !!data.active });
        return;
      case 'beforeunload':
        this.hasBeforeUnload = !!data.listener;
        this.emit('beforeunload-state', { hasListener: this.hasBeforeUnload });
        return;
      case 'external-url':
        // A navigation went to another app (also after a redirect): the view stays where it is
        this.fallback.start('');
        this.endPending();
        this.emit(type, { url: String(data.url ?? '') });
        return;
      case 'open-tab':
        this.emit(type, {
          url: String(data.url ?? ''),
          disposition:
            data.disposition === 'foreground' || data.disposition === 'window'
              ? data.disposition
              : 'background',
        });
        return;
      case 'popup-blocked':
        this.emit(type, { url: String(data.url ?? ''), origin: String(data.origin ?? '') });
        return;
      case 'focus':
        this.emit('focus-request', {});
        return;
      case 'take-focus':
        if (this.tabFromFieldArrow) return;
        this.emit('take-focus', { forward: data.forward !== false });
        return;
      case 'context-menu': {
        const generation = ++this.menuGeneration;
        const selectionBounds = this.menuByTouch ? this.selectionHandles.bounds() : null;
        this.emit('context-menu', {
          x: Number(data.x) || 0,
          y: Number(data.y) || 0,
          link: String(data.link ?? ''),
          image: String(data.image ?? ''),
          media: menuMedia(
            data.media,
            (id) =>
              this.alive && this.menuGeneration === generation ? this.menuVideo?.(id) : undefined,
            (image) => this.host.writeClipboard({ text: '', html: '', image }),
          ),
          spelling: menuSpelling(data.spelling),
          selection: String(data.selection ?? ''),
          editable: !!data.editable,
          canUndo: !!data.canUndo,
          canRedo: !!data.canRedo,
          canGoBack: !!data.canGoBack,
          canGoForward: !!data.canGoForward,
          touch: this.menuByTouch,
          ...(selectionBounds ? { selectionBounds } : {}),
        } satisfies ContextMenuInfo);
        return;
      }
      case 'tiles':
        this.tiles?.add(
          Number(data.size),
          (data.tiles as number[] | undefined) ?? [],
          (data.regions as TileRegion[] | undefined) ?? [],
          (data.drop as number[] | undefined) ?? [],
        );
        break;
      case 'layers': {
        const add = hostLayerRequests(data.add);
        if (add && Array.isArray(data.keep)) this.tiles?.setHostLayers(data.keep.map(Number), add);
        return;
      }
      case 'cursor':
        this.surface.cursor = String(data.cursor ?? '');
        return;
      case 'touch-selection':
        this.selectionHandles.update(data);
        return;
      case 'caret':
        this.caret = {
          x: Number(data.x) || 0,
          y: Number(data.y) || 0,
          height: Number(data.height) || 0,
        };
        this.placeIme();
        this.setImeContext({
          before: String(data.before ?? ''),
          ...(data.after === undefined
            ? {}
            : { selected: String(data.selected ?? ''), after: String(data.after) }),
        });
        return;
      case 'accessibility':
        this.mirror?.update(data);
        return;
      case 'text-input': {
        // The on-screen keyboard follows the focused field of the page, none without one. A page
        // that moves the focus from one field to another (Google's search box opens an overlay
        // with its own field) passes through none: Android would close the keyboard and not open
        // it again without a new tap, so none applies only when no field follows soon
        const input = textInputOf(data);
        const { mode } = input;
        this.forgetImeText();
        clearTimeout(this.imeModeTimer);
        const apply = () => {
          const opens = mode !== 'none' && this.ime.inputMode === 'none';
          this.ime.inputMode = mode;
          this.setImeTraits(imeTraitsOf(input, this.nextKey));
          this.nextFieldOnEnter = opensNextField(input, this.nextKey);
          if (opens) this.showKeyboard();
        };
        if (mode === 'none' && this.ime.inputMode !== 'none')
          this.imeModeTimer = setTimeout(apply, 300);
        else apply();
        return;
      }
      case 'key-result':
        // The shortcut of an unhandled key runs before held keys go on (it may move the focus)
        if (data.handled === false) this.emit('unhandled-key', unhandledKey(data));
        this.keys.answered();
        return;
      case 'page-drag-start':
        this.onPageDrag?.({
          items: Array.isArray(data.items)
            ? data.items.map((item: { type?: unknown; data?: unknown }) => ({
                type: String(item.type ?? ''),
                data: String(item.data ?? ''),
              }))
            : [],
          effectAllowed: String(data.effectAllowed ?? 'all'),
        });
        return;
      case 'page-drag-end':
        this.onPageDrag?.(null);
        return;
      case 'wheel-result':
        this.onWheelResult?.(!!data.consumed);
        return;
      case 'try-close': {
        clearTimeout(this.closeTimer);
        const resolve = this.resolveClosing;
        this.closing = null;
        this.resolveClosing = null;
        if (data.close) this.closeNow();
        resolve?.(!!data.close);
        return;
      }
      case 'close':
        this.dispose();
        return;
    }
  }
}
