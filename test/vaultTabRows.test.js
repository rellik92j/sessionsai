// SA-496: which rows the agent vault's editor tab draws, and what a click on a heading asks for (media/vaultTabRows.js,
// loaded by the page as is).
const test = require('node:test');
const assert = require('node:assert/strict');
const { backInPlace, cellOf, columnToggle, dropOn, foldName, isLater, isOverdue, keepReporter, NO_PARENT, nextOnBoard, nextSort, pageFrom, parentToggle, passesFilters, rankOver, rankStep, today, visibleBoard, visibleRows } = require('../media/vaultTabRows.js');

const CLOSED = new Set(['done', 'disregard']);
/** key -> row, from [key, status] pairs. */
const rowsOf = (list) => new Map(list.map(([key, status = 'todo']) => [key, { key, status, closed: CLOSED.has(status) }]));
const only = (...keys) => (r) => keys.includes(r.key);
const every = () => true;
const show = (input) => visibleRows({ passes: every, collapsed: {}, showClosed: false, ...input });

/** One section as the host sends a tree: 'A > B' would be [['A', 0], ['B', 1]]. */
const tree = (...entries) => [{ entries: entries.map(([key, depth = 0]) => ({ key, depth })) }];

test('a heading goes one way, then the other, then unsorted', () => {
  const clicks = (column, group) => {
    const seen = [];
    let sort = null;
    for (let i = 0; i < 4; i++) seen.push((sort = nextSort(sort, column, group))?.dir ?? null);
    return seen;
  };
  for (const c of ['key', 'type', 'summary', 'priority', 'due', 'assignee', 'category']) {
    assert.deepEqual(clicks(c, 'status'), ['asc', 'desc', null, 'asc'], c);
  }
  assert.deepEqual(clicks('updated', 'none'), ['desc', 'asc', null, 'desc'], 'Updated: newest first');
  assert.deepEqual(clicks('status', 'none'), ['asc', 'desc', null, 'asc']);
  assert.deepEqual(clicks('status', 'status'), ['desc', 'asc', null, 'desc'], 'the first click turns the groups round');
  assert.deepEqual(nextSort({ column: 'key', dir: 'desc' }, 'type', 'none'), { column: 'type', dir: 'asc' }, 'another column starts again');
});

// ---------- the filters and what is overdue (SA-521) ----------

const DAY = '2026-05-10';

test('today is the local day, written as the vault writes days', () => {
  assert.equal(today(new Date(2026, 0, 5, 0, 1)), '2026-01-05');
  assert.equal(today(new Date(2026, 11, 31, 23, 59)), '2026-12-31');
});

test('overdue: open and due before today', () => {
  const due = (dueDate, closed = false) => isOverdue({ dueDate, closed }, DAY);
  assert.equal(due('2026-05-09'), true);
  assert.equal(due('2025-12-31'), true);
  assert.equal(due(DAY), false, 'due today');
  assert.equal(due('2026-05-11'), false);
  assert.equal(due(undefined), false);
  assert.equal(due('2026-05-09', true), false, 'done or disregarded');
});

test('later: still to do, with a start after today', () => {
  const later = (startDate, status = 'todo') => isLater({ startDate, status }, DAY);
  assert.equal(later('2026-05-11'), true);
  assert.equal(later(DAY), false, 'starts today');
  assert.equal(later('2026-05-09'), false);
  assert.equal(later(undefined), false);
  for (const status of ['in_progress', 'in_review', 'blocked', 'done', 'disregard']) assert.equal(later('2026-05-11', status), false, status);
});

