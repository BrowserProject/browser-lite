// The page for assistive technology (docs/architecture.md "Accessibility"): the engine sends its
// accessibility tree as nodes (event 'accessibility', engine/src/AccessibilityTree.h), which are
// mirrored here as invisible elements over the canvas, each with the role, name, states, language
// and place of its node. The elements do nothing by themselves; what assistive technology does
// with them goes to the engine. Everything of the page arrives as text: names of elements and
// attributes, roles and tokens come from the fixed lists below.

import type { PointerSurface } from './pointer-surface.js';
import { appleMobileHost } from './util.js';

/** Values an ARIA attribute takes. */
type Kind = 'flag' | 'number' | 'text' | 'nodes' | readonly string[];

const TRISTATE = ['true', 'false', 'mixed'];

/** Fields of a node that become an ARIA attribute: `aria-` and the name, unless given. */
const STATES: Readonly<Record<string, Kind>> = {
  activedescendant: 'nodes',
  atomic: 'flag',
  autocomplete: ['inline', 'list', 'both'],
  busy: 'flag',
  checked: TRISTATE,
  colcount: 'number',
  colindex: 'number',
  colspan: 'number',
  controls: 'nodes',
  current: ['true', 'page', 'step', 'location', 'date', 'time'],
  description: 'text',
  details: 'nodes',
  disabled: 'flag',
  errormessage: 'nodes',
  expanded: 'flag',
  flowto: 'nodes',
  haspopup: ['true', 'menu', 'listbox', 'tree', 'grid', 'dialog'],
  invalid: ['true', 'grammar', 'spelling'],
  keyshortcuts: 'text',
  level: 'number',
  live: ['off', 'polite', 'assertive'],
  modal: 'flag',
  multiline: 'flag',
  multiselectable: 'flag',
  name: 'text',
  orientation: ['horizontal', 'vertical'],
  placeholder: 'text',
  posinset: 'number',
  pressed: TRISTATE,
  readonly: 'flag',
  relevant: 'text',
  required: 'flag',
  roledescription: 'text',
  rowcount: 'number',
  rowindex: 'number',
  rowspan: 'number',
  selected: 'flag',
  setsize: 'number',
  sort: ['ascending', 'descending', 'other'],
  valuemax: 'number',
  valuemin: 'number',
  valuenow: 'number',
  valuetext: 'text',
};

/** ARIA roles an element gets; a node with another role is an element without one. */
const ROLES = new Set(
  (
    'alert alertdialog application article banner blockquote button caption cell checkbox code ' +
    'columnheader combobox complementary contentinfo definition deletion dialog document emphasis ' +
    'feed figure form grid gridcell group heading img insertion link list listbox listitem log ' +
    'main mark marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation ' +
    'note option paragraph progressbar radio radiogroup region row rowgroup rowheader search ' +
    'searchbox separator slider spinbutton status strong subscript suggestion superscript switch ' +
    'tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem'
  ).split(' '),
);

/** Roles ARIA forbids a name on: a named node with one of them is a group. */
const NAMELESS = new Set(
  (
    'caption code deletion emphasis insertion mark paragraph strong subscript suggestion ' +
    'superscript term time definition'
  ).split(' '),
);

/** A node of the engine's tree: `STATES` and these. */
interface TreeNode {
  id: number;
  role?: unknown;
  /** x and y in the parent node, width and height, CSS pixels. */
  rect?: unknown;
  text?: unknown;
  lang?: unknown;
  children?: unknown;
  /** Of a document: width and height of its content. */
  size?: unknown;
  focusable?: unknown;
  skipTab?: unknown;
  /** A field the user can type into. */
  editable?: unknown;
  [state: string]: unknown;
}

/** What the mirror needs from its view. */
export interface MirrorHost {
  readonly id: number;
  /** The view's keyboard field: it stands for the page's field that has the focus. */
  readonly field: HTMLElement;
  /** The view has the keyboard focus of the host. */
  isFocused(): boolean;
  /** Sends an action of assistive technology on a node to the engine. */
  act(node: number, action: 'press' | 'focus' | 'scroll' | 'select', x?: number, y?: number): void;
  /** Asks for the context menu at a point of the view, touch: for the long press of a finger. */
  contextMenu(x: number, y: number, touch: boolean): void;
  /** Forwards the keys and the clipboard of an element to the page. */
  forwardInput(element: HTMLElement): void;
  /** What takes the pointer for the view. */
  readonly surface: PointerSurface;
  /** The user pressed a field of the page: the keyboard field may open the on-screen keyboard. */
  expectField(): void;
  /** The keyboard field stands for another field of the page: it takes the text of that one. */
  fieldChanged(): void;
  /** Input of the user in the page. */
  userInput(): void;
}

