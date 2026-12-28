// The attributes of an element that stands for a node of a page (accessibility.ts)
import assert from 'node:assert/strict';
import test from 'node:test';
import { attributesOf } from '../dist/accessibility.js';

const attributes = (node) => Object.fromEntries(attributesOf({ id: 1, ...node }, (id) => `n${id}`));

test('role, name, states and relations become ARIA attributes', () => {
  assert.deepEqual(
    attributes({
      role: 'checkbox',
      name: 'News',
      checked: 'mixed',
      focusable: true,
      lang: 'de-CH',
    }),
    {
      role: 'checkbox',
      'aria-label': 'News',
      'aria-checked': 'mixed',
      lang: 'de-CH',
      tabindex: '0',
    },
  );
  assert.deepEqual(attributes({ role: 'heading', level: 2 }), {
    role: 'heading',
    'aria-level': '2',
  });
  assert.deepEqual(attributes({ role: 'tab', selected: false }), {
    role: 'tab',
    'aria-selected': 'false',
  });
  assert.deepEqual(attributes({ role: 'menu', activedescendant: [7] }), {
    role: 'menu',
    'aria-activedescendant': 'n7',
  });
  assert.deepEqual(attributes({ role: 'button', controls: [3, 4] })['aria-controls'], 'n3 n4');
});

test('host Tab can enter the page at a control after the reading cursor', () => {
  const tab = (role, disabled) => attributes({ role, focusable: true, disabled }).tabindex;
  assert.equal(tab('link'), '0');
  assert.equal(tab('button', true), '-1');
  assert.equal(tab('document'), '-1');
  assert.equal(attributes({ role: 'link', focusable: true, skipTab: true }).tabindex, '-1');
  assert.equal(attributes({ role: 'heading' }).tabindex, undefined);
});

test('text has no attributes, a name needs a role that takes one', () => {
  assert.deepEqual(attributes({ role: 'text' }), {});
  assert.deepEqual(attributes({ name: 'Colour' }), { role: 'group', 'aria-label': 'Colour' });
  assert.deepEqual(attributes({ role: 'paragraph', name: 'Intro' }).role, 'group');
});

test('a page cannot set anything else', () => {
  assert.deepEqual(
    attributes({
      role: 'script',
      onclick: 'alert(1)',
      style: 'color:red',
      href: 'javascript:alert(1)',
      id2: 'x',
      checked: 'yes',
      current: '"><img>',
      level: 'NaN',
      posinset: '2',
      controls: ['x" onclick="alert(1)', { toString: () => 'y' }],
      lang: 'de" onclick="alert(1)',
      expanded: 'true',
    }),
    { 'aria-expanded': 'false' },
  );
});
