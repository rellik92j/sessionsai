// SA-456: the sessions sidebar's vault:KEY search, answered from SA-437's link index (no file reads of its own).
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseQuery, fieldsMatch, isEmptyQuery, evaluate, vaultKeys } = require('../out/query');
const { buildLinkIndex, sessionItems, sessionChip, vaultRoleOf } = require('../out/vaultSessionLinks');

const index = buildLinkIndex([
  { key: 'SYN-1', status: 'in_progress', summary: 'Synthetic one', assignee: 'ext-worker@syn-branch-one', links: [{ type: 'url', target: 'https://example.test/r/tree/syn-branch-one', label: 'branch' }] },
  { key: 'SYN-2', status: 'todo', summary: 'Synthetic two', assignee: 'ext-worker@syn-branch-two' },
  { key: 'SYN-9', status: 'in_review', summary: 'Synthetic nine' },
]);

/** A session's vault:KEY answer as the sidebar computes it: its row chip, through vaultRoleOf. */
const roleOf = (session) => vaultRoleOf(sessionChip(sessionItems(session, index), index));
const match = (q, session, text = '') => {
  const query = parseQuery(q);
  return fieldsMatch(query, {}, roleOf(session)) && evaluate(query, [text]);
};

// A worker on SYN-1's branch, an orchestrator whose run worked on SYN-2 and who commented on SYN-9, and a stranger.
const worker = { gitBranch: 'syn-branch-one', vaultWork: [] };
const orchestrator = {
  gitBranch: 'main',
  vaultWork: [
    { key: 'SYN-9', name: 'orchestrator', n: 1, at: 5 },
    { key: 'SYN-2', name: 'ext-worker@syn-branch-two', branch: 'syn-branch-two', run: 'run-a', claim: true, n: 1, at: 4 },
  ],
};
const stranger = { gitBranch: 'elsewhere' };

test('parseQuery: vault:KEY is a field filter, upper-cased, and -vault: negates it', () => {
  const q = parseQuery('vault:syn-1 login');
  assert.deepEqual(q.fields, [{ kind: 'vault', value: 'SYN-1', negate: false }]);
  assert.deepEqual(q.clauses.map((c) => c[0].text), ['login']);
  assert.deepEqual(parseQuery('-vault:SYN-1').fields, [{ kind: 'vault', value: 'SYN-1', negate: true }]);
  assert.ok(!isEmptyQuery(parseQuery('vault:SYN-1')));
  assert.deepEqual(vaultKeys(parseQuery('vault:SYN-1 -vault:SYN-2 vault:syn-1 vault:SYN-9')), ['SYN-1', 'SYN-9']);
});

test('parseQuery: vault: with no key, or not a key, is searched for as text', () => {
  for (const q of ['vault:', 'vault:SA', 'vault:sa-x', 'vault:SA-1x', '"vault:SA-1"']) {
    const p = parseQuery(q);
    assert.deepEqual(p.fields, [], q);
    assert.equal(p.clauses.length, 1, q);
  }
});

test('vault:KEY finds the sessions that worked on the item and those that only touched it, marked as such', () => {
  assert.equal(roleOf(worker)('SYN-1'), 'owned');
  assert.equal(roleOf(orchestrator)('SYN-2'), 'owned', 'its run worked on SYN-2');
  assert.equal(roleOf(orchestrator)('syn-9'), 'touched', 'any case');
  assert.equal(roleOf(orchestrator)('SYN-1'), undefined);
  assert.equal(roleOf(stranger), undefined, 'a session linked to nothing has no answer');

  assert.ok(match('vault:SYN-1', worker));
  assert.ok(!match('vault:SYN-1', orchestrator));
  assert.ok(!match('vault:SYN-1', stranger));
  assert.ok(match('vault:SYN-9', orchestrator));
  assert.ok(match('vault:SYN-2', orchestrator));
});

test('vault:KEY works alongside the other terms and filters', () => {
  assert.ok(match('vault:SYN-1 login', worker, 'fix the login'));
  assert.ok(!match('vault:SYN-1 login', worker, 'fix the logout'));
  assert.ok(match('vault:SYN-2 vault:SYN-9', orchestrator), 'both must hold');
  assert.ok(!match('vault:SYN-1 vault:SYN-9', orchestrator));
  assert.ok(match('-vault:SYN-1', orchestrator));
  assert.ok(!match('-vault:SYN-1', worker));
  // With the other field filters: all must hold.
  const q = parseQuery('vault:SYN-1 has:pr');
  assert.ok(fieldsMatch(q, { prUrl: 'https://example.test/pull/1' }, roleOf(worker)));
  assert.ok(!fieldsMatch(q, {}, roleOf(worker)));
});

test('with no vault open, vault:KEY matches nothing and -vault:KEY everything', () => {
  assert.ok(!fieldsMatch(parseQuery('vault:SYN-1'), {}));
  assert.ok(fieldsMatch(parseQuery('-vault:SYN-1'), {}));
  assert.equal(vaultRoleOf(sessionChip(sessionItems(worker, undefined), undefined)), undefined);
  // Queries without vault: are unchanged by the new argument.
  assert.ok(fieldsMatch(parseQuery('has:pr'), { prUrl: 'x' }));
});

test('the Search Sessions pick marks every vault:KEY hit, worked on or touched (SA-461)', () => {
  const { vaultMark } = require('../out/vaultSessionLinks');
  assert.equal(vaultMark(undefined), '', 'no vault: term, no mark');
  assert.equal(vaultMark([]), '');
  assert.equal(vaultMark([{ key: 'SYN-1', role: 'owned' }]), '$(tasklist) worked on SYN-1');
  assert.equal(vaultMark([{ key: 'SYN-9', role: 'touched' }]), '$(eye) touched SYN-9');
  assert.equal(
    vaultMark([{ key: 'SYN-2', role: 'owned' }, { key: 'SYN-9', role: 'touched' }, { key: 'SYN-3', role: 'touched' }]),
    '$(tasklist) worked on SYN-2 · $(eye) touched SYN-9 · $(eye) touched SYN-3',
    'one mark per item, in the order typed',
  );
});
