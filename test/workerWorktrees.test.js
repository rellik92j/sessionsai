'use strict';
// When a worktree Start a Worker made may be removed, and how (SA-459). Everything git, gh and the vault say is
// faked, except in the last part, which runs real git in throwaway repos: what git leaves out can't be seen in a fake.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const {
  checkWorktree,
  discardUnusedWorktree,
  freshStatuses,
  isClosed,
  namedLikeOurs,
  parseWorktreeList,
  readRecords,
  recordedVault,
  removeWorktree,
  withoutRecord,
  withRecord,
  WorkerWorktreeCleaner,
  REMOVE,
  REVIEW,
  DONT_ASK,
} = require('../out/workerWorktrees');
const { realFolder } = require('../out/vaultServer');

const REPO = path.resolve('/code/repo');
const WT = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
const VAULT = path.resolve('/vaults/agent');
const OTHER_VAULT = path.resolve('/vaults/other');
const REC = { path: WT, repo: REPO, key: 'DEMO-2', vault: VAULT, createdAt: 1 };
/** One from before SA-548, which names no vault. */
const { vault: _vault, ...OLD_REC } = REC;
const SHA = 'a'.repeat(40);

/** `git worktree list --porcelain` with the main checkout and `wt` (an object of porcelain lines to add). */
function listing({ branch, locked, prunable, extra = '' } = {}) {
  return [
    `worktree ${REPO.replace(/\\/g, '/')}`,
    `HEAD ${SHA}`,
    'branch refs/heads/main',
    '',
    `worktree ${WT.replace(/\\/g, '/')}`,
    `HEAD ${SHA}`,
    branch ? `branch refs/heads/${branch}` : 'detached',
    ...(locked ? ['locked'] : []),
    ...(prunable ? ['prunable gitdir file points to non-existent location'] : []),
    extra,
    '',
  ].join('\n');
}

/** Where the fake worktree's own git dir is said to be; `o.inProgress` names what is in it. */
const GIT_DIR = path.join(REPO, '.git', 'worktrees', 'worker-demo-2-abc123');
/** git's args without the leading `-c <setting>` pairs. */
const bare = (args) => (args[0] === '-c' ? bare(args.slice(2)) : args);
const isStatus = (args) => bare(args)[0] === 'status';

/** Deps whose answers `o` changes. `calls` has every git and gh call. */
function deps(o = {}) {
  const calls = { git: [], gh: [], removed: [] };
  const gone = new Set(o.missing ?? []);
  const d = {
    git: async (all, cwd, timeoutMs) => {
      calls.git.push({ args: all, cwd, timeoutMs });
      const args = bare(all);
      const a = args.join(' ');
      if (a === 'worktree list --porcelain') {
        if (o.listFails) throw new Error('fatal: not a git repository');
        return o.listing ?? listing(o);
      }
      if (a === 'status --porcelain --untracked-files=normal --ignore-submodules=none') return o.status ?? '';
      if (a === 'rev-parse --absolute-git-dir') return `${GIT_DIR}\n`;
      if (a === 'ls-files -v -z') return (o.files ?? ['H README.md']).join('\0');
      if (a === 'for-each-ref --format=%(refname) refs/worktree') return o.ownRefs ?? '';
      if (a === 'for-each-ref --points-at HEAD --format=%(refname) %(symref) refs/remotes') return (o.atHead ?? []).join('\n');
      if (a === 'for-each-ref --contains HEAD --format=%(refname) %(symref) refs/remotes') return [...(o.atHead ?? []), ...(o.pastHead ?? [])].join('\n');
      if (a === 'remote') return (o.remoteNames ?? ['origin']).join('\n');
      if (a === 'for-each-ref --format=%(refname) refs/remotes') return (o.remotes ?? ['refs/remotes/origin/main']).join('\n');
      if (a.startsWith('for-each-ref --format=%(upstream) %(upstream:remotename) refs/heads/')) return o.upstream ?? ' ';
      if (args[0] === 'rev-list' && args.includes('--format=:%s')) return (o.own ?? []).map((s) => `commit ${'b'.repeat(40)}\n:${s}`).join('\n');
      if (args[0] === 'rev-list') return o.unreferenced ?? '';
      if (args[0] === 'log') return (o.merged ?? []).join('\n');
      if (args[0] === 'worktree' && args[1] === 'remove') {
        calls.removed.push(args);
        if (o.removeFails) throw o.removeFails;
        if (!o.leftover) gone.add(args[2]);
        return '';
      }
      throw new Error(`unexpected git ${a}`);
    },
    gh: async (args, cwd) => {
      calls.gh.push({ args, cwd });
      if (o.ghFails) throw new Error(o.ghFails);
      return o.gh ?? '[]';
    },
    exists: (p) => (path.dirname(p) === GIT_DIR ? (o.inProgress ?? []).includes(path.basename(p)) : !gone.has(p)),
    vault: () => (typeof o.vault === 'function' ? o.vault() : 'vault' in o ? o.vault : VAULT),
    realFolder: o.realFolder ?? ((p) => p),
    itemStatus: async () => {
      calls.statusReads = (calls.statusReads ?? 0) + 1;
      if (o.vaultFails) throw new Error('the agent vault is not open');
      return o.noItem ? undefined : (o.itemStatus ?? 'done');
    },
    inUse: () => o.inUse,
  };
  return { d, calls };
}

const keep = async (o, re) => {
  const { d } = deps(o);
  const v = await checkWorktree(o.rec ?? REC, d);
  assert.equal(v.remove, false, `kept for ${re}`);
  assert.match(v.reason, re);
  return v;
};

test('parses git worktree list --porcelain: branch, detached, locked, prunable', () => {
  const ws = parseWorktreeList(listing({ branch: 'feature/x', locked: true }).replace(/\n/g, '\r\n'));
  assert.equal(ws.length, 2);
  assert.equal(ws[0].branch, 'main');
  assert.deepEqual({ branch: ws[1].branch, locked: ws[1].locked, prunable: ws[1].prunable, head: ws[1].head }, { branch: 'feature/x', locked: true, prunable: false, head: SHA });
  const d = parseWorktreeList(listing({ prunable: true }));
  assert.equal(d[1].branch, undefined);
  assert.equal(d[1].prunable, true);
  assert.deepEqual(parseWorktreeList('garbage\n\nHEAD x'), []);
});

