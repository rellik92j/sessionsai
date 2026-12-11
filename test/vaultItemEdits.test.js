// SA-436: the checks every edit from the agent vault's item panel passes in the extension host before it reaches the
// vault. Values are synthetic; core's own refusal is captured from the bundled host.cjs on a throwaway vault.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  checkAssignee,
  checkDescription,
  checkLabel,
  checkSummary,
  coreErrorText,
  isPriority,
  knownValues,
  labelDiff,
  legalMoves,
  normalizeText,
  parseTextSave,
  unchangedSince,
} = require('../out/vaultItemEdits');

const rules = require(path.join(__dirname, '..', 'vendor', 'vault', 'rules.cjs'));

const value = (c) => (assert.equal(c.ok, true, c.reason), c.value);
const refused = (c, re) => (assert.equal(c.ok, false, `accepted ${JSON.stringify(c.value)}`), re && assert.match(c.reason, re));

test('a summary is trimmed, one line, 1 to 255 characters', () => {
  assert.equal(value(checkSummary('  A synthetic summary  ')), 'A synthetic summary');
  assert.equal(value(checkSummary('x'.repeat(255))).length, 255);
  refused(checkSummary('x'.repeat(256)), /255/);
  refused(checkSummary('   '), /empty/);
  refused(checkSummary('line one\nline two'), /one line/);
  refused(checkSummary('line one\r\nline two'), /one line/);
  refused(checkSummary('a b'), /one line/);
  refused(checkSummary(42));
  refused(checkSummary(undefined));
});

test('a description is any text up to 100,000 characters, empty included', () => {
  assert.equal(value(checkDescription('')), '');
  assert.equal(value(checkDescription('## Heading\n\n- a list')), '## Heading\n\n- a list');
  assert.equal(value(checkDescription('x'.repeat(100_000))).length, 100_000);
  refused(checkDescription('x'.repeat(100_001)), /100,000/);
  refused(checkDescription(null));
});

test('an assignee is a trimmed name, never "me"; blank or null unassigns', () => {
  assert.equal(value(checkAssignee('  ext-worker@a-branch ')), 'ext-worker@a-branch');
  assert.equal(value(checkAssignee('')), null);
  assert.equal(value(checkAssignee('   ')), null);
  assert.equal(value(checkAssignee(null)), null);
  assert.equal(value(checkAssignee('x'.repeat(120))).length, 120);
  refused(checkAssignee('x'.repeat(121)), /120/);
  refused(checkAssignee('me'), /names nobody/);
  refused(checkAssignee(' ME '), /names nobody/);
  refused(checkAssignee('a\nb'), /one line/);
  refused(checkAssignee(7));
});

test('a label is trimmed, one line, 1 to 60 characters, with no comma', () => {
  assert.equal(value(checkLabel(' needs-user ')), 'needs-user');
  assert.equal(value(checkLabel('two words')), 'two words');
  assert.equal(value(checkLabel('x'.repeat(60))).length, 60);
  refused(checkLabel('x'.repeat(61)), /60/);
  refused(checkLabel(''), /empty/);
  refused(checkLabel('a,b'), /comma/);
  refused(checkLabel('a\nb'), /one line/);
  refused(checkLabel(['a']));
});

test('labelDiff: what to add and remove, each once', () => {
  assert.deepEqual(labelDiff(['a', 'b'], ['b', 'c', 'c']), { add: ['c'], remove: ['a'] });
  assert.deepEqual(labelDiff([], []), { add: [], remove: [] });
  assert.deepEqual(labelDiff(['a'], ['a']), { add: [], remove: [] });
});

test('text is compared as core stores it: LF endings, no surrounding whitespace', () => {
  assert.equal(normalizeText('a\r\nb\r\n  \n'), 'a\nb');
  assert.equal(normalizeText(undefined), '');
  assert.equal(unchangedSince('## H\r\n\r\ntext  \n', '## H\n\ntext'), true);
  assert.equal(unchangedSince('one', 'two'), false);
  assert.equal(unchangedSince('', undefined), true);
});

test('parseTextSave takes a summary or description save, checks it, and never reads a key', () => {
  const s = value(parseTextSave({ type: 'saveSummary', text: ' New summary ', base: 'Old', key: 'OTHER-1' }));
  assert.deepEqual(s, { field: 'summary', text: 'New summary', base: 'Old' });
  const d = value(parseTextSave({ type: 'saveDescription', text: 'body\n', base: '' }));
  assert.deepEqual(d, { field: 'description', text: 'body\n', base: '' });
  refused(parseTextSave({ type: 'saveSummary', text: 'a\nb', base: 'x' }), /one line/);
  refused(parseTextSave({ type: 'saveSummary', text: 'ok' }), /starting text/);
  refused(parseTextSave({ type: 'saveStatus', text: 'done', base: 'todo' }), /Not a save/);
  refused(parseTextSave(null), /Not a save/);
});

test('knownValues: the vault\'s assignees and labels, each once and sorted, without "me"', () => {
  const items = [
    { assignee: 'orchestrator', labels: ['ui', 'plan-first'] },
    { assignee: 'me', labels: ['ui'] },
    { labels: [] },
    { assignee: 'ext-worker@b', labels: ['needs-user'] },
    { assignee: 'orchestrator' },
  ];
  assert.deepEqual(knownValues(items), { assignees: ['ext-worker@b', 'orchestrator'], labels: ['needs-user', 'plan-first', 'ui'] });
});

test('legalMoves is rules.cjs TRANSITIONS, and nothing for a status it does not know', () => {
  assert.deepEqual([...legalMoves(rules.TRANSITIONS, 'todo')], [...rules.TRANSITIONS.todo]);
  assert.ok(!legalMoves(rules.TRANSITIONS, 'todo').includes('in_review'), 'todo -> in_review is offered');
  assert.deepEqual([...legalMoves(rules.TRANSITIONS, 'nonsense')], []);
  assert.deepEqual([...legalMoves(rules.TRANSITIONS, 'constructor')], []);
  assert.equal(isPriority(rules.PRIORITIES, 'high'), true);
  assert.equal(isPriority(rules.PRIORITIES, 'urgent'), false);
  assert.equal(isPriority(rules.PRIORITIES, undefined), false);
});

test('coreErrorText: core\'s zod issue list as "field: message", its own sentences as they are', async () => {
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-edits-'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(dir);
    await svc.stopWatching();
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    const { key } = await svc.createItem({ project: 'DEMO', summary: 'Synthetic' });
    const zod = await svc.updateItem(key, { summary: '' }).then(() => assert.fail('core took a blank summary'), (e) => e);
    assert.match(coreErrorText(zod), /^summary: \S/);
    assert.doesNotMatch(coreErrorText(zod), /[[{]/);
    const move = await svc.transition(key, 'in_review').then(() => assert.fail('core took todo -> in_review'), (e) => e);
    assert.equal(coreErrorText(move), move.message);
    assert.match(coreErrorText(move), /Cannot move an item from todo to in_review/);
  } finally {
    await svc.stopWatching();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(coreErrorText(new Error('[not json')), '[not json');
  assert.equal(coreErrorText('plain'), 'plain');
  assert.equal(coreErrorText(new Error('[{"message":"m","path":["labels",0]}]')), 'labels.0: m');
});
