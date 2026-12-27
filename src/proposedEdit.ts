// What an Edit, MultiEdit or Write permission request would make of its file, and the input that allows the user's own
// version of it instead (SA-123: View diff and Edit, then allow on a Chat here card). No VS Code imports, so it can be
// unit-tested with plain Node.

import { writeTargets } from './copilotRuntime';
import { pathKey } from './diffPaths';

/** The tools whose permission cards offer View diff and Edit, then allow. */
export const DIFF_TOOLS: ReadonlySet<string> = new Set(['Edit', 'MultiEdit', 'Write']);

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The file a card's diff is of: the request's `file_path`, for a tool in DIFF_TOOLS. */
export function diffFile(toolName: string, input: Record<string, unknown>): string | undefined {
  const file = DIFF_TOOLS.has(toolName) ? str(input.file_path) : undefined;
  return file || undefined;
}

/** One file of a Copilot CLI write request (SA-390), which carries whole texts rather than an edit to apply. */
export interface FileProposal {
  /** The file as it is on disk now: for a move, the path it moves from. */
  file: string;
  /** Its text when Copilot planned the change. None for a new file. */
  before?: string;
  /** Its text after the change: empty when the change deletes it. */
  after: string;
}

/**
 * The files a Copilot CLI write request changes: its `fileEdits`, each a `before` and an `after` of `{ path, content }`,
 * one of them missing for a new or a deleted file. Copilot CLI leaves `fileEdits` out when it has no complete text (a
 * file that is not UTF-8, say); a new file may then still have `newFileContents`. None when it sent neither, when any
 * entry has a shape not known here, or when the request's own diff names another file too, so that View diff never shows
 * fewer files than that diff.
 */
export function copilotFiles(ask: Record<string, unknown>): FileProposal[] | undefined {
  if (ask.kind !== 'write') {
    return undefined;
  }
  const side = (v: unknown): { path: string; content: string } | undefined => {
    const s = v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
    const path = str(s?.path);
    const content = str(s?.content);
    return path?.trim() && content !== undefined ? { path, content } : undefined;
  };
  const { paths, inDiff, unread } = writeTargets(ask);
  if (Array.isArray(ask.fileEdits) && ask.fileEdits.length) {
    const files: FileProposal[] = [];
    const listed = new Set<string>();
    for (const raw of ask.fileEdits) {
      const e = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const before = side(e.before);
      const after = side(e.after);
      if ((!before && !after) || (e.before != null && !before) || (e.after != null && !after)) {
        return undefined;
      }
      [before, after].forEach((s) => s && listed.add(pathKey(s.path)));
      files.push({ file: (before ?? after!).path, ...(before ? { before: before.content } : {}), after: after?.content ?? '' });
    }
    return !unread && inDiff.every((p) => listed.has(pathKey(p))) ? files : undefined;
  }
  const file = str(ask.fileName);
  const contents = str(ask.newFileContents);
  return file?.trim() && contents !== undefined && paths.length === 1 && !unread ? [{ file, after: contents }] : undefined;
}

/** What a Copilot CLI write would make of a file that holds `current` now (undefined when it is missing). */
export function copilotProposal(p: FileProposal, current: string | undefined): Proposal {
  const problem =
    p.before === undefined
      ? current === undefined
        ? undefined
        : 'the file already exists, and Copilot planned it as a new one'
      : current === undefined
        ? 'the file does not exist any more'
        : lf(current) !== lf(p.before)
          ? 'the file has changed since Copilot planned this'
          : undefined;
  return { content: p.after, problem };
}

/** The file as the call would leave it, and why the call would not apply as proposed, when it would not. */
export interface Proposal {
  content: string;
  problem?: string;
}

const lf = (s: string) => s.replace(/\r\n/g, '\n');

function count(text: string, part: string): number {
  return part ? text.split(part).length - 1 : 0;
}

/**
 * One Edit's old_string replaced by its new_string, as Claude Code's Edit does it: the text must be in the file, once
 * unless `all`. An empty old_string writes a new file, which only works for a file that is missing or empty.
 */
function applyEdit(text: string | undefined, oldText: string, newText: string, all: boolean): { text: string; problem?: string } {
  if (!oldText) {
    return text ? { text, problem: 'the file already exists, and the edit would create it' } : { text: newText };
  }
  if (text === undefined) {
    return { text: '', problem: 'the file does not exist' };
  }
  if (oldText === newText) {
    return { text, problem: 'it changes nothing' };
  }
  const n = count(text, oldText);
  if (!n) {
    return { text, problem: 'the text it replaces is not in the file' };
  }
  if (n > 1 && !all) {
    return { text, problem: `the text it replaces is in the file ${n} times, and it replaces only one` };
  }
  if (all) {
    return { text: text.split(oldText).join(newText) };
  }
  const at = text.indexOf(oldText);
  return { text: text.slice(0, at) + newText + text.slice(at + oldText.length) };
}

/**
 * What the file would hold once the call ran: `current` (undefined for a missing file) with the Edit or each MultiEdit
 * edit applied, or the Write's content. A file with CRLF line ends is matched with LF ones, as Claude Code's Edit does,
 * and keeps CRLF. An edit that would fail (its text not in the file, say) is left out and named in `problem`; the
 * content is then what the others make of the file. Undefined for any other tool.
 */
