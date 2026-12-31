import * as path from 'path';
import type { ManagedSettings } from './defaultsProbe';
import { isInside, normalizePath } from './format';
import type { WorkerSettingsFiles, WorkerSettingsHandle } from './vaultWorkerFiles';
import { carriedSettings, Carried, CarryInput, leftOutLine, lostRules, MaybeSettings, needsManaged, refusedKeys, refusedNotice } from './workerSettings';
import { namedLikeOurs, samePath, workerFolderKey, WorkerWorktreeRecord } from './workerWorktrees';

/**
 * The `--settings` of every Claude Code process SessionsAI starts in a worktree it made for a worker (SA-604): the first
 * one, and each that continues the session later, in a new tab or terminal, also after a restart. The folder alone
 * decides, so a new session in such a worktree gets them too. No vscode import, so the tests drive it with fakes.
 *
 * A folder counts when a record Start a Worker wrote names a worktree it is in (workerWorktrees.ts), with no other
 * worktree or repo between the two, and the worktree's `.git` still leads to the recorded repo. In one that looks like a
 * worker's but has no record that can be used, nothing is passed, since only the record proves that SessionsAI made it, and
 * the user is told when that leaves something out (SA-853). A folder in no such worktree starts as if this were not here.
 * What is passed goes through `carriedSettings`, and only a file's path is put on a command line (vaultWorkerFiles.ts).
 *
 * Some starts put their arguments together at once, and whether `settings.local.json` is the user's own takes git
 * (`askLocal`). So a start waits for `prepare` first, and the answer counts only for the text git was asked about: with
 * none for the text that is there now, the file counts as the repo's.
 *
 * What Claude Code ignores in a repo's file can depend on the managed settings (`LOCKS` in workerSettings.ts, SA-610). Only
 * Claude Code knows those, so when the repo's files have such an entry, `prepare` asks it, for at most `MANAGED_WAIT_MS`.
 * Without an answer the entries are left out.
 */

/** How long a start waits for the managed settings. Claude Code usually says them within 2 seconds. */
export const MANAGED_WAIT_MS = 5_000;

export interface WorkerRepoSettingsDeps {
  /** The worktrees Start a Worker made, as they are recorded now. */
  records(): readonly WorkerWorktreeRecord[];
  files: WorkerSettingsFiles;
  /** The text of a file; undefined when there is none, null when it cannot be read (`readIfThere`). */
  readFile(p: string): string | undefined | null;
  /** Whether something is at `p`; true also when that can't be told. */
  isThere(p: string): boolean;
  /** The folder `dir` really is (`realFolder` in vaultServer.ts); undefined when it can't be told. */
  realFolder(dir: string): string | undefined;
  /** Whether the user has trusted `repo`, a main checkout, in Claude Code (`repoTrusted`); false when it can't be told. */
  trusted(repo: string): boolean;
  /** Runs git with `args` in `cwd` (no shell); rejects on a non-zero exit. */
  git(args: string[], cwd: string): Promise<string>;
  /** The user's own settings file. */
  userFile(): string;
  /** Asks Claude Code which managed settings it applies, unless a fresh answer is there. False when there is no answer. */
  askManaged(): Promise<boolean>;
  /** That answer: null for none; undefined when there is none yet or it may no longer be right. */
  managed(): ManagedSettings | null | undefined;
  managedWaitMs?: number;
  log(line: string): void;
  warn(message: string): void;
}

export interface WorkerSettingsStart {
  /** In a terminal, where Claude Code holds back more until its trust question is answered. */
  terminal: boolean;
  /** Nobody is watching (a keep-warm ping): what goes wrong is only logged. */
  quiet?: boolean;
  /** Why the settings file at `file` can't be on this start's command line, as the end of a sentence; undefined when it can. */
  refuse?(file: string): string | undefined;
}

/** A `WorkerSettingsHandle` that can also tell whether Claude Code took what the last `args()` gave. */
export interface WorkerRepoSettingsHandle extends WorkerSettingsHandle {
  /**
   * What the user is told when `response`, the process's `get_settings` reply, says that it refused `file` (SA-622), for the
   * tab to show: also a warning, once. `stopped`: the running turn is stopped for it. Undefined when it took the file.
   */
  refused(response: unknown, file: string, stopped: boolean): string | undefined;
}

/** Settings that can't be passed on: those of `of`, a repo or one of its files, and why, and what the user can do; or the whole text when it isn't all of them. */
type Problem = { of: string; why: string; then?: string } | { text: string };

