import { randomBytes } from 'crypto';
import { readFileSync, statSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  agentVaultEntry,
  BUNDLED_MANIFEST_PATH,
  BUNDLED_SERVER_PATH,
  EmbedVersion,
  GIVE_TO_SESSIONS_SETTING,
  isMcpConfigFileName,
  mcpConfigFileName,
  mcpConfigJson,
  readEmbedVersion,
  VAULT_FOLDER_SETTING,
  vaultFolderProblem,
  vaultFolderState,
  VaultServerRecord,
  withVaultRecord,
} from './vaultServer';

const CONFIG = 'claudeSessions';
/** Where the sessions started with the server are remembered (globalState), for Session details in every window. */
const RECORDS_KEY = 'agentVault.sessions';
/** Folders with no PROTOCOL.md the user chose Use It for (globalState), so they are not asked about again. */
const PERSONAL_OK_KEY = 'agentVault.personalOk';
/** A config file another window wrote this recently is never pruned: a claude it started may not have read it yet. */
const PRUNE_AFTER_MS = 10 * 60 * 1000;

/** What a Claude Code process starting now is given: the config's JSON and what to remember about it. */
export interface VaultInjectionValue {
  json: string;
  record: Omit<VaultServerRecord, 'status'>;
}

const probe = {
  isDirectory: (p: string) => !!statSync(p, { throwIfNoEntry: false })?.isDirectory(),
  isFile: (p: string) => !!statSync(p, { throwIfNoEntry: false })?.isFile(),
};