interface Entry {
  element: HTMLElement;
  node: TreeNode | null;
  attributes: Map<string, string>;
  /** Text of an element without children. */
  text: string;
  /** Scroll position of a document as the engine reported it, and the one its element took. */
  scroll: [number, number] | null;
  shown: [number, number];
  /** Gives a document the size of its content. */
  sizer: HTMLElement | null;
}

const numbers = (value: unknown, length: number): number[] | null =>
  Array.isArray(value) && value.length === length && value.every(Number.isFinite)
    ? (value as number[])
    : null;

const ids = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((id) => Number.isSafeInteger(id)) : [];

/** @internal The attributes of the element of a node, `idOf` gives the element id of a node. */
export function attributesOf(node: TreeNode, idOf: (node: number) => string): Map<string, string> {
  const attributes = new Map<string, string>();
  let role = ROLES.has(String(node.role)) ? String(node.role) : '';
  if (node.name && (!role ? node.role !== 'text' : NAMELESS.has(role))) role = 'group';
  if (role) attributes.set('role', role);
  for (const [state, kind] of Object.entries(STATES)) {
    const value = node[state];
    if (value === undefined) continue;
    const name = state === 'name' ? 'aria-label' : `aria-${state}`;
    if (kind === 'flag') attributes.set(name, String(value === true));
    else if (kind === 'number') {
      if (Number.isFinite(value)) attributes.set(name, String(value));
    } else if (kind === 'text') attributes.set(name, String(value));
    else if (kind === 'nodes') {
      const targets = ids(value);
      if (targets.length) attributes.set(name, targets.map(idOf).join(' '));
    } else if (kind.includes(String(value))) attributes.set(name, String(value));
  }
  if (typeof node.lang === 'string' && /^[A-Za-z0-9-]{1,35}$/.test(node.lang))
    attributes.set('lang', node.lang);
  // Reading a heading can leave focus on the host body. The next Tab starts at the
  // reading cursor in the mirror, before the page gets keys again.
  if (node.focusable === true)
    attributes.set(
      'tabindex',
      role === 'document' || node.disabled === true || node.skipTab === true ? '-1' : '0',
    );
  return attributes;
}

// The click of a tap comes within 300 ms after the finger lifted (a double tap could zoom), the
// context menu of a long press 500 ms after it came down
const AFTER_POINTER_MS = 700;

const PLACED = 'position:absolute;margin:0;padding:0;border:0;';