test('the filters combine, and none of them on passes everything', () => {
  const row = { type: 'bug', reporter: ' John Doe ', status: 'todo', startDate: '2026-06-01' };
  const passes = (filters) => passesFilters(row, { types: null, reporter: null, hideLater: false, day: DAY, ...filters });
  assert.equal(passes({}), true);
  assert.equal(passesFilters({ type: 'task', status: 'todo' }, { types: null, reporter: null, hideLater: true, day: DAY }), true);
  assert.equal(passes({ types: ['task', 'bug'] }), true);
  assert.equal(passes({ types: ['task'] }), false);
  assert.equal(passes({ reporter: foldName('JOHN doe') }), true, 'any case');
  assert.equal(passes({ reporter: 'john' }), false, 'the whole name');
  assert.equal(passesFilters({ type: 'bug', status: 'todo' }, { types: null, reporter: 'john doe', hideLater: false, day: DAY }), false, 'no reporter');
  assert.equal(passes({ hideLater: true }), false);
  assert.equal(passes({ types: ['bug'], reporter: 'john doe' }), true);
  assert.equal(passes({ types: ['bug'], reporter: 'someone' }), false);
});

test('a chosen reporter stays while the vault has that person, however spelled', () => {
  assert.equal(keepReporter('john doe', ['Amy', 'JOHN DOE']), 'john doe');
  assert.equal(keepReporter('john doe', ['Amy']), null);
  assert.equal(keepReporter(null, ['Amy']), null);
});

test('by status: closed groups are collapsed until opened, and a group counts what passes', () => {
  const rows = rowsOf([['A-1'], ['A-2'], ['A-3', 'done']]);
  const sections = [
    { status: 'todo', label: 'To Do', closed: false, entries: [{ key: 'A-1', depth: 0 }, { key: 'A-2', depth: 0 }] },
    { status: 'done', label: 'Done', closed: true, entries: [{ key: 'A-3', depth: 0 }] },
  ];
  const first = show({ sections, rows });
  assert.deepEqual(first.sections.map((s) => [s.status, s.open, s.count, s.rows.map((r) => r.key)]), [
    ['todo', true, 2, ['A-1', 'A-2']],
    ['done', false, 1, []],
  ]);
  assert.deepEqual([first.shown, first.total, first.closedMatches], [3, 3, 0]);

  const opened = show({ sections, rows, collapsed: { done: false, todo: true } });
  assert.deepEqual(opened.sections.map((s) => s.rows.map((r) => r.key)), [[], ['A-3']]);

  // Turned round by a sort on Status, they are still collapsed.
  assert.deepEqual(show({ sections: [...sections].reverse(), rows }).sections.map((s) => [s.status, s.open]), [['done', false], ['todo', true]]);

  const filtered = show({ sections, rows, passes: only('A-2', 'A-3') });
  assert.deepEqual(filtered.sections.map((s) => s.count), [1, 1]);
  assert.deepEqual([filtered.shown, filtered.total], [2, 3]);
});

test('in one list, closed items are left out until asked for, and counted', () => {
  const rows = rowsOf([['A-1'], ['A-2', 'done'], ['A-3', 'disregard'], ['A-4']]);
  const sections = tree(['A-2'], ['A-1'], ['A-3'], ['A-4']);
  const hidden = show({ sections, rows });
  assert.deepEqual(hidden.sections[0].rows.map((r) => r.key), ['A-1', 'A-4']);
  assert.deepEqual([hidden.shown, hidden.total, hidden.closedMatches], [2, 2, 2]);
  const shown = show({ sections, rows, showClosed: true });
  assert.deepEqual(shown.sections[0].rows.map((r) => r.key), ['A-2', 'A-1', 'A-3', 'A-4'], "in the host's order");
  assert.deepEqual([shown.shown, shown.total], [4, 4]);
  // A filter that only matches hidden ones shows none, and says how many there are.
  const filtered = show({ sections, rows, passes: only('A-3') });
  assert.deepEqual([filtered.sections[0].rows.length, filtered.shown, filtered.total, filtered.closedMatches], [0, 0, 2, 1]);
});

