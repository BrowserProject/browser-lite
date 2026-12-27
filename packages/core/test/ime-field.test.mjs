// The IME field of a view (createImeField) with the events an on-screen keyboard sends, recorded on
// a Moto G71 (Chrome, Gboard): the keyboard marks the word before the caret as a composition and
// plain keys (a hardware keyboard) type beside it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createImeField, imeTraits } from '../dist/keyboard.js';

/** The hidden text area: value, selection and events are all the field needs of the DOM. */
class FakeField extends EventTarget {
  style = {};
  value = '';
  attributes = new Map();
  setAttribute(name, value) {
    this.attributes.set(name, value);
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
}

/** What assistive technology reads as well: a selection, and the focus that it takes. */
class FakeTextArea extends FakeField {
  selectionStart = 0;
  selectionEnd = 0;
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

/** A page's text field as the engine edits it: entered text and the composition after it. */
class FakePage {
  text;
  composition = '';
  keys = [];
  keyups = [];
  constructor(text) {
    this.text = text;
  }
  get shown() {
    return this.text + this.composition;
  }
}

function fieldOver(text) {
  const page = new FakePage(text);
  const module = {
    _bl_key(_view, type, key, _code, text) {
      if (type === 1) page.keyups.push(key);
      if (type !== 0) return;
      page.keys.push(key);
      if (key.length === 1) page.text += text;
      if (key === 'Backspace') page.text = page.text.slice(0, -1);
    },
    _bl_insert_text(_view, inserted) {
      page.text += inserted;
    },
    _bl_set_composition(_view, composition) {
      page.composition = composition;
    },
    _bl_confirm_composition(_view, confirmed) {
      page.text += confirmed;
      page.composition = '';
    },
  };
  const view = {
    id: 1,
    alive: true,
    host: { module, text: (value) => value, watchdog: { inputSent() {} } },
    keys: { run: (input) => input.page(), sent() {} },
    userInput() {},
  };
  const ime = new FakeField();
  globalThis.document = { createElement: () => ime, addEventListener() {} };
  const field = createImeField(view, new AbortController().signal);
  delete globalThis.document;
  field.setContext({ before: text });
  const send = (type, init) => {
    const event = Object.assign(new Event(type, { cancelable: true }), init);
    ime.dispatchEvent(event);
    return event;
  };
  return {
    page,
    ime,
    send,
    setContext: field.setContext,
    mark(word) {
      send('compositionstart', { data: '' });
      send('compositionupdate', { data: word });
    },
    unmark: (word) => send('compositionend', { data: word }),
    /** The input method changes the marked text to word. */
    compose(word, old) {
      send('compositionupdate', { data: word });
      ime.value = ime.value.slice(0, ime.value.length - old.length) + word;
      send('input', { inputType: 'insertCompositionText', data: word, isComposing: true });
    },
    /** The input method marks another word, without a new start. */
    remark: (word) => send('compositionupdate', { data: word }),
    /** A plain key while a word is marked: only its key events count as composing. */
    key(key, keyCode) {
      const down = send('keydown', { key, code: '', keyCode, isComposing: true });
      if (!down.defaultPrevented && key === 'Backspace') {
        ime.value = ime.value.slice(0, -1);
        send('input', { inputType: 'deleteContentBackward', data: null, isComposing: false });
      } else if (!down.defaultPrevented && key === 'Enter') {
        ime.value += '\n';
        send('input', { inputType: 'insertLineBreak', data: null, isComposing: false });
      } else if (!down.defaultPrevented && key.length === 1) {
        ime.value += key;
        send('input', { inputType: 'insertText', data: key, isComposing: false });
      }
      send('keyup', { key, code: '', keyCode, isComposing: true });
    },
  };
}

test('IME field: plain keys beside a marked word reach the page in order', () => {
  const field = fieldOver('Hello wide World');
  field.mark('World');
  assert.equal(field.page.shown, 'Hello wide World');
  for (const letter of ' plus') field.key(letter, letter.toUpperCase().charCodeAt(0));
  field.remark('plus');
  assert.equal(field.page.shown, 'Hello wide World plus');
  field.key('Backspace', 8);
  field.remark('plu');
  assert.equal(field.page.shown, 'Hello wide World plu');
  field.key('Enter', 13);
  // The keyboard lets go of the word: nothing changes
  field.unmark('plu');
  assert.equal(field.page.shown, 'Hello wide World plu');
  assert.equal(field.page.composition, '');
  assert.deepEqual(field.page.keys, ['Backspace', 'Enter']);
});

test('IME field: Enter beside a marked word is the Enter of the page, once', () => {
  const field = fieldOver('wetter zuerich');
  field.mark('zuerich');
  field.key('Enter', 13);
  assert.equal(field.page.shown, 'wetter zuerich');
  assert.deepEqual(field.page.keys, ['Enter']);
  field.unmark('zuerich');
  assert.equal(field.page.shown, 'wetter zuerich');
  // The field follows the page again (it emptied its field on Enter)
  field.setContext({ before: '' });
  assert.equal(field.ime.value, '');
});

test('IME field: plain keys and Enter after a word that is still being composed', () => {
  const field = fieldOver('ab ');
  field.mark('w');
  field.compose('wo', '');
  field.compose('wor', 'wo');
  assert.equal(field.page.composition, 'wor');
  field.key('s', 83);
  field.key('t', 84);
  assert.equal(field.page.shown, 'ab worst');
  assert.equal(field.page.composition, '');
  field.key('Enter', 13);
  field.unmark('wor');
  assert.equal(field.page.shown, 'ab worst');
  assert.deepEqual(field.page.keys, ['Enter']);
});

test('IME field: keys that the input method takes for its composition stay with it', () => {
  const field = fieldOver('');
  field.mark('ni');
  field.compose('ni', '');
  // Chrome and Firefox tell a taken key only by its keydown, the keyup is the one of the key
  const press = (key, keyCode) =>
    field.send('keydown', { key: 'Process', code: key, keyCode: 229, isComposing: true }) &&
    ((isComposing) => field.send('keyup', { key, code: key, keyCode, isComposing }));
  press('ArrowDown', 40)(true);
  press('Tab', 9)(true);
  press('Escape', 27)(true);
  assert.equal(field.page.composition, 'ni');
  // Enter takes the candidate, its keyup comes after the composition
  const release = press('Enter', 13);
  field.unmark('ni');
  release(false);
  assert.equal(field.page.text, 'ni');
  assert.deepEqual(field.page.keys, []);
  assert.deepEqual(field.page.keyups, []);
});

test('IME field: the page gets the keyup of each key it got', () => {
  const field = fieldOver('');
  const event = (key, isComposing) => ({ key, code: key, keyCode: 40, isComposing });
  field.send('keydown', event('ArrowDown', false));
  field.mark('ni');
  field.compose('ni', '');
  field.send('keyup', event('ArrowDown', true));
  field.unmark('ni');
  // Pressed elsewhere, before the page had the focus
  field.send('keyup', event('Enter', false));
  assert.deepEqual(field.page.keys, ['ArrowDown']);
  assert.deepEqual(field.page.keyups, ['ArrowDown', 'Enter']);
});

test('IME field: the paste shortcut keeps its keyup out of the page, also without Ctrl', () => {
  const field = fieldOver('');
  const v = { key: 'v', code: 'KeyV', keyCode: 86 };
  field.send('keydown', { ...v, ctrlKey: true });
  field.send('keyup', { ...v, ctrlKey: false });
  assert.deepEqual(field.page.keyups, []);
});

test('IME field: a marked word can still be replaced, also after a plain key', () => {
  const field = fieldOver('ab dwarf');
  field.mark('dwarf');
  field.compose('dwarves', 'dwarf');
  field.unmark('dwarves');
  assert.equal(field.page.shown, 'ab dwarves');
  // The last letter again: a composition of its own
  field.mark('s');
  field.compose('s', '');
  assert.equal(field.page.shown, 'ab dwarvess');
  field.unmark('s');
  assert.equal(field.page.text, 'ab dwarvess');
});

// Keydowns of hosts and the text the host inserts unless they are prevented. The first one is
// recorded with the W3C key event viewer in Edge, the others follow the UI Events specification
// and what it leaves to the browsers
const CHARACTERS = [
  // A keydown without a key: tools that type through WebDriver or SendInput (Chromium)
  { host: 'WebDriver in Edge', down: { key: '', code: '', keyCode: 0 }, text: '\u00f6' },
  { host: 'injected text', down: { key: '', code: '', keyCode: 231 }, text: '\u{1f600}' },
  { host: 'Windows Firefox', down: { key: '\u00f6', code: '', keyCode: 0 }, text: '\u00f6' },
  // AltGr: the browsers take Ctrl and Alt off the character, an Option character keeps Alt
  { host: 'Windows AltGr+Q', down: { key: '@', code: 'KeyQ', keyCode: 81 }, text: '@' },
  { host: 'Linux AltGr+E', down: { key: '\u20ac', code: 'KeyE', keyCode: 69 }, text: '\u20ac' },
  {
    host: 'macOS Option+L',
    down: { key: '@', code: 'KeyL', keyCode: 76, altKey: true },
    text: '@',
  },
  // The letter after a dead key, and a dead key that does not combine with it
  { host: 'Windows dead key', down: { key: '\u00e9', code: 'KeyE', keyCode: 69 }, text: '\u00e9' },
  {
    host: 'Firefox dead key',
    down: { key: '\u00b4x', code: 'KeyX', keyCode: 88 },
    text: '\u00b4x',
  },
  // A key of two characters (Arabic layout), a key with an emoji on it
  {
    host: 'Arabic layout',
    down: { key: '\u0644\u0627', code: 'KeyB', keyCode: 66 },
    text: '\u0644\u0627',
  },
  { host: 'emoji key', down: { key: '\u{1f600}', code: 'KeyE', keyCode: 0 }, text: '\u{1f600}' },
  // Emoji panels and pickers: with a key of the input method or without any key event
  {
    host: 'Windows emoji panel',
    down: { key: 'Process', code: '', keyCode: 229 },
    text: '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}',
  },
  { host: 'macOS emoji picker', down: null, text: '\u{1f44d}\u{1f3fd}' },
];

test('IME field: every character of a host reaches the page once', () => {
  for (const { host, down, text } of CHARACTERS) {
    const field = fieldOver('J');
    const event = down && field.send('keydown', down);
    if (!event?.defaultPrevented) {
      field.ime.value += text;
      field.send('input', { inputType: 'insertText', data: text, isComposing: false });
    }
    if (down) field.send('keyup', down);
    assert.equal(field.page.text, `J${text}`, host);
  }
});

test('IME field: a dead key alone types nothing, its composition does', () => {
  const field = fieldOver('caf');
  const dead = { key: 'Dead', code: 'Quote', keyCode: 229 };
  assert.equal(field.send('keydown', dead).defaultPrevented, false);
  field.send('compositionstart', { data: '' });
  field.send('compositionupdate', { data: '\u00b4' });
  field.send('keyup', dead);
  assert.equal(field.page.text, 'caf');
  field.send('keydown', { key: '\u00e9', code: 'KeyE', keyCode: 229, isComposing: true });
  field.compose('\u00e9', '');
  field.unmark('\u00e9');
  field.send('keyup', { key: 'e', code: 'KeyE', keyCode: 69 });
  assert.equal(field.page.text, 'caf\u00e9');
  assert.deepEqual(field.page.keyups, []);
});

test('IME field: named keys stay keys of the page', () => {
  const field = fieldOver('');
  for (const key of ['Shift', 'AltGraph', 'ArrowLeft', 'F2', 'AudioVolumeUp', 'Clear'])
    assert.equal(field.send('keydown', { key, code: key, keyCode: 0 }).defaultPrevented, true, key);
  assert.deepEqual(field.page.keys, [
    'Shift',
    'AltGraph',
    'ArrowLeft',
    'F2',
    'AudioVolumeUp',
    'Clear',
  ]);
});

/** The field with the text around the caret, as while the accessibility tree is on. */
function fieldInText(before, selected, after) {
  const calls = [];
  const module = {
    _bl_key: (_view, type, key) => type === 0 && calls.push(key),
    _bl_insert_text: (_view, text) => calls.push(`+${text}`),
  };
  const view = {
    id: 1,
    alive: true,
    host: { module, text: (value) => value, watchdog: { inputSent() {} } },
    keys: { run: (input) => input.page(), sent() {} },
    userInput() {},
    moveSelection: (start, end) => calls.push([start, end]),
  };
  const ime = new FakeTextArea();
  const document = new EventTarget();
  globalThis.document = Object.assign(document, { createElement: () => ime, activeElement: ime });
  const field = createImeField(view, new AbortController().signal);
  field.setContext({ before, selected, after });
  return {
    calls,
    ime,
    setContext: field.setContext,
    /** Assistive technology selects text in the field. */
    select(start, end) {
      ime.setSelectionRange(start, end);
      document.dispatchEvent(new Event('selectionchange'));
    },
    /** The input method changes the field. */
    input(value) {
      ime.value = value;
      ime.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertText', data: '' }));
    },
  };
}

test('IME field: assistive technology finds the whole text of the field and its selection', (t) => {
  t.after(() => delete globalThis.document);
  const { ime, setContext } = fieldInText('Hello ', 'wide', ' World');
  assert.equal(ime.value, 'Hello wide World');
  assert.deepEqual([ime.selectionStart, ime.selectionEnd], [6, 10]);
  // The caret goes to the end of the same text
  setContext({ before: 'Hello wide World', selected: '', after: '' });
  assert.deepEqual([ime.selectionStart, ime.selectionEnd], [16, 16]);
});

test('IME field: text entered before other text reaches the page at the caret', (t) => {
  t.after(() => delete globalThis.document);
  const middle = fieldInText('Hello ', '', 'World');
  middle.input('Hello wide World');
  assert.deepEqual(middle.calls, ['+wide ']);
  middle.input('Hello wid World');
  assert.deepEqual(middle.calls.slice(1), ['Backspace', 'Backspace', '+ ']);
  const same = fieldInText('a', '', 'aa');
  same.input('aaaa');
  assert.deepEqual(same.calls, ['+a']);
});

test('IME field: a selection is replaced or deleted once', (t) => {
  t.after(() => delete globalThis.document);
  const replaced = fieldInText('Hello ', 'wide', ' World');
  replaced.input('Hello big World');
  assert.deepEqual(replaced.calls, ['+big']);
  const deleted = fieldInText('Hello ', 'wide', ' World');
  deleted.input('Hello  World');
  assert.deepEqual(deleted.calls, ['Backspace']);
});

test('IME field: a selection of assistive technology moves the one of the page', (t) => {
  t.after(() => delete globalThis.document);
  const { calls, select } = fieldInText('Hello ', 'wide', ' World');
  select(6, 10);
  assert.deepEqual(calls, []);
  select(0, 5);
  select(3, 3);
  assert.deepEqual(calls, [
    [-6, -5],
    [3, -2],
  ]);
});

test('iPad: the focus that gives the keyboard new traits waits until it is open', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { navigator } = globalThis;
  let now = 5000;
  t.mock.method(performance, 'now', () => now);
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'iPad', platform: 'iPad', maxTouchPoints: 5 },
  });
  const ime = new FakeField();
  let moves = 0;
  const relay = Object.assign(new FakeField(), { focus: () => moves++, remove() {} });
  ime.focus = () => {};
  ime.after = () => {};
  globalThis.document = { createElement: () => relay, activeElement: ime };
  t.after(() => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigator });
    delete globalThis.document;
  });
  const traits = imeTraits(ime, new AbortController().signal);
  traits.opening();
  traits.set({ enterKeyHint: 'go', autocapitalize: 'none', autocorrect: false, spellcheck: false });
  t.mock.timers.tick(600);
  assert.equal(moves, 0, 'not while it opens');
  now += 700;
  t.mock.timers.tick(200);
  assert.equal(moves, 1, 'once it is open');
});