/** The invisible elements of one view. */
export class AccessibilityMirror {
  private readonly layer = document.createElement('div');
  private readonly entries = new Map<number, Entry>();
  private readonly nodes = new WeakMap<Element, number>();
  private root = 0;
  /** Node with the page's focus, 0 without one: the engine's last, or the host's since then. */
  private focus = 0;
  /** The mirror moves the host's focus itself: no action for the engine. */
  private moving = false;
  /** The keyboard field stands for this node. */
  private fieldNode = 0;
  private fieldAttributes = new Map<string, string>();
  /** The elements take the pointer instead of the canvas under them. */
  private takesPointer = false;
  /** When a pointer was last pressed: its down, up and the moves between them. */
  private pressedAt = Number.NEGATIVE_INFINITY;
  private readonly lifetime = new AbortController();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly host: MirrorHost,
  ) {
    const { layer } = this;
    layer.setAttribute('data-bl-accessibility', String(host.id));
    // It takes the focus between two events of an update (hold)
    layer.tabIndex = -1;
    host.field.id ||= this.elementId(0);
    host.forwardInput(layer);
    layer.addEventListener('keydown', (e) => this.key(e), { capture: true });
    layer.addEventListener('focusin', (e) => {
      const id = this.nodeOf(e.target);
      if (this.moving || !id) return;
      host.userInput();
      if (id === this.focus) return;
      this.focus = id;
      host.act(id, 'focus');
    });
    layer.addEventListener('click', (e) => this.click(e));
    layer.addEventListener('contextmenu', (e) => this.contextMenu(e), { capture: true });
    layer.addEventListener('scroll', (e) => this.scrolled(e), { capture: true });
    // Fingers, mice and pens belong to the page like on the canvas. Assistive technology that
    // explores by touch finds the elements only if they take the pointer, the browser then gives
    // them all others too. The mouse events and the click that follow a press would be a second
    // one. (A touchstart listener could prevent them, but iOS then gives VoiceOver's double tap to
    // it instead of a click)
    const { signal } = this.lifetime;
    host.surface.cover(layer, {
      takes: (e) => this.takesPointer && e.type !== 'contextmenu',
      signal,
    });
    for (const type of ['pointerdown', 'pointermove', 'pointerup'] as const)
      document.addEventListener(
        type,
        (e) => {
          if (type !== 'pointermove' || e.buttons) this.pressedAt = performance.now();
        },
        { capture: true, signal },
      );
    layer.addEventListener('mousedown', (e) => this.followsPointer() && e.preventDefault());
  }

  /** An event that follows a press of the pointer, which the page has already. */
  private followsPointer(): boolean {
    return this.takesPointer && performance.now() - this.pressedAt < AFTER_POINTER_MS;
  }

  private elementId(node: number): string {
    return `bl-ax-${this.host.id}-${node}`;
  }

  private nodeOf(target: EventTarget | null): number {
    return (target instanceof Element && this.nodes.get(target)) || 0;
  }

  /** Whether the element is one of the mirror's. */
  contains(element: Element | null): boolean {
    return this.layer.contains(element);
  }

  /**
   * Puts the elements over the canvas (also after a resize), or takes them out with it. Hidden
   * elements cannot have the focus: the keyboard field keeps it for them.
   */
  place(width: number, height: number): void {
    const { canvas, layer } = this;
    const parent = canvas.parentElement;
    if (!parent) {
      layer.remove();
      return;
    }
    // Above the canvas and its damage tiles, below the selection handles, which a finger drags
    if (layer.parentElement !== parent)
      (parent.querySelector(`:scope > [data-bl-tiles="${this.host.id}"]`) ?? this.host.field).after(
        layer,
      );
    this.takesPointer = matchMedia('(pointer: coarse)').matches;
    const hidden = canvas.style.display === 'none';
    const focused = this.host.isFocused();
    if (hidden && focused) this.focusOn(this.host.field);
    layer.style.cssText =
      `${PLACED}left:${canvas.offsetLeft}px;top:${canvas.offsetTop}px;` +
      `width:${width}px;height:${height}px;` +
      `display:${hidden ? 'none' : 'block'};cursor:${this.host.surface.cursor || 'auto'};` +
      'overflow:hidden;contain:strict;opacity:0;user-select:none;-webkit-user-select:none;' +
      `touch-action:none;pointer-events:${this.takesPointer ? 'auto' : 'none'};` +
      'font:16px/1.2 sans-serif;white-space:pre-wrap';
    this.restoreScroll();
    if (!hidden && focused) this.moveFocus();
  }

  /** Changes of the tree (engine event `accessibility`). */
  update(data: Record<string, unknown>): void {
    const focused = this.host.isFocused();
    const nodes = Array.isArray(data.nodes) ? (data.nodes as TreeNode[]) : [];
    for (const node of nodes) if (Number.isSafeInteger(node?.id)) this.entry(node.id).node = node;
    for (const node of nodes) if (Number.isSafeInteger(node?.id)) this.apply(node);
    for (const id of ids(data.removed)) {
      const entry = this.entries.get(id);
      this.entries.delete(id);
      entry?.element.remove();
    }
    const root = this.entries.get(Number(data.root));
    const newRoot = root && this.root !== Number(data.root);
    if (newRoot) {
      this.root = Number(data.root);
      this.layer.replaceChildren(root.element);
      this.restoreScroll();
    }
    for (const scroll of Array.isArray(data.scroll) ? data.scroll : []) {
      const [id, x, y] = numbers(scroll, 3) ?? [0, 0, 0];
      const entry = this.entries.get(id as number);
      if (!entry) continue;
      entry.scroll = [x as number, y as number];
      showScroll(entry);
    }
    // The last event of an update completes it. Until then the page's focus may be on its way
    if (data.root === undefined && data.focus === undefined) {
      if (focused && !this.host.isFocused()) this.focusOn(this.layer);
      return;
    }
    // Without a new one the focus stays where assistive technology may have moved it meanwhile
    if (data.focus !== undefined) this.focus = Number(data.focus) || 0;
    this.showField();
    const lost = !this.host.isFocused() || document.activeElement === this.layer;
    if (focused && (data.focus !== undefined || newRoot || lost)) this.moveFocus();
  }

  /** Puts the host's focus where the page's is; before the first tree on the layer. */
  moveFocus(): void {
    // A temporary focus on a text area switches Orca to focus mode, swallowing browse keys.
    const target = this.entries.get(this.focus) ?? this.entries.get(this.root);
    this.focusOn(
      this.fieldNode || this.layer.style.display === 'none'
        ? this.host.field
        : (target?.element ?? this.layer),
    );
  }

  private focusOn(target: HTMLElement): void {
    if (document.activeElement === target) return;
    this.moving = true;
    // The page decides what scrolls, and a node may have the focus that is not focusable itself
    if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    this.moving = false;
  }

  /** Moves the ends of the selection in the page's field with the focus. */
  moveSelection(start: number, end: number): void {
    if (this.fieldNode) this.host.act(this.fieldNode, 'select', start, end);
  }

  /** The canvas is alone again. */
  remove(): void {
    this.lifetime.abort();
    this.setFieldAttributes(new Map());
    this.layer.remove();
    this.entries.clear();
  }

  private entry(id: number): Entry {
    let entry = this.entries.get(id);
    if (!entry) {
      const element = document.createElement('div');
      element.id = this.elementId(id);
      entry = {
        element,
        node: null,
        attributes: new Map(),
        text: '',
        scroll: null,
        shown: [0, 0],
        sizer: null,
      };
      this.entries.set(id, entry);
      this.nodes.set(element, id);
    }
    return entry;
  }

  private apply(node: TreeNode): void {
    const entry = this.entry(node.id);
    const { element } = entry;
    const field = this.fieldNode === node.id;
    entry.attributes = setAttributes(
      element,
      entry.attributes,
      field ? new Map([['aria-owns', this.host.field.id]]) : this.attributes(node),
    );
    const [x, y, width, height] = numbers(node.rect, 4) ?? [0, 0, 0, 0];
    const size = numbers(node.size, 2);
    element.style.cssText =
      `${PLACED}left:${x}px;top:${y}px;width:${width}px;height:${height}px` +
      (size ? ';overflow:hidden;touch-action:none' : '');
    this.setContent(entry, node, field);
    if (size) this.setSize(entry, size);
  }

  private attributes(node: TreeNode): Map<string, string> {
    return attributesOf(node, (id) => this.elementId(id));
  }

  private setContent(entry: Entry, node: TreeNode, field: boolean): void {
    const { element } = entry;
    const children = field ? [] : ids(node.children).map((id) => this.entry(id).element);
    const text = children.length || field ? '' : String(node.text ?? '');
    if (text !== entry.text) {
      entry.text = text;
      // An element without text and children has nothing but its sizer
      if (text || !children.length) element.textContent = text;
    }
    if (!children.length && !element.firstElementChild) return;
    if (entry.sizer) children.push(entry.sizer);
    const wanted = new Set<Node>(children);
    for (const child of [...element.childNodes]) if (!wanted.has(child)) child.remove();
    // Elements that stay where they are are not touched: a move takes their focus
    let next = element.firstChild;
    for (const child of children) {
      if (child === next) next = next.nextSibling;
      else element.insertBefore(child, next);
    }
  }

  private setSize(entry: Entry, [width, height]: number[]): void {
    if (!entry.sizer) {
      entry.sizer = document.createElement('div');
      entry.sizer.setAttribute('aria-hidden', 'true');
      entry.element.append(entry.sizer);
      entry.scroll = [0, 0];
    }
    entry.sizer.style.cssText = `${PLACED}left:0;top:0;width:${width}px;height:${height}px;z-index:-1`;
    // The element could not follow the page beyond its old size
    showScroll(entry);
  }

  /** Elements lose their scroll position outside the document and while they are not displayed. */
  private restoreScroll(): void {
    for (const entry of this.entries.values()) showScroll(entry);
  }

  /**
   * Assistive technology brought an element into view, which scrolls the document around it: the
   * page scrolls as far.
   */
  private scrolled(e: Event): void {
    const id = this.nodeOf(e.target);
    const entry = this.entries.get(id);
    if (!entry?.scroll) {
      // The layer itself does not scroll
      if (e.target === this.layer) this.layer.scrollTo(0, 0);
      return;
    }
    const { scrollLeft, scrollTop } = entry.element;
    if (scrollLeft === entry.shown[0] && scrollTop === entry.shown[1]) return;
    entry.shown = [scrollLeft, scrollTop];
    entry.scroll = [scrollLeft, scrollTop];
    this.host.act(id, 'scroll', scrollLeft, scrollTop);
  }

  /**
   * The page's field with the focus is the keyboard field of the view, which has its text, caret
   * and on-screen keyboard: it takes the attributes of the node and its place in the tree.
   */
  private showField(): void {
    const node = this.entries.get(this.focus)?.node;
    const fieldNode = node?.editable === true ? node.id : 0;
    const previous = this.fieldNode;
    this.fieldNode = fieldNode;
    if (previous && previous !== fieldNode) {
      const old = this.entries.get(previous)?.node;
      if (old) this.apply(old);
    }
    if (!node || !fieldNode) {
      this.setFieldAttributes(new Map());
      return;
    }
    const attributes = this.attributes(node);
    attributes.delete('tabindex');
    // The keyboard field is a text area, also for a field of one line
    if (/^(textbox|searchbox)$/.test(attributes.get('role') ?? '') && node.multiline !== true)
      attributes.set('aria-multiline', 'false');
    this.setFieldAttributes(attributes);
    this.apply(node);
    if (previous !== fieldNode) this.host.fieldChanged();
  }

  private setFieldAttributes(attributes: Map<string, string>): void {
    const { field } = this.host;
    if (attributes.size) field.removeAttribute('aria-hidden');
    else field.setAttribute('aria-hidden', 'true');
    this.fieldAttributes = setAttributes(field, this.fieldAttributes, attributes);
  }

  /** A click without a pointer is one of assistive technology. */
  private click(e: MouseEvent): void {
    const id = this.nodeOf(e.target);
    if (!id) return;
    e.preventDefault();
    const node = this.entries.get(id)?.node;
    if (node?.editable === true && node.readonly !== true) this.focusField();
    if (this.followsPointer()) return;
    this.host.userInput();
    this.host.act(id, 'press');
  }

  /**
   * The keyboard field gets the focus within the user's gesture: iOS opens its keyboard only then,
   * and not for a field that has the focus already (the page's answer to a tap may come first) or
   * had no keyboard when it got it.
   */
  private focusField(): void {
    const { field } = this.host;
    this.moving = true;
    if (appleMobileHost()) field.blur();
    this.host.expectField();
    field.focus({ preventScroll: true });
    this.moving = false;
  }

  /**
   * A key of assistive technology goes to an element without the focus (Chrome changes a slider
   * with arrow keys): the element of the page gets the focus before it.
   */
  private key(e: KeyboardEvent): void {
    const id = this.nodeOf(e.target);
    if (id && e.target !== document.activeElement) this.host.act(id, 'focus');
  }

  private contextMenu(e: MouseEvent): void {
    const id = this.nodeOf(e.target);
    const element = this.entries.get(id)?.element;
    const layer = this.layer.getBoundingClientRect();
    if (this.followsPointer()) {
      e.preventDefault();
      e.stopPropagation();
      const touch = (e as PointerEvent).pointerType === 'touch';
      this.host.contextMenu(e.clientX - layer.left, e.clientY - layer.top, touch);
      return;
    }
    // The menu key goes to the page (host.forwardInput)
    if (!element || element === document.activeElement) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = element.getBoundingClientRect();
    this.host.contextMenu(
      rect.left - layer.left + rect.width / 2,
      rect.top - layer.top + rect.height / 2,
      false,
    );
  }
}

