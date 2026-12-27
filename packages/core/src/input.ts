import { DragOut } from './drag-out.js';
import type { ViewImpl } from './view.js';

/** Zoom steps of Ctrl + mouse wheel (like Chrome). */
export const ZOOM_LEVELS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5,
];

/** Next zoom level up (direction 1) or down (-1) from zoom. */
export function zoomStep(zoom: number, direction: 1 | -1): number {
  const index = ZOOM_LEVELS.findIndex((level) => level >= zoom - 0.001);
  if (index < 0) return direction > 0 ? zoom : (ZOOM_LEVELS.at(-1) as number);
  const level = ZOOM_LEVELS[index] as number;
  return direction > 0
    ? (ZOOM_LEVELS[
        Math.min(index + (level > zoom + 0.001 ? 0 : 1), ZOOM_LEVELS.length - 1)
      ] as number)
    : (ZOOM_LEVELS[Math.max(index - 1, 0)] as number);
}

/** Modifier flags of the engine input exports. */
export function modifierBits(e: {
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  getModifierState?: (key: string) => boolean;
}): number {
  return (
    (e.shiftKey ? 1 : 0) |
    (e.ctrlKey ? 2 : 0) |
    (e.altKey ? 4 : 0) |
    (e.metaKey ? 8 : 0) |
    (e.getModifierState?.('CapsLock') ? 16 : 0)
  );
}

/**
 * A point outside a view of width x height near [x, y]: unchanged when already a whole pixel
 * outside, otherwise one pixel beyond the nearest edge.
 */
export function outside([x, y]: [number, number], width: number, height: number): [number, number] {
  if (x <= -1 || y <= -1 || x >= width + 1 || y >= height + 1) return [x, y];
  const nearest = Math.min(x, width - x, y, height - y);
  if (nearest === x) return [-1, y];
  if (nearest === width - x) return [width + 1, y];
  if (nearest === y) return [x, -1];
  return [x, height + 1];
}

// MouseEvent.buttons bit of each MouseEvent.button (left, middle, right, back, forward)
const BUTTON_BITS: Record<number, number> = { 0: 1, 1: 4, 2: 2, 3: 8, 4: 16 };

/**
 * The moves a pointermove of the host stands for, oldest first, when it joined several (browsers
 * send one per frame, a pen or finger moves more often); the last one is the event itself. Empty
 * for a single move. offset: from the point of the event; age: ms before it.
 */
export function joinedMoves(
  e: PointerEvent,
): { move: PointerEvent; offsetX: number; offsetY: number; age: number }[] {
  const moves = e.getCoalescedEvents?.() ?? [];
  if (moves.length < 2) return [];
  return [...moves.slice(0, -1), e].map((move) => ({
    move,
    offsetX: move.clientX - e.clientX,
    offsetY: move.clientY - e.clientY,
    age: Math.max(0, e.timeStamp - move.timeStamp),
  }));
}

interface Pinch {
  x: number;
  y: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  owner: null | 'page' | 'view';
  queued: WheelEvent[];
  ended: boolean;
}

/**
 * Mouse, wheel, touchpad pinch and drag and drop on the canvas of a view. Touch comes first
 * when the devices service handles it (capture listeners).
 */
