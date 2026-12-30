// SA-498, SA-513: the right-click menu of the agent vault's rows and cards, and where the keyboard goes after an edit made
// from it (media/vaultRowMenu.js, loaded by both pages as is). The rows are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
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

// ---------- which row has the keyboard after an edit in the Agent Vault view (SA-513) ----------

/**
 * The view's list, drawn from `draw()`'s groups (each `{ group, keys }`, or with `shut` for a collapsed one), in the
 * page's own keepPlace. It knows only the selectors the pages use. `ready()` is the keys of the rows with a Start a
 * Worker, which is beside its row, both in a `.row-wrap`.
 */
function sidebarList(draw, ready = () => []) {
  const document = { body: {}, activeElement: null, hasFocus: () => true, addEventListener: (_type, fn) => (document.focusin = fn), getElementById: () => null };
  const window = { addEventListener() {} };
  const context = vm.createContext({ window, document, CSS: { escape: (s) => s } });
  for (const f of ['vaultPage.js', 'vaultRowMenu.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'media', f), 'utf8'), context, { filename: f });
  let els = [];
  const element = (dataset, group) => ({
    dataset,
    isConnected: true,
    getBoundingClientRect: () => ({ top: 0, bottom: 20 }),
    closest: (s) => (s === '.group' ? { dataset: { group } } : null),
    focus() {
      document.activeElement = this;
      document.focusin({ target: this });
    },
  });
  /** A row, then its Start a Worker when it has one. */
  const rowAndStart = (key, group) => {
    const row = element({ key }, group);
    const start = ready().includes(key) ? element({ start: key }, group) : null;
    const wrap = { matches: () => false, querySelector: (s) => (s === '.start-worker' ? start : row) };
    for (const el of [row, start]) if (el) el.closest = (s) => (s === '.group' ? { dataset: { group } } : s === '.row-wrap' ? wrap : s === '.start-worker' && el === start ? el : null);
    return start ? [row, start] : [row];
  };
  const matches = (el, selector) => {
    const { group, rest } = /^(?:\.group\[data-group="(?<group>[^"]+)"\] )?(?<rest>.+)$/.exec(selector).groups;
    if (group && el.closest('.group').dataset.group !== group) return false;
    const [, name, value] = /\[data-(\w+)(?:="([^"]+)")?\]$/.exec(rest) ?? [];
    if (value) return el.dataset[name] === value;
    return rest === '.group-header' ? !!el.dataset.toggle : !!el.dataset.key;
  };
  const list = {
    scrollTop: 0,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: 500 }),
    contains: (el) => els.includes(el),
    querySelectorAll: (s) => els.filter((el) => s.split(', ').some((one) => matches(el, one))),
    querySelector: (s) => list.querySelectorAll(s)[0] ?? null,
  };
  const box = element({ id: 'q' });
  const drawList = () => {
    if (els.includes(document.activeElement)) document.activeElement = null;
    els = draw().flatMap(({ group, keys, shut }) => [element({ toggle: group }, group), ...(shut ? [] : keys.flatMap((key) => rowAndStart(key, group)))]);
  };
  const place = window.SessionsVaultPage.keepPlace({ list, row: '.row[data-key]', header: '.group-header', within: '.start-worker', around: '.row-wrap', whenEmpty: () => box });
  const section = (el) => ({ inside: `.group[data-group="${el.closest('.group').dataset.group}"]`, toggle: el.closest('.group').dataset.group });
  drawList();
  return {
    focus: (group, key) => list.querySelector(`.group[data-group="${group}"] .row[data-key="${key}"]`).focus(),
    focusStart: (group, key) => list.querySelector(`.group[data-group="${group}"] .row[data-key="${key}"]`).closest('.row-wrap').querySelector('.start-worker').focus(),
    edited: (key) => context.SessionsVaultRowMenu.redrawEdited({ list, place, draw: drawList, row: '.row', key, section }),
    redraw: () => place.redraw(drawList),
    /** Where the keyboard is: 'group/key' ('group/key start' on its Start a Worker), the group of a heading, or the filter box. */
    on() {
      const el = document.activeElement;
      return el === box ? 'filter' : el && [el.closest('.group').dataset.group, el.dataset.key ?? (el.dataset.start && `${el.dataset.start} start`)].filter(Boolean).join('/');
    },
  };
}

