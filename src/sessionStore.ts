import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { parseCopilotSession } from './copilotCliParser';
import { parseSession, parseSubagentMeta, SessionInfo, SessionSource, SubagentLog, subagentRun, SubagentRun } from './sessionParser';
import { SubagentLogFile, SubagentLogs } from './subagentLogs';
import { parseChatSession } from './vscodeChatParser';

export function defaultProjectsDir(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(configDir, 'projects');
}

/** Where GitHub Copilot CLI keeps its state, sessions under session-state/. */
export function defaultCopilotDir(): string {
  return process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
}

/** VS Code's (and VS Code Insiders') user data folders, which hold the chat sessions. */
export function defaultVsCodeUserDirs(): string[] {
  const home = os.homedir();
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return ['Code', 'Code - Insiders'].map((name) => path.join(base, name, 'User'));
}

/** Folders of the sources besides Claude Code; a source without a folder isn't read. */
export interface SourceRoots {
  copilotDir?: string;
  vscodeUserDirs?: string[];
}

/** A session log found on disk, before parsing. */
interface LogFile {
  source: SessionSource;
  filePath: string;
  id: string;
  /** Claude Code: the encoded project folder name. */
  projectDir?: string;
  /** Copilot CLI: workspace.yaml beside the log. */
  sidecar?: string;
  /** VS Code Chat: the folder of the workspace the chat belongs to. */
  cwd?: string;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  /** Signature of the other files the session depends on (subagent logs, workspace.yaml). */
  extra: string;
  info: SessionInfo;
  /**
   * How many of those files were there but could not be read, so `info` lacks what they hold: they are tried again at
   * the next load, though nothing changed.
   */
  unread: number;
  /** A hash of the log, worked out only when another folder has a log of the same session (`withoutCopies`). */
  digest?: string;
}

/** Where a Claude Code session's subagent logs are: `<sessionId>/subagents/` beside its log. */
const subagentsDir = (sessionFile: string, id: string) => path.join(path.dirname(sessionFile), id, 'subagents');

const NO_LOG: SubagentLog = { stoppedRow: false, requests: [], vault: [], changed: [], commits: 0, made: [], quiet: [], historyCommands: 0 };

/** The run one log holds, with what `logs` keeps of its meta file. */
async function runOf(logs: SubagentLogs, found: SubagentLogFile): Promise<SubagentRun> {
  const [log, meta] = await Promise.all([logs.log(found), logs.meta(found.file)]);
  // A log that cannot be read is an empty one here; it is tried again the next time.
  const run = subagentRun(log ?? NO_LOG, meta);
  run.file = found.file;
  // A log whose records name no agent is still known by its file name, so it can be opened.
  run.agentId ??= /^agent-([\w-]+)\.jsonl$/.exec(path.basename(found.file))?.[1];
  if (meta?.parent) {
    run.parent = meta.parent;
  }
  if (log) {
    run.work = log;
  }
  return run;
}

/**
 * The subagent runs of a Claude Code session, from `<sessionId>/subagents/` beside its log. Only this session's
 * folder is read, and the transcript also drops any run whose records name another session. With `logs`, only the ones
 * that changed since it last read them are read.
 */
export async function readSubagentRuns(sessionFile: string, id: string, logs = new SubagentLogs()): Promise<SubagentRun[]> {
  return Promise.all((await logs.list(subagentsDir(sessionFile, id))).map((found) => runOf(logs, found)));
}

/**
 * The agent id of the run that started the run whose log is `logFile` (SA-302): '' when its meta file names none (a
 * run the main session started) or cannot be read as JSON, and undefined while it has no meta file at all.
 */
export async function runParent(logFile: string): Promise<string | undefined> {
  const meta = await fs.readFile(logFile.replace(/\.jsonl$/, '.meta.json'), 'utf8').catch(() => undefined);
  return meta === undefined ? undefined : parseSubagentMeta(meta).parent;
}

