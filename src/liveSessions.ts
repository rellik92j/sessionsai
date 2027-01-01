import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { escapeHtml, formatDateTime } from './format';
import { chainParent, parseAgentMessage, records } from './sessionParser';
import { shellStopButtonHtml, stopButtonHtml } from './runMessage';
import { modelEffortHtml, type ModelEffort } from './subagentProgress';

/**
 * Which sessions are running in a Claude Code process right now, and what they still have running in the background.
 *
 * Claude Code keeps a file per running process in `<config dir>/sessions/<pid>.json` (next to `projects/`), holding
 * the session it has open, where it runs (a terminal, `claude --bg`, `claude -p`), and whether it is busy or idle.
 * The file stays behind when the process crashes, so an entry only counts while its pid is alive and, where the
 * start time can be checked (Windows), the pid still belongs to the process that wrote it.
 *
 * Nothing here is written to; an entry or a record of a shape this does not know is skipped.
 */

/** A Claude Code process with a session open, from its registry file. */
export interface LiveProcess {
  pid: number;
  sessionId: string;
  cwd?: string;
  /** "interactive", or "bg" for `claude --bg`. */
  kind?: string;
  /** "cli" in a terminal, "sdk-cli" for `claude -p` (this extension's own chat is one). */
  entrypoint?: string;
  /** "busy" while a turn runs, "idle" at the prompt. */
  status?: string;
  name?: string;
  agent?: string;
  /** When the process started (ms since epoch). */
  startedAt?: number;
  /** The process's start time as the OS gives it (a Windows FILETIME), to tell a reused pid from the writer. */
  procStart?: string;
  /** "<platform>:<host>" the pid belongs to. */
  pidDomain?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** One registry file's entry, or undefined for a file without a pid and a session id (or not JSON at all). */
export function parseRegistryEntry(text: string): LiveProcess | undefined {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!j || typeof j !== 'object') {
    return undefined;
  }
  const pid = num(j.pid);
  const sessionId = str(j.sessionId);
  if (pid === undefined || pid <= 0 || !Number.isInteger(pid) || !sessionId) {
    return undefined;
  }
  const p: LiveProcess = { pid, sessionId };
  const fields: [keyof LiveProcess, unknown][] = [
    ['cwd', str(j.cwd)],
    ['kind', str(j.kind)],
    ['entrypoint', str(j.entrypoint)],
    ['status', str(j.status)],
    ['name', str(j.name)],
    ['agent', str(j.agent)],
    ['startedAt', num(j.startedAt)],
    ['procStart', str(j.procStart) ?? (typeof j.procStart === 'number' ? String(j.procStart) : undefined)],
    ['pidDomain', str(j.pidDomain)],
  ];
  for (const [k, v] of fields) {
    if (v !== undefined) {
      (p as any)[k] = v;
    }
  }
  return p;
}

/** The registry folder for a projects folder: `sessions` beside it, in the same Claude Code config folder. */
export function registryDirFor(projectsDir: string): string {
  return path.join(path.dirname(projectsDir), 'sessions');
}

/** Every entry in the registry folder, whether its process is alive or not; empty when the folder is missing. */
export async function readRegistry(dir: string): Promise<LiveProcess[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: LiveProcess[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) {
      continue;
    }
    const text = await fs.readFile(path.join(dir, name), 'utf8').catch(() => undefined);
    const entry = text === undefined ? undefined : parseRegistryEntry(text);
    if (entry) {
      out.push(entry);
    }
  }
  return out;
}

/** How to ask the OS about a process; a fake in tests. */
export interface ProcessProbe {
  platform: string;
  /** The pid names a running process (any process). */
  isAlive(pid: number): boolean;
  /**
   * The start time of each pid that is running, in the form registry files give it; undefined when they cannot be
   * looked up, so entries go unchecked rather than dropped.
   */
  startTimes?(pids: number[]): Promise<Map<number, string> | undefined>;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: there is a process, owned by someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Windows start times as FILETIMEs, which is what Claude Code writes as procStart there. */
function windowsStartTimes(pids: number[]): Promise<Map<number, string> | undefined> {
  const list = pids.filter((p) => Number.isInteger(p) && p > 0).join(',');
  if (!list) {
    return Promise.resolve(new Map());
  }
  const script = `Get-Process -Id ${list} -ErrorAction SilentlyContinue | ForEach-Object { try { "$($_.Id) $($_.StartTime.ToFileTimeUtc())" } catch {} }`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15_000, windowsHide: true }, (err, stdout) => {
      if (err && !stdout) {
        resolve(undefined);
        return;
      }
      const out = new Map<number, string>();
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = /^(\d+) (\d+)$/.exec(line.trim());
        if (m) {
          out.set(Number(m[1]), m[2]);
        }
      }
      resolve(out);
    });
  });
}

/** The real OS. Start times are only checked on Windows, where the registry's procStart has been seen to match. */
export const systemProbe: ProcessProbe = {
  platform: process.platform,
  isAlive,
  startTimes: process.platform === 'win32' ? windowsStartTimes : undefined,
};

/** Two start times for the same process; Windows gives 100 ns units, and one second either way is the same start. */
function sameStart(a: string, b: string): boolean {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const d = BigInt(a) - BigInt(b);
    return (d < 0n ? -d : d) <= 10_000_000n;
  }
  return a === b;
}

/**
 * What earlier start-time checks found, so a process is not looked up on every refresh (on Windows a lookup is a
 * PowerShell spawn of about a second).
 */
export interface StartCheckCache {
  /** pid -> the procStart found to be that running process's own. */
  verified: Map<number, string>;
  /** pid -> when it was last found to be (ms since epoch); it is looked up again VERIFIED_RECHECK_MS later. */
  verifiedAt: Map<number, number>;
  /** pid -> a procStart found not to be (the pid was reused after a crash). Kept until the pid dies. */
  rejected: Map<number, string>;
  /** After a failed lookup, no new one is tried before this time (ms since epoch). */
  retryAt?: number;
}

export const newStartCheckCache = (): StartCheckCache => ({ verified: new Map(), verifiedAt: new Map(), rejected: new Map() });