test('by parent: a row keeps the parents above it, dimmed and not counted', () => {
  // E-1 (done) > T-1 (todo) > S-1 (done), S-2 (todo); E-2 (todo), with nothing that shows under it; E-3 (done) > T-3 (done).
  const rows = rowsOf([['E-1', 'done'], ['T-1'], ['S-1', 'done'], ['S-2'], ['E-2'], ['T-2', 'done'], ['E-3', 'done'], ['T-3', 'done']]);
  const sections = tree(['E-1', 0], ['T-1', 1], ['S-1', 2], ['S-2', 2], ['E-2', 0], ['T-2', 1], ['E-3', 0], ['T-3', 1]);
  const open = show({ sections, rows });
  assert.deepEqual(open.sections[0].rows, [
    { key: 'E-1', depth: 0, context: true, expanded: true },
    { key: 'T-1', depth: 1, context: false, expanded: true },
    { key: 'S-2', depth: 2, context: false },
    { key: 'E-2', depth: 0, context: false },
  ]);
  assert.deepEqual([open.shown, open.total, open.closedMatches], [3, 3, 5]);

  // A filter that matches only a grandchild keeps both parents.
  const found = show({ sections, rows, passes: only('S-2') });
  assert.deepEqual(found.sections[0].rows.map((r) => [r.key, r.context]), [['E-1', true], ['T-1', true], ['S-2', false]]);
  assert.equal(found.shown, 1);
  // One matching a parent alone does not bring its children.
  assert.deepEqual(show({ sections, rows, passes: only('T-1') }).sections[0].rows.map((r) => [r.key, r.expanded]), [['E-1', true], ['T-1', undefined]]);
});

test('by parent: a collapsed row hides everything under it and says how many match', () => {
  const rows = rowsOf([['E-1'], ['T-1'], ['S-1'], ['T-2', 'done'], ['E-2']]);
  const sections = tree(['E-1', 0], ['T-1', 1], ['S-1', 2], ['T-2', 1], ['E-2', 0]);
  const shut = show({ sections, rows, collapsed: { [parentToggle('E-1')]: true } });
  assert.deepEqual(shut.sections[0].rows, [
    { key: 'E-1', depth: 0, context: false, expanded: false, inside: 2 },
    { key: 'E-2', depth: 0, context: false },
  ]);
  assert.deepEqual([shut.shown, shut.total], [4, 4], 'collapsed rows are counted');
  // A status of the same name is another key.
  assert.notEqual(parentToggle('done'), 'done');
});

/** Each box as its keys, the "No parent" one with its heading's words first: whether it is open, and its count. */
const boxesOf = (found) => found.sections.map((s) => (s.noParent ? [s.open ? 'open' : 'shut', s.count] : []).concat(s.rows.map((r) => r.key)));

test('by parent, in boxes: one for each parent in the order given, then the items with no parent, always last (SA-666)', () => {
  const rows = rowsOf([['T-1'], ['E-1'], ['S-1'], ['S-2'], ['T-2'], ['E-2'], ['T-3'], ['E-3']]);
  const sections = tree(['T-1', 0], ['E-1', 0], ['S-1', 1], ['S-2', 2], ['T-2', 0], ['E-2', 0], ['T-3', 1], ['E-3', 0]);
  const found = show({ sections, rows, byParent: true });
  assert.deepEqual(boxesOf(found), [['E-1', 'S-1', 'S-2'], ['E-2', 'T-3'], ['open', 3, 'T-1', 'T-2', 'E-3']]);
  assert.deepEqual([found.shown, found.total], [8, 8]);
  // The parent that heads a box says how many are under it, at every depth. An open one inside a box does not.
  assert.deepEqual(found.sections[0].rows, [
    { key: 'E-1', depth: 0, context: false, expanded: true, inside: 2 },
    { key: 'S-1', depth: 1, context: false, expanded: true },
    { key: 'S-2', depth: 2, context: false },
  ]);
  // Another order, as a sort gives: the boxes and the rows in them follow it, and "No parent" is still last.
  const turned = tree(['E-3', 0], ['E-2', 0], ['T-3', 1], ['T-2', 0], ['E-1', 0], ['S-1', 1], ['S-2', 2], ['T-1', 0]);
  assert.deepEqual(boxesOf(show({ sections: turned, rows, byParent: true })), [['E-2', 'T-3'], ['E-1', 'S-1', 'S-2'], ['open', 3, 'E-3', 'T-2', 'T-1']]);
  // Ungrouped, the same rows are one section.
  assert.equal(show({ sections, rows }).sections.length, 1);
});

