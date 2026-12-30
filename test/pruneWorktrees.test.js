const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '../scripts/prune-worktrees.mjs')).href);

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function commit(cwd, file, text, subject) {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', subject);
}

/** A main checkout and its origin, made once and copied for each test: starting git is slow on a busy Windows machine. */
let template;
function makeTemplate() {
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-wt-'));
  const root = path.join(template, 'main');
  git(template, 'init', '--bare', '-b', 'dev', 'origin.git');
  git(template, 'init', '-b', 'dev', root);
  git(root, 'remote', 'add', 'origin', path.join(template, 'origin.git'));
  commit(root, 'a.txt', 'a', 'First commit');
  git(root, 'push', 'origin', 'dev');
  fs.mkdirSync(path.join(root, '.claude', 'worktrees'), { recursive: true });
}
test.after(() => template && fs.rmSync(template, { recursive: true, force: true }));

/** A main checkout with an origin that has dev, plus a .claude/worktrees folder. No network. */
function makeRepo() {
  if (!template) makeTemplate();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-wt-'));
  fs.cpSync(template, base, { recursive: true });
  const root = path.join(base, 'main');
  git(root, 'remote', 'set-url', 'origin', path.join(base, 'origin.git'));
  const add = (name, branch) => {
    const p = path.join(root, '.claude', 'worktrees', name);
    git(root, 'worktree', 'add', '-b', branch, p, 'origin/dev');
    return p;
  };
  return { base, root, add };
}

const byBranch = (plan, branch) => plan.worktrees.find((w) => w.branch === branch);