/** How long a failed start-time lookup is not retried. Entries count as live meanwhile, as they do on failure. */
export const START_LOOKUP_BACKOFF_MS = 60_000;

/**
 * How long a verified pid is trusted before it is looked up again. Between two refreshes (10 s) the process can crash
 * and Windows hand its pid to another one, which `isAlive` cannot tell from the writer; this bounds how long such a
 * stale entry stays live.
 */
export const VERIFIED_RECHECK_MS = 5 * 60_000;

/**
 * The entries whose process is still the one that wrote them. A dead pid is dropped; so is a live pid whose start
 * time differs from the entry's (the pid was reused after a crash). `cache` remembers both answers until the pid dies,
 * looks a verified pid up again every VERIFIED_RECHECK_MS, and backs off after a failed lookup.
 */
export async function liveOnly(entries: LiveProcess[], probe: ProcessProbe, cache = newStartCheckCache(), now = Date.now()): Promise<LiveProcess[]> {
  const { verified, verifiedAt, rejected } = cache;
  const alive: LiveProcess[] = [];
  for (const e of entries) {
    // A registry folder shared with another system (a synced home folder, WSL) holds pids that mean nothing here.
    if (e.pidDomain && !e.pidDomain.startsWith(`${probe.platform}:`)) {
      continue;
    }
    if (probe.isAlive(e.pid)) {
      alive.push(e);
    }
  }
  // A pid that died, or whose file is gone, is forgotten: a later process may get it.
  const alivePids = new Set(alive.map((e) => e.pid));
  for (const m of [verified, verifiedAt, rejected]) {
    for (const pid of m.keys()) {
      if (!alivePids.has(pid)) {
        m.delete(pid);
      }
    }
  }
  // Verified, and recently enough that a crash and a reused pid since are unlikely.
  const fresh = (e: LiveProcess) => verified.get(e.pid) === e.procStart && now - (verifiedAt.get(e.pid) ?? -Infinity) < VERIFIED_RECHECK_MS;
  const known = (e: LiveProcess) => !e.procStart || fresh(e) || rejected.get(e.pid) === e.procStart;
  const unchecked = alive.filter((e) => !known(e));
  let times: Map<number, string> | undefined;
  if (unchecked.length && probe.startTimes && !(cache.retryAt !== undefined && now < cache.retryAt)) {
    times = await probe.startTimes([...new Set(unchecked.map((e) => e.pid))]).catch(() => undefined);
    cache.retryAt = times ? undefined : now + START_LOOKUP_BACKOFF_MS;
  }
  return alive.filter((e) => {
    if (!e.procStart || fresh(e)) {
      return true;
    }
    if (rejected.get(e.pid) === e.procStart) {
      return false;
    }
    if (!times) {
      // Not checked (no lookup on this system, it failed, or it is backing off): counted rather than hidden, as a
      // verified pid due for its re-check is until the lookup works.
      return true;
    }
    const actual = times.get(e.pid);
    if (actual === undefined) {
      // Not running by the time of the lookup, or its start time is not readable; asked again next time.
      return false;
    }
    if (sameStart(actual, e.procStart)) {
      verified.set(e.pid, e.procStart);
      verifiedAt.set(e.pid, now);
      return true;
    }
    // Verified before, perhaps, but the writer has since crashed and another process has its pid.
    verified.delete(e.pid);
    verifiedAt.delete(e.pid);
    rejected.set(e.pid, e.procStart);
    return false;
  });
}

// ---------- what a session still has running ----------

/** A background subagent or shell a session started and has not heard the end of. */
export interface RunningTask {
  kind: 'agent' | 'shell';
  /** The agent id, or the background task id. */
  id: string;
  /** A named agent's type; undefined for a built-in one-off agent. */
  name?: string;
  description?: string;
  /** A shell's command, as the call gave it; its Stop's confirm names it. */
  command?: string;
  /** When it was launched (ms since epoch). */
  since?: number;
  /** The agent has stopped but waits on background work of its own. */
  waiting?: boolean;
  /** When the main log was told it waits (ms since epoch). */
  waitingSince?: number;
  /**
   * A process that resumed the session said it "didn't finish before the previous session ended" (SA-306). That is
   * that process's view: the one that launched it may still be alive and running it, so whether it still runs depends
   * on the processes holding the session now (`tasksOf`, `unorphaned`).
   */
  orphaned?: boolean;
}