test('by parent, in boxes: collapsing, and no box with nothing in it (SA-666)', () => {
  const rows = rowsOf([['E-1'], ['S-1'], ['T-1']]);
  const sections = tree(['E-1', 0], ['S-1', 1], ['T-1', 0]);
  const shut = show({ sections, rows, byParent: true, collapsed: { [NO_PARENT]: true, [parentToggle('E-1')]: true } });
  assert.deepEqual(boxesOf(shut), [['E-1'], ['shut', 1]]);
  assert.equal(shut.sections[0].rows[0].inside, 1);
  assert.equal(shut.shown, 3, 'collapsed rows are counted');
  assert.deepEqual(boxesOf(show({ sections: tree(['E-1', 0], ['S-1', 1]), rows, byParent: true })), [['E-1', 'S-1']], 'no items without a parent');
  assert.deepEqual(boxesOf(show({ sections: tree(['T-1', 0]), rows, byParent: true })), [['open', 1, 'T-1']], 'no parents');
  assert.deepEqual(show({ sections, rows, byParent: true, passes: () => false }).sections, []);
});

test('by parent, in boxes: a filter keeps a parent for its items, and one left with none under it has no box of its own (SA-666)', () => {
  const rows = rowsOf([['E-1', 'done'], ['S-1'], ['E-2'], ['S-2', 'done'], ['T-1']]);
  const sections = tree(['E-1', 0], ['S-1', 1], ['E-2', 0], ['S-2', 1], ['T-1', 0]);
  const found = show({ sections, rows, byParent: true });
  assert.deepEqual(boxesOf(found), [['E-1', 'S-1'], ['open', 2, 'E-2', 'T-1']]);
  assert.deepEqual(found.sections[0].rows[0], { key: 'E-1', depth: 0, context: true, expanded: true, inside: 1 });
  assert.deepEqual(boxesOf(show({ sections, rows, byParent: true, passes: only('S-1') })), [['E-1', 'S-1']]);
});

test('Page Down and Page Up go as many rows as fit, by their heights (SA-666)', () => {
  const tall = [46, 28, 28, 28, 46, 28];
  assert.equal(pageFrom(tall, 0, 1, 102), 2);
  assert.equal(pageFrom(tall, 0, 1, 101), 1);
  assert.equal(pageFrom(tall, 5, -1, 102), 3);
  assert.equal(pageFrom(tall, 0, 1, 10), 1, 'one row at least');
  assert.deepEqual([pageFrom(tall, 4, 1, 999), pageFrom(tall, 1, -1, 999)], [5, 0], 'to the ends');
  assert.deepEqual([pageFrom(tall, 5, 1, 999), pageFrom(tall, 0, -1, 999)], [5, 0], 'and no farther');
});

test('a key the rows do not have is skipped', () => {
  assert.deepEqual(show({ sections: tree(['A-1'], ['A-9']), rows: rowsOf([['A-1']]) }).sections[0].rows.map((r) => r.key), ['A-1']);
});

// ---------- the cards (SA-497) ----------

