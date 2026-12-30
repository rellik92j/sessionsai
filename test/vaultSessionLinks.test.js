// SA-437: sessions and agent vault items, both ways. The vault writes a session's log records (vaultWork.ts), the
// branch index built from the vault's items, which items a session owns or touched, and which sessions an item has.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseSession } = require('../out/sessionParser');
const { vaultToolName, branchOfName, VaultCalls, VAULT_WORK_CAP } = require('../out/vaultWork');
const {
  branchFromTarget,
  buildLinkIndex,
  sessionItems,
  sessionChip,
  itemSessions,
  itemSessionViews,
  latestHandoff,
  SessionItemsCache,
  SessionVaultLinks,
  cardVault,
} = require('../out/vaultSessionLinks');

const rules = require(path.join(__dirname, '..', 'vendor', 'vault', 'rules.cjs'));

const dir = path.join(__dirname, 'fixtures', 'claude-vault', 'C--repo');
const ID = '6c6c6c6c-1111-4222-8333-944455556666';
const RUN1 = 'b1111111111111111';
const RUN2 = 'b2222222222222222';
const RUN3 = 'b3333333333333333';

function fixtureSession() {
  const sub = path.join(dir, ID, 'subagents');
  const logs = fs.readdirSync(sub).filter((n) => n.endsWith('.jsonl')).sort().map((n) => fs.readFileSync(path.join(sub, n), 'utf8'));
  return parseSession(fs.readFileSync(path.join(dir, `${ID}.jsonl`), 'utf8'), path.join(dir, `${ID}.jsonl`), 'C--repo', ID, logs);
}

const pick = (works, run, key) => works.filter((w) => (w.run ?? '') === (run ?? '') && w.key === key);

test('the agent vault tools are told apart from any other tool, a plugin\'s server included', () => {
  assert.equal(vaultToolName('mcp__agent-vault__vault_claim'), 'claim');
  assert.equal(vaultToolName('mcp__agent-vault__vault_add_comment'), 'add_comment');
  assert.equal(vaultToolName('mcp__plugin_tools_agent-vault__vault_update_item'), 'update_item');
  assert.equal(vaultToolName('mcp__agent-vault__vault_create_item'), undefined, 'creating an item owns nothing');
  assert.equal(vaultToolName('mcp__agent-vault__vault_get_item'), undefined, 'a read is not a write');
  assert.equal(vaultToolName('mcp__todo-vault__vault_claim'), undefined, 'the personal vault is another vault');
  assert.equal(vaultToolName('mcp__agent-vault__vault_frobnicate'), undefined);
  assert.equal(vaultToolName(42), undefined);
  assert.equal(branchOfName('ext-worker@my-branch'), 'my-branch');
  assert.equal(branchOfName('orchestrator'), undefined);
  assert.equal(branchOfName('@x'), undefined);
});

test('a session\'s vault writes are read from its own thread and from each run, each under its run', () => {
  const s = fixtureSession();
  const works = s.vaultWork;
  assert.ok(Array.isArray(works));
  // The worker's claim, with its name, branch and run.
  const [claim] = pick(works, RUN1, 'SYN-1').filter((w) => w.name === 'ext-worker@syn-branch-one');
  assert.equal(claim.claim, true);
  assert.equal(claim.branch, 'syn-branch-one');
  assert.equal(claim.n, 2, 'the claim and the HANDOFF comment are two writes under one name');
  assert.equal(claim.at, Date.parse('2026-11-21T09:10:00.000Z'));
  // A status move names nobody.
  assert.ok(pick(works, RUN1, 'SYN-1').some((w) => w.name === undefined));
  // A signed comment on another item.
  assert.equal(pick(works, RUN1, 'SYN-7')[0].branch, 'syn-branch-one');
  // A signed resume with no claim: a comment and an assignee, one entry.
  const [resume] = pick(works, RUN2, 'SYN-2');
  assert.equal(resume.branch, 'syn-branch-two');
  assert.equal(resume.claim, undefined);
  assert.equal(resume.n, 2);
  // A refused claim counts for nothing.
  assert.equal(pick(works, RUN2, 'SYN-3').length, 0);
  // A bare-name write has no branch.
  assert.deepEqual(pick(works, RUN3, 'SYN-1').map((w) => [w.name, w.branch]), [['reviewer', undefined]]);
  // `keys` on a comment gives one entry per key; the session's own thread has no run.
  assert.deepEqual(pick(works, undefined, 'SYN-9').map((w) => w.name), ['orchestrator']);
  assert.deepEqual(pick(works, undefined, 'SYN-10').map((w) => w.name), ['orchestrator']);
  // An error result, an unknown tool and malformed input are skipped, not thrown.
  assert.equal(pick(works, undefined, 'SYN-11').length, 0);
  assert.ok(!works.some((w) => typeof w.key !== 'string' || !/^SYN-\d+$/.test(w.key)));
  // The rest of the session is read as before.
  assert.equal(s.gitBranch, 'main');
  assert.equal(s.promptCount, 1);
});

