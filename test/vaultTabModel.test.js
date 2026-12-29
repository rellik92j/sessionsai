// SA-496: the rows of the agent vault's editor tab and their order for every grouping and sort, with the bundled core's
// own rules (vendor/vault), so the status groups and the parent order are core's. All items are synthetic. A vault of over
// 1,000 items in the tab is tested in vaultOver500.test.js, which has one open.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { buildVaultView } = require('../out/vaultItems');
const { arrange, buildBoard, buildTabBase, buildTabModel, DEFAULT_TAB_VIEW, editedWords, parseTabView, pickStart, reportersOf, TAB_COLUMNS, typesOf, withItems } = require('../out/vaultTabModel');
const { visibleRows, parentToggle } = require('../media/vaultTabRows.js');

const EXT = path.join(__dirname, '..');
const rules = require(path.join(EXT, BUNDLED_RULES_PATH));

const item = (key, more = {}) => ({
  key,
  project: key.split('-')[0],
  type: 'task',
  priority: 'medium',
  status: 'todo',
  summary: `Summary of ${key}`,
  labels: [],
  description: 'a long text',
  comments: [{ author: 'someone', at: '2026-01-01T00:00:00.000Z', body: 'a long comment' }],
  links: [],
  attachments: [],
  updated: '2026-01-01T00:00:00.000Z',
  ...more,
});
const PROJECTS = [
  { key: 'AA', name: 'First', openItems: 5, hidden: false },
  { key: 'BB', name: 'Second', openItems: 1, hidden: false },
  { key: 'ARC', name: 'Archived', openItems: 0, hidden: true },
];
const base = (items, { projects = PROJECTS, ready = [], errors = [] } = {}) =>
  buildTabBase('/vault', { projects, items, errors }, ready, (key) => (items.find((i) => i.key === key)?.dependsOn ?? []).map((k) => ({ key: k, item: items.find((i) => i.key === k) })), rules);
const keysOf = (sections) => sections.flatMap((s) => s.entries.map((e) => e.key));
const order = (items, group, column, dir) => keysOf(arrange(base(items), { group, sort: column ? { column, dir } : null }));

test('a row is the sidebar\'s row, with whether it is closed and when it was updated', () => {
  const items = [
    item('AA-1', { status: 'in_progress', assignee: 'ext-worker@a-branch', category: 'ui', labels: ['one'], dependsOn: ['AA-2', 'AA-9'], updated: '2026-02-03T04:05:06.000Z', reporter: 'user', startDate: '2026-02-01', dueDate: '2026-03-01' }),
    item('AA-2', { type: 'bug', priority: 'high' }),
    item('AA-3', { status: 'done', updated: undefined }),
    item('ARC-1'),
  ];
  const b = base(items, { ready: [items[1]], errors: ['bad.md'] });
  const model = buildTabModel(b, DEFAULT_TAB_VIEW);
  assert.deepEqual(model.rows.map((r) => r.key), ['AA-1', 'AA-2', 'AA-3'], 'an archived project\'s item is left out');
  assert.deepEqual(model.rows[0], {
    key: 'AA-1',
    project: 'AA',
    type: 'task',
    priority: 'medium',
    summary: 'Summary of AA-1',
    status: 'in_progress',
    assignee: 'ext-worker@a-branch',
    labels: ['one'],
    category: 'ui',
    waitingOn: [{ key: 'AA-2', status: 'todo' }, { key: 'AA-9' }],
    ready: false,
    closed: false,
    updated: '2026-02-03T04:05:06.000Z',
    reporter: 'user',
    startDate: '2026-02-01',
    dueDate: '2026-03-01',
  });
  assert.ok(!['reporter', 'startDate', 'dueDate'].some((f) => f in model.rows[1]));
  assert.deepEqual([model.types, model.reporters], [['task', 'bug'], ['user']]);
  assert.equal(model.rows[1].ready, true);
  assert.equal(model.rows[2].closed, true);
  assert.ok(!('updated' in model.rows[2]));
  assert.deepEqual(model.projects, [{ key: 'AA', name: 'First', open: 5 }, { key: 'BB', name: 'Second', open: 1 }]);
  assert.equal(model.errors, 1);
  assert.equal(model.statusLabels.in_review, 'In Review');
  assert.deepEqual(Object.keys(model.statusLabels).sort(), [...rules.STATUSES].sort());
  // What is kept while the tab is hidden has no texts.
  assert.ok(b.items.every((i) => i.description === '' && i.comments.length === 0));
});

