// SA-531: what the agent vault's editor tab (media/vaultTab.js) sends for a dragged card when the host's newer rows are not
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
  // Where the keyboard and the scroll position go is not what this is about.
  window.SessionsVaultPage.keepPlace = () => ({ redraw: (draw) => draw(), findMark: () => null, focusables: () => [], reveal() {}, place() {} });
  run('vaultTab.js');

  /** The host's rows, as it sends them having seen `seq` orders asked for. */
  p.state = (now, seq) => {
    const items = Object.entries(now).map(([key, status]) => ({ key, project: 'AA', type: 'task', priority: 'medium', status, summary: `Summary of ${key}`, labels: [], comments: [], links: [], attachments: [] }));
    const base = buildTabBase('/vault', { projects: [{ key: 'AA', name: 'First', openItems: items.length, hidden: false }], items, errors: [] }, [], () => [], rules);
    windowOn.message({ data: { type: 'state', seq, state: { kind: 'open', root: '/vault', model: buildTabModel(base, DEFAULT_TAB_VIEW) } } });
  };
  /** A click on what `selector` finds, with that `dataset`. */
  p.click = (selector, dataset) => byId('app').on.click({ target: { closest: (s) => (s === selector ? { dataset } : null) } });
  /** key -> the status its card shows. */
  p.cards = () => Object.fromEntries([...byId('list').innerHTML.matchAll(/class="card [^>]*data-key="([^"]+)" data-status="([^"]+)"/g)].map((m) => [m[1], m[2]]));
  p.state(statuses, 0);
  return p;
}

test('a card dragged while an order is on its way is sent with the status it shows, not a newer one', () => {
  const p = openPage({ 'AA-1': 'todo', 'AA-3': 'todo' });
  p.click('[data-sort]', { sort: 'priority' });
  assert.equal(p.sent.at(-1).type, 'arrange');
  p.click('[data-layout]', { layout: 'cards' });
  // Another writer blocks AA-3 before the host has seen the order asked for, so the page does not draw it.
  p.state({ 'AA-1': 'todo', 'AA-3': 'blocked' }, 0);
  assert.deepEqual(p.cards(), { 'AA-1': 'todo', 'AA-3': 'todo' });

  const way = p.drag.takes('AA-3');
  assert.equal(way('todo'), 'own', 'the column it shows in');
  assert.equal(way('in_progress'), 'drop');
  p.drag.ended('AA-3', 'in_progress');
  const { type, key, from, to } = p.sent.at(-1);
  assert.deepEqual({ type, key, from, to }, { type: 'move', key: 'AA-3', from: 'todo', to: 'in_progress' });
});

test('a card that is gone from rows not drawn yet can still be let go', () => {
  const p = openPage({ 'AA-1': 'todo', 'AA-3': 'todo' });
  p.click('[data-layout]', { layout: 'cards' });
  p.click('[data-group-by]', { groupBy: 'none' });
  p.state({ 'AA-1': 'todo' }, 0);
  assert.equal(p.drag.takes('AA-3')('in_progress'), 'drop');
  p.drag.ended('AA-3', 'in_progress');
  assert.equal(p.sent.at(-1).from, 'todo', 'the host says it is gone');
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