/**
 * The runs a subagent started itself (spawn depth 2 and on), found by the `parentAgentId` in each run's meta file. Only
 * the small meta files are read for the others, since a run's view is drawn again every time its own log grows.
 */
export async function readNestedRuns(sessionFile: string, id: string, parentAgentId: string, logs = new SubagentLogs()): Promise<SubagentRun[]> {
  const runs = await Promise.all(
    (await logs.list(subagentsDir(sessionFile, id))).map(async (found) =>
      (await logs.meta(found.file))?.parent === parentAgentId ? runOf(logs, found) : undefined,
    ),
  );
  return runs.filter((r): r is SubagentRun => !!r);
}

/**
 * One subagent run of a session, found by its agent id; undefined when its log is gone or answered another session. The
 * log Claude Code names after the agent is read alone; the others are only looked through when it is not that run's.
 */
export async function findSubagentRun(sessionFile: string, id: string, agentId: string, logs = new SubagentLogs()): Promise<SubagentRun | undefined> {
  const wanted = (r: SubagentRun) => r.agentId === agentId && (!r.sessionId || r.sessionId === id);
  // An id that is no plain name never becomes part of a path.
  const found = /^[\w-]+$/.test(agentId) ? await logs.find(path.join(subagentsDir(sessionFile, id), `agent-${agentId}.jsonl`)) : undefined;
  const run = found && (await runOf(logs, found));
  return run && wanted(run) ? run : (await readSubagentRuns(sessionFile, id, logs)).find(wanted);
}

/**
 * The runs a session's transcript shows: its own, and for a fork those it copied the calls of, whose logs Claude Code
 * leaves with the original (docs/dev/claude-fork.md section 7). `originals` is the fork's (`originalsOf`). A run found
 * nearer the fork stands for the same one further up. `copied` has the log of each run that is an original's, by agent
 * id. These are only shown: what a session cost, changed and committed comes from its `own` alone.
 */
export async function readShownRuns(
  session: Pick<SessionInfo, 'filePath' | 'id'>,
  originals: readonly Pick<SessionInfo, 'filePath' | 'id'>[],
  logs = new SubagentLogs(),
): Promise<{ runs: SubagentRun[]; own: SubagentRun[]; copied: Map<string, string> }> {
  const own = await readSubagentRuns(session.filePath, session.id, logs);
  const runs = [...own];
  const copied = new Map<string, string>();
  const found = new Set(runs.filter((r) => !r.sessionId || r.sessionId === session.id).map((r) => r.agentId));
  for (const original of originals) {
    for (const { sessionId, ...run } of await readSubagentRuns(original.filePath, original.id, logs)) {
      if (run.agentId && run.file && !found.has(run.agentId) && (!sessionId || sessionId === original.id)) {
        found.add(run.agentId);
        copied.set(run.agentId, run.file);
        // Without the original's id, which the transcript would drop it for: the call that started it ties it to the fork.
        runs.push(run);
      }
    }
  }
  return { runs, own, copied };
}

