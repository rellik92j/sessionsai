// Builds the first prompt for "Continue in New Session": a short handoff describing where an earlier session left off.
// No VS Code imports, so it can be unit-tested with plain Node.

import * as os from 'os';
import * as path from 'path';
import { isInside } from './format';
import { Todo, TodoTracker, todoTracker } from './insights';
import {
  classifyUserContent,
  commandSkillName,
  isTypedSkillLoad,
  parseAgentMessage,
  parseQueuedPrompt,
  QueuedRepeats,
  records,
  rewoundRecords,
  SessionInfo,
  shortArgs,
  TranscriptEntry,
  TranscriptPart,
  TurnOwners,
} from './sessionParser';
import { SessionSource, SOURCES, sourceOf } from './sources';
import { changedFilesOf, FileCalls, fileKey, isShellTool, mcpServerOf, readFileOf, shellCommandOf, skillCallLoaded, SkillCalls, withoutHeredocs } from './tools';

type ToolPart = Extract<TranscriptPart, { kind: 'tool_use' }>;

export interface HandoffFacts {
  lastPrompt?: string;
  /** The prompt before the last one, which gives a short last prompt ("yes, ship it") its subject. */
  previousPrompt?: string;
  lastReply?: string;
  /** True when lastReply is the whole last turn (its final message was too short to stand alone), so keep its end. */
  replyIsWholeTurn?: boolean;
  /** Files changed with edit tools, oldest first. Edits made through shell commands are not seen. */
  modified: string[];
  /** Files read but not modified, oldest first. */
  read: string[];
  /** Unfinished items of the session's to-do list, as Session details reads it (TodoTracker), if it kept one. */
  todos: { content: string; status: string }[];
  /**
   * Skills loaded with the skill tool (a call with an error result, or none yet, is left out) or the user typed
   * as /name (plugin skills as "plugin:skill"), in first-use order.
   */
  skills: string[];
  /** MCP servers (connectors, plugin servers) whose tools the session called, as their tool prefix "mcp__<server>". */
  mcpServers: string[];
  /**
   * The same for a Copilot CLI session, by the servers' own names: its tool prefix is `<server>-`, not Claude Code's,
   * so a prefix would be wrong in one of the two tools a handoff can go to.
   */
  mcpServerNames?: string[];
  /**
   * Where the session saved a handoff the user asked for ("save a handoff.md", a handoff skill): files and published
   * URLs, oldest first, so the last is the latest.
   */
  handoffNotes?: string[];
}

/** A final message shorter than this ("Now tests.") is probably an interrupted turn, so the whole turn is used. */
const MIN_FINAL_REPLY = 200;

/** A last prompt shorter than this gets the prompt before it too. */
const SHORT_PROMPT = 300;

/**
 * A prompt asking for a handoff to be written: "create and save a handoff.md for this session", "write a hand-off
 * doc", "/handoff". Merely talking about handoffs ("does the handoff list files?") doesn't count.
 */
const HANDOFF_REQUEST =
  /\b(?:create|write|save|make|generate|produce|draft|prepare|update|store|put together)\b[^.?!\n]{0,80}\bhand-?(?:off|over)s?\b|\bhand-?(?:off|over)s?(?:\.md\b|\s+(?:doc|document|notes?|file|summary)\b)|^\/\S*hand-?(?:off|over)/i;

/** A skill that writes a handoff, by its name. */
const HANDOFF_SKILL = /hand-?(?:off|over)/i;

/** Notes, not code: a handoff turn may touch other files, but only these are the handoff. */
function isNotesFile(file: string): boolean {
  return /^\.(?:md|markdown|txt|rst|org|adoc)$/i.test(path.extname(file));
}

