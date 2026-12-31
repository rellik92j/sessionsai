import * as path from 'path';
import * as vscode from 'vscode';
import { Blanks, checkRepo, HowWork, ignoredPaths, list, Place, repoDefaults, roleTexts } from './vaultAgents';
import { ADD_AGENTS_COMMAND, askBlanks, askHow, pickChecked, Refused, samePlace, sayRefused, wayMeans, worksOn } from './vaultAgentsCommand';
import { changeoverConfirmation, changeoverPrompt, EarlierStart, earlierStart, leftAlone, newAgentsDir, oldTexts, oldValues, settingSentence, writeChangeover } from './vaultChangeover';
import { FolderProbe, VAULT_FOLDER_SETTING } from './vaultServer';
import { Older, readAgents, Tailorable, tailorPrompt } from './vaultTailor';
import { projectEntry, WORKER_PROJECTS_SETTING } from './vaultWorker';

/** Tailor Agents with Claude… (SA-867): in the Command Palette and the Agent Vault view's … menu once a vault folder is set, and in Add Agents' last message. */
export const TAILOR_AGENTS_COMMAND = 'claudeSessions.vault.tailorAgents';

const TITLE = 'Tailor Agents with Claude';
const GO_ON = 'Go On';
const WRITE = 'Write and Start';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const config = () => vscode.workspace.getConfiguration('claudeSessions');

export interface TailorStart {
  cwd: string;
  name: string;
  prompt: string;
}

/** A folder whose agents are of template 1, and what an earlier start left beside them. */
type OlderFolder = Older & { place: Place; earlier?: EarlierStart };
type Folder = (Tailorable & { place: Place }) | OlderFolder;

export interface AgentTailorDeps {
  /** The extension's folder, for the prompt. */
  extensionRoot: string;
  probe: FolderProbe;
  /** The user's own agents folder. */
  userAgents: () => string;
  /** The workspace's folders. */
  workspaceFolders: () => string[];
  /** Runs the GitHub CLI; rejects when it can't. */
  gh: (args: string[], cwd: string) => Promise<string>;
  /** Why `start` would refuse, as far as it can be told before; undefined for no reason. */
  refusal: (s: TailorStart) => string | undefined;
  /**
   * Starts the session with no agent, since the orchestrator's tools can't edit files: in Chat here with the prompt
   * waiting in the message box, or in a terminal, where Claude Code sends it at once. False when it
   * did not start, which it has said.
   */
  start: (s: TailorStart) => Promise<boolean>;
  log: (line: string) => void;
}

/**
 * Picks a folder, looks at its agents and starts the session. It writes nothing in the agents folder: every change there is
 * Claude's, in that session. For agents of template 1 it writes new ones beside that folder first (SA-872).
 */
export class AgentTailor {
  private running = false;

  constructor(private readonly deps: AgentTailorDeps) {}