function showScroll({ element, scroll, shown }: Entry): void {
  if (!scroll) return;
  element.scrollTo({ left: scroll[0], top: scroll[1], behavior: 'instant' });
  shown[0] = element.scrollLeft;
  shown[1] = element.scrollTop;
}

function setAttributes(
  element: HTMLElement,
  previous: Map<string, string>,
  attributes: Map<string, string>,
): Map<string, string> {
  for (const name of previous.keys()) if (!attributes.has(name)) element.removeAttribute(name);
  for (const [name, value] of attributes)
    if (element.getAttribute(name) !== value) element.setAttribute(name, value);
  return attributes;
}

/**
 * The visually hidden button before a view that turns the mirror on (option `accessibility`
 * 'auto'). A browser does not tell a page that a screen reader runs; it reads this button first.
 * Not in the tab order: Tab users without a screen reader never meet it.
 */
export function accessibilityButton(label: string, turnOn: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.tabIndex = -1;
  button.setAttribute('data-bl-accessibility-button', '');
  button.textContent = label;
  button.style.cssText =
    'position:absolute;width:1px;height:1px;margin:0;padding:0;border:0;overflow:hidden;' +
    'clip-path:inset(50%);white-space:nowrap;pointer-events:none';
  button.addEventListener('click', turnOn);
  return button;
}
