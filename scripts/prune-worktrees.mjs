// Lists, and with --delete removes, the agent worktrees under .claude/worktrees/ whose work is already merged.
//
//   node scripts/prune-worktrees.mjs              dry run: prints keep/remove and the reason, changes nothing
//   node scripts/prune-worktrees.mjs --delete     removes what the dry run lists as remove
//   --no-fetch                                    skip `git fetch --prune origin`
//   --min-age-hours N                             keep a worktree changed within N hours (default 6)
//   --no-gh                                    skip the open-PR check (then every branch counts as having no PR)
//
// Run it from the main checkout. A worktree is kept if it has uncommitted changes or untracked files that are not
// gitignored, was changed within --min-age-hours, is on a branch with an open PR, is locked, holds another worktree or
// repo, or has a commit that would be lost: one on no remote whose change is not at the same place in origin/dev or
// origin/main either, one only its HEAD's reflog still has, or, with no branch checked out, one that no branch or tag
// has. A merge counts only if it holds something git would not have made by itself, so a test merge does not hold a
// worktree back. A worktree that can't be checked is kept too.
//
// Other agents may be at work meanwhile, so --delete looks at each one again right before it goes, and anything that
// changed since the plan stays. Only git deletes a worktree, with no --force: what git refuses or leaves behind is named
// and left alone. A folder git does not know goes only if it is empty, and a loose file never does. A second --delete
// started meanwhile stops at once.
// src/workerWorktrees.ts makes the same checks for the worktrees Start a Worker makes.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Set by a git hook, say, these would point every command below at one repo or index, whatever folder it runs in. */
const REDIRECTS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE'];

function git(cwd, args, opts = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !REDIRECTS.includes(k.toUpperCase())));
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...opts });
}

/** What git said went wrong, else the error's own first line. */
function why(e) {
  const said = String(e.stderr || '').split(/\r?\n/).filter(Boolean);
  return (said.find((l) => /^(fatal|error):/.test(l)) || said[0] || String(e.message).split('\n')[0]).trim();
}

/** Case is ignored everywhere, also where the file system tells `A` from `a`: a match that is in doubt keeps a folder. */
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

/** Every branch, tag and remote branch: what one of these has is not lost with a worktree. */
const ANY_REF = ['--branches', '--tags', '--remotes'];

/** The commits `revs` lead to and `not` do not, as { hash, parents, subject }. */
function commitsOf(root, revs, not) {
  if (!revs.length) return [];
  const out = git(root, ['rev-list', '--no-commit-header', '--format=%H%x09%P%x09%s', '--stdin', '--not', ...not], { input: revs.join('\n') + '\n', stdio: 'pipe' });
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [hash, parents, ...subject] = l.split('\t');
      return { hash, parents: parents.split(' ').filter(Boolean), subject: subject.join('\t') };
    });
}

/**
 * Reads into `s.changes` what each commit changes: a hash of its diff without the line numbers, so a rebased copy has the
 * same one. `git patch-id` and `git cherry` do that too, but leave out white space, which can be all a commit changed. A
 * commit that changes nothing gets none.
 */
