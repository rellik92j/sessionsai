// Lists, and with --delete removes, the agent worktrees under .claude/worktrees/ whose work is already merged.
//
//   node scripts/prune-worktrees.mjs              dry run: prints keep/remove and the reason, changes nothing
//   node scripts/prune-worktrees.mjs --delete     removes what the dry run lists as remove
//   --no-fetch                                    skip `git fetch --prune origin`
//   --min-age-hours N                             keep a worktree changed within N hours (default 6)
//   --no-gh                                    skip the open-PR check (then every branch counts as having no PR)
//
// Run it from the main checkout. A worktree is kept if it has uncommitted changes or untracked files that are not
// gitignored, was changed within --min-age-hours, is on a branch with an open PR, is locked, or has commits that are on no remote and whose subject lines are not in origin/dev or
// origin/main (merge commits ignored, so a test merge or an earlier copy of merged work does not hold it back).

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...opts });
}

const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** Parses `git worktree list --porcelain` into { path, head, branch?, locked, prunable }. */
export function parseWorktrees(text) {
  const out = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), locked: false, prunable: false };
      out.push(cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'locked' || line.startsWith('locked ')) cur.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true;
  }
  return out;
}

/** Subject lines of every non-merge commit reachable from origin/dev or origin/main. */
function mergedSubjects(root) {
  const refs = ['origin/dev', 'origin/main'].filter((r) => {
    try {
      git(root, ['rev-parse', '--verify', '--quiet', r]);
      return true;
    } catch {
      return false;
    }
  });
  if (!refs.length) return new Set();
  return new Set(git(root, ['log', '--no-merges', '--format=%s', ...refs]).split(/\r?\n/).filter(Boolean));
}

/** Subjects of the non-merge commits of `rev` that are on no remote and not yet merged. Returns [] when all are safe. */
function unmergedLocalCommits(cwd, rev, merged) {
  const subjects = git(cwd, ['rev-list', '--no-merges', '--format=%s', rev, '--not', '--remotes'])
    .split(/\r?\n/)
    .filter((l) => l && !/^commit [0-9a-f]{40}$/.test(l));
  return subjects.filter((s) => !merged.has(s));
}