test("only a folder named as Start a Worker names it, directly under the repo's .claude/worktrees, counts", () => {
  assert.equal(namedLikeOurs(REC), true);
  assert.equal(namedLikeOurs({ ...REC, key: 'DEMO-3' }), false, 'another key');
  assert.equal(namedLikeOurs({ ...REC, path: path.join(REPO, '.claude', 'worktrees', 'agent-a0398e6c') }), false, "an agent's worktree");
  assert.equal(namedLikeOurs({ ...REC, path: path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc1234') }), false, 'seven hex');
  assert.equal(namedLikeOurs({ ...REC, path: path.join(REPO, 'elsewhere', 'worker-demo-2-abc123') }), false, 'not under .claude/worktrees');
  assert.equal(namedLikeOurs({ ...REC, path: path.join(REPO, '.claude', 'worktrees', 'x', 'worker-demo-2-abc123') }), false, 'nested deeper');
});

test('records: read leaves out what is not one; add replaces the same path; remove drops it', () => {
  assert.deepEqual(readRecords(undefined), []);
  assert.deepEqual(readRecords([REC, OLD_REC, { path: 1 }, { ...REC, vault: 1 }, { ...REC, vaultUnresolved: 'x' }, { ...OLD_REC, vaultUnresolved: true }, null, 'x']), [REC, OLD_REC]);
  const two = withRecord([REC], { ...REC, createdAt: 2 });
  assert.equal(two.length, 1);
  assert.equal(two[0].createdAt, 2);
  assert.deepEqual(withoutRecord(two, WT), []);
});

test('a clean, closed worktree on a detached HEAD may go: done and disregard alike', async () => {
  for (const itemStatus of ['done', 'disregard']) {
    const { d, calls } = deps({ itemStatus });
    const v = await checkWorktree(REC, d);
    assert.deepEqual(v, { remove: true, status: itemStatus });
    assert.equal(calls.gh.length, 0, 'no gh for a detached HEAD');
    assert.equal(calls.removed.length, 0, 'a check removes nothing');
  }
});

test('every open status keeps it, and so do a missing item and an unreadable vault', async () => {
  for (const s of ['todo', 'in_progress', 'in_review', 'blocked']) {
    await keep({ itemStatus: s }, new RegExp(`DEMO-2 is ${s.replace('_', ' ')}`));
  }
  await keep({ noItem: true }, /has no item DEMO-2/);
  await keep({ vaultFails: true }, /could not be read/);
});

test('not ours, a gone repo, a worktree git no longer lists, a locked one: kept', async () => {
  await keep({ rec: { ...REC, path: path.join(REPO, '.claude', 'worktrees', 'agent-1') } }, /not a worktree Start a Worker made/);
  const gone = await keep({ missing: [REPO] }, /repo .* is gone/);
  assert.equal(gone.gone, true);
  const unlisted = await keep({ listing: listing().split('\n\n')[0], missing: [WT] }, /no longer has it/);
  assert.equal(unlisted.gone, true);
  assert.equal((await keep({ prunable: true, missing: [WT] }, /no longer has it/)).gone, true);
  // git let go of it but its folder is still there: kept, record and all, until the folder is gone.
  assert.equal((await keep({ listing: listing().split('\n\n')[0] }, /^git no longer has it as a worktree, but its folder is still there/)).gone, undefined);
  // Listed as prunable, as after an interrupted removal: not said to be let go of (SA-485).
  assert.equal((await keep({ prunable: true }, /^git still lists it but can no longer use it, .* its folder is still there: look through it and delete it yourself$/)).gone, undefined);
  assert.equal((await keep({ missing: [WT] }, /no longer has it/)).gone, true);
  await keep({ listFails: true }, /could not list/);
  const locked = await keep({ locked: true }, /locked/);
  assert.equal(locked.gone, undefined);
});

test('uncommitted changes or untracked files keep it; gitignored files never show in status', async () => {
  await keep({ status: ' M README.md\n' }, /uncommitted changes/);
  await keep({ status: '?? notes.txt\n' }, /untracked files/);
});

test('in use in this window keeps it', async () => {
  await keep({ inUse: 'a SessionsAI tab is open in it' }, /tab is open/);
});

test('an open PR keeps it; gh failing or timing out keeps it; a branch on no remote needs no gh', async () => {
  const onRemote = { branch: 'feat-x', remotes: ['refs/remotes/origin/main', 'refs/remotes/origin/feat-x'] };
  let { d, calls } = deps({ ...onRemote, gh: '[{"number":12}]' });
  let v = await checkWorktree(REC, d);
  assert.equal(v.remove, false);
  assert.match(v.reason, /feat-x has an open PR/);
  assert.deepEqual(calls.gh[0].args, ['pr', 'list', '--head', 'feat-x', '--state', 'open', '--json', 'number']);
  assert.equal(calls.gh[0].cwd, WT);
  await keep({ ...onRemote, ghFails: 'spawn gh ENOENT' }, /could not check for an open PR on feat-x \(spawn gh ENOENT\)/);
  await keep({ ...onRemote, ghFails: 'gh did not answer within 15 s' }, /could not check for an open PR.*15 s/);
  await keep({ ...onRemote, gh: 'not json' }, /could not check for an open PR/);
  await keep({ ...onRemote, gh: '{}' }, /gh gave no list/);
  ({ d, calls } = deps({ ...onRemote, gh: '[]' }));
  v = await checkWorktree(REC, d);
  assert.deepEqual(v, { remove: true, status: 'done', branch: 'feat-x' });
  // A remote whose name has a slash still counts.
  ({ d, calls } = deps({ branch: 'feat-x', remotes: ['refs/remotes/team/fork/feat-x'], gh: '[{"number":1}]' }));
  assert.equal((await checkWorktree(REC, d)).remove, false);
  // Not on any remote: no PR is possible, gh is not asked.
  ({ d, calls } = deps({ branch: 'local-only', ghFails: 'should not run' }));
  assert.equal((await checkWorktree(REC, d)).remove, true);
  assert.equal(calls.gh.length, 0);
  // A branch whose name only ends like another's is not it.
  ({ d, calls } = deps({ branch: 'x', remotes: ['refs/remotes/origin/feat-x'], ghFails: 'should not run' }));
  assert.equal((await checkWorktree(REC, d)).remove, true);
});

test('on a branch: commits no remote or other branch has keep it, unless a remote has the same subject', async () => {
  const onBranch = { branch: 'feat-x' };
  await keep({ ...onBranch, own: ['Synthetic unpushed work'] }, /a commit on no remote and no other branch, such as "Synthetic unpushed work"/);
  await keep({ ...onBranch, own: ['One', 'Two'], merged: ['One'] }, /a commit on no remote.*"Two"/);
  await keep({ ...onBranch, own: ['One', 'Two'] }, /2 commits/);
  await keep({ ...onBranch, own: [''] }, /a commit on no remote/);
  // GitHub's squash adds " (#N)"; any other difference is another commit.
  assert.equal((await checkWorktree(REC, deps({ ...onBranch, own: ['One'], merged: ['One (#12)'] }).d)).remove, true);
  await keep({ ...onBranch, own: ['One'], merged: ['One (#12) again', 'One (12)', 'One more (#1)'] }, /a commit on no remote/);
  const { d, calls } = deps({ branch: 'feat-x', own: ['Squashed in'], merged: ['Squashed in'] });
  assert.equal((await checkWorktree(REC, d)).remove, true);
  const revList = calls.git.find((c) => c.args[0] === 'rev-list');
  assert.deepEqual(revList.args, ['rev-list', '--no-merges', '--format=:%s', 'HEAD', '--not', '--remotes', '--exclude=feat-x', '--branches']);
  assert.equal(revList.cwd, WT);
});

test('on a detached HEAD, any commit no ref has keeps it, even one whose subject a remote has', async () => {
  // Removing the worktree drops the reflog that is all that holds it, so no subject matching here.
  const v = await keep({ unreferenced: `${'c'.repeat(40)}\n`, own: ['wip'], merged: ['wip'] }, /a commit on its detached HEAD that no branch, remote or tag has/);
  assert.equal(v.status, 'done');
  await keep({ unreferenced: `${'c'.repeat(40)}\n${'d'.repeat(40)}\n` }, /2 commits on its detached HEAD/);
  const { d, calls } = deps({ unreferenced: '' });
  assert.equal((await checkWorktree(REC, d)).remove, true);
  const revList = calls.git.filter((c) => c.args[0] === 'rev-list');
  assert.deepEqual(revList.map((c) => c.args), [['rev-list', 'HEAD', '--not', '--branches', '--remotes', '--tags']]);
  assert.ok(!calls.git.some((c) => c.args[0] === 'log'), 'no subjects are compared for a detached HEAD');
});

test("gh is asked about the branch's upstream too when it was pushed under another name; an unclear upstream keeps it", async () => {
  // Pushed as `git push -u origin HEAD:e2e-other`: no refs/remotes/*/feat-x, an upstream of origin/e2e-other.
  const pushedAs = { branch: 'feat-x', remotes: ['refs/remotes/origin/main', 'refs/remotes/origin/e2e-other'], upstream: 'refs/remotes/origin/e2e-other origin' };
  let { d, calls } = deps({ ...pushedAs, gh: '[{"number":3}]' });
  let v = await checkWorktree(REC, d);
  assert.equal(v.remove, false);
  assert.match(v.reason, /e2e-other has an open PR/);
  assert.deepEqual(calls.gh.map((c) => c.args[3]), ['e2e-other']);
  // Both names when the same-name branch is on a remote too, and a remote with a slash in its name.
  ({ d, calls } = deps({ branch: 'feat-x', remotes: ['refs/remotes/team/fork/feat-x'], upstream: 'refs/remotes/team/fork/other team/fork', gh: '[]' }));
  assert.equal((await checkWorktree(REC, d)).remove, true);
  assert.deepEqual(calls.gh.map((c) => c.args[3]).sort(), ['feat-x', 'other']);
  // gh failing on the upstream's name keeps it.
  await keep({ ...pushedAs, ghFails: 'HTTP 502' }, /could not check for an open PR on e2e-other/);
  // An upstream whose remote can't be told from the ref: kept without asking.
  ({ d, calls } = deps({ branch: 'feat-x', upstream: 'refs/remotes/origin/x ' }));
  v = await checkWorktree(REC, d);
  assert.equal(v.remove, false);
  assert.match(v.reason, /could not tell which branch refs\/remotes\/origin\/x is/);
  assert.equal(calls.gh.length, 0);
  // A local upstream (refs/heads/…) can have no PR: not asked.
  ({ d, calls } = deps({ branch: 'feat-x', upstream: 'refs/heads/main ', ghFails: 'should not run' }));
  assert.equal((await checkWorktree(REC, d)).remove, true);
  // for-each-ref failing: kept.
  ({ d } = deps({ branch: 'feat-x' }));
  const git = d.git;
  d.git = async (args, cwd) => (args[0] === 'for-each-ref' && args[2]?.startsWith('refs/heads/') ? Promise.reject(new Error('fatal: bad ref')) : git(args, cwd));
  v = await checkWorktree(REC, d);
  assert.equal(v.remove, false);
  assert.match(v.reason, /git could not check its commits/);
});

test('removal is git worktree remove with no --force, after a fresh check', async () => {
  const { d, calls } = deps();
  assert.deepEqual(await removeWorktree(REC, d), { removed: true });
  assert.deepEqual(calls.removed, [['worktree', 'remove', WT]]);
  const timed = calls.git.filter((c) => c.timeoutMs !== undefined);
  assert.deepEqual(timed.map((c) => [bare(c.args)[1], c.timeoutMs]), [['remove', 0]], 'only the removal has no time limit');
  for (const c of calls.git) assert.ok(!c.args.includes('--force') && !c.args.includes('-f'), `${c.args.join(' ')} forces`);
  const kept = deps({ status: '?? x\n' });
  const r = await removeWorktree(REC, kept.d);
  assert.equal(r.removed, false);
  assert.equal(kept.calls.removed.length, 0, 'a dirty worktree is not even tried');
});

test("git's failure is said, and nothing is tried after it", async () => {
  for (const msg of ["fatal: '.claude/worktrees/x' contains modified or untracked files, use --force to delete it", 'fatal: cannot remove a locked working tree', 'fatal: Permission denied', 'error: Filename too long']) {
    const { d, calls } = deps({ removeFails: new Error(msg) });
    const r = await removeWorktree(REC, d);
    assert.equal(r.removed, false);
    assert.match(r.reason, /git worktree remove failed/);
    assert.equal(calls.removed.length, 1);
  }
});

test("a failed start's worktree goes only while it holds just what was checked out", async () => {
  const run = async (o) => {
    const { d, calls } = deps(o);
    return { ok: await discardUnusedWorktree(REPO, WT, d.git, d.exists), calls };
  };
  let r = await run({});
  assert.equal(r.ok, true);
  assert.deepEqual(r.calls.removed, [['worktree', 'remove', WT]]);
  assert.equal(r.calls.git.at(-1).timeoutMs, 0);
  for (const o of [{ branch: 'made-a-branch' }, { locked: true }, { status: '?? x\n' }, { unreferenced: `${'c'.repeat(40)}\n` }, { listing: listing().split('\n\n')[0] }, { listFails: true }, { inProgress: ['MERGE_HEAD'] }, { extra: `\nworktree ${WT}/.claude/worktrees/agent-1\nHEAD ${SHA}\ndetached` }]) {
    r = await run(o);
    assert.equal(r.ok, false, JSON.stringify(o));
    assert.equal(r.calls.removed.length, 0, JSON.stringify(o));
  }
});

test('gh is asked about every remote branch at HEAD, on a branch or detached; one that cannot be told keeps it', async () => {
  const asked = async (o) => {
    const { d, calls } = deps(o);
    const v = await checkWorktree(REC, d);
    return { v, heads: calls.gh.map((c) => c.args[3]).sort() };
  };
  const pushed = { atHead: ['refs/remotes/origin/HEAD refs/remotes/origin/other', 'refs/remotes/origin/other '] };
  // `git push origin HEAD:other` from a detached HEAD, and `git push origin feat-x:other` with no -u.
  for (const o of [pushed, { ...pushed, branch: 'feat-x' }]) {
    const open = await asked({ ...o, gh: '[{"number":4}]' });
    assert.equal(open.v.remove, false);
    assert.match(open.v.reason, /other has an open PR/);
    const none = await asked(o);
    assert.equal(none.v.remove, true);
    assert.deepEqual(none.heads, ['other'], 'the symbolic <remote>/HEAD is not a branch');
    await keep({ ...o, ghFails: 'spawn gh ENOENT' }, /could not check for an open PR on other/);
  }
  // A remote's name may hold a slash: both readings are asked about. A ref of no remote: kept, gh not asked.
  assert.deepEqual((await asked({ atHead: ['refs/remotes/team/fork/x '], remoteNames: ['team', 'team/fork'] })).heads, ['fork/x', 'x']);
  // A branch that has moved past HEAD is asked about, until a trunk contains HEAD: then every later branch does.
  const past = ['refs/remotes/origin/other '];
  assert.deepEqual((await asked({ pastHead: past })).heads, ['other']);
  for (const trunk of [['refs/remotes/origin/main '], ['refs/remotes/origin/dev '], ['refs/remotes/origin/HEAD refs/remotes/origin/stable', 'refs/remotes/origin/stable ']]) {
    assert.deepEqual((await asked({ pastHead: [...past, ...trunk] })).heads, [], trunk[0]);
    assert.deepEqual((await asked({ atHead: ['refs/remotes/origin/mine '], pastHead: [...past, ...trunk] })).heads, ['mine'], trunk[0]);
  }
  assert.deepEqual((await asked({ pastHead: ['refs/remotes/origin/x/dev '] })).heads, ['x/dev'], 'only ends like a trunk');
  const unclear = await asked({ atHead: ['refs/remotes/old/x '] });
  assert.match(unclear.v.reason, /could not tell which branch refs\/remotes\/old\/x/);
  assert.deepEqual(unclear.heads, []);
});

test('a folder still there after git removed the worktree is not said to be removed, and keeps its record', async () => {
  const { d } = deps({ leftover: true });
  const r = await removeWorktree(REC, d);
  assert.equal(r.removed, false);
  assert.match(r.reason, /its folder is still there/);
  const t = cleaner({ leftover: true, choice: REMOVE });
  await t.c.offer(new Set(['DEMO-2']));
  assert.match(t.calls.info[0], /^Not removed: DEMO-2: git no longer has it as a worktree, but its folder is still there/);
  assert.deepEqual(t.list(), [REC]);
});

// ---------- the offer and the command ----------

function cleaner(o = {}) {
  const { d, calls } = deps(o);
  let list = o.records ?? [REC];
  calls.toast = [];
  calls.info = [];
  calls.progress = [];
  calls.picks = [];
  calls.saved = [];
  calls.offOff = 0;
  const c = new WorkerWorktreeCleaner({
    ...d,
    records: () => list,
    save: async (l) => void calls.saved.push((list = l)),
    offerOn: () => o.offerOn ?? true,
    turnOfferOff: async () => void calls.offOff++,
    toast: async (m, actions) => (calls.toast.push({ m, actions }), o.choice),
    pickMany: async (rows, title) => (calls.picks.push({ rows, title }), o.pick ? o.pick(rows) : rows.map((r) => r.value)),
    info: (m) => void calls.info.push(m),
    progress: (title, task) => (calls.progress.push(title), task()),
    log: (line) => void (calls.log = [...(calls.log ?? []), line]),
  });
  return { c, calls, list: () => list };
}

test('the toast offers a closed, clean worktree once per window, and removes nothing without a click', async () => {
  const { c, calls } = cleaner();
  await c.offer(new Set(['DEMO-2']));
  assert.equal(calls.toast.length, 1);
  assert.match(calls.toast[0].m, /The worker worktree for DEMO-2 \(done\) has no uncommitted changes and no open PR\. Remove it, along with any gitignored files in it, such as node_modules or \.env\?/);
  assert.deepEqual(calls.toast[0].actions, [REMOVE, REVIEW, DONT_ASK]);
  assert.equal(calls.removed.length, 0, 'dismissed: nothing removed');
  await c.offer(new Set(['DEMO-2']));
  await c.offer(new Set(['DEMO-2', 'DEMO-9']));
  assert.equal(calls.toast.length, 1, 'the same worktree is not offered again in this window');
});

test("the toast looks only at closed items' worktrees, and not at all with the setting off", async () => {
  let t = cleaner();
  await t.c.offer(new Set(['DEMO-9']));
  assert.equal(t.calls.toast.length, 0);
  assert.equal(t.calls.git.length, 0, 'nothing checked for an item not closed');
  t = cleaner({ offerOn: false });
  await t.c.offer(new Set(['DEMO-2']));
  assert.equal(t.calls.toast.length, 0);
  t = cleaner({ status: '?? x\n' });
  await t.c.offer(new Set(['DEMO-2']));
  assert.equal(t.calls.toast.length, 0, 'a dirty worktree is never offered');
});

test('Remove in the toast removes and drops the record; Don\'t Ask Again turns the setting off', async () => {
  let t = cleaner({ choice: REMOVE });
  await t.c.offer(new Set(['DEMO-2']));
  assert.deepEqual(t.calls.removed, [['worktree', 'remove', WT]]);
  assert.deepEqual(t.list(), []);
  assert.match(t.calls.info[0], /Removed 1 worker worktree\./);
  t = cleaner({ choice: DONT_ASK });
  await t.c.offer(new Set(['DEMO-2']));
  assert.equal(t.calls.offOff, 1);
  assert.equal(t.calls.removed.length, 0);
});

test('each pass says what it looked at; a change during a pass is looked at once it ends', async () => {
  const events = [];
  const t = cleaner();
  t.c.d.record = (e) => void events.push(e);
  let release;
  const gate = new Promise((r) => (release = r));
  const status = t.c.d.itemStatus;
  t.c.d.itemStatus = async (k) => (await gate, status(k));
  const first = t.c.offer(new Set(['DEMO-9']));
  await first;
  assert.deepEqual(events.pop(), { event: 'vault-worker-worktree-offer-pass', checked: [], offered: [] });
  const running = t.c.offer(new Set(['DEMO-2']));
  // DEMO-2 closes while the pass runs: not dropped.
  await t.c.offer(new Set(['DEMO-2']));
  release();
  await running;
  await new Promise((r) => setImmediate(r));
  const passes = events.filter((e) => e.event === 'vault-worker-worktree-offer-pass');
  assert.deepEqual(passes, [
    { event: 'vault-worker-worktree-offer-pass', checked: ['DEMO-2'], offered: ['DEMO-2'] },
    { event: 'vault-worker-worktree-offer-pass', checked: [], offered: [] },
  ]);
  assert.equal(t.calls.toast.length, 1);
});

test('a removal shows it is running, and a second Remove meanwhile leaves the worktree alone', async () => {
  const t = cleaner({ choice: REMOVE });
  let release;
  const gate = new Promise((r) => (release = r));
  const git = t.c.d.git;
  t.c.d.git = async (args, cwd, ms) => (bare(args)[1] === 'remove' && (await gate), git(args, cwd, ms));
  const first = t.c.offer(new Set(['DEMO-2']));
  while (!t.calls.progress.length) await new Promise((r) => setImmediate(r));
  assert.match(t.calls.progress[0], /Removing the worker worktree for DEMO-2/);
  await t.c.command();
  assert.match(t.calls.info[0], /Not removed: DEMO-2: it is already being removed/);
  release();
  await first;
  assert.equal(t.calls.removed.length, 1);
  assert.match(t.calls.info[1], /Removed 1 worker worktree/);
});

test('two worktrees are offered in one toast', async () => {
  const other = { ...REC, key: 'DEMO-6', path: path.join(REPO, '.claude', 'worktrees', 'worker-demo-6-def456') };
  const { c, calls } = cleaner({
    records: [REC, other],
    listing: `${listing()}\nworktree ${other.path.replace(/\\/g, '/')}\nHEAD ${SHA}\ndetached\n`,
    itemStatus: 'disregard',
  });
  await c.offer(new Set(['DEMO-2', 'DEMO-6']));
  assert.equal(calls.toast.length, 1);
  assert.match(calls.toast[0].m, /worktrees for DEMO-2 \(disregarded\) and DEMO-6 \(disregarded\) .* Remove them, along with any gitignored files in them, /);
});

test('the command picks among the removable ones, says why the others are kept, and drops gone records', async () => {
  const gone = { ...REC, key: 'DEMO-7', path: path.join(REPO, '.claude', 'worktrees', 'worker-demo-7-aaaaaa') };
  const dirty = deps({ status: '?? x\n' });
  let t = cleaner({ records: [REC, gone], missing: [gone.path] });
  await t.c.command();
  assert.equal(t.calls.picks.length, 1);
  assert.deepEqual(t.calls.picks[0].rows.map((r) => [r.label, r.picked, r.detail]), [['DEMO-2 (done)', true, WT]]);
  assert.deepEqual(t.calls.removed, [['worktree', 'remove', WT]]);
  assert.deepEqual(t.list(), [], 'the removed one and the one git no longer lists are both dropped');
  t = cleaner({ status: '?? x\n' });
  await t.c.command();
  assert.equal(t.calls.picks.length, 0);
  assert.match(t.calls.info[0], /No worker worktree can be removed now\. 1 worker worktree is kept/);
  assert.equal(t.list().length, 1, 'a kept one keeps its record');
  // Cancelled: nothing removed.
  t = cleaner({ pick: () => undefined });
  await t.c.command();
  assert.equal(t.calls.removed.length, 0);
  void dirty;
});

// ---------- the vault the item is in (SA-548) ----------

test("another vault's item with the same key never decides: not in a check, the toast or the command", async () => {
  const o = { vault: OTHER_VAULT, itemStatus: 'done' };
  const { d, calls } = deps(o);
  const v = await checkWorktree(REC, d);
  assert.deepEqual(v, { remove: false, reason: `its item DEMO-2 is in another agent vault, ${VAULT}` });
  assert.equal(calls.statusReads, undefined, "the other vault's item is not read");
  const t = cleaner({ ...o, choice: REMOVE });
  await t.c.offer(new Set(['DEMO-2']));
  assert.equal(t.calls.toast.length, 0);
  assert.equal(t.calls.git.length, 0, 'not even checked');
  await t.c.command();
  assert.equal(t.calls.picks.length, 0);
  assert.match(t.calls.info[0], /No worker worktree can be removed now\. 1 worker worktree is kept/);
  assert.equal(t.calls.removed.length, 0);
  assert.deepEqual(t.list(), [REC], 'its record stays, for when its own vault is open again');
});

test('with a worktree for the same key from each vault, only the one of the open vault is offered', async () => {
  const theirs = { ...REC, vault: OTHER_VAULT, path: path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-def456') };
  const both = { records: [REC, theirs], listing: `${listing()}\nworktree ${theirs.path.replace(/\\/g, '/')}\nHEAD ${SHA}\ndetached\n` };
  for (const [vault, mine] of [[VAULT, REC], [OTHER_VAULT, theirs]]) {
    let t = cleaner({ ...both, vault, choice: REMOVE });
    await t.c.offer(new Set(['DEMO-2']));
    assert.match(t.calls.toast[0].m, /^The worker worktree for DEMO-2 \(done\) has/);
    assert.deepEqual(t.calls.removed.map((a) => a[2]), [mine.path]);
    t = cleaner({ ...both, vault });
    await t.c.command();
    assert.deepEqual(t.calls.picks[0].rows.map((r) => r.detail), [mine.path]);
    assert.deepEqual(t.calls.removed.map((a) => a[2]), [mine.path]);
  }
});

test('a vault changed while the item is read, or before Remove is clicked, keeps the worktree', async () => {
  let open = VAULT;
  const { d } = deps({ vault: () => open });
  const status = d.itemStatus;
  d.itemStatus = async (k) => ((open = OTHER_VAULT), status(k));
  assert.match((await checkWorktree(REC, d)).reason, /is in another agent vault/);
  open = VAULT;
  const t = cleaner({ vault: () => open });
  t.c.d.toast = async () => ((open = OTHER_VAULT), REMOVE);
  await t.c.offer(new Set(['DEMO-2']));
  assert.equal(t.calls.removed.length, 0);
  assert.match(t.calls.info[0], /Not removed: DEMO-2: its item DEMO-2 is in another agent vault/);
  await keep({ vault: undefined }, /the agent vault is not open/);
});

test('the same vault folder spelled another way is the same vault', async () => {
  const spellings = [`${VAULT}${path.sep}`, ...(process.platform === 'win32' ? [VAULT.toUpperCase(), VAULT.replace(/\\/g, '/')] : [])];
  for (const vault of spellings) {
    assert.equal((await checkWorktree(REC, deps({ vault }).d)).remove, true, vault);
  }
});

test('a record from before the vault was noted is never in the toast; the command lists it last and unticked', async () => {
  let t = cleaner({ records: [OLD_REC], choice: REMOVE });
  await t.c.offer(new Set(['DEMO-2']));
  assert.equal(t.calls.toast.length, 0);
  assert.equal(t.calls.removed.length, 0);

  const mine = { ...REC, key: 'DEMO-6', path: path.join(REPO, '.claude', 'worktrees', 'worker-demo-6-def456') };
  const both = { records: [OLD_REC, mine], listing: `${listing()}\nworktree ${mine.path.replace(/\\/g, '/')}\nHEAD ${SHA}\ndetached\n` };
  t = cleaner({ ...both, pick: (rows) => rows.filter((r) => r.picked).map((r) => r.value) });
  await t.c.command();
  const rows = t.calls.picks[0].rows;
  assert.deepEqual(rows.map((r) => [r.label, r.picked]), [['DEMO-6 (done)', true], ['DEMO-2 (status not known)', false]]);
  assert.match(rows[1].detail, /^Made by an older version, which did not note the vault: check that its item is finished\. /);
  assert.ok(rows[1].detail.endsWith(WT));
  assert.deepEqual(t.calls.removed.map((a) => a[2]), [mine.path], 'Enter with nothing more ticked leaves it');
  assert.deepEqual(t.list(), [OLD_REC]);

  // Ticked by the user, it goes, and no item of the open vault is asked about.
  t = cleaner({ records: [OLD_REC], itemStatus: 'in_progress' });
  await t.c.command();
  assert.deepEqual(t.calls.removed.map((a) => a[2]), [WT]);
  assert.equal(t.calls.statusReads, undefined);
  assert.deepEqual(t.list(), []);

  // Every other check still keeps it.
  await keep({ rec: OLD_REC, status: '?? x\n' }, /uncommitted changes/);
  await keep({ rec: OLD_REC, branch: 'mine', remotes: ['refs/remotes/origin/mine'], gh: '[{"number":1}]' }, /has an open PR/);
  await keep({ rec: OLD_REC, inUse: 'a terminal is running in it' }, /a terminal is running/);
  await keep({ rec: OLD_REC, locked: true }, /locked/);
});

/**
 * Two throwaway vaults, each with a DEMO-2, and a link to the first. `status` is read through the folder that is open,
 * as the vault's own items are. `rec` is what a start with the link as the vault folder records.
 */
function linkedVaults(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa548-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const vaultWith = (name, status) => {
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, 'DEMO-2'), status);
    return path.join(root, name);
  };
  const first = vaultWith('first', 'todo');
  const second = vaultWith('second', 'done');
  const link = path.join(root, 'link');
  const point = (to) => {
    fs.rmSync(link, { force: true });
    fs.symlinkSync(to, link, 'junction');
  };
  point(first);
  const { vault: _, ...rest } = REC;
  const rec = { ...rest, ...recordedVault(link, realFolder) };
  const make = (open, o = {}) => {
    const c = cleaner({ records: [rec], vault: open, realFolder, ...o });
    c.c.d.itemStatus = async () => fs.readFileSync(path.join(open, 'DEMO-2'), 'utf8');
    return c;
  };
  return { first, second, link, point, rec, make, setStatus: (dir, s) => fs.writeFileSync(path.join(dir, 'DEMO-2'), s) };
}

test("a link pointed at another vault does not let that vault's item decide", async (t) => {
  const v = linkedVaults(t);
  v.point(v.second);
  const c = v.make(v.link, { choice: REMOVE });
  await c.c.offer(new Set(['DEMO-2']));
  assert.equal(c.calls.toast.length, 0, 'not offered');
  await c.c.command();
  assert.equal(c.calls.picks.length, 0);
  assert.equal(c.calls.removed.length, 0);
  assert.deepEqual(c.list(), [v.rec]);
  assert.match(c.calls.log[0], /is kept: its item DEMO-2 is in another agent vault/);
});

test('a link pointed at another vault between the offer and Remove keeps the worktree', async (t) => {
  const v = linkedVaults(t);
  v.setStatus(v.first, 'done');
  const c = v.make(v.link);
  c.c.d.toast = async () => {
    c.calls.toast.push('offered');
    v.setStatus(v.first, 'todo');
    v.point(v.second);
    return REMOVE;
  };
  await c.c.offer(new Set(['DEMO-2']));
  assert.equal(c.calls.toast.length, 1, 'offered while the link led to its own vault');
  assert.equal(c.calls.removed.length, 0);
  assert.match(c.calls.info[0], /Not removed: DEMO-2: its item DEMO-2 is in another agent vault/);
  assert.deepEqual(c.list(), [v.rec]);
});

test('a link pointed at another vault while the item is read keeps the worktree', async (t) => {
  const v = linkedVaults(t);
  const c = v.make(v.link);
  const read = c.c.d.itemStatus;
  c.c.d.itemStatus = async (k) => (v.point(v.second), read(k));
  assert.match((await checkWorktree(v.rec, c.c.d)).reason, /is in another agent vault/);
});

test('the same vault, opened by its own path or through a link, is the same vault', async (t) => {
  const v = linkedVaults(t);
  v.setStatus(v.first, 'done');
  for (const open of [v.first, v.link]) {
    const c = v.make(open);
    await c.c.offer(new Set(['DEMO-2']));
    assert.equal(c.calls.toast.length, 1, open);
  }
  // Recorded by its own path, opened through the link.
  const byPath = { ...v.rec, ...recordedVault(v.first, realFolder) };
  assert.equal((await checkWorktree(byPath, v.make(v.link).c.d)).remove, true);
});

test("a vault whose real folder can't be told keeps the worktree, and the log says why, once from the toast", async () => {
  // Now, for the open vault.
  let t = cleaner({ realFolder: () => undefined });
  await t.c.offer(new Set(['DEMO-2']));
  await t.c.offer(new Set(['DEMO-2']));
  assert.equal(t.calls.toast.length, 0);
  assert.equal(t.calls.log.length, 1);
  assert.match(t.calls.log[0], /is not offered for removal: the real folder of the open agent vault .* could not be found/);
  await t.c.command();
  assert.equal(t.calls.picks.length, 0);
  assert.match(t.calls.log[1], /is kept: the real folder of the open agent vault/);
  // As the start began: the record still names a vault, so it is not listed as "status not known", even once the path resolves.
  const { vault: _, ...rest } = REC;
  const rec = { ...rest, ...recordedVault(VAULT, () => undefined) };
  assert.deepEqual(rec, { ...REC, vaultUnresolved: true });
  assert.deepEqual(readRecords([rec]), [rec]);
  t = cleaner({ records: [rec] });
  await t.c.offer(new Set(['DEMO-2']));
  await t.c.command();
  assert.equal(t.calls.toast.length + t.calls.picks.length + t.calls.removed.length, 0);
  assert.match(t.calls.log[0], /is not offered for removal: the real folder of its agent vault .* could not be found when its worker was started/);
  assert.deepEqual(t.list(), [rec]);
});

test('realFolder follows a link as it is now, and gives nothing for one that leads nowhere', (t) => {
  const v = linkedVaults(t);
  const real = (p) => fs.realpathSync.native(p);
  assert.equal(realFolder(v.link), real(v.first));
  v.point(v.second);
  assert.equal(realFolder(v.link), real(v.second));
  fs.rmSync(v.second, { recursive: true });
  assert.equal(realFolder(v.link), undefined);
});

// ---------- real git, in throwaway repos ----------

/** A git that takes longer than this is stopped, so a hang fails its own test. The extension's removal has no limit. */
const GIT_LIMIT_MS = 60_000;
const tooLong = (args) => `git ${args.join(' ')} was still running after ${GIT_LIMIT_MS / 1000} s`;

/** Runs `fn` with a repo in the temp folder, a worker worktree in it, and deps that run real git there. gh finds no PR. */
async function withRealWorktree(t, fn) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sa459-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // No config but the repo's own, and no GIT_DIR of a hook that runs the tests.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_'))), GIT_CONFIG_GLOBAL: path.join(root, 'none'), GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true' };
  const id = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];
  const run = (cwd, ...args) => {
    try {
      return execFileSync('git', [...id, ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: GIT_LIMIT_MS });
    } catch (err) {
      throw err.code === 'ETIMEDOUT' ? new Error(tooLong(args)) : err;
    }
  };
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  run(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n.claude/\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-qm', 'one');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  run(repo, 'commit', '-qam', 'two');
  const rec = { path: path.join(repo, '.claude', 'worktrees', 'worker-demo-2-abc123'), repo, key: 'DEMO-2', vault: VAULT, createdAt: 1 };
  run(repo, 'worktree', 'add', '-q', '--detach', rec.path, 'HEAD');
  const gh = [];
  const d = {
    git: (args, cwd, _timeoutMs) =>
      new Promise((resolve, reject) =>
        execFile('git', args, { cwd, env, timeout: GIT_LIMIT_MS }, (err, out, stderr) => (err ? reject(new Error(err.killed ? tooLong(args) : String(stderr || err.message).trim())) : resolve(out))),
      ),
    gh: async (args) => (gh.push(args[3]), '[]'),
    exists: fs.existsSync,
    vault: () => VAULT,
    realFolder: (p) => p,
    itemStatus: async () => 'done',
    inUse: () => undefined,
  };
  await fn({ repo, wt: rec.path, rec, d, run, gh });
}

/** Neither a click nor a failed start removes it, and `file` is still there. */
async function keptForReal({ repo, wt, rec, d }, re, file) {
  const r = await removeWorktree(rec, d);
  assert.equal(r.removed, false);
  assert.match(r.reason, re);
  assert.equal(await discardUnusedWorktree(repo, wt, d.git), false, 'a failed start would remove it');
  assert.ok(fs.existsSync(file ?? wt), 'it is still there');
}

test('real git: a clean worktree goes, ignored files and all, by a click and by a failed start', async (t) => {
  await withRealWorktree(t, async (r) => {
    fs.mkdirSync(path.join(r.wt, 'node_modules'));
    fs.writeFileSync(path.join(r.wt, 'node_modules', 'x.js'), 'x');
    assert.deepEqual(await removeWorktree(r.rec, r.d), { removed: true });
    assert.ok(!fs.existsSync(r.wt));
    r.run(r.repo, 'worktree', 'add', '-q', '--detach', r.wt, 'HEAD');
    assert.equal(await discardUnusedWorktree(r.repo, r.wt, r.d.git), true);
    assert.ok(!fs.existsSync(r.wt));
  });
});

test('real git: an untracked file keeps it with status.showUntrackedFiles=no', async (t) => {
  await withRealWorktree(t, async (r) => {
    r.run(r.repo, 'config', 'status.showUntrackedFiles', 'no');
    const file = path.join(r.wt, 'notes.txt');
    fs.writeFileSync(file, 'work');
    await keptForReal(r, /untracked files/, file);
    // Written after the check: git's own status, run just before it deletes anything, sees it too.
    const late = { ...r.d, git: async (args, cwd) => (isStatus(args) ? '' : r.d.git(args, cwd)) };
    assert.match((await removeWorktree(r.rec, late)).reason, /contains modified or untracked files/);
    assert.ok(fs.existsSync(file));
  });
});

test('real git: an untracked file under a path longer than Windows allows keeps it', async (t) => {
  await withRealWorktree(t, async (r) => {
    let dir = r.wt;
    while (dir.length < 300) dir = path.join(dir, 'x'.repeat(40));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'work');
    await keptForReal(r, /untracked files/, path.join(dir, 'notes.txt'));
  });
});