function readChanges(s, hashes) {
  const todo = hashes.filter((h) => !s.changes.has(h));
  for (let i = 0; i < todo.length; i += 50) {
    const args = ['diff-tree', '--stdin', '-r', '-p', '--root', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=none', '--submodule=short'];
    // latin1 keeps every byte, whatever encoding a file is in.
    const out = git(s.root, args, { input: todo.slice(i, i + 50).join('\n') + '\n', stdio: 'pipe', encoding: 'latin1', maxBuffer: 400 * 1024 * 1024 });
    for (const h of todo.slice(i, i + 50)) s.changes.set(h, undefined);
    let hash;
    let sum;
    const end = () => sum && s.changes.set(hash, sum.digest('hex'));
    // A line of a file starts with a space, + or -, so none of these can be one.
    for (const line of out.split('\n')) {
      if (/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(line)) {
        end();
        hash = line;
        sum = undefined;
      } else if (line && !line.startsWith('index ')) (sum ??= createHash('sha256')).update(line.startsWith('@@ ') ? '@@\n' : line + '\n', 'latin1');
    }
    end();
  }
}

/**
 * Whether `theirs`, whose diff is that of `hash` but for the line numbers, makes the change at the same place: the same
 * edit to another of several equal blocks has that diff too. If so, merging `hash` into it changes nothing. A conflict, or
 * a git that can't tell (--merge-base came with 2.40), counts as no.
 */
function isSamePlace(s, { hash, parents }, theirs) {
  try {
    const merged = git(s.root, ['-c', 'merge.renames=false', 'merge-tree', '--write-tree', '--no-messages', `--merge-base=${parents[0]}`, theirs, hash]).trim();
    return merged === git(s.root, ['rev-parse', '--verify', `${theirs}^{tree}`]).trim();
  } catch {
    return false;
  }
}

/**
 * Whether origin/dev or origin/main has a commit that makes the same change at the same place. One with no change at all
 * never counts, nor does one with no parent, as there is nothing to compare its place with.
 */
function isUpstream(s, commit) {
  const { hash, parents } = commit;
  if (!s.upstream.length || !parents.length) return false;
  readChanges(s, [hash]);
  const change = s.changes.get(hash);
  if (!change) return false;
  // Its copy changes the same files, so only the commits that touch one of them need a look.
  const file = git(s.root, ['diff-tree', '-r', '--root', '--no-commit-id', '--no-renames', '--no-relative', '--ignore-submodules=none', '--name-only', '-z', hash]).split('\0')[0];
  if (!s.touching.has(file)) s.touching.set(file, git(s.top, ['--literal-pathspecs', 'rev-list', '--no-merges', '--full-history', ...s.upstream, '--', file]).split('\n').filter(Boolean));
  const theirs = s.touching.get(file);
  readChanges(s, theirs);
  return theirs.some((h) => s.changes.get(h) === change && isSamePlace(s, commit, h));
}

/** Whether a merge holds anything but what git makes of its two parents: a conflict someone resolved, or an edit. */
function isHandMade(s, { hash, parents }) {
  if (parents.length > 2) return true;
  return git(s.root, ['-c', 'log.showSignature=false', 'show', '--format=', '--remerge-diff', '--raw', '--no-renames', '--no-relative', '--ignore-submodules=none', hash]).trim() !== '';
}

/** Those of `commits` that hold work origin/dev and origin/main do not. */
const unmerged = (s, commits) => commits.filter((c) => (c.parents.length > 1 ? isHandMade(s, c) : !isUpstream(s, c)));

const example = ([c]) => `e.g. ${c.hash.slice(0, 9)} ${c.subject ? `"${c.subject}"` : '(no message)'}`;

/** Every commit the reflog of `ref` names, once each. A git dir other than the main one has a HEAD of its own. */
const reflogOf = (gitDir, ref) => [...new Set(git(gitDir, ['--git-dir', gitDir, '-c', 'log.showSignature=false', 'log', '-g', '--format=%H', ref, '--']).split('\n').filter(Boolean))];

/** Why commits would be lost with the reflog of `ref`, or undefined. Those a branch or tag has are left out. */
function onlyInReflog(s, gitDir, ref) {
  const lost = unmerged(s, commitsOf(s.root, reflogOf(gitDir, ref), ANY_REF));
  return lost.length ? `${lost.length} unpushed commit(s) that only its reflog still has, ${example(lost)}` : undefined;
}

/** Why commits would be lost with a worktree, or undefined. */
function commitsAtRisk(s, wt, gitDir) {
  const own = unmerged(s, commitsOf(s.root, [wt.head], ['--remotes']));
  if (own.length) return `${own.length} unpushed commit(s) not merged, ${example(own)}`;
  // Removing the worktree leaves its branch. With none, the commits themselves go, also when a copy was merged.
  const loose = wt.branch ? [] : commitsOf(s.root, [wt.head], ANY_REF).filter((c) => c.parents.length < 2);
  if (loose.length) return `${loose.length} commit(s) that no branch or tag has, ${example(loose)}`;
  return onlyInReflog(s, gitDir, 'HEAD');
}

/** Where a worktree's HEAD is and has been: differs after any commit, switch or reset in it. */
const headState = (gitDir) => [git(gitDir, ['--git-dir', gitDir, 'rev-parse', '--symbolic-full-name', 'HEAD']).trim(), ...reflogOf(gitDir, 'HEAD')].join('\n');

function openPrBranches() {
  const json = execFileSync('gh', ['pr', 'list', '--state', 'open', '--limit', '500', '--json', 'headRefName'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Set(JSON.parse(json).map((p) => p.headRefName));
}

/** Whether anything is at `p`, a link that leads nowhere included. Not being allowed to look counts as yes. */
function present(p) {
  try {
    lstatSync(p);
    return true;
  } catch (e) {
    return e.code !== 'ENOENT' && e.code !== 'ENOTDIR';
  }
}

/** Where `p` really is, links followed. */
function real(p) {
  try {
    return norm(realpathSync.native(p));
  } catch {
    return norm(p);
  }
}

const isInside = (p, dir) => norm(p).startsWith(norm(dir) + '/') || real(p).startsWith(real(dir) + '/');

/** Tells a folder from another one made later at the same path. */
function folderId(p) {
  const st = lstatSync(p, { bigint: true });
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

/** The newest of the folder's mtime (when it is there), the HEAD reflog entry and the index file's mtime, in ms. */
function lastChange(wtPath, gitDir) {
  const times = [];
  if (present(wtPath)) times.push(statSync(wtPath).mtimeMs);
  try {
    times.push(statSync(path.join(gitDir, 'index')).mtimeMs);
  } catch {}
  try {
    const ct = git(gitDir, ['--git-dir', gitDir, 'log', '-g', '-1', '--format=%ct', 'HEAD']).trim();
    if (ct) times.push(Number(ct) * 1000);
  } catch {}
  if (!times.length) throw new Error('could not tell when it was last changed');
  return Math.max(...times);
}

/**
 * `git status` with every setting that could hide something overridden: `status.showUntrackedFiles=no`, a submodule's
 * `ignore`, a file system monitor that is behind, and on Windows `core.longpaths` off, with which git leaves out untracked
 * files whose path is too long. It does not refresh the index file, whose mtime says when the worktree was last used.
 */
const STATUS = ['--no-optional-locks', '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'];
const UNCOMMITTED = 'uncommitted changes, or untracked files that are not gitignored';
/** Never `--force`. The settings are for the status git runs itself before it deletes anything, as in STATUS. */
const removeArgs = (p) => ['-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false', '-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', p];

/** What a worktree's git dir holds while an operation is stopped halfway: `git status` can be empty then. */
const IN_PROGRESS = [
  ['rebase-merge', 'a rebase'],
  ['rebase-apply', 'a rebase or git am'],
  ['MERGE_HEAD', 'a merge'],
  ['MERGE_AUTOSTASH', 'a merge'],
  ['CHERRY_PICK_HEAD', 'a cherry-pick'],
  ['REVERT_HEAD', 'a revert'],
  ['sequencer', 'a cherry-pick or revert'],
  ['BISECT_LOG', 'a bisect'],
  ['index.lock', 'a git command'],
];

/** Why the worktree's git dir holds something that would go with it and nothing else has, or undefined. */
function workInGitDir(gitDir) {
  const op = IN_PROGRESS.find(([file]) => present(path.join(gitDir, file)));
  if (op) return `${op[1]} is in progress in it`;
  if (git(gitDir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/worktree']).trim()) return 'it has refs of its own under refs/worktree/';
  return undefined;
}

/** Why the worktree holds something git would delete with it, or let be deleted, and nothing else has; or undefined. */
function uncommittedWork(wtPath, gitDir) {
  if (git(wtPath, STATUS).trim()) return UNCOMMITTED;
  // git says nothing of an edit to a file marked skip-worktree (S) or assume-unchanged (lower case). One a sparse
  // checkout left out is marked too, but is not on disk.
  const hidden = git(wtPath, ['ls-files', '-v', '-z']).split('\0').find((l) => /^[a-zS] /.test(l) && present(path.join(wtPath, l.slice(2))));
  if (hidden) return `${hidden.slice(2)} is marked skip-worktree or assume-unchanged, so git would not say if it was changed`;
  return workInGitDir(gitDir);
}

/**
 * Why the folder holds more than the worktree, or undefined. `git status` says nothing of what is under a gitignored
 * folder, and git would delete another repo there. It does not follow a link, but on Windows a junction stops it halfway:
 * the files are gone, and the folder is still there.
 */
function holdsMore(wtPath) {
  const top = real(wtPath);
  const dirs = [wtPath];
  while (dirs.length) {
    const dir = dirs.pop();
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const name = path.relative(wtPath, full).replace(/\\/g, '/');
      if (e.name.toLowerCase() === '.git') {
        if (dir !== wtPath) return `another repo or worktree is inside it, at ${path.dirname(name).replace(/\\/g, '/')}`;
      } else if (e.isSymbolicLink()) {
        let to;
        try {
          to = norm(realpathSync.native(full));
        } catch {}
        if (!to?.startsWith(top + '/')) return `a link in it, ${name}, leads outside it or nowhere`;
        if (process.platform === 'win32') return `there is a link in it, ${name}, which git may stop at halfway`;
      } else if (e.isDirectory()) dirs.push(full);
    }
  }
  return undefined;
}

/** The git dirs under `<common>/worktrees/` that say they belong to a worktree at `wtPath`. */
function gitDirsOf(common, wtPath) {
  const dir = path.join(common, 'worktrees');
  return readdirSync(dir)
    .map((n) => path.join(dir, n))
    .filter((d) => {
      try {
        return norm(path.dirname(path.resolve(d, readFileSync(path.join(d, 'gitdir'), 'utf8').trim()))) === norm(wtPath);
      } catch {
        return false;
      }
    });
}

const LEFTOVER = 'git lists it but can no longer use it, and its folder is still there: look through it and delete it yourself';
const GONE = 'folder is already gone, only the registration is left';

/** What holds for the whole run. Commits that were merged when the plan was made still are. */
function readFixed({ root, cwd }) {
  return {
    top: git(root, ['rev-parse', '--show-toplevel']).trim(),
    common: git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(),
    here: cwd ? real(git(cwd, ['rev-parse', '--show-toplevel']).trim()) : '',
    // In full: a local branch may be called origin/dev.
    upstream: git(root, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/dev', 'refs/remotes/origin/main']).split(/\r?\n/).filter(Boolean),
    changes: new Map(),
    touching: new Map(),
  };
}

/** Everything a decision rests on besides the worktree itself, read now. */
function readState(opts, fixed) {
  const { root } = opts;
  const all = parseWorktrees(git(root, ['worktree', 'list', '--porcelain']));
  return {
    ...fixed,
    root,
    all,
    dir: path.join(all[0].path, '.claude', 'worktrees'),
    open: new Set([...((typeof opts.openBranches === 'function' ? opts.openBranches() : opts.openBranches) || [])].map((b) => b.toLowerCase())),
    minAgeHours: opts.minAgeHours ?? 6,
    now: opts.now ?? Date.now(),
  };
}

/** Why something last changed at `changedAt` is too fresh to go, or undefined. */
function tooFresh(changedAt, s) {
  const ageMs = s.now - changedAt;
  return ageMs < s.minAgeHours * 3600000 ? `changed ${(ageMs / 3600000).toFixed(1)} h ago, within --min-age-hours ${s.minAgeHours}` : undefined;
}

/**
 * Whether a listed worktree may go now: { keep: reason }, or { remove: reason, id } with an id that differs once the
 * worktree is another one, or is somewhere else in its history. Throws when something could not be read. Changes nothing.
 */
function checkWorktree(wt, s) {
  if (s.here && real(wt.path) === s.here) return { keep: 'it is the worktree this script is running in' };
  if (wt.locked) return { keep: 'locked' };
  if (s.all.filter((w) => norm(w.path) === norm(wt.path)).length > 1) return { keep: 'another worktree has the same path but for upper and lower case' };

  if (!present(wt.path)) {
    // Only git's own record would go. It can still hold what no folder has: staged changes, or a commit on no branch. A
    // worktree that was moved by hand has its record here too, until git is next run in it.
    const dirs = gitDirsOf(s.common, wt.path);
    if (dirs.length !== 1) return { keep: 'its folder is gone, and what git still holds for it could not be found' };
    const work = workInGitDir(dirs[0]);
    if (work) return { keep: `its folder is gone, but ${work}` };
    if (git(dirs[0], ['--git-dir', dirs[0], 'diff', '--cached', '--name-only', '--ignore-submodules=none', 'HEAD']).trim()) return { keep: 'its folder is gone, but git still holds staged changes for it' };
    const fresh = tooFresh(lastChange(wt.path, dirs[0]), s);
    if (fresh) return { keep: `its folder is gone, but it was ${fresh}` };
    const lost = wt.branch ? onlyInReflog(s, dirs[0], 'HEAD') : commitsAtRisk(s, wt, dirs[0]);
    if (lost) return { keep: `its folder is gone, but it has ${lost}` };
    return { remove: GONE, id: ['gone', norm(dirs[0]), wt.head, wt.branch].join('|') };
  }

  // Without its .git file, git would take the folder for a part of the main checkout and answer for that one.
  if (wt.prunable || !present(path.join(wt.path, '.git'))) return { keep: LEFTOVER };
  if (!lstatSync(wt.path).isDirectory() || real(wt.path) !== norm(path.join(real(s.dir), path.relative(s.dir, wt.path)))) return { keep: 'its path leads through a link to somewhere else' };
  const [top, common, gitDir] = git(wt.path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']).trim().split(/\r?\n/);
  const listed = gitDirsOf(s.common, wt.path);
  if (real(top) !== real(wt.path) || real(common) !== real(s.common) || listed.length !== 1 || real(listed[0]) !== real(gitDir)) return { keep: 'the folder is not the worktree git lists there' };
  const nested = s.all.find((w) => w !== wt && present(w.path) && isInside(w.path, wt.path));
  if (nested) return { keep: `another worktree is inside it, at ${path.relative(wt.path, nested.path).replace(/\\/g, '/')}` };

  const work = uncommittedWork(wt.path, gitDir);
  if (work) return { keep: work };
  const fresh = tooFresh(lastChange(wt.path, gitDir), s);
  if (fresh) return { keep: fresh };
  if (wt.branch && s.open.has(wt.branch.toLowerCase())) return { keep: `open PR on ${wt.branch}` };
  const before = headState(gitDir);
  const lost = commitsAtRisk(s, wt, gitDir);
  if (lost) return { keep: lost };
  const more = holdsMore(wt.path);
  if (more) return { keep: more };
  // Looking through a large node_modules takes a while: a file may have been saved meanwhile, or a commit made. HEAD comes
  // last, as a commit made after it was read leaves nothing for the status to show. With no branch checked out, a commit
  // made between this read and git's removal is still lost. Holding HEAD.lock would close that gap, but a run stopped
  // meanwhile would leave the lock behind, and no commit could be made there until someone deleted it.
  if (git(wt.path, STATUS).trim()) return { keep: UNCOMMITTED };
  if (git(gitDir, ['--git-dir', gitDir, 'rev-parse', 'HEAD']).trim() !== wt.head || headState(gitDir) !== before) return { keep: 'a commit was made or checked out in it just now' };
  return { remove: 'clean, no open PR, nothing unmerged', id: [folderId(wt.path), norm(gitDir), wt.head, wt.branch].join('|') };
}

/** The same for something under .claude/worktrees/ that git does not list. */
function checkOrphan(full, s) {
  const st = lstatSync(full);
  if (st.isSymbolicLink()) return { keep: 'a link, not a worktree: look where it leads and delete it yourself' };
  if (!st.isDirectory()) return { keep: 'loose file: look at it and delete it yourself' };
  if (readdirSync(full).length) return { keep: 'git does not know it as a worktree, and it is not empty: look through it and delete it yourself' };
  // `git worktree add` makes the folder first.
  const fresh = tooFresh(st.mtimeMs, s);
  if (fresh) return { keep: `empty, but ${fresh}` };
  return { remove: 'empty folder git does not know as a worktree', id: folderId(full) };
}

/** The same for a local branch. */
function checkBranch(name, s) {
  const same = (b) => b?.toLowerCase() === name.toLowerCase();
  if (s.all.some((w) => same(w.branch))) return { keep: 'checked out in a worktree' };
  if (s.open.has(name.toLowerCase())) return { keep: 'open PR' };
  const own = unmerged(s, commitsOf(s.root, [`refs/heads/${name}`], ['--remotes']));
  if (own.length) return { keep: `${own.length} commit(s) not on a remote or merged, ${example(own)}` };
  // git deletes a branch's reflog with it.
  const lost = onlyInReflog(s, s.common, `refs/heads/${name}`);
  if (lost) return { keep: lost };
  return { remove: 'no open PR, every commit is on a remote or merged', id: git(s.root, ['rev-parse', '--verify', `refs/heads/${name}`]).trim() };
}

/** `check`, with anything it could not read a reason to keep. */
function decide(check) {
  try {
    return check();
  } catch (e) {
    return { keep: `could not inspect it (${why(e)})` };
  }
}

const planned = (item, v) => Object.assign(item, 'keep' in v ? { action: 'keep', reason: v.keep } : { action: 'remove', reason: v.remove, id: v.id });

/** Whether the folder is the one git lists as `wt`. Two that differ in case are the same one only if the disk says so. */
function isListed(full, wt) {
  if (path.resolve(full) === path.resolve(wt.path)) return true;
  if (norm(full) !== norm(wt.path)) return false;
  return !present(wt.path) || folderId(full) === folderId(wt.path);
}

/**
 * Decides what to keep and what to remove. Changes nothing.
 * opts: { root, fetch = true, minAgeHours = 6, now (ms), openBranches (Set, or a function returning one), cwd }
 */
export function planPrune(opts) {
  const root = opts.root;
  if (opts.fetch !== false) git(root, ['fetch', '--prune', 'origin']);
  const fixed = readFixed(opts);
  const s = readState(opts, fixed);
  const inDir = (p) => norm(p).startsWith(norm(s.dir) + '/');

  const worktrees = s.all
    .slice(1)
    .filter((w) => inDir(w.path))
    .map((wt) => planned({ kind: 'worktree', path: wt.path, branch: wt.branch }, decide(() => checkWorktree(wt, s))));

  // Folders and files under .claude/worktrees/ that git does not know as worktrees.
  const orphans = [];
  if (existsSync(s.dir)) {
    for (const e of readdirSync(s.dir, { withFileTypes: true })) {
      const full = path.join(s.dir, e.name);
      if (s.all.some((w) => isListed(full, w))) continue;
      const kind = e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'folder' : 'file';
      orphans.push(planned({ kind, path: full }, decide(() => checkOrphan(full, s))));
    }
  }

  // Local branches that can go: those the removed worktrees held, and worktree-agent-* branches.
  const removedPaths = new Set(worktrees.filter((w) => w.action === 'remove').map((w) => w.path));
  const wanted = new Set(worktrees.filter((w) => w.action === 'remove' && w.branch).map((w) => w.branch));
  for (const b of git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/worktree-agent-*']).split(/\r?\n/).filter(Boolean)) wanted.add(b);
  const after = { ...s, all: s.all.filter((w) => !removedPaths.has(w.path)) };
  const branches = [...wanted].sort().map((name) => planned({ kind: 'branch', name }, decide(() => checkBranch(name, after))));
  return { root, dir: s.dir, worktrees, orphans, branches, opts, fixed };
}

const CHANGED = 'it changed after the plan was made';

/**
 * Carries out a plan from planPrune. Each item marked remove is checked again right before it goes, with its state read
 * anew, and stays if it no longer may go or is not what was planned. Nothing is deleted but by git, or by an rmdir, which
 * takes only an empty folder. Returns what went, the items that were to go but stayed as { path or name, reason }, and as
 * `partly` the worktrees git deleted only in part.
 */
export function applyPlan(plan, hooks = {}) {
  const run = hooks.git || ((args) => git(plan.root, args));
  const log = hooks.log || (() => {});
  const stayed = [];
  const partly = [];
  const stay = (item, reason) => {
    stayed.push({ kind: item.kind, ...(item.path ? { path: item.path } : { name: item.name }), reason });
    log(`kept ${item.kind} ${item.path || item.name}: ${reason}`);
  };
  /** Why the item stays after all, or undefined. */
  const again = (item, check) => {
    const v = decide(check);
    return 'keep' in v ? v.keep : v.id === item.id ? undefined : CHANGED;
  };
  let removed = 0;
  const heldBranches = new Set();

  for (const w of plan.worktrees.filter((x) => x.action === 'remove')) {
    let known = true;
    let reason = again(w, () => {
      const s = readState(plan.opts, plan.fixed);
      const wt = s.all.slice(1).find((x) => x.path === w.path);
      known = !!wt;
      return wt ? checkWorktree(wt, s) : { keep: 'git no longer has it as a worktree' };
    });
    if (!known && !present(w.path)) {
      // Another session removed it. Its branch is looked at below like any other.
      log(`already gone: worktree ${w.path}`);
      continue;
    }
    if (!reason) {
      let failed;
      try {
        run(removeArgs(w.path));
      } catch (e) {
        failed = why(e);
      }
      const left = present(w.path);
      if (failed || left) {
        // git stops at a file or folder a program has open, with others already deleted, and forgets the worktree all the same.
        let still = true;
        try {
          still = parseWorktrees(git(plan.root, ['worktree', 'list', '--porcelain'])).some((x) => x.path === w.path);
        } catch {}
        if (still && left) reason = `git worktree remove failed (${failed}), and nothing else was tried`;
        else if (still) reason = `git deleted its folder, but not its own record of it (${failed}): the next run looks at that`;
        else if (left) {
          const what = `git deleted part of it and then failed${failed ? ` (${failed})` : ''}, and no longer has it as a worktree: look through what is left and delete it yourself`;
          partly.push({ kind: w.kind, path: w.path, reason: what });
          log(`partly removed ${w.path}: ${what}`);
          // Nothing holds its branch any more, and no later run would look at it.
          continue;
        }
      }
    }
    if (reason) {
      stay(w, reason);
      if (w.branch) heldBranches.add(w.branch);
      continue;
    }
    log(w.reason === GONE ? `removed the registration of ${w.path}` : `removed ${w.path}`);
    removed++;
  }

  for (const o of plan.orphans.filter((x) => x.action === 'remove')) {
    let reason = again(o, () => {
      const s = readState({ ...plan.opts, openBranches: undefined }, plan.fixed);
      return s.all.some((w) => isListed(o.path, w)) ? { keep: 'git has it as a worktree now' } : checkOrphan(o.path, s);
    });
    if (!reason) {
      try {
        rmdirSync(o.path);
      } catch (e) {
        reason = `it could not be deleted (${why(e)})`;
      }
    }
    if (reason) {
      stay(o, reason);
      continue;
    }
    log(`deleted ${o.path}`);
    removed++;
  }

  let branchesDeleted = 0;
  for (const b of plan.branches.filter((x) => x.action === 'remove')) {
    if (!git(plan.root, ['for-each-ref', '--format=%(refname)', `refs/heads/${b.name}`]).trim()) {
      log(`already gone: branch ${b.name}`);
      continue;
    }
    let reason = heldBranches.has(b.name) ? 'its worktree was not removed' : again(b, () => checkBranch(b.name, readState(plan.opts, plan.fixed)));
    if (!reason) {
      try {
        run(['branch', '-D', b.name]);
      } catch (e) {
        reason = `git could not delete it (${why(e)})`;
      }
    }
    if (reason) {
      stay(b, reason);
      continue;
    }
    branchesDeleted++;
    log(`deleted branch ${b.name}`);
  }
  return { removed, branchesDeleted, stayed, partly };
}

/**
 * Runs `body` unless another --delete is at work on the same repo: two at once would lose nothing, but each would report
 * what the other one is halfway through deleting. The lock of a run that was stopped is taken over.
 */
export async function withLock(root, body) {
  const file = path.join(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(), 'prune-worktrees.lock');
  const take = () => {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  };
  if (!take()) {
    let pid = 0;
    try {
      pid = Number(readFileSync(file, 'utf8'));
    } catch {}
    if (!pid || isRunning(pid)) throw new Error(`Another --delete is running${pid ? ` (process ${pid})` : ''}, so nothing was done. If none is, delete ${file}`);
    const old = `${file}.${process.pid}`;
    renameSync(file, old);
    rmSync(old);
    if (!take()) throw new Error('Another --delete has just started, so nothing was done.');
  }
  try {
    return await body();
  } finally {
    rmSync(file, { force: true });
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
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
  if (args.includes('--delete')) await withLock(process.cwd(), () => prune(args));
  else prune(args);
}

function prune(args) {
  const root = process.cwd();
  const plan = planPrune({
    root,
    cwd: root,
    fetch: !args.includes('--no-fetch'),
    minAgeHours: ageArg(args),
    openBranches: args.includes('--no-gh') ? new Set() : openPrBranches,
  });
  for (const l of formatPlan(plan)) console.log(l);
  const rm = plan.worktrees.concat(plan.orphans).filter((x) => x.action === 'remove').length;
  const keep = plan.worktrees.concat(plan.orphans).filter((x) => x.action === 'keep').length;
  if (!args.includes('--delete')) {
    console.log(`\nDry run: ${rm} to remove, ${keep} to keep, ${plan.branches.filter((b) => b.action === 'remove').length} local branch(es) to delete. Add --delete to do it.`);
    return;
  }
  const r = applyPlan(plan, { log: (m) => console.log(m) });
  console.log(`\nRemoved ${r.removed} worktree(s) and empty folder(s), deleted ${r.branchesDeleted} branch(es), kept ${keep}.`);
  if (r.stayed.length) console.log(`${r.stayed.length} more in the plan stayed: see the "kept" lines above.`);
  if (r.partly.length) console.log(`${r.partly.length} could be deleted only in part: see the "partly removed" lines above.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
