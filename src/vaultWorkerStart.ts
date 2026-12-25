import * as path from 'path';
import {
  defaultAgent,
  mainCheckoutFrom,
  mainCheckoutOf,
  projectEntry,
  recentStart,
  relativeHookCommands,
  withProjectEntry,
  workerName,
  workerPrompt,
  workerRefusal,
  worktreeName,
} from './vaultWorker';
import { normalizePath } from './format';
import { carriedSettings, Carried, leftOutLine, leftOutNotice } from './workerSettings';
import type { UsageLimits } from './usageLimits';
import { withSlowNotice } from './vaultItemEdits';
import { recordedVault, RecordedVault } from './workerWorktrees';
import { usageGate, usageWarning, usageWarnOff, UsageWarnThresholds, WORKER_USAGE_WARN_DEFAULTS, windowText } from './workerUsageGate';

/**
 * Start a worker on a ready agent vault item (SA-438): the flow from a row's, a panel's or the palette's Start a
 * Worker to a Claude Code session in Chat here or a terminal. Everything it asks, reads and starts goes through
 * `WorkerStartDeps`, so the tests drive it with no VS Code; extension.ts gives it the real ones.
 *
 * 1. The item is read fresh from the vault and refused, saying why, when it is not ready (assigned, not To do,
 *    waiting, an umbrella). The view's own `ready` flag only decides whether the button shows.
 * 2. A second start on the same item within 15 minutes, while it is still unassigned, asks first. So does a plan whose
 *    5-hour or weekly usage is at or over the user's thresholds (SA-460); figures that cannot be read never stop it.
 * 3. The folder: the projects setting's, else a picker. The agent: the setting's, else a picker of the agents found.
 * 4. With `agentVault.giveToSessions` off, a modal: turn it on, start anyway, or cancel.
 * 5. The item is read fresh again (the pickers took time), then a git worktree is made for the worker (by default),
 *    and the session starts there with the folder's `.claude` settings passed in, read fresh at each process start,
 *    without what Claude Code would not take from the files themselves (workerSettings.ts, SA-608).
 *    A project agent missing from a `.claude/agents` of the worktree's own refuses the start (SA-594).
 *
 * The start belongs to the vault open when it began: both reads, and a last check just before the session starts,
 * refuse it once another vault is open (SA-547).
 */

/** A row of a quick pick, with the value it stands for. */
export interface PickRow<T> {
  label: string;
  description?: string;
  detail?: string;
  value: T;
}

export interface WorkerItemInfo {
  key: string;
  project: string;
  summary: string;
  type: string;
  status: string;
  assignee?: string;
  labels?: string[];
  cadence?: string;
  startDate?: string;
}