async function readdirSafe(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

const isChatLog = (name: string) => name.endsWith('.jsonl') || name.endsWith('.json');

/** The folder a VS Code workspace storage folder belongs to, from its workspace.json; undefined for remote or multi-root. */
async function workspaceFolder(storageDir: string): Promise<string | undefined> {
  try {
    const folder = JSON.parse(await fs.readFile(path.join(storageDir, 'workspace.json'), 'utf8'))?.folder;
    // VS Code writes Windows drive letters in lower case; Claude Code and Copilot CLI write them in upper case.
    return typeof folder === 'string' && folder.startsWith('file:')
      ? fileURLToPath(folder).replace(/^[a-z]:/, (d) => d.toUpperCase())
      : undefined;
  } catch {
    return undefined;
  }
}

/** Chat logs in one folder; when a chat exists as both .json (older) and .jsonl, the .jsonl is current. */
async function chatLogs(dir: string, cwd: string | undefined): Promise<LogFile[]> {
  const byId = new Map<string, LogFile>();
  for (const e of await readdirSafe(dir)) {
    if (!e.isFile() || !isChatLog(e.name)) {
      continue;
    }
    const id = e.name.replace(/\.jsonl?$/, '');
    if (!byId.has(id) || e.name.endsWith('.jsonl')) {
      byId.set(id, { source: 'vscode-chat', filePath: path.join(dir, e.name), id, cwd });
    }
  }
  return [...byId.values()];
}

const PARSE_CONCURRENCY = 8;

/** The name Claude Code gives a folder's project under `projects/`. */
const projectDirName = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/**
 * Scans the session folders of every source and keeps parsed sessions cached by file mtime/size, so refreshes only
 * re-read changed logs. Of a session's subagent logs, only the changed ones are read (`subagentLogs`).
 */
export class SessionStore {
  private cache = new Map<string, CacheEntry>();
  /** VS Code workspace storage folders that hold chats, with their folders; found again only after `rescan()`. */
  private chatDirs: { dir: string; cwd?: string }[] | undefined;

  constructor(
    public projectsDir: string,
    public roots: SourceRoots = {},
    /** What was read of each session's subagent logs; the transcripts take it from here too. */
    readonly subagentLogs = new SubagentLogs(),
    /** Told why a session was left out. `subagentLogs` has its own: a session loads without a subagent log that failed. */
    private readonly onError?: (err: unknown) => void,
  ) {}

  setProjectsDir(dir: string): void {
    if (dir !== this.projectsDir) {
      this.projectsDir = dir;
      this.cache.clear();
      this.subagentLogs.clear();
    }
  }

  setRoots(roots: SourceRoots): void {
    if (JSON.stringify(roots) !== JSON.stringify(this.roots)) {
      this.roots = roots;
      this.cache.clear();
      this.chatDirs = undefined;
    }
  }

  /** Looks for new chat folders on the next load (a chat was created or deleted somewhere). */
  rescan(): void {
    this.chatDirs = undefined;
  }

  async load(): Promise<SessionInfo[]> {
    const files = (await Promise.all([this.claudeLogs(), this.copilotLogs(), this.vscodeChatLogs()])).flat();

    const results: SessionInfo[] = [];
    const seen = new Set<string>();
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const f = files[next++];
        seen.add(f.filePath);
        const info = await this.loadOne(f);
        if (info) {
          results.push(info);
        }
      }
    };
    await Promise.all(Array.from({ length: PARSE_CONCURRENCY }, worker));

    for (const key of this.cache.keys()) {
      if (!seen.has(key)) {
        this.cache.delete(key);
      }
    }
    this.subagentLogs.keepOnly(new Set(files.filter((f) => f.source === 'claude').map((f) => subagentsDir(f.filePath, f.id))));
    return (await this.withoutCopies(results)).sort((a, b) => sortTime(b) - sortTime(a));
  }

  /**
   * Leaves out exact copies of a Claude Code log in another project folder (a folder copied by hand): one session, not
   * two. Kept is the one with the most subagent logs, then the one in the folder Claude Code would look for it in, then
   * the first by path, so the order the files were read in does not matter. Two logs of one session that differ are
   * both kept, since each may hold work the other lacks; what they share is still counted once (repeatedRequests.ts).
   */
  private async withoutCopies(sessions: SessionInfo[]): Promise<SessionInfo[]> {
    const byId = new Map<string, SessionInfo[]>();
    for (const s of sessions) {
      if (s.source === 'claude') {
        const same = byId.get(s.id);
        if (same) {
          same.push(s);
        } else {
          byId.set(s.id, [s]);
        }
      }
    }
    const dropped = new Set<SessionInfo>();
    for (const same of byId.values()) {
      if (same.length < 2) {
        continue;
      }
      const logs = await Promise.all(
        same.map(async (s) => ({ s, digest: await this.digest(s, same), runs: this.runsOf(s.filePath), home: s.cwd !== undefined && projectDirName(s.cwd) === s.projectDir })),
      );
      logs.sort((a, b) => b.runs.length - a.runs.length || Number(b.home) - Number(a.home) || (a.s.filePath < b.s.filePath ? -1 : 1));
      const kept: typeof logs = [];
      for (const log of logs) {
        if (log.digest !== undefined && kept.some((k) => k.digest === log.digest && log.runs.every((r) => k.runs.includes(r)))) {
          dropped.add(log.s);
        } else {
          kept.push(log);
        }
      }
    }
    return dropped.size ? sessions.filter((s) => !dropped.has(s)) : sessions;
  }

  /**
   * The log's hash, kept until the log changes; undefined when it cannot be read, or when none of `same` is as long, so
   * that a log growing beside an old copy is not read again each time.
   */
  private async digest(s: SessionInfo, same: SessionInfo[]): Promise<string | undefined> {
    const entry = this.cache.get(s.filePath);
    if (entry && entry.digest === undefined && same.some((o) => o !== s && this.cache.get(o.filePath)?.size === entry.size)) {
      const bytes = await fs.readFile(s.filePath).catch(() => undefined);
      entry.digest = bytes && createHash('sha256').update(bytes).digest('hex');
    }
    return entry?.digest;
  }

  /** The session's subagent logs as name and size: a copy's times may differ. */
  private runsOf(filePath: string): string[] {
    const extra = this.cache.get(filePath)?.extra;
    return extra ? extra.split('|').map((part) => part.replace(/:[^:]*(:[^:]*)$/, '$1')) : [];
  }

  /** Only top-level <sessionId>.jsonl files; subfolders hold subagent logs and tool output. */
  private async claudeLogs(): Promise<LogFile[]> {
    const projectDirs = (await readdirSafe(this.projectsDir)).filter((e) => e.isDirectory()).map((e) => e.name);
    const files: LogFile[] = [];
    await Promise.all(
      projectDirs.map(async (projectDir) => {
        for (const e of await readdirSafe(path.join(this.projectsDir, projectDir))) {
          if (e.isFile() && e.name.endsWith('.jsonl')) {
            files.push({
              source: 'claude',
              filePath: path.join(this.projectsDir, projectDir, e.name),
              projectDir,
              id: e.name.slice(0, -'.jsonl'.length),
            });
          }
        }
      }),
    );
    return files;
  }

  /** session-state/<id>/events.jsonl with workspace.yaml beside it, or an older flat session-state/<id>.jsonl. */
  private async copilotLogs(): Promise<LogFile[]> {
    if (!this.roots.copilotDir) {
      return [];
    }
    const stateDir = path.join(this.roots.copilotDir, 'session-state');
    const files: LogFile[] = [];
    await Promise.all(
      (await readdirSafe(stateDir)).map(async (e) => {
        if (e.isFile() && e.name.endsWith('.jsonl')) {
          files.push({ source: 'copilot-cli', filePath: path.join(stateDir, e.name), id: e.name.slice(0, -'.jsonl'.length) });
        } else if (e.isDirectory()) {
          const dir = path.join(stateDir, e.name);
          // A session opened with nothing typed yet has no events.jsonl.
          try {
            await fs.access(path.join(dir, 'events.jsonl'));
          } catch {
            return;
          }
          files.push({ source: 'copilot-cli', filePath: path.join(dir, 'events.jsonl'), id: e.name, sidecar: path.join(dir, 'workspace.yaml') });
        }
      }),
    );
    return files;
  }

  /** <user>/workspaceStorage/<hash>/chatSessions/ and <user>/globalStorage/emptyWindowChatSessions/. */
  private async vscodeChatLogs(): Promise<LogFile[]> {
    const userDirs = this.roots.vscodeUserDirs ?? [];
    if (!userDirs.length) {
      return [];
    }
    if (!this.chatDirs) {
      const found: { dir: string; cwd?: string }[] = [];
      await Promise.all(
        userDirs.map(async (userDir) => {
          found.push({ dir: path.join(userDir, 'globalStorage', 'emptyWindowChatSessions') });
          const storage = path.join(userDir, 'workspaceStorage');
          await Promise.all(
            (await readdirSafe(storage)).map(async (e) => {
              const dir = path.join(storage, e.name, 'chatSessions');
              if (e.isDirectory() && (await readdirSafe(dir)).length) {
                found.push({ dir, cwd: await workspaceFolder(path.join(storage, e.name)) });
              }
            }),
          );
        }),
      );
      this.chatDirs = found;
    }
    return (await Promise.all(this.chatDirs.map((d) => chatLogs(d.dir, d.cwd)))).flat();
  }

  private async loadOne(f: LogFile): Promise<SessionInfo | undefined> {
    try {
      const stat = await fs.stat(f.filePath);
      const subagents = f.source === 'claude' ? await this.subagentLogs.list(subagentsDir(f.filePath, f.id)) : [];
      const sidecar = f.sidecar ? await fs.stat(f.sidecar).catch(() => undefined) : undefined;
      const extra = sidecar ? `${sidecar.mtimeMs}:${sidecar.size}` : subagents.map((s) => `${path.basename(s.file)}:${s.stamp}`).join('|');
      const cached = this.cache.get(f.filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.extra === extra) {
        if (!cached.unread || (await this.readBeside(f, subagents)).unread >= cached.unread) {
          return cached.info;
        }
      }
      const { logs, yaml, unread } = await this.readBeside(f, subagents);
      const text = await fs.readFile(f.filePath, 'utf8');
      let info: SessionInfo;
      if (f.source === 'copilot-cli') {
        info = parseCopilotSession(text, f.filePath, f.id, yaml);
      } else if (f.source === 'vscode-chat') {
        info = parseChatSession(text, f.filePath, f.id, f.cwd);
      } else {
        info = parseSession(text, f.filePath, f.projectDir ?? '', f.id, logs);
      }
      // Fall back to file mtime when the log has no timestamped messages.
      info.lastTime ??= stat.mtimeMs;
      info.startTime ??= stat.birthtimeMs || stat.mtimeMs;
      if (stat.birthtimeMs) {
        info.fileCreated = stat.birthtimeMs;
      }
      info.logSize = stat.size;
      this.cache.set(f.filePath, { mtimeMs: stat.mtimeMs, size: stat.size, extra, info, unread });
      return info;
    } catch (err) {
      this.onError?.(err);
      return undefined;
    }
  }

  /**
   * What the session's other files hold: its subagent logs, or its workspace.yaml. `unread` counts those that are there
   * but could not be read.
   */
  private async readBeside(f: LogFile, subagents: SubagentLogFile[]): Promise<{ logs: SubagentLog[]; yaml?: string; unread: number }> {
    if (f.sidecar) {
      try {
        return { logs: [], yaml: await fs.readFile(f.sidecar, 'utf8'), unread: 0 };
      } catch (err) {
        return { logs: [], unread: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 1 };
      }
    }
    const logs = (await Promise.all(subagents.map((s) => this.subagentLogs.log(s)))).filter((l): l is SubagentLog => !!l);
    return { logs, unread: subagents.length - logs.length };
  }
}

/**
 * Renames a Claude Code session the way its /rename does: by appending a custom-title record to the log. The last
 * such record wins, so Claude Code, its VS Code extension and this sidebar all pick the new name up.
 */
export async function writeCustomTitle(filePath: string, sessionId: string, title: string): Promise<void> {
  const name = title.replace(/\s+/g, ' ').trim();
  if (!name) {
    throw new Error('The name is empty.');
  }
  // Start on a fresh line if the log's last line was left without one.
  let prefix = '';
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    if (size > 0) {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      prefix = last[0] === 0x0a ? '' : '\n';
    }
  } finally {
    await handle.close();
  }
  await fs.appendFile(filePath, `${prefix}${JSON.stringify({ type: 'custom-title', customTitle: name, sessionId })}\n`, 'utf8');
}

export function sortTime(s: SessionInfo): number {
  return s.lastTime ?? s.startTime ?? 0;
}
