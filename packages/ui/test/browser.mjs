// DOM tests of @browser-lite/ui in the browser of tests/lib (BL_BROWSER):
//   npx tsc -b && node packages/ui/test/browser.mjs
// Not part of `npm test`, which runs without a browser.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launch } from '../../../tests/lib/browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server;
let browser;
let page;
let origin;

before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      // Menu rows one below the other like in an app's style sheet, so their widths do not add up
      res.end(
        '<!doctype html><meta charset="utf-8"><style>.bl-menu-item{display:block}</style><body style="margin:0"></body>',
      );
      return;
    }
    try {
      const file = path.join(root, path.normalize(url.pathname));
      if (!file.startsWith(root)) throw new Error('outside');
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launch();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  await context.grantPermissions(['notifications'], { origin });
  page = await context.newPage();
  page.on('pageerror', (error) => console.log('page error:', error.message));
  await page.goto(`${origin}/`);
  await page.evaluate(async () => {
    window.ui = { ...(await import('/dist/index.js')), ...(await import('/dist/datetime.js')) };
    // A view whose canvas sits at (50, 60) with 400x300 CSS px
    window.makeView = (id = 1, url = 'https://example.com/') => {
      const canvas = document.createElement('canvas');
      Object.assign(canvas.style, {
        position: 'fixed',
        left: '50px',
        top: '60px',
        width: '400px',
        height: '300px',
      });
      document.body.append(canvas);
      const listeners = new Map();
      const calls = [];
      const record =
        (name) =>
        (...args) =>
          calls.push([name, ...args]);
      return {
        id,
        url,
        canvas,
        calls,
        on(type, listener) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(listener);
          return () => listeners.get(type).delete(listener);
        },
        emit(type, event = {}) {
          for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
        },
        focus: record('focus'),
        command: record('command'),
        paste: record('paste'),
        back: record('back'),
        forward: record('forward'),
        reload: record('reload'),
        print: record('print'),
        viewSource: record('viewSource'),
      };
    };
    window.key = (key, options = {}) =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }),
      );
    window.pointerdown = (target) =>
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    window.items = [
      {
        text: 'Fruits',
        tooltip: '',
        enabled: true,
        label: true,
        selected: false,
        separator: false,
      },
      {
        text: 'Apple',
        tooltip: 'red',
        enabled: true,
        label: false,
        selected: false,
        separator: false,
      },
      {
        text: 'Banana',
        tooltip: '',
        enabled: true,
        label: false,
        selected: true,
        separator: false,
      },
      {
        text: 'Cherry',
        tooltip: '',
        enabled: false,
        label: false,
        selected: false,
        separator: false,
      },
      { text: '', tooltip: '', enabled: true, label: false, selected: false, separator: true },
      { text: 'Date', tooltip: '', enabled: true, label: false, selected: false, separator: false },
    ].map((item, index) => ({ id: item.separator ? 0 : index + 1, ...item }));
  });
});

after(async () => {
  await browser?.close();
  server?.close();
});

test('select popup: rendering, position, keyboard and Enter', async () => {
  const result = await page.evaluate(async () => {
    const { selectPopup } = ui.selectPopup();
    const view = makeView();
    const pageKeys = [];
    const onPageKey = (e) => pageKeys.push(e.key);
    // Registered first and in the capture phase of the document, still after the popup
    document.addEventListener('keydown', onPageKey, true);
    const promise = selectPopup({
      view,
      rect: { x: 10, y: 20, width: 120, height: 24 },
      items,
      selectedIndex: 2,
      signal: new AbortController().signal,
    });
    const popup = document.querySelector('.bl-select-popup');
    const rows = [...popup.children].map((node) => `${node.className}:${node.textContent}`);
    const highlighted = () => popup.querySelector('[data-bl-highlighted]')?.textContent;
    const start = highlighted();
    const style = {
      top: popup.style.top,
      left: popup.style.left,
      minWidth: popup.style.minWidth,
      position: popup.style.position,
      overflowY: popup.style.overflowY,
    };
    const attrs = {
      role: popup.getAttribute('role'),
      ui: popup.dataset.blUi,
      selected: popup.querySelector('[aria-selected]')?.textContent,
      disabled: popup.querySelector('[aria-disabled]')?.textContent,
      tooltip: popup.querySelector('[title]')?.title,
    };
    key('ArrowDown');
    const afterDown = highlighted();
    key('ArrowDown');
    const atEnd = highlighted();
    key('Home');
    const home = highlighted();
    key('End');
    key('Enter');
    const index = await promise;
    document.removeEventListener('keydown', onPageKey, true);
    key('x');
    return {
      rows,
      start,
      style,
      attrs,
      afterDown,
      atEnd,
      home,
      index,
      open: !!document.querySelector('.bl-select-popup'),
      calls: view.calls,
      pageKeys,
    };
  });
  assert.deepEqual(result.rows, [
    'bl-group:Fruits',
    'bl-option:Apple',
    'bl-option bl-highlighted:Banana',
    'bl-option:Cherry',
    'bl-separator:',
    'bl-option:Date',
  ]);
  assert.equal(result.start, 'Banana');
  assert.deepEqual(result.style, {
    top: '104px',
    left: '60px',
    minWidth: '120px',
    position: 'fixed',
    overflowY: 'auto',
  });
  assert.deepEqual(result.attrs, {
    role: 'listbox',
    ui: 'select-popup',
    selected: 'Banana',
    disabled: 'Cherry',
    tooltip: 'red',
  });
  assert.equal(result.afterDown, 'Date', 'disabled entries are skipped');
  assert.equal(result.atEnd, 'Date');
  assert.equal(result.home, 'Apple');
  assert.equal(result.index, 5);
  assert.equal(result.open, false);
  assert.deepEqual(result.calls, [['focus']]);
  assert.deepEqual(result.pageKeys, [], 'keys do not reach the page while the popup is open');
});

test('select popup: typing, Escape, Space, Tab and page keys', async () => {
  const result = await page.evaluate(async () => {
    const { selectPopup } = ui.selectPopup();
    const view = makeView();
    const open = (selectedIndex = 1) =>
      selectPopup({
        view,
        rect: { x: 0, y: 0, width: 50, height: 20 },
        items,
        selectedIndex,
        signal: new AbortController().signal,
      });
    const highlighted = () =>
      document.querySelector('.bl-select-popup [data-bl-highlighted]')?.textContent;
    const out = {};
    let promise = open();
    key('d');
    out.typed = highlighted();
    key('Escape');
    out.escape = await promise;
    promise = open();
    key('b');
    key(' ');
    out.space = await promise;
    promise = open();
    key('Tab');
    out.tab = await promise;
    promise = open(1);
    key('PageDown');
    out.pageDown = highlighted();
    key('PageUp');
    out.pageUp = highlighted();
    key('Escape');
    await promise;
    promise = open(3);
    out.disabledSelected = highlighted();
    key('Escape');
    await promise;
    return out;
  });
  assert.deepEqual(result, {
    typed: 'Date',
    escape: -1,
    space: 2,
    tab: -1,
    pageDown: 'Date',
    pageUp: 'Apple',
    disabledSelected: 'Apple',
  });
});

test('select popup: pressing an option keeps the page focused until the click', async () => {
  await page.evaluate(() => {
    const view = makeView();
    view.canvas.tabIndex = 0;
    view.canvas.focus();
    window.choice = ui.selectPopup().selectPopup({
      view,
      rect: { x: 0, y: 0, width: 100, height: 20 },
      items,
      selectedIndex: 1,
      signal: new AbortController().signal,
    });
    window.field = view.canvas;
  });
  const option = page.locator('.bl-select-popup .bl-option', { hasText: 'Date' });
  await option.hover();
  await page.mouse.down();
  const focused = await page.evaluate(() => document.activeElement === window.field);
  await page.mouse.up();
  const index = await page.evaluate(() => window.choice);
  assert.equal(index, await page.evaluate(() => items.findIndex((item) => item.text === 'Date')));
  assert.ok(focused);
});

