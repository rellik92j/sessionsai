// SA-498: the right-click menu of the agent vault's rows and cards, and where the keyboard goes after an edit made from it
// (media/vaultRowMenu.js, loaded by the pages as is).
const test = require('node:test');
const assert = require('node:assert/strict');
const { besideEdited, menuPoint, opensMenuOnMac } = require('../media/vaultRowMenu.js');

test('after an edit takes its row away, the keyboard goes to the next one left, else to the one before (SA-498)', () => {
  const keys = ['A-1', 'A-2', 'A-3', 'A-4'];
  const beside = (key, ...drawn) => besideEdited(keys, key, new Set(drawn));
  assert.equal(beside('A-2', 'A-1', 'A-3', 'A-4'), 'A-3');
  assert.equal(beside('A-2', 'A-1', 'A-4'), 'A-4', 'the next one still there');
  assert.equal(beside('A-4', 'A-1', 'A-2'), 'A-2', 'the last one: the nearest before it');
  assert.equal(beside('A-1', 'A-3'), 'A-3');
  assert.equal(beside('A-2'), undefined, 'none left');
  assert.equal(besideEdited(['A-1'], 'A-9', new Set()), undefined);
});

test('Shift+F10 opens the menu from the page on a Mac only, just under the row and inside the list (SA-498)', () => {
  const key = (more = {}) => ({ key: 'F10', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false, ...more });
  assert.equal(opensMenuOnMac(key(), 'MacIntel'), true);
  for (const platform of ['Win32', 'Linux x86_64', '']) assert.equal(opensMenuOnMac(key(), platform), false, `${platform}: the browser opens it`);
  for (const other of [{ shiftKey: false }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { key: 'F9' }]) assert.equal(opensMenuOnMac(key(other), 'MacIntel'), false);

  const list = { left: 10, right: 510, top: 100, bottom: 600 };
  assert.deepEqual(menuPoint({ left: 20.4, bottom: 150.6 }, list), { clientX: 20, clientY: 151 });
  assert.deepEqual(menuPoint({ left: -300, bottom: 40 }, list), { clientX: 10, clientY: 100 }, 'a row above the list');
  assert.deepEqual(menuPoint({ left: 900, bottom: 5000 }, list), { clientX: 510, clientY: 600 }, 'a card below it and to the right');
});