test('a row says which item it is under, and whether the vault has that item (SA-671)', () => {
  const items = [item('AA-1'), item('AA-2', { parent: 'AA-1' }), item('AA-3', { parent: 'AA-9' }), item('AA-4', { parent: 'ARC-1' }), item('ARC-1')];
  const parents = (b) => b.rows.map((r) => [r.key, r.parent, r.parentMissing]);
  const b = base(items);
  assert.deepEqual(parents(b), [['AA-1', undefined, undefined], ['AA-2', 'AA-1', undefined], ['AA-3', 'AA-9', true], ['AA-4', 'ARC-1', undefined]]);
  assert.ok(!('parent' in b.rows[0]) && !('parentMissing' in b.rows[1]));
  // After an edit too.
  assert.deepEqual(parents(withItems(b, items.slice(1), [], () => [])), [['AA-2', 'AA-1', true], ['AA-3', 'AA-9', true], ['AA-4', 'ARC-1', undefined]]);
});

test("a row says that its parent's file could not be read, going by the file's name (SA-680)", () => {
  const items = ['AA-6', 'AA-7', 'AA-8', 'ARC-2', 'AA-9', 'BB-1'].map((parent, i) => item('CC-' + (i + 1), { parent }));
  items.push(item('BB-1'));
  // Core's lines, with either separator. BB-1 was read from another file, and a project's file is no item's.
  const errors = ['items\\AA-6.md: broken', 'items/AA-7.md: broken', 'items/aa-8.md: broken: items/AA-9.md: no', 'items/ARC-2.md: broken', 'items/BB-1.md: broken', 'projects/AA-9.md: broken'];
  const b = base(items, { projects: [...PROJECTS, { key: 'CC', name: 'Third', openItems: 6, hidden: false }], errors });
  const why = (x) => Object.fromEntries(x.rows.filter((r) => r.parent).map((r) => [r.parent, r.parentUnread ? 'unread' : r.parentMissing ? 'missing' : '']));
  const expected = { 'AA-6': 'unread', 'AA-7': 'unread', 'AA-8': 'unread', 'ARC-2': 'unread', 'AA-9': 'missing', 'BB-1': '' };
  assert.deepEqual(why(b), expected);
  assert.deepEqual(why(withItems(b, items, [], () => [])), expected, 'after an edit');
});

test('by status, unsorted, the groups and rows are the sidebar\'s', () => {
  const items = [item('BB-1'), item('AA-10'), item('AA-9', { rank: 5 }), item('AA-2'), item('AA-3', { status: 'done' }), item('AA-4', { status: 'blocked' }), item('ARC-1')];
  const view = buildVaultView({ projects: PROJECTS, items, errors: [] }, [], () => [], rules);
  const sections = arrange(base(items), { group: 'status', sort: null });
  assert.deepEqual(
    sections.map((s) => [s.status, s.label, s.closed, s.entries.map((e) => e.key)]),
    view.groups.map((g) => [g.status, g.label, g.closed, g.rows.map((r) => r.key)]),
  );
  assert.deepEqual(sections.find((s) => s.status === 'todo').entries.map((e) => e.key), ['AA-9', 'AA-2', 'AA-10', 'BB-1']);
});