test('real git: another worktree inside it, under an ignored folder, keeps it', async (t) => {
  await withRealWorktree(t, async (r) => {
    const inner = path.join(r.wt, '.claude', 'worktrees', 'agent-1');
    r.run(r.wt, 'worktree', 'add', '-q', '--detach', inner, 'HEAD');
    fs.writeFileSync(path.join(inner, 'notes.txt'), 'work');
    await keptForReal(r, /another worktree, .*agent-1, is inside it/, path.join(inner, 'notes.txt'));
  });
});

test('real git: a rebase stopped with an autostash keeps it, though its status is empty', async (t) => {
  await withRealWorktree(t, async (r) => {
    fs.writeFileSync(path.join(r.wt, '.gitignore'), 'node_modules\n.claude/\nmore\n');
    r.run(r.wt, '-c', 'sequence.editor=sed -i s/^pick/edit/', 'rebase', '-q', '-i', '--autostash', 'HEAD~1');
    assert.equal(r.run(r.wt, 'status', '--porcelain'), '', 'status is empty');
    await keptForReal(r, /a rebase is in progress/);
  });
});

test('real git: a merge, cherry-pick, revert or bisect in progress keeps it, though its status is empty', async (t) => {
  await withRealWorktree(t, async (r) => {
    r.run(r.repo, 'branch', 'side', 'HEAD~1');
    r.run(r.wt, 'switch', '-q', 'side');
    r.run(r.wt, 'commit', '-q', '--allow-empty', '-m', 'side');
    r.run(r.wt, 'switch', '-q', '--detach', 'main');
    const stopped = async (re, start, abort) => {
      start();
      assert.equal(r.run(r.wt, 'status', '--porcelain'), '', 'status is empty');
      await keptForReal(r, re);
      r.run(r.wt, ...abort);
    };
    await stopped(/a merge is in progress/, () => r.run(r.wt, 'merge', '-q', '--no-commit', '--no-ff', 'side'), ['merge', '--abort']);
    // A pick that comes to nothing stops, with nothing to show in status.
    await stopped(/a cherry-pick is in progress/, () => assert.throws(() => r.run(r.wt, 'cherry-pick', 'HEAD')), ['cherry-pick', '--abort']);
    r.run(r.wt, 'revert', '--no-edit', 'HEAD');
    r.run(r.wt, 'tag', 'reverted');
    await stopped(/a revert is in progress/, () => r.run(r.wt, 'revert', '--no-commit', 'HEAD~1'), ['revert', '--abort']);
    await stopped(/a bisect is in progress/, () => r.run(r.wt, 'bisect', 'start'), ['bisect', 'reset']);
    assert.equal((await removeWorktree(r.rec, r.d)).removed, true, 'with all of them ended it goes');
  });
});

