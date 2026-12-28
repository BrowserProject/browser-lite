import { loadEngineFile } from './engine-file.js';
import { BrowserLiteError } from './errors.js';
import type { StartProgress, Transport } from './types.js';

type Export = (...args: number[]) => number;

/** abiVersion of engine/abi.json this core is written for (checked by tests/contract/abi-test.mjs). */
export const ENGINE_ABI_VERSION = 63;

/** Public exports of the engine the core calls (engine/abi.json). */
const ENGINE_EXPORTS = [
  '_bl_create_view',
  '_bl_destroy_view',
  '_bl_load_url',
  '_bl_load_html',
  '_bl_preconnect',
  '_bl_restore_history',
  '_bl_go',
  '_bl_reload',
  '_bl_stop',
  '_bl_try_close',
  '_bl_resize',
  '_bl_set_visible',
  '_bl_focus',
  '_bl_focus_initial',
  '_bl_focus_next_field',
  '_bl_blur_field',
  '_bl_show_focused_picker',
  '_bl_set_zoom',
  '_bl_set_muted',
  '_bl_frame',
  '_bl_frame_presented',
  '_bl_mouse',
  '_bl_mouse_move',
  '_bl_wheel',
  '_bl_touch_scroll',
  '_bl_zoom_wheel',
  '_bl_pinch',
  '_bl_touch',
  '_bl_context_menu',
  '_bl_selection_handle',
  '_bl_key',
  '_bl_insert_text',
  '_bl_set_composition',
  '_bl_confirm_composition',
  '_bl_set_clipboard',
  '_bl_clipboard_read_answer',
  '_bl_set_clipboard_text',
  '_bl_command',
  '_bl_drag',
  '_bl_pointer_lock',
  '_bl_exit_fullscreen',
  '_bl_find',
  '_bl_find_done',
  '_bl_print',
  '_bl_copy_image',
  '_bl_media_action',
  '_bl_spelling_action',
  '_bl_download',
  '_bl_save_page',
  '_bl_choose_files',
  '_bl_remove_path',
  '_bl_popup_choose',
  '_bl_color_chosen',
  '_bl_datetime_chosen',
  '_bl_datalist_choose',
  '_bl_permission_answer',
  '_bl_auth_answer',
  '_bl_set_permission',
  '_bl_set_user_agent',
  '_bl_set_languages',
  '_bl_set_preferences',
  '_bl_set_screen',
  '_bl_set_window',
  '_bl_set_view_origin',
  '_bl_set_online',
  '_bl_set_accessibility',
  '_bl_accessibility_action',
  '_bl_clear_site_data',
  '_bl_storage_flush',
  '_bl_storage_leave',
  '_bl_sync_history',
  '_bl_input_mark',
  '_bl_input_mark_address',
  '_bl_host_wait_address',
  '_bl_eval_script',
  '_bl_memory_report',
  '_bl_memory_used',
  '_bl_crash_for_testing',
  '_bl_memory_limit_for_testing',
  '_bl_frames_shown_for_testing',
  '_bl_gpu_lose_context_for_testing',
  '_bl_gpu_restore_context_for_testing',
  '_bl_webgl_lose_context_for_testing',
  '_bl_host_call_result',
  '_bl_set_user_content',
  '_bl_add_visited_links',
  '_bl_clear_visited_links',
  '_bl_extension_message',
  '_bl_media_event',
  '_bl_media_frame',
  '_bl_media_presented',
  '_bl_media_read',
  '_bl_media_fetch',
  '_bl_media_fetch_cancel',
  '_bl_capture_ended',
  '_bl_capture_failed',
  '_bl_capture_opened',
  '_bl_set_capture_devices',
  '_bl_remote_muted',
  '_bl_geolocation_position',
  '_bl_geolocation_error',
  '_bl_device_orientation',
  '_bl_device_motion',
  '_bl_gamepad',
  '_bl_speech_voices',
  '_bl_speech_event',
  '_bl_speech_recognition_event',
  '_bl_notification_event',
  '_bl_dialog_answer',
  '_bl_download_cancel',
] as const;