test('every column sorts both ways', () => {
  const items = [
    item('AA-10', { type: 'bug', summary: 'beta 10', status: 'done', priority: 'low', assignee: 'zed', category: 'ui', dueDate: '2027-01-02', updated: '2026-03-01T00:00:00.000Z' }),
    item('AA-9', { type: 'epic', summary: 'Beta 9', status: 'in_progress', priority: 'highest', assignee: 'Amy', category: 'data', dueDate: '2026-02-10', updated: '2026-01-01T00:00:00.000Z' }),
    item('BB-1', { type: 'subtask', summary: 'alpha', status: 'todo', priority: 'high', assignee: 'bob', category: 'docs', dueDate: '2026-11-09', updated: '2026-02-01T00:00:00.000Z' }),
  ];
  const expected = {
    key: ['AA-9', 'AA-10', 'BB-1'],
    type: ['AA-9', 'AA-10', 'BB-1'],
    summary: ['BB-1', 'AA-9', 'AA-10'],
    status: ['AA-9', 'BB-1', 'AA-10'],
    priority: ['AA-9', 'BB-1', 'AA-10'],
    due: ['AA-9', 'BB-1', 'AA-10'],
    assignee: ['AA-9', 'BB-1', 'AA-10'],
    category: ['AA-9', 'BB-1', 'AA-10'],
    updated: ['AA-9', 'BB-1', 'AA-10'],
  };
  assert.deepEqual(Object.keys(expected).sort(), [...TAB_COLUMNS].sort());
  for (const [column, asc] of Object.entries(expected)) {
    assert.deepEqual(order(items, 'none', column, 'asc'), asc, `${column}, ascending`);
    assert.deepEqual(order(items, 'none', column, 'desc'), [...asc].reverse(), `${column}, descending`);
  }
  assert.deepEqual(order(items, 'none'), ['AA-10', 'AA-9', 'BB-1'], "unsorted: the snapshot's order");
});

test('empty values go last both ways, ties keep the unsorted order, unknown values go after known ones', () => {
  const items = [item('AA-3'), item('AA-1', { assignee: 'x' }), item('AA-2', { assignee: '' }), item('AA-4', { assignee: 'x' }), item('AA-5', { assignee: 'a' })];
  assert.deepEqual(order(items, 'none', 'assignee', 'asc'), ['AA-5', 'AA-1', 'AA-4', 'AA-3', 'AA-2']);
  assert.deepEqual(order(items, 'none', 'assignee', 'desc'), ['AA-1', 'AA-4', 'AA-5', 'AA-3', 'AA-2']);
  const dates = [item('AA-1', { updated: undefined }), item('AA-2', { updated: 'not a date' }), item('AA-3')];
  assert.deepEqual(order(dates, 'none', 'updated', 'desc'), ['AA-3', 'AA-1', 'AA-2']);
  const due = [item('AA-1'), item('AA-2', { dueDate: '2026-05-01' }), item('AA-3'), item('AA-4', { dueDate: '2026-04-30' })];
  assert.deepEqual(order(due, 'none', 'due', 'asc'), ['AA-4', 'AA-2', 'AA-1', 'AA-3']);
  assert.deepEqual(order(due, 'none', 'due', 'desc'), ['AA-2', 'AA-4', 'AA-1', 'AA-3']);
  assert.deepEqual(order([item('AA-1', { priority: 'someday' }), item('AA-2', { priority: 'lowest' })], 'none', 'priority', 'asc'), ['AA-2', 'AA-1']);
});