/** Two projects' items in three columns: A has To Do 1 to 3, In Review 4 and Done 5; B has To Do 1 and Done 2. */
const BOARD = {
  columns: [
    { status: 'todo', label: 'To Do', closed: false },
    { status: 'in_review', label: 'In Review', closed: false },
    { status: 'done', label: 'Done', closed: true },
  ],
  together: [{ project: null, cells: [['A-1', 'A-2', 'A-3', 'B-1'], ['A-4'], ['A-5', 'B-2']] }],
  byProject: [
    { project: 'A', cells: [['A-1', 'A-2', 'A-3'], ['A-4'], ['A-5']] },
    { project: 'B', cells: [['B-1'], [], ['B-2']] },
  ],
  order: ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'B-1', 'B-2'],
};
const BOARD_ROWS = rowsOf([['A-1'], ['A-2'], ['A-3'], ['A-4', 'in_review'], ['A-5', 'done'], ['B-1'], ['B-2', 'done']]);
const cards = (input = {}) => visibleBoard({ board: BOARD, lanes: false, rows: BOARD_ROWS, passes: every, collapsed: {}, filtering: false, ...input });

test('cards: a closed status\'s column starts collapsed, with its count, and opens; any column collapses', () => {
  const first = cards();
  assert.deepEqual(first.columns.map((c) => [c.status, c.open, c.count]), [['todo', true, 4], ['in_review', true, 1], ['done', false, 2]]);
  assert.deepEqual(first.lanes[0].cells.map((c) => c.keys), [['A-1', 'A-2', 'A-3', 'B-1'], ['A-4'], []]);
  assert.deepEqual([first.shown, first.total], [7, 7]);
  const next = cards({ collapsed: { [columnToggle('done')]: false, [columnToggle('todo')]: true } });
  assert.deepEqual(next.columns.map((c) => [c.open, c.count]), [[false, 4], [true, 1], [true, 2]]);
  assert.deepEqual(next.lanes[0].cells.map((c) => c.keys), [[], ['A-4'], ['A-5', 'B-2']]);
  // The list's groups are another matter.
  assert.deepEqual(cards({ collapsed: { done: false, todo: true } }), first);
});

test('cards: lanes count their own, and a filter leaves out the lanes and cards it does not match', () => {
  const all = cards({ lanes: true });
  assert.deepEqual(all.lanes.map((l) => [l.project, l.count, l.cells.map((c) => c.count)]), [['A', 5, [3, 1, 1]], ['B', 2, [1, 0, 1]]]);
  assert.deepEqual(all.columns, cards().columns, 'the headings count every lane');
  const some = cards({ lanes: true, passes: only('A-2', 'A-5'), filtering: true });
  assert.deepEqual(some.lanes.map((l) => [l.project, l.count]), [['A', 2]]);
  assert.deepEqual(some.columns.map((c) => c.count), [1, 0, 1], 'a collapsed column counts what matches');
  assert.deepEqual([some.shown, some.total], [2, 7]);
  // A key with no row, say from an order older than the rows, is left out.
  const gone = new Map(BOARD_ROWS);
  gone.delete('A-1');
  assert.deepEqual(cards({ rows: gone }).lanes[0].cells[0].keys, ['A-2', 'A-3', 'B-1']);
});