/** Public exports of the engine. Strings are UTF-8 pointers the engine frees. */
export type EngineExports = Record<(typeof ENGINE_EXPORTS)[number], Export>;

/** Callbacks the engine calls on the main thread (Module hooks). */
export interface EngineHooks {
  onEngineReady?: () => void;
  onEngineEvent?: (view: number, type: string, payload: string, fromEngineThread: boolean) => void;
  onEngineFrame?: (
    view: number,
    ptr: number,
    width: number,
    height: number,
    dirtyX: number,
    dirtyY: number,
    dirtyWidth: number,
    dirtyHeight: number,
  ) => void;
  onEngineNeedsFrame?: (view: number) => void;
  onEnginePDFData?: (view: number, id: number, bytes: Uint8Array<ArrayBuffer> | null) => void;
  onEngineDownloadData?: (id: number, bytes: Uint8Array<ArrayBuffer>) => void;
  onEnginePrint?: (view: number, bytes: Uint8Array<ArrayBuffer>, title: string) => void;
  onEngineLeftCommits?: (commits: Uint8Array<ArrayBuffer>) => boolean;
  onEngineClipboardImage?: (png: Uint8Array<ArrayBuffer>, text: string, html: string) => void;
  onEngineCopyImage?: (request: number, png: Uint8Array<ArrayBuffer>) => void;
  onEngineIcon?: (view: number, url: string, mime: string, bytes: Uint8Array<ArrayBuffer>) => void;
  onEngineAudio?: (
    type: string,
    id: number,
    ptr: number,
    capacity: number,
    channels: number,
    sampleRate: number,
  ) => void;
  onEngineMedia?: (
    player: number,
    type: string,
    data: Record<string, unknown>,
    bytes: Uint8Array<ArrayBuffer> | null,
  ) => void;
  onEngineMediaFetch?: (
    fetchId: number,
    type: string,
    data: Record<string, unknown> | null,
    bytes: Uint8Array<ArrayBuffer> | null,
  ) => void;
  engineDialog?: (
    dialog: number,
    view: number,
    type: number,
    origin: string,
    message: string,
    defaultValue: string,
  ) => void;
}

/** The Emscripten module of engine.js as far as the core uses it. */
export interface EngineModule extends EngineExports, EngineHooks {
  /** The engine memory as it is now: take it anew for every use, other threads grow it. */
  blHeap(): Uint8Array;
  /** Uploads the changed part of a CPU frame or the whole frame on resize. */
  blPutFrame(
    context: CanvasRenderingContext2D,
    ptr: number,
    width: number,
    height: number,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void;
  ENV: Record<string, string>;
  stringToNewUTF8(text: string): number;
  _malloc(size: number): number;
  _free(ptr: number): void;
  locateFile?: (path: string) => string;
  mainScriptUrlOrBlob?: string;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
  preRun?: ((module: EngineModule) => void)[];
  addRunDependency(id: string): void;
  removeRunDependency(id: string): void;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
  ) => object;
  getPreloadedPackage?: (url: string, size: number) => ArrayBuffer | null;
  blCrashReason?: () => string;
  blTransport?: Transport;
  blEngineWorker?: () => Worker | null;
  blPresenterWorker?: () => Worker | null;
  blWriteFiles?: (files: { file: Blob; path: string }[]) => Promise<boolean[]>;
  blClearHttpCache?: () => Promise<void>;
  blShutdown?: () => void;
  blSetDeferred?: (chunk: number, module: WebAssembly.Module) => Promise<void>;
  blAbiVersion?: number;
}

type Factory = (module: Partial<EngineModule>) => Promise<EngineModule>;

/**
 * Refuses an engine of another contract (an engine release of another version) before the
 * first call into it.
 * @throws BrowserLiteError with code `engine-load-failed`
 */
