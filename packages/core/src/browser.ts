import { trackClipboardWrite, writeHostClipboard } from './clipboard.js';
import {
  accessibilityState,
  type Config,
  colorScheme,
  engineEnv,
  languages,
  maxPixelRatio,
  PERMISSION_KINDS,
  permissionChange,
  preferenceFlags,
  preferences,
  resolveConfig,
} from './config.js';
import { ImageCopies } from './copy-image.js';
import { Debug } from './debug.js';
import { HostDownloads } from './download-stream.js';
import { Downloads } from './downloads.js';
import { Emitter } from './emitter.js';
import {
  checkEngine,
  type EngineModule,
  loadDeferredCode,
  loadEngineFiles,
  provideEngineFiles,
} from './engine.js';
import { BrowserLiteError } from './errors.js';
import { answerScriptMessage, attachExtensions } from './extensions/attach.js';
import type { ExtensionLink } from './extensions/link.js';
import { Fullscreen } from './fullscreen.js';
import { requestHandler } from './handlers.js';
import { Online } from './online.js';
import { storePermission } from './permissions.js';
import { redirectPopup } from './popups.js';
import { Requests } from './requests.js';
import { Screen } from './screen.js';
import { ServiceRegistry } from './service-context.js';
import { registerServiceWorker } from './service-worker.js';
import { holdStorageLock, keepCommits, leftCommits, namespaceDirectory } from './storage.js';
import { checkSupport } from './support.js';
import type {
  AccessibilityState,
  Browser,
  BrowserEvents,
  BrowserOptions,
  BrowserStorage,
  ClipboardWriteRequest,
  ColorScheme,
  ConsoleMessage,
  Download,
  PermissionDecision,
  PermissionKind,
  Preferences,
  RequestHandlers,
  Unsubscribe,
  ViewOptions,
  WarningCode,
} from './types.js';
import { Uploads } from './uploads.js';
import { errorText } from './util.js';
import { type ViewHost, ViewImpl } from './view.js';
import { Watchdog } from './watchdog.js';

const CONSOLE_LEVELS = ['log', 'warn', 'error', 'debug', 'info'] as const;

// Payload of the engine events console and service-worker-console
function consoleMessage(data: Record<string, unknown>): ConsoleMessage {
  return {
    level: CONSOLE_LEVELS[Number(data.level)] ?? 'log',
    message: String(data.message ?? ''),
    source: String(data.source ?? ''),
    line: Number(data.line) || 0,
  };
}

// The prefix first: the message is text, not a format string of the host console (the engine
// formatted it)
function logConsoleMessage(prefix: string, { level, message, source, line }: ConsoleMessage): void {
  console[level](prefix, message, ...(source ? [`(${source}:${line})`] : []));
}

/** Longest crash reason in characters (message and stack). */
const MAX_CRASH_REASON = 4096;
// Run dependency of the engine module: main() waits for the storage (prepareStorage)
const STORAGE_DEPENDENCY = 'bl-storage';
// How long the page waits for the last writes of the engine when it is left (ms)
const LEAVE_WAIT = 500;
// The same when the engine crashed: its thread may not answer any more
const CRASH_WAIT = 100;

type EventHandler = (
  data: Record<string, unknown>,
  view: ViewImpl | undefined,
  viewId: number,
) => void;

/** The live browser of this page (one at a time). */
let live: BrowserImpl | null = null;
/** An earlier engine could not be stopped (blShutdown failed): its threads may still run. */
let leaked = false;

/**
 * Starts the engine and resolves when it is ready. One browser per page at a time; destroy it
 * before creating the next.
 * @throws BrowserLiteError with code `invalid-options`, `not-cross-origin-isolated`,
 * `unsupported`, `already-running`, `engine-missing` or `engine-load-failed`.
 */