/** Whose settings a problem or a log line is about: the item's key and the worktree. */
type Worker = Pick<WorkerWorktreeRecord, 'key' | 'path'>;

/** What `carriedSettings` takes, but for the managed settings, as it is on disk now. */
interface Input {
  input: Omit<CarryInput, 'managed'>;
  problems: Problem[];
  /** The two files. */
  paths: string[];
  /** Which of `FILES` are there, also one that can't be read. */
  there: string[];
}

interface Read {
  rec: WorkerWorktreeRecord;
  carried?: Carried;
  problems: Problem[];
  /** Which of the two files are there; undefined when they were not looked at. */
  there?: string[];
}

const FILES = ['settings.json', 'settings.local.json'] as const;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class WorkerRepoSettings {
  /** Per repo, what git said of `settings.local.json`, with the text it was asked about. */
  private readonly answers = new Map<string, { text?: string; own: boolean }>();
  /** Per repo, the question git is being asked now. */
  private readonly asking = new Map<string, Promise<void>>();
  /** The question about the managed settings Claude Code is being asked now, and whether the last one was answered in time. */
  private managedAsking?: Promise<void>;
  private managedKnown = false;
  /** Per worktree and kind of start, the last line logged of what is left out, so it is logged once. */
  private readonly logged = new Map<string, string>();
  /** Per worktree and kind of start, the last line logged of what its processes are given. */
  private readonly given = new Map<string, string>();
  /** What the user was told can't be passed on, once per worktree and reason in this window. */
  private readonly told = new Set<string>();

  constructor(private readonly deps: WorkerRepoSettingsDeps) {}

  /**
   * To be awaited before a start in `folder` checks that nothing else has the session: asks git what only git can say, and
   * Claude Code which managed settings apply when that matters for this repo. Undefined, at once, for a folder that is in no
   * worker's worktree. Starts at the same time share the questions.
   */
  prepare(folder: string | undefined): Promise<void> | undefined {
    const at = folder === undefined ? undefined : this.worktreeOf(folder);
    return folder !== undefined && at && !at.problem ? this.askAll(folder, at) : undefined;
  }

  private async askAll(folder: string, at: { rec: WorkerWorktreeRecord; root: string }): Promise<void> {
    await this.ask(at.rec.repo);
    // As in Chat here, where Claude Code takes the most from a repo that isn't trusted.
    if (needsManaged(this.input(folder, at, false).input)) {
      await this.askManaged();
    }
  }

  /** What a start in `folder` is given now, for the texts Start a Worker shows; undefined when there is nothing to give. */
  async first(folder: string, terminal: boolean): Promise<Carried | undefined> {
    await this.prepare(folder);
    return this.read(folder, terminal)?.carried;
  }

  /**
   * The settings of the processes started in the folder `folder` gives, for a tab or a terminal: each `args()` reads
   * everything again. Its file is held until `dispose`.
   */
  handle(folder: () => string | undefined, start: WorkerSettingsStart): WorkerRepoSettingsHandle {
    let now: { read?: Read; json?: string } = {};
    const held = this.deps.files.handle(() => {
      const at = folder();
      const read = at === undefined ? undefined : this.read(at, start.terminal);
      const settings = read?.carried?.settings;
      now = { read, json: settings && JSON.stringify(settings) };
      return now.json;
    });
    return {
      args: () => {
        now = {};
        const args = held.args();
        const { read, json } = now;
        if (!read) {
          const at = folder();
          const lost = at === undefined ? undefined : this.unrecorded(at);
          if (lost) {
            this.tell(lost.worker, lost.problem, start.quiet);
          }
          return args;
        }
        const { rec } = read;
        read.problems.forEach((p) => this.tell(rec, p, start.quiet));
        if (json && !args.length) {
          this.tell(rec, { of: rec.repo, why: "the file they go in couldn't be written" }, start.quiet);
        }
        const refused = args.length ? start.refuse?.(args[1]) : undefined;
        if (refused !== undefined) {
          this.tell(rec, { of: rec.repo, why: refused }, start.quiet);
          return [];
        }
        this.logGiven(read, !!args.length, start.terminal);
        return args;
      },
      refused: (response, file, stopped) => {
        const rec = now.read?.rec;
        const refused = rec && refusedKeys(response, file);
        if (!refused) {
          return undefined;
        }
        if (refused === 'unknown' || !refused.all) {
          this.deps.log(`Worker on ${rec.key}: ${refused === 'unknown' ? "Claude Code didn't say whether it took the settings passed to it" : `Claude Code refused some of the settings passed to it: ${refused.keys.join(', ')}`}.`);
          return undefined;
        }
        const text = refusedNotice(refused.keys, rec.path, rec.repo, stopped);
        this.tell(rec, { text }, start.quiet);
        return text;
      },
      dispose: () => held.dispose(),
    };
  }

  /** Says in the log, once per worktree until it changes, what the start is given, so a later report can be read from there. */
  private logGiven({ rec, there }: Read, given: boolean, terminal: boolean): void {
    if (!there) {
      return;
    }
    const files = there.map((f) => `.claude/${f}`).join(' and ');
    const line = !there.length
      ? `${rec.repo} has no .claude settings files to pass to ${rec.path}.`
      : given
        ? `the settings of ${rec.repo} are passed to ${rec.path}, from ${files}.`
        : `nothing in ${files} of ${rec.repo} is passed to ${rec.path}.`;
    const key = `${terminal ? 'terminal' : 'chat'}\0${normalizePath(rec.path)}`;
    if (line !== this.given.get(key)) {
      this.given.set(key, line);
      this.deps.log(`Worker on ${rec.key}: ${line}`);
    }
  }

  /**
   * For a folder `worktreeOf` finds no record for: the worktree it is in, when that is named and placed as Start a Worker
   * does it, still belongs to the repo above it, and lacks settings that repo has. Undefined in any other folder.
   */
  private unrecorded(folder: string): { worker: Worker; problem: Problem } | undefined {
    const d = this.deps;
    const real = d.realFolder(folder);
    // The path as given counts only when the real one can't be told: a link in a worktree may lead out of it.
    let root = path.resolve(real ?? folder);
    while (!d.isThere(path.join(root, '.git'))) {
      const up = path.dirname(root);
      if (up === root) {
        return undefined;
      }
      root = up;
    }
    const key = workerFolderKey(root);
    const repo = path.resolve(root, '..', '..', '..');
    if (!key) {
      return undefined;
    }
    const [ours, theirs] = [this.commonGitDir(root), this.commonGitDir(repo)];
    if (real !== undefined && (ours === undefined || theirs === undefined || !samePath(ours, theirs))) {
      return undefined;
    }
    // One that is the same in the worktree, as a committed one is, Claude Code reads there itself.
    const lacks = FILES.some((f) => {
      const text = d.readFile(path.join(repo, '.claude', f));
      return text === null || (!!text?.trim() && text !== d.readFile(path.join(root, '.claude', f)));
    });
    if (!lacks) {
      return undefined;
    }
    const recorded = d.records().some((r) => namedLikeOurs(r) && samePath(r.path, root));
    return {
      worker: { key, path: root },
      problem: {
        of: repo,
        why: recorded ? "it can't be told which folder that is" : 'SessionsAI has no record that it made that worktree',
        then: `To have them, start a new worker on ${key}, or commit the settings to the repo and bring that commit into the worktree.`,
      },
    };
  }

  private tell(rec: Worker, p: Problem, quiet = false): void {
    const text = 'text' in p ? p.text : `The hooks and permission rules of ${p.of} could not be passed to the Claude Code session in ${rec.path}: ${p.why}. The session runs without the ones that are not committed.${p.then ? ` ${p.then}` : ''}`;
    if (quiet || this.told.has(text)) {
      this.deps.log(`Worker on ${rec.key}: ${text}`);
      return;
    }
    this.told.add(text);
    this.deps.log(`Worker on ${rec.key}: ${text}`);
    this.deps.warn(text);
  }

  /**
   * The record of the worker's worktree `folder` is in, or undefined; of two with one inside the other, the inner one's.
   * `root` is its real folder.
   * `problem`: it is recorded, but its `.git` no longer leads to the recorded repo, or that is gone. Real folders are
   * compared, so a link in the worktree that leads out of it is not in it. Read from disk, with no git process, since some
   * starts can't wait for one.
   */
  private worktreeOf(folder: string): { rec: WorkerWorktreeRecord; root: string; problem?: Problem } | undefined {
    const d = this.deps;
    const recs = d.records().filter(namedLikeOurs);
    const at = recs.length ? d.realFolder(folder) : undefined;
    if (at === undefined) {
      return undefined;
    }
    let inner: { rec: WorkerWorktreeRecord; root: string } | undefined;
    for (const rec of recs) {
      const root = d.realFolder(rec.path);
      // All of them have `at` in them, so the longer path is the one inside the other.
      if (root !== undefined && isInside(at, root) && root.length > (inner?.root.length ?? 0)) {
        inner = { rec, root };
      }
    }
    if (!inner) {
      return undefined;
    }
    const { rec, root } = inner;
    for (let dir = at; !samePath(dir, root); dir = path.dirname(dir)) {
      if (d.isThere(path.join(dir, '.git'))) {
        return undefined;
      }
    }
    const [ours, theirs] = [this.commonGitDir(rec.path), this.commonGitDir(rec.repo)];
    return ours !== undefined && theirs !== undefined && samePath(ours, theirs)
      ? { rec, root }
      : { rec, root, problem: { of: rec.repo, why: `that folder is no longer a worktree of ${rec.repo}` } };
  }

  /** The git folder that `dir`, a checkout, shares with the other worktrees of its repo; undefined when it can't be told. */
  private commonGitDir(dir: string): string | undefined {
    const d = this.deps;
    let gitDir = path.join(dir, '.git');
    // A file in a worktree or a submodule: null or undefined for a folder.
    const text = d.readFile(gitDir);
    if (typeof text === 'string') {
      const to = /^gitdir: ([^\r\n]+)/.exec(text)?.[1];
      if (!to) {
        return undefined;
      }
      gitDir = path.resolve(dir, to);
    }
    const common = d.readFile(path.join(gitDir, 'commondir'));
    return d.realFolder(typeof common === 'string' ? path.resolve(gitDir, common.replace(/\r?\n$/, '')) : gitDir);
  }

  /** Both settings files of the repo `folder`'s worktree belongs to, read now, as they may be passed on. */
  private read(folder: string, terminal: boolean): Read | undefined {
    const at = this.worktreeOf(folder);
    if (!at) {
      return undefined;
    }
    const { rec } = at;
    if (at.problem) {
      return { rec, problems: [at.problem] };
    }
    const d = this.deps;
    const { input, problems, paths, there } = this.input(folder, at, terminal);
    const managed = this.managedKnown ? d.managed() : undefined;
    // When they can't change what is passed on, they are no reason for what is left out, and nothing is asked.
    const unknown = managed === undefined && needsManaged(input);
    const carried = carriedSettings({ ...input, managed: unknown ? 'unknown' : (managed ?? undefined) });
    if (unknown) {
      // Too late for this start, as with git.
      void this.askManaged();
    }
    // Told by `handle`, when a process gets the rest.
    FILES.forEach((f, i) => {
      const text = lostRules(carried.leftOut, f, paths[i], rec.path);
      if (text) {
        problems.push({ text });
      }
    });
    const line = [
      carried.leftOut.length ? `left out of the settings of ${rec.repo}: ${leftOutLine(carried.leftOut)}.` : '',
      carried.stopped ? `only the ask and deny rules, hooks and blocked paths of ${rec.repo} are passed on, since the last check found: ${carried.stopped.join(', ')}.` : '',
      carried.unrooted ? `rules of ${rec.repo} with a path that starts with a slash, such as Read(/x), may not apply: a rule can't name the folder ${rec.path}, such as one on a network path.` : '',
    ].filter(Boolean).join(' ');
    const key = `${terminal ? 'terminal' : 'chat'}\0${normalizePath(rec.path)}`;
    if (line && line !== this.logged.get(key)) {
      d.log(`Worker on ${rec.key}: ${line}`);
    }
    this.logged.set(key, line);
    return { rec, carried, problems, there };
  }

  /** The repo's two settings files and all that decides what of them is passed on, but for the managed settings, read now. */
  private input(folder: string, { rec, root }: { rec: WorkerWorktreeRecord; root: string }, terminal: boolean): Input {
    const d = this.deps;
    const problems: Problem[] = [];
    /** The settings in `text`; null, with `problem` told, when it has some that can't be read. */
    const parsed = (text: string | undefined | null, problem?: (why: string) => void): unknown => {
      if (text === null) {
        problem?.("the file can't be read");
        return null;
      }
      // Claude Code reads a file with a byte order mark, which JSON.parse refuses (SA-607).
      const json = text?.replace(/^\uFEFF/, '');
      if (!json?.trim()) {
        return undefined;
      }
      try {
        return JSON.parse(json) as unknown;
      } catch {
        problem?.('the file is not JSON');
        return null;
      }
    };
    const paths = FILES.map((f) => path.join(rec.repo, '.claude', f));
    const texts = paths.map((p) => d.readFile(p));
    const answer = this.answers.get(normalizePath(rec.repo));
    const known = !!answer && answer.text === (texts[1] ?? undefined);
    if (!known) {
      // Too late for this start; the next one has the answer.
      void this.ask(rec.repo);
    }
    const [shared, local] = paths.map((p, i) => parsed(texts[i], (why) => problems.push({ of: p, why })));
    const user = parsed(d.readFile(d.userFile()));
    return {
      input: {
        shared,
        local,
        user: user === null ? 'unknown' : (user as MaybeSettings),
        // Trust is read each time too: the user may give it, or take it back, between two processes.
        trusted: d.trusted(rec.repo),
        localIsOwn: known && answer.own,
        terminal,
        // Its root, also for a start in a folder inside it: a rule such as Read(/x) in the repo's file is meant from there.
        worktree: samePath(root, rec.path) ? [rec.path] : isInside(folder, root) ? [root, rec.path] : [rec.path, root],
      },
      problems,
      paths,
      there: FILES.filter((_, i) => texts[i] !== undefined),
    };
  }

  /**
   * Asks Claude Code for the managed settings, or waits for the question under way. Never rejects, nor takes longer than
   * `MANAGED_WAIT_MS`.
   */
  private async askManaged(): Promise<void> {
    const asking = (this.managedAsking ??= this.deps
      .askManaged()
      .catch((err: unknown) => {
        this.deps.log(`Worker settings: Claude Code could not be asked for the managed settings: ${message(err)}`);
        return false;
      })
      .then((known) => {
        this.managedKnown = known;
        this.managedAsking = undefined;
      }));
    const ms = this.deps.managedWaitMs ?? MANAGED_WAIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), ms)));
    if (await Promise.race([asking.then(() => false), late])) {
      // An older answer doesn't count either. This one does for the next start, when it still comes.
      this.managedKnown = false;
      this.deps.log(`Worker settings: Claude Code did not say within ${ms / 1000} s which managed settings apply.`);
    }
    clearTimeout(timer);
  }

  /** Asks git about `repo`'s `settings.local.json` and keeps the answer; the question under way when there is one. Never rejects. */
  private ask(repo: string): Promise<void> {
    const key = normalizePath(repo);
    let asking = this.asking.get(key);
    if (!asking) {
      asking = this.askLocal(repo).then((answer) => {
        this.answers.set(key, answer);
        this.asking.delete(key);
      });
      this.asking.set(key, asking);
    }
    return asking;
  }

  /**
   * The text of `repo`'s `.claude/settings.local.json`, and whether it is the user's own, which git does not track and no
   * link leads to: Claude Code takes any other for the repo's (SA-608). The text is read before git is asked, so the
   * answer is never for a file that came later. Git is asked in the repo and in `.claude`, which can be a repo of its own (a
   * submodule, a nested clone). There it is told to use neither a bare repo nor a file watcher, since the repo's files
   * could make up both, and git would run the watcher they name.
   *
   * A pull writes its files first and its index last, and git calls them untracked until then. It holds the index's lock
   * all that time, so with one there, looked for after the text is read, the file counts as the repo's. That answer comes
   * without the text, so it is not kept: git is asked again for the next process.
   */
  private async askLocal(repo: string): Promise<{ text?: string; own: boolean }> {
    const d = this.deps;
    const dir = path.join(repo, '.claude');
    const text = d.readFile(path.join(dir, 'settings.local.json')) ?? undefined;
    if (text === undefined) {
      return { own: false };
    }
    const [root, real] = [d.realFolder(repo), d.realFolder(dir)];
    if (!root || !real || normalizePath(real) !== normalizePath(path.join(root, '.claude'))) {
      return { text, own: false };
    }
    const plain = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false'];
    try {
      for (const [cwd, config] of [[repo, []], [dir, plain]] as Array<[string, string[]]>) {
        // Where git keeps it: a submodule's or a worktree's is not in the folder's own .git.
        const lock = (await d.git([...config, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock'], cwd)).replace(/\r?\n$/, '');
        if (!path.isAbsolute(lock)) {
          throw new Error('no path for index.lock');
        }
        if (d.isThere(lock)) {
          d.log(`Worker settings: git is changing files (${lock} is there), so for now settings.local.json counts as the repo's.`);
          return { own: false };
        }
      }
      const tracked =
        (await d.git(['ls-files', '--', ':(top,icase).claude/settings.local.json'], repo)) +
        (await d.git([...plain, 'ls-files', '--', ':(icase)settings.local.json'], dir));
      return { text, own: !tracked.trim() };
    } catch (err) {
      d.log(`Worker settings: git could not say whether it tracks settings.local.json, so it counts as the repo's: ${message(err)}`);
      return { text, own: false };
    }
  }
}