test('select popup: click, click outside, abort, a new request and a width change', async () => {
  const result = await page.evaluate(async () => {
    const { selectPopup } = ui.selectPopup();
    const view = makeView();
    const open = (signal = new AbortController().signal) =>
      selectPopup({
        view,
        rect: { x: 0, y: 0, width: 50, height: 20 },
        items,
        selectedIndex: 1,
        signal,
      });
    const out = {};
    let promise = open();
    const date = [...document.querySelectorAll('.bl-select-popup .bl-option')].find(
      (row) => row.textContent === 'Date',
    );
    date.dispatchEvent(new PointerEvent('pointerenter'));
    out.hover = document.querySelector('[data-bl-highlighted]').textContent;
    date.click();
    out.click = await promise;
    promise = open();
    document.querySelector('.bl-select-popup [aria-disabled]').click();
    out.stillOpen = !!document.querySelector('.bl-select-popup');
    pointerdown(document.body);
    out.outside = await promise;
    const controller = new AbortController();
    view.calls.length = 0;
    promise = open(controller.signal);
    controller.abort();
    out.aborted = await promise;
    out.abortFocus = view.calls.length;
    out.removed = !document.querySelector('.bl-select-popup');
    const first = open();
    const second = open();
    out.replaced = await first;
    out.count = document.querySelectorAll('.bl-select-popup').length;
    // Only a change of the width closes it (not an on-screen keyboard that goes away)
    window.dispatchEvent(new Event('resize'));
    out.heightOnly = document.querySelectorAll('.bl-select-popup').length;
    const innerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    Object.defineProperty(window, 'innerWidth', {
      value: window.innerWidth + 100,
      configurable: true,
    });
    window.dispatchEvent(new Event('resize'));
    if (innerWidth) Object.defineProperty(window, 'innerWidth', innerWidth);
    else delete window.innerWidth;
    out.resize = await second;
    const pre = new AbortController();
    pre.abort();
    out.preAborted = await open(pre.signal);
    out.left = document.querySelectorAll('.bl-select-popup').length;
    return out;
  });
  assert.deepEqual(result, {
    hover: 'Date',
    click: 5,
    stillOpen: true,
    outside: -1,
    aborted: -1,
    abortFocus: 0,
    removed: true,
    replaced: -1,
    count: 1,
    heightOnly: 1,
    resize: -1,
    preAborted: -1,
    left: 0,
  });
});

test('select popup opens above the field when there is no room below', async () => {
  const result = await page.evaluate(async () => {
    const { selectPopup } = ui.selectPopup();
    const view = makeView();
    const many = Array.from({ length: 40 }, (_, i) => ({
      id: i + 1,
      text: `Item ${i}`,
      tooltip: '',
      enabled: true,
      label: false,
      selected: false,
      separator: false,
    }));
    const promise = selectPopup({
      view,
      rect: { x: 300, y: 500, width: 80, height: 20 },
      items: many,
      selectedIndex: 39,
      signal: new AbortController().signal,
    });
    const popup = document.querySelector('.bl-select-popup');
    const box = popup.getBoundingClientRect();
    const out = {
      bottom: Math.round(box.bottom),
      top: Math.round(box.top),
      maxHeight: popup.style.maxHeight,
    };
    key('Escape');
    await promise;
    return out;
  });
  assert.equal(result.bottom, 560, 'ends at the top of the field');
  assert.ok(result.top >= 0);
  assert.equal(result.maxHeight, '552px');
});

test('field lists follow the visible area as the keyboard opens, pans and closes', async () => {
  const result = await page.evaluate(async () => {
    const view = makeView();
    const visual = Object.assign(new EventTarget(), {
      offsetTop: 0,
      offsetLeft: 0,
      height: innerHeight,
      width: innerWidth,
    });
    const original = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
    const change = async (type, values) => {
      Object.assign(visual, values);
      visual.dispatchEvent(new Event(type));
      await new Promise(requestAnimationFrame);
    };
    const out = [];
    try {
      for (const select of [true, false]) {
        const controller = new AbortController();
        const request = {
          view,
          rect: { x: 10, y: 160, width: 480, height: 24 },
          signal: controller.signal,
        };
        const choices = Array.from({ length: 30 }, (_, i) => `Choice ${i}`);
        const pending = select
          ? ui.selectPopup().selectPopup({
              ...request,
              items: choices.map((text, i) => ({ id: i + 1, text, enabled: true })),
              selectedIndex: 29,
            })
          : ui.dataListPopup().dataListPopup({
              ...request,
              suggestions: choices.map((value) => ({ value })),
              highlightedIndex: 29,
            });
        const popup = document.querySelector('[role=listbox]');
        const box = () => popup.getBoundingClientRect();
        const initial = box().top;
        await change('resize', { height: 320, width: 350 });
        const above = box();
        const highlighted = popup.querySelector('[data-bl-highlighted]').getBoundingClientRect();
        await change('scroll', { offsetTop: 190, offsetLeft: 100 });
        const panned = box();
        await change('resize', { offsetTop: 210, height: 50 });
        const small = box();
        await change('resize', {
          offsetTop: 0,
          offsetLeft: 0,
          width: innerWidth,
          height: innerHeight,
        });
        out.push({
          initial,
          above: above.top >= 0 && above.bottom === 220 && above.right <= 350,
          visible: highlighted.top >= above.top && highlighted.bottom <= above.bottom,
          panned:
            panned.left >= 100 && panned.right <= 450 && panned.top === 244 && panned.bottom <= 510,
          small: small.top >= 210 && small.bottom <= 260 && small.height >= 30,
          restored: box().top,
        });
        controller.abort();
        await pending;
      }
    } finally {
      if (original) Object.defineProperty(window, 'visualViewport', original);
      else delete window.visualViewport;
    }
    return out;
  });
  const expected = {
    initial: 244,
    above: true,
    visible: true,
    panned: true,
    small: true,
    restored: 244,
  };
  assert.deepEqual(result, [expected, expected]);
});

test('select popup with real keyboard and mouse input', async () => {
  await page.evaluate(() => {
    const { selectPopup } = ui.selectPopup();
    window.view = makeView();
    window.pending = selectPopup({
      view,
      rect: { x: 10, y: 10, width: 100, height: 20 },
      items,
      selectedIndex: 1,
      signal: new AbortController().signal,
    });
  });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => pending), 2);
  await page.evaluate(() => {
    window.pending = ui.selectPopup().selectPopup({
      view,
      rect: { x: 10, y: 10, width: 100, height: 20 },
      items,
      selectedIndex: 1,
      signal: new AbortController().signal,
    });
  });
  await page.locator('.bl-select-popup .bl-option', { hasText: 'Date' }).click();
  assert.equal(await page.evaluate(() => pending), 5);
  await page.evaluate(() => {
    window.pending = ui.selectPopup().selectPopup({
      view,
      rect: { x: 10, y: 10, width: 100, height: 20 },
      items,
      selectedIndex: 1,
      signal: new AbortController().signal,
    });
  });
  await page.mouse.click(700, 500);
  assert.equal(await page.evaluate(() => pending), -1);
});

// The page changes entries of the open list: the request is aborted and the next one follows in the
// same task
test('select popup: a changed list keeps the highlight and the press on an entry that stays', async () => {
  const names = () =>
    [...document.querySelectorAll('.bl-select-popup > *')].map(
      (row) => row.textContent + (row.matches('[data-bl-highlighted]') ? '*' : ''),
    );
  await page.evaluate(() => {
    const { selectPopup } = ui.selectPopup();
    const view = makeView();
    let controller;
    window.changeList = (list) => {
      controller?.abort();
      controller = new AbortController();
      window.pending = selectPopup({
        view,
        rect: { x: 10, y: 10, width: 100, height: 20 },
        items: list.map(([id, text, enabled = true]) => ({
          id,
          text,
          tooltip: '',
          enabled,
          label: false,
          selected: id === 1,
          separator: !id,
        })),
        selectedIndex: list.findIndex(([id]) => id === 1),
        signal: controller.signal,
      });
    };
    window.start = [
      [1, 'One'],
      [2, 'Two'],
      [3, 'Three'],
      [4, 'Four'],
    ];
    changeList(start);
  });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.evaluate(() => {
    window.row = document.querySelector('[data-bl-highlighted]');
    changeList([[9, 'Zero'], [1, 'ONE'], [0], [3, 'THREE'], [4, 'FOUR', false], [5, 'FIVE']]);
  });
  assert.deepEqual(await page.evaluate(names), ['Zero', 'ONE', '', 'THREE*', 'FOUR', 'FIVE']);
  assert.ok(await page.evaluate(() => row === document.querySelector('[data-bl-highlighted]')));
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await page.evaluate(names), ['Zero', 'ONE', '', 'THREE', 'FOUR', 'FIVE*']);
  await page.evaluate(() => changeList(start));
  assert.deepEqual(await page.evaluate(names), ['One*', 'Two', 'Three', 'Four']);
  // Between the press and the release
  await page.locator('.bl-select-popup .bl-option', { hasText: 'Two' }).hover();
  await page.mouse.down();
  await page.evaluate(() => changeList([...start.map(([id, text]) => [id, `${text}!`]), [5, '5']]));
  await page.mouse.up();
  assert.equal(await page.evaluate(() => pending), 1);
  // The pressed entry is gone, another one has its place
  await page.evaluate(() => changeList(start));
  await page.locator('.bl-select-popup .bl-option', { hasText: 'Two' }).hover();
  await page.mouse.down();
  await page.evaluate(() => changeList(start.filter(([id]) => id !== 2)));
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(names), ['One', 'Three*', 'Four']);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => pending), -1);
});

