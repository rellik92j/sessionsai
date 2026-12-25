import { existsSync } from 'fs';
import * as path from 'path';
import { isInside, normalizePath } from './format';
import { itemsUnlisted } from './vaultHost';

/**
 * The worktrees Start a Worker makes (SA-438), and when one may go (SA-459). No vscode import, so the tests drive it
 * with fakes; extension.ts gives it git, gh, the vault and the window.
 *
 * A worktree is SessionsAI's only when a record written as it was made names it, its folder is still
 * `<repo>/.claude/worktrees/worker-<key>-<6 hex>`, and git still lists it as a worktree of that repo. Any other
 * worktree, an agent's or the user's own, is never looked at. A lost record only ever leaves a worktree in place.
 *
 * It may go when, read fresh: it is not locked; no other worktree is inside it; its item is done or disregarded, in the
 * vault the record names, since another vault can have an item with the same key (SA-548; vaults are told apart by
 * their real folders, since the link one is opened through can be pointed at another);
 * nothing uncommitted is in it (`uncommittedWork`; gitignored files such as node_modules are fine, and go with it); no
 * remote branch it was pushed as has an open PR (a gh that fails or times out keeps the worktree); and no commit of its
 * HEAD would be lost. A folder that is still there after git let go of it keeps its record and is said so. Nothing is
 * removed without the user's click, apart from the worktree of a start that failed, which holds only what
 * `git worktree add` checked out.
 *
 * A record from before SA-548 names no vault, so no item can speak for its worktree: the toast never offers it, and the
 * command lists it unticked, with every other check passed, for the user to decide.
 */

export const OFFER_WORKTREE_REMOVAL_SETTING = 'agentVault.offerWorkerWorktreeRemoval';
export const REMOVE_WORKER_WORKTREES_COMMAND = 'claudeSessions.vault.removeWorkerWorktrees';
/** The globalState key the records are kept under. */
export const WORKER_WORKTREES_STATE = 'agentVault.workerWorktrees';
/** How long gh may take to say whether a branch has an open PR; longer counts as "can't tell". */
export const GH_TIMEOUT_MS = 15_000;

/** A worktree Start a Worker made. */
export interface WorkerWorktreeRecord {
  /** The worktree's folder. */
  path: string;
  /** The main checkout it is a worktree of. */
  repo: string;
  /** The vault item the worker was started on. */
  key: string;
  /** The real folder of the vault that item is in, as the start began; missing in a record from before SA-548. */
  vault?: string;
  /** The real folder could not be told then: `vault` is the path as it was set, and the worktree is always kept. */
  vaultUnresolved?: true;
  createdAt: number;
}

export type RecordedVault = { vault: string; vaultUnresolved?: true };

/**
 * What a record says of the vault opened as `folder`. It always names one: a record without a vault is taken for one of
 * an older version, which the command offers for the user to decide.
 */
export function recordedVault(folder: string | undefined, realFolder: (dir: string) => string | undefined): RecordedVault {
  const real = folder === undefined ? undefined : realFolder(folder);
  return real === undefined ? { vault: folder ?? '', vaultUnresolved: true } : { vault: real };
}

/** One entry of `git worktree list --porcelain`. */
export interface ListedWorktree {
  path: string;
  head?: string;
  branch?: string;
  locked: boolean;
  prunable: boolean;
}

export function parseWorktreeList(text: string): ListedWorktree[] {
  const out: ListedWorktree[] = [];
  let cur: ListedWorktree | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), locked: false, prunable: false };
      out.push(cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith('HEAD ')) {
      cur.head = line.slice(5);
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    } else if (line === 'locked' || line.startsWith('locked ')) {
      cur.locked = true;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      cur.prunable = true;
    }
  }
  return out;
}

const norm = (p: string) => normalizePath(path.resolve(p));
export const samePath = (a: string, b: string): boolean => norm(a) === norm(b);