test('cards: the arrow keys go through a column and to the one beside it', () => {
  const go = (board, at, key, page = 2) => {
    const to = nextOnBoard(board, typeof at === 'string' && at.includes('-') ? { key: at } : { status: at }, key, page);
    return to && (to.key ?? to.status ?? to);
  };
  const one = cards();
  assert.equal(go(one, 'A-1', 'ArrowDown'), 'A-2');
  assert.equal(go(one, 'A-2', 'ArrowUp'), 'A-1');
  assert.equal(go(one, 'A-1', 'ArrowUp'), 'todo', 'the heading is above the first card');
  assert.deepEqual(go(one, 'todo', 'ArrowUp'), { filter: true });
  assert.equal(go(one, 'todo', 'ArrowDown'), 'A-1');
  assert.equal(go(one, 'B-1', 'ArrowDown'), undefined);
  assert.equal(go(one, 'A-3', 'ArrowRight'), 'A-4', 'a shorter column: its last card');
  assert.equal(go(one, 'A-4', 'ArrowLeft'), 'A-1');
  assert.equal(go(one, 'A-4', 'ArrowRight'), 'done', 'a collapsed column: its heading, to open it from');
  assert.equal(go(one, 'done', 'ArrowDown'), undefined);
  assert.equal(go(one, 'done', 'ArrowRight'), undefined);
  assert.equal(go(one, 'done', 'ArrowLeft'), 'in_review');
  assert.equal(go(one, 'A-1', 'ArrowLeft'), undefined);
  assert.deepEqual([go(one, 'A-2', 'Home'), go(one, 'A-2', 'End'), go(one, 'todo', 'End')], ['A-1', 'B-1', 'B-1']);
  assert.deepEqual([go(one, 'A-1', 'PageDown'), go(one, 'A-3', 'PageDown'), go(one, 'A-2', 'PageUp')], ['A-3', 'B-1', 'A-1']);
  assert.equal(go(one, 'A-9', 'ArrowDown'), undefined, 'a card no longer drawn');

  const lanes = cards({ lanes: true, collapsed: { [columnToggle('done')]: false } });
  assert.equal(go(lanes, 'A-3', 'ArrowDown'), 'B-1', 'on into the next lane');
  assert.equal(go(lanes, 'B-1', 'ArrowUp'), 'A-3');
  assert.equal(go(lanes, 'B-1', 'ArrowRight'), 'in_review', 'nothing there in this lane');
  assert.equal(go(lanes, 'A-4', 'ArrowRight'), 'A-5', 'beside it in the same lane');
  assert.equal(go(lanes, 'A-5', 'ArrowDown'), 'B-2');
});

test('dragging: only the columns the workflow allows take the card, and no other project\'s lane (SA-518)', () => {
  const { TRANSITIONS: moves } = require('../vendor/vault/rules.cjs');
  const on = (status, lane) => ['todo', 'in_progress', 'in_review', 'blocked', 'done', 'disregard'].map((to) => dropOn({ moves, card: { project: 'A', status }, status: to, lane }));
  assert.deepEqual(on('todo'), ['own', 'drop', 'none', 'drop', 'drop', 'drop']);
  assert.deepEqual(on('done'), ['drop', 'drop', 'none', 'none', 'own', 'drop']);
  assert.deepEqual(on('todo', 'A'), on('todo'), 'its own lane takes what the headings do');
  assert.deepEqual(new Set(on('todo', 'B')), new Set(['none']));
  assert.deepEqual(new Set(on('someday').slice(0, 6)), new Set(['none']), 'a status the workflow does not know');
});

test('cards: one being saved shows where it was dropped, at its own place, and stays put when that column is collapsed (SA-518)', () => {
  const saving = (list) => new Map(list);
  const cells = (b) => b.lanes.map((l) => l.cells.map((c) => c.keys));
  const one = cards({ saving: saving([['A-2', 'in_review']]) });
  assert.deepEqual(cells(one), [[['A-1', 'A-3', 'B-1'], ['A-2', 'A-4'], []]]);
  assert.deepEqual([one.columns.map((c) => c.count), one.total], [[3, 2, 2], 7], 'the counts go with it');
  const shut = cards({ saving: saving([['A-2', 'done'], ['A-3', 'in_review']]) });
  assert.deepEqual(cells(shut), [[['A-1', 'A-2', 'B-1'], ['A-3', 'A-4'], []]], 'Done is collapsed');
  const open = cards({ lanes: true, collapsed: { [columnToggle('done')]: false }, saving: saving([['B-1', 'done'], ['A-1', 'done']]) });
  assert.deepEqual(cells(open), [[['A-2', 'A-3'], ['A-4'], ['A-1', 'A-5']], [[], [], ['B-1', 'B-2']]], 'each in its own lane');
  // The write is on disk before the answer comes: the same picture. A card deleted meanwhile is nowhere.
  assert.deepEqual(cells(cards({ saving: saving([['A-4', 'in_review'], ['A-9', 'in_review']]) })), cells(cards()));
  assert.deepEqual(cells(cards({ passes: only('A-1', 'A-4'), filtering: true, saving: saving([['A-2', 'in_review']]) })), [[['A-1'], ['A-4'], []]], 'a filter still hides it');
});