test('a session with no vault calls has no vaultWork, and the existing fixtures parse as before', () => {
  const sub = path.join(__dirname, 'fixtures', 'claude-subagents', 'C--repo');
  const id = '5e1f0c2a-1111-4222-8333-944455556666';
  const s = parseSession(fs.readFileSync(path.join(sub, `${id}.jsonl`), 'utf8'), 'x', 'C--repo', id, []);
  assert.equal(s.vaultWork, undefined);
  assert.equal(s.promptCount > 0, true);
});

test('the entries are capped, and a call with no result is dropped', () => {
  const calls = new VaultCalls();
  for (let i = 0; i < VAULT_WORK_CAP + 20; i++) {
    calls.call({ id: `t${i}`, name: 'mcp__agent-vault__vault_add_comment', input: { key: `CAP-${i}`, author: 'a@b' } }, i);
    calls.result({ tool_use_id: `t${i}`, content: '{}' });
  }
  calls.call({ id: 'late', name: 'mcp__agent-vault__vault_claim', input: { key: 'CAP-1', agent: 'a@b' } }, 1);
  const works = calls.done();
  assert.equal(works.length, VAULT_WORK_CAP);
  assert.ok(!works.some((w) => w.claim), 'a claim with no result counted');
});

const item = (key, more = {}) => ({ key, status: 'todo', summary: `Synthetic ${key}`, type: 'task', ...more });

test('the branch index: a branch link before an assignee before a comment author; dev and main name nothing', () => {
  assert.equal(branchFromTarget('https://github.com/o/r/tree/feature/deep-name'), 'feature/deep-name');
  assert.equal(branchFromTarget('https://github.com/o/r/tree/a%2Fb/'), 'a/b');
  assert.equal(branchFromTarget('plain-branch'), 'plain-branch');
  assert.equal(branchFromTarget('not a branch'), undefined);
  assert.equal(branchFromTarget('https://example.com/no-tree-here'), undefined);
  assert.equal(branchFromTarget('https://github.com/o/r/tree/main'), undefined);
  const index = buildLinkIndex([
    item('A-1', { links: [{ type: 'url', target: 'https://github.com/o/r/tree/one', label: 'branch' }] }),
    item('A-2', { assignee: 'ext-worker@one' }),
    item('A-3', { links: [{ type: 'url', target: 'https://github.com/o/r/tree/two', label: 'PR #3' }], comments: [{ author: 'ext-worker@two' }, { author: 'ext-worker@two' }] }),
    item('A-4', { comments: [{ author: 'ext-worker@two' }, { author: 'ext-worker@one' }] }),
    item('A-5', { assignee: 'ext-worker@dev', links: [{ type: 'url', target: 'https://github.com/o/r/tree/main', label: 'Branch' }] }),
  ]);
  assert.deepEqual(index.byBranch.get('one'), ['A-2', 'A-1'], 'a link and an assignee both own; comments add nothing');
  assert.deepEqual(index.byBranch.get('two'), ['A-3'], 'with no link or assignee, the item with the most comments');
  assert.equal(index.byBranch.get('dev'), undefined);
  assert.equal(index.byBranch.get('main'), undefined);
  assert.equal(index.items.get('A-5').summary, 'Synthetic A-5');
});

