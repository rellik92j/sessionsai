import { createHash } from 'crypto';
import { existsSync, realpathSync } from 'fs';
import * as path from 'path';

/**
 * The agent vault's MCP server for the Claude Code (SA-430) and GitHub Copilot CLI (SA-431) processes SessionsAI starts
 * (option 5 of docs/dev/vault-integration.md). No vscode import, so the tests run it as it is. SA-433 (the vault
 * views) builds on these names, so keep them stable.
 */

/** The server's name in every config: the tools stay `mcp__agent-vault__*`, as PROTOCOL.md and the role files name them. */
export const AGENT_VAULT_SERVER = 'agent-vault';

/** Where the bundled server is, relative to the extension's folder (synced by scripts/sync-vault.mjs). */
export const BUNDLED_SERVER_PATH = 'vendor/vault/mcp-server.cjs';
/** What an entry starts: it takes Git's repository variables out of its environment, then runs that server (vaultServerMain.ts). */
export const SERVER_MAIN_PATH = 'dist/vaultServerMain.js';
/** The bundled files' manifest, which names the server's version and build. */
export const BUNDLED_MANIFEST_PATH = 'vendor/vault/embed-manifest.json';

/** The settings, under `claudeSessions.`. */
export const VAULT_FOLDER_SETTING = 'agentVault.folder';
export const GIVE_TO_SESSIONS_SETTING = 'agentVault.giveToSessions';

/**
 * What the vault folder setting names:
 * - `empty`: nothing, so nothing is injected and nothing is said;
 * - `not-absolute`: a relative path, which would mean a different folder for each session;
 * - `missing`: no folder there;
 * - `not-a-vault`: a folder without `items/`;
 * - `no-protocol`: a vault with no `PROTOCOL.md` at its root, so maybe the user's personal vault;
 * - `ok`: an agent vault.
 */
export type VaultFolderState = 'empty' | 'not-absolute' | 'missing' | 'not-a-vault' | 'no-protocol' | 'ok';

export interface FolderProbe {
  isDirectory(p: string): boolean;
  isFile(p: string): boolean;
}

/**
 * Which VaultFolderState `dir` is in. The vault test is the one `Vault.open` makes in the bundled server
 * (vendor/vault/mcp-server.cjs, `static async open`): `<root>/items` exists, or the server throws "No vault found" and
 * exits. Here it must be a folder, since the server makes files in it. `PROTOCOL.md` is what an agent vault has and a
 * personal one does not (vault-integration.md section 4.7).
 */
export function vaultFolderState(dir: string | undefined, fs: FolderProbe): VaultFolderState {
  const d = dir?.trim();
  if (!d) {
    return 'empty';
  }
  if (!path.isAbsolute(d)) {
    return 'not-absolute';
  }
  if (!fs.isDirectory(d)) {
    return 'missing';
  }
  if (!fs.isDirectory(path.join(d, 'items'))) {
    return 'not-a-vault';
  }
  return fs.isFile(path.join(d, 'PROTOCOL.md')) ? 'ok' : 'no-protocol';
}

/** Why a folder in state `state` gets no vault server, for the toast and the output channel. Undefined for `ok`. */
export function vaultFolderProblem(state: VaultFolderState, dir: string): string | undefined {
  switch (state) {
    case 'empty':
      return 'The agent vault folder setting (claudeSessions.agentVault.folder) is empty.';
    case 'not-absolute':
      return `The agent vault folder ${dir} is not an absolute path.`;
    case 'missing':
      return `The agent vault folder ${dir} does not exist.`;
    case 'not-a-vault':
      return `${dir} is not a vault: it has no items folder.`;
    case 'no-protocol':
      return `${dir} has no PROTOCOL.md, so it may be your personal vault.`;
    default:
      return undefined;
  }
}

/**
 * A stdio server entry as Claude Code's `--mcp-config` takes it. Copilot CLI's `--additional-mcp-config` takes the same
 * file: its local servers have type `local` or `stdio` under `mcpServers` (`copilot help mcp`, 1.0.123).
 */