function openPrBranches() {
  const json = execFileSync('gh', ['pr', 'list', '--state', 'open', '--limit', '500', '--json', 'headRefName'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Set(JSON.parse(json).map((p) => p.headRefName));
}

/** The newest of the folder's mtime, the HEAD reflog entry and the index file's mtime, in ms. */
function lastChange(wtPath) {
  const times = [statSync(wtPath).mtimeMs];
  try {
    const gitDir = git(wtPath, ['rev-parse', '--absolute-git-dir']).trim();
    try {
      times.push(statSync(path.join(gitDir, 'index')).mtimeMs);
    } catch {}
    const ct = git(wtPath, ['log', '-g', '-1', '--format=%ct', 'HEAD']).trim();
    if (ct) times.push(Number(ct) * 1000);
  } catch {}
  return Math.max(...times);
}

/**
 * Decides what to keep and what to remove. Changes nothing.
 * opts: { root, fetch = true, minAgeHours = 6, now (ms), openBranches (Set, or a function returning one), cwd }
 */
export function planPrune(opts) {
  const root = opts.root;
  if (opts.fetch !== false) git(root, ['fetch', '--prune', 'origin']);
  const all = parseWorktrees(git(root, ['worktree', 'list', '--porcelain']));
  const main = all[0];
  const dir = path.join(main.path, '.claude', 'worktrees');
  const open = typeof opts.openBranches === 'function' ? opts.openBranches() : opts.openBranches || new Set();
  const merged = mergedSubjects(root);
  const minAgeHours = opts.minAgeHours ?? 6;
  const minAgeMs = minAgeHours * 3600000;
  const now = opts.now ?? Date.now();
  const here = opts.cwd ? norm(git(opts.cwd, ['rev-parse', '--show-toplevel']).trim()) : '';
  const inDir = (p) => norm(p).startsWith(norm(dir) + '/');

  const worktrees = [];
  for (const wt of all.slice(1).filter((w) => inDir(w.path))) {
    const item = { kind: 'worktree', path: wt.path, branch: wt.branch, action: 'remove', reason: '' };
    worktrees.push(item);
    if (wt.prunable || !existsSync(wt.path)) {
      item.reason = 'folder is already gone, only the registration is left';
      continue;
    }
    if (norm(wt.path) === here) {
      item.action = 'keep';
      item.reason = 'it is the worktree this script is running in';
      continue;
    }
    if (wt.locked) {
      item.action = 'keep';
      item.reason = 'locked';
      continue;
    }
    try {
      // Read the times first: `git status` refreshes the index file, which would make every worktree look new.
      const changedAt = lastChange(wt.path);
      if (git(wt.path, ['status', '--porcelain']).trim()) {
        item.action = 'keep';
        item.reason = 'uncommitted changes, or untracked files that are not gitignored';
        continue;
      }
      const ageMs = now - changedAt;
      if (ageMs < minAgeMs) {
        item.action = 'keep';
        item.reason = `changed ${(ageMs / 3600000).toFixed(1)} h ago, within --min-age-hours ${minAgeHours}`;
        continue;
      }
      if (wt.branch && open.has(wt.branch)) {
        item.action = 'keep';
        item.reason = `open PR on ${wt.branch}`;
        continue;
      }
      const unmerged = unmergedLocalCommits(wt.path, 'HEAD', merged);
      if (unmerged.length) {
        item.action = 'keep';
        item.reason = `${unmerged.length} unpushed commit(s) not merged, e.g. "${unmerged[0]}"`;
        continue;
      }
      item.reason = 'clean, no open PR, nothing unmerged';
    } catch (e) {
      item.action = 'keep';
      item.reason = `could not inspect it (${String(e.message).split('\n')[0]})`;
    }
  }

  // Folders and files under .claude/worktrees/ that git does not know as worktrees.
  const known = new Set(worktrees.map((w) => norm(w.path)));
  const orphans = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (known.has(norm(full))) continue;
      const isDir = statSync(full).isDirectory();
      orphans.push({
        kind: isDir ? 'folder' : 'file',
        path: full,
        action: 'remove',
        reason: isDir ? 'folder git does not track as a worktree' : 'loose file',
      });
    }
  }

  // Local branches that can go: those the removed worktrees held, and worktree-agent-* branches.
  const keptBranches = new Set(worktrees.filter((w) => w.action === 'keep' && w.branch).map((w) => w.branch));
  if (main.branch) keptBranches.add(main.branch);
  for (const w of all.slice(1)) if (!inDir(w.path) && w.branch) keptBranches.add(w.branch);
  const wanted = new Set(worktrees.filter((w) => w.action === 'remove' && w.branch).map((w) => w.branch));
  for (const b of git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/worktree-agent-*']).split(/\r?\n/).filter(Boolean)) wanted.add(b);
  const branches = [];
  for (const b of [...wanted].sort()) {
    const item = { kind: 'branch', name: b, action: 'remove', reason: 'no open PR, every commit is on a remote or merged' };
    branches.push(item);
    if (keptBranches.has(b)) {
      item.action = 'keep';
      item.reason = 'checked out in a worktree that is kept';
    } else if (open.has(b)) {
      item.action = 'keep';
      item.reason = 'open PR';
    } else {
      try {
        const unmerged = unmergedLocalCommits(root, `refs/heads/${b}`, merged);
        if (unmerged.length) {
          item.action = 'keep';
          item.reason = `${unmerged.length} commit(s) not on a remote or merged`;
        }
      } catch {
        item.action = 'keep';
        item.reason = 'could not inspect it';
      }
    }
  }
  return { root, dir, worktrees, orphans, branches };
}

/** Removes a worktree, falling back to deleting the folder and pruning (Windows long paths). */
export function removeWorktree(root, wtPath, run = (args) => git(root, args)) {
  try {
    run(['worktree', 'remove', '--force', wtPath]);
    return 'git';
  } catch {
    rmSync(wtPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    run(['worktree', 'prune']);
    return 'folder';
  }
}

/** Carries out a plan from planPrune. Only items marked remove are touched. */
export function applyPlan(plan, hooks = {}) {
  const run = hooks.git || ((args) => git(plan.root, args));
  const log = hooks.log || (() => {});
  let removed = 0;
  for (const w of plan.worktrees.filter((x) => x.action === 'remove')) {
    if (existsSync(w.path)) {
      const how = removeWorktree(plan.root, w.path, run);
      log(`removed ${w.path}${how === 'folder' ? ' (folder deleted, then git worktree prune)' : ''}`);
    } else {
      run(['worktree', 'prune']);
      log(`pruned ${w.path}`);
    }
    removed++;
  }
  for (const o of plan.orphans.filter((x) => x.action === 'remove')) {
    rmSync(o.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    log(`deleted ${o.path}`);
    removed++;
  }
  let branchesDeleted = 0;
  for (const b of plan.branches.filter((x) => x.action === 'remove')) {
    try {
      run(['branch', '-D', b.name]);
      branchesDeleted++;
      log(`deleted branch ${b.name}`);
    } catch (e) {
      log(`could not delete branch ${b.name}: ${String(e.message).split('\n')[0]}`);
    }
  }
  return { removed, branchesDeleted };
}

export function formatPlan(plan) {
  const lines = [];
  const rel = (p) => path.relative(plan.root, p).replace(/\\/g, '/');
  for (const w of plan.worktrees) lines.push(`${w.action.padEnd(6)} worktree ${rel(w.path)}${w.branch ? ` [${w.branch}]` : ''}: ${w.reason}`);
  for (const o of plan.orphans) lines.push(`${o.action.padEnd(6)} ${o.kind} ${rel(o.path)}: ${o.reason}`);
  for (const b of plan.branches) lines.push(`${b.action.padEnd(6)} branch ${b.name}: ${b.reason}`);
  return lines;
}

function ageArg(args) {
  const i = args.indexOf('--min-age-hours');
  if (i < 0) return 6;
  const n = Number(args[i + 1]);
  if (!Number.isFinite(n) || n < 0) throw new Error('--min-age-hours needs a number of hours, 0 or more');
  return n;
}

async function main() {
  const args = process.argv.slice(2);
  const root = process.cwd();
  const plan = planPrune({
    root,
    cwd: root,
    fetch: !args.includes('--no-fetch'),
    minAgeHours: ageArg(args),
    openBranches: args.includes('--no-gh') ? new Set() : openPrBranches,
  });
  for (const l of formatPlan(plan)) console.log(l);
  const rm = plan.worktrees.filter((w) => w.action === 'remove').length + plan.orphans.length;
  const keep = plan.worktrees.filter((w) => w.action === 'keep').length;
  if (!args.includes('--delete')) {
    console.log(`\nDry run: ${rm} to remove, ${keep} to keep, ${plan.branches.filter((b) => b.action === 'remove').length} local branch(es) to delete. Add --delete to do it.`);
    return;
  }
  const r = applyPlan(plan, { log: (m) => console.log(m) });
  console.log(`\nRemoved ${r.removed} worktree(s), folder(s) and file(s), deleted ${r.branchesDeleted} branch(es), kept ${keep} worktree(s).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
