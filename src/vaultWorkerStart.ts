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
import type { WorkerRepoSettings } from './workerRepoSettings';
import { leftOutNotice } from './workerSettings';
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
 * 3. The folder: the projects setting's, else a picker. The agent: the setting's, else a picker of the agents found. In
 *    between, a worker that is to work in the folder itself asks first while another one is open there (SA-865).
 * 4. With `agentVault.giveToSessions` off, a modal: turn it on, start anyway, or don't start.
 * 5. The item is read fresh again (the pickers took time), then a git worktree is made for the worker (by default, and
 *    never for a project whose work is done in the folder: SA-865), recorded, and the session starts there. The record is
 *    what makes every process started in that folder get the repo's `.claude` settings, this first one and each later one
 *    alike (workerRepoSettings.ts, SA-604). A worker in the folder itself has no record and is passed none: Claude Code
 *    reads them there.
 *    A project agent missing from a `.claude/agents` of the worktree's own refuses the start (SA-594).
 *
 * The start belongs to one vault: the one its item was shown from, where the caller says which, else the one open when
 * it began. Both reads, and a last check just before the session starts, refuse it once that vault is not the open one
 * (SA-547, SA-556). The session's vault server is chosen in the same step as that last check, so it is this vault's.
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
  /** The root of the vault the window has now, also while it opens or after it failed to; undefined when it has none. */
  vaultFolder(): string | undefined;
  /** The folder `dir` really is (`realFolder` in vaultServer.ts); undefined when it can't be told. */
  realFolder(dir: string): string | undefined;
  /**
   * Why a terminal in `repo` cannot start a worker as `agent` with this name and first message, or undefined: a script on
   * Windows not safe to give it (SA-532), or a variable in the claudeCommand setting that can't be filled in (SA-535).
   */
  terminalRefusal(agent: string | undefined, repo: string, text: { name: string; prompt: string }): string | undefined;
  /** What each process started in a worker's worktree is given of its repo's settings: here only for what the user is told. */
  repoSettings: Pick<WorkerRepoSettings, 'first'>;
  /** The workspace's folders, and the folders of loaded sessions that worked on the project's items, newest first. */
  folderCandidates(project: string): string[];
  /** Agents for a session in `folder`: the project's and the user's, by name. */
  agents(folder: string): Promise<Array<{ name: string; description?: string; scope: 'project' | 'user'; filePath: string }>>;
  /** Runs git with `args` in `cwd` (no shell); rejects on a non-zero exit. */
  git(args: string[], cwd: string): Promise<string>;
  /**
   * Starts the session. 'closed' when nothing ran: the new tab closed before the worker started.
   * Reads what the session's vault server is made from before it waits for anything, so nothing can come between the
   * last check of the vault and that (SA-556). Once it has a tab or a terminal it gives `opened` what says whether the
   * worker is still open in this window: there, or wherever its session was continued (SA-865).
   */
  start(
    how: 'chatHere' | 'terminal',
    opts: { cwd: string; agent?: string; prompt: string; name: string },
    opened: (isOpen: () => boolean) => void,
  ): Promise<boolean | 'closed'>;
  /**
   * A worktree was made for a worker: recorded before the worker starts, since the record is what gives its processes the
   * repo's settings (SA-604), and so that it can be offered for removal later (SA-459). On disk once this returns; throws
   * when it can't be written, and then no worker starts (SA-853).
   */
  worktreeMade?(rec: { path: string; repo: string; key: string } & RecordedVault): void;
  /** That worktree was removed again: its record goes too. */
  worktreeGone?(dir: string): Promise<void>;
  /** Removes the worktree of a start where nothing ran, if it holds only what was checked out; true when removed. */
  discardWorktree?(repo: string, dir: string): Promise<boolean>;
  /** Shows `title` as a progress note until `done` settles: for a discard that takes more than a moment (SA-485). */
  discarding?(title: string, done: Promise<void>): void;
  pick<T>(rows: PickRow<T>[], opts: { title: string; placeHolder: string }): Promise<PickRow<T> | undefined>;
  chooseFolder(title: string): Promise<string | undefined>;
  /** A modal question: the action chosen, or undefined for Cancel. The first action has the keyboard. */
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

