// The Sessions view's page (media/sidebar.js) while a redraw of its list waits for the mouse button's release, which the
// page never hears of when it comes outside the view (SA-769). The real script runs against a stand-in document that reads
// the cards and headers out of the HTML it is given, with timers a test runs by hand. Real pointers are in the e2e
// scenarios `sidebar-redraw-keeps-click` and `sidebar-search-enter`. All sessions are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPT = path.join(__dirname, '..', 'media', 'sidebar.js');

const session = (id) => ({ id, source: 'claude', title: id, project: 'p', projectPath: 'p', hue: 0, prompts: 1, peers: 0, lastTime: 0 });
const group = (key, ...ids) => ({ key, kind: 'project', label: key, hue: 0, expanded: true, sessions: ids.map(session) });
const stateOf = (...groups) => ({
  type: 'state',
  loaded: true,
  groupBy: 'project',
  sources: [],
  sourceInfo: { claude: { label: 'Claude Code', short: 'Claude', icon: 'x', resumeTitle: 'Resume' } },
  total: groups.reduce((n, g) => n + g.sessions.length, 0),
  groups,
});

function openPage(...groups) {
  const timers = new Map();
  let lastTimer = 0;
  const sent = [];
  const document = { activeElement: null };
  const listeners = () => {
    const on = {};
    return { on, addEventListener: (type, fn) => (on[type] ??= []).push(fn), fire: (type, e = {}) => (on[type] ?? []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...e })) };
  };
  const windowOn = listeners();
  const documentOn = listeners();
  const element = (more = {}) => {
    const classes = new Set();
    const el = {
      ...listeners(),
      dataset: {},
      value: '',
      innerHTML: '',
      tabIndex: -1,
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
      setAttribute() {},
      select() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      focus() {
        document.activeElement = el;
        documentOn.fire('focusin', { target: el });
      },
      ...more,
    };
    return el;
  };

  /** The list: its headers and cards in the order drawn, new ones at each redraw. */
  let items = [];
  const list = element({
    querySelector: (s) => (s === '.card' ? (items.find((i) => i.dataset.id) ?? null) : (items.find((i) => i.selector === s) ?? null)),
    querySelectorAll: (s) => (s.startsWith('.group-header') ? items : []),
  });
  Object.defineProperty(list, 'innerHTML', {
    set(html) {
      if (items.includes(document.activeElement)) document.activeElement = document.body;
      items = [];
      let section;
      for (const [, closed, key, id] of html.matchAll(/<section class="group( collapsed)?" data-key="([^"]*)"|<div class="card[^"]*" role="listitem"[^>]* data-id="([^"]*)"/g)) {
        if (id !== undefined) {
          const card = element({ dataset: { id }, selector: `.card[data-id="${id}"]` });
          card.closest = (s) => (s.includes('.card') ? card : null);
          items.push(card);
        } else {
          section = element({ dataset: { key } });
          if (closed) section.classList.add('collapsed');
          // Closed or opened by a click, a group's cards are not read here: a test redraws the list after it.
          section.querySelector = () => ({});
          const header = element({ parentElement: section, selector: `.group[data-key="${key}"] > .group-header` });
          header.closest = (s) => (s.includes('.group-header') ? header : null);
          items.push(header);
        }
      }
    },
  });

  const ids = new Map([['list', list]]);
  const byId = (id) => ids.get(id) ?? ids.set(id, element()).get(id);
  const box = byId('q');
  Object.assign(document, { body: element(), getElementById: byId, querySelectorAll: () => [], addEventListener: documentOn.addEventListener });
  document.activeElement = document.body;
  const context = vm.createContext({
    window: { addEventListener: windowOn.addEventListener, SessionsViewKeyboard: { report() {} } },
    document,
    CSS: { escape: (s) => s },
    acquireVsCodeApi: () => ({ getState: () => undefined, setState() {}, postMessage: (m) => sent.push(m) }),
    setTimeout: (fn, ms = 0) => (timers.set(++lastTimer, { fn, ms }), lastTimer),
    clearTimeout: (id) => timers.delete(id),
    setInterval() {},
  });
  vm.runInContext(fs.readFileSync(SCRIPT, 'utf8'), context, { filename: SCRIPT });

  const page = {
    box,
    host: (data) => windowOn.fire('message', { data }),
    /** Runs the timers due within `ms`. */
    pass(ms) {
      for (const [id, t] of [...timers]) if (t.ms <= ms && timers.delete(id)) t.fn();
    },
    cards: () => items.filter((i) => i.dataset.id).map((i) => i.dataset.id),
    header: (key) => items.find((i) => i.parentElement?.dataset.key === key),
    press: () => windowOn.fire('pointerdown'),
    release: () => windowOn.fire('pointerup'),
    click: (el) => list.fire('click', { target: el }),
    key: (key) => box.fire('keydown', { key }),
    type(query) {
      box.value = query;
      box.fire('input');
    },
    answer: (query, ...found) => page.host({ type: 'searchResults', query, ids: found }),
    /** Types a search and gets its answer. */
    search(query, ...found) {
      page.type(query);
      page.pass(60);
      page.answer(query, ...found);
    },
    opened: () => sent.filter((m) => m.type === 'run').map((m) => m.id),
    focused: () => document.activeElement?.dataset.id ?? (document.activeElement === box ? 'the box' : 'nothing'),
  };
  page.host(stateOf(...groups));
  box.focus();
  return page;
}

