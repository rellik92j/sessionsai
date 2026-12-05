// Reads a file as it was before a Claude Code edit back out of the session's log, when a diff needs it (SA-166).
// The parser keeps only where it is (FileBeforeRef): `originalFile` is the whole file, on every edit.
// No VS Code imports here so it can be unit-tested with plain Node.

import { promises as fs } from 'fs';
import { DIFF_TOOLS, proposedContent } from './proposedEdit';
import { LogRecordRef, originalFileOf, PatchHunk, patchHunks, TranscriptEntry, TranscriptPart } from './sessionParser';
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

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Whether a log record is `call`'s result record. Its one tool result's `tool_use_id` is the call's id; a record with
 * no tool_use_id at all (a shape this does not know) is the call's only when its `toolUseResult.filePath` is the call's
 * file. A record with several tool results says nothing about which call its `toolUseResult` is for (as the parser
 * reads it), so it is no call's.
 */
function isResultOf(r: Record<string, unknown>, call: ToolPart): boolean {
  const content = isRecord(r.message) && Array.isArray(r.message.content) ? r.message.content : [];
  const results = content.filter((p) => isRecord(p) && p.type === 'tool_result') as Record<string, unknown>[];
  if (results.some((p) => typeof p.tool_use_id === 'string')) {
    return results.length === 1 && !!call.id && results[0].tool_use_id === call.id;
  }
  const u = r.toolUseResult;
  const file = isRecord(u) && typeof u.filePath === 'string' ? u.filePath.trim() : '';
  return !!file && file === filePathOf(call.args);
}

/**
 * The record on the log line `ref` names, from that line's text, when it is still `call`'s result record: the same
 * uuid, when the ref has one, and the call's result (isResultOf). Undefined when it is not (the log was rewritten), so
 * another call's result or file before is never read as this one's.
 */
function resultRecordFromLogLine(lineText: string, ref: LogRecordRef, call: ToolPart): Record<string, unknown> | undefined {
  let r: unknown;
  try {
    // trim, as numberedRecords does: a byte-order mark on line 0, a `\r` from CRLF line ends.
    r = JSON.parse(lineText.trim());
  } catch {
    return undefined;
  }
  if (!isRecord(r) || (ref.uuid !== undefined && r.uuid !== ref.uuid) || !isResultOf(r, call)) {
    return undefined;
  }
  return r;
}

/**
 * The file as it was before each call's edit (`fileBefore`), in the order given, read from the log at `logFile` (the
 * session's, or a subagent run's for its own transcript) with one read however many there are: empty for a call that
 * created the file; undefined for none given, a call the log does not have it for, a line that no longer holds that
 * call's result (the log was rewritten), or a log that cannot be read.
 */
export async function readFilesBefore(logFile: string, calls: readonly (ToolPart | undefined)[]): Promise<(string | undefined)[]> {
  const lines = calls.flatMap((call) => (call?.fileBefore && 'line' in call.fileBefore ? [call.fileBefore.line] : []));
  let text: Map<number, string>;
  try {
    text = await readLines(logFile, lines);
  } catch {
    text = new Map();
  }
  return calls.map((call) => {
    const ref = call?.fileBefore;
    if (!call || !ref) {
      return undefined;
    }
    if ('created' in ref) {
      return '';
    }
    const line = text.get(ref.line);
    const r = line === undefined ? undefined : resultRecordFromLogLine(line, ref, call);
    return r && originalFileOf(r.toolUseResult);
  });
}

