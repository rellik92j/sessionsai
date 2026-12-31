import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  checkFolder,
  createVault,
  CreateError,
  emailProblem,
  gitEnvProblem,
  GitSetup,
  gitSetup,
  HistoryResult,
  Identity,
  keyProblem,
  nameProblem,
  NewVault,
  projectKey,
  PROTOCOL_TEMPLATE_PATH,
  repoAround,
  Service,
  startHistory,
  suggestKey,
} from './vaultCreate';
import { syncedRootsFromEnv } from './vaultHost';
import { FolderProbe, GIVE_TO_SESSIONS_SETTING, VAULT_FOLDER_SETTING } from './vaultServer';

/** Create Agent Vault… (SA-499): always in the Command Palette, and a button where a vault page says no folder is set. */
export const CREATE_VAULT_COMMAND = 'claudeSessions.vault.create';

const TITLE = 'Create Agent Vault';
const CREATE = 'Create';
const NO_HISTORY = 'Create Without History';
const ANOTHER = 'Pick Another Folder';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const config = () => vscode.workspace.getConfiguration('claudeSessions');
const folderNow = () => (config().get<string>(VAULT_FOLDER_SETTING, '') ?? '').trim();
const givenToSessions = () => config().get<boolean>(GIVE_TO_SESSIONS_SETTING, false) === true;

/** What `{ folder, key, name }` and Git make of the confirmation: everything that will be made or changed, in words. */
export function confirmation(o: {
  root: string;
  newFolder: boolean;
  key: string;
  name: string;
  git: GitSetup;
  /** The folder setting now, '' for none. */
  before: string;
  giveToSessions: boolean;
  /** Whether the folder is in OneDrive. */
  synced: boolean;
}): string {
  const { git } = o;
  return [
    `SessionsAI will create${o.newFolder ? ' this folder, and in it' : ' in this folder'}:`,
    '• PROTOCOL.md, the rules agents follow in the vault. It is yours to change.',
    `• The project ${o.key}, "${o.name}", and empty folders for its items.`,
    ...(git.found
      ? [`• A Git repository that keeps a history of every change${git.signer ? `, signed ${git.signer}` : '. Git has no name and email set, so you will be asked for them, for this vault only'}.`, '']
      : ['']),
    git.found
      ? `${NO_HISTORY} makes no Git repository. This vault then keeps no history, which is what an item's History section will say, and a change can't be looked up or taken back.`
      : "Git was not found, so this vault keeps no history: a change can't be looked up or taken back.",
    ...(o.synced ? [`The folder is in OneDrive, which will sync the vault${git.found ? ' and its Git repository' : ''} too.`] : []),
    '',
    `The agent vault folder setting will then name this folder${o.before ? `, in place of ${o.before}` : ''}.${
      o.giveToSessions ? ' Claude Code and GitHub Copilot CLI sessions SessionsAI starts from then on get this vault.' : ''
    }`,
  ].join('\n');
}

/** Why the new vault has no history though it was asked for; undefined when it has. */
export function historyProblem(result: HistoryResult): string | undefined {
  switch (result.kind) {
    case 'done':
      return undefined;
    case 'needs-identity':
      return 'The vault was created, but it keeps no history: Git needs a name and an email address to sign with.';
    case 'slow':
      return "The vault was created, but Git hasn't finished its first commit, so it may keep no history. Git may be waiting for a passphrase to sign with.";
    default:
      return `The vault was created, but its history could not be started. ${result.reason}${result.repo ? ' Once Git can commit there, the next change to the vault starts it.' : ''}`;
  }
}

export interface VaultCreatorDeps {
  /** The extension's folder, for the PROTOCOL.md template. */
  extensionRoot: string;
  /** Loads the bundled `VaultService`. */
  service: () => Service;
  probe: FolderProbe;
  /** Runs Add Agents to a Repo… (SA-500) for the vault at `root`, just made with `project`. */
  addAgents: (made: { root: string; project: string }) => void;
  log: (line: string) => void;
  /** How long turning on history may take; `HISTORY_WAIT_MS` when left out. */
  historyWaitMs?: number;
}

/** The questions, the confirmation and the settings. Until Create is clicked, leaving any step changes nothing. */
export class VaultCreator {
  private running = false;

  constructor(private readonly deps: VaultCreatorDeps) {}

