'use strict';
// When a worktree Start a Worker made may be removed, and how (SA-459). Everything git, gh and the vault say is faked.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  checkWorktree,
  discardUnusedWorktree,
  isPathTooLong,
  namedLikeOurs,
  parseWorktreeList,
  readRecords,
  removeWorktree,
  withoutRecord,
  withRecord,
  WorkerWorktreeCleaner,
  REMOVE,
  REVIEW,
  DONT_ASK,
} = require('../out/workerWorktrees');

const REPO = path.resolve('/code/repo');
const WT = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
const REC = { path: WT, repo: REPO, key: 'DEMO-2', createdAt: 1 };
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

/** Deps whose answers `o` changes. `calls` has every git and gh call. */
function deps(o = {}) {
  const calls = { git: [], gh: [], removed: [] };
  const d = {
    git: async (args, cwd) => {
      calls.git.push({ args, cwd });
      const a = args.join(' ');
      if (a === 'worktree list --porcelain') {
        if (o.listFails) throw new Error('fatal: not a git repository');
        return o.listing ?? listing(o);
      }
      if (a === 'status --porcelain') return o.status ?? '';
      if (a === 'for-each-ref --format=%(refname) refs/remotes') return (o.remotes ?? ['refs/remotes/origin/main']).join('\n');
      if (a.startsWith('for-each-ref --format=%(upstream) %(upstream:remotename) refs/heads/')) return o.upstream ?? ' ';
      if (args[0] === 'rev-list' && args.includes('--format=%s')) return (o.own ?? []).map((s) => `commit ${'b'.repeat(40)}\n${s}`).join('\n');
      if (args[0] === 'rev-list') return o.unreferenced ?? '';
      if (args[0] === 'log') return (o.merged ?? []).join('\n');
      if (args[0] === 'worktree' && args[1] === 'remove') {
        calls.removed.push(args);
        if (o.removeFails && !(o.removeFailsOnce && calls.removed.length > 1)) throw o.removeFails;
        return '';
      }
      throw new Error(`unexpected git ${a}`);
    },
    gh: async (args, cwd) => {
      calls.gh.push({ args, cwd });
      if (o.ghFails) throw new Error(o.ghFails);
      return o.gh ?? '[]';
    },
    exists: (p) => !(o.missing ?? []).includes(p),
    itemStatus: async () => {
      if (o.vaultFails) throw new Error('the agent vault is not open');
      return o.noItem ? undefined : (o.itemStatus ?? 'done');
    },
    inUse: () => o.inUse,
    removeFolder: (p) => {
      calls.folder = p;
      if (o.folderFails) throw new Error('EBUSY');
    },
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
  assert.deepEqual(readRecords([REC, { path: 1 }, null, 'x']), [REC]);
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
  const unlisted = await keep({ listing: listing().split('\n\n')[0] }, /no longer has it/);
  assert.equal(unlisted.gone, true);
  assert.equal((await keep({ prunable: true }, /no longer has it/)).gone, true);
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
  const { d, calls } = deps({ branch: 'feat-x', own: ['Squashed in'], merged: ['Squashed in'] });
  assert.equal((await checkWorktree(REC, d)).remove, true);
  const revList = calls.git.find((c) => c.args[0] === 'rev-list');
  assert.deepEqual(revList.args, ['rev-list', '--no-merges', '--format=%s', 'HEAD', '--not', '--remotes', '--exclude=refs/heads/feat-x', '--branches']);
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
  assert.match(v.reason, /could not tell which branch feat-x's upstream/);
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
  assert.deepEqual(await removeWorktree(REC, d), { removed: true, how: 'git' });
  assert.deepEqual(calls.removed, [['worktree', 'remove', WT]]);
  for (const c of calls.git) assert.ok(!c.args.includes('--force') && !c.args.includes('-f'), `${c.args.join(' ')} forces`);
  const kept = deps({ status: '?? x\n' });
  const r = await removeWorktree(REC, kept.d);
  assert.equal(r.removed, false);
  assert.equal(kept.calls.removed.length, 0, 'a dirty worktree is not even tried');
});

test("git's refusal never reaches the fallback: untracked files, a lock, anything but a long path", async () => {
  for (const msg of ["fatal: '.claude/worktrees/x' contains modified or untracked files, use --force to delete it", 'fatal: cannot remove a locked working tree', 'fatal: Permission denied']) {
    const { d, calls } = deps({ removeFails: new Error(msg) });
    const r = await removeWorktree(REC, d);
    assert.equal(r.removed, false);
    assert.match(r.reason, /git worktree remove failed/);
    assert.equal(calls.folder, undefined, `${msg} deleted the folder`);
    assert.equal(calls.removed.length, 1);
  }
});

test('a path too long: checked again, the folder deleted, then only its registration removed', async () => {
  assert.equal(isPathTooLong(new Error('error: unable to unlink old \'x\': Filename too long')), true);
  assert.equal(isPathTooLong(Object.assign(new Error('x'), { code: 'ENAMETOOLONG' })), true);
  assert.equal(isPathTooLong(new Error('contains modified or untracked files')), false);
  const { d, calls } = deps({ removeFails: new Error("error: cannot delete 'node_modules/…': Filename too long"), removeFailsOnce: true });
  assert.deepEqual(await removeWorktree(REC, d), { removed: true, how: 'folder' });
  assert.equal(calls.folder, WT);
  assert.equal(calls.removed.length, 2);
  assert.equal(calls.git.filter((c) => c.args.join(' ') === 'status --porcelain').length, 2, 'checked again before the folder went');
  assert.ok(!calls.git.some((c) => c.args.includes('prune')), 'no git worktree prune');
  // The re-check finds something new: nothing deleted.
  let n = 0;
  const changing = deps({ removeFails: new Error('Filename too long') });
  const statusOnce = changing.d.git;
  changing.d.git = async (args, cwd) => (args.join(' ') === 'status --porcelain' && ++n > 1 ? '?? new.txt\n' : statusOnce(args, cwd));
  const r = await removeWorktree(REC, changing.d);
  assert.equal(r.removed, false);
  assert.equal(changing.calls.folder, undefined);
  const busy = deps({ removeFails: new Error('Filename too long'), folderFails: true });
  assert.match((await removeWorktree(REC, busy.d)).reason, /could not be deleted/);
});

test("a failed start's worktree goes only while it holds just what was checked out", async () => {
  const run = async (o) => {
    const { d, calls } = deps(o);
    return { ok: await discardUnusedWorktree(REPO, WT, d.git), calls };
  };
  let r = await run({});
  assert.equal(r.ok, true);
  assert.deepEqual(r.calls.removed, [['worktree', 'remove', WT]]);
  for (const o of [{ branch: 'made-a-branch' }, { locked: true }, { status: '?? x\n' }, { unreferenced: `${'c'.repeat(40)}\n` }, { listing: listing().split('\n\n')[0] }, { listFails: true }]) {
    r = await run(o);
    assert.equal(r.ok, false, JSON.stringify(o));
    assert.equal(r.calls.removed.length, 0, JSON.stringify(o));
  }
});

// ---------- the offer and the command ----------

function cleaner(o = {}) {
  const { d, calls } = deps(o);
  let list = o.records ?? [REC];
  calls.toast = [];
  calls.info = [];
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
    log: () => undefined,
  });
  return { c, calls, list: () => list };
}

