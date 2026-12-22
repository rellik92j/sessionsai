// SA-434: the Agent Vault view's project and text filters (media/vaultFilter.js, loaded by the page as is).
const test = require('node:test');
const assert = require('node:assert/strict');
const { words, matches, nextProjects, keepProjects } = require('../media/vaultFilter.js');

const row = (over = {}) => ({
  key: 'DEMO-12',
  project: 'DEMO',
  summary: 'Show the ready set in a sidebar view',
  assignee: 'ext-worker@show-ready-set',
  labels: ['plan-first', 'needs-user'],
  category: 'ui',
  ...over,
});

test('the filter text is plain words, lower-cased, no operators', () => {
  assert.deepEqual(words('  Ready   SET '), ['ready', 'set']);
  assert.deepEqual(words('-has:pr "a b"'), ['-has:pr', '"a', 'b"']);
  assert.deepEqual(words(''), []);
  assert.deepEqual(words(undefined), []);
});

test('every word must match, in the key, summary, assignee, labels or category, any case', () => {
  const r = row();
  assert.ok(matches(r, [], null), 'no filter passes everything');
  assert.ok(matches(r, words('demo-12'), null), 'key');
  assert.ok(matches(r, words('SIDEBAR'), null), 'summary, any case');
  assert.ok(matches(r, words('ext-worker'), null), 'assignee');
  assert.ok(matches(r, words('needs-user'), null), 'label');
  assert.ok(matches(r, words('ui'), null), 'category');
  assert.ok(matches(r, words('ready ext-worker plan'), null), 'words across fields');
  assert.ok(!matches(r, words('ready missing'), null), 'all words, not any');
  // A word does not match across two fields.
  assert.ok(!matches(row({ summary: 'ab', assignee: 'cd', labels: [], category: undefined }), words('bc'), null));
  // Missing fields are fine.
  assert.ok(matches(row({ assignee: undefined, labels: undefined, category: undefined }), words('demo'), null));
});

test('the project filter combines with the text', () => {
  const r = row();
  assert.ok(matches(r, [], ['DEMO']));
  assert.ok(!matches(r, [], ['OTHER']));
  assert.ok(matches(r, words('sidebar'), ['OTHER', 'DEMO']));
  assert.ok(!matches(r, words('nothing'), ['DEMO']));
});

test('the project chips toggle as the source chips do', () => {
  const all = ['A', 'B', 'C'];
  assert.deepEqual(nextProjects(null, all, 'B'), ['B'], 'from every project, one');
  assert.deepEqual(nextProjects(['B'], all, 'A'), ['B', 'A'], 'another added');
  assert.equal(nextProjects(['B'], all, 'B'), null, 'the last one removed: every project');
  assert.equal(nextProjects(['A', 'B'], all, 'C'), null, 'all chosen: every project');
  assert.deepEqual(nextProjects(['A', 'B'], all, 'A'), ['B']);
});

test('chosen projects that have gone are dropped', () => {
  assert.equal(keepProjects(null, ['A']), null);
  assert.deepEqual(keepProjects(['A', 'Z'], ['A', 'B']), ['A']);
  assert.equal(keepProjects(['Z'], ['A', 'B']), null);
  assert.equal(keepProjects(['A', 'B'], ['A', 'B']), null);
});