/** Whether the record names a folder Start a Worker would have made: `<repo>/.claude/worktrees/worker-<key>-<6 hex>`. */
export function namedLikeOurs(rec: WorkerWorktreeRecord): boolean {
  const key = rec.key.toLowerCase().replace(/[^a-z0-9-]/g, '');
  return !!key && samePath(path.dirname(rec.path), path.join(rec.repo, '.claude', 'worktrees')) && new RegExp(`^worker-${key}-[0-9a-f]{6}$`).test(path.basename(rec.path));
}

/** The records kept in globalState, with anything that is not one left out. */
export function readRecords(raw: unknown): WorkerWorktreeRecord[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (r): r is WorkerWorktreeRecord =>
      !!r &&
      typeof r === 'object' &&
      typeof r.path === 'string' &&
      typeof r.repo === 'string' &&
      typeof r.key === 'string' &&
      (r.vault === undefined || typeof r.vault === 'string') &&
      (r.vaultUnresolved === undefined || (r.vaultUnresolved === true && r.vault !== undefined)) &&
      typeof r.createdAt === 'number',
  );
}

export function withRecord(list: readonly WorkerWorktreeRecord[], rec: WorkerWorktreeRecord): WorkerWorktreeRecord[] {
  return [...list.filter((r) => !samePath(r.path, rec.path)), rec];
}

export function withoutRecord(list: readonly WorkerWorktreeRecord[], p: string): WorkerWorktreeRecord[] {
  return list.filter((r) => !samePath(r.path, p));
}

/**
 * `git status` with every setting that could hide something overridden: `status.showUntrackedFiles=no`, a submodule's
 * `ignore`, and on Windows `core.longpaths` off, with which git only warns about a folder whose path is too long and
 * leaves its untracked files out.
 */
const STATUS = ['-c', 'core.longpaths=true', 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'];
/** Never `--force`. The settings are for the status git runs itself before it deletes anything, as in STATUS. */
const removeArgs = (p: string) => ['-c', 'core.longpaths=true', '-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', p];
/** No limit on the removal: a git stopped partway leaves a half-deleted folder, listed as prunable if its `.git` went. */
const NO_LIMIT = 0;

/**
 * What a worktree's own git dir holds while an operation is stopped halfway. `git status` can be empty then, with a
 * change set aside by `--autostash`, or the operation itself, held nowhere else. `index.lock`: git is writing there now.
 */
const IN_PROGRESS: ReadonlyArray<readonly [file: string, what: string]> = [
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

const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);

/** Why the worktree at `dir` holds something git would delete with it and nothing else has, or undefined. Rejects when git fails. */
async function uncommittedWork(dir: string, git: WorktreeCheckDeps['git'], exists: (p: string) => boolean): Promise<string | undefined> {
  if ((await git(STATUS, dir)).trim()) {
    return 'it has uncommitted changes, or untracked files that are not gitignored';
  }
  const gitDir = (await git(['rev-parse', '--absolute-git-dir'], dir)).trim();
  const op = IN_PROGRESS.find(([file]) => exists(path.join(gitDir, file)));
  if (op) {
    return `${op[1]} is in progress in it`;
  }
  // git says nothing of an edit to a file marked skip-worktree (S) or assume-unchanged (lower case). One a sparse
  // checkout left out is marked too, but is not on disk.
  const hidden = (await git(['ls-files', '-v', '-z'], dir)).split('\0').find((l) => /^[a-zS] /.test(l) && exists(path.join(dir, l.slice(2))));
  if (hidden) {
    return `${hidden.slice(2)} is marked skip-worktree or assume-unchanged, so git would not say if it was changed`;
  }
  // refs/worktree/ is this worktree's alone, and goes with it.
  if ((await git(['for-each-ref', '--format=%(refname)', 'refs/worktree'], dir)).trim()) {
    return 'it has refs of its own under refs/worktree/';
  }
  return undefined;
}

/** Another worktree inside this one. Under a gitignored folder `git status` does not show it, and it would be deleted too. */
const nestedIn = (listed: ListedWorktree, all: readonly ListedWorktree[]): ListedWorktree | undefined =>
  all.find((w) => w !== listed && isInside(path.resolve(w.path), path.resolve(listed.path)));

export interface WorktreeCheckDeps {
  /**
   * git with `args` in `cwd`, no shell: stdout, or a rejection whose message is git's stderr. `timeoutMs` replaces the
   * usual limit; 0 is none.
   */
  git(args: string[], cwd: string, timeoutMs?: number): Promise<string>;
  /** gh with `args` in `cwd`, no shell, with a timeout: stdout, or a rejection (not installed, not signed in, timed out). */
  gh(args: string[], cwd: string): Promise<string>;
  exists(p: string): boolean;
  /** The root of the open vault, the one `itemStatus` reads; undefined when none is open. */
  vault(): string | undefined;
  /** The folder `dir` really is, read from disk each time (`realFolder` in vaultServer.ts); undefined when it can't be told. */
  realFolder(dir: string): string | undefined;
  /** The item's status as it is on disk now; undefined when the vault has no such item. Throws when the vault is not open. */
  itemStatus(key: string): Promise<string | undefined>;
  /** Why the folder is in use in this window (an open tab or terminal, a workspace folder, a session writing there), or undefined. */
  inUse(p: string): string | undefined;
}

export type WorktreeVerdict =
  /** No `status`: the record names no vault, so whether its item is closed is for the user to say. */
  | { remove: true; status?: string; branch?: string }
  /** `gone`: git no longer lists it, so the record can be dropped. */
  | { remove: false; reason: string; gone?: boolean; status?: string };

const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0].trim();