export function checkEngine(module: EngineModule): void {
  const version = module.blAbiVersion;
  if (version !== ENGINE_ABI_VERSION)
    throw new BrowserLiteError(
      'engine-load-failed',
      `The engine has ABI version ${version ?? 'unknown'}, this core needs ${ENGINE_ABI_VERSION}: use the engine release of the same version as @browser-lite/core`,
    );
  const missing = ENGINE_EXPORTS.filter((name) => typeof module[name] !== 'function');
  if (missing.length)
    throw new BrowserLiteError('engine-load-failed', `The engine lacks ${missing.join(', ')}`);
}

const factories = new Map<string, Promise<Factory>>();

/**
 * Per engine folder what an earlier start in this page tells about the HTTP cache: true when
 * engine.wasm and engine.data arrived, false when one of them failed.
 */
const inCache = new Map<string, boolean>();

/** Requests of the engine files, started before anything else of the start. */
export interface EngineFiles {
  /** engine.js loaded (createBrowserLiteEngine). */
  readonly factory: Promise<Factory>;
  /** engine.wasm, compiled while it downloads. */
  readonly wasm: Promise<WebAssembly.Module>;
  /** engine.data (fonts, certificates, fontconfig). */
  readonly data: Promise<ArrayBuffer>;
  /**
   * True when the files come over the network this time, false when they come from the HTTP cache.
   * An earlier start in this page tells ({@link inCache}), else the resource timing of engine.js
   * does (same release, same folder).
   */
  readonly downloaded: Promise<boolean>;
}

// Streaming compilation requires the exact media type, without parameters.
async function compileEngineFile(response: Response): Promise<WebAssembly.Module> {
  return response.headers.get('Content-Type')?.toLowerCase() === 'application/wasm'
    ? WebAssembly.compileStreaming(response)
    : WebAssembly.compile(await response.arrayBuffer());
}

/** Resolves to true when engine.js came over the network into this page. */
async function scriptDownloaded(scriptUrl: string, factory: Promise<Factory>): Promise<boolean> {
  await factory;
  // After a retry the last request found the file in the cache, an earlier one loaded it
  const entries = performance.getEntriesByName(
    scriptUrl,
    'resource',
  ) as PerformanceResourceTiming[];
  // From the cache a file has no transferSize. In Safari it has 300 bytes, without a body, when the
  // service worker answers and the file is not on the disk yet
  return (
    !entries.length ||
    entries.some(({ transferSize, encodedBodySize }) => transferSize > 0 && encodedBodySize > 0)
  );
}

const PROGRESS_INTERVAL_MS = 100;

/**
 * Counts the bytes of engine.wasm and engine.data for {@link StartProgress}. Only for a download:
 * reading a copy of the body costs about 0.1 to 0.2 s even when the files come from the cache
 * ({@link EngineFiles.downloaded}).
 */
class DownloadProgress {
  /** Per file the bytes so far and its unencoded Content-Length, 0 when unknown. */
  private readonly files = new Map<string, { loaded: number; length: number }>();
  /** Size from manifest.json, else the sum of the lengths once both are known. */
  private manifestTotal = 0;
  private last = 0;
  private finished = false;
  constructor(
    private readonly report: (progress: StartProgress) => void,
    base: string,
    /** Resolves to true when the files are downloaded, so their bytes are counted. */
    readonly counting: Promise<boolean>,
    private readonly signal?: AbortSignal,
  ) {
    this.counting.then((counting) => {
      if (counting && !signal?.aborted) this.readTotal(`${base}manifest.json`);
    });
  }

  /**
   * Counts the body of `response` (a copy of it, the caller consumes the original); from zero when
   * the file is loaded again.
   */
  count(url: string, response: Response): void {
    // Without the manifest only an unencoded length tells the size of the body
    const length = Number(response.headers.get('Content-Length'));
    const file = { loaded: 0, length: response.headers.get('Content-Encoding') ? 0 : length || 0 };
    this.files.set(url, file);
    const reader = response.clone().body?.getReader();
    if (!reader) return;
    const read = (): Promise<void> =>
      reader.read().then(({ done, value }) => {
        if (done) return;
        file.loaded += value.byteLength;
        this.advanced();
        return read();
      });
    read().catch(() => {});
  }