test('real git: files marked skip-worktree or assume-unchanged keep it; those a sparse checkout left out do not', async (t) => {
  await withRealWorktree(t, async (r) => {
    for (const flag of ['skip-worktree', 'assume-unchanged']) {
      r.run(r.wt, 'update-index', `--${flag}`, 'a.txt');
      fs.writeFileSync(path.join(r.wt, 'a.txt'), 'edited');
      assert.equal(r.run(r.wt, 'status', '--porcelain'), '', 'status is empty');
      await keptForReal(r, /a\.txt is marked skip-worktree or assume-unchanged/);
      r.run(r.wt, 'update-index', `--no-${flag}`, 'a.txt');
      r.run(r.wt, 'checkout', '-q', '--', 'a.txt');
    }
    r.run(r.wt, 'sparse-checkout', 'set', '--no-cone', '/.gitignore');
    assert.match(r.run(r.wt, 'ls-files', '-v'), /^S a\.txt/m);
    assert.equal((await removeWorktree(r.rec, r.d)).removed, true);
  });
});

test("real git: a commit held only by the worktree's own refs/worktree/ keeps it", async (t) => {
  await withRealWorktree(t, async (r) => {
    const sha = r.run(r.wt, 'commit-tree', 'HEAD^{tree}', '-m', 'aside').trim();
    r.run(r.wt, 'update-ref', 'refs/worktree/aside', sha);
    await keptForReal(r, /refs of its own/);
  });
});