  /** For the agents in `folder`, else in one that is picked. One at a time: run again while it asks something, it does nothing. */
  async run(folder?: string): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const found = folder === undefined ? await pickChecked<Folder>(TITLE, undefined, this.folders(), (f) => this.check(f)) : await this.check(folder);
      if (!found) {
        return;
      }
      if ('refused' in found) {
        await sayRefused(folder ?? '', found, false);
        return;
      }
      if ('older' in found) {
        await this.changeOver(found);
        return;
      }
      const { place, files, leftOut } = found;
      const started = await this.deps.start(this.session(place, await tailorPrompt(this.deps.extensionRoot, files)));
      if (started && leftOut) {
        void vscode.window.showInformationMessage(`Not every agent in ${place.repo} is tailored. ${leftOut}`);
      }
    } catch (err) {
      this.deps.log(`Tailor agents: ${message(err)}`);
      void vscode.window.showErrorMessage(`The agents could not be tailored. ${message(err)}`);
    } finally {
      this.running = false;
    }
  }

  /** `run` for a click that must not be lost: false, and nothing done, while an earlier start still asks something. It doesn't wait for the rest. */
  tryRun(folder: string): boolean {
    if (this.running) {
      return false;
    }
    void this.run(folder);
    return true;
  }

  private session({ repo }: Place, prompt: string): TailorStart {
    return { cwd: repo, name: `Tailor agents: ${path.basename(repo) || repo}`, prompt };
  }

  /**
   * Starts the session that changes template 1 agents over, with the new ones written beside them first, or with those of
   * an earlier start. Leaving any step before Write and Start changes nothing.
   */
  private async changeOver(found: OlderFolder): Promise<void> {
    const { place, older, earlier } = found;
    const roles = older.map((o) => o.role);
    const session = await (earlier ? this.goOn(found, earlier) : this.writeNew(found));
    if (!session) {
      return;
    }
    const after = settingSentence(config().get<unknown>(WORKER_PROJECTS_SETTING), { repo: place.repo, worker: roles.includes('worker'), ...session });
    const s = this.session(place, await changeoverPrompt(this.deps.extensionRoot, roles, after));
    if (session.write) {
      // The boxes can stay open for as long as the user likes.
      await this.unchanged(found);
      const refusal = this.deps.refusal(s);
      if (refusal) {
        void vscode.window.showErrorMessage(`${refusal} Nothing was written.`);
        return;
      }
      const home = newAgentsDir(place.dir);
      const failed = await session.write();
      this.deps.log(`Tailor agents: ${home}: ${failed ?? `wrote new agents for ${list(roles)}, and the older kind beside them`}`);
      if (failed) {
        void vscode.window.showErrorMessage(`The new agents are not complete, so no session was started. ${failed} Delete ${home}, then run ${TITLE}… again. The agents in ${place.dir} are as they were.`);
        return;
      }
    }
    let started = false;
    try {
      started = await this.deps.start(s);
    } catch (err) {
      this.deps.log(`Tailor agents: ${message(err)}`);
      void vscode.window.showErrorMessage(`The session could not be started. ${message(err)}`);
    }
    if (!started) {
      void vscode.window.showInformationMessage(`The new agents are in ${newAgentsDir(place.dir)}. Run ${TITLE}… again to go on from there.`);
    }
  }

  /** Offers to go on with the new agents an earlier start wrote. They are not written again. */
  private async goOn(found: OlderFolder, earlier: EarlierStart): Promise<ChangeoverSession | undefined> {
    const { place, older, own } = found;
    const home = newAgentsDir(place.dir);
    const leftOut = leftAlone(older.map((o) => o.role), own);
    const detail = [
      `They are there from an earlier start.${earlier.key ? ` They work on the vault's project ${earlier.key}.` : ''}${earlier.way ? ` How work is done here: ${earlier.way}.` : ''}`,
      `A new session starts with them as they are, and nothing is written. The agents in ${place.dir} stay as they are until your yes in that session.`,
      ...(leftOut ? [leftOut] : []),
      `To choose again how work is done, delete ${home} first.`,
    ].join('\n\n');
    if ((await vscode.window.showInformationMessage(`Go on with the new agents in ${home}?`, { modal: true, detail }, GO_ON)) !== GO_ON) {
      return undefined;
    }
    await this.unchanged(found);
    return { key: earlier.key, inFolder: earlier.inFolder };
  }

  /** Asks what the new agents need, as Add Agents does, starting from what the old ones say, and confirms. */
  private async writeNew({ place, older, own }: OlderFolder): Promise<ChangeoverSession | undefined> {
    const { extensionRoot, gh } = this.deps;
    const old = oldValues(older);
    const key = await askKey(old.keys);
    const how = key && (await askHow(TITLE, place));
    if (!how) {
      return undefined;
    }
    const defaults = await repoDefaults(place, how.way);
    const blanks = await askBlanks(TITLE, key, how.way, {
      branches: defaults.branches,
      base: old.base !== undefined && defaults.branches.has(old.base) ? old.base : defaults.base,
      tests: old.tests ?? defaults.tests,
    });
    if (!blanks) {
      return undefined;
    }
    const roles = older.map((o) => o.role);
    const [texts, olds] = await Promise.all([
      roleTexts(extensionRoot, blanks, how),
      // A key that no old file names stays a blank there.
      oldTexts(extensionRoot, older, { ...old, key: old.keys.includes(key) ? key : undefined }),
    ]);
    const detail = changeoverConfirmation({
      dir: place.dir,
      roles,
      worksOn: worksOn(blanks, how.way === 'in-the-folder'),
      wayMeans: await this.means(how, place, blanks, gh),
      leftOut: leftAlone(roles, own),
      git: await gitOf(place, roles.map((r) => `${r}.md`)),
    });
    if ((await vscode.window.showInformationMessage(`Write new agents for ${key} beside the old ones in ${place.repo}?`, { modal: true, detail }, WRITE)) !== WRITE) {
      return undefined;
    }
    return { key, inFolder: how.way === 'in-the-folder', write: () => writeChangeover(place.dir, older, texts, olds) };
  }

  private async means(how: HowWork, place: Place, blanks: Blanks, gh: AgentTailorDeps['gh']): Promise<string> {
    const answers = how.way === 'pull-requests' && place.remote && (await gh(['--version'], place.repo).then(() => true, () => false));
    return wayMeans(how, place, blanks.base, answers);
  }

  /** Throws unless the folder, its old agents and what is beside them are still what they were in `found`. */
  private async unchanged(found: OlderFolder): Promise<void> {
    const now = await this.check(found.place.repo);
    const same =
      !('refused' in now) &&
      'older' in now &&
      samePlace(now.place, found.place) &&
      now.place.noBranches === found.place.noBranches &&
      !now.earlier === !found.earlier &&
      now.older.length === found.older.length &&
      now.older.every((o, i) => o.role === found.older[i].role && o.bytes.equals(found.older[i].bytes));
    if (!same) {
      throw new Error('The folder or its agents changed in the meantime. Nothing was written.');
    }
  }

  /** The folders saved for the vault's projects, then the workspace's. */
  private folders(): string[] {
    const setting = config().get<unknown>(WORKER_PROJECTS_SETTING);
    const saved = Object.keys(setting && typeof setting === 'object' ? setting : {}).map((project) => projectEntry(setting, project).folder);
    return [...saved.filter((f) => f !== undefined), ...this.deps.workspaceFolders()];
  }

  /** The repo's main checkout for a folder in one, as Add Agents has it, and what of its agents can be tailored. */
  private async check(folder: string): Promise<Folder | Refused> {
    const place = await checkRepo(folder, { probe: this.deps.probe, vault: (config().get<string>(VAULT_FOLDER_SETTING, '') ?? '').trim(), userAgents: this.deps.userAgents() });
    if ('refused' in place) {
      return place;
    }
    const agents = await readAgents(place.dir);
    if ('refused' in agents) {
      const { refused, none, mixed } = agents;
      const home = newAgentsDir(place.dir);
      const halfway = mixed && (await earlierStart(this.deps.extensionRoot, place.dir, mixed));
      if (halfway && !('wrong' in halfway)) {
        const files = list(mixed.map((r) => `${r}.md`));
        return { refused: `${refused} If this is a changeover that stopped halfway, go on in that session, or copy ${files} from ${home} yourself. Keep a copy of the old ${mixed.length > 1 ? 'ones' : 'one'} first.` };
      }
      return { refused, ...(none ? { instead: { label: 'Add Agents…', run: () => void vscode.commands.executeCommand(ADD_AGENTS_COMMAND) } } : {}) };
    }
    if (!('older' in agents)) {
      return { place, ...agents };
    }
    const earlier = await earlierStart(this.deps.extensionRoot, place.dir, agents.older.map((o) => o.role));
    if (earlier && 'wrong' in earlier) {
      return { refused: `Its agents are of the first kind SessionsAI wrote, and the new ones would go in ${newAgentsDir(place.dir)}. That is there already, and can't be gone on with: ${earlier.wrong}. Delete it, then run ${TITLE}… again.` };
    }
    return { place, ...agents, ...(earlier ? { earlier } : {}) };
  }
}

