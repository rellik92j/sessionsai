import { randomBytes } from 'crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  agentVaultEntry,
  BUNDLED_MANIFEST_PATH,
  BUNDLED_SERVER_PATH,
  COPILOT_INSTRUCTIONS_DIRS,
  COPILOT_INSTRUCTIONS_FILE,
  COPILOT_INSTRUCTIONS_TEXT,
  copilotInstructionsDirs,
  EmbedVersion,
  GIVE_TO_SESSIONS_SETTING,
  gitRepoOf,
  isMcpConfigFileName,
  mcpConfigFileName,
  mcpConfigJson,
  readEmbedVersion,
  SERVER_MAIN_PATH,
  VAULT_FOLDER_SETTING,
  vaultFolderProblem,
  vaultFolderState,
  VAULT_RECORDS_MAX,
  VaultServerRecord,
  withVaultRecord,
} from './vaultServer';

const CONFIG = 'claudeSessions';
/**
 * Where SA-430's first build remembered the sessions started with the server (globalState). Only read now, for records
 * written before SA-447: an extension's globalState is one value each window writes whole, so two windows recording at
 * once could lose one window's record.
 */
const RECORDS_KEY = 'agentVault.sessions';
/** The folder under the extension's global storage with one record file per session, `<id>.json` (SA-447). */
const RECORDS_DIR = 'agent-vault-sessions';
/** A session id a record file may be named after: no separators, dots or anything else a path could act on. */
const RECORD_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Folders with no PROTOCOL.md the user chose Use It for (globalState), so they are not asked about again. */
const PERSONAL_OK_KEY = 'agentVault.personalOk';
/** A config file another window wrote this recently is never pruned: a claude it started may not have read it yet. */
const PRUNE_AFTER_MS = 10 * 60 * 1000;

/** What a process starting now is given: the config's JSON and what to remember about it. */
export interface VaultInjectionValue {
  json: string;
  record: Omit<VaultServerRecord, 'status'>;
}

/** The config written to a file, for the terminal commands and Copilot CLI: its path and what to remember about it. */
export interface VaultConfigFile {
  path: string;
  record: VaultInjectionValue['record'];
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
 * The agent vault's MCP server for the Claude Code (SA-430) and Copilot CLI (SA-431) processes SessionsAI starts: built from the settings at
 * each start, never cached across starts, and nothing at all while `agentVault.giveToSessions` is off. A folder that is
 * not an agent vault gets no server, and the user's own `agent-vault` entry, if any, applies; why is said once per
 * window for each folder and reason, and logged at every start.
 */
export class VaultInjection {
  /** Folder and reason pairs already said in this window. */
  private readonly said = new Set<string>();
  /** The personal-vault question for a folder, while it is open and once it is answered Use It or Cancel. */
  private readonly asked = new Map<string, Promise<boolean>>();
  /** The folders that question was cancelled for: they get no server in this window. */
  private readonly declined = new Set<string>();
  /** The switch and the folder as settingsChanged() last saw them. */
  private seen: string;
  private version?: EmbedVersion | null;

  constructor(
    private readonly context: Pick<vscode.ExtensionContext, 'extensionUri' | 'globalState' | 'globalStorageUri'>,
    private readonly log: (line: string) => void,
  ) {
    this.seen = this.settingsKey();
  }

  private settings(): { on: boolean; folder: string } {
    const c = vscode.workspace.getConfiguration(CONFIG);
    return { on: c.get<boolean>(GIVE_TO_SESSIONS_SETTING, false) === true, folder: (c.get<string>(VAULT_FOLDER_SETTING, '') ?? '').trim() };
  }

  /** The two settings a start goes by, as one value to compare: the same folder written another way is no change. */
  private settingsKey(): string {
    const { on, folder } = this.settings();
    return JSON.stringify([on, path.isAbsolute(folder) ? folderKey(folder) : folder]);
  }