// ---------- ranking a card within its column (SA-527) ----------

/** Where `move` puts a card, short: '>A-2' for after A-2, '<A-2' for before it, and the line's '_A-2' under or '^A-2' over it. */
const short = (r) => r && [r.place.after ? `>${r.place.after}` : `<${r.place.before}`, `${r.below ? '_' : '^'}${r.to}`, `${r.at}/${r.of}`].join(' ');
const PROJECT_ROWS = (keys) => new Map(keys.map((key) => [key, { key, project: key.split('-')[0], status: 'todo' }]));
const none = () => false;

test('ranking by a drag: after a card further down, before one further up, and by its own project only', () => {
  const keys = ['A-1', 'A-2', 'A-3', 'A-4', 'B-1', 'B-2', 'C-1'];
  const over = (key, to, busy = none) => short(rankOver({ keys, rows: PROJECT_ROWS(keys), key, over: to, busy }));
  assert.equal(over('A-1', 'A-3'), '>A-3 _A-3 3/4');
  assert.equal(over('A-1', 'A-2'), '>A-2 _A-2 2/4');
  assert.equal(over('A-4', 'A-2'), '<A-2 ^A-2 2/4');
  assert.equal(over('A-3', 'A-1'), '<A-1 ^A-1 1/4', 'the top');
  assert.equal(over('A-2', 'A-2'), null, 'its own place');
  // Over another project's card, the nearest of its own on the way there.
  assert.equal(over('A-1', 'B-2'), '>A-4 _A-4 4/4', 'the last of its project');
  assert.equal(over('B-2', 'A-2'), '<B-1 ^B-1 1/2');
  assert.equal(over('A-4', 'C-1'), null, 'none on the way');
  assert.equal(over('B-1', 'A-1'), null);
  assert.equal(over('C-1', 'A-1'), null);
  assert.equal(over('A-1', 'A-9'), null, 'a card not shown');
  // A card being saved is not gone by; the one on its other side is, and the line stays by the card itself.
  const busy = (...list) => (k) => list.includes(k);
  assert.equal(over('A-1', 'A-2', busy('A-2')), '<A-3 _A-2 2/4');
  assert.equal(over('A-4', 'A-3', busy('A-3')), '>A-2 ^A-3 3/4');
  assert.equal(over('A-1', 'A-4', busy('A-4')), null, 'nothing on its other side');
  assert.equal(over('A-4', 'A-1', busy('A-1')), null);
  assert.equal(over('A-1', 'A-2', busy('A-2', 'A-3')), null);
});

test('ranking by the keyboard: one place at a time among the cards of its project, to either end', () => {
  const keys = ['A-1', 'A-2', 'A-3', 'B-1', 'B-2'];
  const step = (key, way, busy = none) => short(rankStep({ keys, rows: PROJECT_ROWS(keys), key, way, busy }));
  assert.equal(step('A-1', 1), '>A-2 _A-2 2/3');
  assert.equal(step('A-2', 1), '>A-3 _A-3 3/3');
  assert.equal(step('A-3', -1), '<A-2 ^A-2 2/3');
  assert.deepEqual([step('A-3', 1), step('A-1', -1), step('B-1', -1), step('B-2', 1)], [null, null, null, null], "the ends, and another project's cards beside it");
  assert.equal(step('A-1', 1, (k) => k === 'A-2'), '<A-3 _A-2 2/3');
  // It can go by neither card yet.
  const stuck = (key, way, ...busy) => rankStep({ keys, rows: PROJECT_ROWS(keys), key, way, busy: (k) => busy.includes(k) });
  assert.deepEqual(stuck('A-1', 1, 'A-2', 'A-3'), { waitsFor: 'A-2' });
  assert.deepEqual(stuck('A-2', -1, 'A-1'), { waitsFor: 'A-1' });
  assert.equal(stuck('A-3', 1, 'A-2'), null, 'the end all the same');
});