/** A folder as a key: resolved, and lower-cased on Windows, where case names no other folder. */
const folderKey = (dir: string) => {
  const r = path.resolve(dir).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

/**
 * Whether the user chose Use It for `folder`, a vault with no PROTOCOL.md. One answer covers both the sessions given
 * the vault server and the vault views (SA-433): it is the same folder and the same setting.
 */
export function personalVaultConfirmed(globalState: Pick<vscode.Memento, 'get'> | undefined, folder: string): boolean {
  const ok = globalState?.get<string[]>(PERSONAL_OK_KEY);
  return Array.isArray(ok) && ok.includes(folderKey(folder));
}

/**
 * The agent vault's MCP server for the Claude Code processes SessionsAI starts (SA-430): built from the settings at
 * each start, never cached across starts, and nothing at all while `agentVault.giveToSessions` is off. A folder that is
 * not an agent vault gets no server, and the user's own `agent-vault` entry, if any, applies; why is said once per
 * window for each folder and reason, and logged at every start.
 */
export class VaultInjection {
  /** Folder and reason pairs already said in this window. */
  private readonly said = new Set<string>();
  /** The personal-vault question for a folder, asked once per window: its answer. */
  private readonly asked = new Map<string, Promise<boolean>>();
  private version?: EmbedVersion | null;

  constructor(
    private readonly context: Pick<vscode.ExtensionContext, 'extensionUri' | 'globalState' | 'globalStorageUri'>,
    private readonly log: (line: string) => void,
  ) {}

  private settings(): { on: boolean; folder: string } {
    const c = vscode.workspace.getConfiguration(CONFIG);
    return { on: c.get<boolean>(GIVE_TO_SESSIONS_SETTING, false) === true, folder: (c.get<string>(VAULT_FOLDER_SETTING, '') ?? '').trim() };
  }

  /** Says `text` in a warning once per window for `key`, with a button to the settings; logs it every time. */
  private sayOnce(key: string, text: string): void {
    this.log(`Agent vault server: not given to this process. ${text}`);
    if (this.said.has(key)) {
      return;
    }
    this.said.add(key);
    const OPEN = 'Open Settings';
    void Promise.resolve(
      vscode.window.showWarningMessage(`SessionsAI did not give Claude Code the agent vault server. ${text}`, OPEN),
    ).then((choice) => {
      if (choice === OPEN) {
        void vscode.commands.executeCommand('workbench.action.openSettings', `${CONFIG}.agentVault`);
      }
    });
  }

  private personalOk(folder: string): boolean {
    return personalVaultConfirmed(this.context.globalState, folder);
  }

  /** Asks once per window whether a vault with no PROTOCOL.md is to be given to sessions; true for Use It, remembered. */
  private askPersonal(folder: string): Promise<boolean> {
    const key = folderKey(folder);
    let answer = this.asked.get(key);
    if (!answer) {
      const USE = 'Use It';
      answer = Promise.resolve(
        vscode.window.showWarningMessage(
          `${folder} has no PROTOCOL.md, so it may be your personal vault. Give it to sessions anyway?`,
          {
            modal: true,
            detail:
              'The Claude Code sessions SessionsAI starts would get it as their agent-vault MCP server, in place of any agent-vault server in your own Claude Code config. An agent vault has PROTOCOL.md at its root.',
          },
          USE,
        ),
      ).then(async (choice) => {
        if (choice !== USE) {
          this.log(`Agent vault server: ${folder} was not confirmed, so no session gets it in this window.`);
          return false;
        }
        const ok = this.context.globalState?.get<string[]>(PERSONAL_OK_KEY);
        await this.context.globalState?.update(PERSONAL_OK_KEY, [...new Set([...(Array.isArray(ok) ? ok : []), key])]);
        return true;
      });
      this.asked.set(key, answer);
    }
    return answer;
  }

  private embedVersion(): EmbedVersion | undefined {
    if (this.version === undefined) {
      try {
        this.version = readEmbedVersion(readFileSync(path.join(this.context.extensionUri.fsPath, BUNDLED_MANIFEST_PATH), 'utf8')) ?? null;
      } catch {
        this.version = null;
      }
    }
    return this.version ?? undefined;
  }

  /** The value for `folder`, which has passed the checks; undefined, after saying why, when the bundle is missing. */
  private build(folder: string): VaultInjectionValue | undefined {
    const serverPath = path.join(this.context.extensionUri.fsPath, BUNDLED_SERVER_PATH);
    if (!probe.isFile(serverPath)) {
      this.sayOnce(`no-server`, `The bundled server is missing from the extension (${serverPath}).`);
      return undefined;
    }
    const v = this.embedVersion();
    return {
      json: mcpConfigJson(agentVaultEntry({ execPath: process.execPath, serverPath, vaultDir: folder })),
      record: { version: v?.version ?? 'unknown', ...(v?.sha ? { sha: v.sha } : {}), folder, at: Date.now() },
    };
  }

  /**
   * The value now, or 'ask' for a vault with no PROTOCOL.md not yet confirmed (the question is asked, and nothing is
   * given until it is answered Use It), or undefined.
   */
  private resolve(): VaultInjectionValue | { ask: string } | undefined {
    const { on, folder } = this.settings();
    if (!on) {
      return undefined;
    }
    const state = vaultFolderState(folder, probe);
    if (state === 'ok' || (state === 'no-protocol' && this.personalOk(folder))) {
      return this.build(folder);
    }
    if (state === 'no-protocol') {
      return { ask: folder };
    }
    this.sayOnce(`${state}:${folderKey(folder || '.')}`, vaultFolderProblem(state, folder) ?? '');
    return undefined;
  }

  /**
   * For Chat here and keep-warm, which start their process at once: a vault waiting for the personal-vault question
   * gets nothing this time, and the question is asked meanwhile.
   */
  inline(): VaultInjectionValue | undefined {
    const r = this.resolve();
    if (r && 'ask' in r) {
      this.log(`Agent vault server: not given to this process until ${r.ask} is confirmed (it has no PROTOCOL.md).`);
      void this.askPersonal(r.ask);
      return undefined;
    }
    return r;
  }

  /**
   * For the terminal commands: the config written to a file under the extension's global storage (content-addressed,
   * so two windows never half-write one file a starting claude reads), after the personal-vault question if it is
   * due. Undefined when nothing is to be given.
   */
  async file(): Promise<{ path: string; record: VaultInjectionValue['record'] } | undefined> {
    let r = this.resolve();
    if (r && 'ask' in r) {
      const folder = r.ask;
      r = (await this.askPersonal(folder)) ? this.build(folder) : undefined;
    }
    if (!r) {
      return undefined;
    }
    const storage = this.context.globalStorageUri?.fsPath;
    if (!storage) {
      this.log('Agent vault server: no global storage folder to write its config in.');
      return undefined;
    }
    const dir = path.join(storage, 'mcp');
    const file = path.join(dir, mcpConfigFileName(r.json));
    try {
      await fs.mkdir(dir, { recursive: true });
      const now = new Date();
      if (probe.isFile(file)) {
        // Fresh again, so another window's pruning leaves it alone.
        await fs.utimes(file, now, now);
      } else {
        const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmp, r.json, 'utf8');
        await fs.rename(tmp, file).catch(async (err) => {
          await fs.rm(tmp, { force: true });
          // Another window wrote the same content first.
          if (!probe.isFile(file)) {
            throw err;
          }
        });
      }
      await this.prune(dir, path.basename(file));
    } catch (err) {
      this.sayOnce('write', `Its config file could not be written: ${(err as Error).message}`);
      return undefined;
    }
    return { path: file, record: r.record };
  }

  /** Removes older config files: the server's path or the folder changed since they were written. */
  private async prune(dir: string, keep: string): Promise<void> {
    const cutoff = Date.now() - PRUNE_AFTER_MS;
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      if (name === keep || !isMcpConfigFileName(name)) {
        continue;
      }
      const at = statSync(path.join(dir, name), { throwIfNoEntry: false })?.mtimeMs;
      if (at !== undefined && at < cutoff) {
        await fs.rm(path.join(dir, name), { force: true }).catch(() => undefined);
      }
    }
  }

  /** Resume types the config file's path into a shell, and `ch` in it is one a shell could act on: said once. */
  unsafePath(file: string, ch: string): void {
    this.sayOnce(`unsafe:${folderKey(file)}`, `Its config file's path, ${file}, has "${ch}", which a shell could act on, so Resume does not type it.`);
  }

  /** A setting changed: say now, once, what a start would say, and ask the personal-vault question if it is due. */
  settingsChanged(): void {
    const r = this.resolve();
    if (r && 'ask' in r) {
      void this.askPersonal(r.ask);
    }
  }

  record(id: string, rec: Partial<VaultServerRecord>): void {
    const all = this.context.globalState?.get<Record<string, VaultServerRecord>>(RECORDS_KEY);
    void this.context.globalState?.update(RECORDS_KEY, withVaultRecord(all && typeof all === 'object' ? all : undefined, id, rec));
  }

  lookup(id: string): VaultServerRecord | undefined {
    const all = this.context.globalState?.get<Record<string, VaultServerRecord>>(RECORDS_KEY);
    const r = all && typeof all === 'object' ? all[id] : undefined;
    return r && typeof r.version === 'string' && typeof r.folder === 'string' && typeof r.at === 'number' ? r : undefined;
  }
}