const index = buildLinkIndex([
  item('SYN-1', { status: 'in_review', links: [{ type: 'url', target: 'https://github.com/o/r/tree/syn-branch-one', label: 'branch' }] }),
  item('SYN-2', { assignee: 'ext-worker@syn-branch-two' }),
  item('SYN-3'),
  item('SYN-7', { assignee: 'ext-worker@other' }),
  item('SYN-9'),
  item('SYN-10'),
  item('SYN-20', { links: [{ type: 'url', target: 'https://github.com/o/r/tree/top-branch', label: 'branch' }] }),
]);

test('a run owns its signed branch\'s item, whatever it wrote to; other written keys are touched', () => {
  const r = sessionItems(fixtureSession(), index);
  const owned = r.owned.map((o) => [o.key, o.run, o.via, !!o.claimed]);
  assert.deepEqual(owned, [
    ['SYN-2', RUN2, 'branch', false],
    ['SYN-1', RUN1, 'branch', true],
  ]);
  // SYN-7 (a comment on another agent's item), SYN-9 and SYN-10 (the orchestrator's bare-name note): touched. SYN-1
  // is owned by a run, so the reviewer's comment does not make it touched too.
  assert.deepEqual(r.touched.map((t) => t.key).sort(), ['SYN-10', 'SYN-7', 'SYN-9']);
});

test('a lost claim falls back to the claimed key, and signed writes with no claim to the most-written key', () => {
  const lost = sessionItems({ vaultWork: [{ key: 'SYN-3', name: 'ext-worker@gone-branch', branch: 'gone-branch', claim: true, run: 'r', n: 1, at: 5 }] }, index);
  assert.deepEqual(lost.owned.map((o) => [o.key, o.via]), [['SYN-3', 'claim']]);
  const signed = sessionItems(
    {
      vaultWork: [
        { key: 'SYN-9', name: 'w@gone', branch: 'gone', n: 3, run: 'r' },
        { key: 'SYN-10', name: 'w@gone', branch: 'gone', n: 1, run: 'r' },
      ],
    },
    index,
  );
  assert.deepEqual(signed.owned.map((o) => [o.key, o.via]), [['SYN-9', 'signed']]);
  assert.deepEqual(signed.touched.map((t) => t.key), ['SYN-10']);
  // A name on a shared branch says nothing: no most-written fallback.
  const main = sessionItems({ vaultWork: [{ key: 'SYN-9', name: 'claude@main', branch: 'main', n: 4 }] }, index);
  assert.deepEqual(main.owned, []);
  assert.deepEqual(main.touched.map((t) => t.key), ['SYN-9']);
});

test('a session\'s own git branch owns its item; a run\'s never does', () => {
  const top = sessionItems({ gitBranch: 'top-branch' }, index);
  assert.deepEqual(top.owned.map((o) => [o.key, o.via, o.run]), [['SYN-20', 'gitBranch', undefined]]);
  // A run's records carry the parent's branch: only the session's own thread reads gitBranch.
  const run = sessionItems({ gitBranch: 'main', vaultWork: [{ key: 'SYN-9', name: 'orchestrator', run: 'r', n: 1 }] }, index);
  assert.deepEqual(run.owned, []);
});

test('with no vault index, nothing is linked', () => {
  assert.deepEqual(sessionItems(fixtureSession(), undefined), { owned: [], touched: [] });
  assert.equal(sessionChip({ owned: [], touched: [] }, undefined), undefined);
  assert.deepEqual(cardVault(undefined), {});
});

test('the row and header chip: the thread\'s own item with +N, "N items" for runs only, a run\'s own', () => {
  const both = sessionItems({ gitBranch: 'top-branch', vaultWork: [{ key: 'SYN-1', name: 'w@syn-branch-one', branch: 'syn-branch-one', run: 'r', n: 1, at: 9 }] }, index);
  const chip = sessionChip(both, index);
  assert.equal(chip.primary.key, 'SYN-20');
  assert.deepEqual(chip.owned.map((i) => i.key), ['SYN-20', 'SYN-1']);
  assert.deepEqual(cardVault(chip), { vault: { key: 'SYN-20', status: 'todo', summary: 'Synthetic SYN-20', more: 1 } });
  const orchestrator = sessionChip(sessionItems(fixtureSession(), index), index);
  assert.equal(orchestrator.primary, undefined);
  assert.deepEqual(cardVault(orchestrator), { vaultRuns: 2 });
  const run = sessionChip(sessionItems(fixtureSession(), index), index, RUN1);
  assert.equal(run.primary.key, 'SYN-1');
  assert.deepEqual(run.touched.map((i) => i.key), ['SYN-7']);
  // A session that only touched items: nothing on the row.
  const touchedOnly = sessionChip(sessionItems({ vaultWork: [{ key: 'SYN-9', name: 'orchestrator', n: 1 }] }, index), index);
  assert.deepEqual(cardVault(touchedOnly), {});
  assert.deepEqual(touchedOnly.touched.map((i) => i.key), ['SYN-9']);
});

