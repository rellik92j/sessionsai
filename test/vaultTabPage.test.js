// The agent vault's editor tab (media/vaultTab.js): it takes no card for a drag while the host's newer rows are not drawn
// yet (SA-531), and a card is ranked in its column, by a drop there or from the keyboard (SA-527). The real page script runs against a stand-in document that only keeps the HTML it is given; the drag itself is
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

/** The page, shown as a list until told otherwise. `statuses` is the vault: key -> status, or `{ status, rank }`. */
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
      // The timer that ends the presses on a card, which a test runs by hand.
      cardMoves: (page) => D.cardMoves({ ...page, later: (fn) => ((p.pause = fn), 1), stop: () => (p.pause = undefined) }),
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
    navigator: { platform: 'Win32' },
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
  p.state = (now, seq, { root = '/vault', edited, archived = [], errors = [] } = {}) => {
    const items = Object.entries(now).map(([key, is]) => ({ key, project: key.split('-')[0], type: 'task', priority: 'medium', ...(typeof is === 'string' ? { status: is } : is), summary: `Summary of ${key}`, labels: [], comments: [], links: [], attachments: [] }));
    const projects = [...new Set(items.map((i) => i.project))].map((key) => ({ key, name: `Project ${key}`, openItems: 1, hidden: archived.includes(key) }));
    const base = buildTabBase(root, { projects, items, errors }, [], () => [], rules);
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
  /** The keys of the cards in a column, in the order shown, one being saved with a `*`. */
  p.column = (status) => {
    const cell = byId('list').innerHTML.split(/<div class="cell(?: shut)?"/).slice(1).find((c) => c.includes(`data-column="${status}"`)) ?? '';
    return [...cell.matchAll(/class="card ([^"]*)"[^>]*data-key="([^"]+)"/g)].map((m) => m[2] + (/\bsaving\b/.test(m[1]) ? '*' : '')).join(' ');
  };
  /** A key pressed on a card, with Alt unless told otherwise; whether the page took it. */
  p.press = (key, arrow, more = {}) => {
    let taken = false;
    byId('list').on.keydown({ key: arrow, altKey: true, target: { closest: () => ({ dataset: { key } }) }, preventDefault: () => (taken = true), ...more });
    return taken;
  };
  p.altUp = () => windowOn.keyup({ key: 'Alt' });
  p.blur = () => windowOn.blur();
  /** The ranks the page has asked for, without the names it gave them. */
  p.ranks = () => p.sent.filter((m) => m.type === 'rank').map(({ type, id, ...m }) => m);
  p.lastId = () => p.sent.findLast((m) => m.type === 'rank').id;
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

// ---------- the item a card is under (SA-671) ----------

test('a card names its parent, whatever became of that one, and has no line for it without one', () => {
  const p = openPage({ 'AA-1': { status: 'done', type: 'epic' }, 'AA-2': { status: 'todo', parent: 'AA-1' }, 'AA-3': { status: 'todo', parent: 'AA-9' }, 'AA-4': 'todo' });
  p.click('[data-layout]', { layout: 'cards' });
  const card = (key) => p.$('list').innerHTML.split('<div class="card ').find((c) => c.includes(`data-key="${key}"`));
  const parent = (key) => {
    const [, tip, line] = /<div class="card-parent" title="([^"]*)">(.*?)<\/div>/.exec(card(key)) ?? [];
    return line && { tip, read: line.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(), icon: /codicon-([\w-]+)/.exec(line)[1] };
  };
  // Done is collapsed, so AA-1 has no card of its own.
  assert.equal(card('AA-1'), undefined);
  assert.deepEqual(parent('AA-2'), { tip: 'Parent: AA-1 Summary of AA-1 (Done)', read: 'Parent: AA-1 Summary of AA-1', icon: 'rocket' });
  assert.deepEqual(parent('AA-3'), { tip: 'Parent: AA-9, not in the vault', read: 'Parent: AA-9 not in the vault', icon: 'question' });
  assert.equal(parent('AA-4'), undefined);
  // The height goes by the class.
  assert.deepEqual(['AA-2', 'AA-3', 'AA-4'].map((k) => /^[^"]*\bhas-parent\b/.test(card(k))), [true, true, false]);
  assert.match(card('AA-4').replace(/<[^>]*>/g, ''), /Medium priority/);
  // In an archived project, and in a file that could not be read (SA-680).
  p.state({ 'AA-2': { status: 'todo', parent: 'ARC-1' }, 'AA-3': { status: 'todo', parent: 'AA-9' }, 'ARC-1': 'done' }, 0, { archived: ['ARC'], errors: ['items/AA-9.md: broken'] });
  assert.deepEqual(parent('AA-2'), { tip: 'Parent: ARC-1, in an archived project', read: 'Parent: ARC-1 in an archived project', icon: 'question' });
  assert.deepEqual(parent('AA-3'), { tip: 'Parent: AA-9, its file can&#39;t be read', read: 'Parent: AA-9 its file can&#39;t be read', icon: 'question' });
});

// ---------- ranking a card within its column (SA-527) ----------

const TODO = { 'AA-1': 'todo', 'AA-2': 'todo', 'AA-3': 'todo', 'AA-4': 'todo', 'BB-1': 'todo' };
function openCards(statuses = TODO) {
  const p = openPage(statuses);
  p.click('[data-layout]', { layout: 'cards' });
  return p;
}
const say = (p) => p.$('say').textContent;

test('Alt+Down and Alt+Up move a card at once, and what they came to is saved once when Alt is let go', () => {
  const p = openCards();
  assert.ok(p.press('AA-1', 'ArrowDown'), 'the cards do not scroll');
  assert.equal(p.column('todo'), 'AA-2 AA-1* AA-3 AA-4 BB-1');
  assert.equal(say(p), 'AA-1: 2 of 4 in To Do');
  p.press('AA-1', 'ArrowDown');
  p.press('AA-1', 'ArrowDown');
  assert.equal(say(p), 'AA-1: 4 of 4 in To Do');
  assert.ok(p.press('AA-1', 'ArrowDown'));
  assert.equal(p.column('todo'), 'AA-2 AA-3 AA-4 AA-1* BB-1', "the last of its project's");
  p.press('AA-1', 'ArrowUp');
  assert.equal(say(p), 'AA-1: 3 of 4 in To Do');
  assert.deepEqual(p.ranks(), [], 'one save, not one for each press: a page that goes before it takes them all with it');
  p.altUp();
  assert.deepEqual(p.ranks(), [{ key: 'AA-1', root: '/vault', status: 'todo', before: 'AA-4' }]);
  assert.equal(p.drag.takes('AA-1'), null, 'not picked up while it is being saved');
  p.altUp();
  p.blur();
  assert.equal(p.ranks().length, 1);
});

test('a card ranked from the keyboard is also saved after a pause, and when the page loses the keyboard', () => {
  for (const end of ['pause', 'blur']) {
    const p = openCards();
    p.press('AA-3', 'ArrowUp');
    p[end]();
    p.altUp();
    p.blur();
    assert.deepEqual(p.ranks(), [{ key: 'AA-3', root: '/vault', status: 'todo', before: 'AA-2' }], end);
  }
});

test('a card moved back to its place is not saved, also when a filter hides a card beside it', () => {
  const p = openCards();
  p.press('AA-1', 'ArrowDown');
  p.press('AA-1', 'ArrowUp');
  assert.equal(p.column('todo'), 'AA-1* AA-2 AA-3 AA-4 BB-1');
  p.altUp();
  assert.equal(p.column('todo'), 'AA-1 AA-2 AA-3 AA-4 BB-1');

  // AA-2, between the two, is not shown.
  p.state({ 'AA-1': { status: 'todo', assignee: 'agent-on' }, 'AA-2': 'todo', 'AA-3': { status: 'todo', assignee: 'agent-on' } }, 0);
  p.$('q').value = 'agent-on';
  p.$('q').on.input();
  p.press('AA-1', 'ArrowDown');
  p.press('AA-1', 'ArrowUp');
  p.altUp();
  assert.equal(p.column('todo'), 'AA-1 AA-3');
  assert.deepEqual(p.ranks(), []);
  // Moved, it goes right next to the card shown.
  p.press('AA-1', 'ArrowDown');
  p.altUp();
  assert.deepEqual(p.ranks(), [{ key: 'AA-1', root: '/vault', status: 'todo', after: 'AA-3' }]);
});

test('a vault update while Alt is down leaves the card next to the one it was put by', () => {
  const p = openCards();
  p.press('AA-1', 'ArrowDown');
  p.press('AA-1', 'ArrowDown');
  // Another program takes AA-2 out of the column, puts AA-4 first and adds an item.
  p.state({ ...TODO, 'AA-2': 'blocked', 'AA-4': { status: 'todo', rank: 1 }, 'AA-5': 'todo' }, 0);
  assert.equal(p.column('todo'), 'AA-4 AA-3 AA-1* AA-5 BB-1');
  p.press('AA-1', 'ArrowDown');
  assert.equal(say(p), 'AA-1: 4 of 4 in To Do');
  // The card itself is taken too: it stays where the user has it, and the host is told which column that is.
  p.state({ 'AA-1': 'blocked', 'AA-3': 'todo', 'AA-5': 'todo' }, 0);
  assert.equal(p.column('todo'), 'AA-3 AA-5 AA-1*');
  p.altUp();
  assert.deepEqual(p.ranks(), [{ key: 'AA-1', root: '/vault', status: 'todo', after: 'AA-5' }]);
  p.moveEnded(p.lastId(), 'AA-1', false);
  assert.deepEqual([p.column('todo'), p.column('blocked')], ['AA-3 AA-5', 'AA-1']);
  assert.equal(say(p), 'AA-1 was not moved');
});

test('presses while a card is being saved are saved after it, and dropped when it fails', () => {
  const p = openCards();
  const ranked = (order) => Object.fromEntries(order.map((key, i) => [key, { status: 'todo', rank: i + 1 }]));
  p.press('AA-1', 'ArrowDown');
  p.altUp();
  p.press('AA-1', 'ArrowDown');
  p.altUp();
  assert.equal(p.ranks().length, 1);
  assert.equal(p.column('todo'), 'AA-2 AA-3 AA-1* AA-4 BB-1');
  let id = p.lastId();
  p.state(ranked(['AA-2', 'AA-1', 'AA-3', 'AA-4']), 0, { edited: { key: 'AA-1', say: 'saved', move: id } });
  p.moveEnded(id, 'AA-1', true);
  assert.deepEqual(p.ranks().slice(1), [{ key: 'AA-1', root: '/vault', status: 'todo', after: 'AA-3' }]);
  assert.equal(p.column('todo'), 'AA-2 AA-3 AA-1* AA-4', 'it did not go back meanwhile');

  // Back to where the save under way leaves it: nothing more to save.
  p.press('AA-1', 'ArrowDown');
  p.press('AA-1', 'ArrowUp');
  p.altUp();
  id = p.lastId();
  p.state(ranked(['AA-2', 'AA-3', 'AA-1', 'AA-4']), 0, { edited: { key: 'AA-1', say: 'saved', move: id } });
  p.moveEnded(id, 'AA-1', true);
  assert.equal(p.ranks().length, 2);
  assert.equal(p.column('todo'), 'AA-2 AA-3 AA-1 AA-4');

  p.press('AA-1', 'ArrowUp');
  p.altUp();
  p.press('AA-1', 'ArrowUp');
  p.moveEnded(p.lastId(), 'AA-1', false);
  p.altUp();
  assert.equal(p.ranks().length, 3);
  assert.equal(p.column('todo'), 'AA-2 AA-3 AA-1 AA-4', 'back in its place');
});

test('a card that waits to be saved is saved before another one is moved, so both end up where they show', () => {
  const ranked = (order) => Object.fromEntries(order.map((n, i) => [`AA-${n}`, { status: 'todo', rank: i + 1 }]));
  // Each: how AA-1 is waiting, "after AA-5", when the next card moves, then that move and what shows after it.
  for (const [how, start] of [
    ['an earlier write of it runs', (p) => (p.press('AA-1', 'ArrowDown'), p.altUp(), [1, 2, 3].forEach(() => p.press('AA-1', 'ArrowDown')), p.altUp())],
    ['Alt is still down', (p) => [1, 2, 3, 4].forEach(() => p.press('AA-1', 'ArrowDown'))],
  ]) {
    for (const [what, move, todo, last] of [
      ['AA-5 dragged away', (p) => p.drag.ended('AA-5', null, p.drag.rankOver('AA-5', 'AA-7').place), '2 3 4 1* 6 7 5*', { type: 'rank', key: 'AA-5', after: 'AA-7' }],
      ['AA-5 moved from the keyboard', (p) => (p.press('AA-5', 'ArrowDown'), p.press('AA-5', 'ArrowDown'), p.altUp()), '2 3 4 1* 6 5* 7', { type: 'rank', key: 'AA-5', after: 'AA-6' }],
      ['AA-5 dragged to another column', (p) => p.drag.ended('AA-5', 'blocked', null), '2 3 4 1* 6 7', { type: 'move', key: 'AA-5', from: 'todo', to: 'blocked' }],
      ['another card dropped after AA-5 too', (p) => p.drag.ended('AA-2', null, p.drag.rankOver('AA-2', 'AA-5').place), '3 4 5 2* 1* 6 7', { type: 'rank', key: 'AA-2', after: 'AA-5' }],
    ]) {
      const p = openCards(ranked([1, 2, 3, 4, 5, 6, 7]));
      start(p);
      assert.equal(p.column('todo').replaceAll('AA-', ''), '2 3 4 5 1* 6 7');
      move(p);
      assert.equal(p.column('todo').replaceAll('AA-', ''), todo, `${what}, ${how}`);
      const [{ id, ...sent }, next] = p.sent.filter((m) => m.type === 'rank' || m.type === 'move').slice(-2);
      assert.deepEqual(sent, { type: 'rank', key: 'AA-1', root: '/vault', status: 'todo', after: 'AA-5' }, `${what}, ${how}`);
      for (const [k, v] of Object.entries(last)) assert.equal(next[k], v, `${what}, ${how}`);
    }
  }
});

test('presses are saved whatever filter is on by the time they are sent', () => {
  const ranked = (order) => Object.fromEntries(order.map((n, i) => [`AA-${n}`, { status: 'todo', rank: i + 1, ...(n === 1 ? { assignee: 'agent-on' } : {}) }]));
  for (const waits of ['for Alt', 'for a save']) {
    const p = openCards(ranked([1, 2, 3, 4]));
    const filter = (text) => {
      p.$('q').value = text;
      p.$('q').on.input();
    };
    p.press('AA-1', 'ArrowDown');
    if (waits === 'for a save') p.altUp();
    const id = p.sent.at(-1).id;
    p.press('AA-1', 'ArrowDown');
    if (waits === 'for a save') p.altUp();
    // Only the card itself shows now.
    filter('agent-on');
    assert.equal(p.column('todo'), 'AA-1*');
    if (waits === 'for a save') p.state(ranked([2, 1, 3, 4]), 0, { edited: { key: 'AA-1', say: 'saved', move: id } });
    else p.altUp();
    assert.deepEqual(p.ranks().at(-1), { key: 'AA-1', root: '/vault', status: 'todo', after: 'AA-3' }, waits);
    filter('');
    assert.equal(p.column('todo'), 'AA-2 AA-3 AA-1* AA-4');
  }
});

test('a card between two that are being saved stays put, and a screen reader hears why', () => {
  const p = openCards();
  p.drag.ended('AA-3', null, { before: 'AA-2' });
  p.drag.ended('AA-4', null, { before: 'AA-2' });
  assert.equal(p.column('todo'), 'AA-1 AA-3* AA-4* AA-2 BB-1');
  assert.ok(p.press('AA-1', 'ArrowDown'));
  assert.equal(say(p), "AA-1 can't move down yet: AA-3 is still being saved");
  p.press('AA-2', 'ArrowUp');
  assert.equal(say(p), "AA-2 can't move up yet: AA-4 is still being saved");
  p.altUp();
  assert.equal(p.ranks().length, 2);
});

test('whatever is moved while other cards are being saved, the vault ends up as the cards show it', () => {
  // The same numbers each time.
  let seed = 527;
  const random = (n) => ((seed = (seed * 48271) % 2147483647), seed % n);
  for (let run = 0; run < 40; run++) {
    // The vault: each item's status, and the order of them all. The host makes the writes asked for in turn, and answers.
    const status = new Map([...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`AA-${n}`, 'todo']), ['BB-1', 'todo'], ['BB-2', 'todo'], ['AA-9', 'blocked']]);
    let order = [...status.keys()];
    const rows = () => Object.fromEntries([...status].map(([key, s]) => [key, { status: s, rank: order.indexOf(key) + 1, ...(key.endsWith('1') || key.endsWith('4') ? { assignee: 'agent-on' } : {}) }]));
    const p = openCards(rows());
    let done = p.sent.length;
    const steps = [];
    const write = () => {
      while (p.sent[done] && !['rank', 'move'].includes(p.sent[done].type)) done++;
      const m = p.sent[done];
      if (!m) return false;
      done++;
      steps.push(`saved ${m.key}`);
      if (m.type === 'move') status.set(m.key, m.to);
      else {
        assert.deepEqual([status.get(m.key), status.get(m.after ?? m.before)], [m.status, m.status], steps.join('; '));
        order = order.filter((k) => k !== m.key);
        order.splice(m.after ? order.indexOf(m.after) + 1 : order.indexOf(m.before), 0, m.key);
      }
      p.state(rows(), 0, { edited: { key: m.key, say: 'saved', move: m.id } });
      p.moveEnded(m.id, m.key, true);
      return true;
    };
    const filter = (text) => {
      p.$('q').value = text;
      p.$('q').on.input();
    };
    for (let i = 0; i < 25; i++) {
      const shown = p.column('todo').replaceAll('*', '').split(' ').filter(Boolean);
      const key = shown[random(shown.length)];
      const what = random(10);
      if (what < 4) {
        const arrow = ['ArrowUp', 'ArrowDown'][random(2)];
        for (let n = random(3); n >= 0; n--) p.press(key, arrow);
        steps.push(`${arrow} ${key}`);
      } else if (what < 6) p.altUp();
      else if (what < 8) {
        const over = shown[random(shown.length)];
        const way = p.drag.takes(key);
        const to = random(8) ? undefined : 'blocked';
        const place = way && !to ? p.drag.rankOver(key, over)?.place : undefined;
        if (way && (to || place)) p.drag.ended(key, to ?? null, place ?? null);
        steps.push(`${key} dropped on ${to ?? over}`);
      } else if (what === 8) {
        filter(random(2) ? 'agent-on' : '');
        steps.push('filter');
      } else write();
    }
    p.altUp();
    filter('');
    const columns = () => ['todo', 'blocked'].map((s) => p.column(s).replaceAll('*', ''));
    const drawn = columns();
    while (write());
    assert.deepEqual(columns(), drawn, `run ${run}: ${steps.join('; ')}`);
    assert.doesNotMatch(p.$('list').innerHTML, /Saving…/);
  }
});