  /** The files are there, the engine starts. */
  done(): void {
    if (this.finished || this.signal?.aborted) return;
    this.finished = true;
    this.emit({ phase: 'start', loaded: this.loaded(), total: this.size() });
  }

  private size(): number {
    if (this.manifestTotal) return this.manifestTotal;
    const files = [...this.files.values()];
    return files.length === 2 && files.every((file) => file.length)
      ? files.reduce((sum, file) => sum + file.length, 0)
      : 0;
  }

  private loaded(): number {
    return [...this.files.values()].reduce((sum, file) => sum + file.loaded, 0);
  }

  private readTotal(url: string): void {
    fetch(url, { credentials: 'same-origin', signal: this.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((manifest: { files?: Record<string, { size?: number }> } | null) => {
        const files = manifest?.files;
        const size = (name: string) => Number(files?.[name]?.size) || 0;
        const wasm = size('engine.wasm');
        const data = size('engine.data');
        if (wasm && data) this.manifestTotal = wasm + data;
      })
      .catch(() => {});
  }

  private advanced(): void {
    const now = performance.now();
    if (this.finished || this.signal?.aborted || now - this.last < PROGRESS_INTERVAL_MS) return;
    this.last = now;
    this.emit({ phase: 'download', loaded: this.loaded(), total: this.size() });
  }

  private emit(progress: StartProgress): void {
    try {
      this.report(progress);
    } catch (error) {
      console.warn('[browser-lite] onProgress failed:', error);
    }
  }
}

/**
 * Requests engine.js, engine.wasm and engine.data at once, one request each (more only after a
 * failure, {@link loadEngineFile}): the start then runs the storage lock and beforeStart while
 * they load. engine.wasm compiles while it streams (the host's code cache applies); without the
 * type application/wasm it compiles after the download. With `onProgress` a download is counted
 * ({@link DownloadProgress}).
 */
export function loadEngineFiles(
  base: string,
  onProgress?: (progress: StartProgress) => void,
  signal?: AbortSignal,
): EngineFiles {
  const scriptUrl = `${base}engine.js`;
  const factory = loadEngineFactory(scriptUrl);
  const cached = inCache.get(base);
  const downloaded =
    cached === undefined
      ? scriptDownloaded(scriptUrl, factory).catch(() => false)
      : Promise.resolve(!cached);
  const progress = onProgress && new DownloadProgress(onProgress, base, downloaded, signal);
  const load = <T>(name: string, read: (response: Response) => Promise<T>) => {
    const url = base + name;
    return loadEngineFile(
      url,
      async (response) => {
        if (progress && (await progress.counting) && !signal?.aborted)
          progress.count(url, response);
        return read(response);
      },
      signal,
    );
  };
  const files: EngineFiles = {
    factory,
    wasm: load('engine.wasm', compileEngineFile),
    data: load('engine.data', (response) => response.arrayBuffer()),
    downloaded,
  };
  // A failure counts where the start waits for the file
  for (const file of Object.values(files)) file.catch(() => {});
  Promise.all([files.wasm, files.data]).then(
    () => {
      inCache.set(base, true);
      progress?.done();
    },
    (error: unknown) => {
      // A cancelled start tells nothing
      if (error instanceof BrowserLiteError) inCache.set(base, false);
    },
  );
  return files;
}

/**
 * Hands the files to Emscripten so it requests none of them again: engine.data through
 * getPreloadedPackage (needed when the module starts), engine.wasm through instantiateWasm (it
 * waits for the compilation). Errors of the instantiation go to fail.
 */
export function provideEngineFiles(
  module: EngineModule,
  wasm: Promise<WebAssembly.Module>,
  data: ArrayBuffer,
  fail: (error: unknown) => void,
): void {
  let pending: ArrayBuffer | null = data;
  module.getPreloadedPackage = () => {
    const result = pending;
    pending = null;
    return result;
  };
  module.instantiateWasm = (imports, receive) => {
    wasm
      .then(async (compiled) => receive(await WebAssembly.instantiate(compiled, imports), compiled))
      .catch(fail);
    return {};
  };
}

/** How long after the start a cached split engine waits before it loads its chunks. */
export const DEFERRED_DELAY_MS = 5000;

// The timer would otherwise keep a destroyed engine alive until it fires.
function waitForDeferred(signal?: AbortSignal, delayMs?: number): Promise<void> {
  return new Promise((resolve) => {
    const idle = delayMs === undefined && typeof requestIdleCallback === 'function';
    const handle = idle
      ? requestIdleCallback(done, { timeout: 1000 })
      : setTimeout(done, delayMs ?? 50);
    function done() {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }
    function cancel() {
      if (idle) cancelIdleCallback(handle);
      else clearTimeout(handle);
      done();
    }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

/**
 * Loads the chunks engine.deferred-<n>.wasm of a split engine (#238), one after the other, and
 * hands each to the engine once it runs: its engine.wasm (custom section "bl.deferred" with the
 * number of chunks) holds what the start and common pages run. After a download the chunks follow
 * at once; from the cache they wait `delayMs` after the start and then one idle period each, so
 * their compiling does not slow down the start (about 1 s on one core). Compiled while they
 * stream, so Chrome's code cache applies like for engine.wasm. Threads that need a chunk before
 * it reached them read it themselves, so a failure here only leaves that to them.
 */
export async function loadDeferredCode(
  base: string,
  files: Pick<EngineFiles, 'wasm' | 'downloaded'>,
  running: Promise<EngineModule | null>,
  { signal, delayMs = DEFERRED_DELAY_MS }: { signal?: AbortSignal; delayMs?: number } = {},
): Promise<void> {
  const [section] = WebAssembly.Module.customSections(await files.wasm, 'bl.deferred');
  const chunks = section ? Number(new TextDecoder().decode(section)) : 0;
  const cached = chunks > 0 && !(await files.downloaded);
  if (cached) {
    if (!(await running) || signal?.aborted) return;
    await waitForDeferred(signal, delayMs);
  }
  for (let chunk = 0; chunk < chunks; chunk++) {
    if (signal?.aborted) return;
    if (cached) await waitForDeferred(signal);
    if (signal?.aborted) return;
    const compiled = await loadEngineFile(
      `${base}engine.deferred-${chunk}.wasm`,
      compileEngineFile,
      signal,
    );
    const module = await running;
    if (!module || signal?.aborted) return;
    await module.blSetDeferred?.(chunk, compiled);
  }
}

// A classic script reports load even for an empty or syntactically invalid response.
// Take its factory in the load handler and leave none for a different release to pick up.
function runScript(url: string): Promise<Factory | null> {
  return new Promise((resolve, reject) => {
    const scope = globalThis as { createBrowserLiteEngine?: Factory | undefined };
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.onload = () => {
      const create = scope.createBrowserLiteEngine;
      scope.createBrowserLiteEngine = undefined;
      if (typeof create === 'function') resolve(create);
      else
        reject(
          new BrowserLiteError('engine-load-failed', `${url} did not define the engine factory`),
        );
    };
    script.onerror = () => {
      script.remove();
      resolve(null);
    };
    document.head.append(script);
  });
}

async function runEngineScript(scriptUrl: string): Promise<Factory> {
  const create = await runScript(scriptUrl);
  if (create) return create;
  // The element does not tell why it failed. A request does, and tries again
  await loadEngineFile(scriptUrl, (response) => response.arrayBuffer());
  const retry = await runScript(scriptUrl);
  if (!retry) throw new BrowserLiteError('engine-load-failed', `Could not load ${scriptUrl}`);
  return retry;
}

/** Loads engine.js once per URL (a classic script, it defines createBrowserLiteEngine). */
export function loadEngineFactory(scriptUrl: string): Promise<Factory> {
  let factory = factories.get(scriptUrl);
  if (!factory) {
    factory = runEngineScript(scriptUrl);
    factory.catch(() => factories.delete(scriptUrl));
    factories.set(scriptUrl, factory);
  }
  return factory;
}