test('an item\'s sessions: owned before touched, each newest first, with the row\'s tag', () => {
  const orchestrator = fixtureSession();
  const top = { key: 'claude:top', gitBranch: 'syn-branch-one', lastTime: Date.parse('2026-11-22T00:00:00Z') };
  const reviewerOnly = { key: 'claude:rev', vaultWork: [{ key: 'SYN-1', name: 'reviewer', n: 1, at: Date.parse('2026-11-23T00:00:00Z') }] };
  const cache = new SessionItemsCache();
  const rows = itemSessions('SYN-1', [orchestrator, top, reviewerOnly], (s) => cache.get(s, index));
  assert.deepEqual(
    rows.map((r) => [r.sessionKey, r.run, r.role, r.via]),
    [
      ['claude:top', undefined, 'owned', 'gitBranch'],
      [`claude:${ID}`, RUN1, 'owned', 'branch'],
      ['claude:rev', undefined, 'touched', undefined],
    ],
  );
  const find = (k) => ({ [`claude:${ID}`]: { title: 'Orchestrator', source: 'claude' }, 'claude:top': { title: 'By hand', source: 'claude' } })[k];
  const views = itemSessionViews(rows, find);
  assert.deepEqual(
    views.map((v) => [v.title, v.tag, v.role]),
    [
      ['By hand', 'on its branch', 'owned'],
      ['ext-worker run in Orchestrator', 'claimed', 'owned'],
    ],
    'a session the store no longer has is left out',
  );
});

test('the cache keeps a result while the session and the index are the same objects', () => {
  const cache = new SessionItemsCache();
  const s = fixtureSession();
  const a = cache.get(s, index);
  assert.equal(cache.get(s, index), a);
  assert.notEqual(cache.get(s, buildLinkIndex([])), a);
});

test('the latest HANDOFF is the last comment with HANDOFF alone on its first line', () => {
  const h = latestHandoff([
    { author: 'a', at: '1', body: 'HANDOFF\nState: first' },
    { author: 'b', at: '2', body: 'HANDOFF notes are not one' },
    { author: 'c', at: '3', body: '  HANDOFF  \r\nState: second' },
    { author: 'd', at: '4', body: 'A plain comment' },
  ], rules.isHandoff);
  assert.deepEqual([h.author, h.at], ['c', '3']);
  assert.equal(latestHandoff([{ body: 'HANDOFF:' }], rules.isHandoff), undefined);
  assert.equal(latestHandoff([{ author: 'e' }], rules.isHandoff), undefined, 'a comment with no body');
});

test('SessionVaultLinks holds the vault only while wanted and a folder is set, and is empty while it is not open', () => {
  let held = 0;
  let folder = '';
  let links;
  const host = {
    get links() {
      return links;
    },
    onDidChangeLinks: () => ({ dispose() {} }),
    acquire: () => {
      held++;
      return { dispose: () => held-- };
    },
    item: (key) => (key === 'SYN-1' ? { comments: [{ author: 'w@syn-branch-one', at: 'x', body: 'HANDOFF\nState: s' }] } : undefined),
    rules: () => rules,
    state: { kind: 'closed' },
  };
  const v = new SessionVaultLinks({ host, folder: () => folder, sessions: () => [] });
  v.want(true);
  assert.equal(held, 0, 'held with no folder');
  folder = 'C:/synthetic-vault';
  v.folderChanged();
  assert.equal(held, 1);
  v.want(true);
  assert.equal(held, 1, 'held twice');
  assert.equal(v.chip(fixtureSession()), undefined, 'a chip before the vault opened');
  assert.equal(v.handoff('SYN-1'), undefined);
  links = index;
  host.state = { kind: 'open', root: 'x' };
  assert.equal(v.chip(fixtureSession()).owned.length, 2);
  assert.equal(v.handoff('SYN-1').author, 'w@syn-branch-one');
  assert.equal(v.sessionsFor('SYN-1', [fixtureSession()]).length, 1);
  assert.deepEqual(v.sessionsFor('NOPE-1', [fixtureSession()]), []);
  v.want(false);
  assert.equal(held, 0);
  v.want(true);
  folder = '';
  v.folderChanged();
  assert.equal(held, 0, 'a cleared folder lets go');
});

