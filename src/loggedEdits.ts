// Reads a file as it was before a Claude Code edit back out of the session's log, when a diff needs it (SA-166).
// The parser keeps only where it is (FileBeforeRef): `originalFile` is the whole file, on every edit.
// When the log left it out (a file over 10,000 characters), it is rebuilt from the session's other logged changes of
// the file, or by undoing them on the file as it is on disk now (SA-175).
// No VS Code imports here so it can be unit-tested with plain Node.

import { promises as fs } from 'fs';
import * as nodePath from 'path';
import { fileBeforeFromLogLine, FileBeforeRef, originalFileOf, PATCH_TOOLS, PatchHunk, patchHunks, TranscriptEntry, TranscriptPart } from './sessionParser';
import { fileAccess, filePathOf } from './tools';

type ToolPart = Extract<TranscriptPart, { kind: 'tool_use' }>;

/** The text of the given lines of a file (counted from 0, by `\n`, as numberedRecords counts them), in one read. */
async function readLines(file: string, lines: readonly number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!lines.length) {
    return out;
  }
  const raw = await fs.readFile(file);
  const wanted = new Set(lines);
  const last = Math.max(...lines);
  let start = 0;
  for (let n = 0; n <= last; n++) {
    const nl = raw.indexOf(0x0a, start);
    if (wanted.has(n)) {
      out.set(n, raw.toString('utf8', start, nl === -1 ? raw.length : nl));
    }
    if (nl === -1) {
      break;
    }
    start = nl + 1;
  }
  return out;
}

/**
 * Each file as it was before its edit, in the order given, read from the log at `logFile` (the session's, or a
 * subagent run's for its own transcript) with one read however many there are: empty for a call that created the
 * file; undefined for none given, one the log does not have, a line that no longer holds that call's result (the log
 * was rewritten), or a log that cannot be read.
 */
export async function readFilesBefore(logFile: string, refs: readonly (FileBeforeRef | undefined)[]): Promise<(string | undefined)[]> {
  const lines = refs.flatMap((ref) => (ref && 'line' in ref ? [ref.line] : []));
  let text: Map<number, string>;
  try {
    text = await readLines(logFile, lines);
  } catch {
    text = new Map();
  }
  return refs.map((ref) => {
    if (!ref) {
      return undefined;
    }
    if ('created' in ref) {
      return '';
    }
    const line = text.get(ref.line);
    return line === undefined ? undefined : fileBeforeFromLogLine(line, ref);
  });
}

/**
 * The file as it was just before this Edit, MultiEdit or Write: its `originalFile` from the log, or, when the log left
 * that out, the file rebuilt from the session's other logged changes of it or from the disk (see rebuildFilesBefore).
 * Undefined when neither works.
 */
export async function readFileBefore(logFile: string, call: ToolPart): Promise<string | undefined> {
  if (call.fileBefore) {
    return (await readFilesBefore(logFile, [call.fileBefore]))[0];
  }
  return (await rebuildFilesBefore(logFile, [call]))[0];
}

/**
 * The session's first change of `path`: the first tool call that wrote or edited it and did not fail, found as
 * collectInsights finds a changed file (so `path` is a FileTouch's), or undefined when it has none.
 */
export function firstChangeOf(entries: readonly TranscriptEntry[], path: string): ToolPart | undefined {
  for (const e of entries) {
    if (e.role === 'user') {
      continue;
    }
    for (const p of e.parts) {
      if (p.kind === 'tool_use' && !p.result?.isError) {
        const access = fileAccess(p.name, p.args);
        if (access && access !== 'read' && filePathOf(p.args) === path) {
          return p;
        }
      }
    }
  }
  return undefined;
}

/**
 * Each file as it was before the session's first change of it, in the order given: empty for a file the session
 * created; its `originalFile` from the log; or, when the log left that out (a file of 10,000 characters or more), the
 * file rebuilt as rebuildFilesBefore does. Undefined when the session never changed it, or none of these works (older
 * Claude Code, another tool, a file changed outside the session's logged calls).
 */
