// The screen the pages see (Screen): which hosts count as a phone or tablet, by the media queries
// the hosts report for their pointers, and which hosts have overlay scrollbars.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Screen } from '../dist/screen.js';

const MOBILE = 4;
const OVERLAY_SCROLLBARS = 64;

/**
 * The flags `bl_set_screen` gets on a host whose media queries in `matching` match and whose
 * scrollbars take `scrollbar` px of a box.
 */
function flagsOf(matching, scrollbar = 0) {
  const element = () => ({
    style: {},
    offsetWidth: 100,
    clientWidth: 100 - scrollbar,
    attachShadow: () => ({ append() {} }),
    append() {},
    remove() {},
  });
  const globals = {
    document: { createElement: element, documentElement: element() },
    matchMedia: (query) => ({ matches: matching.includes(query), addEventListener() {} }),
    screen: { width: 1000, height: 800, availWidth: 1000, availHeight: 800 },
    ...{ screenX: 0, screenY: 0, outerWidth: 1000, outerHeight: 800, devicePixelRatio: 1 },
    addEventListener() {},
  };
  const before = new Map(
    Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  let flags = 0;
  try {
    const module = {
      _bl_set_window() {},
      _bl_set_screen: (...args) => {
        flags = args.at(-1);
      },
    };
    const config = { colorScheme: 'light', maxPixelRatio: 3 };
    new Screen(module, config, () => {}).start(new AbortController().signal);
  } finally {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
  return flags;
}

const HOSTS = [
  ['a phone, Chrome or Safari', ['(pointer: coarse)', '(hover: none)'], true],
  ['Samsung Internet on a Galaxy S25', ['(pointer: coarse)', '(hover: hover)'], true],
  ['an iPad with a trackpad', ['(pointer: coarse)', '(hover: none)', '(any-hover: hover)'], true],
  ['a desktop', ['(pointer: fine)', '(hover: hover)'], false],
  ['a touch laptop', ['(pointer: fine)', '(hover: hover)', '(any-pointer: coarse)'], false],
];
for (const [host, matching, mobile] of HOSTS)
  test(`screen: ${host} is ${mobile ? 'a phone or tablet' : 'a desktop'}`, () => {
    assert.equal(!!(flagsOf(matching) & MOBILE), mobile);
  });

test('screen: the scrollbars of the pages follow the overlay or classic ones of the host', () => {
  assert.equal(!!(flagsOf([], 0) & OVERLAY_SCROLLBARS), true);
  assert.equal(!!(flagsOf([], 15) & OVERLAY_SCROLLBARS), false);
});