test('in the sidebar, the keyboard stays in the section the menu was opened in, else goes to the item, else beside it (SA-513)', () => {
  const BEFORE = [{ group: 'ready', keys: ['A-1', 'A-2', 'A-3'] }, { group: 'in_progress', keys: ['A-4'] }, { group: 'todo', keys: ['A-1', 'A-2', 'A-3', 'A-5'] }, { group: 'done', keys: ['A-9'], shut: true }];
  const ready = (...keys) => ({ group: 'ready', keys });
  const progress = (...keys) => ({ group: 'in_progress', keys });
  const todo = (...keys) => ({ group: 'todo', keys });
  const done = (...keys) => ({ group: 'done', keys, shut: true });
  for (const [what, from, key, after, on] of [
    ['a new priority, from Ready', 'ready', 'A-2', [ready('A-2', 'A-1', 'A-3'), progress('A-4'), todo('A-1', 'A-2', 'A-3', 'A-5'), done('A-9')], 'ready/A-2'],
    ['a new priority, from its status group', 'todo', 'A-2', BEFORE, 'todo/A-2'],
    ['started, from Ready: the item', 'ready', 'A-2', [ready('A-1', 'A-3'), progress('A-4', 'A-2'), todo('A-1', 'A-3', 'A-5'), done('A-9')], 'in_progress/A-2'],
    ['back to do, from In Progress: its status group, not Ready', 'in_progress', 'A-4', [ready('A-1', 'A-2', 'A-3', 'A-4'), progress(), todo('A-1', 'A-2', 'A-3', 'A-4', 'A-5'), done('A-9')], 'todo/A-4'],
    ['the same with To Do collapsed: Ready', 'in_progress', 'A-4', [ready('A-1', 'A-2', 'A-3', 'A-4'), progress(), { ...todo('A-1', 'A-2', 'A-3', 'A-4', 'A-5'), shut: true }, done('A-9')], 'ready/A-4'],
    ['done, from Ready: the next one there', 'ready', 'A-2', [ready('A-1', 'A-3'), progress('A-4'), todo('A-1', 'A-3', 'A-5'), done('A-9', 'A-2')], 'ready/A-3'],
    ['done, from its status group: the next one there', 'todo', 'A-3', [ready('A-1', 'A-2'), progress('A-4'), todo('A-1', 'A-2', 'A-5'), done('A-9', 'A-3')], 'todo/A-5'],
    ['done, the last one there: the one before', 'ready', 'A-3', [ready('A-1', 'A-2'), progress('A-4'), todo('A-1', 'A-2', 'A-5'), done('A-9', 'A-3')], 'ready/A-2'],
    ['done, the only one there: the heading', 'in_progress', 'A-4', [ready('A-1', 'A-2', 'A-3'), progress(), todo('A-1', 'A-2', 'A-3', 'A-5'), done('A-9', 'A-4')], 'in_progress'],
    ['the same with a filter, which leaves the heading out: the nearest row', 'in_progress', 'A-4', [ready('A-1', 'A-2', 'A-3'), todo('A-1', 'A-2', 'A-3', 'A-5'), done('A-9', 'A-4')], 'todo/A-1'],
    ['nothing left that matches the filter', 'todo', 'A-5', [], 'filter'],
  ]) {
    let groups = BEFORE;
    const list = sidebarList(() => groups);
    list.focus(from, key);
    groups = after;
    list.edited(key);
    assert.equal(list.on(), on, what);
  }
});

test('in the sidebar, an edit of a row the keyboard has since left moves nothing, and a change on disk goes to the status group too (SA-513)', () => {
  let groups = [{ group: 'ready', keys: ['A-1', 'A-2'] }, { group: 'in_progress', keys: ['A-4'] }, { group: 'todo', keys: ['A-1', 'A-2'] }];
  const list = sidebarList(() => groups);
  list.focus('todo', 'A-1');
  groups = [{ group: 'ready', keys: ['A-1'] }, { group: 'in_progress', keys: ['A-4'] }, { group: 'todo', keys: ['A-1'] }];
  list.edited('A-2');
  assert.equal(list.on(), 'todo/A-1');
  list.focus('in_progress', 'A-4');
  groups = [{ group: 'ready', keys: ['A-1', 'A-4'] }, { group: 'in_progress', keys: [] }, { group: 'todo', keys: ['A-1', 'A-4'] }];
  list.redraw();
  assert.equal(list.on(), 'todo/A-4');
});

test('in the sidebar, a change on disk leaves the keyboard on Start a Worker while the item is ready, else on its row (SA-681)', () => {
  const BEFORE = [{ group: 'ready', keys: ['A-1', 'A-2'] }, { group: 'blocked', keys: [] }, { group: 'todo', keys: ['A-1', 'A-2', 'A-3'] }];
  const taken = [{ group: 'ready', keys: ['A-1'] }, { group: 'blocked', keys: [] }, { group: 'todo', keys: ['A-1', 'A-2', 'A-3'] }];
  const blocked = [{ group: 'ready', keys: ['A-1'] }, { group: 'blocked', keys: ['A-2'] }, { group: 'todo', keys: ['A-1', 'A-3'] }];
  for (const [what, from, after, ready, on] of [
    ['another item changed', 'ready', BEFORE, ['A-1', 'A-2'], 'ready/A-2 start'],
    ['the same, from its status group', 'todo', BEFORE, ['A-1', 'A-2'], 'todo/A-2 start'],
    ['a new place in the order', 'ready', [{ group: 'ready', keys: ['A-2', 'A-1'] }, ...BEFORE.slice(1)], ['A-1', 'A-2'], 'ready/A-2 start'],
    ['taken, from Ready', 'ready', taken, ['A-1'], 'todo/A-2'],
    ['taken, from its status group', 'todo', taken, ['A-1'], 'todo/A-2'],
    ['blocked', 'ready', blocked, ['A-1'], 'blocked/A-2'],
    ['gone: the row in its place, not that item\'s button', 'todo', [{ group: 'ready', keys: ['A-1'] }, { group: 'todo', keys: ['A-1', 'A-3'] }], ['A-1', 'A-3'], 'todo/A-3'],
  ]) {
    let groups = BEFORE;
    let withStart = ['A-1', 'A-2'];
    const list = sidebarList(() => groups, () => withStart);
    list.focusStart(from, 'A-2');
    groups = after;
    withStart = ready;
    list.redraw();
    assert.equal(list.on(), on, what);
  }
});