export async function readFilesBeforeSession(logFile: string, entries: readonly TranscriptEntry[], paths: readonly string[]): Promise<(string | undefined)[]> {
  const calls = paths.map((path) => firstChangeOf(entries, path));
  const out = await readFilesBefore(
    logFile,
    calls.map((call) => call?.fileBefore),
  );
  const cut = calls.map((call) => (call && !call.fileBefore ? call : undefined));
  if (cut.some(Boolean)) {
    const rebuilt = await rebuildFilesBefore(logFile, cut);
    rebuilt.forEach((text, i) => {
      if (cut[i]) {
        out[i] = text;
      }
    });
  }
  return out;
}

/** The file as it was before the session's first change of it; see readFilesBeforeSession. */
export async function readFileBeforeSession(logFile: string, entries: readonly TranscriptEntry[], path: string): Promise<string | undefined> {
  return (await readFilesBeforeSession(logFile, entries, [path]))[0];
}

// ---- Rebuilding the file before an edit whose originalFile the log left out (SA-175) ----

/**
 * One Edit, MultiEdit or Write of a file, as its result record logged it. Every field is optional: a change the log
 * says too little about to replay is still listed, so that a rebuild across it gives up rather than skip it.
 */
export interface LoggedChange {
  /** The tool call's id. */
  id: string;
  /** The file before it (`originalFile`); empty when a Write created the file. */
  before?: string;
  /** A Write's whole file after it (`content`, what ran). */
  after?: string;
  /** Its `structuredPatch`, unclipped. */
  hunks?: PatchHunk[];
  /** An Edit or MultiEdit's replacements, in order, for a result with no hunks (older Claude Code). */
  edits?: { old: string; new: string; all: boolean }[];
}

/**
 * What a Read of the file logged (`toolUseResult.file`): `lines` lines from line `start` (from 1), as `content`, of a
 * file `total` lines long, counted as `text.split('\n')` counts them. `content` is left out when Claude Code cut it
 * short (`truncatedByTokenCap`).
 */
export interface LoggedRead {
  start: number;
  lines: number;
  total: number;
  content?: string;
}

/**
 * What happened to a file in a session's log, in order: its logged changes, and `outside` where something else may
 * have changed it (see fileHistoriesInLog). `reads[s]` are the Reads of it between steps s - 1 and s, so `reads` is
 * one longer than `steps`.
 */
export interface FileHistory {
  steps: (LoggedChange | 'outside')[];
  reads: LoggedRead[][];
}

/** The file's lines, each with its `\n` (the last has none when the file does not end with one). */
function linesOf(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl + 1;
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

/**
 * One side of a hunk as file lines: context and `-` lines for the file before it, context and `+` lines for after,
 * each with its `\n` unless a `\ No newline at end of file` line follows. Undefined for a line of a shape this does
 * not know.
 */
function hunkSide(lines: readonly string[], side: '-' | '+'): string[] | undefined {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const mark = lines[i][0];
    if (mark === '\\' && i > 0) {
      continue;
    }
    if (mark !== ' ' && mark !== '-' && mark !== '+') {
      return undefined;
    }
    if (mark === ' ' || mark === side) {
      out.push(lines[i].slice(1) + (lines[i + 1]?.[0] === '\\' ? '' : '\n'));
    }
  }
  return out;
}

/**
 * The text with the hunks applied (or, `reverse`, undone), or undefined when any hunk does not match it exactly: its
 * context and removed (undone: added) lines must be the text's lines at the line the hunk names, and the hunk must
 * land at the line it names on the other side too. Nothing is searched for nearby; a hunk that is off is a file
 * changed by something else, and a guess there would show a wrong file.
 */