/** The file as it was just before this Edit, MultiEdit or Write (`originalFile`), or undefined when the log lacks it. */
export async function readFileBefore(logFile: string, call: ToolPart): Promise<string | undefined> {
  return (await readFilesBefore(logFile, [call]))[0];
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
 * Each file as it was before the session's first change of it, in the order given, with one read of the log: empty
 * for a file the session created; undefined when the session never changed it, or the log does not have the file as
 * it was before that first change (a file of 10,000 characters or more, older Claude Code, another tool).
 */
export async function readFilesBeforeSession(logFile: string, entries: readonly TranscriptEntry[], paths: readonly string[]): Promise<(string | undefined)[]> {
  return readFilesBefore(
    logFile,
    paths.map((path) => firstChangeOf(entries, path)),
  );
}

/** The file as it was before the session's first change of it; see readFilesBeforeSession. */
export async function readFileBeforeSession(logFile: string, entries: readonly TranscriptEntry[], path: string): Promise<string | undefined> {
  return (await readFilesBeforeSession(logFile, entries, [path]))[0];
}

// ---------- one edit as a diff (SA-168) ----------

/** The two sides of one edit's diff, and whether they are the changed text alone (`span`) rather than the whole file. */
export interface EditSides {
  before: string;
  after: string;
  span: boolean;
}

/** What stands between two hunks, or two edits of a MultiEdit, on both sides of a diff of the changed text alone. */
const BETWEEN = '⋯';

/**
 * Whether a tool row offers to open its change in VS Code's diff editor: an Edit, MultiEdit or Write (or another
 * source's call with a replaced and replacement text) on a named file, with an id to ask for it by, that did not fail.
 */
export function canOpenEditDiff(p: ToolPart): boolean {
  return !!p.id && !p.result?.isError && !!filePathOf(p.args) && (DIFF_TOOLS.has(p.name) || !!p.diff);
}

/**
 * `call`'s result record's `toolUseResult`, from the text of the line `ref` names, or undefined when that line is not
 * the call's result record any more (resultRecordFromLogLine).
 */
function useResultFromLogLine(lineText: string, ref: LogRecordRef, call: ToolPart): Record<string, unknown> | undefined {
  const r = resultRecordFromLogLine(lineText, ref, call);
  return r && isRecord(r.toolUseResult) ? r.toolUseResult : undefined;
}

/**
 * What the call ran with, whole: its result's `oldString`/`newString` (Edit), `content` (Write) or `edits`
 * (MultiEdit), which are what was applied, the user's version included (SA-157); otherwise its input as the transcript
 * kept it, when that is whole (a cut input is not JSON any more).
 */
function ranWith(call: ToolPart, u: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (u) {
    if (call.name === 'Write' && typeof u.content === 'string') {
      return { content: u.content };
    }
    if (call.name === 'Edit' && typeof u.oldString === 'string' && typeof u.newString === 'string') {
      return { old_string: u.oldString, new_string: u.newString, replace_all: u.replaceAll === true };
    }
    if (call.name === 'MultiEdit' && Array.isArray(u.edits)) {
      return { edits: u.edits };
    }
  }
  try {
    const input = JSON.parse(call.input);
    return isRecord(input) ? input : undefined;
  } catch {
    return undefined;
  }
}

/** The lines of logged hunks before and after, context on both sides, with BETWEEN between hunks. */
function hunkSides(hunks: readonly PatchHunk[]): { before: string; after: string } {
  const a: string[] = [];
  const b: string[] = [];
  hunks.forEach((h, i) => {
    if (i) {
      a.push(BETWEEN);
      b.push(BETWEEN);
    }
    for (const line of h.lines) {
      if (line[0] === ' ' || line[0] === '-') {
        a.push(line.slice(1));
      }
      if (line[0] === ' ' || line[0] === '+') {
        b.push(line.slice(1));
      }
    }
  });
  return { before: a.length ? `${a.join('\n')}\n` : '', after: b.length ? `${b.join('\n')}\n` : '' };
}

/**
 * One edit's diff, from the call and its result record's `toolUseResult` (`u`, when the log has it):
 * - with the file before it (`originalFile`, or empty for a Write that created the file), the whole file before
 *   against the whole file after: the call applied to it (proposedContent, as Claude Code's Edit applies it), or the
 *   Write's content;
 * - otherwise the changed text alone (`span`): an Edit's old text against its new text, a MultiEdit's edits one after
 *   another, a Write's logged hunks, or the replaced and replacement text the transcript kept.
 * Undefined when there is nothing to show: a Write over a file the log has neither the file before nor hunks for.
 */
export function editSides(call: ToolPart, u: Record<string, unknown> | undefined): EditSides | undefined {
  const input = ranWith(call, u);
  const created = !!call.fileBefore && 'created' in call.fileBefore;
  const before = created ? '' : u && originalFileOf(u);
  if (before !== undefined && input) {
    const done = proposedContent(call.name, input, created ? undefined : before);
    if (done && !done.problem) {
      return { before, after: done.content, span: false };
    }
  }
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  if (input && call.name !== 'Write') {
    const oldText = str(input.old_string);
    const newText = str(input.new_string);
    if (oldText !== undefined && newText !== undefined) {
      return { before: oldText, after: newText, span: true };
    }
    if (Array.isArray(input.edits)) {
      const edits = input.edits.filter((e): e is Record<string, string> => isRecord(e) && typeof e.old_string === 'string' && typeof e.new_string === 'string');
      if (edits.length) {
        const join = (key: string) => edits.map((e) => e[key].replace(/\n$/, '')).join(`\n${BETWEEN}\n`);
        return { before: join('old_string'), after: join('new_string'), span: true };
      }
    }
  }
  const hunks = (u && patchHunks(u.structuredPatch)) ?? (call.patch?.length ? call.patch : undefined);
  if (call.name === 'Write' && hunks) {
    return { ...hunkSides(hunks), span: true };
  }
  if (call.diff) {
    return { before: call.diff.before, after: call.diff.after, span: true };
  }
  return undefined;
}

/** One edit's diff (editSides), reading its result record from the log at `logFile` when the call says where it is. */
export async function readEditSides(logFile: string, call: ToolPart): Promise<EditSides | undefined> {
  let u: Record<string, unknown> | undefined;
  const ref = call.resultRef;
  if (ref) {
    try {
      const line = (await readLines(logFile, [ref.line])).get(ref.line);
      u = line === undefined ? undefined : useResultFromLogLine(line, ref, call);
    } catch {
      // The log cannot be read: what the transcript kept is shown.
    }
  }
  return editSides(call, u);
}

/** The last part of a path, whichever separator it uses (a Windows session's log read elsewhere). */
const baseName = (file: string) => file.split(/[\\/]/).filter(Boolean).pop() ?? file;

/**
 * An edit's diff title: the file's name, which of the transcript's edits of it this is (by `calls`, the ones that offer
 * a diff, in order), and, when the diff is of the changed text alone, that it is.
 */
export function editDiffTitle(calls: readonly ToolPart[], call: ToolPart, span: boolean): string {
  const file = filePathOf(call.args) ?? '';
  const same = calls.filter((c) => filePathOf(c.args) === file);
  const n = same.indexOf(call) + 1;
  const which = n ? `, edit ${n} of ${same.length}` : '';
  return `${baseName(file)}${which}${span ? ', changed text only' : ''}`;
}

/** The calls of `entries` that offer a diff (canOpenEditDiff), in order. */
export function editDiffCalls(entries: readonly TranscriptEntry[]): ToolPart[] {
  return entries.flatMap((e) => e.parts.filter((p): p is ToolPart => p.kind === 'tool_use' && canOpenEditDiff(p)));
}

// ---------- a file's whole change in a session (SA-169) ----------

/**
 * Every change of each file the session changed, in order, by the file's path as the call named it: the tool calls
 * that wrote or edited it and did not fail, found as collectInsights finds a changed file (so the keys are FileTouch
 * paths) and firstChangeOf finds the first.
 */
export function changesByFile(entries: readonly TranscriptEntry[]): Map<string, ToolPart[]> {
  const out = new Map<string, ToolPart[]>();
  for (const e of entries) {
    if (e.role === 'user') {
      continue;
    }
    for (const p of e.parts) {
      if (p.kind === 'tool_use' && !p.result?.isError) {
        const access = fileAccess(p.name, p.args);
        const file = access && access !== 'read' ? filePathOf(p.args) : undefined;
        if (file) {
          const list = out.get(file);
          if (list) {
            list.push(p);
          } else {
            out.set(file, [p]);
          }
        }
      }
    }
  }
  return out;
}

/**
 * A file's whole change in a session: the file before the session's first change of it (empty when the session
 * created it) and as its last change left it. `outside`: the file the log has before some change is not what the
 * change before it left, so the file was changed from outside the session between them, and `after` has that too.
 */
export interface WholeChange {
  before: string;
  after: string;
  created: boolean;
  changes: number;
  outside: boolean;
}

/**
 * Why a file's whole change cannot be built from the log: it does not have the file before the session's first change
 * (`before`: a file of 10,000 characters or more, older Claude Code, Copilot CLI), or, after some change it does not
 * have the file before, that change no longer applies to what the changes before it left (`between`).
 */
export type WholeChangeGap = { missing: 'before' | 'between' };

/**
 * A file's whole change (WholeChange) from its changes in order (changesByFile) and each one's result record's
 * `toolUseResult` (`results[i]`, when the log has it). Each change whose log has the file before it (`originalFile`)
 * starts from that, so a change made from outside the session between two of its changes is kept, not a reason to
 * fail; one without it is applied to what the change before it left, as Claude Code's Edit applies it.
 */
export function wholeChange(calls: readonly ToolPart[], results: readonly (Record<string, unknown> | undefined)[]): WholeChange | WholeChangeGap {
  let before: string | undefined;
  let state = '';
  let outside = false;
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const u = results[i];
    const sides = editSides(call, u);
    if (sides && !sides.span) {
      if (i === 0) {
        before = sides.before;
      } else if (sides.before !== state) {
        outside = true;
      }
      state = sides.after;
      continue;
    }
    if (i === 0) {
      return { missing: 'before' };
    }
    const input = ranWith(call, u);
    const done = input && proposedContent(call.name, input, state);
    if (!done || done.problem) {
      return { missing: 'between' };
    }
    state = done.content;
  }
  if (before === undefined) {
    return { missing: 'before' };
  }
  const created = !!calls[0].fileBefore && 'created' in calls[0].fileBefore;
  return { before, after: state, created, changes: calls.length, outside };
}