export const isClosed = (status: string | undefined): boolean => status === 'done' || status === 'disregard';

/**
 * The status of each item in `keys` as it is on disk now, undefined for one the vault does not have. The snapshot
 * holds every item in the vault. Fails when the items could not be listed: core then gives the ones it had before.
 */
export async function freshStatuses(
  host: { snapshot(): Promise<{ items: ReadonlyArray<{ key: string; status: string }>; errors: readonly string[] }> },
  keys: readonly string[],
): Promise<Map<string, string | undefined>> {
  const { items, errors } = await host.snapshot();
  const unlisted = itemsUnlisted(errors);
  if (unlisted) {
    throw new Error(unlisted);
  }
  const statuses = new Map(items.map((i) => [i.key, i.status]));
  return new Map(keys.map((k) => [k, statuses.get(k)]));
}

/** Branch names that finished work ends up in, beside each remote's default branch. */
const TRUNKS = ['main', 'master', 'dev', 'develop'];

/**
 * The names a PR from the worktree could have as its head: its branch's own, when a remote has one of that name; its
 * upstream's, which `git push -u origin HEAD:other` names differently; and that of every remote branch that contains its
 * HEAD, on a branch or detached, which `git push origin HEAD:other` leaves as the only trace (the branch may have moved on
 * since, as with GitHub's Update branch). Once a trunk contains HEAD, the work is merged and every later branch contains
 * it too, so then only the branches right at HEAD count. `unclear`: a ref whose branch can't be told, since a remote's
 * name may itself hold a slash.
 */