export interface WorkerStartDeps {
  /** The item as it is on disk now, with core's readiness and its unmet dependencies; throws when the vault is not open. */
  fresh(key: string): Promise<{ item: WorkerItemInfo | undefined; ready: boolean; unmet: Array<{ key: string; status?: string }> }>;
  /** The settings this flow reads. */
  settings(): { projects: unknown; startIn: 'chatHere' | 'terminal'; worktree: boolean; giveToSessions: boolean; usageWarn?: UsageWarnThresholds };
  /**
   * The plan's usage figures for the warning (SA-460): the stored ones when fresh, else a Check now style check (no
   * turn, no tokens), which settles within its own timeout. `error` says why there are none. Absent: no warning.
   */
  usage?(): Promise<{ limits?: UsageLimits; error?: string }>;
  /** Writes the projects setting (user settings) or turns giveToSessions on. */
  setProjects(value: Record<string, unknown>): Promise<void>;
  setGiveToSessions(on: boolean): Promise<void>;
  isDirectory(p: string): boolean;
  isFile(p: string): boolean;
  /** Whether something is at `p`; true also when that can't be told. */
  isThere(p: string): boolean;
  /** The root of the vault the window has now, also while it opens or after it failed to; undefined when it has none. */
  vaultFolder(): string | undefined;
  /** The folder `dir` really is (`realFolder` in vaultServer.ts); undefined when it can't be told. */
  realFolder(dir: string): string | undefined;
  /**
   * Why a terminal in `repo` cannot start a worker as `agent` with this name and first message, or undefined: a script on
   * Windows not safe to give it (SA-532), or a variable in the claudeCommand setting that can't be filled in (SA-535).
   */
  terminalRefusal(agent: string | undefined, repo: string, text: { name: string; prompt: string }): string | undefined;
  /** Whether the user has trusted `repo`, a main checkout, in Claude Code (`repoTrusted`); false when it can't be told. */
  trusted(repo: string): boolean;
  /** The text of a file, or undefined when it cannot be read. */
  readFile(p: string): string | undefined;
  /** The workspace's folders, and the folders of loaded sessions that worked on the project's items, newest first. */
  folderCandidates(project: string): string[];
  /** Agents for a session in `folder`: the project's and the user's, by name. */
  agents(folder: string): Promise<Array<{ name: string; description?: string; scope: 'project' | 'user'; filePath: string }>>;
  /** Runs git with `args` in `cwd` (no shell); rejects on a non-zero exit. */
  git(args: string[], cwd: string): Promise<string>;
  /**
   * Starts the session. `settings` builds the `--settings` JSON, fresh, for each process; undefined for none. 'closed'
   * when nothing ran: the new tab closed before the worker started.
   */
  start(how: 'chatHere' | 'terminal', opts: { cwd: string; agent?: string; prompt: string; name: string; settings: () => string | undefined }): Promise<boolean | 'closed'>;
  /** A worktree was made for a worker that started (SA-459): recorded, so it can be offered for removal later. */
  worktreeMade?(rec: { path: string; repo: string; key: string } & RecordedVault): Promise<void>;
  /** Removes the worktree of a start where nothing ran, if it holds only what was checked out; true when removed. */
  discardWorktree?(repo: string, dir: string): Promise<boolean>;
  /** Shows `title` as a progress note until `done` settles: for a discard that takes more than a moment (SA-485). */
  discarding?(title: string, done: Promise<void>): void;
  pick<T>(rows: PickRow<T>[], opts: { title: string; placeHolder: string }): Promise<PickRow<T> | undefined>;
  chooseFolder(title: string): Promise<string | undefined>;
  /** A modal question: the action chosen, or undefined for Cancel. */
  ask(message: string, detail: string | undefined, actions: string[]): Promise<string | undefined>;
  warn(message: string): void;
  /** A non-modal note, with buttons: the one clicked, if any. */
  inform(message: string, actions?: string[]): Promise<string | undefined>;
  log(line: string): void;
  now(): number;
  randomHex(): string;
  /** e2e only: what happened, for the scenarios. */
  record?(event: Record<string, unknown>): void;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const CHOOSE = '\0choose';

/** An item across vaults: another vault can have an item with the same key (SA-547). */
const startId = (vault: string | undefined, key: string) => `${vault === undefined ? '' : normalizePath(vault)}\0${key}`;

/** The folder picker: the setting's stale path named in the title, then the candidates, then Choose a folder…. */
export async function pickRepoFolder(
  d: Pick<WorkerStartDeps, 'folderCandidates' | 'isDirectory' | 'pick' | 'chooseFolder'>,
  project: string,
  title: string,
  stale?: string,
): Promise<string | undefined> {
  const seen = new Set<string>();
  const rows: PickRow<string>[] = [];
  for (const f of d.folderCandidates(project)) {
    const main = mainCheckoutOf(f);
    const k = process.platform === 'win32' ? main.toLowerCase() : main;
    if (seen.has(k) || !d.isDirectory(main)) {
      continue;
    }
    seen.add(k);
    rows.push({ label: `$(root-folder) ${path.basename(main) || main}`, description: main, value: main });
  }
  rows.push({ label: '$(folder-opened) Choose a folder…', description: 'the repo this project works in', value: CHOOSE });
  const picked = await d.pick(rows, {
    title: stale ? `${title}: folder (${stale} is not a folder)` : `${title}: folder`,
    placeHolder: `The folder of the repo ${project} works in`,
  });
  if (!picked) {
    return undefined;
  }
  return picked.value === CHOOSE ? d.chooseFolder(title) : picked.value;
}

export class WorkerStarter {
  /** `startId` -> when a worker was last started on that item, in this window. */
  private readonly starts = new Map<string, number>();
  /** The `startId`s being started now, so a double click starts one. */
  private readonly busy = new Set<string>();
  /** What of a repo's settings the user was told is left out, each once in this window (SA-608). */
  private readonly toldLeftOut = new Set<string>();