test('datalist popup: rows, highlight, click, keys stay with the page, closing', async () => {
  const result = await page.evaluate(async () => {
    const { dataListPopup } = ui.dataListPopup();
    const view = makeView();
    const suggestions = [
      { value: 'Zurich', label: '' },
      { value: 'Zug', label: 'Canton Zug' },
    ];
    const open = (highlightedIndex = -1, signal = new AbortController().signal) =>
      dataListPopup({
        view,
        rect: { x: 10, y: 20, width: 120, height: 24 },
        suggestions,
        highlightedIndex,
        signal,
      });
    const out = {};
    let promise = open(1);
    const popup = document.querySelector('.bl-datalist-popup');
    out.rows = [...popup.querySelectorAll('.bl-option')].map((row) =>
      [...row.children].map((part) => `${part.className}:${part.textContent}`).join(' '),
    );
    out.highlighted = popup.querySelector('[data-bl-highlighted]')?.dataset.blIndex;
    const box = popup.getBoundingClientRect();
    out.position = [box.left, box.top, box.width >= 120];
    // Keys go on to the page (the engine moves the highlight), a press keeps the focus
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    out.keyPrevented = !key('ArrowDown');
    const down = new PointerEvent('pointerdown', { bubbles: true, cancelable: true });
    popup.querySelector('.bl-option').dispatchEvent(down);
    out.pressPrevented = down.defaultPrevented;
    out.focusKept = document.activeElement === input;
    input.remove();
    popup.querySelectorAll('.bl-option')[1].click();
    out.click = await promise;
    out.removed = !document.querySelector('.bl-datalist-popup');
    // A press in the view is the engine's, one outside closes
    promise = open();
    pointerdown(view.canvas);
    out.openAfterView = !!document.querySelector('.bl-datalist-popup');
    pointerdown(document.body);
    out.outside = await promise;
    // The next request of the field replaces the list, an abort closes it
    const first = open();
    const controller = new AbortController();
    const second = open(0, controller.signal);
    out.replaced = await first;
    out.count = document.querySelectorAll('.bl-datalist-popup').length;
    controller.abort();
    out.aborted = await second;
    promise = open();
    window.dispatchEvent(new Event('blur'));
    out.blur = await promise;
    out.left = document.querySelectorAll('.bl-datalist-popup').length;
    view.canvas.remove();
    return out;
  });
  assert.deepEqual(result, {
    rows: ['bl-value:Zurich', 'bl-value:Zug bl-label:Canton Zug'],
    highlighted: '1',
    position: [60, 104, true],
    keyPrevented: false,
    pressPrevented: true,
    focusKept: true,
    click: 1,
    removed: true,
    openAfterView: true,
    outside: -1,
    replaced: -1,
    count: 1,
    aborted: -1,
    blur: -1,
    left: 0,
  });
});

test('permission prompt: queue, answers, abort, texts and notifications', async () => {
  const result = await page.evaluate(async () => {
    const { permission } = ui.permissionPrompt({ texts: { allow: 'Yes' } });
    const view = makeView(3);
    const prompt = () => document.querySelector('.bl-permission-prompt');
    const req = (kind, signal = new AbortController().signal, origin = 'https://maps.example') =>
      permission({ view, kind, origin, signal });
    const out = {};
    const first = req('geolocation');
    const second = req('camera');
    const thirdController = new AbortController();
    const third = req('microphone', thirdController.signal);
    const fourth = req('midi', undefined, 'null');
    out.count = document.querySelectorAll('.bl-permission-prompt').length;
    out.text1 = prompt().querySelector('p').textContent;
    out.buttons = [...prompt().querySelectorAll('button')].map(
      (b) => `${b.dataset.blAnswer}:${b.textContent}:${b.className}`,
    );
    out.attrs = [prompt().dataset.blView, prompt().dataset.blKind, prompt().getAttribute('role')];
    prompt().querySelector('[data-bl-answer=allow]').click();
    out.answer1 = await first;
    out.text2 = prompt().querySelector('p').textContent;
    thirdController.abort();
    out.answer3 = await third;
    prompt().querySelector('[data-bl-answer=block]').click();
    out.answer2 = await second;
    out.text4 = prompt().querySelector('p').textContent;
    let hostAnswer = 'granted';
    const asked = [];
    Object.defineProperty(Notification, 'permission', { get: () => 'default', configurable: true });
    Notification.requestPermission = async () => {
      asked.push(1);
      return hostAnswer;
    };
    const fifth = req('notifications');
    prompt().querySelector('[data-bl-answer=block]').click();
    out.answer4 = await fourth;
    out.text5 = prompt().querySelector('p').textContent;
    prompt().querySelector('[data-bl-answer=allow]').click();
    out.answer5 = await fifth;
    hostAnswer = 'denied';
    const refused = req('notifications');
    prompt().querySelector('[data-bl-answer=allow]').click();
    out.refused = await refused;
    out.asked = asked.length;
    const sixthController = new AbortController();
    const sixth = req('geolocation', sixthController.signal);
    const seventh = req('camera');
    sixthController.abort();
    out.answer6 = await sixth;
    out.text7 = prompt().querySelector('p').textContent;
    prompt().querySelector('[data-bl-answer=allow]').click();
    out.answer7 = await seventh;
    out.left = document.querySelectorAll('.bl-permission-prompt').length;
    return out;
  });
  assert.deepEqual(result, {
    count: 1,
    text1: 'maps.example wants to know your location',
    buttons: ['block:Block:bl-block', 'allow:Yes:bl-allow'],
    attrs: ['3', 'geolocation', 'dialog'],
    answer1: 'grant',
    text2: 'maps.example wants to use your camera',
    answer3: 'dismiss',
    answer2: 'deny',
    text4: 'This page wants to use midi',
    answer4: 'deny',
    text5: 'maps.example wants to show notifications',
    answer5: 'grant',
    refused: 'dismiss',
    asked: 2,
    answer6: 'dismiss',
    text7: 'maps.example wants to use your camera',
    answer7: 'grant',
    left: 0,
  });
});

test('permission prompt: Escape before the view keyboard, not from other fields', async () => {
  await page.evaluate(() => {
    const { permission } = ui.permissionPrompt();
    // The view's keyboard input keeps every key for the page, like the core's
    const ime = document.createElement('textarea');
    const field = document.createElement('input');
    document.body.append(ime, field);
    const view = makeView(8);
    Object.defineProperty(view, 'focused', { get: () => document.activeElement === ime });
    window.escape = { ime, field, pageKeys: 0, answers: [] };
    ime.addEventListener('keydown', (event) => {
      window.escape.pageKeys++;
      event.preventDefault();
    });
    window.escape.ask = () =>
      permission({
        view,
        kind: 'geolocation',
        origin: 'https://maps.example',
        signal: new AbortController().signal,
      }).then((answer) => window.escape.answers.push(answer));
  });
  const shown = () =>
    page.evaluate(() => document.querySelectorAll('.bl-permission-prompt').length);
  await page.evaluate(() => {
    window.escape.ask();
    window.escape.ime.focus();
  });
  await page.keyboard.press('Escape');
  const afterView = await page.evaluate(() => ({
    answers: [...window.escape.answers],
    pageKeys: window.escape.pageKeys,
    shown: document.querySelectorAll('.bl-permission-prompt').length,
  }));
  await page.evaluate(() => {
    window.escape.ask();
    window.escape.field.focus();
  });
  await page.keyboard.press('Escape');
  const fieldShown = await shown();
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('Escape');
  const result = await page.evaluate(() => {
    const { ime, field, answers, pageKeys } = window.escape;
    ime.remove();
    field.remove();
    return { answers, pageKeys };
  });
  assert.deepEqual(
    { view: [afterView.answers, afterView.pageKeys, afterView.shown], fieldShown, ...result },
    { view: [['dismiss'], 0, 0], fieldShown: 1, answers: ['dismiss', 'dismiss'], pageKeys: 0 },
  );
});

