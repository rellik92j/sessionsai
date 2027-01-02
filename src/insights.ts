// What a session did, gathered from its transcript for the transcript's side panel: files changed and read, commits,
// pull requests, the todo list, skills and slash commands, subagents, web lookups, tool use and each prompt's cost.
// No VS Code imports here so it can be unit-tested with plain Node.

import { SubagentRun, TranscriptEntry, TranscriptPart, TurnStats } from './sessionParser';
import { Commit, PR_URL, changedFilesOf, commitsOf, fileAccess, fileKey, isCommitCommand, isHistoryCommand, isPrCreateCommand, isShellTool, mcpServerOf, projectFileOf, readFileOf, skillCallLoaded } from './tools';

export { commitSubject, type Commit } from './tools';

type ToolPart = Extract<TranscriptPart, { kind: 'tool_use' }>;

export interface FileTouch {
  path: string;
  /** Times a tool changed it (edits and writes) or read it. */
  count: number;
  /** A tool created or overwrote it whole, rather than editing part of it. */
  written?: boolean;
  /**
   * The replaced and replacement text of each edit, in order (truncated like the transcript's diffs). `userModified`:
   * the user changed Claude's proposal before allowing it, and this is what ran.
   */
  edits?: { before: string; after: string; userModified?: true }[];
  /**
   * The log has the file as it was before the session's first change of it (`originalFile`, or the session created
   * it), so the session's whole change of it can be shown as a diff (SA-169).
   */
  beforeLogged?: true;
}

/** A file the session's subagents changed. */
export interface SubagentFile {
  /** The file in the project, for one changed in a worktree of it (`projectFileOf`); otherwise as logged. */
  path: string;
  /** Its paths as logged, the last run's first: one for each worktree it was changed in. */
  logged: string[];
}

/** What the session's subagents changed and committed, each file and commit once (`subagentWork`). */
export interface SubagentWork {
  files: SubagentFile[];
  commits: Commit[];
  /** As SessionInsights' own. */
  unresolvedCommits: string[];
}

/** `blocked` comes only from Copilot CLI's to-do database (SA-389); Claude Code's tools have no such state. */
export type TodoStatus = 'pending' | 'active' | 'done' | 'blocked';

export interface Todo {
  text: string;
  status: TodoStatus;
  /**
   * The tool_use id of the TaskCreate call that made it (TodoWrite and the other lists have none). It is there before
   * the call's result gives the task its number, is never guessed, and outlives a rename.
   */
  createId?: string;
}

export interface SessionInsights {
  changed: FileTouch[];
  read: FileTouch[];
  commits: Commit[];
  /** Subjects of commits made quietly (`git commit -q`), whose hashes the log doesn't show. */
  unresolvedCommits: string[];
  /** What its subagents changed and committed, by their own logs; the lists above are the main thread's alone. */
  bySubagents?: SubagentWork;
  /** Pull request URLs: those the log records (collectInsights' `logged`), then any other that `gh pr create` printed. */
  pullRequests: string[];
  /** The todo list as the session last left it. */
  todos: Todo[];
  /**
   * Skills loaded successfully with the Skill tool (a call with an error result, or none yet, is left out) or typed by
   * the user as /name (Claude Code and Copilot CLI), with how often.
   */
  skills: { name: string; count: number }[];
  /** Slash commands typed as prompts ("/model", "/start-change …"), by name. */
  commands: { name: string; count: number }[];
  /**
   * Agent calls; `callId` is the call's tool_use id, which it has from the start and keeps wherever a forked log
   * places the call; `agentId` when the run's log was read, so its full run can be opened. `background` when it was
   * launched in the background, `pending` when it ran in the foreground and its call has no result yet. Of a background
   * launch also what its card goes by (TranscriptEntry.subagent): `replied` when it has a text, `unfinished`, `stopped`.
   */
  subagents: { type: string; description: string; callId?: string; agentId?: string; background?: true; pending?: true; replied?: true; unfinished?: true; stopped?: true }[];
  web: { kind: 'fetch' | 'search'; text: string }[];
  /** MCP servers whose tools were called, with call counts. */
  mcpServers: { name: string; count: number }[];
  tools: { name: string; count: number; failed: number }[];
  /** The user's prompts in order, for jumping around the transcript; `index` is the entry's position. */
  prompts: { index: number; text: string; turn?: TurnStats }[];
  failedTools: number;
}