/** The words of one search selected by a drag that ended outside the view, so its release was never heard. */
function afterUnheardRelease() {
  const page = openPage(group('one', 'orders', 'auth'));
  page.search('orders', 'orders');
  assert.deepEqual(page.cards(), ['orders']);
  page.press();
  return page;
}

test('after a release the page did not hear, Enter opens the result of the search in the box', () => {
  const page = afterUnheardRelease();
  page.search('race', 'auth');
  assert.deepEqual(page.cards(), ['auth'], 'typing draws the list at once');
  page.key('Enter');
  assert.deepEqual(page.opened(), ['auth']);
});

test('after a release the page did not hear, ArrowDown goes to a card of the current list and stays there', () => {
  const page = afterUnheardRelease();
  page.search('race', 'auth');
  page.key('ArrowDown');
  assert.equal(page.focused(), 'auth');
  page.pass(3000);
  assert.equal(page.focused(), 'auth');
});

test('results that came while the button was down are drawn for Enter and ArrowDown', () => {
  for (const key of ['Enter', 'ArrowDown']) {
    const page = afterUnheardRelease();
    page.release();
    page.pass(0);
    page.type('race');
    page.pass(60);
    page.press();
    page.answer('race', 'auth');
    assert.deepEqual(page.cards(), ['orders'], 'the list waits for the release');
    page.key(key);
    assert.deepEqual(page.cards(), ['auth']);
    if (key === 'Enter') assert.deepEqual(page.opened(), ['auth']);
    else assert.equal(page.focused(), 'auth');
  }
});

test('a second Enter opens the result once, when the first still waited for the list', () => {
  const page = openPage(group('one', 'orders', 'auth'));
  page.type('race');
  page.key('Enter');
  page.press();
  page.answer('race', 'auth');
  page.key('Enter');
  page.pass(3000);
  assert.deepEqual(page.opened(), ['auth']);
});

test('a search from a command is drawn at once too', () => {
  const page = afterUnheardRelease();
  page.host({ type: 'setQuery', query: 'race' });
  page.answer('race', 'auth');
  assert.deepEqual(page.cards(), ['auth']);
});

test('a press just after typing keeps its card until the release', () => {
  const page = openPage(group('one', 'orders', 'auth'));
  page.type('race');
  page.press();
  const before = page.header('one');
  page.pass(60);
  page.answer('race', 'auth');
  assert.equal(page.header('one'), before, 'the list was drawn again under a pressed button');
  page.release();
  page.pass(0);
  assert.deepEqual(page.cards(), ['auth']);
});

test('Enter opens the first match in an open group, else the first in a group closed during the search', () => {
  const page = openPage(group('one', 'a', 'b'), group('two', 'c'));
  page.search('x', 'b', 'c');
  page.click(page.header('one'));
  page.key('Enter');
  assert.deepEqual(page.opened(), ['c'], 'the open group first');
  page.search('x y', 'b');
  assert.deepEqual(page.cards(), [], 'the only match is in the closed group');
  page.key('Enter');
  assert.deepEqual(page.opened(), ['c', 'b']);
  page.search('x z');
  page.key('Enter');
  assert.deepEqual(page.opened(), ['c', 'b'], 'no match, nothing to open');
});