test('login prompt: texts, keyboard, queue, cancel, abort and focus', async () => {
  await page.evaluate(() => {
    const { authenticate } = ui.loginPrompt({ texts: { signIn: 'Anmelden' } });
    window.login = { authenticate, answers: [] };
  });
  await page.evaluate(
    ([first, second, third]) => {
      const view = makeView(5);
      window.login.view = view;
      const controller = new AbortController();
      window.login.abort = () => controller.abort();
      for (const [index, origin] of [first, second, third].entries())
        window.login
          .authenticate({
            view,
            url: `${origin}/private/`,
            origin,
            realm: 'Members',
            scheme: 'basic',
            retry: false,
            signal: index === 1 ? controller.signal : new AbortController().signal,
          })
          .then((answer) => window.login.answers.push([index, answer]));
    },
    ['http://plain.example', 'https://aborted.example', 'https://secure.example'],
  );
  const shown = () =>
    page.evaluate(() => {
      const forms = document.querySelectorAll('.bl-login-prompt');
      const form = forms[0];
      return {
        count: forms.length,
        title: form?.querySelector('h2').textContent,
        origin: form?.querySelector('.bl-origin').textContent,
        warning: form?.querySelector('.bl-not-private')?.textContent ?? null,
        labels: form ? [...form.querySelectorAll('label')].map((l) => l.textContent) : [],
        buttons: form
          ? [...form.querySelectorAll('button')].map(
              (b) => `${b.dataset.blAnswer}:${b.textContent}`,
            )
          : [],
        focused: document.activeElement?.name ?? null,
        attrs: form ? [form.dataset.blView, form.getAttribute('role')] : [],
      };
    });
  assert.deepEqual(await shown(), {
    count: 1,
    title: 'Anmelden',
    origin: 'http://plain.example',
    warning: 'Your connection to this site is not private',
    labels: ['Username', 'Password'],
    buttons: ['cancel:Cancel', 'sign-in:Anmelden'],
    focused: 'username',
    attrs: ['5', 'dialog'],
  });
  // Real typing, Tab and Enter sign in
  await page.keyboard.type('ann');
  await page.keyboard.press('Tab');
  await page.keyboard.type('sécret');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.login.answers.length === 1);
  const viewFocus = () =>
    page.evaluate(() => window.login.view.calls.filter(([name]) => name === 'focus').length);
  assert.equal(await viewFocus(), 0, 'the next dialog takes the focus, not the view');
  // The aborted one leaves the queue, the next shows without the warning
  await page.evaluate(() => window.login.abort());
  await page.waitForFunction(() => window.login.answers.length === 2);
  const third = await shown();
  assert.equal(third.origin, 'https://secure.example');
  assert.equal(third.warning, null);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.login.answers.length === 3);
  assert.equal(await viewFocus(), 1, 'the focus goes back to the view after the last dialog');
  // Cancel button of another request
  const last = page.evaluate(() => {
    window.login.view = makeView(6);
    return window.login.authenticate({
      view: window.login.view,
      url: 'https://x.example/',
      origin: 'https://x.example',
      realm: '',
      scheme: 'digest',
      retry: true,
      signal: new AbortController().signal,
    });
  });
  await page.click('.bl-login-prompt [data-bl-answer=cancel]');
  assert.equal(await last, null);
  assert.equal(await viewFocus(), 1);
  // No focus for a view that closed or when the focus moved elsewhere (the address bar)
  const unfocused = await page.evaluate(async () => {
    const ask = (view, signal = new AbortController().signal) =>
      window.login.authenticate({
        view,
        url: 'https://y.example/',
        origin: 'https://y.example',
        realm: '',
        scheme: 'basic',
        retry: false,
        signal,
      });
    const closed = makeView(7);
    const answer = ask(closed);
    closed.closed = true;
    window.key('Escape');
    await answer;
    const elsewhere = makeView(8);
    const controller = new AbortController();
    const aborted = ask(elsewhere, controller.signal);
    document.activeElement.blur();
    controller.abort();
    await aborted;
    return [closed, elsewhere].map((view) => view.calls.length);
  });
  assert.deepEqual(unfocused, [0, 0]);
  assert.deepEqual(await page.evaluate(() => window.login.answers), [
    [0, { username: 'ann', password: 'sécret' }],
    [1, null],
    [2, null],
  ]);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.bl-login-prompt').length), 0);
});

test('context menu with the default items', async () => {
  const result = await page.evaluate(async () => {
    const view = makeView(4);
    const opened = [];
    const info = {
      x: 30,
      y: 40,
      link: 'https://l.test/',
      image: '',
      media: null,
      spelling: null,
      selection: '',
      editable: false,
      canGoBack: false,
      canGoForward: true,
      touch: false,
    };
    const items = ui.defaultMenuItems(view, info, { openTab: (url) => opened.push(url) });
    const close = ui.showContextMenu(view, info, items);
    const menu = document.querySelector('.bl-context-menu');
    const out = {
      rows: [...menu.children].map((node) =>
        node.tagName === 'HR' ? '-' : `${node.textContent}${node.disabled ? ' (off)' : ''}`,
      ),
      position: [menu.style.left, menu.style.top, menu.style.position],
      role: menu.getAttribute('role'),
      item: menu.querySelector('button').dataset.blItem,
    };
    menu.querySelector('[data-bl-item=open-link]').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    out.opened = opened;
    out.closedByClick = !document.querySelector('.bl-context-menu');
    out.calls = view.calls.map((call) => call[0]);
    close();
    ui.showContextMenu(view, info, items);
    key('Escape');
    out.escape = !document.querySelector('.bl-context-menu');
    ui.showContextMenu(view, info, items);
    pointerdown(document.body);
    out.outside = !document.querySelector('.bl-context-menu');
    ui.showContextMenu(view, info, items);
    ui.showContextMenu(view, info, items);
    out.single = document.querySelectorAll('.bl-context-menu').length;
    view.emit('close');
    out.viewClosed = !document.querySelector('.bl-context-menu');
    ui.showContextMenu(view, info, items);
    window.dispatchEvent(new Event('blur'));
    out.blur = !document.querySelector('.bl-context-menu');
    // Near the corner of the canvas: moved back into it, not over what lies below or beside it
    // (the toolbar at the bottom of a phone)
    const edge = ui.showContextMenu(view, { ...info, x: 390, y: 290 }, items);
    const box = document.querySelector('.bl-context-menu').getBoundingClientRect();
    out.inside = [box.left >= 50, box.right <= 450, box.top >= 60, box.bottom <= 360];
    edge();
    // A canvas lower than the menu: it keeps inside and scrolls
    view.canvas.style.height = '40px';
    const short = ui.showContextMenu(view, { ...info, y: 30 }, items);
    const scroller = document.querySelector('.bl-context-menu');
    const shortBox = scroller.getBoundingClientRect();
    out.short = [
      shortBox.top >= 60,
      shortBox.bottom <= 100,
      scroller.scrollHeight > scroller.clientHeight,
    ];
    short();
    view.canvas.style.height = '300px';
    // A selection with handles (a long press): the menu keeps clear of it, above it, else below
    const two = [
      { label: 'Copy', action: () => {} },
      { label: 'Select all', action: () => {} },
    ];
    const bounds = (y) => ({
      ...info,
      touch: true,
      selectionBounds: { x: 20, y, width: 100, height: 40 },
    });
    const above = ui.showContextMenu(view, bounds(200), two);
    const aboveBox = document.querySelector('.bl-context-menu').getBoundingClientRect();
    above();
    const below = ui.showContextMenu(view, bounds(5), two);
    const belowBox = document.querySelector('.bl-context-menu').getBoundingClientRect();
    below();
    out.clear = [aboveBox.bottom <= 60 + 200, belowBox.top >= 60 + 45, belowBox.bottom <= 360];
    ui.showContextMenu(view, info, [
      { label: 'Broken', action: () => Promise.reject(new Error('no')) },
      { separator: true },
    ]);
    out.custom = [...document.querySelector('.bl-context-menu').children].map(
      (node) => node.tagName,
    );
    document.querySelector('.bl-context-menu button').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    out.afterError = !document.querySelector('.bl-context-menu');
    return out;
  });
  assert.deepEqual(result, {
    rows: [
      'Open link in new tab',
      'Save link as…',
      'Copy link address',
      '-',
      'Select all',
      '-',
      'Back (off)',
      'Forward',
      'Reload',
      'Print…',
      'View page source',
    ],
    position: ['80px', '100px', 'fixed'],
    role: 'menu',
    item: 'open-link',
    opened: ['https://l.test/'],
    closedByClick: true,
    calls: ['focus'],
    escape: true,
    outside: true,
    single: 1,
    viewClosed: true,
    blur: true,
    inside: [true, true, true, true],
    short: [true, true, true],
    clear: [true, true, true],
    custom: ['BUTTON'],
    afterError: true,
  });
});

