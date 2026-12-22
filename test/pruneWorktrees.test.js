const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '../scripts/prune-worktrees.mjs')).href);

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function commit(cwd, file, text, subject) {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', subject);
}

/** A main checkout with an origin that has dev, plus a .claude/worktrees folder. No network. */
function makeRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-wt-'));
  const origin = path.join(base, 'origin.git');
  const root = path.join(base, 'main');
  git(base, 'init', '--bare', '-b', 'dev', origin);
  git(base, 'clone', origin, root);
  git(root, 'switch', '-c', 'dev');
  commit(root, 'a.txt', 'a', 'First commit');
  git(root, 'push', 'origin', 'dev');
  fs.mkdirSync(path.join(root, '.claude', 'worktrees'), { recursive: true });
  const add = (name, branch) => {
    const p = path.join(root, '.claude', 'worktrees', name);
    git(root, 'worktree', 'add', '-b', branch, p, 'origin/dev');
    return p;
  };
  return { base, root, add };
}

const byBranch = (plan, branch) => plan.worktrees.find((w) => w.branch === branch);

test('plan keeps dirty, open-PR and unmerged worktrees, removes a merged one, and lists orphans', async () => {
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
    // The same subject reaches origin/dev through another commit (a merged PR, or an earlier copy of the work).
    commit(root, 'm2.txt', 'm', 'Work that landed');
    git(root, 'push', 'origin', 'dev');

    const clean = add('agent-clean', 'clean-branch');

    const orphan = path.join(root, '.claude', 'worktrees', 'agent-orphan');
    fs.mkdirSync(orphan);
    fs.writeFileSync(path.join(orphan, 'x.txt'), 'x');
    fs.writeFileSync(path.join(root, '.claude', 'worktrees', 'old.log'), 'log');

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
    assert.equal(orphans['agent-orphan'].action, 'remove');
    assert.equal(orphans['agent-orphan'].kind, 'folder');
    assert.equal(orphans['old.log'].action, 'remove');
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
    assert.equal(result.removed, 4); // two worktrees, one orphan folder, one loose file
    assert.ok(!fs.existsSync(merged));
    assert.ok(!fs.existsSync(clean));
    assert.ok(!fs.existsSync(orphan));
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

test('removeWorktree falls back to deleting the folder and pruning when git cannot remove it', async () => {
  const { removeWorktree } = await load();
  const { base, root, add } = makeRepo();
  try {
    const p = add('agent-stubborn', 'stubborn');
    const calls = [];
    const how = removeWorktree(root, p, (args) => {
      calls.push(args[1]);
      if (args[1] === 'remove') throw new Error('Filename too long');
      return git(root, ...args);
    });
    assert.equal(how, 'folder');
    assert.deepEqual(calls, ['remove', 'prune']);
    assert.ok(!fs.existsSync(p));
    assert.ok(!git(root, 'worktree', 'list', '--porcelain').includes('agent-stubborn'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function applyOf(mod, plan, logs) {
  return mod.applyPlan(plan, { log: (m) => logs.push(m) });
}