  /** One at a time: the command run again while it asks something does nothing. */
  async run(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.ask();
    } catch (err) {
      this.deps.log(`Agent vault: could not create one: ${message(err)}`);
      void vscode.window.showErrorMessage(`The agent vault could not be created. ${message(err)}`);
    } finally {
      this.running = false;
    }
  }

  private async ask(): Promise<void> {
    const env = gitEnvProblem();
    if (env) {
      throw new Error(env);
    }
    const place = await this.pickPlace();
    if (!place) {
      return;
    }
    const { root } = place.check;
    const project = await askProject({
      nameTitle: `${TITLE}: first project`,
      about: 'A project holds the work on one codebase or goal, and you can add more later.',
      keyTitle: `${TITLE}: project key`,
    });
    if (!project) {
      return;
    }
    const { key, name } = project;
    const protocol = await fs.readFile(path.join(this.deps.extensionRoot, PROTOCOL_TEMPLATE_PATH), 'utf8');
    const git = await gitSetup(place.picked);
    const answer = await vscode.window.showInformationMessage(
      `Create an agent vault in ${root}?`,
      {
        modal: true,
        detail: confirmation({
          root,
          newFolder: place.check.kind === 'other-files',
          key,
          name,
          git,
          before: folderNow(),
          giveToSessions: givenToSessions(),
          synced: isUnder(root, syncedRootsFromEnv(process.env)),
        }),
      },
      ...(git.found ? [CREATE, NO_HISTORY] : [CREATE]),
    );
    if (answer === CREATE || answer === NO_HISTORY) {
      await this.create({ ...place, protocol, key, name }, git.found && answer === CREATE);
    }
  }

  /** The folder dialog, again after a folder that can't be used. Undefined when the user leaves, or uses the vault that is there. */
  private async pickPlace(): Promise<Pick<NewVault, 'picked' | 'check'> | undefined> {
    for (;;) {
      const picked = (
        await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: 'Choose Folder',
          title: `${TITLE}: pick an empty folder, or one to make it in`,
        })
      )?.[0]?.fsPath;
      if (!picked) {
        return undefined;
      }
      const check = await checkFolder(picked, this.deps.probe);
      const refuse = (text: string, detail: string) => vscode.window.showWarningMessage(text, { modal: true, detail: `${detail} Nothing was changed.` }, ANOTHER);
      let answer: string | undefined;
      switch (check.kind) {
        case 'empty':
          return { picked, check };
        case 'other-files': {
          const NEW = 'Use a New Folder';
          answer = await vscode.window.showInformationMessage(
            `${picked} already has files in it.`,
            { modal: true, detail: `A vault gets a folder of its own, so your files stay as they are and out of the vault's history. SessionsAI can create it in a new folder there:\n\n${check.root}` },
            NEW,
            ANOTHER,
          );
          if (answer === NEW) {
            return { picked, check };
          }
          break;
        }
        case 'agent-vault': {
          const USE = 'Use This Vault';
          answer = await vscode.window.showInformationMessage(
            `${picked} is already an agent vault.`,
            { modal: true, detail: 'SessionsAI can use it as it is. That only sets the agent vault folder setting.' },
            USE,
            ANOTHER,
          );
          if (answer === USE) {
            await this.setFolder(picked);
            return undefined;
          }
          break;
        }
        case 'maybe-personal':
          answer = await refuse(`${picked} can't be used.`, 'It has an items folder and no PROTOCOL.md, so it may be your personal vault.');
          break;
        case 'in-vault':
          answer = await refuse(`${picked} can't be used.`, `It is inside another vault, ${check.at}.`);
          break;
        case 'in-repo':
          answer = await refuse(
            `${picked} can't be used, because it is in a Git repository.`,
            `The repository is ${check.at}. Every change to the vault would commit your unfinished work there. Pick a folder outside it.`,
          );
          break;
        default:
          answer = await refuse(`${picked} could not be read.`, check.reason);
          break;
      }
      if (answer !== ANOTHER) {
        return undefined;
      }
    }
  }

  private async create(vault: NewVault, history: boolean): Promise<void> {
    const { log, probe } = this.deps;
    const { root } = vault.check;
    const Service = this.deps.service();
    const progress = <T>(work: () => Promise<T>) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Creating the agent vault in ${root}…` }, work);
    let result: HistoryResult | undefined;
    try {
      result = await progress(async () => {
        await createVault(vault, probe, Service, log);
        return history ? startHistory(root, Service, log, undefined, this.deps.historyWaitMs) : undefined;
      });
    } catch (err) {
      log(`Agent vault: could not create one in ${root}: ${message(err)}`);
      const made = err instanceof CreateError ? err.made : [];
      void vscode.window.showErrorMessage(
        `The agent vault could not be created in ${root}. ${message(err)} ${made.length ? `What was made is still there: ${made.join(', ')}.` : 'Nothing was created.'}`,
      );
      return;
    }
    if (result?.kind === 'needs-identity') {
      const identity = await askIdentity();
      if (identity) {
        result = await progress(() => startHistory(root, Service, log, identity, this.deps.historyWaitMs));
      }
    }
    log(`Agent vault: created ${root} with project ${vault.key}; history: ${result?.kind ?? 'not asked for'}.`);
    const repo = await repoAround(root);
    if (repo) {
      // Made while the boxes were open. Naming the vault in the setting would let the views and sessions write to it.
      log(`Agent vault: ${root} is now in the Git repository ${repo}; the folder setting was not changed.`);
      void vscode.window.showWarningMessage(
        `The vault was created, but ${root} is now in the Git repository ${repo}. Each change to the vault would commit your unfinished work there, so its history was not started and the agent vault folder setting was not changed. Move the vault's folder out of that repository, then name it in that setting.`,
      );
      return;
    }
    const problem = result && historyProblem(result);
    if (problem) {
      void vscode.window.showWarningMessage(problem);
    }
    if (await this.setFolder(root)) {
      void this.offerSessions(root, vault.key).catch((err) => log(`Agent vault: ${message(err)}`));
    }
  }

  /** Points the folder setting at `folder`, in the user settings. The views follow the change. */
  private async setFolder(folder: string): Promise<boolean> {
    try {
      await config().update(VAULT_FOLDER_SETTING, folder, vscode.ConfigurationTarget.Global);
      return true;
    } catch (err) {
      this.deps.log(`Agent vault: the folder setting could not be written: ${message(err)}`);
      void vscode.window.showErrorMessage(`The agent vault is in ${folder}, but the claudeSessions.${VAULT_FOLDER_SETTING} setting could not be set to it: ${message(err)}`);
      return false;
    }
  }

  /**
   * Says the vault is ready, and offers it to sessions when they don't get one yet, then agents that work from it to a
   * repo. Only a click does either, and turning it on asks about the agents again.
   */
  private async offerSessions(root: string, project: string): Promise<void> {
    const ON = 'Turn On';
    const AGENTS = 'Add Agents…';
    const TO_REPO = 'You can also add agents that work from it to a repo: an orchestrator, a worker and a reviewer.';
    // A message can stay up for a long time.
    const stale = () => {
      if (folderNow() === root) {
        return false;
      }
      void vscode.window.showWarningMessage(`Nothing was done: the agent vault folder setting no longer names ${root}.`);
      return true;
    };
    let ready = `The agent vault in ${root} is ready.`;
    if (!givenToSessions()) {
      const answer = await vscode.window.showInformationMessage(
        `${ready} Give it to the Claude Code and GitHub Copilot CLI sessions SessionsAI starts? In those sessions it replaces any agent-vault server in your own config. ${TO_REPO}`,
        ON,
        AGENTS,
      );
      if (!answer || stale()) {
        return;
      }
      if (answer === AGENTS) {
        this.deps.addAgents({ root, project });
        return;
      }
      await config().update(GIVE_TO_SESSIONS_SETTING, true, vscode.ConfigurationTarget.Global);
      ready = 'The agent vault is turned on.';
    }
    if ((await vscode.window.showInformationMessage(`${ready} New sessions SessionsAI starts get it. ${TO_REPO}`, AGENTS)) === AGENTS && !stale()) {
      this.deps.addAgents({ root, project });
    }
  }
}