test('menu of the embedding page', async () => {
  const state = await page.evaluate(() => {
    const field = document.createElement('input');
    field.id = 'app-field';
    document.body.append(field);
    field.focus();
    const view = makeView(7);
    window.chosen = [];
    window.closeView = ui.showContextMenu(
      view,
      {
        x: 5,
        y: 5,
        link: '',
        image: '',
        media: null,
        spelling: null,
        selection: '',
        editable: false,
        touch: false,
      },
      [{ label: 'View item', action() {} }],
    );
    window.closeMenu = ui.showMenu(
      [
        { id: 'a', label: 'First', action: () => window.chosen.push('a') },
        { separator: true },
        { id: 'b', label: 'Off', enabled: false, action: () => window.chosen.push('b') },
      ],
      { x: 700, y: 20 },
    );
    const menus = document.querySelectorAll('.bl-context-menu');
    const menu = menus[0];
    const box = menu.getBoundingClientRect();
    return {
      single: menus.length,
      role: menu.getAttribute('role'),
      view: menu.hasAttribute('data-bl-view'),
      rows: [...menu.children].map((node) => node.dataset.blItem ?? node.tagName),
      top: menu.style.top,
      inside: box.right <= 800 && box.left >= 0,
    };
  });
  assert.deepEqual(state, {
    single: 1,
    role: 'menu',
    view: false,
    rows: ['a', 'HR', 'b'],
    top: '20px',
    inside: true,
  });
  // A real click: the field of the app keeps the keyboard
  await page.click('.bl-context-menu [data-bl-item=a]');
  const after = await page.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const out = {
      chosen: window.chosen,
      closed: !document.querySelector('.bl-context-menu'),
      focus: document.activeElement?.id,
    };
    // The lift of a finger that held something down until the menu opened: no press on the menu
    window.chosen = [];
    ui.showMenu([{ id: 'c', label: 'Under the finger', action: () => window.chosen.push('c') }], {
      x: 10,
      y: 10,
    });
    document
      .querySelector('.bl-context-menu [data-bl-item=c]')
      .dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    out.liftIgnored = !!document.querySelector('.bl-context-menu') && window.chosen.length === 0;
    key('Escape');
    out.escape = !document.querySelector('.bl-context-menu');
    out.empty =
      ui.showMenu([{ separator: true }], { x: 10, y: 10 }) &&
      !document.querySelector('.bl-context-menu');
    document.getElementById('app-field').remove();
    return out;
  });
  assert.deepEqual(after, {
    chosen: ['a'],
    closed: true,
    focus: 'app-field',
    liftIgnored: true,
    escape: true,
    empty: true,
  });
});

test('context menu keyboard: arrows, Home, End, Enter, Space, letters, no keys for the page', async () => {
  await page.evaluate(() => {
    // The field that has the keyboard, like the textarea of a view, and the page's key log
    const field = document.createElement('textarea');
    field.id = 'page-keys';
    document.body.append(field);
    field.focus();
    window.pageKeys = [];
    field.addEventListener('keydown', (event) => window.pageKeys.push(event.key));
    window.chosen = [];
    window.openKeyMenu = () =>
      ui.showMenu(
        [
          { id: 'select-all', label: 'Select all', action: () => window.chosen.push('select-all') },
          { separator: true },
          { id: 'back', label: 'Back', enabled: false, action: () => window.chosen.push('back') },
          { id: 'forward', label: 'Forward', action: () => window.chosen.push('forward') },
          { id: 'reload', label: 'Reload', action: () => window.chosen.push('reload') },
          { id: 'reopen', label: 'Reopen closed tab', action: () => window.chosen.push('reopen') },
          { id: 'print', label: 'Print…', action: () => window.chosen.push('print') },
          { id: 'source', label: 'View page source', action: () => window.chosen.push('source') },
        ],
        { x: 100, y: 100 },
      );
  });
  const state = () =>
    page.evaluate(() => ({
      open: !!document.querySelector('.bl-context-menu'),
      highlighted: [...document.querySelectorAll('.bl-context-menu [data-bl-highlighted]')].map(
        (node) => (node.classList.contains('bl-highlighted') ? node.dataset.blItem : '?'),
      ),
      chosen: window.chosen.splice(0),
      pageKeys: window.pageKeys.splice(0),
      focus: document.activeElement?.id,
    }));
  const press = async (...keys) => {
    for (const key of keys) await page.keyboard.press(key);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    return state();
  };
  const steps = {};
  await page.evaluate(() => openKeyMenu());
  steps.opened = await state();
  // Down skips the disabled Back, wraps at the ends; Up from nothing starts at the end
  steps.down = await press('ArrowDown', 'ArrowDown');
  steps.wrap = await press('ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown');
  steps.upWrap = await press('ArrowUp');
  steps.end = await press('End');
  steps.home = await press('Home');
  // Other keys are kept from the page too: no scrolling, typing or shortcuts behind the menu
  steps.others = await press('x', 'Tab', 'Control+a', 'ArrowLeft', 'ArrowRight');
  steps.pageDown = await press('PageDown');
  steps.pageUp = await press('PageUp');
  steps.enter = await press('ArrowDown', 'Enter');
  await page.evaluate(() => openKeyMenu());
  steps.space = await press('ArrowUp', ' ');
  // Several commands start with the letter: it moves to the next one; the only one runs at once
  await page.evaluate(() => openKeyMenu());
  steps.letterMoves = await press('r', 'r');
  steps.letterRuns = await press('v');
  // Enter without a highlight runs nothing; the pointer moves the highlight, the keys go on from it
  await page.evaluate(() => openKeyMenu());
  steps.enterNone = await press('Enter');
  const reload = await page.locator('.bl-context-menu [data-bl-item=reload]').boundingBox();
  await page.mouse.move(reload.x + 5, reload.y + 5);
  steps.hover = await press('ArrowDown');
  steps.escape = await press('Escape');
  steps.afterClose = await press('ArrowDown');
  await page.evaluate(() => document.getElementById('page-keys').remove());
  const none = { chosen: [], pageKeys: [], focus: 'page-keys' };
  assert.deepEqual(steps, {
    opened: { open: true, highlighted: [], ...none },
    down: { open: true, highlighted: ['forward'], ...none },
    wrap: { open: true, highlighted: ['select-all'], ...none },
    upWrap: { open: true, highlighted: ['source'], ...none },
    end: { open: true, highlighted: ['source'], ...none },
    home: { open: true, highlighted: ['select-all'], ...none },
    others: { open: true, highlighted: ['select-all'], ...none },
    pageDown: { open: true, highlighted: ['source'], ...none },
    pageUp: { open: true, highlighted: ['select-all'], ...none },
    enter: { open: false, highlighted: [], chosen: ['forward'], pageKeys: [], focus: 'page-keys' },
    space: { open: false, highlighted: [], chosen: ['source'], pageKeys: [], focus: 'page-keys' },
    letterMoves: { open: true, highlighted: ['reopen'], ...none },
    letterRuns: {
      open: false,
      highlighted: [],
      chosen: ['source'],
      pageKeys: [],
      focus: 'page-keys',
    },
    enterNone: { open: true, highlighted: [], ...none },
    hover: { open: true, highlighted: ['reopen'], ...none },
    escape: { open: false, highlighted: [], ...none },
    afterClose: {
      open: false,
      highlighted: [],
      chosen: [],
      pageKeys: ['ArrowDown'],
      focus: 'page-keys',
    },
  });
});

