// SA-519: which items Open Agent Vault Item… lists for the typed text, their order, and the words of each row.
// out/vaultItemSearch.js on synthetic items, with "closed" as the bundled rules have it.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSearchList, searchItems, searchRows } = require('../out/vaultItemSearch');
const { BUNDLED_RULES_PATH } = require('../out/vaultHost');

const { isClosed } = require(path.join(__dirname, '..', BUNDLED_RULES_PATH));

const PROJECTS = [
  { key: 'SA', name: 'Synthetic', hidden: false },
  { key: 'OTHER', name: 'Other work', hidden: false },
  { key: 'ARC', name: 'Old work', hidden: true },
];
/** `day` of January, so a higher one changed later. */
const item = (key, summary, status, day = 1) => ({ key, project: key.split('-')[0], summary, status, updated: `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z` });
const listOf = (...items) => buildSearchList(items, PROJECTS, isClosed);
const keys = (list, text) => searchItems(list, text).map((i) => i.key);

const LIST = listOf(
  item('SA-1', 'Drag a card', 'done', 2),
  item('SA-2', 'Card keeps its place after a drag', 'todo', 3),
  item('SA-10', 'Search the vault', 'in_progress', 4),
  item('SA-11', 'Search sessions', 'disregard', 9),
  item('SA-12', 'Rank a card', 'blocked', 1),
  item('OTHER-1', 'Mentions SA-1 in passing', 'todo', 8),
  item('ARC-1', 'Drag an old card', 'todo', 9),
);

test('with nothing typed: open items, the last changed first, then closed ones', () => {
  assert.deepEqual(keys(LIST, ''), ['OTHER-1', 'SA-10', 'SA-2', 'SA-12', 'SA-11', 'SA-1']);
  assert.deepEqual(keys(LIST, '   '), keys(LIST, ''));
});

test('the item whose full key is typed is first, in any case, even when it is closed', () => {
  for (const typed of ['sa-1', 'SA-1', ' Sa-1 ']) {
    // Then the open keys that start with it by number, what only mentions it, and the closed ones.
    assert.deepEqual(keys(LIST, typed), ['SA-1', 'SA-10', 'SA-12', 'OTHER-1', 'SA-11'], typed);
  }
});

test('part of a key lists those keys by number, open ones first', () => {
  assert.deepEqual(keys(LIST, 'sa-'), ['SA-2', 'SA-10', 'SA-12', 'OTHER-1', 'SA-1', 'SA-11']);
  assert.deepEqual(keys(LIST, '12'), ['SA-12']);
});

test('every word must be in the key or the summary, in any order and any case', () => {
  assert.deepEqual(keys(LIST, 'card DRAG'), ['SA-2', 'SA-1']);
  assert.deepEqual(keys(LIST, 'sa-12 card'), ['SA-12']);
  assert.deepEqual(keys(LIST, 'card nothing'), []);
  // The end of a key and the start of its summary are not one word.
  assert.deepEqual(keys(LIST, '12rank'), []);
});

test('an item in an archived project shows for its full key only, and says so', () => {
  assert.ok(!keys(LIST, 'old card').includes('ARC-1'));
  assert.deepEqual(keys(LIST, 'arc-'), []);
  const [row, ...rest] = searchRows(LIST, 'arc-1', false);
  assert.deepEqual(rest, []);
  assert.deepEqual(row, { icon: 'circle-large-outline', label: 'ARC-1', description: 'Drag an old card', detail: 'To do · Old work · archived project', key: 'ARC-1' });
});

test("a row has the key, the summary, the status and the project's name", () => {
  assert.deepEqual(searchRows(LIST, 'sa-10', false)[0], { icon: 'play-circle', label: 'SA-10', description: 'Search the vault', detail: 'In progress · Synthetic', key: 'SA-10' });
  // A project no longer listed, a status core added later, and text VS Code would draw as an icon.
  const odd = listOf({ ...item('NEW-1', 'Show $(rocket) and $(sync~spin), not $(two words)', 'on_hold'), updated: undefined });
  assert.deepEqual(searchRows(odd, '', false)[0], {
    icon: 'circle-outline',
    label: 'NEW-1',
    description: 'Show \\$(rocket) and \\$(sync~spin), not $(two words)',
    detail: 'On hold · NEW',
    key: 'NEW-1',
  });
});

test('a list with nothing to show says why, in a row that opens nothing', () => {
  const only = (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, undefined);
    return rows[0].label;
  };
  assert.equal(only(searchRows(LIST, 'nothing like it', false)), 'No item matches "nothing like it"');
  assert.equal(only(searchRows(LIST, 'x'.repeat(200), false)), `No item matches "${'x'.repeat(60)}…"`);
  assert.equal(only(searchRows(listOf(), '', false)), 'The agent vault has no items');
  assert.equal(only(searchRows(LIST, 'sa-99', false)), 'The agent vault has no item SA-99');
  assert.equal(only(searchRows(undefined, 'sa-1', true)), 'Reading the agent vault…');
  assert.equal(only(searchRows(undefined, 'sa-1', true, 'SA-1')), 'Opening SA-1 once the agent vault has been read…');
});

test('the full key of no item comes before the longer keys it starts, so Enter opens none of them', () => {
  const list = listOf(item('SA-70', 'Longer', 'todo'), item('SA-71', 'Longer too', 'done'));
  assert.deepEqual(searchRows(list, 'sa-7', false).map((r) => r.key ?? r.label), ['The agent vault has no item SA-7', 'SA-70', 'SA-71']);
  // From an old list it may only not be there yet.
  assert.deepEqual(searchRows(list, 'sa-7', true).map((r) => r.key ?? r.label), ['Reading the agent vault…', 'SA-70', 'SA-71']);
  // Its own rows need no notice while the vault is read again.
  assert.deepEqual(searchRows(list, 'longer', true).map((r) => r.key), ['SA-70', 'SA-71']);
});