/** A made-up session log and its forks (SA-786): a fork's log starts with its original's records, under its own id. */
const forkLogs = () => {
  let n = 0;
  const vault = (tool, input, ok = true) => {
    const id = `toolu_v${++n}`;
    const timestamp = new Date(Date.parse('2026-12-01T10:00:00.000Z') + n * 60_000).toISOString();
    return [
      { type: 'assistant', uuid: `a${n}`, timestamp, message: { id: `m${n}`, content: [{ type: 'tool_use', id, name: `mcp__agent-vault__vault_${tool}`, input }] } },
      { type: 'user', uuid: `r${n}`, timestamp, message: { content: [{ type: 'tool_result', tool_use_id: id, content: '{}', ...(ok ? {} : { is_error: true }) }] } },
    ];
  };
  const prompt = (gitBranch = 'main') => ({ type: 'user', uuid: `p${++n}`, gitBranch, timestamp: '2026-12-01T10:00:00.000Z', message: { content: 'Work' } });
  const parse = (id, sessions, ...recs) =>
    parseSession([...(sessions.length ? [{ type: 'derived-from', v: 1, sessions: sessions.map(([via, from]) => ({ type: 'claude_code_session', id: from, via })) }] : []), ...recs].map((r) => JSON.stringify({ sessionId: id, ...r })).join('\n'), `p/${id}.jsonl`, 'p', id);
  return { vault, prompt, parse };
};
/** What SessionVaultLinks says of each session: the items it owns with why, then those it touched. */
const linksOf = (all) => {
  const v = new SessionVaultLinks({ host: { links: index, state: { kind: 'open' } }, folder: () => 'x', sessions: () => (typeof all === 'function' ? all() : all) });
  const said = (s) => {
    const { owned, touched } = v.items(s);
    return [...owned.map((o) => `${o.key} ${o.claimed ? 'claimed' : o.via}`), ...touched.map((t) => `${t.key} touched`)];
  };
  return { v, said };
};

test("a fork's vault items are those it worked on itself, not the ones its original's records bring along", () => {
  const { vault, prompt, parse } = forkLogs();
  const signed = 'ext-worker@syn-branch-one';
  const work = [prompt(), ...vault('claim', { key: 'SYN-1', agent: signed }), ...vault('add_comment', { key: 'SYN-9', author: 'orchestrator', body: 'x' })];
  const a = parse('aaa', [], ...work, prompt(), ...vault('add_comment', { key: 'SYN-7', author: 'orchestrator', body: 'after the fork' }));
  const b = parse('bbb', [['fork', 'aaa']], ...work, prompt());
  const own = vault('add_comment', { key: 'SYN-1', author: signed, body: 'x' });
  const c = parse('ccc', [['fork', 'aaa'], ['fork', 'bbb']], ...work, prompt(), ...own);
  const all = [a, b, c];
  const { v, said } = linksOf(all);
  assert.deepEqual(said(a), ['SYN-1 claimed', 'SYN-7 touched', 'SYN-9 touched']);
  assert.equal(b.vaultWork.length, 2, 'its log has them');
  assert.deepEqual(said(b), []);
  assert.equal(v.chip(b), undefined, 'no tag on its card, no chip, nothing in Session details');
  // What the fork did itself, on the same item: worked on, not claimed.
  assert.deepEqual(said(c), ['SYN-1 branch']);
  assert.equal(v.items(c).owned[0].at, Date.parse(own[0].timestamp));
  // The item's own list of sessions.
  assert.deepEqual(v.sessionsFor('SYN-1', all).map((r) => [r.sessionKey, r.role, !!r.claimed]), [['claude:ccc', 'owned', false], ['claude:aaa', 'owned', true]]);
  assert.deepEqual(v.sessionsFor('SYN-9', all).map((r) => r.sessionKey), ['claude:aaa']);
});