test('the filters offer the types and reporters the vault has (SA-521)', () => {
  assert.deepEqual(typesOf([{ type: 'subtask' }, { type: 'spike' }, { type: 'epic' }, { type: 'subtask' }], rules), ['epic', 'subtask', 'spike'], "in core's order, an unknown one last");
  assert.deepEqual(typesOf([], rules), []);
  const names = (...list) => reportersOf(list.map((reporter) => ({ reporter })));
  assert.deepEqual(names('user', 'Zed', undefined, '', '  ', 'amy'), ['amy', 'user', 'Zed']);
  assert.deepEqual(names('john doe', 'John Doe', ' John Doe '), ['John Doe'], 'the spelling used most');
  assert.deepEqual(names('Sam', 'sam'), ['sam', 'Sam'].sort((a, b) => a.localeCompare(b)).slice(0, 1), 'a tie: the first alphabetically');
  // An archived project's are not offered: its items never show.
  const model = buildTabModel(base([item('AA-1', { reporter: 'user' }), item('ARC-1', { type: 'epic', reporter: 'an-old-agent' })]), DEFAULT_TAB_VIEW);
  assert.deepEqual([model.types, model.reporters], [['task'], ['user']]);
});

test('by status, a column sorts within each group, and Status turns the groups round', () => {
  const items = [item('AA-1', { summary: 'b' }), item('AA-2', { summary: 'a' }), item('AA-3', { status: 'done', summary: 'd' }), item('AA-4', { status: 'done', summary: 'c' })];
  assert.deepEqual(order(items, 'status', 'summary', 'asc'), ['AA-2', 'AA-1', 'AA-4', 'AA-3']);
  const unsorted = arrange(base(items), { group: 'status', sort: null });
  assert.deepEqual(arrange(base(items), { group: 'status', sort: { column: 'status', dir: 'asc' } }), unsorted);
  assert.deepEqual(arrange(base(items), { group: 'status', sort: { column: 'status', dir: 'desc' } }), [...unsorted].reverse());
});

/** Epics with children and grandchildren, not in tree order. */
const FAMILY = [
  item('AA-6', { parent: 'AA-2', summary: 'f' }),
  item('AA-1', { type: 'epic', summary: 'z' }),
  item('AA-3', { parent: 'AA-1', summary: 'c' }),
  item('AA-4', { parent: 'AA-1', summary: 'b' }),
  item('AA-2', { type: 'epic', summary: 'y' }),
  item('AA-5', { parent: 'AA-3', type: 'subtask', summary: 'a' }),
  item('AA-7', { parent: 'ARC-1', summary: 'x' }),
];

test('by parent, the order is core\'s backlogOrder, collapsed parents included', () => {
  const b = base(FAMILY);
  const [section] = arrange(b, { group: 'parent', sort: null });
  assert.deepEqual(section.entries, rules.backlogOrder(FAMILY).map((r) => ({ key: r.item.key, depth: r.depth })));
  assert.deepEqual(section.entries.map((e) => [e.key, e.depth]), [['AA-1', 0], ['AA-3', 1], ['AA-5', 2], ['AA-4', 1], ['AA-2', 0], ['AA-6', 1], ['AA-7', 0]]);
  const rows = new Map(b.rows.map((r) => [r.key, r]));
  for (const shut of [['AA-1'], ['AA-3'], ['AA-2', 'AA-3']]) {
    const drawn = visibleRows({ sections: [section], rows, passes: () => true, collapsed: Object.fromEntries(shut.map((k) => [parentToggle(k), true])), showClosed: true });
    const core = rules.backlogOrder(FAMILY, new Set(shut));
    assert.deepEqual(drawn.sections[0].rows.map((r) => [r.key, r.depth, r.expanded !== undefined]), core.map((r) => [r.item.key, r.depth, r.hasChildren]), `${shut} collapsed`);
  }
});

test('by parent, siblings sort at every level and children stay under their parents', () => {
  assert.deepEqual(order(FAMILY, 'parent', 'summary', 'asc'), ['AA-7', 'AA-2', 'AA-6', 'AA-1', 'AA-4', 'AA-3', 'AA-5']);
  assert.deepEqual(order(FAMILY, 'parent', 'summary', 'desc'), ['AA-1', 'AA-3', 'AA-5', 'AA-4', 'AA-2', 'AA-6', 'AA-7']);
});

