import * as path from 'path';
import * as vscode from 'vscode';
import { normalizePath } from './format';
import { checkRepo, list, namedIn, Place, repoOf, Role, roleFiles, sameFolder } from './vaultAgents';
import { AddOutcome, AgentStart, folderPicker, isVaultNow, samePlace, sayRefused } from './vaultAgentsCommand';
import { askProject } from './vaultCreateCommand';
import type { AgentVaultHost } from './vaultHost';
import { coreErrorText, withSlowNotice } from './vaultItemEdits';
import { FolderProbe } from './vaultServer';
import { mainCheckoutOf, projectEntry, withProjectEntry, WORKER_PROJECTS_SETTING } from './vaultWorker';
import { pickRepoFolder } from './vaultWorkerStart';

/**
 * Add a Project to the Agent Vault… (SA-875): the folder, the project's name and key, a confirmation, and then Add
 * Agents' own questions with the project and folder answered. Two confirmations, so that leaving halfway leaves a
 * project that works. extension.ts hands Add Agents in as a function: neither file needs the other's class.
 */

const COMMAND = 'Add a Project to the Agent Vault…';
/** The start of the boxes' titles. */
const TITLE = 'Add a Project';
const ADD_PROJECT = 'Add Project';
const ANOTHER = 'Pick Another Folder';
const WITHOUT = 'Go On Without a Folder';
const ADD_AGENTS = 'Add Agents…';
const NO_FOLDER = '\0none';
const SETTING = `claudeSessions.${WORKER_PROJECTS_SETTING}`;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const config = () => vscode.workspace.getConfiguration('claudeSessions');
const projectsSetting = () => config().get<unknown>(WORKER_PROJECTS_SETTING);
const fileNames = (files: ReadonlyArray<{ role: Role }>) => list(files.map((f) => `${f.role}.md`));
const works = (files: readonly unknown[]) => (files.length > 1 ? 'work' : 'works');

/** A project of the vault, as far as this needs one. `hidden`: archived. */
export interface VaultProject {
  key: string;
  name: string;
  hidden: boolean;
}

/** Whose a folder is. The two can differ: what is saved is where Start a Worker starts, and the files say what the agents work on. */
export interface FolderUse {
  /** The vault's projects that the setting has it for. */
  saved: VaultProject[];
  /** The vault's projects that its agent files name. */
  agents: VaultProject[];
  /** The keys those files name that no project of the vault has. */
  unknown: string[];
  /** The role files that are there, with the keys each names. */
  files: Array<{ role: Role; keys: string[] }>;
}

const whose = (projects: readonly VaultProject[]) => list(projects.map((p) => (p.hidden ? `the archived project ${p.key}` : p.key)));

/** Whose `repo` is, in words with no full stop; undefined when it is no project's. */
export function inUse(repo: string, { saved, agents }: FolderUse): string | undefined {
  return saved.length ? `${repo} is the folder of ${whose(saved)}` : agents.length ? `${repo} has the agents of ${whose(agents)}` : undefined;
}

/** Everything the user should know before Add Project, in words. */
export function projectConfirmation(o: {
  root: string;
  key: string;
  name: string;
  /** The folder that is saved for it, and the role files there. */
  folder?: { repo: string; files: FolderUse['files'] };
  /** Whose the picked folder is, when it isn't saved for that reason (`inUse`). */
  theirs?: string;
  /** What the setting has for this key already, from another vault, say. */
  before: { folder?: string; agent?: string; worktree?: false };
}): string {
  const { key, folder, theirs, before } = o;
  const replaces = folder && before.folder && !sameFolder(before.folder, folder.repo) ? `, in place of ${before.folder}` : '';
  const other = folder?.files.filter((f) => f.keys.some((k) => k !== key)) ?? [];
  const same = folder?.files.filter((f) => !other.includes(f)) ?? [];
  const left = Object.keys(before).length > 0;
  const noFolder = [
    ...(theirs ? [`${theirs}, so it isn't saved for ${key}.`] : []),
    left
      ? `The ${SETTING} setting has an entry for ${key} already${before.folder ? `, with the folder ${before.folder}` : ''}. It stays as it is, and Start a Worker goes by it.`
      : `No folder is saved for ${key}, so Start a Worker asks for one until you have it remember your answer.`,
  ].join(' ');
  return [
    `• The project ${key}, "${o.name}", in ${o.root}`,
    ...(folder ? [`• Its folder, ${folder.repo}, saved in the ${SETTING} setting${replaces}`] : ['', noFolder]),
    ...(same.length ? ['', `The folder has ${fileNames(same)} already, which ${same.length > 1 ? 'stay as they are' : 'stays as it is'}.`] : []),
    ...(other.length
      ? ['', `${fileNames(other)} there ${works(other)} on ${list([...new Set(other.flatMap((f) => f.keys))])}, not on ${key}. No agents are added while that is so: the folder would have agents of two projects.`]
      : folder
        ? ['', `Next come the questions for its agents. You can leave those: the project stays, and Add Agents to a Repo… goes on from there.`]
        : []),
  ].join('\n');
}