test('real git: a HEAD pushed under another name is asked about by that name, on a branch and detached', async (t) => {
  await withRealWorktree(t, async (r) => {
    r.run(r.repo, 'init', '-q', '--bare', `${r.repo}-origin.git`);
    r.run(r.repo, 'remote', 'add', 'origin', `${r.repo}-origin.git`);
    r.run(r.wt, 'push', '-q', 'origin', 'HEAD:refs/heads/other');
    const open = { ...r.d, gh: async (args) => (args[3] === 'other' ? '[{"number":1}]' : '[]') };
    assert.match((await removeWorktree(r.rec, open)).reason, /other has an open PR/);
    r.run(r.wt, 'switch', '-qc', 'foo');
    assert.match((await removeWorktree(r.rec, open)).reason, /other has an open PR/);
    assert.equal((await removeWorktree(r.rec, r.d)).removed, true);
    assert.deepEqual(new Set(r.gh), new Set(['other']));
  });
});

/** Adds a bare origin with `main` pushed, and a second clone of it, as another person's. */
function withOrigin(r) {
  const url = `${r.repo}-origin.git`;
  r.run(r.repo, 'init', '-q', '--bare', '-b', 'main', url);
  r.run(r.repo, 'remote', 'add', 'origin', url);
  r.run(r.repo, 'push', '-q', 'origin', 'main');
  const other = `${r.repo}-other`;
  r.run(r.repo, 'clone', '-q', url, other);
  const commit = (dir, name, subject = name) => {
    fs.writeFileSync(path.join(dir, name), name);
    r.run(dir, 'add', name);
    r.run(dir, 'commit', '-qm', subject);
  };
  return { url, other, commit };
}