function bump<T extends { count: number }>(map: Map<string, T>, key: string, make: () => T): T {
  let v = map.get(key);
  if (!v) {
    v = make();
    map.set(key, v);
  }
  v.count++;
  return v;
}

const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;

function todoStatus(value: unknown): TodoStatus {
  const s = String(value ?? '').toLowerCase().replace(/[\s_-]/g, '');
  return s === 'completed' || s === 'done' || s === 'x' ? 'done' : s === 'inprogress' || s === 'active' ? 'active' : s === 'blocked' ? 'blocked' : 'pending';
}

function parseJsonArray(text: string | undefined): any[] | undefined {
  if (!text) {
    return undefined;
  }
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keeps the todo list current through the tools that write one: Claude Code's TodoWrite (the whole list each time) and
 * TaskCreate/TaskUpdate (one task at a time), Copilot CLI's update_todo (a markdown checklist) and VS Code Chat's
 * todo list tool. Chat here carries one on from the log through the calls still streaming in (chatView's liveTodos).
 */
export class TodoTracker {
  private list: Todo[] = [];
  private readonly tasks = new Map<string, Todo>();
  private nextTask = 1;
  /** The tool_use ids of the calls added, so a call the log has already given is not added again. */
  private readonly applied = new Set<string>();

  /** One that starts from a whole list read elsewhere (Copilot CLI's to-do database, SA-389). */
  static fromList(todos: readonly Todo[]): TodoTracker {
    const t = new TodoTracker();
    t.list = todos.map((x) => ({ ...x }));
    return t;
  }

  /** A copy to carry on from, leaving this one as it is. */
  clone(): TodoTracker {
    const copy = new TodoTracker();
    for (const id of this.applied) {
      copy.applied.add(id);
    }
    const items = new Map(this.list.map((t) => [t, { ...t }]));
    copy.list = [...items.values()];
    for (const [id, t] of this.tasks) {
      const item = items.get(t);
      if (item) {
        copy.tasks.set(id, item);
      }
    }
    copy.nextTask = this.nextTask;
    return copy;
  }

  /** A call with this tool_use id was added already. */
  has(toolUseId: string): boolean {
    return this.applied.has(toolUseId);
  }

  add(t: ToolPart): void {
    if (t.id) {
      this.applied.add(t.id);
    }
    const name = t.name.toLowerCase();
    const args = t.args ?? {};
    if (name === 'todowrite') {
      const todos = parseJsonArray(args.todos);
      if (todos) {
        this.tasks.clear();
        this.list = todos.filter((x) => x && typeof x.content === 'string').map((x) => ({ text: x.content, status: todoStatus(x.status) }));
      }
    } else if (name === 'taskcreate' && args.subject) {
      const id = /#(\d+)/.exec(t.result?.text ?? '')?.[1] ?? String(this.nextTask);
      this.nextTask = Math.max(this.nextTask, Number(id) + 1);
      const todo: Todo = { text: args.subject, status: 'pending', ...(t.id ? { createId: t.id } : {}) };
      this.tasks.set(id, todo);
      this.list.push(todo);
    } else if (name === 'taskupdate' && args.taskId) {
      const todo = this.tasks.get(args.taskId);
      if (todo) {
        if (args.status === 'deleted') {
          this.list = this.list.filter((x) => x !== todo);
          this.tasks.delete(args.taskId);
        } else {
          todo.status = args.status ? todoStatus(args.status) : todo.status;
          todo.text = args.subject || todo.text;
        }
      }
    } else if (name === 'update_todo' && args.todos) {
      const items = [...args.todos.matchAll(/^\s*[-*]\s*\[([ xX~-])\]\s*(.+)$/gm)];
      if (items.length) {
        this.list = items.map((m) => ({ text: m[2].trim(), status: m[1].toLowerCase() === 'x' ? 'done' : m[1] === ' ' ? 'pending' : 'active' }));
      }
    } else if (/todo/.test(name)) {
      const todos = parseJsonArray(args.todoList);
      if (todos) {
        this.list = todos.filter((x) => x && typeof x.title === 'string').map((x) => ({ text: x.title, status: todoStatus(x.status) }));
      }
    }
  }

  get todos(): Todo[] {
    return this.list.map((t) => ({ ...t }));
  }
}

/** The todo list as the log leaves it, to carry on from: the same calls collectInsights reads (not the failed ones). */
export function todoTracker(entries: readonly TranscriptEntry[]): TodoTracker {
  const todos = new TodoTracker();
  for (const e of entries) {
    if (e.role === 'user') {
      continue;
    }
    for (const p of e.parts) {
      if (p.kind === 'tool_use' && !p.result?.isError) {
        todos.add(p);
      }
    }
  }
  return todos;
}

/** `logged`: the pull requests the log records apart from its transcript (parseTranscriptAndTasks), subagents' included. */
export function collectInsights(entries: TranscriptEntry[], logged: Iterable<string> = []): SessionInsights {
  const changed = new Map<string, FileTouch>();
  const read = new Map<string, FileTouch>();
  const commits = new Map<string, Commit>();
  const pullRequests = new Set<string>(logged);
  const unresolved = new Set<string>();
  const skills = new Map<string, { name: string; count: number }>();
  const commands = new Map<string, { name: string; count: number }>();
  const mcp = new Map<string, { name: string; count: number }>();
  const tools = new Map<string, { name: string; count: number; failed: number }>();
  const todos = new TodoTracker();
  const subagents: SessionInsights['subagents'] = [];
  const web: SessionInsights['web'] = [];
  const prompts: SessionInsights['prompts'] = [];
  let failedTools = 0;
  // Runs whose log was read, by the Agent call that started them.
  const runs = new Map<string, string>();
  // Agent calls that launched their run in the background.
  const background = new Map<string, TranscriptEntry>();
  for (const e of entries) {
    if (e.subagent?.toolUseId && e.subagent.agentId) {
      runs.set(e.subagent.toolUseId, e.subagent.agentId);
    }
    if (e.subagent?.toolUseId && e.subagent.background) {
      background.set(e.subagent.toolUseId, e);
    }
  }

  entries.forEach((e, index) => {
    if (e.role === 'user') {
      const text = e.parts.map((p) => (p.kind === 'text' ? p.text : '')).join(' ').trim();
      const cmd = /^\/([\w:.-]+)/.exec(text);
      if (cmd) {
        bump(commands, cmd[1], () => ({ name: `/${cmd[1]}`, count: 0 }));
      }
      // A skill the user typed as /name counts as a skill too, as well as a command.
      const typed = e.typedSkill;
      if (typed) {
        bump(skills, typed, () => ({ name: typed, count: 0 }));
      }
      if (text) {
        prompts.push({ index, text, turn: e.turn });
      }
      return;
    }
    for (const p of e.parts) {
      if (p.kind !== 'tool_use') {
        continue;
      }
      const name = p.name.toLowerCase();
      const failed = !!p.result?.isError;
      const tool = bump(tools, p.name, () => ({ name: p.name, count: 0, failed: 0 }));
      // A call a hook refused did not run (so it is left out below as a failed one is), but it did not fail either.
      if (failed && !p.result?.declined) {
        tool.failed++;
        failedTools++;
      }
      const mcpServer = mcpServerOf(p);
      if (mcpServer) {
        const { server, kind } = mcpServer;
        const label = kind === 'prefix' ? server.replace(/^claude_ai_|^plugin_/, '').replace(/_/g, ' ') : server;
        bump(mcp, label, () => ({ name: label, count: 0 }));
      }
      if (!failed) {
        todos.add(p);
      }

      const access = fileAccess(p.name, p.args);
      for (const file of changedFilesOf(p)) {
        const touch = bump<FileTouch>(changed, file, () => ({ path: file, count: 0 }));
        if (access === 'write') {
          touch.written = true;
        }
        if (touch.count === 1 && p.fileBefore) {
          touch.beforeLogged = true;
        }
        if (p.diff) {
          (touch.edits ??= []).push(p.userModified ? { ...p.diff, userModified: true } : p.diff);
        }
      }
      const seen = readFileOf(p);
      if (seen) {
        bump<FileTouch>(read, seen, () => ({ path: seen, count: 0 }));
      }

      if (name === 'skill') {
        // Only a load that came back without an error counts: not an unknown skill, a refused call or one still running.
        // A Copilot CLI plugin skill is listed as `<plugin>:<skill>`, the name the `skill:` filter uses.
        if (skillCallLoaded(p)) {
          const skill = p.skillName ?? p.args!.skill;
          bump(skills, skill, () => ({ name: skill, count: 0 }));
        }
      } else if ((name === 'agent' || name === 'task') && (p.args?.description || p.args?.subagent_type || p.args?.agent_type)) {
        const agentId = p.id ? runs.get(p.id) : undefined;
        const launch = p.id ? background.get(p.id) : undefined;
        const bg = !!launch || /^Async agent launched\b/.test(p.result?.text ?? '');
        subagents.push({
          // Claude Code's Agent call names the agent `subagent_type`, Copilot CLI's `task` call `agent_type` (SA-343).
          type: p.args?.subagent_type || p.args?.agent_type || 'general-purpose',
          description: p.args?.description ?? '',
          ...(p.id ? { callId: p.id } : {}),
          ...(agentId ? { agentId } : {}),
          ...(bg ? { background: true as const } : !p.result ? { pending: true as const } : {}),
          ...(launch?.parts.length ? { replied: true as const } : {}),
          ...(launch?.subagent?.unfinished ? { unfinished: true as const } : {}),
          ...(launch?.subagent?.stopped ? { stopped: true as const } : {}),
        });
      } else if ((name === 'webfetch' || name === 'web_fetch' || name === 'fetch') && p.args?.url) {
        web.push({ kind: 'fetch', text: p.args.url });
      } else if (name === 'websearch' && p.args?.query) {
        web.push({ kind: 'search', text: p.args.query });
      } else if (isShellTool(name) && p.result && !failed) {
        const command = p.args?.command ?? '';
        if (isCommitCommand(command)) {
          const made = commitsOf(command, p.result.text);
          made.commits.forEach((c) => commits.set(c.hash, c));
          if (made.quiet) {
            unresolved.add(made.quiet);
          }
        }
        if (isPrCreateCommand(command)) {
          for (const url of p.result.text.match(PR_URL) ?? []) {
            pullRequests.add(url);
          }
        }
      }
    }
  });

  // A file read and then changed is listed once, under changed.
  const changedKeys = new Set([...changed.keys()].map(fileKey));
  for (const file of [...read.keys()]) {
    if (changedKeys.has(fileKey(file))) {
      read.delete(file);
    }
  }
  return {
    changed: [...changed.values()],
    read: [...read.values()].sort(byCount),
    commits: [...commits.values()],
    unresolvedCommits: [...unresolved].filter((subj) => ![...commits.values()].some((c) => c.subject === subj)),
    pullRequests: [...pullRequests],
    todos: todos.todos,
    skills: [...skills.values()].sort(byCount),
    commands: [...commands.values()].sort(byCount),
    subagents,
    web,
    mcpServers: [...mcp.values()].sort(byCount),
    tools: [...tools.values()].sort(byCount),
    prompts,
    failedTools,
  };
}

/**
 * What a session's subagents changed and committed, from their runs in any order. `entries` is the session's
 * transcript: a run started in a turn a rewind took out of it is left out with that turn, as the main thread's own
 * files are, and so are the runs that one started. Undefined when there is nothing.
 */
export function subagentWork(runs: readonly SubagentRun[], entries: readonly TranscriptEntry[], sessionId: string): SubagentWork | undefined {
  const calls = new Set<string>();
  for (const e of entries) {
    for (const p of e.parts) {
      if (p.kind === 'tool_use' && p.id) {
        calls.add(p.id);
      }
    }
  }
  const byId = new Map(runs.map((r) => [r.agentId, r]));
  const shown = (run: SubagentRun, below: readonly SubagentRun[] = []): boolean => {
    const parent = run.parent ? byId.get(run.parent) : undefined;
    if (parent && !below.includes(parent)) {
      return shown(parent, [...below, run]);
    }
    return !!run.parent || !run.toolUseId || calls.has(run.toolUseId);
  };
  const files = new Map<string, SubagentFile>();
  const commits = new Map<string, Commit>();
  const quiet = new Set<string>();
  // By when each last wrote. A log that does not say goes first.
  const inOrder = [...runs].sort((a, b) => (Date.parse(a.timestamp ?? '') || 0) - (Date.parse(b.timestamp ?? '') || 0));
  for (const run of inOrder) {
    // A log whose records name another session is not this one's (addSubagentLog).
    if (!run.work || (run.sessionId && run.sessionId !== sessionId) || !shown(run)) {
      continue;
    }
    for (const logged of run.work.changed) {
      const path = projectFileOf(logged);
      const key = fileKey(path);
      const file = files.get(key);
      if (file) {
        file.logged = [logged, ...file.logged.filter((l) => fileKey(l) !== fileKey(logged))];
      } else {
        files.set(key, { path, logged: [logged] });
      }
    }
    run.work.made.forEach((c) => commits.set(c.hash, c));
    run.work.quiet.forEach((subject) => quiet.add(subject));
  }
  if (!files.size && !commits.size && !quiet.size) {
    return undefined;
  }
  const subjects = new Set([...commits.values()].map((c) => c.subject));
  return { files: [...files.values()], commits: [...commits.values()], unresolvedCommits: [...quiet].filter((s) => !subjects.has(s)) };
}

/**
 * Changes when the session or one of its subagents has run a git command that can have made, replaced or dropped a
 * commit: how many have a result, and the main thread's last one (a rewind can take one out as another comes).
 */
export function historyMark(entries: readonly TranscriptEntry[], runs: readonly SubagentRun[]): string {
  let count = runs.reduce((n, run) => n + (run.work?.historyCommands ?? 0), 0);
  let last = '';
  for (const e of entries) {
    for (const p of e.parts) {
      if (p.kind === 'tool_use' && p.result && isShellTool(p.name) && isHistoryCommand(p.args?.command ?? '')) {
        count++;
        last = p.id ?? '';
      }
    }
  }
  return `${count} ${last}`;
}

/** Said of an Edit or Write the user changed before allowing it, wherever it is shown with what ran. */
export const USER_MODIFIED_NOTE = "You changed Claude's proposal before allowing it. This is what ran.";

/**
 * The session's edits of one file as a unified-diff-style document, for when the log does not have what a diff of the
 * whole file needs. `why` says what it lacks, as a comment line under the header. Each edit is a hunk of the replaced
 * and replacement text; whole-file writes are noted, not shown.
 */
export function editsAsDiff(file: FileTouch, why?: string): string {
  const lines = [`--- ${file.path} (before the session's edits)`, `+++ ${file.path} (after)`];
  if (why) {
    lines.push(`# ${why}`);
  }
  if (file.written) {
    lines.push('', '# The session wrote this file whole; its full content is not kept in the log.');
  }
  (file.edits ?? []).forEach((edit, i) => {
    lines.push(`@@ edit ${i + 1} of ${file.edits!.length} @@`);
    if (edit.userModified) {
      lines.push(`# ${USER_MODIFIED_NOTE}`);
    }
    for (const l of edit.before.split('\n')) {
      lines.push(`-${l}`);
    }
    for (const l of edit.after.split('\n')) {
      lines.push(`+${l}`);
    }
  });
  return lines.join('\n') + '\n';
}