export interface ProjectAdderDeps {
  host: AgentVaultHost;
  probe: FolderProbe;
  /** The user's own agents folder. */
  userAgents: () => string;
  /** The workspace's folders. */
  workspaceFolders: () => string[];
  /** Add Agents to a Repo… with the project and folder answered (vaultAgentsCommand.ts). */
  addAgents: (start: AgentStart) => Promise<AddOutcome>;
  log: (line: string) => void;
}

/** The questions, the confirmation, the write and what comes after. Until Add Project is clicked, leaving any step changes nothing. */
export class ProjectAdder {
  private running = false;

  constructor(private readonly deps: ProjectAdderDeps) {}

  /** The command. One at a time: run again while it asks something, it does nothing. */
  async run(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.ask();
    } catch (err) {
      this.deps.log(`Add a project: ${message(err)}`);
      void vscode.window.showErrorMessage(`Adding a project stopped. ${message(err)}`);
    } finally {
      this.running = false;
    }
  }

  private async ask(): Promise<void> {
    const { host } = this.deps;
    const hold = host.acquire();
    let root: string;
    let picked: { place?: Place; free: boolean } | undefined;
    let key: string | undefined;
    try {
      const state = await host.whenSettled();
      if (state.kind !== 'open') {
        const why = state.kind === 'refused' ? state.reason : state.kind === 'failed' ? state.message : 'It is still opening.';
        void vscode.window.showWarningMessage(`No project was added: the agent vault is not open. ${why}`);
        return;
      }
      root = state.root;
      try {
        picked = await this.pickPlace(root);
      } catch (err) {
        this.notAdded('The project', err);
        return;
      }
      key = picked && (await this.add(root, picked.place));
    } finally {
      hold.dispose();
    }
    if (!picked || !key) {
      return;
    }
    if (picked.place && picked.free) {
      await this.goOn(root, key, picked.place);
      return;
    }
    void vscode.window.showInformationMessage(`The project ${key} is in the agent vault. It has no agents yet. Once it has a folder of its own, run Add Agents to a Repo… and pick ${key}.`);
  }

  /**
   * Asks for the name and key of a project for `place`, a folder that is picked already, or for none, and adds it to the
   * vault at `root` after its own confirmation. Then saves the folder for it, unless it is another project's. The new
   * key, or undefined when it was left or refused, which it has said. It asks nothing about agents, and may run while
   * the command does.
   */
  async add(root: string, place?: Place): Promise<string | undefined> {
    const { host, log } = this.deps;
    let adding = 'The project';
    const hold = host.acquire();
    try {
      await host.whenSettled();
      this.checkVault(root);
      const use = place && (await this.projectOf(place));
      const theirs = place && use && inUse(place.repo, use);
      const own = theirs ? undefined : place;
      const named = theirs ? undefined : use?.unknown[0];
      const project = await askProject({
        nameTitle: `${TITLE}: name`,
        about: 'A project holds the work on one codebase or goal.',
        name: own ? path.basename(own.repo) : undefined,
        keyTitle: `${TITLE}: key`,
        key: named === undefined ? undefined : { value: named, why: `The agents in the folder work on ${named} already.` },
        taken: (typed) => this.takenBy(root, typed),
      });
      if (!project) {
        return undefined;
      }
      const { key, name } = project;
      const detail = projectConfirmation({ root, key, name, folder: own && use && { repo: own.repo, files: use.files }, theirs, before: projectEntry(projectsSetting(), key) });
      if ((await vscode.window.showInformationMessage(`Add the project ${key} to the agent vault?`, { modal: true, detail }, ADD_PROJECT)) !== ADD_PROJECT) {
        return undefined;
      }
      adding = `The project ${key}`;
      // The boxes can stay open for as long as the user likes.
      const now = own && (await this.check(own.repo, root));
      if (own && now && ('refused' in now || !samePlace(now, own) || inUse(own.repo, await this.projectOf(now)))) {
        throw new Error('The folder changed in the meantime.');
      }
      this.checkVault(root);
      // Nothing waits between that check and the host's own, in the step that hands the write to core.
      await withSlowNotice(
        () => host.createProject(root, project),
        (done) => void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Adding the project ${key} to the agent vault…` }, () => done),
      );
      log(`Add a project: ${key} is in ${root}`);
      if (own) {
        await this.saveFolder(key, own.repo);
      }
      return key;
    } catch (err) {
      this.notAdded(adding, err);
      return undefined;
    } finally {
      hold.dispose();
    }
  }

  private notAdded(what: string, err: unknown): void {
    this.deps.log(`Add a project: ${message(err)}`);
    void vscode.window.showErrorMessage(`${what} was not added. ${coreErrorText(err).replace(/\.$/, '')}. Nothing was changed.`);
  }

  /** Whose folder `place` is, by the setting and by the agent files there. Only while the vault is open. */
  async projectOf(place: Place, saved = this.savedFolders()): Promise<FolderUse> {
    const projects = this.deps.host.projects();
    const files = await namedIn(place.dir);
    const keys = [...new Set(files.flatMap((f) => f.keys))];
    return {
      saved: (await saved).filter((s) => s.folders.some((f) => sameFolder(f, place.repo))).map((s) => s.project),
      agents: projects.filter((p) => keys.includes(p.key)),
      unknown: keys.filter((k) => !projects.some((p) => p.key === k)),
      files,
    };
  }

  /** The folder saved for each project of the vault, as it is there and as the repo it is in: Start a Worker goes by the second. */
  private savedFolders(): Promise<Array<{ project: VaultProject; folders: string[] }>> {
    const setting = projectsSetting();
    return Promise.all(
      this.deps.host.projects().flatMap((project) => {
        const { folder } = projectEntry(setting, project.key);
        return folder ? [(async () => ({ project, folders: [folder, ...(this.deps.probe.isDirectory(folder) ? [await repoOf(folder)] : [])] }))()] : [];
      }),
    );
  }

  /** Throws when the vault at `root` is no longer the one the setting names, or isn't open. */
  private checkVault(root: string): void {
    const { state } = this.deps.host;
    if (!isVaultNow(root) || state.kind !== 'open' || state.root !== root) {
      throw new Error('The agent vault folder setting changed in the meantime.');
    }
  }

  private takenBy(root: string, key: string): string | undefined {
    const { host } = this.deps;
    // With another vault open by now its projects say nothing, and the check before the write ends it.
    const by = host.state.kind === 'open' && host.state.root === root ? host.projects().find((p) => p.key === key) : undefined;
    return by && `${key} is taken by the ${by.hidden ? 'archived ' : ''}project "${by.name}".`;
  }

  private check(folder: string, root: string) {
    return checkRepo(folder, { probe: this.deps.probe, vault: root, userAgents: this.deps.userAgents() });
  }

  /** The folder picker, again after a folder that can't be used. No `place` for a project with no folder yet, and not `free` for one that is another project's. Undefined when it is left. */
  private async pickPlace(root: string): Promise<{ place?: Place; free: boolean } | undefined> {
    for (;;) {
      const { folders, about } = await this.openFolders(root);
      const picked = await pickRepoFolder(folderPicker(folders), undefined, TITLE, undefined, {
        placeHolder: "The folder of the new project's work",
        choose: "the repo or folder of the project's work",
        about: (f) => about.get(normalizePath(mainCheckoutOf(f))),
        more: [{ label: '$(circle-slash) No folder yet', description: 'makes the project only', value: NO_FOLDER }],
      });
      if (!picked) {
        return undefined;
      }
      if (picked === NO_FOLDER) {
        return { free: false };
      }
      const place = await this.check(picked, root);
      if ('refused' in place) {
        if (await sayRefused(picked, place, true)) {
          continue;
        }
        return undefined;
      }
      this.checkVault(root);
      const use = await this.projectOf(place);
      const theirs = inUse(place.repo, use);
      if (!theirs) {
        return { place, free: true };
      }
      const answer = await vscode.window.showWarningMessage(`${theirs}.`, { modal: true, detail: takenDetail(use) }, ANOTHER, WITHOUT);
      if (answer === WITHOUT) {
        return { place, free: false };
      }
      if (answer !== ANOTHER) {
        return undefined;
      }
    }
  }

  /** The window's folders, those that no project uses first, with what each one's row says of that. */
  private async openFolders(root: string): Promise<{ folders: string[]; about: ReadonlyMap<string, string> }> {
    this.checkVault(root);
    const saved = this.savedFolders();
    const rows = await Promise.all(
      this.deps.workspaceFolders().map(async (folder) => {
        const place = await this.check(folder, root);
        if ('refused' in place) {
          return { folder, rank: 2, about: undefined };
        }
        const use = await this.projectOf(place, saved);
        const of = use.saved.length ? `the folder of ${whose(use.saved)}` : use.agents.length ? `has the agents of ${whose(use.agents)}` : undefined;
        return { folder, rank: of ? 1 : 0, about: of ?? 'open in this window, no project uses it' };
      }),
    );
    rows.sort((a, b) => a.rank - b.rank);
    return { folders: rows.map((r) => r.folder), about: new Map(rows.flatMap((r) => (r.about ? [[normalizePath(mainCheckoutOf(r.folder)), r.about] as const] : []))) };
  }

  /** Saves `repo` as the folder of `key`, every other project's entry kept. The project is there by now, so a failure is only said. */
  private async saveFolder(key: string, repo: string): Promise<void> {
    try {
      const now = projectsSetting();
      const { folder, ...rest } = projectEntry(now, key);
      // An agent saved for another folder may not be in this one.
      const entry = { ...(folder && !sameFolder(folder, repo) ? {} : rest), folder: repo };
      await config().update(WORKER_PROJECTS_SETTING, withProjectEntry(now, key, entry), vscode.ConfigurationTarget.Global);
    } catch (err) {
      this.deps.log(`Add a project: the folder of ${key}: ${message(err)}`);
      void vscode.window.showErrorMessage(`The project ${key} is in the agent vault, but its folder could not be saved in the ${SETTING} setting: ${message(err)}`);
    }
  }

  /** Add Agents for the new project, unless its folder has another one's. When it is left, says what is there and offers it again. */
  private async goOn(root: string, key: string, place: Place): Promise<void> {
    const other = (await namedIn(place.dir)).filter((f) => f.keys.some((k) => k !== key));
    const { folder } = projectEntry(projectsSetting(), key);
    const there = `The project ${key} is in the agent vault${folder && sameFolder(folder, place.repo) ? ', and its folder is saved' : ''}.`;
    if (other.length) {
      const one = other.length === 1;
      void vscode.window.showWarningMessage(
        `${there} No agents were added: ${fileNames(other)} in ${place.dir} ${works(other)} on ${list([...new Set(other.flatMap((f) => f.keys))])}. Rename ${one ? 'it so that it no longer ends' : 'them so that they no longer end'} in .md, then run Add Agents to a Repo… and pick ${key}.`,
      );
      return;
    }
    const outcome = await this.deps.addAgents({ root, project: key, place, saveWorker: true });
    if (outcome === 'done') {
      return;
    }
    const none = roleFiles(place.dir).every((f) => !f.exists) ? 'It has no agents yet.' : 'No agents were added.';
    const busy = outcome === 'busy' ? ' Add Agents to a Repo is still open from an earlier start. Finish or close that first, then click again.' : '';
    // The command doesn't wait for it: it can stay up for as long as the user likes.
    void (async () => {
      if ((await vscode.window.showInformationMessage(`${there} ${none}${busy}`, ADD_AGENTS)) !== ADD_AGENTS) {
        return;
      }
      if (!isVaultNow(root)) {
        void vscode.window.showWarningMessage('No agents were added: the agent vault folder setting has changed since.');
        return;
      }
      await this.goOn(root, key, place);
    })().catch((err) => this.deps.log(`Add a project: ${message(err)}`));
  }
}

/** Why a folder that is another project's can't be the new one's, and what to do if that is a mistake. */
function takenDetail({ saved, agents, files }: FolderUse): string {
  const theirs = files.filter((f) => f.keys.some((k) => agents.some((p) => p.key === k)));
  return [
    'One folder can hold the agents of one project, since their files have the same names in every project.',
    ...(theirs.length ? [`${fileNames(theirs)} there ${works(theirs)} on ${whose(agents)}. If ${theirs.length > 1 ? 'they are' : 'it is'} there by mistake, rename or delete ${theirs.length > 1 ? 'them' : 'it'} first, then run ${COMMAND} again.`] : []),
    ...(saved.length ? [`The ${SETTING} setting has the folder for ${whose(saved)}. If that is a mistake, correct it there first, then run ${COMMAND} again.`] : []),
    'Nothing was changed.',
  ].join('\n\n');
}