export function applyPatch(text: string, hunks: readonly PatchHunk[], reverse = false): string | undefined {
  const src = linesOf(text);
  const out: string[] = [];
  let at = 0;
  for (const h of hunks) {
    const from = hunkSide(h.lines, reverse ? '+' : '-');
    const to = hunkSide(h.lines, reverse ? '-' : '+');
    const [fromStart, fromLines, toStart, toLines] = reverse ? [h.newStart, h.newLines, h.oldStart, h.oldLines] : [h.oldStart, h.oldLines, h.newStart, h.newLines];
    if (!from || !to || from.length !== fromLines || to.length !== toLines) {
      return undefined;
    }
    // An empty side names the line it follows (the diff package's convention), not the line it starts at.
    const idx = fromLines ? fromStart - 1 : fromStart;
    if (idx < at || idx + fromLines > src.length) {
      return undefined;
    }
    while (at < idx) {
      out.push(src[at++]);
    }
    if (out.length !== (toLines ? toStart - 1 : toStart)) {
      return undefined;
    }
    for (let i = 0; i < fromLines; i++) {
      if (src[idx + i] !== from[i]) {
        return undefined;
      }
    }
    for (const line of to) {
      out.push(line);
    }
    at = idx + fromLines;
  }
  while (at < src.length) {
    out.push(src[at++]);
  }
  return out.join('');
}

/**
 * The text with an Edit's replacements made (or, `reverse`, unmade), or undefined when one is not exact: a single
 * replacement's text must be in the file once. A replace-all cannot be undone, since the new text may also have been
 * in the file before, and nor can a deletion, which leaves nothing to find.
 *
 * As Claude Code does, a deletion (empty new text) of text that does not end with a line end takes the line end after
 * it too, where the file has one there.
 */
function applyEdits(text: string, edits: readonly { old: string; new: string; all: boolean }[], reverse: boolean): string | undefined {
  let t = text;
  for (const e of reverse ? [...edits].reverse() : edits) {
    const [from, to] = reverse ? [e.new, e.old] : [e.old, e.new];
    if (!from || (e.all && reverse)) {
      return undefined;
    }
    const i = t.indexOf(from);
    if (i === -1 || (!e.all && t.indexOf(from, i + 1) !== -1)) {
      return undefined;
    }
    const cut = !reverse && to === '' && !from.endsWith('\n') && t.includes(from + '\n') ? from + '\n' : from;
    if (e.all) {
      t = t.split(cut).join(to);
    } else {
      const at = t.indexOf(cut);
      t = t.slice(0, at) + to + t.slice(at + cut.length);
    }
  }
  return t;
}

/**
 * The file after the change, given the file before it (or, `reverse`, before it, given after), or undefined when the
 * change does not fit that file or the log does not say enough to replay it.
 */
function replay(text: string, change: LoggedChange, reverse: boolean): string | undefined {
  const [from, to] = reverse ? [change.after, change.before] : [change.before, change.after];
  if (from !== undefined && text !== from) {
    return undefined;
  }
  let out: string | undefined;
  if (change.hunks) {
    out = applyPatch(text, change.hunks, reverse);
  } else if (change.edits) {
    out = applyEdits(text, change.edits, reverse);
  } else {
    // A Write with no hunks (one that created the file, or replaced one too large to diff) gives only its file after.
    out = to;
  }
  return out !== undefined && to !== undefined && out !== to ? undefined : out;
}

/** A Claude Code tool result's change as LoggedChange, or one with only its id when the result is not that shape. */
function loggedChange(id: string, name: string, useResult: unknown): LoggedChange {
  const change: LoggedChange = { id };
  if (!useResult || typeof useResult !== 'object' || Array.isArray(useResult)) {
    return change;
  }
  const u = useResult as Record<string, unknown>;
  change.before = name === 'Write' && u.type === 'create' ? '' : originalFileOf(u);
  if (name === 'Write' && typeof u.content === 'string') {
    change.after = u.content;
  }
  change.hunks = patchHunks(u.structuredPatch);
  if (!change.hunks && name !== 'Write') {
    const raw = Array.isArray(u.edits) ? u.edits : [{ old_string: u.oldString, new_string: u.newString, replace_all: u.replaceAll }];
    const edits = raw.map((e: any) => (e && typeof e.old_string === 'string' && typeof e.new_string === 'string' ? { old: e.old_string, new: e.new_string, all: e.replace_all === true } : undefined));
    if (edits.length && edits.every(Boolean)) {
      change.edits = edits as LoggedChange['edits'];
    }
  }
  return change;
}