/** Tools that publish a page and answer with its URL: Artifact, and connector tools that create or update a doc. */
function isPublishTool(name: string, input: any): boolean {
  if (name === 'Artifact') {
    return !input?.action || input.action === 'publish';
  }
  const action = /^mcp__.+?__(.+)$/.exec(name)?.[1] ?? '';
  return /create|publish|write|update|batch|upload|page|doc/i.test(action) && !/read|get|list|search|query|fetch|guide/i.test(action);
}

/**
 * A path argument: in quotes, where it may hold spaces, or bare. Three groups, of which one matches. No `<`, `>` or `|`
 * in quotes either: after a `>` that ends quoted text (`echo "<draft>" > a.md && echo "ok"`), the quote is a closing one,
 * and what follows it is no path. Nor does a quoted path start with a space or with what ends a command.
 */
const ARG = `(?:"(?![\\s;&)])([^"\\n<>|]+)"|'(?![\\s;&)])([^'\\n<>|]+)'|([^\\s"'|;&<>]+))`;

/** The `n`th ARG (from 0) of a match whose pattern holds nothing else in groups. */
const arg = (m: RegExpExecArray | null, n = 0) => m?.slice(1 + n * 3, 4 + n * 3).find((v) => v !== undefined);

/**
 * Files a shell command writes: redirections ("cat > notes.md <<EOF"), tee, Out-File / Set-Content / Add-Content, and
 * the destination of a copy or move. Paths with variables are skipped; relative ones are resolved against `cwd`.
 */