export function attachPointerInput(view: ViewImpl): void {
  const canvas = view.canvas;
  const module = view.host.module;
  const on = <K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
    passive = true,
  ) => view.surface.on(type, (event) => view.alive && listener(event), { passive });

  // Pixels, and the legacy wheelDelta of the host (120 per notch) that pages read as theirs
  const wheelDelta = (e: WheelEvent): [number, number, number, number] => {
    const factor = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1; // lines, pages
    const legacy = e as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
    return [e.deltaX * factor, e.deltaY * factor, legacy.wheelDeltaX || 0, legacy.wheelDeltaY || 0];
  };

  // Ctrl + wheel goes to the page first like Chrome (maps and editors zoom themselves); the
  // view zooms only without preventDefault. Without a blocking wheel listener at the point at
  // once, otherwise after the answer of the engine (wheel-result, in order).
  const wheelAnswers: ((consumed: boolean) => void)[] = [];
  view.onWheelResult = (consumed) => wheelAnswers.shift()?.(consumed);
  const zoomWheel = (e: WheelEvent, cancelable: boolean, answer: (consumed: boolean) => void) => {
    const [x, y] = view.position(e);
    const [dx, dy, wdx, wdy] = wheelDelta(e);
    if (module._bl_zoom_wheel(view.id, x, y, dx, dy, wdx, wdy, modifierBits(e), cancelable ? 1 : 0))
      wheelAnswers.push(answer);
    else answer(false);
  };

  // Touchpad pinch arrives as many small wheel events with ctrlKey (fractional deltas): like
  // Chrome only the view scales (engine PinchZoom.h), around the pointer. The first event
  // decides: if the page calls preventDefault the whole gesture is the page's, otherwise it
  // only reads along. The gesture ends after a pause or before other input.
  let pinch: Pinch | null = null;
  const pinchStep = (e: WheelEvent) => {
    if (!pinch) return;
    const owned = pinch.owner === 'view';
    zoomWheel(e, !owned, () => {});
    if (owned) module._bl_pinch(view.id, 1, Math.exp(-e.deltaY / 100), pinch.x, pinch.y);
  };
  const endPinch = () => {
    if (!pinch) return;
    clearTimeout(pinch.timer);
    if (pinch.owner === 'view') module._bl_pinch(view.id, 2, 1, pinch.x, pinch.y);
    pinch = null;
  };
  const touchpadPinch = (e: WheelEvent) => {
    if (!pinch) {
      const [x, y] = view.position(e);
      const gesture: Pinch = { x, y, timer: undefined, owner: null, queued: [], ended: false };
      pinch = gesture;
      zoomWheel(e, true, (consumed) => {
        if (pinch !== gesture) return; // ended by other input before
        gesture.owner = consumed ? 'page' : 'view';
        if (!consumed) {
          module._bl_pinch(view.id, 0, 1, x, y);
          module._bl_pinch(view.id, 1, Math.exp(-e.deltaY / 100), x, y);
        }
        for (const queued of gesture.queued.splice(0)) pinchStep(queued);
        if (gesture.ended) endPinch();
      });
    } else if (!pinch.owner) {
      pinch.queued.push(e);
    } else {
      pinchStep(e);
    }
    const gesture = pinch;
    gesture.ended = false;
    clearTimeout(gesture.timer);
    gesture.timer = setTimeout(() => {
      if (gesture.owner) endPinch();
      else gesture.ended = true;
    }, 200);
  };

  const outsideView = (point: [number, number]) => {
    const rect = canvas.getBoundingClientRect();
    return outside(point, rect.width, rect.height);
  };
  // A drag of the page may leave the view for the embedding page (drag-out.ts)
  const dragOut = new DragOut(view.surface);
  view.onPageDrag = (drag) => (drag ? dragOut.start(drag) : dragOut.end());

  // Click count (double/triple click selects word/paragraph, dblclick) counted here:
  // PointerEvent.detail is always 0 in Chrome
  let lastDown = { time: 0, x: 0, y: 0, button: -1, count: 0 };
  // Whether the view has the pointer, from the press to the release
  let captured = false;
  on('lostpointercapture', () => {
    captured = false;
  });
  on('pointercancel', () => {
    captured = false;
  });
  on(
    'pointerdown',
    (e) => {
      view.userInput();
      endPinch();
      canvas.setPointerCapture(e.pointerId);
      captured = true;
      const [x, y] = view.position(e);
      const repeated =
        e.button === lastDown.button &&
        e.timeStamp - lastDown.time < 500 &&
        Math.abs(x - lastDown.x) <= 4 &&
        Math.abs(y - lastDown.y) <= 4;
      lastDown = {
        time: e.timeStamp,
        x,
        y,
        button: e.button,
        count: repeated ? lastDown.count + 1 : 1,
      };
      module._bl_mouse(view.id, 0, e.button, e.buttons, x, y, lastDown.count, modifierBits(e));
      view.host.watchdog.inputSent();
      e.preventDefault();
    },
    false,
  );
  on('pointerup', (e) => {
    endPinch();
    captured = false;
    const dropped = dragOut.release(e);
    if (dropped) {
      const data = view.host.text(JSON.stringify(dropped));
      module._bl_drag(view.id, 3, 0, 0, modifierBits(e), data);
      return;
    }
    const [x, y] = view.position(e);
    const count = e.button === lastDown.button ? lastDown.count : 1;
    module._bl_mouse(view.id, 1, e.button, e.buttons, x, y, count, modifierBits(e));
  });
  on('pointermove', (e) => {
    const [x, y] = view.position(e);
    // A further button pressed or released while another one is held comes as a pointermove
    // with that button (chorded buttons, no pointerdown or pointerup): for the page a mousedown
    // or mouseup
    const bit = BUTTON_BITS[e.button];
    if (bit !== undefined) {
      module._bl_mouse(
        view.id,
        e.buttons & bit ? 0 : 1,
        e.button,
        e.buttons,
        x,
        y,
        1,
        modifierBits(e),
      );
      return;
    }
    // Over the embedding page the page's drag left the view
    const left = dragOut.move(e);
    const [mx, my] = left ? outsideView([x, y]) : [x, y];
    const [movementX, movementY] = [e.movementX || 0, e.movementY || 0];
    // What the movements of the joined moves leave over belongs to the last one
    let [restX, restY] = [movementX, movementY];
    const moves = (left ? [] : joinedMoves(e)).map(({ move, offsetX, offsetY, age }) => {
      const last = move === e;
      const [dx, dy] = last ? [restX, restY] : [move.movementX || 0, move.movementY || 0];
      restX -= dx;
      restY -= dy;
      return { x: x + offsetX, y: y + offsetY, movementX: dx, movementY: dy, age };
    });
    module._bl_mouse_move(
      view.id,
      mx,
      my,
      movementX,
      movementY,
      e.buttons,
      modifierBits(e),
      moves.length ? view.host.text(JSON.stringify(moves)) : 0,
    );
  });
  // The mouse left the view (to the UI around it or an overlay above it): a move just outside
  // the view, so the page gets mouseout and mouseleave and loses :hover and the hovered link
  // like in Chrome (WebKitGTK does the same). The leave point can lie inside the view (an
  // overlay) or on its edge. Fingers leave the screen, not the view: the tapped element keeps
  // :hover. While a button is held the pointer is the view's: Firefox sends leaves also then when a
  // canvas comes above the view, before the capture begins, and the page took them for a drag (#958).
  on('pointerleave', (e) => {
    if (e.pointerType === 'touch' || captured || view.surface.contains(e.relatedTarget)) return;
    const [x, y] = outsideView(view.position(e));
    module._bl_mouse_move(view.id, x, y, 0, 0, e.buttons, modifierBits(e), 0);
  });
  on(
    'contextmenu',
    (e) => {
      e.preventDefault();
      endPinch();
      const [x, y] = view.position(e);
      // Chrome on Android sends the long press of a finger as contextmenu too
      view.requestContextMenu(x, y, (e as PointerEvent).pointerType === 'touch');
    },
    false,
  );
  on(
    'wheel',
    (e) => {
      e.preventDefault();
      if (e.ctrlKey && !e.altKey && e.deltaY) {
        // Ctrl + mouse wheel: one zoom level per notch like Chrome
        if (e.deltaMode !== 0 || (Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50)) {
          const direction = e.deltaY < 0 ? 1 : -1;
          zoomWheel(e, true, (consumed) => {
            if (!consumed && view.alive) view.setZoom(zoomStep(view.zoom, direction));
          });
          return;
        }
        touchpadPinch(e);
        return;
      }
      endPinch();
      const [x, y] = view.position(e);
      const [dx, dy, wdx, wdy] = wheelDelta(e);
      module._bl_wheel(view.id, x, y, dx, dy, wdx, wdy, modifierBits(e));
    },
    false,
  );

  // Drag and drop from the system or another window (files, text, links). While dragging the
  // page sees only the types and the number of files like Chrome, the data comes on drop
  // (files into the engine file system like uploads, engine WebView.cpp hostDrag).
  const dragSummary = (dataTransfer: DataTransfer | null) => {
    const summary: Record<string, unknown> = { fileCount: 0 };
    let files = 0;
    for (const item of dataTransfer?.items ?? []) if (item.kind === 'file') files++;
    summary.fileCount = files;
    const types = [...(dataTransfer?.types ?? [])];
    if (types.includes('text/plain')) summary.text = '';
    if (types.includes('text/html')) summary.html = '';
    if (types.includes('text/uri-list')) summary.uriList = '';
    return summary;
  };
  const sendDrag = (phase: number, point: [number, number], modifiers: number, data: unknown) =>
    module._bl_drag(
      view.id,
      phase,
      point[0],
      point[1],
      modifiers,
      view.host.text(JSON.stringify(data)),
    );
  on('dragenter', (e) => e.preventDefault(), false);
  on(
    'dragover',
    (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      sendDrag(0, view.position(e), modifierBits(e), dragSummary(e.dataTransfer));
    },
    false,
  );
  on('dragleave', (e) => sendDrag(1, view.position(e), modifierBits(e), {}));
  on(
    'drop',
    async (e) => {
      e.preventDefault();
      const dataTransfer = e.dataTransfer;
      const data: Record<string, unknown> = {};
      for (const [key, type] of [
        ['text', 'text/plain'],
        ['html', 'text/html'],
        ['uriList', 'text/uri-list'],
      ] as const) {
        const value = dataTransfer?.getData(type);
        if (value) data[key] = value;
      }
      // After an await the data of the event is gone
      const files = [...(dataTransfer?.files ?? [])];
      const point = view.position(e);
      const modifiers = modifierBits(e);
      const paths = await view.host.uploads.write(view, files);
      data.files = paths;
      data.fileCount = paths.length;
      if (view.alive) sendDrag(2, point, modifiers, data);
    },
    false,
  );
}