test('Alt with an arrow does nothing in the list, with another modifier, or before newer rows are drawn', () => {
  const p = openPage(TODO);
  assert.equal(p.press('AA-1', 'ArrowDown'), false);
  p.click('[data-layout]', { layout: 'cards' });
  for (const more of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }]) assert.equal(p.press('AA-1', 'ArrowDown', more), false);
  p.click('[data-sort]', { sort: 'priority' });
  p.state({ ...TODO, 'AA-1': 'blocked' }, 0);
  p.press('AA-1', 'ArrowDown');
  p.dragging = true;
  p.press('AA-2', 'ArrowDown');
  p.dragging = false;
  assert.equal(p.column('todo'), 'AA-1 AA-2 AA-3 AA-4 BB-1');
  p.altUp();
  assert.deepEqual(p.ranks(), []);
});

test('a card on its way to another column is ranked there once it is in it, but not from a collapsed one', () => {
  const p = openCards({ ...TODO, 'AA-5': 'blocked', 'AA-6': 'blocked' });
  p.drag.ended('AA-1', 'blocked', null);
  const { id } = p.sent.at(-1);
  p.press('AA-1', 'ArrowDown');
  p.altUp();
  assert.equal(p.column('blocked'), 'AA-5 AA-1* AA-6');
  assert.deepEqual(p.ranks(), []);
  p.state({ ...TODO, 'AA-1': 'blocked', 'AA-5': 'blocked', 'AA-6': 'blocked' }, 0, { edited: { key: 'AA-1', say: 'moved', move: id } });
  assert.deepEqual(p.ranks(), [{ key: 'AA-1', root: '/vault', status: 'blocked', after: 'AA-5' }]);

  // Done is collapsed: the card shows in To Do until it is saved.
  p.drag.ended('AA-2', 'done', null);
  p.press('AA-2', 'ArrowDown');
  p.altUp();
  assert.equal(p.column('todo'), 'AA-2* AA-3 AA-4 BB-1');
  assert.equal(p.ranks().length, 1);
});