/** The name and key of a new project. Undefined when either box is left. */
export async function askProject(o: {
  nameTitle: string;
  /** What a project is, after what the box is for. */
  about: string;
  /** What the first box starts with. */
  name?: string;
  keyTitle: string;
  /** The key to start with, and why, in place of one made from the name. */
  key?: { value: string; why: string };
  /** Why a key that is well formed can't be used. */
  taken?: (key: string) => string | undefined;
}): Promise<{ key: string; name: string } | undefined> {
  const name = await vscode.window.showInputBox({
    title: o.nameTitle,
    prompt: `The name of the project. ${o.about}`,
    placeHolder: 'My App',
    ...(o.name === undefined ? {} : { value: o.name }),
    ignoreFocusOut: true,
    validateInput: nameProblem,
  });
  if (name === undefined) {
    return undefined;
  }
  const typed = await vscode.window.showInputBox({
    title: o.keyTitle,
    prompt: `The key of ${name.trim()}. Its items are numbered with it, such as APP-1 and APP-2, so it is hard to change later.${o.key ? ` ${o.key.why}` : ''}`,
    placeHolder: 'APP',
    value: o.key?.value ?? suggestKey(name),
    ignoreFocusOut: true,
    validateInput: (v) => keyProblem(v) ?? o.taken?.(projectKey(v)),
  });
  return typed === undefined ? undefined : { key: projectKey(typed), name: name.trim() };
}

/** The name and email for a vault's commits, when Git has none. Undefined when either box is left. */
async function askIdentity(): Promise<Identity | undefined> {
  const title = `${TITLE}: history`;
  const name = await vscode.window.showInputBox({
    title,
    prompt: "Git has no name to sign the vault's history with. Yours, for this vault only (Escape leaves history off).",
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'Git needs a name.'),
  });
  if (name === undefined) {
    return undefined;
  }
  const email = await vscode.window.showInputBox({ title, prompt: 'Your email address, for this vault only (Escape leaves history off).', ignoreFocusOut: true, validateInput: emailProblem });
  return email === undefined ? undefined : { name: name.trim(), email: email.trim() };
}

/** Whether `dir` is one of `roots` or under it. */
function isUnder(dir: string, roots: string[]): boolean {
  return roots.some((r) => {
    const rel = path.relative(r, dir);
    return !rel || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}
