import { saveBlob } from './downloads.js';
import type { PdfControls, PdfViewer } from './types.js';
import type { ViewImpl } from './view.js';

type Rect = [number, number, number, number];

function filename(url: string, suggested: string): string {
  let name = suggested;
  if (!name && /^https?:/i.test(url)) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    } catch {}
  }
  name = name.replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, '_').trim() || 'Document';
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

class DocumentSurface {
  readonly element = document.createElement('div');
  private resolve!: (file: File | null) => void;
  readonly ready = new Promise<File | null>((resolve) => {
    this.resolve = resolve;
  });
  private readonly parts: BlobPart[] = [];
  private ended = false;
  private lifetime?: AbortController;
  controls?: PdfControls;

  constructor(
    private readonly view: ViewImpl,
    private readonly viewer: PdfViewer,
    readonly main: boolean,
    private readonly url: string,
    private readonly name: string,
  ) {
    this.element.style.cssText = 'position:absolute;inset:0;overflow:hidden;';
    this.element.hidden = !main;
  }

  layout([x, y, w, h]: Rect, [left, top, width, height]: Rect): void {
    this.element.hidden = width <= 0 || height <= 0;
    Object.assign(this.element.style, {
      left: `${x}px`,
      top: `${y}px`,
      width: `${w}px`,
      height: `${h}px`,
      clipPath: `inset(${top - y}px ${x + w - left - width}px ${y + h - top - height}px ${left - x}px)`,
    });
  }

  attach(parent: HTMLElement): void {
    if (this.element.parentElement === parent) return;
    this.detach();
    parent.append(this.element);
    this.lifetime = new AbortController();
    const { signal } = this.lifetime;
    this.controls =
      this.viewer({
        container: this.element,
        view: this.view,
        url: this.url,
        main: this.main,
        signal,
        file: this.ready,
        save: () => this.save(),
        found: (result) => {
          if (this.main && !signal.aborted) this.view.emit('find', result);
        },
      }) || undefined;
  }

  detach(): void {
    this.lifetime?.abort();
    this.controls = undefined;
    this.element.replaceChildren();
    this.element.remove();
  }

  data(bytes: Uint8Array<ArrayBuffer> | null): void {
    if (!bytes) this.end(true);
    else if (!this.ended) this.parts.push(bytes);
  }

  end(failed: boolean): void {
    if (this.ended) return;
    this.ended = true;
    this.resolve(
      failed
        ? null
        : new File(this.parts, filename(this.url, this.name), { type: 'application/pdf' }),
    );
    this.parts.length = 0;
  }

  save(): void {
    void this.ready.then((file) => {
      if (file && !this.lifetime?.signal.aborted) saveBlob(file, file.name);
    });
  }
}

/** Inline responses and the surfaces that follow their frames until navigation or removal. */
export class PdfDocuments {
  private readonly items = new Map<number, DocumentSurface>();
  private parent: HTMLElement | null = null;
  private visible = false;
  main?: DocumentSurface;

  constructor(
    private readonly view: ViewImpl,
    private readonly viewer: PdfViewer,
  ) {}

  place(parent: HTMLElement | null, visible: boolean): void {
    this.parent = parent;
    this.visible = visible;
    for (const item of this.items.values()) this.placeOne(item);
  }

  private placeOne(item: DocumentSurface): void {
    if (!this.parent) {
      item.detach();
      return;
    }
    // Keep the frame laid out. Firefox loses its scroll position at display:none.
    item.element.style.visibility = this.visible ? '' : 'hidden';
    item.element.inert = !this.visible;
    item.attach(this.parent);
  }

  data(id: number, bytes: Uint8Array<ArrayBuffer> | null): void {
    this.items.get(id)?.data(bytes);
  }

  event(type: string, data: Record<string, unknown>): void {
    const id = Number(data.id);
    if (type === 'pdf-open') {
      const item = new DocumentSurface(
        this.view,
        this.viewer,
        !!data.main,
        String(data.url),
        String(data.filename),
      );
      this.items.set(id, item);
      if (item.main) this.main = item;
      this.placeOne(item);
    } else if (type === 'pdf-layout')
      this.items.get(id)?.layout(data.bounds as Rect, data.clip as Rect);
    else if (type === 'pdf-end') this.items.get(id)?.end(!!data.failed);
    else this.close(id);
  }

  private close(id: number): void {
    const item = this.items.get(id);
    if (!item) return;
    if (this.main === item) this.main = undefined;
    item.detach();
    item.end(true);
    this.items.delete(id);
  }

  remove(): void {
    for (const id of this.items.keys()) this.close(id);
    this.parent = null;
  }
}