test('context menu of a long press', async () => {
  const result = await page.evaluate(() => {
    const view = makeView(6);
    const info = {
      x: 30,
      y: 40,
      link: 'https://l.test/a/long/path',
      image: '',
      media: null,
      spelling: null,
      selection: '',
      editable: false,
      canGoBack: true,
      canGoForward: false,
      touch: true,
    };
    const items = ui.defaultMenuItems(view, info, { openTab() {} });
    const close = ui.showContextMenu(view, info, items);
    const menu = document.querySelector('.bl-context-menu');
    const out = {
      touch: menu.hasAttribute('data-bl-touch'),
      rows: [...menu.children].map((node) => `${node.className}: ${node.textContent}`),
    };
    close();
    // Plain page: nothing to offer, no menu
    const plain = { ...info, link: '' };
    ui.showContextMenu(view, plain, ui.defaultMenuItems(view, plain, { openTab() {} }));
    out.plain = document.querySelectorAll('.bl-context-menu').length;
    return out;
  });
  assert.deepEqual(result, {
    touch: true,
    rows: [
      'bl-menu-header: https://l.test/a/long/path',
      'bl-menu-item: Open link in new tab',
      'bl-menu-item: Save link as…',
      'bl-menu-item: Copy link address',
    ],
    plain: 0,
  });
});

test('link status bubble follows hover events', async () => {
  const result = await page.evaluate(() => {
    const view = makeView(5);
    const dispose = ui.linkStatus(view);
    const bubble = () => document.querySelector('.bl-link-status');
    const out = { initial: bubble().hidden };
    view.emit('hover', { url: 'https://a.test/x' });
    out.shown = [bubble().hidden, bubble().textContent];
    view.emit('hover', { url: null });
    out.cleared = bubble().hidden;
    view.emit('hover', { url: 'https://b.test/' });
    view.emit('commit', { errorPage: null });
    out.commit = bubble().hidden;
    dispose();
    out.removed = !bubble();
    view.emit('hover', { url: 'https://c.test/' });
    out.still = !bubble();
    const other = makeView(6);
    ui.linkStatus(other);
    other.emit('close');
    out.closed = !bubble();
    return out;
  });
  assert.deepEqual(result, {
    initial: true,
    shown: [false, 'https://a.test/x'],
    cleared: true,
    commit: true,
    removed: true,
    still: true,
    closed: true,
  });
});

test('color and date/time pickers', async () => {
  const result = await page.evaluate(async () => {
    const { colorPicker, dateTimePicker } = ui.defaultHandlers();
    const view = makeView(7);
    const input = () => document.querySelector('input.bl-host-picker');
    const rect = { x: 5, y: 6, width: 70, height: 22 };
    const out = {};
    const previews = [];
    let promise = colorPicker({
      view,
      rect,
      value: '#ff0000',
      signal: new AbortController().signal,
      preview: (value) => previews.push(value),
    });
    out.color = [
      input().type,
      input().value,
      input().style.left,
      input().style.top,
      input().style.width,
      input().style.opacity,
    ];
    input().value = '#0000ff';
    input().dispatchEvent(new Event('input'));
    input().value = '#00ff00';
    input().dispatchEvent(new Event('input'));
    input().dispatchEvent(new Event('change'));
    out.chosen = await promise;
    out.previews = [...previews];
    out.removed = !input();
    const controller = new AbortController();
    promise = colorPicker({ view, rect, value: '', signal: controller.signal });
    out.defaultColor = input().value;
    controller.abort();
    out.aborted = await promise;
    const day = Date.UTC(2024, 0, 1);
    promise = dateTimePicker({
      view,
      rect,
      type: 'date',
      value: '2024-03-05',
      min: day,
      max: day + 365 * 86400000,
      step: 7 * 86400000,
      signal: new AbortController().signal,
    });
    out.date = [input().type, input().value, input().min, input().max, input().step];
    pointerdown(document.body);
    out.outside = await promise;
    promise = dateTimePicker({
      view,
      rect,
      type: 'time',
      value: '',
      min: 8 * 3600000,
      max: 0,
      step: 900000,
      signal: new AbortController().signal,
    });
    out.time = [input().type, input().min, input().max, input().step];
    const next = colorPicker({
      view,
      rect,
      value: '#123456',
      signal: new AbortController().signal,
    });
    out.replaced = await promise;
    out.single = document.querySelectorAll('input.bl-host-picker').length;
    input().dispatchEvent(new Event('change'));
    out.next = await next;
    promise = dateTimePicker({
      view,
      rect,
      type: 'week',
      value: '',
      min: 0,
      max: 0,
      step: 604800000,
      signal: new AbortController().signal,
    });
    out.week = [input().type, input().min, input().step];
    // Firefox and Safari have no week input: their date picker stands in
    out.hostWeek = input().type === 'week';
    input().value = out.hostWeek ? '2024-W10' : '2024-03-05';
    input().dispatchEvent(new Event('change'));
    out.weekValue = await promise;
    promise = dateTimePicker({
      view,
      rect,
      type: 'month',
      value: '2024-03',
      min: (2024 - 1970) * 12,
      max: (2024 - 1970) * 12 + 5,
      step: 0,
      signal: new AbortController().signal,
      preview: (value) => previews.push(value),
    });
    out.month = [input().type, input().value, input().min, input().max];
    input().value = out.hostWeek ? '2024-04' : '2024-04-17';
    input().dispatchEvent(new Event('input'));
    out.monthPreview = previews.at(-1);
    input().dispatchEvent(new Event('change'));
    out.monthValue = await promise;
    promise = dateTimePicker({
      view,
      rect,
      type: 'bogus',
      value: '',
      min: 0,
      max: 0,
      step: 0,
      signal: new AbortController().signal,
    });
    out.fallback = [input().type, input().step];
    pointerdown(input());
    out.ownClick = !!input();
    input().dispatchEvent(new Event('change'));
    out.empty = await promise;
    // Composed on their own, both pickers still share the one picker of the document
    const separate = { ...ui.colorPicker(), ...ui.dateTimePicker() };
    promise = separate.dateTimePicker({
      view,
      rect,
      type: 'date',
      value: '2024-05-06',
      min: 0,
      max: 0,
      step: 0,
      signal: new AbortController().signal,
      preview: (value) => previews.push(value),
    });
    input().value = '2024-05-07';
    input().dispatchEvent(new Event('input'));
    const color = separate.colorPicker({
      view,
      rect,
      value: '#abcdef',
      signal: new AbortController().signal,
    });
    out.separate = [await promise, document.querySelectorAll('input.bl-host-picker').length];
    out.datePreview = previews.at(-1);
    pointerdown(document.body);
    out.separateColor = await color;
    return out;
  });
  const { hostWeek } = result;
  assert.deepEqual(result, {
    color: ['color', '#ff0000', '55px', '66px', '70px', '0'],
    chosen: '#00ff00',
    previews: ['#0000ff', '#00ff00'],
    removed: true,
    defaultColor: '#000000',
    aborted: null,
    date: ['date', '2024-03-05', '2024-01-01', '2024-12-31', '7'],
    outside: '2024-03-05',
    time: ['time', '08:00', '', '900'],
    replaced: null,
    single: 1,
    next: '#123456',
    week: hostWeek ? ['week', '', '1'] : ['date', '', ''],
    hostWeek,
    weekValue: '2024-W10',
    month: hostWeek
      ? ['month', '2024-03', '2024-01', '2024-06']
      : ['date', '2024-03-01', '2024-01-01', '2024-06-30'],
    monthPreview: '2024-04',
    monthValue: '2024-04',
    fallback: ['date', ''],
    ownClick: true,
    empty: null,
    separate: ['2024-05-07', 1],
    datePreview: '2024-05-07',
    separateColor: '#abcdef',
  });
});