export function shellWrites(command: string, cwd?: string): string[] {
  // A heredoc's or here-string's body is text, not commands: "=> x" or "a > b" in a script being written is no write.
  command = withoutHeredocs(command);
  const found: string[] = [];
  const add = (target: string | undefined, source?: string) => {
    if (!target || target.startsWith('-') || /[$`%]/.test(target) || /^(?:\/dev\/null|nul|&\d)$/i.test(target)) {
      return;
    }
    let file = target.replace(/^~(?=[\\/]|$)/, os.homedir());
    // Git Bash on Windows writes C:\ as /c/.
    if (/^\/[a-z]\//i.test(file) && cwd && /^[A-Za-z]:/.test(cwd)) {
      file = `${file[1].toUpperCase()}:\\${file.slice(3)}`;
    }
    // A copy into a folder keeps its name.
    if (source && (/[\\/]$/.test(file) || (!path.extname(file) && path.extname(source)))) {
      file = path.join(file, path.basename(source));
    }
    const absolute = path.isAbsolute(file) || /^[A-Za-z]:/.test(file);
    found.push(cwd && !absolute ? path.join(cwd, file) : path.normalize(file));
  };
  const each = (re: RegExp, f: (m: RegExpExecArray) => void) => {
    for (let m = re.exec(command); m; m = re.exec(command)) {
      f(m);
    }
  };
  each(new RegExp(`(?<![0-9&>=-])>>?\\s*${ARG}`, 'g'), (m) => add(arg(m)));
  each(new RegExp(`\\btee\\s+(?:-a\\s+)?${ARG}`, 'g'), (m) => add(arg(m)));
  each(/\b(?:Out-File|Set-Content|Add-Content)\b([^|;\n]*)/gi, (m) => {
    const named = new RegExp(`-(?:FilePath|LiteralPath|Path)\\s+${ARG}`, 'i').exec(m[1]);
    add(arg(named ?? new RegExp(`^\\s+${ARG}`).exec(m[1])));
  });
  each(new RegExp(`\\b(?:cp|mv|copy|move|Copy-Item|Move-Item)\\s+(?:-\\S+\\s+){0,20}${ARG}\\s+${ARG}`, 'gi'), (m) => add(arg(m, 1), arg(m)));
  // One command's arguments at a time, so that a long line of them isn't searched to its end from each.
  each(/\b(?:Copy-Item|Move-Item)\b((?:(?!\b(?:Copy|Move)-Item\b)[^|;\n])*)/gi, (m) => {
    const source = new RegExp(`-Path\\s+${ARG}`, 'i').exec(m[1]);
    const target = source && new RegExp(`-Destination\\s+${ARG}`, 'i').exec(m[1].slice(source.index + source[0].length));
    if (target) {
      add(arg(target), arg(source));
    }
  });
  return [...new Set(found)];
}

/** The first URL in a tool's result, which is where a publish says the page went. */
function firstUrl(text: string): string | undefined {
  return /https?:\/\/[^\s"'<>)\]]+/.exec(text)?.[0]?.replace(/[.,]+$/, '');
}

/**
 * Follows a handoff the user asked for. A turn whose prompt asks for one, or that loads a handoff skill, is a handoff
 * turn: the notes files it writes and the pages it publishes are the handoff. Later copies (the same file name) count
 * too wherever they go, since a handoff is often saved in more than one place. A write that failed or was refused is no
 * handoff; that is known only from its result, so what was written is sorted out at the end.
 */
class HandoffTracker {
  private readonly written: { note: string; asked: boolean; page?: true; call?: string }[] = [];
  private readonly failed = new Set<string>();
  active = false;

  prompt(text: string) {
    this.active = HANDOFF_REQUEST.test(text.trim());
  }

  skill(name: string) {
    this.active ||= HANDOFF_SKILL.test(name);
  }

  /** A file written by the tool call with the id `call`. */
  file(file: string, call?: string) {
    if (isNotesFile(file) && !/[\\/]tool-results[\\/]/i.test(file)) {
      this.written.push({ note: file, asked: this.active, call });
    }
  }

  /** The tool call with this id did not write its file. */
  fail(call: string) {
    this.failed.add(call);
  }

  url(url: string | undefined) {
    if (url && this.active) {
      this.written.push({ note: url, asked: true, page: true });
    }
  }

  get list(): string[] {
    const notes = new Set<string>();
    const names = new Set<string>();
    for (const { note, asked, page, call } of this.written) {
      const name = page ? note : path.basename(note).toLowerCase();
      if ((asked || names.has(name)) && !(call && this.failed.has(call))) {
        names.add(name);
        notes.delete(note);
        notes.add(note);
      }
    }
    return [...notes];
  }
}

function contentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  const first = Array.isArray(content) ? content.find((p) => p?.type === 'text') : undefined;
  return typeof first?.text === 'string' ? first.text : '';
}

/** The to-dos that aren't done, with Claude Code's and Copilot CLI's word for one in progress. */
function unfinished(todos: readonly Todo[]): HandoffFacts['todos'] {
  return todos.filter((t) => t.status !== 'done').map((t) => ({ content: t.text, status: t.status === 'active' ? 'in_progress' : t.status }));
}

const TODO_CALLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate']);

/** What a turn holds that the handoff may quote. */
interface HandoffTurn {
  /** The prompt that started it (none when that only repeats a queued one), then those typed while it ran. */
  prompts: string[];
  /** What Claude said since the last of them, and the part of it after the last tool call. */
  text: string[];
  final: string[];
}

/** All the text of a raw tool result. */
function resultText(content: unknown): string {
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: unknown) => contentText([c])).join('\n') : '';
}

/** Collects what the handoff needs from a session log (main thread only, like the transcript). */
export function collectHandoffFacts(text: string): HandoffFacts {
  const facts: HandoffFacts = { modified: [], read: [], todos: [], skills: [], mcpServers: [] };
  const skills = new Set<string>();
  const mcpServers = new Set<string>();
  // As in Session details, not the files of a call that failed or was denied. Each is listed where it was last used, so
  // the most recent ones survive the cap.
  const changes = new FileCalls();
  const reads = new FileCalls();
  const byLastUse = (files: string[]) => [...new Set(files.reverse())].reverse();
  // The reply is the turn's final message (the text after its last tool call), which is what the user read. An
  // interrupted turn may end on a one-line "Now tests.", so the whole turn is kept too as a fallback.
  // What comes before the first prompt goes in a turn of its own.
  const all: HandoffTurn[] = [{ prompts: [], text: [], final: [] }];
  // As in the transcript: a late reply to an older prompt stays with that prompt, and a prompt typed while Claude
  // worked is a request like any other, whose reply is what Claude said after taking it in.
  const turns = new TurnOwners<HandoffTurn>();
  const queuedPrompts = new QueuedRepeats<true>();
  const startTurn = (r: any, prompts: string[]) => {
    const turn: HandoffTurn = { prompts, text: [], final: [] };
    all.push(turn);
    turns.start(r, turn);
    return turn;
  };
  // A slash command the user typed ("/ship-change looks good"). It is a skill, and so a request, only if the next
  // record loads a skill; built-ins like /effort or /clear load nothing.
  let command: { text: string; record: any } | undefined;
  const handoff = new HandoffTracker();
  // Publish calls made in a handoff turn, waiting for the result that names their URL.
  const publishes = new Set<string>();
  // Skill tool calls, listed once their result comes back without an error.
  const skillCalls = new SkillCalls();
  // Calls that write the to-do list, read at the end: a TaskCreate's number comes with its result.
  const todoCalls = new Map<string, ToolPart>();
  // Turns a rewind took out of the conversation, which Claude no longer knows (as in the transcript).
  const cut = rewoundRecords(text);
  for (const r of records(text)) {
    if (!r || typeof r !== 'object' || r.isSidechain) {
      continue;
    }
    const content = r.message?.content;
    const parts: any[] = Array.isArray(content) ? content : [];
    for (const p of r.type === 'user' ? parts : []) {
      if (p?.type === 'tool_result') {
        changes.result(p.tool_use_id, !!p.is_error);
        reads.result(p.tool_use_id, !!p.is_error);
      }
    }
    if (cut && typeof r.uuid === 'string' && cut.has(r.uuid)) {
      // Not quoted as a request or a reply. A file it changed may still be changed on disk, so it stays listed.
      for (const p of r.type === 'assistant' ? parts : []) {
        if (p?.type === 'tool_use') {
          changes.call(p.id, changedFilesOf({ name: String(p.name ?? ''), args: p.input }));
        }
      }
      command = undefined;
      continue;
    }
    const owner = turns.goesOn(r) ?? all[0];
    if (r.isCompactSummary) {
      continue;
    }
    if (r.isMeta) {
      if (command && isTypedSkillLoad(r)) {
        skills.add(commandSkillName(command.text));
        turns.set(command.record, startTurn(r, [command.text]));
        handoff.prompt(command.text);
        handoff.skill(command.text.split(/\s/)[0]);
      }
      command = undefined;
      continue;
    }
    if (r.type === 'user') {
      const c = classifyUserContent(content);
      command = c.kind === 'command' ? { text: c.text, record: r } : undefined;
      const repeats = c.kind !== 'noise' && queuedPrompts.next(c.kind === 'prompt' ? c.text : undefined);
      if (c.kind === 'prompt') {
        startTurn(r, repeats ? [] : [c.text]);
        handoff.prompt(c.text);
      }
      for (const p of parts) {
        // A skill is listed once it loaded: not an unknown one, a call a hook or the user refused, or one still running.
        const loaded = skillCalls.result(p);
        if (loaded !== undefined) {
          const skill = loaded.replace(/^\//, '');
          skills.add(skill);
          // Only a handoff skill that loaded makes this a handoff turn, by the same rule as the list above.
          handoff.skill(skill);
        }
        if (p?.type !== 'tool_result') {
          continue;
        }
        const todoCall = todoCalls.get(p.tool_use_id);
        if (todoCall) {
          todoCall.result = { text: resultText(p.content), isError: !!p.is_error };
        }
        // A shell command that ran and ended in an error may have written its file before that.
        if (p.is_error && typeof p.tool_use_id === 'string' && !/^Exit code \d/.test(resultText(p.content))) {
          handoff.fail(p.tool_use_id);
        }
        if (publishes.delete(p.tool_use_id) && !p.is_error) {
          handoff.url(firstUrl(resultText(p.content)));
        }
      }
      continue;
    }
    command = undefined;
    // A background subagent's report is logged in the same way, and is no request.
    const queued = r.type === 'attachment' && !parseAgentMessage(r) ? parseQueuedPrompt(r) : undefined;
    if (queued) {
      owner.prompts.push(queued);
      owner.text = [];
      owner.final = [];
      queuedPrompts.add(queued, true);
      // The turn goes on, so `handoff` is left as it is: one that is writing a handoff still is.
      continue;
    }
    if (r.type !== 'assistant' || !Array.isArray(content)) {
      continue;
    }
    for (const p of content) {
      if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
        owner.text.push(p.text.trim());
        owner.final.push(p.text.trim());
      } else if (p?.type === 'tool_use') {
        owner.final = [];
        skillCalls.call(p);
        if (handoff.active && typeof p.id === 'string' && typeof p.name === 'string' && isPublishTool(p.name, p.input)) {
          publishes.add(p.id);
        }
        if ((p.name === 'Bash' || p.name === 'PowerShell') && typeof p.input?.command === 'string') {
          shellWrites(p.input.command, typeof r.cwd === 'string' ? r.cwd : undefined).forEach((f) => handoff.file(f, p.id));
        }
        const server = typeof p.name === 'string' && /^mcp__(.+?)__/.exec(p.name)?.[1];
        if (server) {
          mcpServers.add(`mcp__${server}`);
        }
        const call = { name: String(p.name ?? ''), args: p.input };
        const changed = changedFilesOf(call);
        changes.call(p.id, changed);
        changed.forEach((file) => handoff.file(file, p.id));
        const seen = readFileOf(call);
        if (seen) {
          reads.call(p.id, [seen]);
        }
        if (TODO_CALLS.has(p.name)) {
          const id = typeof p.id === 'string' ? p.id : undefined;
          const args = { ...shortArgs(p.input) };
          if (Array.isArray(p.input?.todos)) {
            // shortArgs leaves out a very long list.
            args.todos = JSON.stringify(p.input.todos);
          }
          todoCalls.set(id ?? `no id ${todoCalls.size}`, { kind: 'tool_use', id, name: p.name, input: '', args });
        }
      }
    }
  }
  const todos = new TodoTracker();
  for (const call of todoCalls.values()) {
    if (!call.result?.isError) {
      todos.add(call);
    }
  }
  facts.todos = unfinished(todos.todos);
  const prompts = all.flatMap((t) => t.prompts);
  facts.lastPrompt = prompts[prompts.length - 1];
  facts.previousPrompt = prompts[prompts.length - 2];
  const latest = turns.latest ?? all[0];
  const finalText = latest.final.join('\n\n');
  const turnText = latest.text.join('\n\n');
  if (finalText.length >= MIN_FINAL_REPLY || (finalText && finalText === turnText)) {
    facts.lastReply = finalText;
  } else if (turnText) {
    facts.lastReply = turnText;
    facts.replyIsWholeTurn = true;
  }
  facts.skills = [...skills];
  facts.mcpServers = [...mcpServers];
  facts.modified = byLastUse(changes.files());
  const changedKeys = new Set(facts.modified.map(fileKey));
  facts.read = byLastUse(reads.files()).filter((f) => !changedKeys.has(fileKey(f)));
  facts.handoffNotes = handoff.list;
  return facts;
}

/**
 * The same facts from a parsed transcript, for tools whose logs collectHandoffFacts doesn't read (GitHub Copilot CLI,
 * VS Code Chat). Files come from the tool calls, relative ones resolved against `cwd`. `dbTodos`: the to-do list
 * Copilot CLI keeps in its own database (readCopilotTodos). When there is one, even an empty one, it is the list, and
 * one in the log is older.
 */
export function collectTranscriptFacts(entries: TranscriptEntry[], cwd?: string, dbTodos?: readonly Todo[]): HandoffFacts {
  const facts: HandoffFacts = { modified: [], read: [], todos: [], skills: [], mcpServers: [] };
  facts.todos = unfinished(dbTodos ?? todoTracker(entries).todos);
  const skills = new Set<string>();
  const mcpServers = new Set<string>();
  const mcpServerNames = new Set<string>();
  const modified = new Set<string>();
  const read = new Set<string>();
  const inFolder = (file: string) => (cwd && !path.isAbsolute(file) && !/^[A-Za-z]:[\\/]/.test(file) ? path.join(cwd, file) : file);
  const touch = (set: Set<string>, file: string) => {
    set.delete(file);
    set.add(file);
  };
  let turn: string[] = [];
  let final: string[] = [];
  const handoff = new HandoffTracker();
  for (const e of entries) {
    if (e.role === 'user') {
      const text = e.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n').trim();
      if (text) {
        handoff.prompt(text);
        facts.previousPrompt = facts.lastPrompt;
        facts.lastPrompt = text;
        turn = [];
        final = [];
      }
      if (e.typedSkill) {
        skills.add(e.typedSkill);
        handoff.skill(e.typedSkill);
      }
      continue;
    }
    if (e.role !== 'assistant') {
      continue;
    }
    for (const p of e.parts) {
      if (p.kind === 'text' && p.text.trim()) {
        turn.push(p.text.trim());
        final.push(p.text.trim());
      } else if (p.kind === 'tool_use') {
        final = [];
        const mcp = mcpServerOf(p);
        if (mcp?.kind === 'name') {
          mcpServerNames.add(mcp.server);
        } else if (mcp) {
          mcpServers.add(`mcp__${mcp.server}`);
        }
        if (skillCallLoaded(p)) {
          const skill = p.skillName ?? p.args!.skill;
          skills.add(skill);
          handoff.skill(skill);
        }
        // The files Session details lists, by the same rules.
        for (const file of changedFilesOf(p).map(inFolder)) {
          touch(modified, file);
          handoff.file(file);
        }
        const seen = readFileOf(p);
        if (seen) {
          touch(read, inFolder(seen));
        }
        if (isShellTool(p.name) && !p.result?.isError) {
          shellWrites(p.command ?? shellCommand(p.input) ?? '', cwd).forEach((f) => handoff.file(f));
        }
        if (handoff.active && p.result && !p.result.isError && isPublishTool(p.name, undefined)) {
          handoff.url(firstUrl(p.result.text));
        }
      }
    }
  }
  const finalText = final.join('\n\n');
  const turnText = turn.join('\n\n');
  if (finalText.length >= MIN_FINAL_REPLY || (finalText && finalText === turnText)) {
    facts.lastReply = finalText;
  } else if (turnText) {
    facts.lastReply = turnText;
    facts.replyIsWholeTurn = true;
  }
  facts.skills = [...skills];
  facts.mcpServers = [...mcpServers];
  if (mcpServerNames.size) {
    facts.mcpServerNames = [...mcpServerNames];
  }
  facts.modified = [...modified];
  const changedKeys = new Set([...modified].map(fileKey));
  facts.read = [...read].filter((f) => !changedKeys.has(fileKey(f)));
  facts.handoffNotes = handoff.list;
  return facts;
}

/** The command line of a shell tool call's input. */
function shellCommand(input: string): string | undefined {
  try {
    return shellCommandOf(JSON.parse(input));
  } catch {
    return undefined;
  }
}

/** Windows allows ~32k characters on a command line and the handoff is passed as an argument; stay well under. */
export const MAX_HANDOFF = 16000;

/** How much of one MCP server's name the handoff shows. */
const MAX_SERVER_NAME = 100;

interface Limits {
  text: number;
  files: number;
}

// Tried in order until the handoff fits.
const LIMITS: Limits[] = [
  { text: 4000, files: 30 },
  { text: 2500, files: 15 },
  { text: 1200, files: 8 },
];

function clip(text: string, max: number, more = ' […]'): string {
  const t = text.trim();
  return t.length > max ? t.slice(0, max).trimEnd() + more : t;
}

/** Keeps the end, where a turn's conclusion is. */
function clipStart(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? '[…] ' + t.slice(t.length - max).trimStart() : t;
}

/**
 * Scratch files, temp output and Claude Code's saved tool output: the earlier session's own working files, of no use
 * to the next one.
 */
function isScratch(file: string): boolean {
  return (
    isInside(file, os.tmpdir()) || /[\\/]Temp[\\/]claude[\\/]|[\\/]tool-results[\\/]/i.test(file) || file.startsWith('/tmp/')
  );
}

/**
 * A path, file name or MCP server's name as the prompt writes it: always on one line. A name can hold a line break or
 * another control character (a file's on Linux and macOS), which would read as text of the prompt's own; each is
 * written as its escape.
 */
function onLine(file: string): string {
  return file.replace(/[\p{Cc}\u2028\u2029]/gu, (c) =>
    c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * Project files relative to the project folder, newest last, then files under ~/.claude (memory, plans, skills), which
 * the next session may need. Scratch files are left out, and anything else outside the project is only counted.
 */
function fileList(files: string[], cwd: string | undefined, max: number): string {
  const home = os.homedir();
  const claudeDir = path.join(home, '.claude');
  const inside = cwd ? files.filter((f) => isInside(f, cwd)) : files;
  const listed = new Set(inside);
  const rest = files.filter((f) => !listed.has(f) && !isScratch(f));
  const claude = rest.filter((f) => isInside(f, claudeDir));
  const shown = inside.slice(-max).map((f) => `- ${onLine((cwd && path.relative(cwd, f)) || f)}`);
  const earlier = inside.length - shown.length;
  const other = rest.length - claude.length;
  return [
    earlier > 0 ? `- … ${earlier} earlier` : '',
    ...shown,
    ...claude.slice(-max).map((f) => `- ~${path.sep}${onLine(path.relative(home, f))}`),
    other > 0 ? `- … and ${other} other file${other === 1 ? '' : 's'} outside the project` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * The prompt that starts the new session in `target` (by default the session's own tool). It ends by asking for a
 * summary and a wait, because the CLIs send a prompt given on the command line straight away; given a `request`
 * (typed in the transcript's message box), it ends with that instead, so the new session gets on with it.
 */
export function buildHandoff(
  session: SessionInfo,
  facts: HandoffFacts,
  cwd: string | undefined,
  gitStatus?: string,
  target: SessionSource = sourceOf(session),
  request?: string,
): string {
  const ask = request?.trim() || undefined;
  for (const lim of LIMITS) {
    const text = render(session, facts, cwd, gitStatus, lim, target, ask);
    if (text.length <= MAX_HANDOFF) {
      return text;
    }
  }
  // Clipping would cut the request off the end, so a request that long goes in whole, after the smallest summary.
  return ask
    ? render(session, facts, cwd, gitStatus, LIMITS[LIMITS.length - 1], target, ask)
    : clip(render(session, facts, cwd, gitStatus, LIMITS[LIMITS.length - 1], target), MAX_HANDOFF - 10);
}

function render(
  session: SessionInfo,
  f: HandoffFacts,
  cwd: string | undefined,
  gitStatus: string | undefined,
  lim: Limits,
  target: SessionSource,
  request?: string,
): string {
  const about = [`"${session.title}"`, session.gitBranch && `on branch ${session.gitBranch}`, session.prUrl && `PR ${session.prUrl}`]
    .filter(Boolean)
    .join(', ');
  const from = SOURCES[sourceOf(session)].label;
  // Across tools the new assistant didn't write the earlier replies, so they aren't "yours".
  const sameTool = target === sourceOf(session);
  const out = [
    `I'm continuing work from an earlier ${from} session (${about}). This is a handoff of where it left off.` +
      // The new session may run elsewhere, and the file lists are relative to this folder (SA-719).
      (cwd ? ` That session ran in ${onLine(cwd)}, and file names below are relative to that folder.` : ''),
  ];
  // Saved wherever I asked, scratch or outside the project included, so shown in full and ahead of everything else.
  const notes = (f.handoffNotes ?? []).slice(-lim.files);
  const latest = notes[notes.length - 1];
  if (latest) {
    const older = notes.slice(0, -1).reverse();
    out.push(
      '## Read first: handoff notes\n' +
        'At my request, that session wrote handoff notes to brief you. They say more than this summary, so read them before anything else:\n\n' +
        `    ${onLine(latest)}` +
        (older.length
          ? `\n\nOther copies, newest first. Use the first that opens if the one above can't be read:\n${older.map((n) => `- ${onLine(n)}`).join('\n')}`
          : ''),
    );
  }
  if (f.lastPrompt) {
    out.push(`## My last request\n${clip(f.lastPrompt, lim.text)}`);
    if (f.previousPrompt && f.lastPrompt.trim().length < SHORT_PROMPT) {
      out.push(`## The request before that\n${clip(f.previousPrompt, lim.text / 2)}`);
    }
  }
  if (f.lastReply) {
    const reply = f.replyIsWholeTurn ? clipStart(f.lastReply, lim.text) : clip(f.lastReply, lim.text, ' […] (rest in the transcript)');
    out.push(`## ${sameTool ? 'Your last reply' : `${SOURCES[sourceOf(session)].assistant}'s last reply`}\n${reply}`);
  }
  if (f.todos.length) {
    out.push(`## Unfinished to-dos\n${f.todos.slice(0, lim.files).map((t) => `- [${t.status}] ${t.content}`).join('\n')}`);
  }
  const used = [
    f.skills?.length ? `- Skills: ${f.skills.slice(0, lim.files).join(', ')}` : '',
    f.mcpServers?.length ? `- Connectors and MCP servers (tool prefixes): ${f.mcpServers.slice(0, lim.files).join(', ')}` : '',
    f.mcpServerNames?.length ? `- MCP servers: ${f.mcpServerNames.slice(0, lim.files).map((n) => onLine(clip(n, MAX_SERVER_NAME, '…'))).join(', ')}` : '',
  ].filter(Boolean);
  if (used.length) {
    out.push(`## Skills and connectors used\n${used.join('\n')}`);
  }
  const changed = f.modified.filter((m) => !notes.includes(m));
  if (changed.length) {
    out.push(`## Files changed with edit tools\n${fileList(changed, cwd, lim.files)}`);
  }
  if (f.read.length) {
    out.push(`## Files read\n${fileList(f.read, cwd, lim.files)}`);
  }
  const status = gitStatus?.trim();
  if (status) {
    const lines = status.split(/\r?\n/);
    const shown = lines.slice(0, lim.files * 2);
    const more = lines.length - shown.length;
    out.push(`## Working tree now (git status)\n\`\`\`\n${shown.join('\n')}${more > 0 ? `\n… ${more} more` : ''}\n\`\`\``);
  }
  out.push(
    `The full earlier transcript is at ${onLine(session.filePath)} (session ${session.id}) if you need more detail.\n\n` +
      (request
        ? `${latest ? 'First read the handoff notes named at the top. Then carry on' : 'Carry on'} with my next request:

${request}`
        : (latest ? 'First read the handoff notes named at the top. Then, before changing anything, ' : 'Before changing anything, ') +
          'briefly summarise where things stand and what you think the next step is, then wait for my instruction.'),
  );
  return out.join('\n\n');
}