/** A Read result's `toolUseResult.file` as LoggedRead, or undefined when it is not that shape (an image, a notebook). */
function loggedRead(useResult: any): LoggedRead | undefined {
  const f = useResult?.type === 'text' ? useResult.file : undefined;
  const isLine = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  if (!f || typeof f.content !== 'string' || !isLine(f.startLine) || f.startLine < 1 || !isLine(f.numLines) || !isLine(f.totalLines)) {
    return undefined;
  }
  return { start: f.startLine, lines: f.numLines, total: f.totalLines, ...(f.truncatedByTokenCap ? {} : { content: f.content }) };
}

/** Whether the file could be what each Read saw: as many lines, and the same text in the lines read. */
function fitsReads(text: string, reads: readonly LoggedRead[] | undefined): boolean {
  if (!reads?.length) {
    return true;
  }
  const lines = text.split('\n');
  return reads.every((r) => lines.length === r.total && (r.content === undefined || lines.slice(r.start - 1, r.start - 1 + r.lines).join('\n') === r.content));
}

/**
 * A path as a key that is the same for every spelling of it: Claude Code's calls name a Windows file `C:/a/b.ts` or
 * `C:\a\b.ts`, and its notes that a file changed name it `C:\a\b.ts`. Windows paths are matched without case.
 */
export function fileKey(path: string): string {
  return /^[A-Za-z]:[\\/]|^\\\\/.test(path) ? nodePath.win32.normalize(path).toLowerCase() : nodePath.posix.normalize(path);
}

/** A user record that is a prompt (or anything else typed, or added between turns), rather than tool results. */
function isPrompt(r: any): boolean {
  const content = r.message?.content;
  return !r.isMeta && (typeof content === 'string' || (Array.isArray(content) && !content.some((p: any) => p?.type === 'tool_result')));
}

/** Tools that run a command, which may change any file. */
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** Tools that start a subagent, whose changes are in its own log. */
const AGENT_TOOLS = new Set(['Agent', 'Task']);

/** A git command that changes the working tree. */
const GIT_CHANGES_FILES = /\bgit\b[^\n|;&]*?\s(?:switch|checkout|pull|merge|rebase|reset|stash|restore|am|apply|cherry-pick|revert)\b/i;

/**
 * A command that changes no file in the working tree, as the start of each part of a shell command. Anything that
 * runs code or hooks (node, npm, `git commit`) is left out.
 */
const READS_ONLY =
  /^(?:cd|pwd|echo|printf|cat|head|tail|less|more|grep|egrep|fgrep|rg|wc|cut|sort\b(?!.*\s-o)|uniq|tr|nl|jq|ls|dir|stat|file|diff|cmp|type|findstr|which|where|test|true|false|sleep|date|basename|dirname|realpath|sed\s+-n\b(?!.*\s-i)|get-content|gc|select-string|sls|get-childitem|gci|test-path|get-item|git\s+(?:diff|log|show|status|blame|add|grep|ls-files|rev-parse|branch|fetch|cat-file|push)|gh\s+(?:pr\s+(?:create|view|checks|list|diff|comment|edit)|issue|api|run))(?:\s|$)/i;

/**
 * Whether a shell command only reads: with quoted text and heredoc bodies left out, each of its parts (split at `&&`,
 * `||`, `;`, `|` and line ends) starts with a command of READS_ONLY, and nothing is written with `>` except to the null
 * device.
 */