test('by parent, sorted either way, the items with no parent are in the last box (SA-666)', () => {
  const b = base([...FAMILY, item('AA-8', { type: 'epic', summary: 'm' })]);
  const rows = new Map(b.rows.map((r) => [r.key, r]));
  for (const [dir, want] of [
    ['asc', [['AA-2', 'AA-6'], ['AA-1', 'AA-4', 'AA-3', 'AA-5'], ['AA-8', 'AA-7']]],
    ['desc', [['AA-1', 'AA-3', 'AA-5', 'AA-4'], ['AA-2', 'AA-6'], ['AA-7', 'AA-8']]],
  ]) {
    const { sections } = visibleRows({ sections: arrange(b, { group: 'parent', sort: { column: 'summary', dir } }), rows, passes: () => true, collapsed: {}, showClosed: true, byParent: true });
    assert.deepEqual(sections.map((s) => s.rows.map((r) => r.key)), want, dir);
    assert.deepEqual(sections.map((s) => !!s.noParent), [false, false, true]);
  }
});

test('by parent, items whose parents form a loop come last, as roots, with what is under them', () => {
  const items = [item('AA-1', { parent: 'AA-2' }), item('AA-2', { parent: 'AA-1' }), item('AA-3', { parent: 'AA-2' }), item('AA-4', { parent: 'AA-4' }), item('AA-5')];
  assert.deepEqual(rules.backlogOrder(items).map((r) => r.item.key), ['AA-5'], 'core leaves the loops out');
  const [section] = arrange(base(items), { group: 'parent', sort: null });
  assert.deepEqual(section.entries.map((e) => [e.key, e.depth]), [['AA-5', 0], ['AA-1', 0], ['AA-2', 0], ['AA-3', 1], ['AA-4', 0]]);
});

test('the cards are core\'s board, in its columns and order, together and by project', () => {
  const items = [
    item('BB-1'), item('BB-2', { status: 'done' }), item('AA-10'), item('AA-9', { rank: 5 }), item('AA-2'),
    item('AA-3', { status: 'done' }), item('AA-4', { status: 'blocked' }), item('ARC-1'), item('ZZ-1'),
  ];
  const board = buildBoard(base(items));
  assert.deepEqual(board.columns.map((c) => c.status), rules.visibleBoardStatuses(false, 'all'));
  assert.deepEqual(board.columns.filter((c) => c.closed).map((c) => [c.status, c.label]), [['done', 'Done'], ['disregard', 'Disregard']]);
  const shown = items.filter((i) => i.project !== 'ARC');
  for (const [lanes, grouped] of [[board.together, false], [board.byProject, true]]) {
    assert.deepEqual(
      lanes.map((l) => [l.project, l.cells]),
      rules.boardLanes(shown, ['AA', 'BB'], grouped).map((l) => [l.project, l.columns.map((c) => c.items.map((i) => i.key))]),
    );
    assert.deepEqual(lanes.flatMap((l) => l.cells.flat()).sort(), shown.map((i) => i.key).sort(), 'each item is there once');
  }
  assert.deepEqual(board.together.map((l) => l.project), [null]);
  assert.deepEqual(board.together[0].cells[0], ['AA-9', 'AA-2', 'AA-10', 'BB-1', 'ZZ-1']);
  assert.deepEqual(board.byProject.map((l) => l.project), ['AA', 'BB', 'ZZ'], 'an item of a project the vault does not list still has a lane');
  // The same whatever the list's order is.
  assert.deepEqual(buildTabModel(base(items), { group: 'none', sort: { column: 'key', dir: 'desc' } }).board, board);
});