export async function createBrowser(options: BrowserOptions): Promise<Browser> {
  if (typeof location === 'undefined' || typeof document === 'undefined')
    throw new BrowserLiteError('unsupported', 'createBrowser needs a browser page', {
      missing: ['document'],
    });
  const config = resolveConfig(options, location.href);
  const support = checkSupport();
  if (support.missing.includes('crossOriginIsolated'))
    throw new BrowserLiteError(
      'not-cross-origin-isolated',
      'The page needs the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp',
    );
  if (!support.supported)
    throw new BrowserLiteError('unsupported', `Missing: ${support.missing.join(', ')}`, {
      missing: support.missing,
    });
  if (live)
    throw new BrowserLiteError('already-running', 'A browser is already running on this page');
  if (leaked)
    throw new BrowserLiteError(
      'already-running',
      'The previous engine could not be stopped; reload the page',
    );
  const browser = new BrowserImpl(config);
  live = browser;
  try {
    await browser.start();
  } catch (error) {
    await browser.destroy();
    throw error instanceof BrowserLiteError
      ? error
      : new BrowserLiteError('engine-load-failed', String((error as Error)?.message ?? error), {
          cause: error,
        });
  }
  return browser;
}

class StorageImpl implements BrowserStorage {
  persistent = false;
  directory: FileSystemDirectoryHandle | null = null;

  constructor(private readonly browser: BrowserImpl) {}

  flush(waitMs = 0): void {
    if (this.persistent && this.browser.ready) this.browser.module._bl_storage_flush(waitMs);
  }

  /** The engine is about to end: what the pages stored last is there at the next start. */
  leave(waitMs = LEAVE_WAIT): void {
    if (this.persistent && this.browser.ready) this.browser.module._bl_storage_leave(waitMs);
  }

  clearSiteData(url: string): void {
    this.browser.assertReady();
    const target = typeof url === 'string' && URL.canParse(url) ? new URL(url) : null;
    if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:'))
      throw new BrowserLiteError('invalid-options', 'clearSiteData needs an HTTP or HTTPS URL');
    this.browser.module._bl_clear_site_data(this.browser.text(target.origin));
  }

  async clearCaches(): Promise<void> {
    const { module } = this.browser;
    await module.blClearHttpCache?.().catch(() => {});
  }
}

class BrowserImpl implements Browser, ViewHost {
  private phase: 'starting' | Browser['state'] = 'starting';
  readonly views = new Map<number, ViewImpl>();
  readonly storage: StorageImpl;
  readonly debug?: Debug;
  readonly module: EngineModule;
  readonly watchdog: Watchdog;
  readonly requests: Requests;
  readonly uploads: Uploads;
  readonly fullscreen: Fullscreen;
  readonly imageCopies: ImageCopies;
  private readonly events = new Emitter<BrowserEvents>();
  private readonly lifetime = new AbortController();
  readonly screen: Screen;
  private readonly handlers = new Map<string, EventHandler>();
  private readonly services: ServiceRegistry;
  private readonly downloads: Downloads;
  private readonly network: Online;
  private readonly warnings: [WarningCode, string][] = [];
  private nextViewId = 1;
  accessibility: AccessibilityState;
  private focused: ViewImpl | null = null;
  private releaseLock: (() => void) | null = null;
  private extensions: ExtensionLink | null = null;
  private failStart: ((error: Error) => void) | null = null;
  private registration: Promise<ServiceWorkerRegistration | null> | null = null;

  constructor(readonly config: Config) {
    this.storage = new StorageImpl(this);
    this.accessibility = config.accessibility;
    this.module = this.createModule();
    this.watchdog = new Watchdog(this.module, (hung) =>
      this.events.emit(hung ? 'unresponsive' : 'responsive', {}),
    );
    this.requests = new Requests(this);
    this.uploads = new Uploads(this);
    this.fullscreen = new Fullscreen(this.module, () => this.views.values());
    this.network = new Online(this.module, config.transport, (connected) =>
      this.events.emit('network', { connected }),
    );
    this.downloads = new Downloads(
      this,
      new HostDownloads(() => this.serviceWorker(), this.lifetime.signal),
    );
    this.imageCopies = new ImageCopies(this.module);
    this.screen = new Screen(this.module, config, () => {
      for (const view of this.views.values()) view.measure(true);
    });
    if (config.debug) this.debug = new Debug(this);
    this.services = new ServiceRegistry(this, this.lifetime.signal);
    this.registerCoreEvents();
  }

  get state(): Browser['state'] {
    return this.phase === 'starting' ? 'destroyed' : this.phase;
  }