async function pushedAs(branch: string | undefined, rec: WorkerWorktreeRecord, git: WorktreeCheckDeps['git']): Promise<string[] | { unclear: string }> {
  const heads = new Set<string>();
  if (branch) {
    const remoteRefs = lines(await git(['for-each-ref', '--format=%(refname)', 'refs/remotes'], rec.repo));
    if (remoteRefs.some((r) => r.endsWith(`/${branch}`))) {
      heads.add(branch);
    }
    const [upstream = '', remote = ''] = (await git(['for-each-ref', '--format=%(upstream) %(upstream:remotename)', `refs/heads/${branch}`], rec.repo)).trim().split(' ');
    if (upstream.startsWith('refs/remotes/')) {
      const prefix = `refs/remotes/${remote}/`;
      if (!remote || !upstream.startsWith(prefix) || upstream.length === prefix.length) {
        return { unclear: upstream };
      }
      heads.add(upstream.slice(prefix.length));
    }
  }
  const remoteBranches = async (filter: '--contains' | '--points-at') =>
    lines(await git(['for-each-ref', filter, 'HEAD', '--format=%(refname) %(symref)', 'refs/remotes'], rec.path)).map((l) => l.split(' '));
  let refs = await remoteBranches('--contains');
  if (refs.length) {
    const remotes = lines(await git(['remote'], rec.repo));
    // `<remote>/HEAD` is a symbolic ref to the remote's default branch.
    const trunks = new Set([...refs.map(([, symref]) => symref), ...remotes.flatMap((r) => TRUNKS.map((t) => `refs/remotes/${r}/${t}`))]);
    if (refs.some(([ref]) => trunks.has(ref))) {
      refs = await remoteBranches('--points-at');
    }
    for (const [ref] of refs.filter(([, symref]) => !symref)) {
      const names = remotes.map((r) => `refs/remotes/${r}/`).filter((p) => ref.startsWith(p) && ref.length > p.length);
      if (!names.length) {
        return { unclear: ref };
      }
      // Remotes `team` and `team/fork` both fit `team/fork/x`: both readings are asked about.
      for (const p of names) {
        heads.add(ref.slice(p.length));
      }
    }
  }
  return [...heads];
}

const LEFTOVER = 'git no longer has it as a worktree, but its folder is still there: look through it and delete it yourself';
/** Still listed, but with no `.git` file in the folder: a removal that was stopped partway leaves it so. */
const LEFTOVER_LISTED =
  'git still lists it but can no longer use it, as after a removal that was interrupted, and its folder is still there: look through it and delete it yourself';

/** Why the open vault can't say whether the record's item is closed, or undefined when it is the item's own vault. */
function notItsVault(rec: WorkerWorktreeRecord, d: Pick<WorktreeCheckDeps, 'vault' | 'realFolder'>): { reason: string; unresolved?: true } | undefined {
  const open = d.vault();
  if (open === undefined) {
    return { reason: 'the agent vault is not open' };
  }
  if (rec.vaultUnresolved) {
    return {
      reason: `the real folder of its agent vault ${rec.vault} could not be found when its worker was started, so its item can't be checked: once it is finished, remove the worktree with git worktree remove`,
      unresolved: true,
    };
  }
  const real = d.realFolder(open);
  if (real === undefined) {
    return { reason: `the real folder of the open agent vault ${open} could not be found, so it can't be told whether its item ${rec.key} is in it`, unresolved: true };
  }
  return rec.vault !== undefined && samePath(rec.vault, real) ? undefined : { reason: `its item ${rec.key} is in another agent vault, ${rec.vault}` };
}

