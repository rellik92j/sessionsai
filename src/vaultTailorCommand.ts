import * as path from 'path';
import * as vscode from 'vscode';
import { checkRepo } from './vaultAgents';
import { ADD_AGENTS_COMMAND, pickChecked, Refused, sayRefused } from './vaultAgentsCommand';
import { FolderProbe, VAULT_FOLDER_SETTING } from './vaultServer';
import { readAgents, Tailorable, tailorPrompt } from './vaultTailor';
import { projectEntry, WORKER_PROJECTS_SETTING } from './vaultWorker';

/** Tailor Agents with Claude… (SA-867): in the Command Palette and the Agent Vault view's … menu once a vault folder is set, and in Add Agents' last message. */
export const TAILOR_AGENTS_COMMAND = 'claudeSessions.vault.tailorAgents';

const TITLE = 'Tailor Agents with Claude';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const config = () => vscode.workspace.getConfiguration('claudeSessions');

export interface TailorStart {
  cwd: string;
  name: string;
  prompt: string;
}

export interface AgentTailorDeps {
  /** The extension's folder, for the prompt. */
  extensionRoot: string;
  probe: FolderProbe;
  /** The user's own agents folder. */
  userAgents: () => string;
  /** The workspace's folders. */
  workspaceFolders: () => string[];
  /**
   * Starts the session with no agent, since the orchestrator's tools can't edit files: in Chat here with the prompt
   * waiting in the message box, or in a terminal, where Claude Code sends it at once. False when it
   * did not start, which it has said.
   */
  start: (s: TailorStart) => Promise<boolean>;
  log: (line: string) => void;
}

/** Picks a folder, looks at its agents and starts the session. It writes nothing: every change is Claude's, in that session. */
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
      const found = folder === undefined ? await pickChecked(TITLE, undefined, this.folders(), (f) => this.check(f)) : await this.check(folder);
      if (!found) {
        return;
      }
      if ('refused' in found) {
        await sayRefused(folder ?? '', found, false);
        return;
      }
      const { repo, files, leftOut } = found;
      const started = await this.deps.start({ cwd: repo, name: `Tailor agents: ${path.basename(repo) || repo}`, prompt: await tailorPrompt(this.deps.extensionRoot, files) });
      if (started && leftOut) {
        void vscode.window.showInformationMessage(`Not every agent in ${repo} is tailored. ${leftOut}`);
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

  /** The folders saved for the vault's projects, then the workspace's. */
  private folders(): string[] {
    const setting = config().get<unknown>(WORKER_PROJECTS_SETTING);
    const saved = Object.keys(setting && typeof setting === 'object' ? setting : {}).map((project) => projectEntry(setting, project).folder);
    return [...saved.filter((f) => f !== undefined), ...this.deps.workspaceFolders()];
  }

  /** The repo's main checkout for a folder in one, as Add Agents has it, and what of its agents can be tailored. */
  private async check(folder: string): Promise<(Tailorable & { repo: string }) | Refused> {
    const place = await checkRepo(folder, { probe: this.deps.probe, vault: (config().get<string>(VAULT_FOLDER_SETTING, '') ?? '').trim(), userAgents: this.deps.userAgents() });
    if ('refused' in place) {
      return place;
    }
    const agents = await readAgents(place.dir);
    if ('refused' in agents) {
      const { refused, none } = agents;
      return { refused, ...(none ? { instead: { label: 'Add Agents…', run: () => void vscode.commands.executeCommand(ADD_AGENTS_COMMAND) } } : {}) };
    }
    return { repo: place.repo, ...agents };
  }
}