  get ready(): boolean {
    return this.phase === 'ready';
  }

  get online(): boolean {
    return this.network.value;
  }

  /** The worker of the `serviceWorker` option (media files, downloads), registered once. */
  serviceWorker(): Promise<ServiceWorkerRegistration | null> {
    this.registration ??= registerServiceWorker(
      this.config.serviceWorker,
      (code, message) => this.warn(code, message),
      this.lifetime.signal,
    );
    return this.registration;
  }

  /** Emits `download`; false when nobody listens. */
  announceDownload(download: Download): boolean {
    this.events.emit('download', { download });
    return this.events.has('download');
  }

  async start(): Promise<void> {
    const { config } = this;
    const signal = this.lifetime.signal;
    // The engine files load from now on, while the storage lock and beforeStart run
    const files = loadEngineFiles(config.engineBase, config.onProgress, signal);
    // The rest of a split engine, handed over once the engine runs
    let engineRuns: (module: EngineModule | null) => void = () => {};
    const running = new Promise<EngineModule | null>((resolve) => {
      engineRuns = resolve;
    });
    const stopped = () => engineRuns(null);
    signal.addEventListener('abort', stopped, { once: true });
    loadDeferredCode(config.engineBase, files, running, { signal })
      .catch((error) => {
        if (!signal.aborted)
          console.warn('[browser-lite] engine.deferred chunks failed to load:', error);
      })
      .finally(() => signal.removeEventListener('abort', stopped));
    config.transport.preconnect?.();
    // The storage lock, the directory and beforeStart (for example a profile from a server) run
    // while the engine compiles, instantiates and loads its workers: only main() of the engine
    // waits for them (a run dependency, below)
    const storage = this.prepareStorage();

    // The synchronous part of setup (module hooks, handlers) runs now, async preparation
    // (service worker) while the engine loads
    void this.serviceWorker();
    const context = this.services.context;
    const prepared = Promise.all(config.services.map((service) => service.setup(context)));
    prepared.catch(() => {});
    const features = [...new Set(config.services.flatMap((service) => service.features))];
    this.module.preRun = [
      (module) => {
        module.addRunDependency(STORAGE_DEPENDENCY);
        void storage.then((persistent) => {
          if (signal.aborted) return;
          Object.assign(module.ENV, engineEnv(config, features, persistent));
          const commits = persistent ? leftCommits(config.namespace) : null;
          if (commits) module.ENV.BL_LEFT_COMMITS = commits;
          module.removeRunDependency(STORAGE_DEPENDENCY);
        });
      },
    ];

    // Engine errors (traps, aborts) reach the page as error events: from a thread as the
    // ErrorEvent of its worker, whose error and stack the worker left in engine memory
    // (blCrashReason), from the main thread as the error itself. Only errors of the engine
    // scripts count: the embedding page may run WebAssembly of its own.
    const fromEngine = (error: unknown, filename = '') => {
      if (!(error instanceof WebAssembly.RuntimeError || error instanceof ErrorEvent)) return false;
      const base = config.engineBase;
      if (filename.startsWith(base)) return true;
      if (error instanceof ErrorEvent) return error.filename.startsWith(base);
      return (error.stack ?? '').includes(base);
    };
    const reason = (error: WebAssembly.RuntimeError | ErrorEvent, fallback: string) =>
      (
        (error instanceof ErrorEvent
          ? this.module.blCrashReason?.() || error.message
          : errorText(error)) || fallback
      ).slice(0, MAX_CRASH_REASON);
    // While the page goes away its requests are cancelled, a thread that waits for one fails:
    // no crash then. A page that is left ends its engine after a last write (leave), also one
    // that goes into the back-forward cache: there Safari keeps the engine's memory, address
    // space and OPFS files, so a new start in the same tab fails, and it gives up the storage lock
    // of the cached page.
    let leaving = false;
    addEventListener(
      'pagehide',
      () => {
        leaving = true;
        this.syncHistory();
        this.leave();
      },
      { signal },
    );
    addEventListener(
      'error',
      (event) => {
        if (!leaving && fromEngine(event.error, event.filename))
          this.crashed(reason(event.error, event.message));
      },
      { signal },
    );
    addEventListener(
      'unhandledrejection',
      (event) => {
        if (!leaving && fromEngine(event.reason)) this.crashed(reason(event.reason, ''));
      },
      { signal },
    );

    const failed = new Promise<never>((_, reject) => {
      this.failStart = reject;
    });
    // A failed compilation must also stop a still pending data download.
    files.wasm.catch((error) => this.failStart?.(error));
    const ready = new Promise<void>((resolve) => {
      this.module.onEngineReady = () => resolve();
    });
    // engine.data has to be there when the module starts, engine.wasm compiles on meanwhile
    const [factory, data] = await Promise.race([Promise.all([files.factory, files.data]), failed]);
    provideEngineFiles(this.module, files.wasm, data, (error) =>
      this.failStart?.(
        new BrowserLiteError('engine-load-failed', `Engine start failed: ${error}`, {
          cause: error,
        }),
      ),
    );
    await Promise.race([
      factory(this.module).then(
        () => {
          checkEngine(this.module);
          engineRuns(this.module);
          return ready;
        },
        (error: unknown) => {
          throw new BrowserLiteError('engine-load-failed', `Engine start failed: ${error}`, {
            cause: error,
          });
        },
      ),
      failed,
    ]);
    await Promise.race([prepared, failed]);
    this.failStart = null;
    if (this.phase !== 'starting')
      throw new BrowserLiteError('destroyed', 'Destroyed while starting');
    this.phase = 'ready';
    this.afterReady();
  }