export function proposedContent(toolName: string, input: Record<string, unknown>, current: string | undefined): Proposal | undefined {
  if (toolName === 'Write') {
    return { content: str(input.content) ?? '' };
  }
  const edits =
    toolName === 'Edit'
      ? [input]
      : toolName === 'MultiEdit' && Array.isArray(input.edits)
        ? input.edits.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
        : undefined;
  if (!edits) {
    return undefined;
  }
  const crlf = !!current?.includes('\r\n');
  let text = current === undefined ? undefined : lf(current);
  const problems: string[] = [];
  edits.forEach((e, i) => {
    const done = applyEdit(text, lf(str(e.old_string) ?? ''), lf(str(e.new_string) ?? ''), e.replace_all === true);
    if (done.problem) {
      problems.push(edits.length > 1 ? `edit ${i + 1} of ${edits.length}: ${done.problem}` : done.problem);
    } else {
      text = done.text;
    }
  });
  const content = text ?? '';
  return { content: crlf ? content.replace(/\n/g, '\r\n') : content, problem: problems.length ? problems.join('; ') : undefined };
}

/** How many lines the span search below adds one at a time before it widens by doubling. */
const MAX_EXACT_LINES = 32;

function unique(text: string, part: string): boolean {
  const first = part ? text.indexOf(part) : -1;
  return first >= 0 && text.indexOf(part, first + 1) < 0;
}

/** Where each line of `text` starts, then text.length: line k is [starts[k], starts[k + 1]), its "\n" included. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    starts.push(i + 1);
  }
  if (starts[starts.length - 1] !== text.length) {
    starts.push(text.length);
  }
  return starts;
}

/**
 * The smallest run of whole lines of `text` (each with its "\n", where it has one) that holds [start, end), is not
 * empty, and occurs once in `text`. It starts as the lines the range touches (for an empty range at the start of a
 * line, none), then grows a line at a time on either side, every split of each count tried, up to MAX_EXACT_LINES;
 * past that, by doubling on both sides, which is not always the smallest but stays fast on a long, repetitive file. The
 * whole text always qualifies, unless it is empty. Whole lines read as code in Claude's tool row, never end a line
 * part-way (where Claude Code might trim trailing spaces), and never split a character.
 */
export function uniqueSpan(text: string, start: number, end: number): [number, number] {
  const starts = lineStarts(text);
  const n = starts.length - 1;
  let first = 0;
  while (first < n && starts[first + 1] <= start) {
    first++;
  }
  let last = first;
  while (last < n && starts[last] < end) {
    last++;
  }
  for (let w = 0; w <= MAX_EXACT_LINES; w++) {
    for (let down = 0; down <= w; down++) {
      const s = first - (w - down);
      const e = last + down;
      if (s >= 0 && e <= n && s < e && unique(text, text.slice(starts[s], starts[e]))) {
        return [starts[s], starts[e]];
      }
    }
  }
  for (let pad = MAX_EXACT_LINES * 2; ; pad *= 2) {
    const s = Math.max(0, first - pad);
    const e = Math.min(n, last + pad);
    if ((s === 0 && e === n) || unique(text, text.slice(starts[s], starts[e]))) {
      return [starts[s], starts[e]];
    }
  }
}

/**
 * What Allow with my edits sends: the call with the user's version as its `input`, or, for an Edit or MultiEdit the
 * user edited back to the file as it is, `kept`: there is nothing to change, so the card is denied with KEPT_MESSAGE.
 */
export type EditedAnswer = { input: Record<string, unknown> } | { kept: true };

/** What Claude is told when the user edited a proposed change back to the file as it is (kept with the deny messages). */
export { KEPT_MESSAGE } from './denyMessages';

/**
 * The input that allows the call with the user's `edited` version of the file instead of Claude's `proposed` one.
 * Edited text the same as the proposal (line ends aside) gives `input` back unchanged. Write gets `content`. Edit and
 * MultiEdit get one edit on the same file: `old_string` is the smallest run of whole lines of `current` (the file as the
 * diff showed it) that covers every change and occurs once in it, and `new_string` what the edited text has there, both
 * with LF line ends, as Claude Code matches them. MultiEdit keeps its own shape, `edits` holding that one edit, since the
 * reply goes to the tool that asked. A missing or empty file gets an old_string of "", which writes it. Edited text the
 * same as `current` is `kept` for Edit and MultiEdit, whose tool rejects an old_string equal to its new_string.
 */
export function editedInput(
  toolName: string,
  input: Record<string, unknown>,
  current: string | undefined,
  proposed: string,
  edited: string,
): EditedAnswer {
  if (edited === proposed || lf(edited) === lf(proposed)) {
    return { input };
  }
  if (toolName === 'Write') {
    return { input: { ...input, content: edited } };
  }
  const before = lf(current ?? '');
  const after = lf(edited);
  if (after === before) {
    return { kept: true };
  }
  let oldText = '';
  let newText = after;
  if (before) {
    let p = 0;
    const max = Math.min(before.length, after.length);
    while (p < max && before[p] === after[p]) {
      p++;
    }
    // Back to the start of the line the change begins on, so the suffix match below cannot eat into that line.
    p = p > 0 ? before.lastIndexOf('\n', p - 1) + 1 : 0;
    let s = 0;
    while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) {
      s++;
    }
    const [from, to] = uniqueSpan(before, p, before.length - s);
    oldText = before.slice(from, to);
    newText = after.slice(from, after.length - (before.length - to));
  }
  if (toolName === 'MultiEdit') {
    return { input: { file_path: input.file_path, edits: [{ old_string: oldText, new_string: newText }] } };
  }
  const out: Record<string, unknown> = { ...input, old_string: oldText, new_string: newText };
  if ('replace_all' in out) {
    out.replace_all = false;
  }
  return { input: out };
}