test('plan keeps dirty, open-PR and unmerged worktrees and unknown files, and removes a merged one and an empty folder', async () => {
  const { planPrune } = await load();
  const { base, root, add } = makeRepo();
  try {
    const dirty = add('agent-dirty', 'dirty');
    fs.writeFileSync(path.join(dirty, 'a.txt'), 'changed');

    add('agent-open', 'has-open-pr');

    const unmerged = add('agent-unmerged', 'unmerged');
    commit(unmerged, 'u.txt', 'u', 'Work nobody has merged');

    const merged = add('agent-merged', 'merged-work');
    commit(merged, 'm.txt', 'm', 'Work that landed');
    // The same change reaches origin/dev through another commit (a rebased PR, or an earlier copy of the work).
    commit(root, 'm.txt', 'm', 'Work that landed, in other words');
    git(root, 'push', 'origin', 'dev');

    const clean = add('agent-clean', 'clean-branch');

    const orphan = path.join(root, '.claude', 'worktrees', 'agent-orphan');
    fs.mkdirSync(orphan);
    fs.writeFileSync(path.join(orphan, 'x.txt'), 'x');
    fs.writeFileSync(path.join(root, '.claude', 'worktrees', 'old.log'), 'log');
    const empty = path.join(root, '.claude', 'worktrees', 'agent-empty');
    fs.mkdirSync(empty);

    const plan = planPrune({ root, cwd: root, minAgeHours: 0, openBranches: new Set(['has-open-pr']) });

    assert.equal(byBranch(plan, 'dirty').action, 'keep');
    assert.match(byBranch(plan, 'dirty').reason, /uncommitted/);
    assert.equal(byBranch(plan, 'has-open-pr').action, 'keep');
    assert.match(byBranch(plan, 'has-open-pr').reason, /open PR/);
    assert.equal(byBranch(plan, 'unmerged').action, 'keep');
    assert.match(byBranch(plan, 'unmerged').reason, /unpushed/);
    assert.equal(byBranch(plan, 'merged-work').action, 'remove');
    assert.equal(byBranch(plan, 'clean-branch').action, 'remove');

    const orphans = Object.fromEntries(plan.orphans.map((o) => [path.basename(o.path), o]));
    assert.equal(orphans['agent-empty'].action, 'remove');
    assert.equal(orphans['agent-orphan'].action, 'keep');
    assert.match(orphans['agent-orphan'].reason, /not empty/);
    assert.equal(orphans['agent-orphan'].kind, 'folder');
    assert.equal(orphans['old.log'].action, 'keep');
    assert.equal(orphans['old.log'].kind, 'file');

    const br = Object.fromEntries(plan.branches.map((b) => [b.name, b.action]));
    assert.equal(br['merged-work'], 'remove');
    assert.equal(br['clean-branch'], 'remove');
    assert.equal(br['dirty'], undefined);

    // A dry run, which is all planPrune is, changed nothing on disk.
    for (const p of [dirty, unmerged, merged, clean, orphan]) assert.ok(fs.existsSync(p));
    assert.ok(fs.existsSync(path.join(root, '.claude', 'worktrees', 'old.log')));

    // Applying it removes the removable and only those.
    const logs = [];
    const result = applyOf(await load(), plan, logs);
    assert.equal(result.removed, 3); // two worktrees and one empty folder
    assert.deepEqual(result.stayed, []);
    assert.ok(!fs.existsSync(merged));
    assert.ok(!fs.existsSync(clean));
    assert.ok(!fs.existsSync(empty));
    assert.equal(fs.readFileSync(path.join(orphan, 'x.txt'), 'utf8'), 'x');
    assert.ok(fs.existsSync(path.join(root, '.claude', 'worktrees', 'old.log')));
    assert.ok(fs.existsSync(dirty) && fs.existsSync(unmerged));
    assert.ok(fs.existsSync(path.join(root, '.claude', 'worktrees', 'agent-open')));
    const left = git(root, 'branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean);
    assert.ok(!left.includes('merged-work') && !left.includes('clean-branch'));
    assert.ok(left.includes('dirty') && left.includes('unmerged') && left.includes('has-open-pr'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a worktree branch with commits only on a remote is removable, and a locked one is kept', async () => {
  const { planPrune } = await load();
  const { base, root, add } = makeRepo();
  try {
    const pushed = add('agent-pushed', 'pushed');
    commit(pushed, 'p.txt', 'p', 'Pushed but unmerged');
    git(pushed, 'push', 'origin', 'pushed');
    const locked = add('agent-locked', 'locked-one');
    git(root, 'worktree', 'lock', locked);
    const plan = planPrune({ root, cwd: root, minAgeHours: 0, openBranches: new Set() });
    assert.equal(byBranch(plan, 'pushed').action, 'remove');
    assert.equal(byBranch(plan, 'locked-one').action, 'keep');
    assert.match(byBranch(plan, 'locked-one').reason, /locked/);
    git(root, 'worktree', 'unlock', locked);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('an untracked file that is not gitignored keeps a worktree, a gitignored one alone does not', async () => {
  const { planPrune } = await load();
  const { base, root, add } = makeRepo();
  try {
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), 'node_modules/\n');
    const fresh = add('agent-newfile', 'newfile');
    fs.writeFileSync(path.join(fresh, 'brand-new.txt'), 'not committed yet');
    const ignored = add('agent-ignored', 'ignored-only');
    fs.mkdirSync(path.join(ignored, 'node_modules'));
    fs.writeFileSync(path.join(ignored, 'node_modules', 'dep.js'), 'x');
    const plan = planPrune({ root, cwd: root, minAgeHours: 0, openBranches: new Set() });
    assert.equal(byBranch(plan, 'newfile').action, 'keep');
    assert.match(byBranch(plan, 'newfile').reason, /untracked/);
    assert.equal(byBranch(plan, 'ignored-only').action, 'remove');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a worktree changed within --min-age-hours is kept, an older one is not', async () => {
  const { planPrune } = await load();
  const { base, root, add } = makeRepo();
  try {
    add('agent-young', 'young');
    const hour = 3600000;
    const young = planPrune({ root, cwd: root, openBranches: new Set() }); // default 6 hours, just created
    assert.equal(byBranch(young, 'young').action, 'keep');
    assert.match(byBranch(young, 'young').reason, /min-age-hours 6/);
    const sameDay = planPrune({ root, cwd: root, now: Date.now() + 5 * hour, openBranches: new Set() });
    assert.equal(byBranch(sameDay, 'young').action, 'keep');
    const later = planPrune({ root, cwd: root, now: Date.now() + 7 * hour, openBranches: new Set() });
    assert.equal(byBranch(later, 'young').action, 'remove');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

const write = (dir, name, text = 'work') => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const listed = (root) => git(root, 'worktree', 'list', '--porcelain');
const branchesOf = (root) => git(root, 'branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean);
const HOUR = 3600000;

/** Runs `body` on a new repo with node_modules/ gitignored. `plan()` has no minimum age and no open PR unless told so. */
async function withRepo(body) {
  const mod = await load();
  const { base, root, add } = makeRepo();
  try {
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), 'node_modules/\n');
    const plan = (more) => mod.planPrune({ root, cwd: root, minAgeHours: 0, openBranches: new Set(), ...more });
    await body({ mod, base, root, add, plan });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('a worktree that changed after the plan was made stays, with its branch', () =>
  withRepo(({ mod, base, root, add, plan }) => {
    const outside = path.join(base, 'outside');
    write(outside, 'f.txt');
    const aside = path.join(base, 'aside');
    // Each: what happens to the worktree at `p` after the plan, why it stays, and the file that must still be there.
    const cases = {
      saved: { change: (p) => write(p, 'new.txt'), reason: /uncommitted changes, or untracked/, left: (p) => read(p, 'new.txt') },
      locked: {
        change: (p) => {
          git(root, 'worktree', 'lock', p);
          write(p, 'a.txt', 'work');
        },
        reason: /^locked$/,
        left: (p) => read(p, 'a.txt'),
      },
      committed: { change: (p) => commit(p, 'c.txt', 'work', 'Work after the plan'), reason: /unpushed commit/, left: (p) => read(p, 'c.txt') },
      switched: { change: (p) => git(p, 'switch', '-c', 'taken-over'), reason: /changed after the plan/ },
      // Another agent's, at the same path and commit and on the same branch.
      remade: {
        change: (p) => {
          git(root, 'worktree', 'remove', p);
          git(root, 'worktree', 'add', p, 'remade');
        },
        reason: /changed after the plan/,
      },
      moved: {
        change: (p) => {
          git(root, 'worktree', 'move', p, `${p}-to`);
          write(`${p}-to`, 'a.txt', 'work');
          write(p, 'other.txt');
        },
        reason: /no longer has it as a worktree/,
        left: (p) => read(`${p}-to`, 'a.txt') && read(p, 'other.txt'),
      },
      junction: {
        change: (p) => {
          write(p, 'node_modules/dep/index.js');
          fs.symlinkSync(outside, path.join(p, 'node_modules', 'link'), 'junction');
        },
        reason: /a link in it, node_modules\/link, leads outside/,
        left: (p) => read(p, 'node_modules/dep/index.js') && read(outside, 'f.txt'),
      },
      replaced: {
        change: (p) => {
          fs.renameSync(p, aside);
          write(aside, 'node_modules/x.js');
          fs.symlinkSync(aside, p, 'junction');
        },
        reason: /leads through a link/,
        left: () => read(aside, 'node_modules/x.js'),
      },
    };
    for (const name of Object.keys(cases)) cases[name].path = add(`agent-${name}`, name);
    const same = add('agent-same', 'same');
    const made = plan();
    for (const w of made.worktrees) assert.equal(w.action, 'remove', `${w.branch}: ${w.reason}`);
    for (const c of Object.values(cases)) c.change(c.path);

    const logs = [];
    const r = mod.applyPlan(made, { log: (m) => logs.push(m) });
    const branches = branchesOf(root);
    for (const [name, c] of Object.entries(cases)) {
      assert.ok(fs.existsSync(c.path), `${name} was deleted`);
      if (c.left) assert.equal(c.left(c.path), 'work', name);
      const stayed = r.stayed.find((x) => x.kind === 'worktree' && path.basename(x.path) === `agent-${name}`);
      assert.match(stayed?.reason ?? 'removed', c.reason, name);
      assert.ok(logs.some((l) => l.startsWith('kept worktree ') && l.includes(`agent-${name}: `)), name);
      assert.ok(listed(root).includes(`agent-${name}`), name);
      assert.ok(branches.includes(name), name);
    }
    // The one nothing happened to is gone, and its branch.
    assert.equal(r.removed, 1);
    assert.ok(!fs.existsSync(same) && !branches.includes('same'));
    fs.unlinkSync(cases.replaced.path);
    fs.unlinkSync(path.join(cases.junction.path, 'node_modules', 'link'));
  }));

test('a file saved between the last check and the removal is found by git, and nothing deletes the folder then', () =>
  withRepo(({ mod, root, add, plan }) => {
    const p = add('agent-done', 'done-work');
    // The setting that hides untracked files must not hide it from git's own check either.
    git(root, 'config', 'status.showUntrackedFiles', 'no');
    const calls = [];
    const run = (args) => {
      calls.push(args);
      write(p, 'late.txt');
      return git(root, ...args);
    };
    const r = mod.applyPlan(plan(), { git: run });
    assert.equal(r.removed, 0);
    assert.match(r.stayed[0].reason, /git worktree remove failed/);
    assert.equal(read(p, 'late.txt'), 'work');
    assert.equal(calls.length, 1);
    assert.ok(!calls[0].includes('--force'));
    assert.ok(listed(root).includes('agent-done') && branchesOf(root).includes('done-work'));
  }));

test('a worktree used, or given an open PR, after the plan stays, and so does one whose PR cannot be checked', () =>
  withRepo(({ mod, root, add, plan }) => {
    const p = add('agent-done', 'done-work');
    let openBranches = () => new Set();
    const now = Date.now() + 7 * HOUR;
    const made = plan({ minAgeHours: 6, now, openBranches: () => openBranches() });
    assert.equal(made.worktrees[0].action, 'remove');
    const stays = (reason) => {
      const r = mod.applyPlan(made);
      assert.match(r.stayed[0]?.reason ?? 'removed', reason);
      assert.equal(r.removed + r.branchesDeleted, 0);
    };
    openBranches = () => new Set(['done-work']);
    stays(/open PR on done-work/);
    openBranches = () => {
      throw new Error('gh is not signed in');
    };
    stays(/could not inspect it \(gh is not signed in\)/);
    openBranches = () => new Set();
    fs.utimesSync(p, new Date(now), new Date(now));
    stays(/min-age-hours 6/);
    assert.ok(listed(root).includes('agent-done') && branchesOf(root).includes('done-work'));
  }));

test('work that git status does not show, or that is not in the worktree itself, keeps it', () =>
  withRepo(({ mod, root, add, plan }) => {
    git(root, 'config', 'status.showUntrackedFiles', 'no');
    const untracked = add('agent-untracked', 'untracked');
    write(untracked, 'new.txt');
    const flagged = add('agent-flagged', 'flagged');
    git(flagged, 'update-index', '--assume-unchanged', 'a.txt');
    write(flagged, 'a.txt');
    const rebasing = add('agent-rebasing', 'rebasing');
    fs.mkdirSync(path.join(git(rebasing, 'rev-parse', '--absolute-git-dir').trim(), 'rebase-merge'));
    const outer = add('agent-outer', 'outer');
    const inner = path.join(outer, 'node_modules', 'inner');
    git(root, 'worktree', 'add', '-b', 'inner', inner, 'origin/dev');
    write(inner, 'a.txt');
    const holder = add('agent-holder', 'holder');
    const repo = path.join(holder, 'node_modules', 'repo');
    git(root, 'init', repo);
    write(repo, 'x.txt');

    const made = plan();
    const reasons = { untracked: /untracked/, flagged: /a\.txt is marked/, rebasing: /a rebase is in progress/, inner: /uncommitted/, outer: /another worktree is inside it, at node_modules\/inner/, holder: /another repo or worktree is inside it, at node_modules\/repo/ };
    for (const [branch, reason] of Object.entries(reasons)) {
      assert.equal(byBranch(made, branch).action, 'keep', branch);
      assert.match(byBranch(made, branch).reason, reason);
    }
    assert.equal(mod.applyPlan(made).removed, 0);
    for (const [dir, file] of [[untracked, 'new.txt'], [flagged, 'a.txt'], [inner, 'a.txt'], [repo, 'x.txt']]) assert.equal(read(dir, file), 'work');
  }));

test('a worktree whose .git file is missing is kept with the edit in it, and only a registration with nothing left in it goes', () =>
  withRepo(({ mod, root, add, plan }) => {
    const broken = add('agent-broken', 'broken');
    write(broken, 'a.txt');
    fs.rmSync(path.join(broken, '.git'));
    const gone = (name) => {
      const p = add(`agent-${name}`, name);
      return { p, drop: () => fs.rmSync(p, { recursive: true }) };
    };
    gone('gone').drop();
    const staged = gone('staged');
    write(staged.p, 'a.txt');
    git(staged.p, 'add', 'a.txt');
    staged.drop();
    const locked = gone('locked');
    git(root, 'worktree', 'lock', locked.p);
    locked.drop();
    const back = gone('back');
    fs.renameSync(back.p, `${root}-aside`);

    const made = plan();
    assert.equal(byBranch(made, 'gone').action, 'remove');
    assert.equal(byBranch(made, 'back').action, 'remove');
    for (const [branch, reason] of [['broken', /its folder is still there/], ['staged', /staged changes/], ['locked', /locked/]]) {
      assert.equal(byBranch(made, branch).action, 'keep', branch);
      assert.match(byBranch(made, branch).reason, reason);
    }
    fs.renameSync(`${root}-aside`, back.p);
    const r = mod.applyPlan(made);
    assert.equal(r.removed, 1);
    assert.equal(read(broken, 'a.txt'), 'work');
    // Clearing one registration leaves the others, which git worktree prune would not.
    const list = listed(root);
    assert.ok(!list.includes('agent-gone'));
    for (const name of ['broken', 'staged', 'locked', 'back']) assert.ok(list.includes(`agent-${name}`), name);
    assert.deepEqual(branchesOf(root).sort(), ['back', 'broken', 'dev', 'locked', 'staged']);
  }));

test('a path that differs only in case is the same worktree only when the disk says so', () =>
  withRepo(({ mod, add, plan }) => {
    const p = add('agent-done', 'done-work');
    const other = path.join(path.dirname(p), 'AGENT-DONE');
    if (fs.existsSync(other)) {
      // Case is ignored here: the folder's new spelling is not an unknown folder.
      write(p, 'new.txt');
      fs.renameSync(p, other);
      const made = plan();
      assert.deepEqual(made.orphans, []);
      assert.match(made.worktrees[0].reason, /untracked/);
      assert.equal(mod.applyPlan(made).removed, 0);
      assert.equal(read(other, 'new.txt'), 'work');
      return;
    }
    write(other, 'x.txt');
    const made = plan();
    assert.deepEqual(made.orphans.map((o) => o.action), ['keep']);
    mod.applyPlan(made);
    assert.ok(!fs.existsSync(p));
    assert.equal(read(other, 'x.txt'), 'work');
  }));

test('an empty unknown folder stays when it is new or got a file after the plan, and a branch when it got a commit or a worktree', () =>
  withRepo(({ mod, base, root, plan }) => {
    const dir = path.join(root, '.claude', 'worktrees', 'agent-new');
    fs.mkdirSync(dir);
    git(root, 'branch', 'worktree-agent-one', 'origin/dev');
    git(root, 'branch', 'worktree-agent-two', 'origin/dev');
    assert.match(plan({ minAgeHours: 6 }).orphans[0].reason, /^empty, but changed .*min-age-hours 6/);
    const made = plan();
    assert.deepEqual([...made.orphans, ...made.branches].map((x) => x.action), ['remove', 'remove', 'remove']);
    write(dir, 'x.txt');
    const elsewhere = path.join(base, 'elsewhere');
    git(root, 'worktree', 'add', elsewhere, 'worktree-agent-one');
    commit(elsewhere, 'n.txt', 'n', 'New work');
    git(elsewhere, 'switch', '--ignore-other-worktrees', 'worktree-agent-two');
    const r = mod.applyPlan(made);
    assert.deepEqual(r.stayed.map((x) => x.name ?? path.basename(x.path)), ['agent-new', 'worktree-agent-one', 'worktree-agent-two']);
    assert.match(r.stayed[1].reason, /not on a remote or merged/);
    assert.equal(r.removed + r.branchesDeleted, 0);
    assert.equal(read(dir, 'x.txt'), 'work');
    assert.deepEqual(branchesOf(root).sort(), ['dev', 'worktree-agent-one', 'worktree-agent-two']);
  }));

test('a never-pushed commit keeps its worktree and branch unless its change is upstream, whatever its subject or message', () =>
  withRepo(({ mod, root, add, plan }) => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`);
    commit(root, 'list.txt', lines.join(''), 'Add a list');
    commit(root, 'img.bin', Buffer.from([0, 1, 2]), 'Add a picture');
    git(root, 'push', 'origin', 'dev');
    git(root, 'fetch', 'origin');
    const detached = (name) => {
      const p = add(`agent-${name}`, name);
      git(p, 'switch', '--detach');
      git(root, 'branch', '-D', name);
      return p;
    };
    const kept = {};
    const keep = (name, p, reason) => (kept[name] = { p, reason, head: git(p, 'rev-parse', 'HEAD').trim() });

    const subject = add('agent-subject', 'subject');
    commit(subject, 'other.txt', 'mine', 'Fix tests');
    keep('subject', subject, /1 unpushed commit\(s\) not merged, e\.g\. [0-9a-f]{9} "Fix tests"/);
    const space = add('agent-space', 'space');
    commit(space, 'fix.txt', 'if a:\n    b\n', 'Fix tests');
    keep('space', space, /unpushed/);
    const binary = add('agent-binary', 'binary');
    commit(binary, 'img.bin', Buffer.from([0, 1, 3]), 'New picture');
    keep('binary', binary, /unpushed/);
    const silent = add('agent-silent', 'silent');
    write(silent, 's.txt');
    git(silent, 'add', 's.txt');
    git(silent, 'commit', '--allow-empty-message', '-m', '');
    keep('silent', silent, /unpushed commit.*\(no message\)/);
    const edited = add('agent-edited', 'edited');
    // Its own commit is upstream too, so only the merge can hold it back.
    const rebased = add('agent-rebased', 'rebased');
    const copy = detached('copy');
    // Each has its own subject, or they would be one commit when made within the same second.
    for (const p of [edited, rebased, copy]) commit(p, 'list.txt', lines.with(20, 'changed\n').join(''), `Change the list in ${path.basename(p)}`);
    const reset = add('agent-reset', 'reset');
    commit(reset, 'r.txt', 'work', 'Dropped by a reset');
    const dropped = git(reset, 'rev-parse', 'HEAD').trim();
    git(reset, 'reset', '--hard', 'origin/dev');
    keep('reset', reset, /only its reflog still has.*"Dropped by a reset"/);
    const left = detached('left');
    commit(left, 'l.txt', 'work', 'Left behind');
    git(left, 'switch', '--detach', 'origin/dev');
    keep('left', left, /only its reflog still has.*"Left behind"/);
    const pushed = add('agent-pushed', 'pushed');
    commit(pushed, 'p.txt', 'p', 'On a remote');
    git(pushed, 'push', 'origin', 'pushed');
    // A branch in no worktree, whose own reflog is all that has a commit.
    const away = add('agent-away', 'worktree-agent-away');
    commit(away, 'w.txt', 'work', 'Only in the reflog of a branch');
    git(away, 'reset', '--hard', 'origin/dev');
    git(root, 'worktree', 'remove', away);

    // Upstream: the same subject with another change, another white space, and the change to the list further down.
    commit(root, 'fix.txt', 'if a:\n  b\n', 'Fix tests');
    commit(root, 'img.bin', Buffer.from([0, 1, 4]), 'New picture');
    commit(root, 'list.txt', ['new first line\n', ...lines].join(''), 'Add a line at the top');
    commit(root, 'list.txt', ['new first line\n', ...lines.with(20, 'changed\n')].join(''), 'Change the list (#12)');
    git(root, 'push', 'origin', 'dev');

    git(edited, 'merge', '--no-commit', 'origin/pushed');
    write(edited, 'by-hand.txt');
    git(edited, 'add', 'by-hand.txt');
    git(edited, 'commit', '-m', 'Merge with an edit');
    keep('edited', edited, /1 unpushed commit.*"Merge with an edit"/);
    keep('copy', copy, /1 commit\(s\) that no branch or tag has/);
    // What a reviewer leaves behind: a test merge, with nothing added by hand.
    const tested = detached('tested');
    git(tested, 'merge', '--no-ff', '-m', 'Test merge', 'origin/pushed');

    const made = plan();
    const at = (p) => made.worktrees.find((w) => path.basename(w.path) === path.basename(p));
    for (const [name, k] of Object.entries(kept)) {
      assert.equal(at(k.p).action, 'keep', name);
      assert.match(at(k.p).reason, k.reason, name);
    }
    for (const p of [rebased, pushed, tested]) assert.equal(at(p).action, 'remove', `${path.basename(p)}: ${at(p).reason}`);
    assert.match(made.branches.find((b) => b.name === 'worktree-agent-away').reason, /only its reflog still has/);

    const r = mod.applyPlan(made);
    assert.deepEqual([r.removed, r.branchesDeleted, r.stayed, r.partly], [3, 2, [], []]);
    for (const [name, k] of Object.entries(kept)) assert.equal(git(k.p, 'rev-parse', 'HEAD').trim(), k.head, name);
    assert.ok(git(reset, 'reflog', '--format=%H').includes(dropped));
    assert.deepEqual(branchesOf(root).filter((b) => !b.startsWith('(')).sort(), ['binary', 'dev', 'edited', 'reset', 'silent', 'space', 'subject', 'worktree-agent-away']);
  }));

test('the same edit at another place in a file is not upstream, a copy that moved down is, and one git cannot judge stays', () =>
  withRepo(({ mod, root, add, plan }) => {
    // Six blocks that differ only in their name, which is too far from the edit to be in its diff.
    const blocks = (...edited) => Array.from({ length: 6 }, (_, i) => `[block ${i + 1}]\na\nb\nc\ntimeout ${edited.includes(i + 1) ? 9 : 1}\nd\ne\nf\n`).join('');
    commit(root, 'cfg.txt', blocks(), 'Add the settings');
    git(root, 'push', 'origin', 'dev');
    git(root, 'fetch', 'origin');
    const elsewhere = add('agent-elsewhere', 'elsewhere');
    commit(elsewhere, 'cfg.txt', blocks(2), 'Wait longer in block 2');
    const head = git(elsewhere, 'rev-parse', 'HEAD').trim();
    const moved = add('agent-moved', 'moved');
    commit(moved, 'cfg.txt', blocks(5), 'Wait longer in block 5');
    // A commit with no parent, which adds the same file as the first one in origin/dev.
    const parentless = add('agent-parentless', 'parentless');
    git(parentless, 'switch', '--orphan', 'orphan');
    commit(parentless, 'a.txt', 'a', 'Start over');
    git(root, 'branch', '-D', 'parentless');

    const top = 'one\ntwo\nthree\n';
    commit(root, 'cfg.txt', top + blocks(), 'Add lines at the top');
    commit(root, 'cfg.txt', top + blocks(5), 'Raise a timeout (#12)');
    git(root, 'push', 'origin', 'dev');

    const made = plan();
    assert.match(byBranch(made, 'elsewhere').reason, /1 unpushed commit\(s\) not merged.*"Wait longer in block 2"/);
    assert.match(byBranch(made, 'orphan').reason, /1 unpushed commit\(s\) not merged.*"Start over"/);
    assert.equal(byBranch(made, 'moved').action, 'remove', byBranch(made, 'moved').reason);

    // merge-tree stops at this setting, and the commands before it do not read it.
    git(root, 'config', 'merge.conflictStyle', 'no-such-style');
    assert.match(byBranch(plan(), 'moved').reason, /1 unpushed commit\(s\) not merged.*"Wait longer in block 5"/);
    git(root, 'config', '--unset', 'merge.conflictStyle');

    const r = mod.applyPlan(made);
    assert.deepEqual([r.removed, r.branchesDeleted, r.stayed], [1, 1, []]);
    assert.equal(git(elsewhere, 'rev-parse', 'HEAD').trim(), head);
    assert.deepEqual(branchesOf(root).sort(), ['dev', 'elsewhere', 'orphan']);
  }));

test('a commit made on a detached HEAD while its folder is looked through keeps the worktree', () =>
  withRepo(({ mod, root, add, plan }) => {
    const p = add('agent-late', 'late');
    git(p, 'switch', '--detach');
    const made = plan();
    assert.equal(made.worktrees[0].action, 'remove');
    const real = fs.readdirSync;
    let done = false;
    fs.readdirSync = (dir, ...rest) => {
      const list = real(dir, ...rest);
      if (!done && path.basename(String(dir)) === 'agent-late') {
        done = true;
        commit(p, 'late.txt', 'work', 'Made just now');
      }
      return list;
    };
    syncBuiltinESMExports();
    try {
      const r = mod.applyPlan(made);
      assert.ok(done);
      assert.match(r.stayed[0]?.reason ?? 'removed', /a commit was made or checked out in it just now/);
    } finally {
      fs.readdirSync = real;
      syncBuiltinESMExports();
    }
    assert.equal(read(p, 'late.txt'), 'work');
    assert.ok(listed(root).includes('agent-late'));
  }));

test('a worktree git could delete only in part is not called kept, and its merged branch goes', { skip: process.platform !== 'win32' && 'only Windows keeps a folder a program runs in' }, () =>
  withRepo(async ({ mod, root, add, plan }) => {
    const p = add('agent-busy', 'busy');
    const made = plan();
    const child = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: p, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise((resolve) => child.stdout.once('data', resolve));
      const logs = [];
      const r = applyOf(mod, made, logs);
      assert.deepEqual([r.removed, r.stayed, r.partly.length, r.branchesDeleted], [0, [], 1, 1]);
      assert.match(logs[0], /^partly removed .*agent-busy: git deleted part of it and then failed \(.+\), and no longer has it/);
      assert.ok(!logs.some((l) => l.startsWith('kept')));
      assert.ok(fs.existsSync(p) && !listed(root).includes('agent-busy') && !branchesOf(root).includes('busy'));
    } finally {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await closed;
    }
  }));

test('a second --delete stops while one is running, a stopped one is taken over, and what is already gone is not called kept', () =>
  withRepo(({ mod, root, add, plan }) => {
    const p = add('agent-done', 'done-work');
    const made = plan();
    const lock = path.join(root, '.git', 'prune-worktrees.lock');
    const run = () => spawnSync(process.execPath, [path.join(__dirname, '../scripts/prune-worktrees.mjs'), '--delete', '--no-gh', '--no-fetch', '--min-age-hours', '0'], { cwd: root, encoding: 'utf8' });
    fs.writeFileSync(lock, String(process.pid));
    const second = run();
    assert.equal(second.status, 1);
    assert.match(second.stderr, new RegExp(`Another --delete is running \\(process ${process.pid}\\), so nothing was done`));
    assert.ok(fs.existsSync(p) && fs.existsSync(lock));

    fs.writeFileSync(lock, String(spawnSync(process.execPath, ['-e', '']).pid));
    const next = run();
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stdout, /Removed 1 worktree/);
    assert.deepEqual([fs.existsSync(p), fs.existsSync(lock)], [false, false]);

    // The plan of a session that did not know.
    const logs = [];
    const r = applyOf(mod, made, logs);
    assert.deepEqual([r.removed, r.partly], [0, []]);
    assert.match(logs[0], /^already gone: worktree .*agent-done/);
    assert.ok(!r.stayed.some((x) => x.kind === 'worktree'));
    assert.deepEqual(logs.slice(1), ['already gone: branch done-work']);
  }));

function applyOf(mod, plan, logs) {
  return mod.applyPlan(plan, { log: (m) => logs.push(m) });
}
