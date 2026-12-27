interface Cover {
  /** Which events of the element belong to the view. */
  takes: (event: Event) => boolean;
  signal: AbortSignal;
}

/**
 * What takes the pointer for a view: its canvas and, over it, the elements for assistive technology
 * on hosts where they do (accessibility.ts). Listeners get the events of both as they are, so the
 * page cannot tell which one lay under the pointer.
 */
export class PointerSurface {
  private readonly listeners: ((element: HTMLElement, cover?: Cover) => void)[] = [];
  private readonly covers = new Map<HTMLElement, Cover>();
  private cursorNow = '';

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly signal: AbortSignal,
  ) {}

  /** Listens on the canvas and on every element over it, also on later ones. */
  on<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
    options: AddEventListenerOptions = {},
  ): void {
    const listen = (element: HTMLElement, cover?: Cover) =>
      element.addEventListener(
        type,
        (event) => {
          if (!cover || cover.takes(event)) listener(event);
        },
        { ...options, signal: cover?.signal ?? this.signal },
      );
    this.listeners.push(listen);
    listen(this.canvas);
    for (const [element, cover] of this.covers) listen(element, cover);
  }

  /** An element over the canvas takes the pointer as well, until the signal aborts. */
  cover(element: HTMLElement, cover: Cover): void {
    for (const listen of this.listeners) listen(element, cover);
    this.covers.set(element, cover);
    element.style.cursor = this.cursorNow;
    cover.signal.addEventListener('abort', () => this.covers.delete(element));
  }

  /** Whether an element belongs to the surface: a pointer that goes there does not leave the view. */
  contains(target: EventTarget | null): boolean {
    if (target === this.canvas) return true;
    return (
      target instanceof Node && [...this.covers.keys()].some((element) => element.contains(target))
    );
  }

  /** The cursor over the view. */
  get cursor(): string {
    return this.cursorNow;
  }

  set cursor(cursor: string) {
    this.cursorNow = cursor;
    for (const element of [this.canvas, ...this.covers.keys()]) element.style.cursor = cursor;
  }
}
