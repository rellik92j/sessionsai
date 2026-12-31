import { normalizePath } from './format';
import { list, namedIn, Place, RepoCheck, repoOf, Role, sameFolder } from './vaultAgents';
import type { AgentVaultHost } from './vaultHost';
import type { FolderProbe } from './vaultServer';
import { mainCheckoutOf, projectEntry, WORKER_PROJECTS_SETTING } from './vaultWorker';

/**
 * Whose a folder is: which project of the agent vault works in it, by the setting and by the keys its agent files name.
 * Add a Project (SA-875) and Add Agents (SA-833) both go by it. No vscode import, so the tests run it as it is.
 */

const SETTING = `claudeSessions.${WORKER_PROJECTS_SETTING}`;
const ADD_AGENTS = 'Add Agents to a Repo…';

/** A project of the vault, as far as this needs one. `hidden`: archived. */
export interface VaultProject {
  key: string;
  name: string;
  hidden: boolean;
}

/** The folder the setting has for a project. */
export interface SavedFolder {
  project: VaultProject;
  /** As it is in the setting. */
  folder: string;
  /** Whether it is there now. One that is gone is no project's folder. */
  there: boolean;
  /** The same, and the repo it is in: Start a Worker goes by the second. */
  folders: string[];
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

export const fileNames = (files: ReadonlyArray<{ role: Role }>) => list(files.map((f) => `${f.role}.md`));
export const works = (files: readonly unknown[]) => (files.length > 1 ? 'work' : 'works');
export const whose = (projects: readonly VaultProject[]) => list(projects.map((p) => (p.hidden ? `the archived project ${p.key}` : p.key)));

/** Whose `repo` is, in words with no full stop; undefined when it is no project's. */
export function inUse(repo: string, { saved, agents }: Pick<FolderUse, 'saved' | 'agents'>): string | undefined {
  return saved.length ? `${repo} is the folder of ${whose(saved)}` : agents.length ? `${repo} has the agents of ${whose(agents)}` : undefined;
}

/** A folder for the folder picker, and what its row says of whose it is. */
export interface FolderRow {
  folder: string;
  /** The repo it stands for; none when it can't be used. */
  repo?: string;
  about?: string;
}

/** What `rows` say of a folder, for the picker, which shows the repo of a worktree in its place. The first row for a folder counts. */
export function aboutFolder(rows: readonly FolderRow[]): (folder: string) => string | undefined {
  const at = (folder: string) => normalizePath(mainCheckoutOf(folder));
  const about = new Map([...rows].reverse().map((r) => [at(r.folder), r.about] as const));
  return (folder) => about.get(at(folder));
}

/** A loaded session, as far as its folder counts here. */
export interface VaultSession {
  folder?: string;
  time: number;
  /** The keys of the items it worked on. */
  items: readonly string[];
}

/** A folder where a session worked on an item of `project`. */
export interface SessionFolder {
  folder: string;
  project: string;
}

/** The folders of the sessions that worked on items of `projects`, newest first: one for each session and project. */
export function sessionsOn(sessions: readonly VaultSession[], projects: readonly string[]): SessionFolder[] {
  return [...sessions]
    .sort((a, b) => b.time - a.time)
    .flatMap(({ folder, items }) => (folder ? projects.filter((p) => items.some((key) => key.startsWith(`${p}-`))).map((project) => ({ folder, project })) : []));
}

/**
 * The newest 20 of those folders, each once for a project. A repo and its worktrees are one folder. It is the folders
 * that are counted and not the sessions, so a project with many sessions doesn't hide where another one works.
 */
export function sessionFolders(sessions: readonly VaultSession[], projects: readonly string[]): SessionFolder[] {
  const found = new Map<string, SessionFolder[]>();
  for (const s of sessionsOn(sessions, projects)) {
    const at = normalizePath(mainCheckoutOf(s.folder));
    const there = found.get(at) ?? [];
    if (!there.some((t) => t.project === s.project)) {
      found.set(at, [...there, s]);
    }
  }
  return [...found.values()].slice(0, 20).flat();
}

export interface FolderUsesDeps {
  host: Pick<AgentVaultHost, 'projects'>;
  probe: FolderProbe;
  /** The setting that has the projects' folders, as it is now. */
  setting: () => unknown;
  /** `checkRepo` for the vault at `root`. */
  check: (folder: string, root: string) => Promise<RepoCheck>;
}

/** Whose the folders are, in the vault that is open: every call but `savedFolders` needs it open. */
export class FolderUses {
  constructor(private readonly deps: FolderUsesDeps) {}