  constructor(private readonly deps: WorkerStartDeps) {}

  /** Runs the whole flow for `key`; true when a session started. */
  async start(key: string): Promise<boolean> {
    // Kept for the whole start: the folder setting may change at any step, and the new vault can have the same key.
    const vault = this.deps.vaultFolder();
    // What a worktree's record says of it: a link in its path may lead to another vault later (SA-548).
    const home = recordedVault(vault, this.deps.realFolder);
    const id = startId(vault, key);
    if (this.busy.has(id)) {
      return false;
    }
    this.busy.add(id);
    try {
      return await this.run(key, vault, home);
    } catch (err) {
      this.deps.log(`Start a worker on ${key}: ${message(err)}`);
      this.deps.warn(`Could not start a worker on ${key}: ${message(err)}`);
      return false;
    } finally {
      this.busy.delete(id);
    }
  }

  /** Throws when another vault than `vault`, the one the start began in, is open now. */
  private checkVault(vault: string | undefined): void {
    const now = this.deps.vaultFolder();
    if (now !== undefined && startId(now, '') !== startId(vault, '')) {
      throw new Error('The agent vault folder changed while the worker was being started. No worker was started.');
    }
  }

  /** The item if a worker may start on it now; otherwise says why and returns undefined. Throws when the vault is another one. */
  private async check(key: string, vault: string | undefined): Promise<WorkerItemInfo | undefined> {
    this.checkVault(vault);
    const { item, ready, unmet } = await this.deps.fresh(key).catch((err) => {
      // A vault let go of during the read fails it: say the folder changed when that is why.
      this.checkVault(vault);
      throw err;
    });
    this.checkVault(vault);
    const refusal = workerRefusal(key, item, ready, unmet);
    if (refusal || !item) {
      this.deps.record?.({ event: 'vault-start-worker-refused', key, reason: refusal });
      this.deps.warn(refusal ?? `The agent vault has no item ${key}.`);
      return undefined;
    }
    return item;
  }