const AGENT_ID = /\bagentId: ([\w-]+)/;
const isAgentTool = (name: unknown) => name === 'Agent' || name === 'Task';
const isSendTool = (name: unknown) => name === 'SendMessage';
/** What a SendMessage result says when the agent was still running, and the agent's id. */
const QUEUED_FOR = /^Message queued for delivery to ([\w-]+)/;
/** An agent's message in the main queue: whom it is from. */
const MESSAGE_FROM = /^\s*<agent-message from="([^"]+)"/;
const isStopTool = (name: unknown) => name === 'TaskStop' || name === 'KillShell' || name === 'KillBash';
const time = (ts: unknown): number | undefined => {
  const t = typeof ts === 'string' ? Date.parse(ts) : NaN;
  return Number.isNaN(t) ? undefined : t;
};
const tag = (text: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim();

/**
 * The text of a record that may carry a task notification: a user message, a prompt queued mid-turn, or the queue's
 * `enqueue` of it. In a subagent's own log the notification follows a "[SYSTEM NOTIFICATION ...]" preamble, and the
 * record's origin says so. The `enqueue` is written the moment a task ends; a session that is idle then writes nothing
 * else of it until its next prompt (docs/dev/claude-stream-json.md section 1b), so it is the only word of a background
 * shell stopped while idle.
 */
function notificationText(r: any): string | undefined {
  let raw: unknown;
  if (r.type === 'user') {
    const c = r.message?.content;
    raw = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : undefined;
  } else if (r.type === 'attachment' && r.attachment?.type === 'queued_command') {
    raw = r.attachment.prompt;
  } else if (r.type === 'queue-operation' && r.operation === 'enqueue') {
    raw = r.content;
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  return /^\s*<task-notification>/.test(raw) || (r.origin?.kind === 'task-notification' && raw.includes('<task-notification>')) ? raw : undefined;
}

/**
 * Follows a log record by record and keeps the background subagents and shells it launched and has no word of ending
 * (see `runningTasks`), so a caller already reading the log for something else need not read it twice.
 */
export interface TaskTracker {
  add(record: any): void;
  tasks(): RunningTask[];
  /** How many launched tasks the log has seen end: by notification, hand-back, stop, or a rewind that cut its launch. */
  ended(): number;
  /**
   * The ids of the tasks still listed whose launch a conversation rewind to `target` would cut (SA-421): launched in
   * the turns from that prompt on, along its branch. `target` is a prompt's uuid, or for a prompt taken into a running
   * turn the `source_uuid` of its `queued_command` attachment, where such a rewind cuts. Empty when the log has neither.
   */
  launchedFrom(target: string): Set<string>;
  /**
   * The agents a conversation rewind ended (SA-439): Claude Code stopped them because the rewind cut their launch
   * (SA-421). One resumed since is taken out, whether or not it has ended again.
   */
  cutByRewind(): Set<string>;
  /**
   * When the log last said of an agent that it ended by itself: a `completed` notice, or the result of the call that
   * waited for it (SA-899). Not of one that waits on its own background work, nor of one resumed since. Older Claude
   * Code versions say it of one that waits too, so what the agent did after that time is of a later run.
   */
  completed(): Map<string, number | undefined>;
}

/** `sidechain`: the log is a subagent's own, whose records are all sidechain records; otherwise those are skipped. */
export function trackTasks(options: { sidechain?: boolean } = {}): TaskTracker {
  const calls = new Map<string, { name: unknown; input: any }>();
  type Tracked = RunningTask & { toolUseId?: string; waitingNote?: string; afterHandback?: boolean; resumedAt?: number; launchUuid?: string; pastRuns?: string[] };
  const tasks = new Map<string, Tracked>();
  /** The main thread's records by the one each follows on from (chainParent), for the subtree a rewind cuts. */
  const children = new Map<string, string[]>();
  const known = new Set<string>();
  /** A prompt taken into a running turn: its `queued_command` attachment's uuid, by the attachment's `source_uuid`. */
  const queuedAt = new Map<string, string>();
  /** The uuids under `root`, itself included. */
  const subtree = (root: string): Set<string> => {
    const out = new Set<string>();
    const stack = [root];
    while (stack.length) {
      const id = stack.pop()!;
      if (!out.has(id)) {
        out.add(id);
        stack.push(...(children.get(id) ?? []));
      }
    }
    return out;
  };
  /** The listed tasks launched in the subtree of `root`, of `kind` when given. */
  const launchedUnder = (root: string, kind?: RunningTask['kind']): Tracked[] => {
    const cut = subtree(root);
    return [...tasks.values()].filter((t) => (!kind || t.kind === kind) && t.launchUuid !== undefined && cut.has(t.launchUuid));
  };
  /**
   * The tasks that ended, kept so a resume, by the user or by SendMessage, can list one again, and whether a hand-back
   * ended it last. One listed again stays here too.
   */
  const gone = new Map<string, { task: Tracked; handedBack: boolean }>();
  /** The agents that ran in the foreground: never listed for that run, but SendMessage resumes one in the background. */
  const foreground = new Map<string, Tracked>();
  /** The agents' messages waiting in the main queue, by agent: the text, and when it was queued. */
  const queuedMessages = new Map<string, { text: string; at: number | undefined }[]>();
  /** When each task's latest notice or end was logged: a resume notice no later than that is a copy delivered late. */
  const lastWord = new Map<string, number>();
  /** The SendMessage calls whose resume has been taken in, and every call whose run a notice said ended. */
  const settledCalls = new Set<string>();
  let ended = 0;
  /** The agents a rewind ended (cutByRewind). */
  const cutAgents = new Set<string>();
  const completed = new Map<string, { at: number | undefined; note?: string }>();
  const heard = (id: string, at: number | undefined) => {
    if (at !== undefined && at > (lastWord.get(id) ?? -Infinity)) {
      lastWord.set(id, at);
    }
  };
  const end = (id: unknown, at: number | undefined, handedBack = false) => {
    const task = typeof id === 'string' ? tasks.get(id) : undefined;
    if (task) {
      tasks.delete(task.id);
      if (!gone.has(task.id)) {
        // A task resumed and ended again is still one launch that ended.
        ended++;
      }
      gone.set(task.id, { task, handedBack });
      heard(task.id, at);
    }
  };
  /**
   * "Agent "x" was resumed by the user" (from its transcript view; no `<status>`): it runs again, so it is listed from
   * the notice's time, whether it had ended or was still listed (waiting, or marked by a resuming process). One that
   * had handed back ends on its next notice, as it did before the resume (SA-307).
   *
   * `sent`: the main session's SendMessage resumed it instead (SA-581). That run's end notice carries the call's id,
   * `sent.toolUseId`, or none when the agent took a queued message in after it had finished; the ids of the runs
   * before it are kept, to tell their late notices apart. Such a run hands back again, so it can be waiting.
   *
   * The last run's end can be written just before that call's result and still have a later time, so the call's id, not
   * the time, says whether the resumed run has ended already. All that was logged or queued before the result is of the
   * runs before it, whatever its time.
   */
  const resume = (id: string, at: number | undefined, sent?: { toolUseId?: string }) => {
    const last = lastWord.get(id);
    if (sent?.toolUseId) {
      if (settledCalls.has(sent.toolUseId)) {
        return;
      }
      settledCalls.add(sent.toolUseId);
    } else if (at !== undefined && last !== undefined && at <= last) {
      return;
    }
    completed.delete(id);
    const listed = tasks.get(id);
    const before = gone.get(id);
    const task = listed ?? before?.task ?? (sent && foreground.get(id));
    if (!task) {
      return;
    }
    cutAgents.delete(id);
    const { waiting: _w, waitingSince: _s, waitingNote: _n, orphaned: _o, afterHandback: _h, resumedAt: _r, pastRuns, ...rest } = task;
    const again: Tracked = { ...rest, since: at ?? task.since };
    if (sent) {
      again.pastRuns = [...(pastRuns ?? []), ...(task.toolUseId ? [task.toolUseId] : [])];
      again.toolUseId = sent.toolUseId;
    } else if (listed ? listed.afterHandback : before?.handedBack || before?.task.afterHandback) {
      // The mark outlives the end that follows a resume, so a second resume of the same agent keeps it.
      again.afterHandback = true;
    }
    if (at !== undefined) {
      again.resumedAt = sent ? Math.max(at, last ?? at, ...(queuedMessages.get(id) ?? []).map((m) => m.at ?? at)) : at;
    }
    tasks.set(id, again);
    heard(id, at);
  };
  /** A notice logged no later than the task's resume was written before it, so it says nothing about the resumed run. */
  const predatesResume = (task: Tracked, at: number | undefined) =>
    task.resumedAt !== undefined && at !== undefined && at <= task.resumedAt;
  /**
   * When an agent's message was queued, for the record that delivers it. A delivery that starts a turn is logged with its
   * own time, which can be after a resume the message came before.
   */
  const queuedTime = (from: string, r: any): number | undefined => {
    const raw = r.type === 'attachment' ? r.attachment?.prompt : r.message?.content;
    const waiting = queuedMessages.get(from);
    const i = waiting && typeof raw === 'string' ? waiting.findIndex((m) => raw.includes(m.text)) : -1;
    return i < 0 ? time(r.timestamp) : waiting!.splice(i, 1)[0].at;
  };
  const add = (r: any) => {
    if (!r || typeof r !== 'object' || (r.isSidechain && !options.sidechain)) {
      return;
    }
    if (typeof r.uuid === 'string' && r.uuid && !known.has(r.uuid)) {
      known.add(r.uuid);
      const parent = chainParent(r);
      if (parent) {
        const list = children.get(parent);
        if (list) {
          list.push(r.uuid);
        } else {
          children.set(parent, [r.uuid]);
        }
      }
      const source = r.type === 'attachment' && r.attachment?.type === 'queued_command' ? str(r.attachment.source_uuid) : undefined;
      if (source && !queuedAt.has(source)) {
        queuedAt.set(source, r.uuid);
      }
    }
    if (r.type === 'last-prompt') {
      // A conversation rewind (SA-421): Claude Code stops the background agents launched in the turns it cut, and writes
      // nothing else of it in this log. Background shells launched there run on, as do tasks from the turns it kept.
      if (r.rewound === true && typeof r.cutUuid === 'string' && r.cutUuid) {
        for (const t of launchedUnder(r.cutUuid, 'agent')) {
          end(t.id, undefined);
          cutAgents.add(t.id);
        }
      }
      return;
    }
    const content = r.message?.content;
    if (r.type === 'assistant' && Array.isArray(content)) {
      for (const p of content) {
        if (p?.type === 'tool_use' && typeof p.id === 'string') {
          calls.set(p.id, { name: p.name, input: p.input && typeof p.input === 'object' ? p.input : {} });
        }
      }
      return;
    }
    if (r.type === 'queue-operation' && r.operation === 'enqueue' && typeof r.content === 'string') {
      const from = MESSAGE_FROM.exec(r.content)?.[1];
      if (from) {
        const waiting = queuedMessages.get(from) ?? [];
        waiting.push({ text: r.content.trim(), at: time(r.timestamp) });
        queuedMessages.set(from, waiting);
        return;
      }
    }
    const note = notificationText(r);
    if (note) {
      const id = tag(note, 'task-id');
      const toolUseId = tag(note, 'tool-use-id');
      const at = time(r.timestamp);
      const status = tag(note, 'status');
      // A notice with no status ends nothing. The one Claude Code writes is a resume from the agent's transcript view.
      if (status === undefined) {
        if (id && /\bwas resumed\b/i.test(tag(note, 'summary') ?? '')) {
          resume(id, at);
        }
        return;
      }
      // A process resuming the session says what the log has no end for "didn't finish before the previous session
      // ended": stopped, with no tool-use-id, and one task-id per task, several in one notice for a batch. The process
      // that launched them may still run them (SA-306), so they stay listed, marked.
      if (!toolUseId && status === 'stopped') {
        for (const m of note.matchAll(/<task-id>([\s\S]*?)<\/task-id>/g)) {
          const task = tasks.get(m[1].trim());
          if (task && !predatesResume(task, at)) {
            task.orphaned = true;
            heard(task.id, at);
          }
        }
        return;
      }
      const waits = /\bis waiting on\b/i.test(tag(note, 'summary') ?? '');
      if (toolUseId && !waits) {
        settledCalls.add(toolUseId);
      }
      const task = (id && tasks.get(id)) || [...tasks.values()].find((t) => toolUseId && t.toolUseId === toolUseId);
      // The id of the SendMessage call that resumed it: the resumed run's own word, whatever its time.
      const own = !!task?.pastRuns && !!toolUseId && task.toolUseId === toolUseId;
      if (task && !own && (predatesResume(task, at) || (toolUseId && task.pastRuns?.includes(toolUseId)))) {
        // A copy of a notice from before the resume, delivered after it (a waiting agent's "is waiting on" user record
        // or queued_command), or the last run's own notice, which can be written a second after SendMessage resumed the
        // agent: the resumed run has not said anything yet.
        return;
      }
      if (task) {
        // "Agent "x" is waiting on its own background work": it stopped, but what it started still runs. Not for one
        // resumed after its hand-back: it delivered its report, and before the resume the same notice did not list it.
        if (waits && !task.afterHandback) {
          // The same notice comes again when it is delivered (a queued_command or user record after its enqueue):
          // the agent has waited since the first. A notice with other text is a new wait, after it resumed.
          const again = task.waiting && task.waitingNote === note;
          task.waiting = true;
          if (!again) {
            task.waitingSince = time(r.timestamp);
          }
          task.waitingNote = note;
          heard(task.id, at);
        } else {
          end(task.id, at);
        }
      } else {
        const was = (id && gone.get(id)?.task) || [...gone.values()].find((g) => toolUseId && g.task.toolUseId === toolUseId)?.task;
        if (was) {
          heard(was.id, at);
        }
      }
      // The notice comes again when it is delivered, with that time; only its first is when the agent ended.
      if (id && status === 'completed' && !waits && (r.type === 'queue-operation' || completed.get(id)?.note !== note)) {
        completed.set(id, { at, note });
      }
      return;
    }
    if (r.type === 'attachment' || (r.type === 'user' && r.isMeta)) {
      const msg = parseAgentMessage(r);
      if (msg) {
        // A hand-back is the agent's last act, unless it was resumed after that.
        const at = queuedTime(msg.from, r);
        const task = tasks.get(msg.from);
        if (!task || !predatesResume(task, at)) {
          end(msg.from, at, true);
        }
      }
      return;
    }
    if (r.type !== 'user' || !Array.isArray(content)) {
      return;
    }
    const result = r.toolUseResult && typeof r.toolUseResult === 'object' ? r.toolUseResult : {};
    for (const p of content) {
      if (p?.type !== 'tool_result') {
        continue;
      }
      const call = typeof p.tool_use_id === 'string' ? calls.get(p.tool_use_id) : undefined;
      const text = typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? p.content.map((c: any) => c?.text ?? '').join('\n') : '';
      if (isAgentTool(call?.name)) {
        const background = result.isAsync === true || result.status === 'async_launched' || /^Async agent launched\b/.test(text);
        const id = str(result.agentId) ?? (background ? AGENT_ID.exec(text)?.[1] : undefined);
        if (id) {
          const type = str(call!.input.subagent_type);
          (background ? tasks : foreground).set(id, {
            kind: 'agent',
            id,
            name: type && type !== 'general-purpose' ? type : undefined,
            description: str(result.description) ?? str(call!.input.description),
            since: time(r.timestamp),
            toolUseId: p.tool_use_id,
            launchUuid: str(r.uuid),
          });
        }
        const ran = background || p.is_error ? undefined : id ?? AGENT_ID.exec(text)?.[1];
        if (ran) {
          completed.set(ran, { at: time(r.timestamp) });
        }
      } else if (isSendTool(call?.name)) {
        // The main session's message to an agent. To one that had ended, it resumes it. To one still running, it is
        // queued, which changes nothing; but when the log has that agent's end, it was resumed since with no word of it
        // here: a message queued as it finished was given to it then (SA-581).
        const resumed = str(result.resumedAgentId);
        const queued = QUEUED_FOR.exec(str(result.message) ?? '')?.[1];
        if (p.is_error || result.success === false) {
          continue;
        }
        if (resumed) {
          resume(resumed, time(r.timestamp), { toolUseId: p.tool_use_id });
        } else if (queued && !tasks.has(queued)) {
          resume(queued, time(r.timestamp), {});
        }
      } else if (str(result.backgroundTaskId)) {
        const id = result.backgroundTaskId as string;
        const full = str(call?.input.command);
        const command = full?.split(/\r?\n/)[0];
        tasks.set(id, {
          kind: 'shell',
          id,
          description: str(call?.input.description) ?? command,
          ...(full ? { command: full } : {}),
          since: time(r.timestamp),
          toolUseId: p.tool_use_id,
          launchUuid: str(r.uuid),
        });
      } else if (isStopTool(call?.name) && !p.is_error) {
        end(str(result.task_id) ?? str(result.shell_id) ?? str(call!.input.task_id) ?? str(call!.input.shell_id), time(r.timestamp));
      }
    }
  };
  return {
    add: (r) => {
      try {
        add(r);
      } catch {
        // A record of a shape this does not know is skipped.
      }
    },
    tasks: () => [...tasks.values()].map(({ toolUseId: _, waitingNote: _n, afterHandback: _h, resumedAt: _r, launchUuid: _l, pastRuns: _p, ...t }) => t),
    ended: () => ended,
    launchedFrom: (target) => {
      const root = known.has(target) ? target : queuedAt.get(target);
      return new Set(root ? launchedUnder(root).map((t) => t.id) : []);
    },
    cutByRewind: () => new Set(cutAgents),
    completed: () => new Map([...completed].map(([id, { at }]) => [id, at])),
  };
}

/** `TaskTracker.launchedFrom` over a whole log: the listed tasks a conversation rewind to `target` would cut (SA-421). */
export function tasksLaunchedFrom(log: string, target: string): Set<string> {
  const tracker = trackTasks();
  for (const r of records(log)) {
    tracker.add(r);
  }
  return tracker.launchedFrom(target);
}

/**
 * The background subagents and shells the main thread of a log launched and has no word of ending: no task
 * notification that they finished, failed or were stopped, no hand-back, no TaskStop. Whether they really still run
 * depends on the process that launched them being alive, which the log cannot say (see `tasksOf`). A subagent waiting
 * on its own background work stays listed until the main log hears from it again; `settleWaiting` asks its own log.
 */
export function runningTasks(log: string | Iterable<any>, options: { sidechain?: boolean } = {}): RunningTask[] {
  const tracker = trackTasks(options);
  for (const r of typeof log === 'string' ? records(log) : log) {
    tracker.add(r);
  }
  return tracker.tasks();
}

/** A tool call that is a subagent's last act; one after it does not mean it is working again. */
const isLastAct = (name: unknown) => name === 'SubagentHandback';

/** What a subagent's own log says for `waitingState`, whenever it began to wait. */
export interface WaitingFacts {
  /** When its last reply was written; none when the log has no reply, or its record no time. */
  lastAt?: number;
  /** Its last reply called a tool other than its last act: true, false, or undefined with no reply at all. */
  calledTool?: boolean;
  /** Background work it started was seen to end, and none is left running. */
  over: boolean;
}

export function waitingFacts(ownLog: string): WaitingFacts {
  const tracker = trackTasks({ sidechain: true });
  let last: any;
  for (const r of records(ownLog)) {
    tracker.add(r);
    if (r?.type === 'assistant' && Array.isArray(r.message?.content) && r.message.content.length) {
      last = r;
    }
  }
  return {
    lastAt: time(last?.timestamp),
    calledTool: last?.message.content.some((p: any) => p?.type === 'tool_use' && !isLastAct(p.name)),
    // Over only on evidence: a launch the log saw end. Background work of a kind not recognised here leaves no
    // launch to see end, so the subagent stays waiting; dropping one that still waits would hide the fork warning.
    over: !tracker.tasks().length && tracker.ended() > 0,
  };
}

/**
 * Where a subagent that stopped to wait on its own background work stands, from its own log
 * (`subagents/agent-<id>.jsonl`) or what was read of it: `working` when it has resumed since `since` and is mid-turn, `waiting` while
 * background work it started has no word of ending, or when no launch it started was seen to end at all, and `done`
 * when all of that has ended and it is not working: it will not resume, or is about to stop, and the main log hears
 * of it next.
 */
export function waitingState(ownLog: string | WaitingFacts, since: number | undefined): 'working' | 'waiting' | 'done' {
  const { lastAt, calledTool, over } = typeof ownLog === 'string' ? waitingFacts(ownLog) : ownLog;
  const resumed = since === undefined || (lastAt !== undefined && lastAt > since);
  if (resumed && calledTool) {
    return 'working';
  }
  return over ? 'done' : 'waiting';
}

/**
 * `tasks` with each subagent marked waiting checked against its own log (`ownLog(agentId)`, undefined when it cannot
 * be read, which leaves the task as it is): dropped once its background work has all ended, and no longer marked
 * waiting once it is working again.
 */
export function settleWaiting(tasks: RunningTask[], ownLog: (agentId: string) => WaitingFacts | undefined): RunningTask[] {
  const out: RunningTask[] = [];
  for (const t of tasks) {
    const log = t.kind === 'agent' && t.waiting ? ownLog(t.id) : undefined;
    if (log === undefined) {
      out.push(t);
      continue;
    }
    const state = waitingState(log, t.waitingSince);
    if (state === 'working') {
      const { waiting: _w, waitingSince: _s, ...running } = t;
      out.push(running);
    } else if (state === 'waiting') {
      out.push(t);
    }
  }
  return out;
}

const readWaitingFacts = (logFile: string): Promise<WaitingFacts | undefined> => fs.readFile(logFile, 'utf8').then(waitingFacts, () => undefined);

/**
 * `settleWaiting`, with the waiting subagents' own logs from `<sessionId>/subagents/` beside the session's log. `read`
 * gives one log's facts, undefined when it cannot be read (`SubagentLogs.waiting` keeps them until the log changes).
 */
export async function settleWaitingFromDisk(tasks: RunningTask[], sessionFile: string, sessionId: string, read = readWaitingFacts): Promise<RunningTask[]> {
  const waiting = tasks.filter((t) => t.kind === 'agent' && t.waiting && /^[\w-]+$/.test(t.id));
  if (!waiting.length) {
    return tasks;
  }
  const dir = path.join(path.dirname(sessionFile), sessionId, 'subagents');
  const facts = new Map(await Promise.all(waiting.map(async (t) => [t.id, await read(path.join(dir, `agent-${t.id}.jsonl`))] as const)));
  return settleWaiting(tasks, (id) => facts.get(id));
}

/** What a session's log says still runs in the background, waiting subagents checked against their own logs. */
export function readRunningTasks(log: string, sessionFile: string, sessionId: string): Promise<RunningTask[]> {
  return settleWaitingFromDisk(runningTasks(log), sessionFile, sessionId);
}

/**
 * What still runs for a live process: the unfinished tasks launched since it started. Background work dies with the
 * process that started it, so a task from before a restart (the session resumed since) is not running. A task a
 * resuming process called unfinished (`orphaned`) runs only while one of `holders` (every live process with the session
 * open; `proc` alone by default) was up before its launch (SA-306).
 */
export function tasksOf(tasks: RunningTask[], proc: LiveProcess, holders: readonly LiveProcess[] = [proc]): RunningTask[] {
  const start = proc.startedAt;
  return tasks.filter((t) =>
    t.orphaned ? launchedUnder(t, holders) : start === undefined || t.since === undefined || t.since >= start - 2000,
  );
}

/**
 * Whether a process holding the session now (`holders`, every live process with it open, this extension's chats
 * included) was already up when the task was launched, so may be the one that launched it and runs it still. No slack
 * here, unlike `tasksOf`'s: the process that wrote the "didn't finish" notice started seconds after the launch, and
 * must not count. With no start time known, it does not count either: the notice wins.
 */
function launchedUnder(t: RunningTask, holders: readonly LiveProcess[]): boolean {
  const since = t.since;
  return since !== undefined && holders.some((p) => p.startedAt !== undefined && since >= p.startedAt);
}

/**
 * `tasks` less those a resuming process said did not finish (`orphaned`) that no process in `holders` can be running;
 * the rest as they are. For a caller that asks whether the log still lists a task rather than what a process runs.
 */
export function unorphaned(tasks: RunningTask[], holders: readonly LiveProcess[]): RunningTask[] {
  return tasks.filter((t) => !t.orphaned || launchedUnder(t, holders));
}

/**
 * Who has a session open, as this window sees it: the one choice of process and holders that the transcript's Live
 * notice and its Agents row both draw from (SA-308), so that they cannot check a task against different processes.
 */
export interface SessionLive {
  /** The other Claude Code processes with the session open, not this extension's chats. */
  elsewhere: LiveProcess[];
  /** This extension's chat with the session, when no other process has it open. */
  own?: LiveProcess;
  /** Every live process with the session open, this extension's chats included: what an orphaned task is checked against. */
  holders: LiveProcess[];
}

/** The session's SessionLive among the live processes `procs`, `chatPids` being this extension's chats. */
export function sessionLive(procs: readonly LiveProcess[], sessionId: string, chatPids: readonly number[]): SessionLive {
  const holders = procs.filter((p) => p.sessionId === sessionId);
  const elsewhere = holders.filter((p) => !chatPids.includes(p.pid));
  const own = elsewhere.length ? undefined : holders.find((p) => chatPids.includes(p.pid));
  return { elsewhere, own, holders };
}

/** The process whose notice the session shows: the first other process, or else this extension's chat. */
export function liveProc(live: SessionLive): LiveProcess | undefined {
  return live.elsewhere[0] ?? live.own;
}

/**
 * The tasks of the session's log (`tasks`) that run now, as the Live notice and the Agents row both count them: those of
 * the notice's process (tasksOf), each orphaned one checked against every holder; with no process, those not orphaned.
 */
export function liveTasks(live: SessionLive, tasks: RunningTask[]): RunningTask[] {
  const proc = liveProc(live);
  return proc ? tasksOf(tasks, proc, live.holders) : unorphaned(tasks, live.holders);
}

// ---------- words ----------

/** Where the process runs, as in "Live in a terminal". */
export function whereLive(p: LiveProcess): string {
  if (p.kind === 'bg') {
    return 'in the background (claude --bg)';
  }
  if (/vscode/i.test(p.entrypoint ?? '')) {
    return 'in the Claude Code chat';
  }
  if (/^sdk/i.test(p.entrypoint ?? '')) {
    return 'in another Claude Code process';
  }
  return 'in a terminal';
}

/** "working" while a turn runs, "idle" at the prompt, or whatever else the registry says. */
export function liveState(p: LiveProcess): string | undefined {
  return p.status === 'busy' ? 'working' : p.status;
}

/** "Live in a terminal · idle". */
export function liveLabel(p: LiveProcess): string {
  const state = liveState(p);
  return `Live ${whereLive(p)}${state ? ` · ${state}` : ''}`;
}

/** One task, as in `reviewer: "Review PR 77"` or `background shell "npm test"`. */
export function taskLabel(t: RunningTask): string {
  const what = t.kind === 'shell' ? 'background shell' : t.name ?? 'subagent';
  return t.description ? `${what} "${t.description}"` : what;
}

/** "1 subagent and 2 background shells", or undefined when nothing runs. */
export function countTasks(tasks: RunningTask[]): string | undefined {
  const agents = tasks.filter((t) => t.kind === 'agent').length;
  const shells = tasks.length - agents;
  const parts = [
    agents ? `${agents} subagent${agents === 1 ? '' : 's'}` : '',
    shells ? `${shells} background shell${shells === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' and ') : undefined;
}

/**
 * Why acting on the session now is a bad idea, naming what runs: `"T" is live in a terminal (idle), with 1 subagent
 * still running: reviewer "Review PR 77".` followed by `doing` (what the action would do) and the fork warning.
 */
export function liveWarning(title: string, p: LiveProcess, tasks: RunningTask[], doing: string): string {
  const state = liveState(p);
  const count = countTasks(tasks);
  const shown = tasks.slice(0, 3).map(taskLabel);
  const more = tasks.length > shown.length ? `, and ${tasks.length - shown.length} more` : '';
  const running = count ? `, with ${count} still running: ${shown.join(', ')}${more}` : '';
  const idleNote = count && p.status !== 'busy' ? ' It is idle at its prompt, but the work it started is not done.' : '';
  return (
    `"${title}" is live ${whereLive(p)}${state ? ` (${state})` : ''}${running}.${idleNote} ` +
    `${doing} would put a second Claude Code process on this session, and the two fork its log. Let it finish there, or close it there first.`
  );
}

/**
 * How long something has run, as Claude Code's agent list says it: "42s", "9m 59s", "1h 2m", "2d 3h". The page's
 * script (`elapsed` in media/transcript.js) says it the same way as it ticks.
 */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return `${m}m ${s % 60}s`;
  }
  const h = Math.floor(m / 60);
  if (h < 24) {
    return `${h}h ${m % 60}m`;
  }
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** What a running subagent's own log says now (subagentProgress.ts), for its row in the notice. */
export interface LiveTaskProgress {
  /** Its current step ("Read src/usage.ts", "Bash: npm test"). */
  step?: string;
  /** Its latest request's prompt plus output tokens: the figure Claude Code's agent list shows as "↓ N tokens". */
  tokens?: number;
  /** The model its latest request ran on, and that request's effort, when its log records them. */
  model?: string;
  effort?: string;
  /** Other model and effort pairs earlier requests in the run used, oldest first. */
  earlier?: ModelEffort[];
  /**
   * It can be stopped from here (`can`), or a stop is on its way (`stopping`): a Stop before Open run (SA-280), or at the
   * end of a background shell's row, the only thing a shell's entry here says (SA-294).
   */
  stop?: 'can' | 'stopping';
  /** How its Stop names it ('reviewer "Check the diff"'). */
  name?: string;
}

const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** A token count as Claude Code's agent list writes it: "900", "27.4k", "160.7k", "1.2m", "3k". */
export function agentTokens(n: number): string {
  return n < 1000 ? String(Math.round(n)) : COMPACT.format(n).toLowerCase().replace('.0', '');
}

const TOKENS_TITLE = "Tokens in this run's latest request, prompt and output, as Claude Code's agent list counts them";

/**
 * One running task as one line: icon, name, what it does now, its model and effort, how long it has run, its tokens,
 * and Open run for a subagent. The name and the step are cut with "…" to fit, the whole of each on hover.
 */
function taskRow(t: RunningTask, progress: LiveTaskProgress | undefined, now: number): string {
  const icon = `<i class="codicon codicon-${t.kind === 'shell' ? 'terminal' : 'hubot'}"></i>`;
  const label = taskLabel(t);
  // What a running subagent is doing now, from its own log; one that stopped to wait says so instead.
  const doing = t.waiting ? 'waiting on its own background work' : t.kind === 'agent' ? progress?.step : undefined;
  // The name's tooltip carries the step too: in a narrow editor the step is hidden (media/transcript.css).
  const name = `<span class="live-name" title="${escapeHtml(doing ? `${label}\n${doing}` : label)}">${escapeHtml(label)}</span>`;
  const step = doing ? `<span class="live-step" title="${escapeHtml(doing)}">· ${escapeHtml(doing)}</span>` : '<span class="live-step"></span>';
  // The model and effort its latest request ran at, as a chip before the elapsed time. It keeps its width: in a narrow
  // editor the step and then the name give way to it (media/transcript.css).
  const model = t.kind === 'agent' ? modelEffortHtml(progress, escapeHtml, 'live-model') : '';
  const meta: string[] = [];
  if (t.since !== undefined) {
    // The page's script ticks it from data-since (media/transcript.js).
    meta.push(
      `<time class="live-elapsed" data-since="${t.since}" datetime="${new Date(t.since).toISOString()}" title="Started ${escapeHtml(formatDateTime(t.since))}">${elapsed(now - t.since)}</time>`,
    );
  }
  const tokens = t.kind === 'agent' ? progress?.tokens : undefined;
  if (tokens) {
    meta.push(`<span class="live-tokens" title="${escapeHtml(TOKENS_TITLE)}: ${tokens.toLocaleString('en-US')}">↓ ${agentTokens(tokens)}</span>`);
  }
  const metaHtml = meta.length ? `<span class="live-meta">${meta.join(' · ')}</span>` : '';
  // A subagent's run opens as the block that started it does (openSubagent); a background shell has no run.
  const open =
    t.kind === 'agent'
      ? `<button class="subagent-open live-open" data-cmd="openSubagent" data-arg="${escapeHtml(t.id)}" title="Open this run's full log: its tool calls and messages"><i class="codicon codicon-go-to-file"></i>Open run</button>`
      : '';
  // Its Stop, after the model chip and before Open run, when the chat in this window can stop it (SA-280); a shell's at
  // the row's end (SA-294).
  const stopping = progress?.stop === 'stopping';
  const stop = !progress?.stop
    ? ''
    : t.kind === 'agent'
      ? stopButtonHtml(t.id, progress.name ?? label, 'notice', stopping)
      : shellStopButtonHtml(t.id, label, stopping);
  return `<li class="live-task">${icon}${name}${step}${model}${metaHtml}${stop}${open}</li>`;
}

/**
 * The transcript's notice above the message box. With `live.elsewhere`, the session is live in another Claude Code
 * process: where, idle or working, and the subagents and shells it still runs. Without, `live.own` is the tab's own
 * chat process and only what it still runs is listed. The tasks are those the Agents row counts (liveTasks, SA-308).
 * `progress` gives a running subagent's current step and tokens, by agent id; `now` is the clock the elapsed times
 * start from. Empty when neither has anything to say.
 *
 * `outInTerminal`: the session went to a terminal from its tab (Continue in terminal, SA-218), and the tab's own notice
 * says so. Then a lone terminal process gets no head line of its own, only what it still runs, so the tab does not say
 * twice where the session is.
 */
export function renderLiveNotice(
  live: SessionLive,
  tasks: RunningTask[],
  progress?: ReadonlyMap<string, LiveTaskProgress>,
  now = Date.now(),
  outInTerminal = false,
): string {
  const { elsewhere } = live;
  const proc = liveProc(live);
  if (!proc) {
    return '';
  }
  const running = liveTasks(live, tasks);
  if (!elsewhere.length && !running.length) {
    return '';
  }
  const quiet = outInTerminal && elsewhere.length === 1 && whereLive(elsewhere[0]) === 'in a terminal';
  if (quiet && !running.length) {
    return '';
  }
  // Only this window's own chat can stop what it runs: the notice for another process never offers a Stop.
  const progressOf = (t: RunningTask): LiveTaskProgress | undefined => {
    const p = progress?.get(t.id);
    return p?.stop && elsewhere.length ? { ...p, stop: undefined } : p;
  };
  const items = running.map((t) => taskRow(t, progressOf(t), now)).join('');
  const others = elsewhere.length - 1;
  const more = others > 0 ? ` <span class="since">(and ${others} more process${others > 1 ? 'es' : ''})</span>` : '';
  const head = quiet
    ? '<div class="live-head"><i class="codicon codicon-broadcast"></i><strong>Still running in the terminal</strong></div>'
    : elsewhere.length
    ? `<div class="live-head${proc.status === 'busy' ? ' busy' : ''}"><i class="codicon codicon-broadcast"></i><strong>${escapeHtml(liveLabel(proc))}</strong>${more}</div>` +
      `<p>Another Claude Code process has this session open${running.length ? ', and these are still running in it' : ''}. ` +
      'Resume, Open in chat, Chat here and Send ask before adding a second one, which would fork its log.</p>'
    : '<div class="live-head"><i class="codicon codicon-broadcast"></i><strong>Still running in this chat</strong></div>';
  return `${head}${items ? `<ul class="live-tasks">${items}</ul>` : ''}`;
}

// ---------- the service ----------

/** The live processes, kept up to date by `refresh`; the extension calls it on a timer and when the folder changes. */
export class LiveSessions {
  private procs: LiveProcess[] = [];
  private shown = '';
  private readonly checked = newStartCheckCache();
  private readonly listeners = new Set<() => void>();
  private running?: Promise<void>;
  private again = false;
  private known = false;

  constructor(
    private readonly dir: () => string,
    private readonly probe: ProcessProbe = systemProbe,
  ) {}

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Re-reads the registry. Calls made while one runs share the next read, so the result is never older than the call. */
  refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        const procs = await liveOnly(await readRegistry(this.dir()), this.probe, this.checked).then(
          (found) => ((this.known = true), found),
          () => this.procs,
        );
        const key = JSON.stringify(procs.map((p) => [p.pid, p.sessionId, p.status, p.kind, p.entrypoint, p.startedAt]).sort());
        this.procs = procs;
        if (key !== this.shown) {
          this.shown = key;
          for (const l of this.listeners) {
            try {
              l();
            } catch {
              // One listener's failure is not the others'.
            }
          }
        }
      } while (this.again);
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** The registry was read at least once. Until then an empty list doesn't mean that nothing runs (SA-899). */
  get read(): boolean {
    return this.known;
  }

  /** The live processes that have the session open, other than those with a pid in `own` (this extension's chats). */
  forSession(sessionId: string, own: readonly number[] = []): LiveProcess[] {
    return this.procs.filter((p) => p.sessionId === sessionId && !own.includes(p.pid));
  }

  /** The live process among `own` that has the session open (this extension's chat), if any. */
  ownFor(sessionId: string, own: readonly number[]): LiveProcess | undefined {
    return this.procs.find((p) => p.sessionId === sessionId && own.includes(p.pid));
  }

  /** Who has the session open (sessionLive), `chatPids` being this extension's chats. */
  sessionLive(sessionId: string, chatPids: readonly number[]): SessionLive {
    return sessionLive(this.procs, sessionId, chatPids);
  }
}