  /** Storage lock, directory and beforeStart; resolves whether the engine stores persistently. */
  private async prepareStorage(): Promise<boolean> {
    const { config } = this;
    if (!config.persistent) return false;
    const { signal } = this.lifetime;
    const release = await holdStorageLock(config.namespace, signal);
    if (!release) {
      if (!signal.aborted)
        this.warn(
          'storage-locked',
          `Storage "${config.namespace}" is used by another tab: data stays in memory here`,
        );
      return false;
    }
    // The start may fail while waiting for the lock, the directory or the profile.
    // A profile writer already running needs exclusive access until it finishes.
    try {
      if (signal.aborted) return false;
      const directory = await namespaceDirectory(config.namespace);
      if (signal.aborted) return false;
      if (directory && config.beforeStart) {
        try {
          await config.beforeStart(directory);
        } catch (error) {
          console.warn('[browser-lite] storage.beforeStart failed:', error);
        }
      }
      if (signal.aborted) return false;
      this.releaseLock = release;
      this.storage.directory = directory;
      this.storage.persistent = !!directory;
      return this.storage.persistent;
    } finally {
      if (!this.releaseLock) release();
    }
  }

  private afterReady(): void {
    const { module, config } = this;
    const signal = this.lifetime.signal;
    module._bl_set_user_agent(this.text(config.userAgent));
    module._bl_set_languages(this.text(config.languages.join(',')));
    module._bl_set_preferences(preferenceFlags(config.preferences));
    for (const [origin, kind, value] of config.permissions.entries())
      if (
        PERMISSION_KINDS.includes(kind as PermissionKind) &&
        (value === 'grant' || value === 'deny')
      )
        module._bl_set_permission(this.text(kind), this.text(origin), value === 'grant' ? 1 : 2);
    if (this.accessibility === 'on') module._bl_set_accessibility(1);
    this.screen.start(signal);
    for (const service of config.services) service.start(this.services.context);
    this.watchdog.start();

    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) {
          this.syncHistory();
          this.storage.flush();
        }
        for (const view of this.views.values()) view.updateVisibility();
      },
      { signal },
    );
    // A navigation or reload of the host page goes on running it until the next page answers:
    // the engine writes meanwhile
    addEventListener('beforeunload', () => this.storage.flush(), { signal });
    this.fullscreen.start(signal);
    this.network.start(signal);
    if (config.extensions) this.extensions = attachExtensions(config.extensions, this);

    // Warnings of the start go out once the caller could subscribe
    const warnings = this.warnings.splice(0);
    if (warnings.length)
      setTimeout(() => {
        for (const [code, message] of warnings) this.events.emit('warning', { code, message });
      });
  }

  private createModule(): EngineModule {
    const base = this.config.engineBase;
    const module: Partial<EngineModule> = {
      blTransport: this.config.transport,
      locateFile: (path) => new URL(path, base).href,
      mainScriptUrlOrBlob: `${base}engine.js`,
      print: (text) => console.log('[engine]', text),
      printErr: (text) => console.warn('[engine]', text),
      onEngineEvent: (view, type, payload, fromEngineThread) =>
        this.onEngineEvent(view, type, payload, fromEngineThread),
      onEngineFrame: (view, ptr, width, height, x, y, w, h) => {
        this.watchdog.answered();
        this.views.get(view)?.presentFrame(ptr, width, height, x, y, w, h);
        if (this.ready) this.module._bl_frame_presented(view);
      },
      onEngineNeedsFrame: (view) => {
        this.watchdog.answered();
        this.views.get(view)?.needsFrame();
      },
      onEnginePDFData: (view, id, bytes) => this.views.get(view)?.pdfs?.data(id, bytes),
      onEngineDownloadData: (id, bytes) => this.downloads.data(id, bytes),
      onEngineLeftCommits: (commits) => keepCommits(this.config.namespace, commits),
      onEnginePrint: (view, bytes, title) =>
        this.views
          .get(view)
          ?.emit('print', { pdf: new Blob([bytes], { type: 'application/pdf' }), title }),
      onEngineClipboardImage: (png, text, html) => {
        const image = new Blob([png], { type: 'image/png' });
        this.writeClipboard({ text, html, image: Promise.resolve(image) }, image);
      },
      onEngineCopyImage: (request, png) => this.imageCopies.answer(request, png),
      onEngineIcon: (view, _url, mime, bytes) =>
        this.views.get(view)?.emit('icon', {
          blob: bytes.length ? new Blob([bytes], { type: mime || 'image/x-icon' }) : null,
        }),
      engineDialog: (dialog, view, type, origin, message, defaultValue) => {
        this.watchdog.answered();
        this.requests.dialog(dialog, this.views.get(view), type, origin, message, defaultValue);
      },
    };
    return module as EngineModule;
  }

  private onEngineEvent(viewId: number, type: string, payload: string, fromEngineThread: boolean) {
    if (fromEngineThread) this.watchdog.answered();
    if (!this.ready) return;
    let data: Record<string, unknown> = {};
    try {
      if (payload) data = JSON.parse(payload);
    } catch {}
    const view = this.views.get(viewId);
    const handler = this.handlers.get(type);
    if (handler) handler(data, view, viewId);
    else view?.engineEvent(type, data);
  }

  /**
   * Writes through the handler `clipboardWrite`; until the text of a page's copy arrived, a
   * paste takes it.
   */
  writeClipboard(request: ClipboardWriteRequest, image?: Blob): void {
    const write = this.handler('clipboardWrite') ?? writeHostClipboard;
    try {
      const written = Promise.resolve(write(request)).catch((error: unknown) =>
        console.warn('[browser-lite] clipboardWrite failed:', error),
      );
      if (!request.image || image)
        trackClipboardWrite({ text: request.text, html: request.html, image }, written);
    } catch (error) {
      console.warn('[browser-lite] clipboardWrite failed:', error);
    }
  }

  /** The handler of a request: those of the extensions, then the one of the options. */
  handler<K extends keyof RequestHandlers>(type: K): RequestHandlers[K] | undefined {
    return requestHandler(type, this.config.handlers[type], this.extensions?.handlers(type) ?? []);
  }

  /** The extension host lets go of this browser (crash or destroy). */
  private detachExtensions(): void {
    this.extensions?.detach();
    this.extensions = null;
  }

  /** Takes an engine event away from the views; one handler per type. */
  handle<T>(type: string, handler: (data: T, view: ViewImpl | undefined, viewId: number) => void) {
    if (this.handlers.has(type)) throw new Error(`Engine event ${type} is handled twice`);
    this.handlers.set(type, handler as unknown as EventHandler);
  }

  private registerCoreEvents(): void {
    const withView =
      (fn: (view: ViewImpl, data: Record<string, unknown>) => void): EventHandler =>
      (data, view) => {
        if (view && !view.closed) fn(view, data);
      };
    this.handle<Record<string, unknown>>('memory-pressure', (data) =>
      this.events.emit('memory-pressure', {
        footprint: Number(data.footprint) || 0,
        limit: Number(data.limit) || 0,
        level: data.level === 'critical' ? 'critical' : 'moderate',
      }),
    );
    this.handle<Record<string, unknown>>('clipboard', (data) =>
      this.writeClipboard({ text: String(data.text ?? ''), html: String(data.html ?? '') }),
    );
    this.handle<Record<string, unknown>>('console', (data, view) => {
      const entry = consoleMessage(data);
      view?.emit('console', entry);
      if (this.config.debug) logConsoleMessage(`[page ${view?.id ?? 0}]`, entry);
    });
    this.handle<Record<string, unknown>>('service-worker-console', (data) => {
      const entry = consoleMessage(data);
      this.events.emit('service-worker-console', entry);
      if (this.config.debug) logConsoleMessage('[service worker]', entry);
    });
    this.handle<Record<string, unknown>>('extension-message', (data, view) => {
      void answerScriptMessage(this, this.extensions, data, view);
    });
    this.handle<{ opener?: number }>('new-view', (data, _view, viewId) =>
      this.openEngineView(viewId, Number(data.opener)),
    );
    this.handle<Record<string, unknown>>('download-start', (data, view) =>
      this.downloads.start(data, view),
    );
    this.handle<Record<string, unknown>>('download-done', (data) => this.downloads.done(data));
    this.handle(
      'permission',
      withView((view, data) => {
        this.requests.permission(view, data as unknown as Parameters<Requests['permission']>[1]);
      }),
    );
    this.handle<{ id: number }>('clipboard-read', (data, view) => {
      if (view && !view.closed) void this.requests.clipboardRead(view, data);
      else this.module._bl_clipboard_read_answer(Number(data.id), 0);
    });
    this.handle(
      'auth',
      withView((view, data) => {
        this.requests.authenticate(
          view,
          data as unknown as Parameters<Requests['authenticate']>[1],
        );
      }),
    );
    this.handle<{ id?: number }>('auth-cancel', (data) =>
      this.requests.cancelAuth(Number(data.id)),
    );
    this.handle<{ id?: number }>('dialog-cancel', (data) =>
      this.requests.cancelDialog(Number(data.id)),
    );
    this.handle(
      'file-chooser',
      withView((view, data) => {
        this.requests.fileChooser(view, data);
      }),
    );
    this.handle(
      'popup',
      withView((view, data) => {
        this.requests.selectPopup(view, data);
      }),
    );
    this.handle(
      'popup-hide',
      withView((view) => this.requests.hidePicker(view, 'select')),
    );
    this.handle(
      'color-picker',
      withView((view, data) => {
        this.requests.colorPicker(view, data);
      }),
    );
    this.handle(
      'date-time-picker',
      withView((view, data) => {
        this.requests.dateTimePicker(view, data);
      }),
    );
    this.handle(
      'datalist',
      withView((view, data) => {
        this.requests.dataListPopup(view, data);
      }),
    );
    this.handle(
      'datalist-hide',
      withView((view) => this.requests.hidePicker(view, 'datalist')),
    );
    this.handle(
      'picker-hide',
      withView((view) => {
        this.requests.hidePicker(view, 'color');
        this.requests.hidePicker(view, 'datetime');
      }),
    );
  }

  // window.open or target=_blank: the engine opened the view already (with its own id)
  private openEngineView(id: number, openerId: number): void {
    const opener = this.views.get(openerId) ?? null;
    const view = this.addView(id, {}, true);
    if (this.events.has('new-view')) this.events.emit('new-view', { view, opener });
    else redirectPopup(view, opener);
  }

  private addView(id: number, options: ViewOptions, fromEngine: boolean): ViewImpl {
    const view = new ViewImpl(this, id, options, fromEngine);
    this.views.set(id, view);
    this.services.setupView(view);
    this.extensions?.viewAdded(view);
    return view;
  }

  createView(options: ViewOptions = {}): ViewImpl {
    this.assertReady();
    if (typeof options !== 'object' || options === null)
      throw new BrowserLiteError('invalid-options', 'createView needs an options object');
    if (options.container !== undefined && !(options.container instanceof HTMLElement))
      throw new BrowserLiteError('invalid-options', 'container must be an HTMLElement');
    const source = options.linkSource;
    if (source !== undefined && (!source || this.views.get(source.id) !== source))
      throw new BrowserLiteError(
        'invalid-options',
        'linkSource must be an open view of this browser',
      );
    const id = this.nextViewId++;
    return this.addView(id, options, false);
  }

  removeView(view: ViewImpl): void {
    this.views.delete(view.id);
    if (this.focused === view) this.focused = null;
    this.fullscreen.forget(view);
    this.imageCopies.abort(view.id);
  }

  focusView(view: ViewImpl): void {
    if (this.focused === view) return;
    this.focused?.setEngineFocus(false);
    this.focused = view;
    view.setEngineFocus(true);
  }

  defaultSize(): { width: number; height: number } {
    for (const view of this.views.values()) if (view.viewSize.width) return view.viewSize;
    return { width: 1024, height: 768 };
  }

  pageHidden(): boolean {
    return document.hidden;
  }

  pixelRatio(): number {
    return this.screen.pixelRatio();
  }

  presenter(): Worker | null {
    return this.module.blPresenterWorker?.() ?? null;
  }

  gesture(): void {
    this.services.gesture();
  }

  text(value: string | null | undefined): number {
    return this.module.stringToNewUTF8(value ?? '');
  }

  debugState(name: 'audio' | 'media' | 'rtc'): unknown {
    return this.services.debugState(name);
  }

  memoryPressure(): void {
    if (!this.ready) return;
    const size = this.module.blHeap().length;
    this.events.emit('memory-pressure', { footprint: size, limit: size, level: 'critical' });
  }

  warn(code: WarningCode, message: string): void {
    console.warn(`[browser-lite] ${message}`);
    if (this.phase === 'starting') this.warnings.push([code, message]);
    else this.events.emit('warning', { code, message });
  }

  on<K extends keyof BrowserEvents>(
    type: K,
    listener: (event: BrowserEvents[K]) => void,
  ): Unsubscribe {
    return this.events.on(type, listener);
  }

  assertReady(): void {
    if (this.phase === 'destroyed')
      throw new BrowserLiteError('destroyed', 'The browser was destroyed');
    if (this.phase === 'crashed') throw new BrowserLiteError('crashed', 'The engine crashed');
    if (this.phase !== 'ready') throw new BrowserLiteError('destroyed', 'The browser is not ready');
  }

  setColorScheme(scheme: ColorScheme): void {
    this.screen.colorScheme = colorScheme(scheme);
    if (this.ready) this.screen.send();
  }

  setAccessibility(state: AccessibilityState): void {
    const next = accessibilityState(state);
    if (next === this.accessibility) return;
    const turned = (next === 'on') !== (this.accessibility === 'on');
    this.accessibility = next;
    if (turned && this.ready) this.module._bl_set_accessibility(next === 'on' ? 1 : 0);
    for (const view of this.views.values()) view.updateAccessibility();
    this.events.emit('accessibility', { state: next });
  }

  setMaxPixelRatio(limit: number | null): void {
    this.screen.setMaxPixelRatio(maxPixelRatio(limit));
  }

  preconnect(url: string): void {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
    if (this.ready) this.module._bl_preconnect(this.text(url));
  }

  addVisitedLinks(urls: string[]): void {
    if (!Array.isArray(urls))
      throw new BrowserLiteError('invalid-options', 'urls must be an array');
    // The engine takes them separated by newlines, which a parsed address never contains
    const list = urls.filter((url) => typeof url === 'string' && url && !/[\r\n]/.test(url));
    if (this.ready && list.length) this.module._bl_add_visited_links(this.text(list.join('\n')));
  }

  clearVisitedLinks(): void {
    if (this.ready) this.module._bl_clear_visited_links();
  }

  setLanguages(list: string[]): void {
    const checked = languages(list);
    this.config.languages = checked;
    if (this.ready) this.module._bl_set_languages(this.text(checked.join(',')));
  }

  setUserAgent(userAgent: string): void {
    if (typeof userAgent !== 'string')
      throw new BrowserLiteError('invalid-options', 'userAgent must be a string');
    this.config.userAgent = userAgent;
    if (this.ready) this.module._bl_set_user_agent(this.text(userAgent));
  }

  setPreferences(changes: Preferences): void {
    const merged = preferences({ ...this.config.preferences, ...changes });
    this.config.preferences = merged;
    if (this.ready) this.module._bl_set_preferences(preferenceFlags(merged));
  }

  keepWaiting(): void {
    this.watchdog.keepWaiting();
  }

  setPermission(origin: string, kind: PermissionKind, decision: PermissionDecision | null): void {
    const [checkedOrigin, checkedKind] = permissionChange(origin, kind, decision);
    storePermission(this.config.permissions, checkedOrigin, checkedKind, decision);
    if (this.ready)
      this.module._bl_set_permission(
        this.text(checkedKind),
        this.text(checkedOrigin),
        decision === 'grant' ? 1 : decision === 'deny' ? 2 : 0,
      );
  }

  private crashed(reason: string): void {
    if (this.phase === 'starting') {
      this.failStart?.(new BrowserLiteError('engine-load-failed', `Engine stopped: ${reason}`));
      return;
    }
    if (this.phase !== 'ready') return;
    // The commits not on disk yet, for the next start. Also when the page is left right now: WebKit
    // ends what it loads before pagehide, and a worker of the engine that does not load is a crash
    try {
      this.storage.leave(CRASH_WAIT);
    } catch {
      // Memory of a crashed engine
    }
    this.phase = 'crashed';
    console.error('[browser-lite] engine crashed:', reason);
    this.watchdog.stop();
    this.requests.abortAll();
    this.downloads.abortAll();
    this.imageCopies.abort();
    this.detachExtensions();
    this.lifetime.abort();
    this.events.emit('crash', { reason });
  }

  async destroy(): Promise<void> {
    // Answer open dialogs, so their pages finish their scripts before the flush
    this.requests.closeDialogs();
    this.storage.leave();
    this.watchdog.stop();
    this.requests.abortAll();
    this.downloads.abortAll();
    this.imageCopies.abort();
    // While still ready, so the engine closes the pages too. A browser ended by leave still has
    // its views on the page: back from the back-forward cache it shows their last frames above
    // the views of the next browser until this removes them.
    for (const view of [...this.views.values()]) view.dispose();
    if (this.phase !== 'destroyed') this.stopEngine();
    this.events.clear();
  }

  /**
   * The page is left (pagehide, also into the back-forward cache): the engine writes and stops,
   * without events (the page cannot react anymore). Firefox keeps a left page with its engine
   * while the engine's main thread still waits for messages of its threads (#291).
   */
  private leave(): void {
    if (this.phase === 'destroyed') return;
    this.storage.leave();
    this.watchdog.stop();
    this.stopEngine();
  }

  /**
   * Scroll positions the engine has not reported yet (it does at most once a second) arrive now
   * as view events `history`: when the page goes into the background or away (waits up to 200 ms
   * for a busy engine thread), so the embedder saves them with its session, and before a view
   * closes (ViewHost).
   */
  syncHistory(waitMilliseconds = 200): void {
    if (this.ready && this.views.size) this.module._bl_sync_history(waitMilliseconds);
  }

  /** Ends the engine and lets go of it (destroy, leave). */
  private stopEngine(): void {
    this.phase = 'destroyed';
    // The extension host can serve the next browser of the page
    this.detachExtensions();
    this.failStart?.(new BrowserLiteError('destroyed', 'Destroyed while starting'));
    this.lifetime.abort();
    const module = this.module;
    try {
      module.blShutdown?.();
    } catch (error) {
      console.warn('[browser-lite] engine shutdown failed:', error);
      leaked = true;
    }
    // Everything the engine put on the module leads to its memory: without it the memory goes
    // with the next garbage collection, also while an embedder still holds this browser and while
    // the page is in the back-forward cache
    for (const key of Object.keys(module))
      delete (module as unknown as Record<string, unknown>)[key];
    this.releaseLock?.();
    this.releaseLock = null;
    this.storage.persistent = false;
    this.storage.directory = null;
    if (live === this) live = null;
  }
}