  private async run(key: string, vault: string | undefined, home: RecordedVault): Promise<boolean> {
    let item = await this.check(key, vault);
    if (!item) {
      return false;
    }
    const d = this.deps;
    const minutes = recentStart(this.starts, startId(vault, key), d.now());
    if (minutes !== undefined) {
      const AGAIN = 'Start Another';
      const ago = minutes < 1 ? 'less than a minute ago' : minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
      if ((await d.ask(`A worker was started on ${key} ${ago} and has not claimed it yet. Start another?`, undefined, [AGAIN])) !== AGAIN) {
        return false;
      }
    }
    const settings = d.settings();
    // The plan's usage: asked before any picker, so nothing is picked or made for a start that is then cancelled.
    if (!(await this.usageAllows(key, settings.usageWarn ?? WORKER_USAGE_WARN_DEFAULTS))) {
      return false;
    }
    const entry = projectEntry(settings.projects, item.project);
    const title = `Start a Worker on ${key}`;

    // The folder: the setting's, else picked.
    let folder = entry.folder && d.isDirectory(entry.folder) ? entry.folder : undefined;
    const fromSetting = !!folder;
    if (!folder) {
      folder = await pickRepoFolder(d, item.project, title, entry.folder);
      if (!folder) {
        return false;
      }
    }

    // The repo: the main checkout, even for a folder that is itself a worktree, so agents, settings and the new
    // worktree all come from it. Asked here, before anything else is, when the folder is not a repo.
    const where = await this.repoOf(folder, settings.worktree);
    if (!where) {
      return false;
    }

    // The agent: the setting's when the folder has it, else picked.
    const agents = await d.agents(where.repo);
    const names = agents.map((a) => a.name);
    let agent: string | undefined;
    let agentFromSetting = false;
    if (entry.agent && names.includes(entry.agent)) {
      agent = entry.agent;
      agentFromSetting = true;
    } else if (agents.length) {
      const first = defaultAgent(names, entry.agent);
      const rows: PickRow<string | undefined>[] = [
        ...agents.map((a) => ({
          label: `$(${a.scope === 'project' ? 'folder' : 'account'}) ${a.name}`,
          description: `${a.scope === 'project' ? 'project agent' : 'user agent'}${a.name === first ? ' · suggested' : ''}`,
          ...(a.description ? { detail: a.description.length > 200 ? `${a.description.slice(0, 199)}…` : a.description } : {}),
          value: a.name,
        })),
        { label: '$(settings-gear) Default (no agent)', description: 'the session follows the vault protocol', value: undefined },
      ];
      // The suggested agent first; with none, Default (no agent) first.
      const top = rows.findIndex((r) => r.value === first);
      rows.unshift(...rows.splice(top, 1));
      const picked = await d.pick(rows, { title: `${title}: agent`, placeHolder: 'The Claude Code agent the worker starts as (claude --agent)' });
      if (!picked) {
        return false;
      }
      agent = picked.value;
    }

    // Only a worker with no agent is told of the vault's PROTOCOL.md, and only when there is one (SA-530).
    const text = (summary: string) => {
      const file = !agent && vault ? path.join(vault, 'PROTOCOL.md') : undefined;
      const protocol = file && d.isFile(file) ? file : undefined;
      return { prompt: workerPrompt(key, summary, { hasAgent: !!agent, protocol }), name: workerName(key, summary) };
    };

    // Before the setting below is turned on or a worktree is made.
    const refusal = settings.startIn === 'terminal' ? d.terminalRefusal(agent, where.repo, text(item.summary)) : undefined;
    if (refusal) {
      d.record?.({ event: 'vault-start-worker-refused', key, reason: refusal });
      d.warn(refusal);
      return false;
    }

    // The vault server: the user's setting decides; asked when it is off.
    if (!settings.giveToSessions) {
      const ON = 'Turn It On and Start';
      const ANYWAY = 'Start Anyway';
      const choice = await d.ask(
        `SessionsAI is not giving its sessions the agent vault server, so the worker on ${key} would need its own agent-vault MCP server to claim it.`,
        'Turn It On and Start turns on the claudeSessions.agentVault.giveToSessions setting. Start Anyway relies on an agent-vault server in your own Claude Code config.',
        [ON, ANYWAY],
      );
      if (choice === ON) {
        await d.setGiveToSessions(true);
      } else if (choice !== ANYWAY) {
        return false;
      }
    }

    // Read fresh again: the pickers took time, and another agent may have claimed it meanwhile.
    item = await this.check(key, vault);
    if (!item) {
      return false;
    }

    const cwd = where.worktree ? await this.makeWorktree(key, where.repo) : where.repo;
    if (!cwd) {
      return false;
    }
    const settingsDir = path.join(where.repo, '.claude');
    // In the repo itself Claude Code reads its own settings; only a worktree needs them passed.
    const carry = cwd !== where.repo;
    const how = settings.startIn;
    // Whether settings.local.json is the user's own is known only for the text git was asked about: a pull can put another
    // file in its place while the tab is open. Other text counts as the repo's, and git is asked for the next process.
    let asked = carry ? await this.askLocal(where.repo) : { own: false };
    let asking = false;
    let logged = '';
    const carried = (): Carried => {
      const read = (f: string, text: string | undefined) => {
        if (text === undefined) {
          return undefined;
        }
        try {
          return JSON.parse(text) as unknown;
        } catch {
          d.log(`Start a worker on ${key}: ${path.join(settingsDir, f)} is not JSON, so it is left out.`);
          return undefined;
        }
      };
      const texts = ['settings.json', 'settings.local.json'].map((f) => d.readFile(path.join(settingsDir, f)));
      const known = texts[1] === asked.text;
      if (!known && !asking) {
        asking = true;
        void this.askLocal(where.repo).then((a) => {
          asked = a;
          asking = false;
        });
      }
      // Trust is read each time too: the user may give it, or take it back, between two processes.
      const got = carriedSettings({
        shared: read('settings.json', texts[0]),
        local: read('settings.local.json', texts[1]),
        trusted: d.trusted(where.repo),
        localIsOwn: known && asked.own,
        terminal: how === 'terminal',
      });
      const line = [
        got.leftOut.length ? `left out of the settings of ${where.repo}: ${leftOutLine(got.leftOut)}.` : '',
        got.stopped ? `only ask and deny rules and hooks of ${where.repo} are passed on, since the last check found: ${got.stopped.join(', ')}.` : '',
      ].filter(Boolean).join(' ');
      if (line && line !== logged) {
        d.log(`Start a worker on ${key}: ${line}`);
      }
      logged = line;
      return got;
    };
    const first = carry ? carried() : undefined;
    const relative = relativeHookCommands(first?.settings);
    const made = cwd !== where.repo;
    const chosen = agents.find((a) => a.name === agent);
    if (made && chosen?.scope === 'project' && (await this.agentMissing(chosen.name, cwd))) {
      await this.giveBack(key, home, where.repo, cwd);
      const file = path.relative(where.repo, chosen.filePath).replace(/\\/g, '/');
      const reason = `No worker was started on ${key}: the agent ${chosen.name} is not in the worktree made for it, because its file is not committed. Commit ${file} in ${where.repo} first, then start the worker again.`;
      d.record?.({ event: 'vault-start-worker-refused', key, reason });
      d.warn(reason);
      return false;
    }
    // The worktree took time, and the session's vault server is the one of the folder set when its process starts.
    try {
      this.checkVault(vault);
    } catch (err) {
      if (made) {
        await this.giveBack(key, home, where.repo, cwd);
      }
      throw err;
    }
    const ok = await d.start(how, {
      cwd,
      agent,
      ...text(item.summary),
      settings: () => {
        if (!carry) {
          return undefined;
        }
        const m = carried().settings;
        return m ? JSON.stringify(m) : undefined;
      },
    });
    if (ok === 'closed') {
      if (made) {
        await this.giveBack(key, home, where.repo, cwd);
      }
      return false;
    }
    // Recorded, so it can be offered for removal once the item closes: also when the first message waits in the new
    // tab's box (ok false), since it may be sent from there.
    if (made) {
      await d.worktreeMade?.({ path: cwd, repo: where.repo, key, ...home });
    }
    if (!ok) {
      return false;
    }
    this.starts.set(startId(vault, key), d.now());
    d.record?.({ event: 'vault-start-worker', key, how, cwd, agent: agent ?? null });
    const parts = [`Started a worker on ${key}${agent ? ` as ${agent}` : ''}${how === 'terminal' ? ' in a terminal' : ''}, in ${cwd}.`];
    if (relative.length) {
      parts.push(`${relative.length === 1 ? 'A hook' : `${relative.length} hooks`} in ${settingsDir} with a relative command won't run there.`);
    }
    const notice = first && leftOutNotice(first, where.repo);
    if (notice && !this.toldLeftOut.has(notice)) {
      this.toldLeftOut.add(notice);
      parts.push(notice);
    }
    const REMEMBER = 'Remember';
    const offer = !fromSetting || (!!agent && !agentFromSetting);
    if (offer) {
      parts.push(`Start ${item.project} workers in ${folder}${agent ? ` as ${agent}` : ''} from now on?`);
    }
    void d.inform(parts.join(' '), offer ? [REMEMBER] : []).then(async (choice) => {
      if (choice === REMEMBER) {
        await d.setProjects(withProjectEntry(d.settings().projects, item!.project, { folder: folder!, agent }));
      }
    });
    return true;
  }