test('a card dropped in its own column is ranked by the card shown there, whatever came during the drag', () => {
  const p = openCards();
  p.dragging = true;
  const { place } = p.drag.rankOver('AA-1', 'AA-3');
  assert.deepEqual(place, { after: 'AA-3' });
  // An update waits for the drop, and then the card is still by AA-3.
  p.state({ ...TODO, 'AA-3': { status: 'todo', rank: 1 } }, 0);
  assert.equal(p.column('todo'), 'AA-1 AA-2 AA-3 AA-4 BB-1');
  p.dragging = false;
  p.drag.ended('AA-1', null, place);
  assert.deepEqual(p.ranks(), [{ key: 'AA-1', root: '/vault', status: 'todo', after: 'AA-3' }]);
  assert.equal(p.column('todo'), 'AA-3 AA-1* AA-2 AA-4 BB-1');
  // Refused: back where the vault has it.
  p.moveEnded(p.lastId(), 'AA-1', false);
  assert.equal(p.column('todo'), 'AA-3 AA-1 AA-2 AA-4 BB-1');
  // Cancelled, or let go where it was.
  p.drag.ended('AA-1', null, null);
  assert.equal(p.ranks().length, 1);
});

test('the presses on a card end during a drag of another one: nothing is drawn until it ends', () => {
  const p = openCards();
  p.press('AA-1', 'ArrowDown');
  p.press('AA-1', 'ArrowUp');
  p.dragging = true;
  p.pause();
  assert.equal(p.column('todo'), 'AA-1* AA-2 AA-3 AA-4 BB-1');
  p.dragging = false;
  p.drag.ended('AA-3', null, null);
  assert.equal(p.column('todo'), 'AA-1 AA-2 AA-3 AA-4 BB-1');
  assert.deepEqual(p.ranks(), []);
});