  /** The folder saved for each project of the vault that has one. */
  savedFolders(): Promise<SavedFolder[]> {
    const setting = this.deps.setting();
    return Promise.all(
      this.deps.host.projects().flatMap((project) => {
        const { folder } = projectEntry(setting, project.key);
        if (!folder) {
          return [];
        }
        const there = this.deps.probe.isDirectory(folder);
        return [(async () => ({ project, folder, there, folders: [folder, ...(there ? [await repoOf(folder)] : [])] }))()];
      }),
    );
  }

  /** Whose folder `place` is, by the setting and by the agent files there. */
  async projectOf(place: Place, saved: Promise<SavedFolder[]> | SavedFolder[] = this.savedFolders()): Promise<FolderUse> {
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

  /** The window's folders, those that no project uses first, then a project's, then ones that can't be used. */
  async openRows(folders: readonly string[], root: string, saved: Promise<SavedFolder[]> = this.savedFolders()): Promise<FolderRow[]> {
    const rows = await Promise.all(
      folders.map(async (folder) => {
        const place = await this.deps.check(folder, root);
        if ('refused' in place) {
          return { rank: 2, folder };
        }
        const use = await this.projectOf(place, saved);
        const of = use.saved.length ? `the folder of ${whose(use.saved)}` : use.agents.length ? `has the agents of ${whose(use.agents)}` : undefined;
        return { rank: of ? 1 : 0, folder, repo: place.repo, about: of ?? 'open in this window, no project uses it' };
      }),
    );
    return rows.sort((a, b) => a.rank - b.rank).map(({ rank: _, ...row }) => row);
  }

  /** The saved folders of the vault's projects that are there and not in `open`, each once. Not an archived project's. */
  async savedRows(open: readonly FolderRow[], root: string, saved: Promise<SavedFolder[]>): Promise<FolderRow[]> {
    const there = (await saved).filter((s) => s.there && !s.project.hidden);
    const places = await Promise.all(there.map((s) => this.deps.check(s.folder, root)));
    const rows: FolderRow[] = [];
    there.forEach(({ folder }, i) => {
      const place = places[i];
      // One that can't be used is offered too: picking it says why.
      const repo = 'refused' in place ? undefined : place.repo;
      const at = repo ?? folder;
      if (![...open, ...rows].some((r) => sameFolder(r.repo ?? r.folder, at))) {
        rows.push({ folder, repo, about: `the folder of ${whose(there.filter((s) => s.folders.some((f) => sameFolder(f, at))).map((s) => s.project))}` });
      }
    });
    return rows;
  }
}

/** Whose agents go in a folder: the project it is, or what has to be asked or said first. */
export type AgentsFor =
  /** `also`: the other projects whose saved folder it is. */
  | { kind: 'project'; project: VaultProject; also: VaultProject[] }
  /** Its files name `project`, whose own folder is another one: go on only after a yes. */
  | { kind: 'elsewhere'; project: VaultProject; text: string; detail: string }
  /** One of `projects`, or with `fresh` a new one. `why` is what the question says of the folder. */
  | { kind: 'ask'; projects: VaultProject[]; fresh: boolean; why: string }
  /** No agents can be added as it is. */
  | { kind: 'stop'; text: string; detail: string };

/**
 * Whose agents go in `repo`, by what the setting and the agent files there say of it (SA-833). `projects` are the vault's,
 * and `folderOf` gives the saved folder of one, if it is there.
 */
export function agentsFor(repo: string, use: FolderUse, projects: readonly VaultProject[], folderOf: (key: string) => string | undefined): AgentsFor {
  const { saved, agents, unknown, files } = use;
  const keys = [...agents.map((p) => p.key), ...unknown];
  if (keys.length > 1 || (saved.length && keys.length && !saved.some((p) => p.key === keys[0]))) {
    return { kind: 'stop', ...mixed(repo, use, keys) };
  }
  // By here the files name one project at most, and one of those it is saved for if there are any.
  const inUseNow = saved.filter((p) => !p.hidden);
  if (agents[0]?.hidden || (saved.length && !inUseNow.length)) {
    return { kind: 'stop', ...archived(repo, use) };
  }
  if (agents.length) {
    const [project] = agents;
    const other = saved.length ? undefined : folderOf(project.key);
    const named = files.filter((f) => f.keys.length);
    return other === undefined
      ? { kind: 'project', project, also: inUseNow.filter((p) => p.key !== project.key) }
      : {
          kind: 'elsewhere',
          project,
          text: `${repo} has the agents of ${project.key}, whose folder is ${other}.`,
          detail: `If this folder is for another project, don't go on. Rename ${fileNames(named)} there so that ${named.length > 1 ? 'they no longer end' : 'it no longer ends'} in .md, or delete ${named.length > 1 ? 'them' : 'it'}, then run ${ADD_AGENTS} again. Nothing was changed.`,
        };
  }
  if (inUseNow.length === 1) {
    return { kind: 'project', project: inUseNow[0], also: [] };
  }
  if (inUseNow.length) {
    return { kind: 'ask', projects: inUseNow, fresh: false, why: `It is the folder of ${whose(inUseNow)}.` };
  }
  if (unknown.length) {
    return { kind: 'ask', projects: [], fresh: true, why: `The agents there work on ${unknown[0]}, and this vault has no such project.` };
  }
  return { kind: 'ask', projects: projects.filter((p) => !p.hidden), fresh: true, why: 'No project uses this folder yet.' };
}

/** Why a folder whose files, or whose files and setting, name more than one project gets no agents. */
function mixed(repo: string, { saved, unknown, files }: FolderUse, keys: string[]): { text: string; detail: string } {
  const named = files.filter((f) => f.keys.length);
  return {
    text: keys.length > 1 ? `${repo} has the agents of more than one project.` : `${repo} is the folder of ${whose(saved)}, but has the agents of ${keys[0]}.`,
    detail: [
      named.map((f) => `• ${f.role}.md works on ${list(f.keys.map((k) => (unknown.includes(k) ? `${k}, which this vault doesn't have` : k)))}`).join('\n'),
      ...(saved.length ? [`The ${SETTING} setting has the folder for ${whose(saved)}.`] : []),
      `One folder can hold the agents of one project. Rename the files of the wrong one so that they no longer end in .md, or delete them${saved.length ? ', or correct the setting' : ''}. Then run ${ADD_AGENTS} again.`,
      'Nothing was changed.',
    ].join('\n\n'),
  };
}

/** Why the folder of an archived project gets no agents. */
function archived(repo: string, use: FolderUse): { text: string; detail: string } {
  const named = use.files.filter((f) => f.keys.length);
  const entries = use.saved.filter((p) => p.hidden).map((p) => p.key);
  const first = [...(named.length ? [`rename ${fileNames(named)} there so that ${named.length > 1 ? 'they no longer end' : 'it no longer ends'} in .md`] : []), ...(entries.length ? [`take the ${entries.length > 1 ? 'entries' : 'entry'} for ${list(entries)} out of the ${SETTING} setting`] : [])];
  return {
    text: `${inUse(repo, use)}.`,
    detail: `No agents are added for an archived project. If the folder is for another project now, ${first.join(' and ')}, then run ${ADD_AGENTS} again. Nothing was changed.`,
  };
}