test('an aborted host picker closes and gives the focus back', async () => {
  // Firefox keeps the panel of a picker opened with showPicker() when its input is removed; only
  // a focus and blur of the input close it
  const result = await page.evaluate(async () => {
    const { dateTimePicker } = ui.defaultHandlers();
    const view = makeView(9);
    const rect = { x: 5, y: 6, width: 70, height: 22 };
    const button = document.createElement('button');
    document.body.append(button);
    button.focus();
    const events = [];
    const showPicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function () {
      for (const type of ['focus', 'blur']) this.addEventListener(type, () => events.push(type));
    };
    const request = (signal) =>
      dateTimePicker({ view, rect, type: 'date', value: '', min: 0, max: 0, step: 0, signal });
    const out = {};
    try {
      const controller = new AbortController();
      const promise = request(controller.signal);
      controller.abort();
      out.aborted = [await promise, events.splice(0), document.activeElement === button];
      // A choice closes the picker itself: the focus stays where it is
      const chosen = request(new AbortController().signal);
      const input = document.querySelector('input.bl-host-picker');
      input.value = '2024-05-06';
      input.dispatchEvent(new Event('change'));
      out.chosen = [await chosen, events.splice(0), document.activeElement === button];
    } finally {
      HTMLInputElement.prototype.showPicker = showPicker;
      button.remove();
    }
    return out;
  });
  assert.deepEqual(result, {
    aborted: [null, ['focus', 'blur'], true],
    chosen: ['2024-05-06', [], true],
  });
});

test('host pickers open once the input is laid out at the field', async () => {
  // Chromium draws the picker at the window's corner when showPicker() comes before the first
  // layout of the input
  const result = await page.evaluate(async () => {
    const { colorPicker, dateTimePicker } = ui.defaultHandlers();
    const view = makeView(8);
    const rect = { x: 5, y: 6, width: 70, height: 22 };
    const showPicker = HTMLInputElement.prototype.showPicker;
    const measure = Element.prototype.getBoundingClientRect;
    const measured = new Set();
    const opened = [];
    Element.prototype.getBoundingClientRect = function () {
      measured.add(this);
      return measure.call(this);
    };
    HTMLInputElement.prototype.showPicker = function () {
      opened.push([this.type, this.isConnected, measured.has(this)]);
    };
    try {
      for (const open of [
        () => colorPicker({ view, rect, value: '#ff0000', signal: new AbortController().signal }),
        () =>
          dateTimePicker({
            view,
            rect,
            type: 'date',
            value: '',
            min: 0,
            max: 0,
            step: 0,
            signal: new AbortController().signal,
          }),
      ]) {
        const promise = open();
        pointerdown(document.body);
        await promise;
      }
    } finally {
      HTMLInputElement.prototype.showPicker = showPicker;
      Element.prototype.getBoundingClientRect = measure;
    }
    return opened;
  });
  assert.deepEqual(result, [
    ['color', true, true],
    ['date', true, true],
  ]);
});

test('file chooser: core default on desktop, a sheet on an iPhone', async () => {
  const result = await page.evaluate(async () => {
    const out = { desktop: Object.keys(ui.fileChooser()) };
    const restore = [
      ['userAgent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X)'],
      ['maxTouchPoints', 5],
    ].map(([name, value]) => {
      Object.defineProperty(navigator, name, { configurable: true, get: () => value });
      return () => delete navigator[name];
    });
    try {
      const { fileChooser } = ui.fileChooser();
      out.inDefaults = typeof ui.defaultHandlers().fileChooser;
      const view = makeView(9);
      const request = () =>
        fileChooser({
          view,
          multiple: true,
          accept: 'image/*',
          signal: new AbortController().signal,
        });
      let promise = request();
      const sheet = document.querySelector('form.bl-picker-sheet.bl-file-sheet');
      const input = sheet?.querySelector('input[type=file]');
      out.sheet = [!!sheet, input?.multiple, input?.accept];
      const files = new DataTransfer();
      files.items.add(new File(['abc'], 'a.png', { type: 'image/png' }));
      input.files = files.files;
      input.dispatchEvent(new Event('change'));
      out.chosen = (await promise).map((file) => `${file.name}:${file.size}`);
      out.removed = !document.querySelector('form.bl-file-sheet');
      promise = request();
      document.querySelector('form.bl-file-sheet button[data-bl-answer=cancel]').click();
      out.cancelled = await promise;
      return out;
    } finally {
      for (const undo of restore) undo();
    }
  });
  assert.deepEqual(result, {
    desktop: [],
    inDefaults: 'function',
    sheet: [true, true, 'image/*'],
    chosen: ['a.png:3'],
    removed: true,
    cancelled: null,
  });
});

test('pickers on an iPhone: a sheet with the input, opened by the tap on it', async () => {
  const result = await page.evaluate(async () => {
    const restore = [
      ['userAgent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X)'],
      ['maxTouchPoints', 5],
    ].map(([name, value]) => {
      Object.defineProperty(navigator, name, { configurable: true, get: () => value });
      return () => delete navigator[name];
    });
    try {
      const { dateTimePicker } = ui.defaultHandlers();
      const view = makeView(8);
      const rect = { x: 5, y: 6, width: 70, height: 22 };
      const request = () =>
        dateTimePicker({
          view,
          rect,
          type: 'date',
          value: '2024-03-05',
          min: 0,
          max: 0,
          step: 0,
          signal: new AbortController().signal,
        });
      const out = {};
      let promise = request();
      const sheet = document.querySelector('form.bl-picker-sheet');
      const input = sheet?.querySelector('input.bl-host-picker');
      out.sheet = [!!sheet, input?.type, input?.value, input?.style.opacity, sheet?.style.top];
      out.hintWithValue = !!sheet?.querySelector('.bl-picker-hint');
      sheet.querySelector('button[data-bl-answer=cancel]').click();
      out.cancelled = await promise;
      out.removed = !document.querySelector('form.bl-picker-sheet');
      promise = request();
      const next = document.querySelector('form.bl-picker-sheet input');
      pointerdown(next);
      out.stillOpen = !!document.querySelector('form.bl-picker-sheet');
      next.value = '2024-04-01';
      next.dispatchEvent(new Event('change'));
      out.chosen = await promise;
      // An empty field: Safari's picker reports a change already when it opens (today), only the
      // next one is the choice
      promise = dateTimePicker({
        view,
        rect,
        type: 'date',
        value: '',
        min: 0,
        max: 0,
        step: 0,
        signal: new AbortController().signal,
      });
      const empty = document.querySelector('form.bl-picker-sheet input');
      out.hint = document.querySelector('form.bl-picker-sheet .bl-picker-hint')?.textContent;
      empty.value = '2024-05-06';
      empty.dispatchEvent(new Event('change'));
      out.hintAfterChange = !!document.querySelector('.bl-picker-hint');
      out.openAfterOpeningChange = !!document.querySelector('form.bl-picker-sheet');
      empty.value = '2024-05-15';
      empty.dispatchEvent(new Event('change'));
      out.chosenFromEmpty = await promise;
      // A field at the right window edge: the sheet keeps its width (the hint on one line) and
      // moves left to 8 px from the edge
      promise = dateTimePicker({
        view,
        rect: { x: 700, y: 6, width: 70, height: 22 },
        type: 'date',
        value: '',
        min: 0,
        max: 0,
        step: 0,
        signal: new AbortController().signal,
      });
      const atEdge = document.querySelector('form.bl-picker-sheet');
      const hint = atEdge.querySelector('.bl-picker-hint');
      const box = atEdge.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(hint);
      out.atEdge = {
        right: Math.round(document.documentElement.clientWidth - box.right),
        hintLines: text.getClientRects().length,
      };
      atEdge.querySelector('button[data-bl-answer=cancel]').click();
      await promise;
      return out;
    } finally {
      for (const undo of restore) undo();
    }
  });
  assert.deepEqual(result, {
    sheet: [true, 'date', '2024-03-05', '', '92px'],
    hintWithValue: false,
    cancelled: null,
    removed: true,
    stillOpen: true,
    chosen: '2024-04-01',
    hint: 'Tap the field to choose',
    hintAfterChange: false,
    openAfterOpeningChange: true,
    chosenFromEmpty: '2024-05-15',
    atEdge: { right: 8, hintLines: 1 },
  });
});

