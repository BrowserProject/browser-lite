// The IME field of a view (createImeField) with the events an on-screen keyboard sends, recorded on
// a Moto G71 (Chrome, Gboard): the keyboard marks the word before the caret as a composition and
// plain keys (a hardware keyboard) type beside it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createImeField } from '../dist/keyboard.js';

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
    _bl_key(_view, type, key) {
      if (type === 1) page.keyups.push(key);
      if (type !== 0) return;
      page.keys.push(key);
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
  globalThis.document = { createElement: () => ime };
  const field = createImeField(view, new AbortController().signal);
  delete globalThis.document;
  field.setContext(text);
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
  field.setContext('');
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