/** A file's whole change (wholeChange), with its changes' result records read from the log at `logFile` in one read. */
export async function readWholeChange(logFile: string, calls: readonly ToolPart[]): Promise<WholeChange | WholeChangeGap> {
  return (await readWholeChanges(logFile, new Map([['', calls]]))).get('') ?? { missing: 'before' };
}

/**
 * Each file's whole change (wholeChange), by the keys of `byFile` (changesByFile), with every change's result record
 * read from the log at `logFile` in one read however many files there are.
 */
export async function readWholeChanges(logFile: string, byFile: ReadonlyMap<string, readonly ToolPart[]>): Promise<Map<string, WholeChange | WholeChangeGap>> {
  const lines = [...byFile.values()].flatMap((calls) => calls.flatMap((c) => (c.resultRef ? [c.resultRef.line] : [])));
  let text = new Map<number, string>();
  try {
    text = await readLines(logFile, lines);
  } catch {
    // The log cannot be read: what the transcript kept is used.
  }
  const out = new Map<string, WholeChange | WholeChangeGap>();
  for (const [file, calls] of byFile) {
    const results = calls.map((call) => {
      const ref = call.resultRef;
      const line = ref && text.get(ref.line);
      return ref && line !== undefined ? useResultFromLogLine(line, ref, call) : undefined;
    });
    out.set(file, calls.length ? wholeChange(calls, results) : { missing: 'before' });
  }
  return out;
}

/** A file's whole change's diff title: its name, where the left side is from, and how many changes the right has. */
export function wholeChangeTitle(file: string, change: WholeChange): string {
  const from = change.created ? 'new in the session' : 'before the session';
  const n = change.changes;
  return `${baseName(file)} (${from}) ↔ after its ${n === 1 ? 'change' : `${n} changes`}${change.outside ? ', with changes from outside the session between them' : ''}`;
}