test('native dialogs show Chrome-like texts and protect against loops', async () => {
  const shown = [];
  const answers = [];
  const onDialog = async (dialog) => {
    shown.push([dialog.type(), dialog.message(), dialog.defaultValue()]);
    const answer = answers.shift() ?? true;
    if (answer === false) await dialog.dismiss();
    else await dialog.accept(typeof answer === 'string' ? answer : undefined);
  };
  page.on('dialog', onDialog);
  // alert, prompt, beforeunload, confirm, then a loop of alerts: the fourth asks, blocked
  answers.push(true, 'typed', true, false, true, true, true, false);
  const result = await page.evaluate(() => {
    let now = 1e6;
    const blocked = [];
    const { dialog } = ui.nativeDialogs({
      now: () => now,
      onBlocked: (view) => blocked.push(view.id),
    });
    const view = makeView(8);
    const req = (type, extra = {}) => ({
      view,
      type,
      origin: 'https://example.com',
      message: 'Hi',
      defaultValue: 'd',
      reload: false,
      ...extra,
    });
    const out = [];
    out.push(dialog(req('alert')));
    now += 5000;
    out.push(dialog(req('prompt')));
    now += 5000;
    out.push(dialog(req('beforeunload', { reload: true })));
    now += 5000;
    out.push(dialog(req('confirm')));
    now += 5000;
    for (let i = 0; i < 6; i++) {
      out.push(dialog(req('alert')));
      now += 100;
    }
    return { out, blocked };
  });
  page.off('dialog', onDialog);
  assert.deepEqual(result.out, [
    undefined,
    'typed',
    true,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  assert.deepEqual(result.blocked, [8]);
  assert.deepEqual(shown, [
    ['alert', 'example.com says:\n\nHi', ''],
    ['prompt', 'example.com says:\n\nHi', 'd'],
    ['confirm', 'Reload site?\n\nChanges that you made may not be saved.', ''],
    ['confirm', 'example.com says:\n\nHi', ''],
    ['alert', 'example.com says:\n\nHi', ''],
    ['alert', 'example.com says:\n\nHi', ''],
    ['alert', 'example.com says:\n\nHi', ''],
    ['confirm', 'example.com is showing many dialogs. Allow more dialogs from this site?', ''],
  ]);
});

test('permission prompt: Escape dismisses, not while hidden', async () => {
  const result = await page.evaluate(async () => {
    const { permission } = ui.permissionPrompt();
    const view = makeView(4);
    const ask = () =>
      permission({
        view,
        kind: 'camera',
        origin: 'https://a.example',
        signal: new AbortController().signal,
      });
    const first = ask();
    const prompt = () => document.querySelector('.bl-permission-prompt');
    prompt().hidden = true;
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const stillShown = !!prompt();
    prompt().hidden = false;
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return {
      stillShown,
      answer: await first,
      left: document.querySelectorAll('.bl-permission-prompt').length,
    };
  });
  assert.deepEqual(result, { stillShown: true, answer: 'dismiss', left: 0 });
});

test('page dialogs: texts, keys, a queue per view, abort and focus', async () => {
  const result = await page.evaluate(async () => {
    let now = 1e6;
    const blocked = [];
    const { dialog } = ui.pageDialogs({
      now: () => now,
      onBlocked: (view) => blocked.push(view.id),
    });
    const view = makeView(9);
    const other = makeView(10);
    const req = (type, extra = {}) => ({
      view,
      type,
      origin: 'https://example.com',
      message: 'Hi',
      defaultValue: 'd',
      reload: false,
      signal: new AbortController().signal,
      ...extra,
    });
    const forms = () => [...document.querySelectorAll('.bl-page-dialog')];
    const describe = (form) => ({
      type: form.dataset.blType,
      view: form.dataset.blView,
      role: form.getAttribute('role'),
      title: form.querySelector('h2')?.textContent ?? '',
      message: form.querySelector('.bl-message')?.textContent ?? '',
      buttons: [...form.querySelectorAll('button')].map(
        (b) => `${b.dataset.blAnswer}:${b.textContent}`,
      ),
      focus: document.activeElement === form.querySelector('input, .bl-ok'),
    });
    const out = {};
    const alert = dialog(req('alert'));
    const confirm = dialog(req('confirm'));
    const otherPrompt = dialog({ ...req('prompt'), view: other });
    out.first = forms().map(describe);
    forms()[0].querySelector('.bl-ok').click();
    out.alert = await alert;
    now += 5000;
    out.second = describe(forms().find((f) => f.dataset.blView === '9'));
    window.key('Escape');
    out.confirm = await confirm;
    out.focusBack = view.calls.some(([name]) => name === 'focus');
    const input = forms()[0].querySelector('input');
    input.focus();
    input.value = 'typed';
    window.key('Escape');
    out.declinedPrompt = await otherPrompt;
    now += 5000;
    const prompt = dialog(req('prompt'));
    document.querySelector('.bl-page-dialog input').value = 'typed';
    document.querySelector('.bl-page-dialog').requestSubmit();
    out.prompt = await prompt;
    now += 5000;
    const leave = dialog(req('beforeunload', { reload: true }));
    out.leave = describe(forms()[0]);
    forms()[0].querySelector('.bl-ok').click();
    out.leaveAnswer = await leave;
    now += 5000;
    const controller = new AbortController();
    const aborted = dialog(req('confirm', { signal: controller.signal }));
    controller.abort();
    out.aborted = await aborted;
    out.left = forms().length;
    // A loop: the fourth dialog asks with Block and Allow; Block blocks the document
    const loop = [];
    while (!out.ask && loop.length < 10) {
      now += 100;
      const answer = dialog(req('alert'));
      const form = forms()[0];
      if (form.dataset.blType === 'many-dialogs') {
        out.ask = describe(form);
        form.querySelector('.bl-cancel').click();
      } else {
        form.querySelector('.bl-ok').click();
      }
      loop.push(await answer);
    }
    out.afterBlock = forms().length === 0 && (await dialog(req('confirm'))) === false;
    out.blocked = blocked;
    return out;
  });
  assert.deepEqual(result.first, [
    {
      type: 'alert',
      view: '9',
      role: 'alertdialog',
      title: 'example.com says:',
      message: 'Hi',
      buttons: ['ok:OK'],
      focus: false,
    },
    {
      type: 'prompt',
      view: '10',
      role: 'alertdialog',
      title: 'example.com says:',
      message: 'Hi',
      buttons: ['cancel:Cancel', 'ok:OK'],
      focus: true,
    },
  ]);
  assert.equal(result.alert, undefined);
  assert.deepEqual(result.second.buttons, ['cancel:Cancel', 'ok:OK']);
  assert.equal(result.second.type, 'confirm');
  assert.equal(result.confirm, false);
  assert.equal(result.declinedPrompt, null);
  assert.equal(result.prompt, 'typed');
  assert.deepEqual(result.leave.buttons, ['cancel:Cancel', 'ok:Reload']);
  assert.equal(result.leave.title, 'Reload site?');
  assert.equal(result.leave.message, 'Changes that you made may not be saved.');
  assert.equal(result.leaveAnswer, true);
  assert.equal(result.aborted, false);
  assert.equal(result.left, 0);
  assert.deepEqual(result.ask.buttons, ['cancel:Block', 'ok:Allow']);
  assert.equal(
    result.ask.message,
    'example.com is showing many dialogs. Allow more dialogs from this site?',
  );
  assert.deepEqual(result.blocked, [9]);
  assert.equal(result.afterBlock, true);
});

test('valueFromNumber converts through the host browser', async () => {
  const values = await page.evaluate(() => {
    const day = Date.UTC(2024, 1, 29);
    return [
      ['date', day],
      ['datetime-local', day + 13 * 3_600_000 + 5 * 60_000],
      ['time', 9 * 3_600_000 + 30 * 60_000],
      ['month', (2024 - 1970) * 12 + 11],
      ['week', Date.UTC(2020, 11, 28)],
      ['bogus', day],
      ['date', Number.NaN],
      ['date', 1e20],
    ].map(([type, number]) => ui.valueFromNumber(document, type, number));
  });
  assert.deepEqual(values, [
    '2024-02-29',
    '2024-02-29T13:05',
    '09:30',
    '2024-12',
    '2020-W53',
    '2024-02-29',
    '',
    '',
  ]);
});