test('ranking by the keyboard: whether a card is back in its place goes by the cards that showed at the presses', () => {
  const order = ['A-1', 'A-2', 'A-3', 'B-1'];
  const back = (place, shown, others = []) => backInPlace({ order, places: new Map([...others, ['A-1', place]]), key: 'A-1', shown: new Set(shown) });
  assert.equal(back({ before: 'A-2' }, order), true);
  assert.equal(back({ after: 'A-2' }, order), false);
  assert.equal(back({ before: 'A-3' }, ['A-1', 'A-3']), true, 'down and up past A-3, with A-2 hidden');
  assert.equal(back({ after: 'A-3' }, ['A-1', 'A-3']), false);
  assert.equal(back({ before: 'A-3' }, ['A-1', 'A-2', 'A-3']), false, 'A-2 showed at one of the presses');
  assert.equal(back({ after: 'A-3' }, order, [['A-2', { after: 'A-3' }]]), false, 'another card on its way');
});

test('cards: one ranked and not saved yet shows in its new place, in every layout and with a filter on', () => {
  const cells = (b) => b.lanes.map((l) => l.cells.map((c) => c.keys));
  const ranked = (list) => ({ saving: new Map(list.map(([key, status]) => [key, status])), places: new Map(list.map(([key, , place]) => [key, place])) });
  const todo = (input) => cells(cards(input)).map((l) => l[0]);
  assert.deepEqual(todo(ranked([['A-1', 'todo', { after: 'A-3' }]])), [['A-2', 'A-3', 'A-1', 'B-1']]);
  assert.deepEqual(todo(ranked([['A-3', 'todo', { before: 'A-1' }]])), [['A-3', 'A-1', 'A-2', 'B-1']]);
  assert.deepEqual(todo({ lanes: true, ...ranked([['A-1', 'todo', { after: 'A-2' }]]) }), [['A-2', 'A-1', 'A-3'], ['B-1']]);
  assert.deepEqual(todo({ passes: only('A-1', 'A-3'), filtering: true, ...ranked([['A-1', 'todo', { after: 'A-3' }]]) }), [['A-3', 'A-1']]);
  // Several at once, each by the card it was put next to, in the order they were moved.
  assert.deepEqual(todo(ranked([['A-1', 'todo', { after: 'A-3' }], ['A-2', 'todo', { after: 'A-3' }]])), [['A-3', 'A-2', 'A-1', 'B-1']]);
  // Its neighbour has left the column, or the vault: until the host answers, it is still in its column, once.
  const gone = new Map(BOARD_ROWS);
  gone.delete('A-2');
  assert.deepEqual(todo({ rows: gone, ...ranked([['A-1', 'todo', { after: 'A-2' }]]) }), [['A-1', 'A-3', 'B-1']]);
  assert.deepEqual(todo(ranked([['A-1', 'todo', { after: 'A-9' }]])), [['A-1', 'A-2', 'A-3', 'B-1']]);
  // Another writer has moved the card itself: it stays where it was put until the host answers.
  assert.deepEqual(cells(cards(ranked([['A-4', 'todo', { before: 'A-2' }]])))[0].slice(0, 2), [['A-1', 'A-4', 'A-2', 'A-3', 'B-1'], []]);
  assert.deepEqual(BOARD.order, ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'B-1', 'B-2'], "the host's order is left as it came");
});

test('cards: the cell a card shows in', () => {
  const lanes = cards({ lanes: true });
  assert.deepEqual(cellOf(lanes, 'A-2'), { status: 'todo', keys: ['A-1', 'A-2', 'A-3'] });
  assert.deepEqual(cellOf(cards(), 'B-1'), { status: 'todo', keys: ['A-1', 'A-2', 'A-3', 'B-1'] });
  assert.equal(cellOf(lanes, 'A-5'), undefined, 'in a collapsed column');
  assert.equal(cellOf(lanes, 'A-9'), undefined);
});