test('the page gets the order a moved card goes by, and the workflow\'s moves (SA-518)', () => {
  const items = [item('BB-1'), item('AA-10'), item('AA-9', { rank: 5, status: 'blocked' }), item('AA-2'), item('AA-3', { status: 'done', rank: 2 }), item('AA-4', { status: 'blocked' })];
  const board = buildBoard(base(items));
  assert.deepEqual(board.order, ['AA-3', 'AA-9', 'AA-2', 'AA-4', 'AA-10', 'BB-1']);
  // Each item, moved to any column, lands where core then has it.
  for (const moved of items) {
    for (const { status } of board.columns) {
      const after = buildBoard(base(items.map((i) => (i === moved ? { ...i, status } : i))));
      for (const lane of [...after.together, ...after.byProject]) {
        for (const keys of lane.cells) assert.deepEqual(keys, board.order.filter((k) => keys.includes(k)), `${moved.key} moved to ${status}`);
      }
    }
  }
  assert.deepEqual(board.moves, rules.TRANSITIONS);
});

test('an unknown grouping or sort falls back', () => {
  assert.deepEqual(parseTabView({ group: 'parent', sort: { column: 'updated', dir: 'desc', more: 1 } }), { group: 'parent', sort: { column: 'updated', dir: 'desc' } });
  for (const raw of [undefined, null, 'none', {}, { group: 'colour', sort: { column: 'rank', dir: 'asc' } }, { group: 7, sort: { column: 'key', dir: 'up' } }, { sort: { column: '__proto__', dir: 'asc' } }]) {
    assert.deepEqual(parseTabView(raw), DEFAULT_TAB_VIEW, JSON.stringify(raw));
  }
});

test('after an edit the model is what a read of the vault would give, and pickers open from it (SA-498)', () => {
  const items = [item('AA-1', { labels: ['one'] }), item('AA-2', { dependsOn: ['AA-1'] }), item('BB-1', { assignee: 'an-agent' }), item('ARC-1', { labels: ['archived'], assignee: 'an-old-agent' })];
  const projects = [{ ...PROJECTS[0], openItems: 2 }, { ...PROJECTS[1], openItems: 1 }, PROJECTS[2]];
  const before = base(items, { projects, ready: [items[0], items[2]], errors: ['bad.md'] });
  assert.deepEqual(pickStart(before, 'AA-1').known, { assignees: ['an-agent', 'an-old-agent'], labels: ['archived', 'one'] }, "an archived project's values are offered too");
  assert.equal(pickStart(before, 'AA-9'), undefined);

  const [one, ...rest] = items;
  const after = [...rest, { ...one, status: 'done', labels: ['two'] }];
  const deps = (key) => (after.find((i) => i.key === key)?.dependsOn ?? []).map((k) => ({ key: k, item: after.find((i) => i.key === k) }));
  const edited = withItems(before, after, [rest[0], rest[1]], deps);
  const read = base(after, { projects: [{ ...projects[0], openItems: 1 }, ...projects.slice(1)], ready: [rest[0], rest[1]], errors: ['bad.md'] });
  assert.deepEqual(edited, read);
  assert.equal(edited.rows.find((r) => r.key === 'AA-2').ready, true, 'what waited on it is ready');
  assert.deepEqual(pickStart(edited, 'AA-1').item.labels, ['two']);
  assert.equal(before.rows.find((r) => r.key === 'AA-1').status, 'todo', 'the old one is left as it was');
});

test('a screen reader hears what an edit made of the item (SA-498)', () => {
  const say = (op, more) => editedWords(op, item('AA-1', more));
  assert.equal(say('status', { status: 'in_progress' }), 'AA-1 is now In Progress');
  assert.equal(say('priority', { priority: 'low' }), 'AA-1 now has low priority');
  assert.equal(say('assignee', { assignee: 'an-agent' }), 'AA-1 is now assigned to an-agent');
  assert.equal(say('assignee', {}), 'AA-1 is now unassigned');
  assert.equal(say('labels', { labels: ['one'] }), 'AA-1 now has the label one');
  assert.equal(say('labels', { labels: ['one', 'two'] }), 'AA-1 now has the labels one, two');
  assert.equal(say('labels', {}), 'AA-1 now has no labels');
});