  /**
   * Whether Claude Code in the worktree `dir` would not find the project agent `name` (SA-594). By its docs a worktree
   * with a `.claude/agents` of its own uses only that one, and one without it uses the main checkout's, where the agent
   * was found. With an unknown agent, Claude Code's own text reads as if it warns and runs as its default one.
   */
  private async agentMissing(name: string, dir: string): Promise<boolean> {
    if (!this.deps.isDirectory(path.join(dir, '.claude', 'agents'))) {
      return false;
    }
    return !(await this.deps.agents(dir)).some((a) => a.scope === 'project' && a.name === name);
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
    const text = d.readFile(path.join(dir, 'settings.local.json'));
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
          d.log(`Start a worker: git is changing files (${lock} is there), so for now settings.local.json counts as the repo's.`);
          return { own: false };
        }
      }
      const tracked =
        (await d.git(['ls-files', '--', ':(top,icase).claude/settings.local.json'], repo)) +
        (await d.git([...plain, 'ls-files', '--', ':(icase)settings.local.json'], dir));
      return { text, own: !tracked.trim() };
    } catch (err) {
      d.log(`Start a worker: git could not say whether it tracks settings.local.json, so it counts as the repo's: ${message(err)}`);
      return { text, own: false };
    }
  }

  /**
   * Nothing ran in `dir`, so the worktree made for the start goes again; one still holding anything is recorded
   * (SA-459). The removal has no time limit, so one still running after a second says so.
   */
  private async giveBack(key: string, home: RecordedVault, repo: string, dir: string): Promise<void> {
    const d = this.deps;
    const discarded = await withSlowNotice(
      async () => (await d.discardWorktree?.(repo, dir)) ?? false,
      (done) => d.discarding?.(`Removing the worktree made for ${key}, whose worker never started…`, done),
    );
    if (discarded) {
      d.log(`Start a worker on ${key}: removed ${dir}, the worktree made for a worker that never started.`);
    } else {
      await d.worktreeMade?.({ path: dir, repo, key, ...home });
    }
  }

  /**
   * The usage warning (SA-460): false when the 5-hour or weekly figure is at or over its threshold and the user did not
   * choose Start Anyway. Figures that cannot be read never stop a start; the log says why.
   */
  private async usageAllows(key: string, t: UsageWarnThresholds): Promise<boolean> {
    const d = this.deps;
    if (!d.usage || usageWarnOff(t)) {
      return true;
    }
    let got: { limits?: UsageLimits; error?: string };
    try {
      got = await d.usage();
    } catch (err) {
      got = { error: message(err) };
    }
    if (!got.limits?.windows.length) {
      d.log(`Start a worker on ${key}: plan usage could not be read (${got.error ?? 'no 5-hour or weekly figures'}), so the start goes ahead.`);
      return true;
    }
    const now = d.now();
    const hits = usageGate(got.limits, now, t);
    if (!hits.length) {
      return true;
    }
    const ANYWAY = 'Start Anyway';
    const { message: text, detail } = usageWarning(key, hits, t, now);
    const choice = await d.ask(text, detail, [ANYWAY]);
    d.log(`Start a worker on ${key}: plan usage ${hits.map((w) => windowText(w, now)).join(', ')}; ${choice === ANYWAY ? 'started anyway' : 'cancelled'}.`);
    return choice === ANYWAY;
  }

  /**
   * The repo a worker for `folder` belongs to, and whether it gets a worktree. With worktrees on, the main checkout,
   * found with `--git-common-dir`, so a folder that is itself a worktree (a worker's, say) still gives the main
   * checkout: the new worktree goes under its `.claude/worktrees/`, and its settings and agents are read. When git
   * cannot be run, or the folder is not a repo, the user may start in the folder itself; undefined when cancelled.
   */
  private async repoOf(folder: string, worktree: boolean): Promise<{ repo: string; worktree: boolean } | undefined> {
    const d = this.deps;
    if (!worktree) {
      return { repo: folder, worktree: false };
    }
    let out: string;
    try {
      out = await d.git(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], folder);
    } catch (err) {
      const HERE = 'Start in the Folder Itself';
      const notRun = !!(err as { notRun?: unknown })?.notRun;
      const choice = await d.ask(
        notRun
          ? `git could not be run (${message(err)}), so SessionsAI cannot make the worker a worktree of its own. Is git installed and on the PATH?`
          : `${folder} is not a git repo, so SessionsAI cannot make the worker a worktree of its own.`,
        'A worker that branches would then work in this folder directly.',
        [HERE],
      );
      return choice === HERE ? { repo: folder, worktree: false } : undefined;
    }
    return { repo: mainCheckoutFrom(out, folder), worktree: true };
  }

  /** A new worktree of `repo` under its `.claude/worktrees/`, on a detached HEAD the worker branches from; undefined on failure. */
  private async makeWorktree(key: string, repo: string): Promise<string | undefined> {
    const d = this.deps;
    const dir = path.join(repo, '.claude', 'worktrees', worktreeName(key, d.randomHex()));
    try {
      await d.git(['worktree', 'add', '--detach', dir, 'HEAD'], repo);
    } catch (err) {
      d.log(`Start a worker on ${key}: git worktree add failed: ${message(err)}`);
      d.warn(`Could not make a worktree for the worker on ${key}: ${message(err)}`);
      return undefined;
    }
    return dir;
  }
}