/** What the session is told of the new agents. `write` writes them, and gives what went wrong; none when they are there. */
interface ChangeoverSession {
  key?: string;
  inFolder?: boolean;
  write?: () => Promise<string | undefined>;
}

/** The vault's project for the new agents: the one the old files name, asked only when they name none or several. Undefined when it is left. */
async function askKey(keys: readonly string[]): Promise<string | undefined> {
  const title = `${TITLE}: project`;
  if (keys.length > 1) {
    return (await vscode.window.showQuickPick(keys.map((label) => ({ label })), { title, placeHolder: 'The old agents name more than one project. Which one will the new agents work on?', ignoreFocusOut: true }))?.label;
  }
  const typed = keys[0] ?? (await vscode.window.showInputBox({
    title,
    prompt: "The key of the agent vault's project that these agents work on. The old ones don't name it.",
    placeHolder: 'APP',
    ignoreFocusOut: true,
    validateInput: (v) => (/^[A-Z][A-Z0-9]{1,9}$/.test(v.trim()) ? undefined : 'A key has 2 to 10 capital letters and digits, and starts with a letter.'),
  }));
  return typed?.trim();
}

/** Whether Git ignores all that is written beside `place`'s agents folder; undefined without Git. */
async function gitOf(place: Place, files: string[]): Promise<{ ignored: boolean; rule?: string } | undefined> {
  if (place.git === 'none') {
    return undefined;
  }
  const paths = files.map((f) => `.claude/${path.basename(newAgentsDir(place.dir))}/${f}`);
  const { names, rule } = await ignoredPaths(paths, place.repo);
  return { ignored: paths.every((p) => names.has(p)), rule };
}