  /**
   * Says `text` in a warning once per window for `key`, with a button to the settings; logs it every time. `quiet`
   * (keep-warm pings, which nobody is watching) only logs.
   */
  private sayOnce(key: string, text: string, quiet = false): void {
    this.log(`Agent vault server: not given to this process. ${text}`);
    if (quiet || this.said.has(key)) {
      return;
    }
    this.said.add(key);
    const OPEN = 'Open Settings';
    void Promise.resolve(
      vscode.window.showWarningMessage(`SessionsAI did not give its sessions the agent vault server. ${text}`, OPEN),
    ).then((choice) => {
      if (choice === OPEN) {
        void vscode.commands.executeCommand('workbench.action.openSettings', `${CONFIG}.agentVault`);
      }
    });
  }

  private personalOk(folder: string): boolean {
    return personalVaultConfirmed(this.context.globalState, folder);
  }

  /**
   * Asks whether a vault with no PROTOCOL.md is to be given to sessions; true for Use It, remembered for the folder. Not
   * Now gives nothing this time and is asked again at the next start; Cancel, or Escape, is not asked again in this window.
   * Never rejects: a question that fails counts as Not Now, and is logged.
   *
   * VS Code gives the first button the keyboard, and the question can come up while the user types in Chat here, so a
   * Space or Enter on its way must press one that gives nothing and is not remembered (SA-645). Cancel itself can't be
   * first: VS Code always puts it last.
   */
  private askPersonal(folder: string): Promise<boolean> {
    const key = folderKey(folder);
    let answer = this.asked.get(key);
    if (!answer) {
      const LATER = 'Not Now';
      const USE = 'Use It';
      const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));
      // Made with `new Promise`, so a call that throws is a failed question too.
      answer = new Promise<string | undefined>((resolve) => resolve(
        vscode.window.showWarningMessage(
          `${folder} has no PROTOCOL.md, so it may be your personal vault. Give it to sessions anyway?`,
          {
            modal: true,
            detail:
              'The Claude Code and GitHub Copilot CLI sessions SessionsAI starts would get it as their agent-vault MCP server, in place of any agent-vault server in your own Claude Code or GitHub Copilot CLI config. An agent vault has PROTOCOL.md at its root.\n\nNot Now asks again the next time a session starts. Cancel gives it to no session, and does not ask again until this window is reloaded.',
          },
          LATER,
          USE,
        ),
      )).then(async (choice) => {
        if (choice === LATER) {
          this.asked.delete(key);
          this.log(`Agent vault server: ${folder} was not confirmed for now, so the next start asks again.`);
          return false;
        }
        if (choice !== USE) {
          this.declined.add(key);
          this.log(`Agent vault server: ${folder} was not confirmed, so no session gets it in this window.`);
          return false;
        }
        const ok = this.context.globalState?.get<string[]>(PERSONAL_OK_KEY);
        try {
          await this.context.globalState?.update(PERSONAL_OK_KEY, [...new Set([...(Array.isArray(ok) ? ok : []), key])]);
        } catch (err) {
          // Still a yes for the starts waiting for it.
          this.asked.delete(key);
          this.log(`Agent vault server: Use It for ${folder} could not be saved, so it may be asked again: ${reason(err)}`);
        }
        return true;
      }).catch((err: unknown) => {
        this.asked.delete(key);
        this.log(
          `Agent vault server: the question whether to give ${folder} to sessions failed, so a start waiting for it goes on without the server, and the next start asks again: ${reason(err)}`,
        );
        return false;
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

  /** The path a session starts the server with, and the first of the files it needs that is missing, if any. */
  private serverFiles(): { serverPath: string; missing?: string } {
    const [serverPath, bundled] = [SERVER_MAIN_PATH, BUNDLED_SERVER_PATH].map((p) => path.join(this.context.extensionUri.fsPath, p));
    return { serverPath, missing: [bundled, serverPath].find((p) => !probe.isFile(p)) };
  }

  /** The value for `folder`, which has passed the checks; undefined, after saying why, when the bundle is missing. */
  private build(folder: string, quiet = false): VaultInjectionValue | undefined {
    const { serverPath, missing } = this.serverFiles();
    if (missing) {
      this.sayOnce(`no-server`, `The bundled server is missing from the extension (${missing}).`, quiet);
      return undefined;
    }
    const v = this.embedVersion();
    const history = gitRepoOf(folder) !== undefined;
    return {
      json: mcpConfigJson(agentVaultEntry({ execPath: process.execPath, serverPath, vaultDir: folder, history })),
      record: { version: v?.version ?? 'unknown', ...(v?.sha ? { sha: v.sha } : {}), folder, at: Date.now() },
    };
  }

  /**
   * The value now, or 'ask' for a vault with no PROTOCOL.md not yet confirmed (the question is asked, and nothing is
   * given until it is answered Use It), or undefined.
   */
  private resolve(quiet = false): VaultInjectionValue | { ask: string } | undefined {
    const { on, folder } = this.settings();
    if (!on) {
      return undefined;
    }
    const state = vaultFolderState(folder, probe);
    if (state === 'ok' || (state === 'no-protocol' && this.personalOk(folder))) {
      return this.build(folder, quiet);
    }
    if (state === 'no-protocol') {
      return { ask: folder };
    }
    this.sayOnce(`${state}:${folderKey(folder || '.')}`, vaultFolderProblem(state, folder) ?? '', quiet);
    return undefined;
  }

  /**
   * For Chat here and keep-warm, which start their process at once: a vault waiting for the personal-vault question
   * gets nothing this time, and the question is asked meanwhile.
   *
   * `quiet` is for keep-warm pings (SA-447), which nobody is watching: they get only what needs no question (an agent
   * vault, or a folder already confirmed with Use It) and never open the modal or a warning. Anything else is logged,
   * and the ping gets nothing.
   */
  inline(opts?: { quiet?: boolean }): VaultInjectionValue | undefined {
    const quiet = opts?.quiet === true;
    const r = this.resolve(quiet);
    if (r && 'ask' in r) {
      this.log(`Agent vault server: not given to this process until ${r.ask} is confirmed (it has no PROTOCOL.md).`);
      if (!quiet) {
        void this.askPersonal(r.ask);
      }
      return undefined;
    }
    return r;
  }

  /**
   * The folder file() would write in if a start now may get the server, for a check of the command line before anything
   * is made (SA-535); undefined when it gets none, by the same rules as resolve() and build(). Asks, says and writes
   * nothing, so a vault whose personal-vault question has no answer yet counts as one the start may get: a command line
   * this folder can't go on is then refused without asking, though the start could go ahead if the answer were no.
   */
  fileFolder(): string | undefined {
    const { on, folder } = this.settings();
    const state = on ? vaultFolderState(folder, probe) : 'empty';
    // A remembered Use It comes first, as in resolve(): another window may have given it after this one was told no.
    const may = state === 'ok' || (state === 'no-protocol' && (this.personalOk(folder) || !this.declined.has(folderKey(folder))));
    return may && !this.serverFiles().missing ? this.configDir() : undefined;
  }

  private configDir(): string | undefined {
    const storage = this.context.globalStorageUri?.fsPath;
    return storage ? path.join(storage, 'mcp') : undefined;
  }

  /**
   * For the terminal commands: the config written to a file under the extension's global storage (content-addressed,
   * so two windows never half-write one file a starting claude reads), after the personal-vault question if it is
   * due. Undefined when nothing is to be given.
   */
  async file(): Promise<VaultConfigFile | undefined> {
    let r = this.resolve();
    if (r && 'ask' in r) {
      const folder = r.ask;
      r = (await this.askPersonal(folder)) ? this.build(folder) : undefined;
    }
    return r ? this.write(r) : undefined;
  }

  /**
   * The same file as file(), written at once, for Copilot CLI's Chat here (SA-431), which starts its process at once and
   * reads the config from a file: like inline(), a vault waiting for the personal-vault question gets nothing this time,
   * and the question is asked meanwhile. The file is a few hundred bytes, so the synchronous write costs nothing.
   */
  fileNow(): VaultConfigFile | undefined {
    const r = this.inline();
    return r ? this.write(r, true) : undefined;
  }

  /**
   * Writes `r`'s config file under the extension's global storage, content-addressed, so two windows never half-write
   * one file a starting process reads, then prunes older ones. Synchronous for fileNow, otherwise not.
   */
  private write(r: VaultInjectionValue, sync: true): VaultConfigFile | undefined;
  private write(r: VaultInjectionValue): Promise<VaultConfigFile | undefined>;
  private write(r: VaultInjectionValue, sync = false): VaultConfigFile | undefined | Promise<VaultConfigFile | undefined> {
    const dir = this.configDir();
    if (!dir) {
      this.log('Agent vault server: no global storage folder to write its config in.');
      return sync ? undefined : Promise.resolve(undefined);
    }
    const file = path.join(dir, mcpConfigFileName(r.json));
    const failed = (err: unknown) => {
      this.sayOnce('write', `Its config file could not be written: ${(err as Error).message}`);
      return undefined;
    };
    const done = { path: file, record: r.record };
    if (sync) {
      try {
        mkdirSync(dir, { recursive: true });
        const now = new Date();
        if (probe.isFile(file)) {
          utimesSync(file, now, now);
        } else {
          const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
          writeFileSync(tmp, r.json, 'utf8');
          try {
            renameSync(tmp, file);
          } catch (err) {
            rmSync(tmp, { force: true });
            if (!probe.isFile(file)) {
              throw err;
            }
          }
        }
      } catch (err) {
        return failed(err);
      }
      void this.prune(dir, path.basename(file));
      return done;
    }
    return (async () => {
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
        return failed(err);
      }
      return done;
    })();
  }

  /**
   * The variables for a Copilot CLI process given `file`'s server, which tell its sessions to read the vault's rules
   * (SA-523): COPILOT_INSTRUCTIONS_DIRS, with a folder under the extension's global storage after `own`, the value the
   * process would have had. Undefined for a vault with no PROTOCOL.md, as the server's own instructions then say nothing
   * of one either, and, logged, when the folder can't be given: the process still gets the server.
   */
  copilotEnv(file: VaultConfigFile, own: string | undefined): Record<string, string> | undefined {
    const storage = this.context.globalStorageUri?.fsPath;
    if (!storage || !probe.isFile(path.join(file.record.folder, 'PROTOCOL.md'))) {
      return undefined;
    }
    const not = 'Agent vault server: this Copilot CLI process is not told of the vault\'s PROTOCOL.md.';
    const dir = path.join(storage, 'copilot-instructions');
    const dirs = copilotInstructionsDirs(own, dir);
    if (dirs === undefined) {
      this.log(`${not} The path ${dir} has a comma, which separates folders in ${COPILOT_INSTRUCTIONS_DIRS}.`);
      return undefined;
    }
    try {
      this.writeInstructions(path.join(dir, COPILOT_INSTRUCTIONS_FILE));
    } catch (err) {
      this.log(`${not} Its instructions file could not be written: ${(err as Error).message}`);
      return undefined;
    }
    return { [COPILOT_INSTRUCTIONS_DIRS]: dirs };
  }

  /** Writes the instructions file unless it is there as it should be. Renamed into place, so no session reads half of it. */
  private writeInstructions(file: string): void {
    const current = () => {
      try {
        return readFileSync(file, 'utf8') === COPILOT_INSTRUCTIONS_TEXT;
      } catch {
        return false;
      }
    };
    if (current()) {
      return;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, COPILOT_INSTRUCTIONS_TEXT, 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      // Another window may have written it first.
      if (!current()) {
        throw err;
      }
    }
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

  /**
   * The config file's path goes on a command line a shell reads (Resume types it; a Copilot CLI .cmd shim runs through
   * cmd.exe), and `ch` in it is one a shell could act on: said once.
   */
  unsafePath(file: string, ch: string): void {
    this.sayOnce(
      `unsafe:${folderKey(file)}`,
      `Its config file's path, ${file}, has "${ch}", which a shell could act on, so it is not put on a command line.`,
    );
  }

  /**
   * An agent vault setting may have changed. When the switch or the folder did: say now, once, what a start would say,
   * and ask the personal-vault question if it is due. Compared by value, so another setting, or the same value written
   * again, asks nothing (SA-648).
   */
  settingsChanged(): void {
    const now = this.settingsKey();
    if (now === this.seen) {
      return;
    }
    this.seen = now;
    const r = this.resolve();
    if (r && 'ask' in r) {
      void this.askPersonal(r.ask);
    }
  }

  /** This window's records, oldest first: what it recorded or read, so a lookup right after a record sees it. */
  private readonly records = new Map<string, VaultServerRecord>();
  /** This window's record writes, one after another, so a status never lands before the start it belongs to. */
  private writes: Promise<void> = Promise.resolve();

  private recordsDir(): string | undefined {
    const storage = this.context.globalStorageUri?.fsPath;
    return storage ? path.join(storage, RECORDS_DIR) : undefined;
  }

  private remember(id: string, r: VaultServerRecord): void {
    this.records.delete(id);
    this.records.set(id, r);
    if (this.records.size > VAULT_RECORDS_MAX) {
      this.records.delete(this.records.keys().next().value as string);
    }
  }

  /** Session `id`'s record from its file, or else from the globalState list SA-430 wrote; undefined when neither has one. */
  private stored(id: string): VaultServerRecord | undefined {
    const dir = this.recordsDir();
    if (dir && RECORD_ID.test(id)) {
      try {
        const r = validRecord(JSON.parse(readFileSync(path.join(dir, `${id}.json`), 'utf8')));
        if (r) {
          return r;
        }
      } catch {
        // No file, or an unreadable one: fall back to the old list.
      }
    }
    const all = this.context.globalState?.get<Record<string, VaultServerRecord>>(RECORDS_KEY);
    return validRecord(all && typeof all === 'object' ? all[id] : undefined);
  }

  /**
   * Remembers that session `id` was started with the server, or the server's status its chat's `init` reported. Each
   * session has a file of its own under the extension's global storage (SA-447), so windows recording different
   * sessions at the same moment never write the same file and no window's record is lost. Resolves once it is written.
   */
  record(id: string, rec: Partial<VaultServerRecord>): Promise<void> {
    const before = this.records.get(id) ?? this.stored(id);
    const merged = withVaultRecord(before ? { [id]: before } : undefined, id, rec)[id];
    if (!merged) {
      // A status for a session never recorded: nothing to attach it to.
      return this.writes;
    }
    this.remember(id, merged);
    const dir = this.recordsDir();
    if (!dir || !RECORD_ID.test(id)) {
      return this.writes;
    }
    this.writes = this.writes.then(async () => {
      const file = path.join(dir, `${id}.json`);
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(tmp, JSON.stringify(this.records.get(id) ?? merged), 'utf8');
        await fs.rename(tmp, file);
        await this.pruneRecords(dir);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        this.log(`Agent vault server: the record for session ${id} could not be written: ${(err as Error).message}`);
      }
    });
    return this.writes;
  }

  /** Keeps the newest VAULT_RECORDS_MAX record files; the oldest go first. */
  private async pruneRecords(dir: string): Promise<void> {
    const names = readdirSync(dir).filter((n) => n.endsWith('.json'));
    if (names.length <= VAULT_RECORDS_MAX) {
      return;
    }
    const aged = names.map((n) => ({ n, at: statSync(path.join(dir, n), { throwIfNoEntry: false })?.mtimeMs ?? 0 }));
    aged.sort((a, b) => b.at - a.at);
    for (const { n } of aged.slice(VAULT_RECORDS_MAX)) {
      await fs.rm(path.join(dir, n), { force: true }).catch(() => undefined);
    }
  }

  /** What was remembered about session `id`, in this window or another, for Session details. */
  lookup(id: string): VaultServerRecord | undefined {
    // Read from disk when this window has not recorded it: another window may have since.
    return this.records.get(id) ?? this.stored(id);
  }
}

function validRecord(r: unknown): VaultServerRecord | undefined {
  const v = r as VaultServerRecord | undefined;
  return v && typeof v === 'object' && typeof v.version === 'string' && typeof v.folder === 'string' && typeof v.at === 'number'
    ? v
    : undefined;
}