/** Whether the worktree may be removed now, and if not, why. Reads everything fresh; changes nothing. */
export async function checkWorktree(rec: WorkerWorktreeRecord, d: WorktreeCheckDeps): Promise<WorktreeVerdict> {
  if (!namedLikeOurs(rec)) {
    return { remove: false, reason: 'not a worktree Start a Worker made' };
  }
  if (!d.exists(rec.repo)) {
    return { remove: false, reason: `its repo ${rec.repo} is gone`, gone: true };
  }
  let all: ListedWorktree[];
  try {
    all = parseWorktreeList(await d.git(['worktree', 'list', '--porcelain'], rec.repo));
  } catch (err) {
    return { remove: false, reason: `git could not list the worktrees of ${rec.repo} (${firstLine(err)})` };
  }
  const listed = all.find((w) => samePath(w.path, rec.path));
  if (!listed || listed.prunable || !d.exists(rec.path)) {
    // Its folder may still be there: git lets go of a worktree even when it could not delete all of it, and one stopped
    // partway leaves it listed as prunable. What is in it can't be checked any more, so it is left to the user, and the
    // record stays until the folder is gone.
    return d.exists(rec.path)
      ? { remove: false, reason: listed ? LEFTOVER_LISTED : LEFTOVER }
      : { remove: false, reason: 'git no longer has it as a worktree', gone: true };
  }
  if (listed.locked) {
    return { remove: false, reason: 'it is locked' };
  }
  const nested = nestedIn(listed, all);
  if (nested) {
    return { remove: false, reason: `another worktree, ${nested.path}, is inside it` };
  }
  let status: string | undefined;
  if (rec.vault !== undefined) {
    let other = notItsVault(rec, d);
    if (other) {
      return { remove: false, reason: other.reason };
    }
    try {
      status = await d.itemStatus(rec.key);
    } catch (err) {
      return { remove: false, reason: `the agent vault could not be read (${firstLine(err)})` };
    }
    // The folder setting, or where a link in it leads, may have changed during the read.
    other = notItsVault(rec, d);
    if (other) {
      return { remove: false, reason: other.reason };
    }
    if (status === undefined) {
      return { remove: false, reason: `the agent vault has no item ${rec.key}` };
    }
    if (!isClosed(status)) {
      return { remove: false, reason: `${rec.key} is ${status.replace('_', ' ')}`, status };
    }
  }
  const using = d.inUse(rec.path);
  if (using) {
    return { remove: false, reason: using, status };
  }
  try {
    const work = await uncommittedWork(rec.path, d.git, d.exists);
    if (work) {
      return { remove: false, reason: work, status };
    }
  } catch (err) {
    return { remove: false, reason: `git could not check it for uncommitted work (${firstLine(err)})`, status };
  }
  const branch = listed.branch;
  try {
    const heads = await pushedAs(branch, rec, d.git);
    if (!Array.isArray(heads)) {
      return { remove: false, reason: `could not tell which branch ${heads.unclear} is on its remote, to check it for an open PR`, status };
    }
    for (const head of heads) {
      let open: unknown;
      try {
        open = JSON.parse(await d.gh(['pr', 'list', '--head', head, '--state', 'open', '--json', 'number'], rec.path));
      } catch (err) {
        return { remove: false, reason: `could not check for an open PR on ${head} (${firstLine(err)})`, status };
      }
      if (!Array.isArray(open)) {
        return { remove: false, reason: `could not check for an open PR on ${head} (gh gave no list)`, status };
      }
      if (open.length) {
        return { remove: false, reason: `${head} has an open PR`, status };
      }
    }
    if (!branch) {
      // A detached HEAD: once the worktree goes, nothing but its own reflog held a commit that no branch, remote branch
      // or tag has, so any such commit keeps it, whatever its subject.
      const loose = (await d.git(['rev-list', 'HEAD', '--not', '--branches', '--remotes', '--tags'], rec.path)).split(/\r?\n/).filter(Boolean);
      if (loose.length) {
        return { remove: false, reason: `${loose.length === 1 ? 'a commit' : `${loose.length} commits`} on its detached HEAD that no branch, remote or tag has`, status };
      }
      return { remove: true, status };
    }
    // On a branch, which is kept when the worktree goes: commits that no remote and no other local branch has (its own
    // branch left out; `--exclude` before `--branches` takes the name without refs/heads/), and whose subject no remote
    // has either (squash and rebase merges give new hashes, and GitHub's squash adds " (#12)" to the subject).
    const own = await d.git(['rev-list', '--no-merges', '--format=:%s', 'HEAD', '--not', '--remotes', `--exclude=${branch}`, '--branches'], rec.path);
    // Each commit is a `commit <hash>` line, then its subject after a colon.
    const subjects = lines(own).filter((l) => l.startsWith(':')).map((l) => l.slice(1));
    if (subjects.length) {
      const merged = new Set(lines(await d.git(['log', '--no-merges', '--format=%s', '--remotes'], rec.repo)).flatMap((s) => [s, s.replace(/ \(#\d+\)$/, '')]));
      const lost = subjects.filter((s) => !merged.has(s));
      if (lost.length) {
        return { remove: false, reason: `${lost.length === 1 ? 'a commit' : `${lost.length} commits`} on no remote and no other branch, such as "${lost[0]}"`, status };
      }
    }
  } catch (err) {
    return { remove: false, reason: `git could not check its commits (${firstLine(err)})`, status };
  }
  return { remove: true, status, branch };
}

export type RemoveResult = { removed: true } | { removed: false; reason: string; gone?: boolean };

/**
 * Removes one worktree after checking it again: `git worktree remove` with no `--force`, so git refuses a dirty or
 * locked one on its own as well. Nothing is ever deleted any other way: when git fails, what is left stays.
 */
export async function removeWorktree(rec: WorkerWorktreeRecord, d: WorktreeCheckDeps): Promise<RemoveResult> {
  const v = await checkWorktree(rec, d);
  if (!v.remove) {
    return { removed: false, reason: v.reason, ...(v.gone ? { gone: true } : {}) };
  }
  try {
    await d.git(removeArgs(rec.path), rec.repo, NO_LIMIT);
  } catch (err) {
    return { removed: false, reason: `git worktree remove failed (${firstLine(err)})` };
  }
  // git can succeed and still leave the folder, as with a junction in node_modules on Windows.
  return d.exists(rec.path) ? { removed: false, reason: LEFTOVER } : { removed: true };
}

/**
 * Removes the worktree a failed start made seconds ago, but only while it holds nothing but what `git worktree add`
 * checked out: still on a detached HEAD that some branch, remote branch or tag has, not locked, no other worktree inside
 * it, and nothing uncommitted. True when removed, its folder included.
 */
export async function discardUnusedWorktree(repo: string, dir: string, git: WorktreeCheckDeps['git'], exists: (p: string) => boolean = existsSync): Promise<boolean> {
  try {
    const all = parseWorktreeList(await git(['worktree', 'list', '--porcelain'], repo));
    const listed = all.find((w) => samePath(w.path, dir));
    if (!listed || listed.locked || listed.branch || listed.prunable || nestedIn(listed, all)) {
      return false;
    }
    if (await uncommittedWork(dir, git, exists)) {
      return false;
    }
    if ((await git(['rev-list', 'HEAD', '--not', '--branches', '--remotes', '--tags'], dir)).trim()) {
      return false;
    }
    await git(removeArgs(dir), repo, NO_LIMIT);
    return !exists(dir);
  } catch {
    return false;
  }
}

/** Whether `p` is inside one of `folders`. */
export const insideAny = (p: string, folders: readonly string[]): boolean => folders.some((f) => isInside(path.resolve(f), path.resolve(p)));

// ---------- the offer and the command ----------

export interface CleanerDeps extends WorktreeCheckDeps {
  records(): WorkerWorktreeRecord[];
  save(list: WorkerWorktreeRecord[]): Promise<void>;
  /** Whether the toast is wanted (the offer setting). */
  offerOn(): boolean;
  turnOfferOff(): Promise<void>;
  /** A non-modal note with buttons: the one clicked, if any. */
  toast(message: string, actions: string[]): Promise<string | undefined>;
  /** A multi-select pick: the rows picked, or undefined when cancelled. */
  pickMany<T>(rows: Array<{ label: string; description?: string; detail?: string; picked?: boolean; value: T }>, title: string): Promise<T[] | undefined>;
  info(message: string): void;
  /** Runs `task` with `title` shown until it ends: a large node_modules can take minutes to delete. */
  progress<T>(title: string, task: () => Promise<T>): Promise<T>;
  log(line: string): void;
  record?(event: Record<string, unknown>): void;
}

export const REMOVE = 'Remove';
export const REVIEW = 'Review…';
export const DONT_ASK = "Don't Ask Again";

/** Said of a worktree whose record names no vault, before its path. */
const NO_VAULT = 'Made by an older version, which did not note the vault: check that its item is finished.';

const statusWord = (s?: string) => (s === 'disregard' ? 'disregarded' : s ?? 'status not known');

export class WorkerWorktreeCleaner {
  /** Worktrees the toast has offered in this window: each is offered once. */
  private readonly offered = new Set<string>();
  /** Worktrees the log says the toast passed over because a vault's real folder can't be told: said once each. */
  private readonly unresolved = new Set<string>();
  private busy = false;
  /** Worktrees being removed now, which can take minutes: a second Remove meanwhile leaves them alone. */
  private readonly removing = new Set<string>();
  /** The closed items of a change that came while a pass ran: looked at once that pass is done. */
  private pending: ReadonlySet<string> | undefined;

  constructor(private readonly d: CleanerDeps) {}

  /** Records a worktree Start a Worker just made. */
  async add(rec: WorkerWorktreeRecord): Promise<void> {
    await this.d.save(withRecord(this.d.records(), rec));
  }

  /** Drops the record of one that was removed again. */
  async drop(dir: string): Promise<void> {
    await this.d.save(withoutRecord(this.d.records(), dir));
  }

  /** Every record checked, with the gone ones dropped from the list. */
  async scan(only?: (rec: WorkerWorktreeRecord) => boolean): Promise<Array<{ rec: WorkerWorktreeRecord; verdict: WorktreeVerdict }>> {
    const out: Array<{ rec: WorkerWorktreeRecord; verdict: WorktreeVerdict }> = [];
    for (const rec of this.d.records()) {
      if (only && !only(rec)) {
        continue;
      }
      out.push({ rec, verdict: await checkWorktree(rec, this.d) });
    }
    const gone = out.filter((r) => !r.verdict.remove && r.verdict.gone).map((r) => r.rec.path);
    if (gone.length) {
      // Read again just before the write, so a record another window added meanwhile is kept.
      await this.d.save(this.d.records().filter((r) => !gone.some((g) => samePath(g, r.path))));
    }
    return out.filter((r) => r.verdict.remove || !r.verdict.gone);
  }

  /**
   * The toast: offers the worktrees that may go and have not been offered in this window yet. `closedKeys` are the items
   * now done or disregarded in the open vault, so only the worktrees made for that vault's items are checked.
   */
  async offer(closedKeys: ReadonlySet<string>): Promise<void> {
    if (this.busy) {
      this.pending = closedKeys;
      return;
    }
    if (!this.d.offerOn()) {
      return;
    }
    const candidates = this.d.records().filter((r) => closedKeys.has(r.key) && r.vault !== undefined && !this.offered.has(norm(r.path)) && this.inOpenVault(r));
    if (!candidates.length) {
      this.d.record?.({ event: 'vault-worker-worktree-offer-pass', checked: [], offered: [] });
      return;
    }
    this.busy = true;
    let ready: Array<{ rec: WorkerWorktreeRecord; verdict: WorktreeVerdict }>;
    try {
      ready = (await this.scan((r) => candidates.includes(r))).filter((r) => r.verdict.remove);
    } finally {
      this.busy = false;
    }
    // e2e: that the pass ran, which worktrees it looked at and which it offers, so a scenario can tell "not offered".
    this.d.record?.({ event: 'vault-worker-worktree-offer-pass', checked: candidates.map((r) => r.key), offered: ready.map((r) => r.rec.key) });
    for (const r of ready) {
      this.offered.add(norm(r.rec.path));
    }
    const next = this.pending;
    this.pending = undefined;
    if (next) {
      void this.offer(next);
    }
    if (!ready.length) {
      return;
    }
    const names = ready.map((r) => `${r.rec.key} (${statusWord(r.verdict.status)})`);
    const message =
      ready.length === 1
        ? `The worker worktree for ${names[0]} has no uncommitted changes and no open PR. Remove it, along with any gitignored files in it, such as node_modules or .env?`
        : `The worker worktrees for ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} have no uncommitted changes and no open PR. Remove them, along with any gitignored files in them, such as node_modules or .env?`;
    this.d.record?.({ event: 'vault-worker-worktree-offer', keys: ready.map((r) => r.rec.key), paths: ready.map((r) => r.rec.path) });
    const choice = await this.d.toast(message, [REMOVE, REVIEW, DONT_ASK]);
    if (choice === REMOVE) {
      await this.removeAll(ready.map((r) => r.rec));
    } else if (choice === REVIEW) {
      await this.command();
    } else if (choice === DONT_ASK) {
      await this.d.turnOfferOff();
    }
  }

  private inOpenVault(rec: WorkerWorktreeRecord): boolean {
    const other = notItsVault(rec, this.d);
    if (other?.unresolved && !this.unresolved.has(norm(rec.path))) {
      this.unresolved.add(norm(rec.path));
      this.d.log(`Worker worktree ${rec.path} (${rec.key}) is not offered for removal: ${other.reason}.`);
    }
    return !other;
  }

  /**
   * Remove Finished Worker Worktrees…: a pick of the ones that may go; the others' reasons go to the log. One whose
   * record names no vault comes last and unticked, saying so.
   */
  async command(): Promise<void> {
    const all = await this.scan();
    const kept = all.filter((r) => !r.verdict.remove);
    for (const k of kept) {
      this.d.log(`Worker worktree ${k.rec.path} (${k.rec.key}) is kept: ${(k.verdict as { reason: string }).reason}.`);
    }
    this.d.record?.({ event: 'vault-worker-worktrees-checked', verdicts: all.map((r) => ({ key: r.rec.key, path: r.rec.path, remove: r.verdict.remove, reason: r.verdict.remove ? undefined : r.verdict.reason })) });
    const removable = all.filter((r) => r.verdict.remove);
    const ready = [...removable.filter((r) => r.rec.vault !== undefined), ...removable.filter((r) => r.rec.vault === undefined)];
    const keptNote = kept.length ? ` ${kept.length === 1 ? '1 worker worktree is' : `${kept.length} worker worktrees are`} kept: the SessionsAI Chat output says why.` : '';
    if (!ready.length) {
      this.d.info(`No worker worktree can be removed now.${keptNote}`);
      return;
    }
    const picked = await this.d.pickMany(
      ready.map((r) => ({
        label: `${r.rec.key} (${statusWord(r.verdict.status)})`,
        description: r.verdict.remove && r.verdict.branch ? r.verdict.branch : 'detached HEAD',
        detail: r.rec.vault === undefined ? `${NO_VAULT} ${r.rec.path}` : r.rec.path,
        picked: r.rec.vault !== undefined,
        value: r.rec,
      })),
      'Remove Finished Worker Worktrees',
    );
    if (!picked?.length) {
      return;
    }
    await this.removeAll(picked, keptNote);
  }

  private async removeOne(rec: WorkerWorktreeRecord): Promise<RemoveResult> {
    const key = norm(rec.path);
    if (this.removing.has(key)) {
      return { removed: false, reason: 'it is already being removed' };
    }
    this.removing.add(key);
    try {
      return await this.d.progress(`Removing the worker worktree for ${rec.key}. A large one can take a few minutes.`, () => removeWorktree(rec, this.d));
    } finally {
      this.removing.delete(key);
    }
  }

  private async removeAll(recs: WorkerWorktreeRecord[], note = ''): Promise<void> {
    let removed = 0;
    const failed: string[] = [];
    const dropped: string[] = [];
    for (const rec of recs) {
      const r = await this.removeOne(rec);
      if (r.removed) {
        removed++;
        dropped.push(rec.path);
        this.d.log(`Removed the worker worktree ${rec.path} (${rec.key}).`);
        this.d.record?.({ event: 'vault-worker-worktree-removed', key: rec.key, path: rec.path });
      } else {
        if (r.gone) {
          dropped.push(rec.path);
        }
        failed.push(`${rec.key}: ${r.reason}`);
        this.d.log(`Worker worktree ${rec.path} (${rec.key}) was not removed: ${r.reason}.`);
        this.d.record?.({ event: 'vault-worker-worktree-kept', key: rec.key, path: rec.path, reason: r.reason });
      }
    }
    if (dropped.length) {
      await this.d.save(this.d.records().filter((r) => !dropped.some((p) => samePath(p, r.path))));
    }
    const done = removed ? `Removed ${removed === 1 ? '1 worker worktree' : `${removed} worker worktrees`}.` : '';
    const not = failed.length ? ` Not removed: ${failed.join('; ')}.` : '';
    this.d.info(`${done}${not}${note}`.trim());
  }
}