test('the toast offers a closed, clean worktree once per window, and removes nothing without a click', async () => {
  const { c, calls } = cleaner();
  await c.offer(new Set(['DEMO-2']));
  assert.equal(calls.toast.length, 1);
  assert.match(calls.toast[0].m, /The worker worktree for DEMO-2 \(done\) has no uncommitted changes and no open PR\. Remove it\?/);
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

test('two worktrees are offered in one toast', async () => {
  const other = { ...REC, key: 'DEMO-6', path: path.join(REPO, '.claude', 'worktrees', 'worker-demo-6-def456') };
  const { c, calls } = cleaner({
    records: [REC, other],
    listing: `${listing()}\nworktree ${other.path.replace(/\\/g, '/')}\nHEAD ${SHA}\ndetached\n`,
    itemStatus: 'disregard',
  });
  await c.offer(new Set(['DEMO-2', 'DEMO-6']));
  assert.equal(calls.toast.length, 1);
  assert.match(calls.toast[0].m, /worktrees for DEMO-2 \(disregarded\) and DEMO-6 \(disregarded\) .* Remove them\?/);
});

test('the command picks among the removable ones, says why the others are kept, and drops gone records', async () => {
  const gone = { ...REC, key: 'DEMO-7', path: path.join(REPO, '.claude', 'worktrees', 'worker-demo-7-aaaaaa') };
  const dirty = deps({ status: '?? x\n' });
  let t = cleaner({ records: [REC, gone] });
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
