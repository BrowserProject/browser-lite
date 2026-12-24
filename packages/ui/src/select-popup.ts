import type { RequestHandlers, SelectItem, SelectRequest, View } from '@browser-lite/core';
import { watchClose } from './close-watchers.js';
import { context, element, listen, type UiOptions } from './options.js';
import { trackField } from './popup-place.js';
import { createTypeahead, moveHighlight } from './select-keys.js';

/** Row of an entry the user can choose. */
interface Entry {
  id: number;
  index: number;
  row: HTMLElement;
  text: string;
}

interface List {
  /** Shows a request; also one that takes the place of an aborted one, see {@link List.waiting}. */
  show(request: SelectRequest, answer: (index: number) => void): void;
  /**
   * The request was aborted in this task. The list goes with the end of the task unless the
   * request with the changed entries comes first.
   */
  waiting(): boolean;
  close(): void;
}

function openList(root: HTMLElement, view: View, onClose: () => void): List {
  const doc = root.ownerDocument;
  const win = doc.defaultView ?? window;
  const popup = element(root, 'div', 'select-popup');
  popup.setAttribute('role', 'listbox');
  popup.dataset.blView = String(view.id);
  root.append(popup);

  const rows = new Map<number, { item: SelectItem; row: HTMLElement }>();
  let entries: Entry[] = [];
  let highlighted: number | null = null;
  const typeahead = createTypeahead();
  let request: SelectRequest | null = null;
  let answer: (index: number) => void = () => {};
  let stopTracking = () => {};
  let open = true;

  const markHighlighted = (row: HTMLElement, on: boolean) => {
    if (on) row.dataset.blHighlighted = '';
    else delete row.dataset.blHighlighted;
    row.classList.toggle('bl-highlighted', on);
  };
  const highlight = (entry: Entry | undefined) => {
    const old = entries.find(({ id }) => id === highlighted);
    if (old) markHighlighted(old.row, false);
    highlighted = entry?.id ?? null;
    if (!entry) return;
    markHighlighted(entry.row, true);
    entry.row.scrollIntoView?.({ block: 'nearest' });
  };

  const finish = (index: number, refocus: boolean) => {
    if (!open) return;
    open = false;
    onClose();
    stopListening();
    stopTracking();
    stopWatch();
    request?.signal.removeEventListener('abort', onAbort);
    typeahead.reset();
    popup.remove();
    answer(index);
    if (refocus) view.focus();
  };
  const choose = (index: number) => finish(index, true);
  const onAbort = () => {
    request = null;
    queueMicrotask(() => {
      if (!request) finish(-1, false);
    });
    answer(-1);
  };

  const createRow = (item: SelectItem): HTMLElement => {
    if (item.separator) return element(root, 'hr', 'separator');
    const row = element(root, 'div', item.label ? 'group' : 'option');
    if (item.label) return row;
    row.setAttribute('role', 'option');
    if (!item.enabled) {
      row.setAttribute('aria-disabled', 'true');
      return row;
    }
    const entry = () => entries.find((other) => other.row === row);
    row.addEventListener('pointerenter', () => highlight(entry()));
    row.addEventListener('click', () => choose(entry()?.index ?? -1));
    return row;
  };
  // The row of an entry that is still there stays in its place, so the press of a mouse button
  // on it ends in a click
  const fill = (items: SelectItem[]) => {
    const old = new Map(rows);
    rows.clear();
    entries = [];
    const shown = items.map((item, index) => {
      const known = old.get(item.id);
      const same = known && known.item.label === item.label && known.item.enabled === item.enabled;
      const row = same ? known.row : createRow(item);
      if (item.separator) return row;
      rows.set(item.id, { item, row });
      const text = item.text || ' ';
      if (row.textContent !== text) row.textContent = text;
      if (row.title !== (item.tooltip || '')) row.title = item.tooltip;
      if (item.label) return row;
      row.dataset.blIndex = String(index);
      if (item.selected) row.setAttribute('aria-selected', 'true');
      else row.removeAttribute('aria-selected');
      if (item.enabled) entries.push({ id: item.id, index, row, text: text.trim().toLowerCase() });
      return row;
    });
    const kept = new Set(shown);
    for (const row of [...popup.children]) if (!kept.has(row as HTMLElement)) row.remove();
    let next = popup.firstElementChild;
    for (const row of shown) {
      if (row === next) next = next.nextElementSibling;
      else popup.insertBefore(row, next);
    }
  };

  const onKey = (event: Event) => {
    const e = event as KeyboardEvent;
    let handled = true;
    const position = entries.findIndex(({ id }) => id === highlighted);
    const move = moveHighlight(e.key, position, entries.length);
    if (move !== null) {
      highlight(entries[move]);
    } else if (e.key === 'Enter' || e.key === ' ') {
      choose(entries[position]?.index ?? -1);
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      choose(-1);
    } else if (e.key?.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const match = typeahead.type(
        e.key,
        entries.map((entry) => entry.text),
      );
      if (match >= 0) highlight(entries[match]);
    } else {
      handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  const onPointer = (event: Event) => {
    if (!popup.contains(event.target as Node)) choose(-1);
  };
  // Keys go to the popup while it is open, wherever the focus is (the page keeps it)
  const stopListening = listen([
    [win, 'keydown', onKey, true],
    [popup, 'mousedown', (event) => event.preventDefault()],
    [doc, 'pointerdown', onPointer, true],
    [win, 'blur', () => choose(-1)],
  ]);
  const stopWatch = watchClose(() => choose(-1));

  return {
    show(next, resolve) {
      request = next;
      answer = resolve;
      next.signal.addEventListener('abort', onAbort);
      fill(next.items);
      stopTracking();
      stopTracking = trackField(popup, next, win, () => choose(-1));
      if (!entries.some(({ id }) => id === highlighted))
        highlight(entries.find(({ index }) => index === next.selectedIndex) ?? entries[0]);
    },
    waiting: () => !request,
    close: () => finish(-1, false),
  };
}

/**
 * List of a `<select>` below the field (above when there is more room), with keyboard
 * navigation (arrows, page keys, Home/End, typing jumps to a matching entry, Enter or Space
 * chooses, Escape or Tab cancels). A click outside, a change of the window width, losing the
 * window focus or a close request (`closeNewest`, the back of a phone) cancels. When the page
 * changes entries of the open list, the others keep their rows, the highlight and a press.
 * Elements: `.bl-select-popup` with rows `.bl-option` (`data-bl-highlighted`,
 * `aria-selected`, `aria-disabled`), `.bl-group` and `hr.bl-separator`.
 */
export function selectPopup(options?: UiOptions): Pick<RequestHandlers, 'selectPopup'> {
  const ui = context(options);
  let current: { list: List; view: View } | null = null;

  return {
    selectPopup(request: SelectRequest): Promise<number> {
      return new Promise((resolve) => {
        if (request.signal.aborted || current?.view !== request.view || !current.list.waiting())
          current?.list.close();
        if (request.signal.aborted) {
          resolve(-1);
          return;
        }
        if (!current) {
          const { view } = request;
          current = {
            view,
            list: openList(ui.root(), view, () => {
              current = null;
            }),
          };
        }
        current.list.show(request, resolve);
      });
    },
  };
}
