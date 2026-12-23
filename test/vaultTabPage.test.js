// SA-531: the agent vault's editor tab (media/vaultTab.js) takes no card for a drag while the host's newer rows are not
// drawn yet. The real page script runs against a stand-in document that only keeps the HTML it is given; the drag itself is
// driven by hand. Real pointers are in the e2e scenarios vault-cards-drag-*. All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { buildTabBase, buildTabModel, DEFAULT_TAB_VIEW } = require('../out/vaultTabModel');
const D = require('../media/vaultTabDrag.js');

const EXT = path.join(__dirname, '..');
const rules = require(path.join(EXT, BUNDLED_RULES_PATH));

/** An element that takes what the page does to it. Asked for one inside it, it always has it. */
function element() {
  const inside = new Map();
  const on = {};
  return {
    on,
    innerHTML: '',
    dataset: {},
    children: [],
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    removeAttribute() {},
    addEventListener: (type, fn) => (on[type] = fn),
    querySelector: (s) => inside.get(s) ?? inside.set(s, element()).get(s),
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
    focus() {},
  };
}

/** The page, shown as a list until told otherwise. `statuses` is the vault: key -> status. */
function openPage(statuses) {
  const ids = new Map();
  const byId = (id) => ids.get(id) ?? ids.set(id, element()).get(id);
  const p = { sent: [], dragging: false, $: byId };
  const windowOn = {};
  const document = { body: element(), activeElement: null, hasFocus: () => false, getElementById: byId, querySelectorAll: () => [], addEventListener() {} };
  const window = {
    addEventListener: (type, fn) => (windowOn[type] = fn),
    SessionsVaultFilter: require('../media/vaultFilter.js'),
    SessionsVaultTabRows: require('../media/vaultTabRows.js'),
    SessionsVaultTabDrag: {
      ...D,
      install(page) {
        p.drag = page;
        return { active: () => p.dragging, cancel() {} };
      },
    },
  };
  const context = vm.createContext({
    window,
    document,
    CSS: { escape: (s) => s },
    setInterval() {},
    acquireVsCodeApi: () => ({ getState: () => undefined, setState() {}, postMessage: (msg) => p.sent.push(msg) }),
  });
  const run = (file) => vm.runInContext(fs.readFileSync(path.join(EXT, 'media', file), 'utf8'), context, { filename: file });
  run('vaultPage.js');
  run('vaultRowMenu.js');
  window.SessionsVaultRowMenu = context.SessionsVaultRowMenu;
  // Where the keyboard and the scroll position go is not what this is about.
  window.SessionsVaultPage.keepPlace = () => ({ redraw: (draw) => draw(), findMark: () => null, focusables: () => [], reveal() {}, place() {} });
  run('vaultTab.js');

  /** The host's rows, as it sends them having seen `seq` orders asked for. */
  p.state = (now, seq, { root = '/vault', edited } = {}) => {
    const items = Object.entries(now).map(([key, status]) => ({ key, project: 'AA', type: 'task', priority: 'medium', status, summary: `Summary of ${key}`, labels: [], comments: [], links: [], attachments: [] }));
    const base = buildTabBase(root, { projects: [{ key: 'AA', name: 'First', openItems: items.length, hidden: false }], items, errors: [] }, [], () => [], rules);
    p.model = buildTabModel(base, DEFAULT_TAB_VIEW);
    windowOn.message({ data: { type: 'state', seq, state: { kind: 'open', root, model: p.model }, ...(edited ? { edited } : {}) } });
  };
  /** The host's answer to the order asked for as number `seq`. */
  p.order = (seq) => {
    const { view, sections } = p.model;
    windowOn.message({ data: { type: 'order', view, sections, seq } });
  };
  p.moveEnded = (id, key, ok) => windowOn.message({ data: { type: 'moveEnded', id, key, ok } });
  /** A click on what `selector` finds, with that `dataset`. */
  p.click = (selector, dataset) => byId('app').on.click({ target: { closest: (s) => (s === selector ? { dataset } : null) } });
  /** key -> the status its card shows. */
  p.cards = () => Object.fromEntries([...byId('list').innerHTML.matchAll(/class="card [^>]*data-key="([^"]+)" data-status="([^"]+)"/g)].map((m) => [m[1], m[2]]));
  p.state(statuses, 0);
  return p;
}

/** The page, showing cards, with an order asked for that the host has not answered. */
function openWaiting(statuses) {
  const p = openPage(statuses);
  p.click('[data-sort]', { sort: 'priority' });
  assert.equal(p.sent.at(-1).type, 'arrange');
  p.click('[data-layout]', { layout: 'cards' });
  assert.deepEqual(p.cards(), statuses);
  return p;
}

/** Drops `key` on the column `to`, and returns what the page sends. */
function drop(p, key, to) {
  assert.equal(p.drag.takes(key)(to), 'drop');
  p.drag.ended(key, to);
  const { type, id, root, from } = p.sent.at(-1);
  assert.equal(type, 'move');
  return { id, root, from };
}

test('a card whose newer status is not drawn yet is not taken until it is', () => {
  const p = openWaiting({ 'AA-1': 'todo', 'AA-3': 'todo' });
  assert.ok(p.drag.takes('AA-3'), 'an order on its way alone refuses nothing: the cards show what the page has');
  // Another writer blocks AA-3 before the host has seen the order asked for, so the page does not draw it.
  p.state({ 'AA-1': 'todo', 'AA-3': 'blocked' }, 0);
  assert.deepEqual(p.cards(), { 'AA-1': 'todo', 'AA-3': 'todo' });
  assert.equal(p.drag.takes('AA-3'), null);

  p.order(1);
  assert.deepEqual(p.cards(), { 'AA-1': 'todo', 'AA-3': 'blocked' });
  assert.equal(p.drag.takes('AA-3')('blocked'), 'own');
  assert.equal(drop(p, 'AA-3', 'in_progress').from, 'blocked');
});

test('a card whose move was saved is not taken until it is drawn as saved', () => {
  const p = openWaiting({ 'AA-1': 'todo', 'AA-3': 'todo' });
  const { id } = drop(p, 'AA-3', 'in_progress');
  p.state({ 'AA-1': 'todo', 'AA-3': 'in_progress' }, 0, { edited: { key: 'AA-3', say: 'AA-3 is in progress', move: id } });
  p.moveEnded(id, 'AA-3', true);
  assert.match(p.$('list').innerHTML, /Saving…/);
  assert.equal(p.drag.takes('AA-3'), null);

  p.order(1);
  assert.doesNotMatch(p.$('list').innerHTML, /Saving…/);
  assert.equal(p.drag.takes('AA-3')('in_progress'), 'own');
  assert.equal(drop(p, 'AA-3', 'blocked').from, 'in_progress');
});

test("a card of a vault that was just replaced is not taken for the new one's", () => {
  const p = openWaiting({ 'AA-1': 'todo', 'AA-3': 'todo' });
  p.state({ 'AA-3': 'todo' }, 0, { root: '/other' });
  assert.deepEqual(p.cards(), { 'AA-1': 'todo', 'AA-3': 'todo' }, "the old vault's cards");
  assert.equal(p.drag.takes('AA-1'), null);
  assert.equal(p.drag.takes('AA-3'), null);

  p.order(1);
  assert.deepEqual(p.cards(), { 'AA-3': 'todo' });
  assert.equal(drop(p, 'AA-3', 'in_progress').root, '/other');
});

test('newer rows drawn for something the user did are taken before the order comes', () => {
  const p = openWaiting({ 'AA-1': 'todo', 'AA-3': 'todo' });
  p.state({ 'AA-1': 'todo', 'AA-3': 'blocked' }, 0);
  p.$('q').value = 'AA-3';
  p.$('q').on.input();
  assert.deepEqual(p.cards(), { 'AA-3': 'blocked' });
  assert.equal(drop(p, 'AA-3', 'in_progress').from, 'blocked');
});

test('a filter undone during a drag is drawn when the drag ends', () => {
  for (const to of [null, 'in_progress']) {
    const p = openPage({ 'AA-1': 'todo', 'AA-3': 'todo' });
    p.click('[data-layout]', { layout: 'cards' });
    const type = (text) => {
      p.$('q').value = text;
      p.$('q').on.input();
    };
    type('AA-3');
    assert.deepEqual(Object.keys(p.cards()), ['AA-3']);
    p.dragging = true;
    type('');
    assert.deepEqual(Object.keys(p.cards()), ['AA-3'], 'nothing is redrawn under the pointer');
    p.dragging = false;
    p.drag.ended('AA-3', to);
    assert.deepEqual(Object.keys(p.cards()).sort(), ['AA-1', 'AA-3']);
  }
});