function readsOnly(command: string): boolean {
  const bare = command
    .replace(/<<-?\s*['"]?(\w+)['"]?([^\n]*)\n[\s\S]*?\n\s*\1(?=\s|$)/g, '<<$2')
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''")
    .replace(/\d?>&\d|\d?>\s*(?:\/dev\/null|\$null|nul)(?=\s|$)/gi, '');
  return (
    !bare.includes('>') &&
    bare
      .split(/&&|\|\||[;|\n]/)
      .map((part) => part.trim())
      .every((part) => !part || part === ')' || READS_ONLY.test(part))
  );
}

/**
 * The files of `keys` (fileKey) a shell command may change: all of them for a git command that changes the working
 * tree, else those it names by file name, unless it only reads.
 */
function shellScope(command: unknown, keys: Iterable<string>): 'all' | Set<string> {
  if (typeof command !== 'string') {
    return new Set();
  }
  if (GIT_CHANGES_FILES.test(command)) {
    return 'all';
  }
  if (readsOnly(command)) {
    return new Set();
  }
  const lower = command.toLowerCase();
  return new Set([...keys].filter((key) => lower.includes(key.split(/[\\/]/).pop()!.toLowerCase())));
}

/** The text of a `<task-notification>` (Claude Code's word that a background agent or command ended), or undefined. */
function notification(r: any): string | undefined {
  const text = r?.type === 'attachment' ? r.attachment?.type === 'queued_command' && r.attachment.prompt : r?.type === 'user' && r.message?.content;
  return typeof text === 'string' && text.includes('<task-notification>') ? text : undefined;
}

/** The ids a task notification names: the tool call that started the task, and the task's own id. */
function notifiedIds(text: string): string[] {
  return [...text.matchAll(/<(?:task-id|tool-use-id)>([^<]*)<\/(?:task-id|tool-use-id)>/g)].map((m) => m[1]);
}

/**
 * The id of the background task a tool result says it started (a subagent or shell command run in the background), or
 * undefined for a call that ran to its end. Only a record holding this one result says which.
 */
function backgroundTask(r: any, results: number): string | undefined {
  const u = results === 1 ? r.toolUseResult : undefined;
  if (u?.status === 'async_launched' || u?.isAsync === true) {
    return typeof u.agentId === 'string' ? u.agentId : '';
  }
  return typeof u?.backgroundTaskId === 'string' ? u.backgroundTaskId : undefined;
}

/** Whether a record shows another Claude Code session in touch with this one: a message from one, or one sent. */
function fromPeer(r: any): boolean {
  return r?.origin?.kind === 'peer' || (r?.type === 'assistant' && Array.isArray(r.message?.content) && r.message.content.some((p: any) => p?.type === 'tool_use' && p.name === 'SendMessage'));
}

/**
 * The log's records this reads, parsed, one at a time in order: by default tool calls and results, prompts, and the
 * attachments it uses; only lines `wanted` matches are parsed.
 */
function* recordsOf(logText: string, wanted = /"(?:tool_use|user|edited_text_file|queued_command|peer)"/): Generator<any> {
  let start = 0;
  while (start < logText.length) {
    let end = logText.indexOf('\n', start);
    if (end === -1) {
      end = logText.length;
    }
    const line = logText.slice(start, end);
    start = end + 1;
    if (!wanted.test(line)) {
      continue;
    }
    let r: any;
    try {
      r = JSON.parse(line.trim());
    } catch {
      continue; // A line that is not JSON changes nothing.
    }
    if (r && typeof r === 'object') {
      yield r;
    }
  }
}

/** Whether the log shows another session in touch with this one (fromPeer), anywhere in it. */
function hasPeer(logText: string): boolean {
  for (const r of recordsOf(logText, /"peer"|"SendMessage"/)) {
    if (fromPeer(r)) {
      return true;
    }
  }
  return false;
}

/**
 * What happened to the given files in a Claude Code log, by path (fileKey): every Edit, MultiEdit and Write of them,
 * in the order the log has them, and the Reads between. A change whose result record holds other results too, or has
 * no `toolUseResult`, is listed with only its id: it may have changed the file. Such a Read is left out, as are failed
 * calls.
 *
 * `outside` marks where something else may have changed the file, so no rebuild crosses it:
 * - Claude Code's note that the file changed on disk (an `edited_text_file` attachment). It writes one when it sees
 *   that a file Claude has read or written was changed by anything else, but not for every such change: a shell
 *   command can change a file with no note, so the shell commands below are barriers too.
 * - A prompt, for all files: between turns the user may edit them, and a resumed session is a new process, which has
 *   no record of what Claude read before and so writes no such note. A prompt queued during a turn counts too.
 * - While something else runs that may change the file, every call is fenced off from the next, and its start and end
 *   are barriers: a subagent (its edits are in its own log) for all files, from its call until its result, or for one
 *   run in the background until Claude Code's notification that it ended; a git command that changes the working tree,
 *   for all files; and any other shell command, for the files it names.
 * - Another session in touch with this one (a message from one, or one sent with SendMessage), for the whole log:
 *   it may work in the same folder at any time.
 * A task still running at the end of the log is a barrier there, so the disk is not used.
 */
export function fileHistoriesInLog(logText: string, paths: ReadonlySet<string>): Map<string, FileHistory> {
  const out = new Map<string, FileHistory>([...paths].map((path) => [fileKey(path), { steps: [], reads: [[]] }]));
  const calls = new Map<string, { name: string; path: string }>();
  const done = new Set<string>();
  // What runs now that may change files, by the tool call that started it, and its background task id when it has one.
  const running = new Map<string, 'all' | Set<string>>();
  const taskOf = new Map<string, string>();
  const outside = (scope: 'all' | Set<string> | FileHistory = 'all') => {
    const hs = scope === 'all' ? [...out.values()] : scope instanceof Set ? [...scope].map((key) => out.get(key)!) : [scope];
    for (const h of hs) {
      // Two in a row with nothing read between say no more than one.
      if (h.steps[h.steps.length - 1] !== 'outside' || h.reads[h.steps.length].length) {
        h.steps.push('outside');
        h.reads.push([]);
      }
    }
  };
  const busy = (key: string) => [...running.values()].some((scope) => scope === 'all' || scope.has(key));
  const start = (id: string, scope: 'all' | Set<string>) => {
    if (scope === 'all' || scope.size) {
      outside(scope);
      running.set(id, scope);
    }
  };
  const end = (id: string) => {
    const scope = running.get(id);
    if (scope) {
      running.delete(id);
      outside(scope);
    }
  };
  if (hasPeer(logText)) {
    start('', 'all');
  }
  for (const r of recordsOf(logText)) {
    const note = notification(r);
    if (note) {
      for (const id of notifiedIds(note)) {
        end(taskOf.get(id) ?? id);
      }
    }
    if (r.type === 'attachment') {
      const a = r.attachment;
      const h = a?.type === 'edited_text_file' && typeof a.filename === 'string' ? out.get(fileKey(a.filename)) : undefined;
      if (h) {
        outside(h);
      } else if (a?.type === 'queued_command' && !note) {
        outside();
      }
      continue;
    }
    const content = r.message?.content;
    if (r.type === 'user' && isPrompt(r)) {
      outside();
      continue;
    }
    if (!Array.isArray(content)) {
      continue;
    }
    if (r.type === 'assistant') {
      for (const p of content) {
        if (p?.type !== 'tool_use' || typeof p.name !== 'string' || typeof p.id !== 'string') {
          continue;
        }
        const path = PATCH_TOOLS.has(p.name) || p.name === 'Read' ? filePathOf(p.input) : undefined;
        if (path && out.has(fileKey(path))) {
          calls.set(p.id, { name: p.name, path: fileKey(path) });
        } else if (AGENT_TOOLS.has(p.name)) {
          start(p.id, 'all');
        } else if (SHELL_TOOLS.has(p.name)) {
          start(p.id, shellScope(p.input?.command, out.keys()));
        }
      }
      continue;
    }
    const results = content.filter((p: any) => p?.type === 'tool_result');
    for (const p of results) {
      if (typeof p.tool_use_id !== 'string') {
        continue;
      }
      if (running.has(p.tool_use_id)) {
        const task = p.is_error ? undefined : backgroundTask(r, results.length);
        if (task === undefined) {
          end(p.tool_use_id);
        } else if (task) {
          taskOf.set(task, p.tool_use_id);
        }
        continue;
      }
      const call = calls.get(p.tool_use_id);
      const history = call && out.get(call.path);
      if (!call || !history || p.is_error || done.has(p.tool_use_id)) {
        continue;
      }
      done.add(p.tool_use_id);
      if (busy(call.path)) {
        outside(history);
      }
      if (call.name === 'Read') {
        const read = results.length === 1 ? loggedRead(r.toolUseResult) : undefined;
        if (read) {
          history.reads[history.steps.length].push(read);
        }
      } else {
        history.steps.push(results.length === 1 ? loggedChange(p.tool_use_id, call.name, r.toolUseResult) : { id: p.tool_use_id });
        history.reads.push([]);
      }
    }
  }
  for (const scope of running.values()) {
    outside(scope);
  }
  return out;
}

/** The agent id of a subagent's log (`isSidechain` records), empty for one that does not say it, or undefined for a session's own log. */
export function subagentOf(logText: string): string | undefined {
  for (const r of recordsOf(logText.slice(0, 200_000))) {
    if (r.isSidechain === true) {
      return typeof r.agentId === 'string' ? r.agentId : '';
    }
    if (r.isSidechain === false) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Whether the subagent `agentId` ran alone, as its parent session's log shows: nothing else that may change a file (an
 * Edit or Write, a shell command, another subagent) ran from the call that started it until its end (its result, or
 * for one run in the background, Claude Code's notification that it ended), and no other session was in touch. Its own
 * log cannot show any of that. False when the parent's log does not have the call.
 */
export function ranAlone(parentText: string, agentId: string): boolean {
  if (!agentId || hasPeer(parentText)) {
    return false;
  }
  // When each call that may change a file ran, by record index; a task still running at the end runs to Infinity.
  const spans = new Map<string, [number, number]>();
  const taskOf = new Map<string, string>();
  let mine: string | undefined;
  let i = -1;
  for (const r of recordsOf(parentText)) {
    i++;
    const note = notification(r);
    for (const id of note ? notifiedIds(note) : []) {
      const span = spans.get(taskOf.get(id) ?? id);
      if (span && span[1] === Infinity) {
        span[1] = i;
      }
    }
    const content = r.message?.content;
    if (!Array.isArray(content)) {
      continue;
    }
    if (r.type === 'assistant') {
      for (const p of content) {
        if (p?.type === 'tool_use' && typeof p.id === 'string' && (PATCH_TOOLS.has(p.name) || SHELL_TOOLS.has(p.name) || AGENT_TOOLS.has(p.name))) {
          spans.set(p.id, [i, Infinity]);
        }
      }
      continue;
    }
    const results = content.filter((p: any) => p?.type === 'tool_result');
    for (const p of results) {
      const span = typeof p.tool_use_id === 'string' ? spans.get(p.tool_use_id) : undefined;
      if (!span || span[1] !== Infinity) {
        continue;
      }
      if (results.length === 1 && r.toolUseResult?.agentId === agentId) {
        mine = p.tool_use_id;
      }
      const task = p.is_error ? undefined : backgroundTask(r, results.length);
      if (task) {
        taskOf.set(task, p.tool_use_id);
      } else if (task === undefined) {
        span[1] = i;
      }
    }
  }
  const own = mine === undefined ? undefined : spans.get(mine);
  return !!own && [...spans].every(([id, [from, to]]) => id === mine || to < own[0] || from > own[1]);
}

/**
 * The file as it was before the change `history.steps[k]`, rebuilt from the file's other logged changes, or undefined
 * when neither way below applies cleanly. The log has the whole file just before a change that has its `before`, just
 * after a Write, and where a Read read all of it. No rebuild crosses an `outside` step, and every state it passes
 * through must fit each Read logged there, which catches a change by something else that no hunk touches.
 *
 * Forward: from the nearest whole file the log has at or before the change, replay the changes in between; the change
 * itself must then fit the result.
 * Backward: from the nearest whole file the log has after the change, or else, when no `outside` step follows the
 * change, the file as it is on disk now (`disk`), undo the changes in between, last first; then replay them on the
 * result, which must give that file back exactly.
 */
export async function rebuildBefore(history: FileHistory, k: number, disk: () => Promise<string | undefined>): Promise<string | undefined> {
  const { steps, reads } = history;
  const change = (i: number) => {
    const c = steps[i];
    return c && c !== 'outside' ? c : undefined;
  };
  if (!change(k)) {
    return undefined;
  }
  // The file between steps s - 1 and s, when the log has it whole: a change's file before, a Write's file after, or a
  // Read of the whole file.
  const known = (s: number) => change(s)?.before ?? change(s - 1)?.after ?? reads[s]?.find((r) => r.start === 1 && r.lines === r.total && r.content !== undefined)?.content;
  const step = (t: string | undefined, i: number, reverse: boolean) => {
    const c = change(i);
    const out = t === undefined || !c ? undefined : replay(t, c, reverse);
    return out !== undefined && fitsReads(out, reads[reverse ? i : i + 1]) ? out : undefined;
  };

  let s = k;
  while (known(s) === undefined && s > 0 && change(s - 1)) {
    s--;
  }
  let t = known(s);
  if (t !== undefined && fitsReads(t, reads[s])) {
    for (let i = s; i < k && t !== undefined; i++) {
      t = step(t, i, false);
    }
    // The change itself must fit the file rebuilt: the true file before it always does, and one changed since by
    // something the log does not show often does not.
    if (t !== undefined && replay(t, change(k)!, false) !== undefined) {
      return t;
    }
  }

  s = k + 1;
  while (known(s) === undefined && s < steps.length && change(s)) {
    s++;
  }
  let end = known(s);
  if (end === undefined && s === steps.length) {
    end = await disk();
  }
  if (end === undefined || !fitsReads(end, reads[s])) {
    return undefined;
  }
  t = end;
  for (let i = s - 1; i >= k && t !== undefined; i--) {
    t = step(t, i, true);
  }
  let check = t;
  for (let i = k; i < s && check !== undefined; i++) {
    check = replay(check, change(i)!, false);
  }
  return t !== undefined && check === end ? t : undefined;
}

/** Slack for file times, in ms: a file system can keep them as coarsely as every 2 seconds (FAT). */
const MTIME_SLACK = 2000;

/**
 * The file now, as the log's text has it (Claude Code logs a file with `\r\n` line ends with `\n` ones), when it was
 * last written no later than the log (`logTime`, ms): a file written since was changed by something after the session
 * last did anything. Undefined then, and for a path that is not absolute or a file that cannot be read.
 */
async function readDisk(path: string, logTime: number): Promise<string | undefined> {
  if (!nodePath.isAbsolute(path)) {
    return undefined;
  }
  try {
    if ((await fs.stat(path)).mtimeMs > logTime + MTIME_SLACK) {
      return undefined;
    }
    return (await fs.readFile(path, 'utf8')).replace(/\r\n/g, '\n');
  } catch {
    return undefined;
  }
}

/**
 * Each file as it was before the call, in the order given, for calls whose `originalFile` the log left out, rebuilt
 * from what the log at `logFile` (read once) has of the same file as rebuildBefore does, the disk being the file at the
 * path the call names, if it has not been written since the log was. Undefined for none given, a call that is not a
 * logged Edit, MultiEdit or Write, or one neither way rebuilds.
 *
 * A subagent's log (`<session>/subagents/agent-<id>.jsonl`) is used only when its parent session's log
 * (`<session>.jsonl`) shows that it ran alone (ranAlone): its own log does not show what ran beside it.
 */
export async function rebuildFilesBefore(logFile: string, calls: readonly (ToolPart | undefined)[]): Promise<(string | undefined)[]> {
  const paths = calls.map((call) => (call?.id && PATCH_TOOLS.has(call.name) ? filePathOf(call.args) : undefined));
  const wanted = new Set(paths.filter((p): p is string => !!p));
  if (!wanted.size) {
    return calls.map(() => undefined);
  }
  let histories: Map<string, FileHistory>;
  let logTime: number;
  try {
    logTime = (await fs.stat(logFile)).mtimeMs;
    const text = await fs.readFile(logFile, 'utf8');
    const agentId = subagentOf(text);
    if (agentId !== undefined && !ranAlone(await fs.readFile(nodePath.dirname(nodePath.dirname(logFile)) + '.jsonl', 'utf8'), agentId)) {
      return calls.map(() => undefined);
    }
    histories = fileHistoriesInLog(text, wanted);
  } catch {
    return calls.map(() => undefined);
  }
  const disk = new Map<string, Promise<string | undefined>>();
  const diskOf = (path: string) => () => {
    if (!disk.has(path)) {
      disk.set(path, readDisk(path, logTime));
    }
    return disk.get(path)!;
  };
  return Promise.all(
    calls.map((call, i) => {
      const path = paths[i];
      const history = path ? histories.get(fileKey(path)) : undefined;
      return history && path ? rebuildBefore(history, history.steps.findIndex((c) => c !== 'outside' && c.id === call?.id), diskOf(path)) : undefined;
    }),
  );
}
