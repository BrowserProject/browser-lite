import { displayHost, displayURL, watchClose } from '@browser-lite/ui';
import { favicon, hostOf, rememberedIcon } from './favicons.js';
import { icon } from './icons.js';
import { swipeAway } from './swipe-away.js';
import {
  activate,
  activeTab,
  allTabs,
  onTabsChange,
  openNewTab,
  requestClose,
  type Tab,
} from './tabs.js';
import { byId, element } from './util.js';

const overview = byId('tab-overview');
const grid = overview.querySelector('.overview-grid') as HTMLElement;
const count = byId('tab-count');
const countText = count.firstElementChild as HTMLElement;
let stopWatch: (() => void) | null = null;
let selected: Tab | null = null;

/**
 * Tab overview of the phone layout, like the tab switcher of mobile Chrome and Safari: a card
 * per tab with icon, title and address, a tap switches, the cross or a swipe sideways closes; the toolbar button
 * shows the number of tabs and opens it. Like there the back of the phone closes it.
 */
export function initTabOverview(): void {
  count.addEventListener('click', () => toggleOverview(!overviewOpen()));
  overview.querySelector('.overview-done')?.addEventListener('click', () => toggleOverview(false));
  overview.querySelector('.overview-new')?.addEventListener('click', () => {
    toggleOverview(false);
    openNewTab();
  });
  onTabsChange((changed) => {
    if (changed) {
      if (overview.hidden) return;
      if (selected !== activeTab()) render();
      else cards.get(changed)?.update();
      return;
    }
    const tabs = allTabs().length;
    countText.textContent = tabs > 99 ? ':D' : String(tabs);
    count.title = `${tabs} ${tabs === 1 ? 'tab' : 'tabs'}`;
    if (!overview.hidden) render();
  });
}

export const overviewOpen = (): boolean => !overview.hidden;

/** Opens or closes the overview. */
export function toggleOverview(open: boolean): void {
  overview.hidden = !open;
  if (!open) {
    stopWatch?.();
    stopWatch = null;
    // A hidden card's buttons would keep even a closed tab and its view alive.
    grid.replaceChildren();
    selected = null;
    return;
  }
  stopWatch ??= watchClose(() => toggleOverview(false));
  render();
  grid.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

// Keep the buttons under the finger through title and icon changes.
const cards = new WeakMap<Tab, { node: HTMLElement; update: () => void }>();

function card(tab: Tab): HTMLElement {
  let entry = cards.get(tab);
  if (!entry) {
    entry = createCard(tab);
    cards.set(tab, entry);
  }
  entry.update();
  entry.node.classList.toggle('active', tab === selected);
  return entry.node;
}

function createCard(tab: Tab) {
  const title = element('span', { className: 'overview-title' });
  const preview = element('span', { className: 'overview-preview' });
  const address = element('span', { className: 'overview-url' });
  const open = element(
    'button',
    { className: 'overview-open', type: 'button' },
    title,
    preview,
    address,
  );
  open.addEventListener('click', () => {
    toggleOverview(false);
    activate(tab);
  });
  const close = element('button', {
    className: 'overview-close',
    type: 'button',
    title: 'Close tab',
  });
  close.append(icon('close'));
  close.addEventListener('click', () => requestClose(tab));
  const node = element('div', { className: 'overview-card' }, open, close);
  swipeAway(node, () => requestClose(tab));

  let lastIcon: string | null | undefined;
  const update = () => {
    const label = tab.label;
    if (title.textContent !== label) {
      title.textContent = label;
      close.setAttribute('aria-label', `Close ${label}`);
    }
    const host =
      displayHost(hostOf(tab.address)).replace(/^www[.]/, '') ||
      (tab.newTab ? '' : displayURL(tab.address));
    if (address.textContent !== host) address.textContent = host;

    // An empty string is the search icon of the new tab page, null the default globe.
    const src = tab.iconUrl ?? (tab.newTab ? '' : rememberedIcon(tab.url));
    if (lastIcon === src) return;
    lastIcon = src;
    if (src) {
      const img = element('img', { className: 'overview-icon', alt: '', src, decoding: 'async' });
      if (tab.iconUrl) img.onerror = () => img.replaceWith(favicon(tab.url, 'overview-icon'));
      preview.replaceChildren(img);
    } else {
      const image = icon(tab.newTab ? 'search' : 'globe');
      image.classList.add('overview-icon');
      preview.replaceChildren(image);
    }
  };
  return { node, update };
}

function render(): void {
  selected = activeTab();
  const tabs = allTabs();
  const label = overview.querySelector('.overview-count');
  if (label) label.textContent = `${tabs.length} ${tabs.length === 1 ? 'tab' : 'tabs'}`;
  const nodes = tabs.map(card);
  if (nodes.length !== grid.children.length || nodes.some((node, i) => grid.children[i] !== node))
    grid.replaceChildren(...nodes);
}