/** The first button of each question here: a stray Space or Enter presses it, and nothing starts, as with Cancel (SA-647). */
const DONT_START = "Don't Start";

/** An item across vaults: another vault can have an item with the same key (SA-547). A vault goes by its real folder (SA-556). */
const startId = (home: RecordedVault, key: string) => `${normalizePath(home.vault)}\0${key}`;

/** A worker in a folder itself, not in a worktree (SA-865). With no `open` it is still being started. */
interface FolderWorker {
  /** The real folder, as `normalizePath` has it. */
  folder: string;
  id: string;
  key: string;
  open?: () => boolean;
}

/** What the folder picker says when it is for something else than a project's repo (Add a Project, SA-875). */
export interface FolderTexts {
  placeHolder: string;
  /** What Choose a folder… is for. */
  choose: string;
  /** What a candidate's row says under its path, which may be too long to have it beside it. */
  about?: (folder: string) => string | undefined;
  /** Rows after Choose a folder…. */
  more?: PickRow<string>[];
}

/**
 * The folder picker: the setting's stale path named in the title, then the candidates, then Choose a folder…. With no
 * `project` it is for a folder that has agents already, unless `texts` says what for.
 */
export async function pickRepoFolder(
  d: Pick<WorkerStartDeps, 'isDirectory' | 'pick' | 'chooseFolder'> & { folderCandidates(project?: string): string[] },
  project: string | undefined,
  title: string,
  stale?: string,
  texts: FolderTexts = project
    ? { placeHolder: `The folder of the repo ${project} works in`, choose: 'the repo this project works in' }
    : { placeHolder: 'The folder whose agents Claude should fit to how you work', choose: 'one that has agents' },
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
    const about = texts.about?.(f);
    rows.push({ label: `$(root-folder) ${path.basename(main) || main}`, description: main, ...(about ? { detail: about } : {}), value: main });
  }
  rows.push({ label: '$(folder-opened) Choose a folder…', description: texts.choose, value: CHOOSE }, ...(texts.more ?? []));
  const picked = await d.pick(rows, {
    title: stale ? `${title}: folder (${stale} is not a folder)` : `${title}: folder`,
    placeHolder: texts.placeHolder,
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
  /** The workers started in a folder itself in this window. A closed one stays: its session may be continued later. */
  private readonly inFolders = new Set<FolderWorker>();

  constructor(private readonly deps: WorkerStartDeps) {}

  /**
   * Runs the whole flow for `key`; true when a session started. `from` is the folder of the vault the item was shown from:
   * with another one open by now, nothing starts (SA-556). Without it, the vault open now is the item's.
   */
  async start(key: string, from?: string): Promise<boolean> {
    // Kept for the whole start: the folder setting may change at any step, and the new vault can have the same key.
    const vault = this.deps.vaultFolder();
    // What a worktree's record says of it: a link in its path may lead to another vault later (SA-548).
    const home = this.real(vault);
    if (from !== undefined && startId(this.real(from), key) !== startId(home, key)) {
      const reason = `Could not start a worker on ${key}: The agent vault folder changed since this item was shown. No worker was started.`;
      this.deps.record?.({ event: 'vault-start-worker-refused', key, reason });
      this.deps.warn(reason);
      return false;
    }
    const id = startId(home, key);
    if (this.busy.has(id)) {
      return false;
    }
    this.busy.add(id);
    const here: { worker?: FolderWorker } = {};
    try {
      return await this.run(key, vault, home, here);
    } catch (err) {
      this.deps.log(`Start a worker on ${key}: ${message(err)}`);
      this.deps.warn(`Could not start a worker on ${key}: ${message(err)}`);
      return false;
    } finally {
      this.busy.delete(id);
      if (here.worker && !here.worker.open) {
        this.inFolders.delete(here.worker);
      }
    }
  }

  private real(vault: string | undefined): RecordedVault {
    return recordedVault(vault, this.deps.realFolder);
  }

  /** Throws when `home`, the vault the start began in, is not the open one now: another is, or none. */
  private checkVault(home: RecordedVault): void {
    if (startId(this.real(this.deps.vaultFolder()), '') !== startId(home, '')) {
      throw new Error('The agent vault folder changed while the worker was being started. No worker was started.');
    }
  }

  /** The item if a worker may start on it now; otherwise says why and returns undefined. Throws when the vault is another one. */
  private async check(key: string, home: RecordedVault): Promise<WorkerItemInfo | undefined> {
    this.checkVault(home);
    const { item, ready, unmet } = await this.deps.fresh(key).catch((err) => {
      // A vault let go of during the read fails it: say the folder changed when that is why.
      this.checkVault(home);
      throw err;
    });
    this.checkVault(home);
    const refusal = workerRefusal(key, item, ready, unmet);
    if (refusal || !item) {
      this.deps.record?.({ event: 'vault-start-worker-refused', key, reason: refusal });
      this.deps.warn(refusal ?? `The agent vault has no item ${key}.`);
      return undefined;
    }
    return item;
  }

  /** `here.worker` is set once the worker has its place in a folder itself; with no `open` when this ends, it gives it up. */
  private async run(key: string, vault: string | undefined, home: RecordedVault, here: { worker?: FolderWorker }): Promise<boolean> {
    let item = await this.check(key, home);
    if (!item) {
      return false;
    }
    const d = this.deps;
    const minutes = recentStart(this.starts, startId(home, key), d.now());
    if (minutes !== undefined) {
      const AGAIN = 'Start Another';
      const ago = minutes < 1 ? 'less than a minute ago' : minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
      if ((await d.ask(`A worker was started on ${key} ${ago} and has not claimed it yet. Start another?`, undefined, [DONT_START, AGAIN])) !== AGAIN) {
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
    // Work done in the folder itself (SA-865) goes with the folder it was saved for, not with one picked in its place.
    const inFolder = fromSetting && entry.worktree === false;
    const where = await this.repoOf(folder, settings.worktree && !inFolder);
    if (!where) {
      return false;
    }
    if (!where.worktree) {
      here.worker = await this.placeIn(where.repo, key, startId(home, key), minutes !== undefined);
      if (!here.worker) {
        return false;
      }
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
      return { prompt: workerPrompt(key, summary, { hasAgent: !!agent, protocol, inFolder }), name: workerName(key, summary) };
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
        [DONT_START, ON, ANYWAY],
      );
      if (choice === ON) {
        await d.setGiveToSessions(true);
      } else if (choice !== ANYWAY) {
        return false;
      }
    }

    // Read fresh again: the pickers took time, and another agent may have claimed it meanwhile.
    item = await this.check(key, home);
    if (!item) {
      return false;
    }

    const cwd = where.worktree ? await this.makeWorktree(key, where.repo) : where.repo;
    if (!cwd) {
      return false;
    }
    const settingsDir = path.join(where.repo, '.claude');
    const how = settings.startIn;
    const made = cwd !== where.repo;
    if (made) {
      try {
        d.worktreeMade?.({ path: cwd, repo: where.repo, key, ...home });
      } catch (err) {
        const left = (await this.giveBack(key, where.repo, cwd)) ? '' : ` Its worktree is still there, so remove it yourself: ${cwd}`;
        throw new Error(`Its worktree could not be recorded, so it would not get the repo's settings: ${message(err)}. No worker was started.${left}`);
      }
    }
    // Only a worker's worktree is given them: in the repo itself Claude Code reads its own.
    const first = await d.repoSettings.first(cwd, how === 'terminal');
    const relative = relativeHookCommands(first?.settings);
    const chosen = agents.find((a) => a.name === agent);
    if (made && chosen?.scope === 'project' && (await this.agentMissing(chosen.name, cwd))) {
      await this.giveBack(key, where.repo, cwd);
      const file = path.relative(where.repo, chosen.filePath).replace(/\\/g, '/');
      const reason = `No worker was started on ${key}: the agent ${chosen.name} is not in the worktree made for it, because its file is not committed. Commit ${file} in ${where.repo} first, then start the worker again.`;
      d.record?.({ event: 'vault-start-worker-refused', key, reason });
      d.warn(reason);
      return false;
    }
    // The worktree took time. Nothing waits between this and d.start's reading of the folder its vault server is made from.
    try {
      this.checkVault(home);
    } catch (err) {
      if (made) {
        await this.giveBack(key, where.repo, cwd);
      }
      throw err;
    }
    const ok = await d.start(how, { cwd, agent, ...text(item.summary) }, (isOpen) => {
      if (here.worker) {
        here.worker.open = isOpen;
      }
    });
    if (ok === 'closed') {
      if (here.worker) {
        here.worker.open = undefined;
      }
      if (made) {
        await this.giveBack(key, where.repo, cwd);
      }
      return false;
    }
    // The worktree stays recorded: the first message waits in the new tab's box, and may be sent from there.
    if (!ok) {
      return false;
    }
    this.starts.set(startId(home, key), d.now());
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
        await d.setProjects(withProjectEntry(d.settings().projects, item!.project, { folder: folder!, agent, ...(fromSetting ? { worktree: entry.worktree } : {}) }));
      }
    });
    return true;
  }

  /**
   * The place of a worker on `key` in `dir` itself, or undefined when the user doesn't start it: another worker open or being
   * started there asks first, since two in one folder can write over each other's files (SA-865). The place is taken in
   * the step that finds nobody else, so of two starts at once the second asks. `again`: the user has just said to start
   * another on this item, so its own worker is not asked about.
   */
  private async placeIn(dir: string, key: string, id: string, again: boolean): Promise<FolderWorker | undefined> {
    const d = this.deps;
    const folder = normalizePath(d.realFolder(dir) ?? dir);
    const asked = new Set<FolderWorker>();
    for (;;) {
      const others = [...this.inFolders].filter((w) => w.folder === folder && !asked.has(w) && !(again && w.id === id) && (!w.open || w.open()));
      if (!others.length) {
        const worker: FolderWorker = { folder, id, key };
        this.inFolders.add(worker);
        return worker;
      }
      const ANOTHER = 'Start Another';
      const keys = [...new Set(others.map((w) => w.key))];
      const who = keys.length === 1 ? `A worker on ${keys[0]} is` : `Workers on ${keys.slice(0, -1).join(', ')} and ${keys.at(-1)} are`;
      const text = `${who} still open in ${dir}. Two workers in one folder can write over each other's files. Start another?`;
      if ((await d.ask(text, undefined, [DONT_START, ANOTHER])) !== ANOTHER) {
        return undefined;
      }
      others.forEach((w) => asked.add(w));
    }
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
   * Nothing ran in `dir`, so the worktree made for the start goes again, and its record with it; one still holding
   * anything stays recorded (SA-459). The removal has no time limit, so one still running after a second says so. False when
   * it stays.
   */
  private async giveBack(key: string, repo: string, dir: string): Promise<boolean> {
    const d = this.deps;
    const discarded = await withSlowNotice(
      async () => (await d.discardWorktree?.(repo, dir)) ?? false,
      (done) => d.discarding?.(`Removing the worktree made for ${key}, whose worker never started…`, done),
    );
    if (discarded) {
      d.log(`Start a worker on ${key}: removed ${dir}, the worktree made for a worker that never started.`);
      await d.worktreeGone?.(dir);
    }
    return discarded;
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
    const choice = await d.ask(text, detail, [DONT_START, ANYWAY]);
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
        [DONT_START, HERE],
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