test('a fork keeps every vault item when its log does not tell: original gone, no record, or started with /clear', () => {
  const { vault, prompt, parse } = forkLogs();
  const work = [prompt(), ...vault('claim', { key: 'SYN-1', agent: 'ext-worker@syn-branch-one' })];
  const a = parse('aaa', [], ...work);
  const b = parse('bbb', [['fork', 'aaa']], ...work, prompt());
  const shown = ['SYN-1 claimed'];
  let all = [b];
  const { said } = linksOf(() => all);
  assert.deepEqual(said(b), shown, 'the original is gone');
  all = [a, b];
  assert.deepEqual(said(b), [], 'it is there');
  all = [b];
  assert.deepEqual(said(b), shown, 'and gone again');
  const old = parse('ddd', [], ...work, prompt());
  assert.deepEqual(linksOf([a, old]).said(old), shown, 'an older fork, with no record that it is one');
  const cleared = parse('eee', [['clear', 'bbb'], ['fork', 'aaa']], prompt(), ...vault('claim', { key: 'SYN-1', agent: 'ext-worker@syn-branch-one' }));
  assert.deepEqual(linksOf([a, b, cleared]).said(cleared), shown, "its own claim: it has nothing of the fork's");
  // A call that failed in the original and went through in the fork, under the same id, is the fork's.
  const [use, failed] = vault('claim', { key: 'SYN-2', agent: 'ext-worker@syn-branch-two' }, false);
  const again = { ...failed, uuid: 'again', message: { content: [{ ...failed.message.content[0], is_error: false }] } };
  const f = parse('fff', [['fork', 'aaa']], ...work, use, failed, use, again);
  assert.deepEqual(linksOf([parse('aaa', [], ...work, use, failed), f]).said(f), ['SYN-2 claimed']);
});

test("a fork that runs on an item's branch has the item as any session there does", () => {
  const { vault, prompt, parse } = forkLogs();
  const work = [prompt('syn-branch-one'), ...vault('claim', { key: 'SYN-1', agent: 'ext-worker@syn-branch-one' })];
  const a = parse('aaa', [], ...work);
  const b = parse('bbb', [['fork', 'aaa']], ...work, prompt('syn-branch-one'));
  const { v } = linksOf([a, b]);
  assert.deepEqual(itemSessionViews(v.sessionsFor('SYN-1', [a, b]), (key) => ({ title: key, source: 'claude' })).map((r) => [r.title, r.tag]).sort(), [['claude:aaa', 'claimed'], ['claude:bbb', 'on its branch']]);
});

test('matching a 2,000-session list, cold and cached (reported, not asserted)', () => {
  const sessions = Array.from({ length: 2000 }, (_, i) => ({
    key: `claude:s${i}`,
    gitBranch: i % 3 ? `branch-${i}` : 'main',
    vaultWork: i % 5 ? undefined : [{ key: `SYN-${i % 500}`, name: `w@branch-${i}`, branch: `branch-${i}`, n: 2, at: i, run: 'r' }],
  }));
  const big = buildLinkIndex(Array.from({ length: 500 }, (_, i) => item(`SYN-${i}`, { assignee: `w@branch-${i}`, links: [{ type: 'url', target: `https://github.com/o/r/tree/branch-${i}`, label: 'branch' }] })));
  const t0 = performance.now();
  const cache = new SessionItemsCache();
  for (const s of sessions) sessionChip(cache.get(s, big), big);
  const cold = performance.now() - t0;
  const t1 = performance.now();
  for (const s of sessions) sessionChip(cache.get(s, big), big);
  const warm = performance.now() - t1;
  test.diagnostic?.(`2,000 sessions: ${cold.toFixed(2)} ms cold, ${warm.toFixed(2)} ms cached`);
  console.log(`# vault links, 2,000 sessions against 500 items: ${cold.toFixed(2)} ms cold, ${warm.toFixed(2)} ms cached`);
});