export interface McpStdioEntry {
  type: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * `dir` as it is written, then as the folder it really is, which is the one Git goes by. Only `realpathSync.native` sees
 * through a `subst` drive; the other one still answers on a drive Windows can't resolve.
 */
export function realPaths(dir: string): string[] {
  const start = path.resolve(dir);
  const real = [realpathSync, realpathSync.native].flatMap((resolve) => {
    try {
      return [resolve(start)];
    } catch {
      return [];
    }
  });
  return [...new Set([start, ...real])];
}

/**
 * The folder `dir` really is, whatever junction, symlink or `subst` drive it is named through; undefined when that can't
 * be told. A link can be pointed at another folder later, so what tells one vault from another is this, not the path as
 * typed (SA-548).
 */
export function realFolder(dir: string): string | undefined {
  try {
    return realpathSync.native(path.resolve(dir));
  } catch {
    return undefined;
  }
}

/**
 * The Git repository `dir` is in or at the root of: the nearest folder with a `.git`, which is a file in a worktree or a
 * submodule. Undefined when there is none.
 */
export function gitRepoOf(dir: string): string | undefined {
  const above = (from: string): string | undefined => {
    if (existsSync(path.join(from, '.git'))) {
      return from;
    }
    const up = path.dirname(from);
    return up === from ? undefined : above(up);
  };
  for (const p of realPaths(dir)) {
    const found = above(p);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * The `agent-vault` entry: VS Code's own executable (`process.execPath`) running the bundled server as Node. Every
 * variable the server needs is here, since Claude Code merges nothing from a same-named entry in the user's config
 * (vault-mcp-spike.md section 3): `VAULT_DIR`, `VAULT_GIT`, and `ELECTRON_RUN_AS_NODE=1`, without which Code.exe starts
 * the editor (spike section 4).
 *
 * `VAULT_GIT` is 1 for every vault in a Git repository (TV's review of SA-423: every write is committed). For one in none
 * it is 0 (SA-499): there is nothing to commit to, and with 1 the server tells agents that every write is committed. It
 * is always given, so one in the user's environment never decides. A repository a `GIT_DIR` names doesn't count: the
 * server's Git never sees that variable (SERVER_MAIN_PATH, SA-554).
 */
export function agentVaultEntry(o: { execPath: string; serverPath: string; vaultDir: string; history: boolean }): McpStdioEntry {
  return {
    type: 'stdio',
    command: o.execPath,
    args: [o.serverPath],
    env: { VAULT_DIR: o.vaultDir, VAULT_GIT: o.history ? '1' : '0', ELECTRON_RUN_AS_NODE: '1' },
  };
}

/** The whole `--mcp-config` value, inline or as a file's text: one server, `agent-vault`. */
export function mcpConfigJson(entry: McpStdioEntry): string {
  return JSON.stringify({ mcpServers: { [AGENT_VAULT_SERVER]: entry } });
}

/**
 * `--mcp-config <value>`, a JSON text or a file's path. Claude Code's `--mcp-config <configs...>` is variadic: every
 * argument after it that is not an option is taken as one more config. So these go first on a command line, where
 * an option always follows, never just before a positional (a prompt, a message). No `--strict-mcp-config`: the
 * user's other servers stay.
 */
export function mcpConfigArgs(value: string): string[] {
  return ['--mcp-config', value];
}

/**
 * `--additional-mcp-config @<file>` for a Copilot CLI process (SA-431). Copilot CLI 1.0.123 takes one config per flag
 * (the flag may repeat), and on a name clash it wins over the user's, the workspace's and plugins' servers. The `@`
 * form names a file, so no JSON goes on a command line a shell shim could rewrite. It goes first, as mcpConfigArgs
 * does: `--allow-tool`, `--available-tools` and `--deny-tool` are variadic in Copilot CLI.
 *
 * `quoted` is for a process started through a shell (an npm .cmd shim run with `shell: true`, where Node joins the
 * arguments with spaces and quotes nothing): the value goes in double quotes, so a path with a space stays one
 * argument. The caller has checked the path with unsafeShellPath then. Without a shell the value is passed as it is.
 */
export function copilotMcpConfigArgs(file: string, opts?: { quoted?: boolean }): string[] {
  return ['--additional-mcp-config', opts?.quoted ? `"@${file}"` : `@${file}`];
}

/**
 * `--additional-mcp-config "@<file>"` as typed into a terminal's shell: always in double quotes, since a bare `@word` is
 * splatting in PowerShell. The caller has checked the path with unsafeShellPath.
 */
export function copilotMcpConfigTyped(file: string): string {
  return `--additional-mcp-config "@${file}"`;
}

/**
 * The variable that names more folders for Copilot CLI to read instructions from, separated by commas. Copilot CLI never
 * shows the model an MCP server's own instructions, so this is how its sessions hear of the vault's rules (SA-523).
 */
export const COPILOT_INSTRUCTIONS_DIRS = 'COPILOT_CUSTOM_INSTRUCTIONS_DIRS';
/** Our file in such a folder: Copilot CLI reads every `*.instructions.md` under the folder's `.github/instructions`. */
export const COPILOT_INSTRUCTIONS_FILE = '.github/instructions/agent-vault.instructions.md';
/**
 * What that file says. It points at the rules and never holds them. A terminal keeps the variable for whatever runs in it
 * next, so the text also has to be true for a session with no vault, and for a vault that has lost its PROTOCOL.md: the
 * tool says so then. It names the tools by the start of Copilot CLI's names for them, since the tools of the user's
 * personal vault server have `vault_` in theirs too.
 */
export const COPILOT_INSTRUCTIONS_TEXT = `---
applyTo: '**'
---
If you have the agent-vault tools (their names start with agent-vault-), the vault may have rules for agents, such as how to claim an item and hand it off. Before you first write to it, call the agent-vault server's vault_get_protocol tool and follow the rules it returns, unless their text is already in this conversation. If it says that the vault has none, go on without them.
`;

/**
 * COPILOT_INSTRUCTIONS_DIRS with `dir` in it, after the user's `own` value. Undefined for a `dir` with a comma, which
 * Copilot CLI would read as two folders.
 */
export function copilotInstructionsDirs(own: string | undefined, dir: string): string | undefined {
  if (dir.includes(',')) {
    return undefined;
  }
  if (!own?.trim()) {
    return dir;
  }
  // VS Code started from a terminal that had the variable has it too.
  return own.split(',').some((d) => d.trim() === dir) ? own : `${own},${dir}`;
}

/** `name` as `env` has it, if it does; Windows variable names ignore case. */
const envKey = (env: object, name: string, platform: string): string | undefined =>
  Object.keys(env).find((k) => (platform === 'win32' ? k.toUpperCase() === name.toUpperCase() : k === name));

/**
 * The user's own COPILOT_INSTRUCTIONS_DIRS in a VS Code terminal: the one in `settingEnv` (the
 * `terminal.integrated.env.*` setting), which wins over VS Code's own environment, `env`. A terminal's `env` option wins
 * over both, so what is set there has to carry it on. VS Code fills in a setting's `${...}` in that option too, and null
 * in the setting takes the variable away.
 */
export function terminalInstructionsDirs(settingEnv: unknown, env: NodeJS.ProcessEnv, platform: string = process.platform): string | undefined {
  const set = settingEnv && typeof settingEnv === 'object' ? (settingEnv as Record<string, unknown>) : {};
  const key = envKey(set, COPILOT_INSTRUCTIONS_DIRS, platform);
  if (key !== undefined) {
    return typeof set[key] === 'string' ? (set[key] as string) : undefined;
  }
  const inherited = envKey(env, COPILOT_INSTRUCTIONS_DIRS, platform);
  return inherited === undefined ? undefined : env[inherited];
}

/** A copy of `base` with `extra`'s variables in it, each in place of the one `base` has. */
export function withEnv(base: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>>, platform: string = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [name, value] of Object.entries(extra)) {
    // Two names that differ only in case would leave Windows to pick one.
    for (let k = envKey(env, name, platform); k !== undefined; k = envKey(env, name, platform)) {
      delete env[k];
    }
    env[name] = value;
  }
  return env;
}

/**
 * The agent-vault server's status in one Copilot CLI session record, or undefined when the record is not about it.
 * Copilot CLI 1.0.123 reports each server's state as an ephemeral `session.mcp_server_status_changed` record (on a
 * turn's stdout and as a runtime `session.event`): `{ serverName, status }`, status `pending`, then `connected` or
 * `failed`. Any other shape is skipped.
 */
export function copilotAgentVaultStatus(ev: unknown): string | undefined {
  if (!ev || typeof ev !== 'object') {
    return undefined;
  }
  const e = ev as { type?: unknown; data?: unknown };
  if (e.type !== 'session.mcp_server_status_changed' || !e.data || typeof e.data !== 'object') {
    return undefined;
  }
  const d = e.data as { serverName?: unknown; status?: unknown };
  return d.serverName === AGENT_VAULT_SERVER && typeof d.status === 'string' && d.status ? d.status : undefined;
}

/** The server's version and build, from embed-manifest.json. */
export interface EmbedVersion {
  version: string;
  sha?: string;
}

/** The version and build in a manifest's text; other fields are ignored. Undefined for text that is not one. */
export function readEmbedVersion(text: string): EmbedVersion | undefined {
  try {
    const m = JSON.parse(text) as { version?: unknown; sha?: unknown };
    if (typeof m?.version !== 'string' || !m.version) {
      return undefined;
    }
    return { version: m.version, ...(typeof m.sha === 'string' && m.sha ? { sha: m.sha } : {}) };
  } catch {
    return undefined;
  }
}

/** "0.10.0 (ad60785)", or "0.10.0" with no build. */
export function embedVersionLabel(v: EmbedVersion): string {
  return v.sha ? `${v.version} (${v.sha.slice(0, 7)})` : v.version;
}

/**
 * The terminal commands' config file name, from its content: two windows writing different content never write one
 * file, and the same content is the same file.
 */
export function mcpConfigFileName(json: string): string {
  return `${AGENT_VAULT_SERVER}-${createHash('sha256').update(json).digest('hex').slice(0, 12)}.json`;
}

/** Whether a file in the config folder is one mcpConfigFileName names, so pruning never touches anything else. */
export function isMcpConfigFileName(name: string): boolean {
  return /^agent-vault-[0-9a-f]{12}\.json$/.test(name);
}

/**
 * The line Resume types into the terminal's shell for a Claude Code session given files: the server's (`--mcp-config`), and
 * a worker's repo settings (`--settings`, SA-604), before `--resume`. `--mcp-config` takes several values, so the other
 * option follows it. Each path is in double quotes (the one quoting PowerShell, cmd and POSIX shells share; the caller
 * has checked the paths with unsafeShellPath).
 */
export function resumeLineWithConfig(command: string, files: { mcpConfig?: string; settings?: string }, sessionId: string): string {
  const given = [
    ...(files.mcpConfig === undefined ? [] : [`--mcp-config "${files.mcpConfig}"`]),
    ...(files.settings === undefined ? [] : [`--settings "${files.settings}"`]),
  ];
  return [command, ...given, `--resume ${sessionId}`].join(' ');
}

/** The line Resume types for a Copilot CLI session with the server (SA-431): the config first, then `--resume`. */
export function copilotResumeLineWithConfig(command: string, configFile: string, sessionId: string): string {
  return `${command} ${copilotMcpConfigTyped(configFile)} --resume ${sessionId}`;
}

/** What SessionsAI remembers about a session it started with the server, for Session details. */
export interface VaultServerRecord {
  version: string;
  sha?: string;
  folder: string;
  /** When SessionsAI last started a process of the session with the server (ms). */
  at: number;
  /** The server's status in the last `init` a Chat here process reported (`connected`, `failed`, `pending`...). */
  status?: string;
}

/** How many sessions' records are kept; the oldest go first. */
export const VAULT_RECORDS_MAX = 500;

/** `records` with `id`'s record set to `rec` (merged with what it had), keeping only the newest VAULT_RECORDS_MAX. */
export function withVaultRecord(
  records: Readonly<Record<string, VaultServerRecord>> | undefined,
  id: string,
  rec: Partial<VaultServerRecord>,
  max = VAULT_RECORDS_MAX,
): Record<string, VaultServerRecord> {
  const all: Record<string, VaultServerRecord> = { ...(records ?? {}) };
  const before = all[id];
  const merged = { ...before, ...rec } as VaultServerRecord;
  if (typeof merged.version !== 'string' || typeof merged.folder !== 'string' || typeof merged.at !== 'number') {
    // A status for a session never recorded: nothing to attach it to.
    return all;
  }
  all[id] = merged;
  const ids = Object.keys(all);
  if (ids.length <= max) {
    return all;
  }
  const keep = new Set(ids.sort((a, b) => (all[b].at ?? 0) - (all[a].at ?? 0)).slice(0, max));
  return Object.fromEntries(Object.entries(all).filter(([k]) => keep.has(k)));
}

/** The `agent-vault` server's status in an `init` event's `mcp_servers`, or undefined when it is not listed. */
export function agentVaultStatus(mcpServers: unknown): string | undefined {
  if (!Array.isArray(mcpServers)) {
    return undefined;
  }
  const entry = mcpServers.find((s) => s && typeof s === 'object' && (s as { name?: unknown }).name === AGENT_VAULT_SERVER) as
    | { status?: unknown }
    | undefined;
  return entry && typeof entry.status === 'string' ? entry.status : undefined;
}