test('real git: a branch with a never-pushed commit is kept; once it is on main it goes', async (t) => {
  await withRealWorktree(t, async (r) => {
    const { commit } = withOrigin(r);
    r.run(r.wt, 'switch', '-qc', 'foo');
    commit(r.wt, 'work');
    assert.match((await removeWorktree(r.rec, r.d)).reason, /a commit on no remote and no other branch, such as "work"/);
    // A commit with no message counts too.
    r.run(r.wt, 'commit', '-q', '--amend', '--allow-empty-message', '-m', '');
    assert.match((await removeWorktree(r.rec, r.d)).reason, /a commit on no remote/);
    r.run(r.repo, 'merge', '-q', '--no-ff', '-m', 'merge foo', 'foo');
    r.run(r.repo, 'push', '-q', 'origin', 'main');
    assert.equal((await removeWorktree(r.rec, r.d)).removed, true);
  });
});

test('real git: a branch squash-merged as "work (#7)", its remote branch pruned, goes', async (t) => {
  await withRealWorktree(t, async (r) => {
    const { other, commit } = withOrigin(r);
    r.run(r.wt, 'switch', '-qc', 'foo');
    commit(r.wt, 'work');
    r.run(r.wt, 'push', '-q', '-u', 'origin', 'foo');
    r.run(other, 'fetch', '-q');
    r.run(other, 'merge', '-q', '--squash', 'origin/foo');
    r.run(other, 'commit', '-qm', 'work (#7)');
    r.run(other, 'push', '-q', 'origin', 'main', ':foo');
    r.run(r.repo, 'fetch', '-q', '--prune');
    assert.equal(r.run(r.repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/foo'), '');
    assert.equal((await removeWorktree(r.rec, r.d)).removed, true);
  });
});

test('real git: an open PR whose branch moved past HEAD keeps it, detached and on a branch; a later branch of merged work does not', async (t) => {
  await withRealWorktree(t, async (r) => {
    const { other, commit } = withOrigin(r);
    commit(r.wt, 'work');
    r.run(r.wt, 'push', '-q', 'origin', 'HEAD:refs/heads/pushed');
    r.run(other, 'fetch', '-q');
    r.run(other, 'switch', '-q', 'pushed');
    commit(other, 'more');
    r.run(other, 'push', '-q', 'origin', 'pushed');
    r.run(r.repo, 'fetch', '-q');
    const open = (name) => ({ ...r.d, gh: async (args) => (r.gh.push(args[3]), args[3] === name ? '[{"number":1}]' : '[]') });
    assert.match((await removeWorktree(r.rec, open('pushed'))).reason, /pushed has an open PR/);
    r.run(r.wt, 'switch', '-qc', 'foo');
    assert.match((await removeWorktree(r.rec, open('pushed'))).reason, /pushed has an open PR/);
    // Merged; then someone else's branch from main, with an open PR, contains HEAD as well.
    r.run(other, 'switch', '-q', 'main');
    r.run(other, 'merge', '-q', '--no-ff', '-m', 'merge', 'pushed');
    r.run(other, 'push', '-q', 'origin', 'main', ':pushed');
    r.run(other, 'switch', '-qc', 'later');
    commit(other, 'later work');
    r.run(other, 'push', '-q', 'origin', 'later');
    r.run(r.repo, 'fetch', '-q', '--prune');
    r.gh.length = 0;
    assert.equal((await removeWorktree(r.rec, open('later'))).removed, true);
    assert.deepEqual(r.gh, [], 'no one else\'s PR is asked about');
  });
});

test('real git: a branch pushed by URL is kept as unpushed until its remote branch is known, then asked about', async (t) => {
  await withRealWorktree(t, async (r) => {
    const { url, commit } = withOrigin(r);
    r.run(r.wt, 'switch', '-qc', 'foo');
    commit(r.wt, 'work');
    r.run(r.wt, 'push', '-q', url, 'HEAD:refs/heads/by-url');
    const open = { ...r.d, gh: async (args) => (args[3] === 'by-url' ? '[{"number":1}]' : '[]') };
    // git 2.55 notes nothing of the push in refs/remotes; 2.56 does, when the URL is a remote's. Kept either way.
    const noted = r.run(r.repo, 'for-each-ref', 'refs/remotes/origin/by-url') !== '';
    assert.match((await removeWorktree(r.rec, open)).reason, noted ? /by-url has an open PR/ : /a commit on no remote/);
    r.run(r.repo, 'fetch', '-q', 'origin');
    assert.match((await removeWorktree(r.rec, open)).reason, /by-url has an open PR/);
    assert.equal((await removeWorktree(r.rec, r.d)).removed, true);
  });
});

test("an item's status is found in a vault of more than 500 items, as it is on disk now", async (t) => {
  const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
  const load = (p) => require(path.join(__dirname, '..', p));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa459-vault-'));
  let host;
  // In this order: deleting the folder while it is watched can start a watch on the temp folder that nothing closes,
  // and then this process never ends (SA-492).
  t.after(async () => {
    await host?.dispose();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const make = new (load(BUNDLED_HOST_PATH).VaultService)({ log: () => undefined });
  await make.init(root);
  await make.createProject({ key: 'DEMO', name: 'Synthetic' });
  await make.createItem({ project: 'DEMO', summary: 'Finished', priority: 'lowest' });
  await make.stopWatching();
  fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
  // The other 500 are copies of its file: creating each through the service would commit each.
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.name === '.git' ? [] : e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const first = files(root).find((f) => path.basename(f).startsWith('DEMO-1.'));
  const text = fs.readFileSync(first, 'utf8');
  for (let n = 2; n <= 501; n++) fs.writeFileSync(first.replace(/DEMO-1\./, `DEMO-${n}.`), text.replace(/DEMO-1\b/g, `DEMO-${n}`));
  host = new AgentVaultHost({
    load: () => ({ host: load(BUNDLED_HOST_PATH), rules: load(BUNDLED_RULES_PATH) }),
    folder: () => root,
    probe: { isDirectory: (p) => fs.existsSync(p) && fs.statSync(p).isDirectory(), isFile: (p) => fs.existsSync(p) && fs.statSync(p).isFile() },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  host.acquire();
  assert.equal((await host.whenSettled()).kind, 'open');
  // Closed on disk by another program; no waiting for the watcher.
  fs.writeFileSync(first, text.replace(/^status: .*$/m, 'status: done'));
  let snap;
  const spied = { snapshot: async () => (snap = await host.snapshot()) };
  const statuses = await freshStatuses(spied, ['DEMO-1', 'DEMO-2', 'DEMO-999']);
  assert.deepEqual([...statuses], [['DEMO-1', 'done'], ['DEMO-2', 'todo'], ['DEMO-999', undefined]]);
  assert.ok(isClosed(statuses.get('DEMO-1')) && !isClosed(statuses.get('DEMO-999')));
  assert.equal(snap.items.length, 501, 'the snapshot has every item');
});

test('real git: a removal stopped partway, with its .git gone, is said to be still listed until the folder goes', async (t) => {
  await withRealWorktree(t, async (r) => {
    fs.rmSync(path.join(r.wt, '.git'));
    await keptForReal(r, /^git still lists it but can no longer use it/, path.join(r.wt, 'a.txt'));
    fs.rmSync(r.wt, { recursive: true });
    assert.equal((await checkWorktree(r.rec, r.d)).gone, true, 'the record goes with the folder');
  });
});

test('real git: a junction git leaves behind is not said to be removed', { skip: process.platform !== 'win32' }, async (t) => {
  await withRealWorktree(t, async (r) => {
    const target = path.join(r.repo, 'node_modules');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.js'), 'x');
    fs.symlinkSync(target, path.join(r.wt, 'node_modules'), 'junction');
    const res = await removeWorktree(r.rec, r.d);
    // Whether this git deletes the junction or leaves it, the answer matches the folder, and the target is untouched.
    assert.equal(res.removed, !fs.existsSync(r.wt));
    if (!res.removed) assert.match(res.reason, /its folder is still there/);
    assert.ok(fs.existsSync(path.join(target, 'keep.js')));
  });
});
