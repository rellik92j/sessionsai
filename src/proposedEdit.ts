// What an Edit, MultiEdit or Write permission request would make of its file, and the input that allows the user's own
// version of it instead (SA-123: View diff and Edit, then allow on a Chat here card). No VS Code imports, so it can be
// unit-tested with plain Node.

/** The tools whose permission cards offer View diff and Edit, then allow. */
export const DIFF_TOOLS: ReadonlySet<string> = new Set(['Edit', 'MultiEdit', 'Write']);

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The file a card's diff is of: the request's `file_path`, for a tool in DIFF_TOOLS. */
export function diffFile(toolName: string, input: Record<string, unknown>): string | undefined {
  const file = DIFF_TOOLS.has(toolName) ? str(input.file_path) : undefined;
  return file || undefined;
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

/** How far the span search below looks for the smallest unique span before it widens by doubling. */
const MAX_EXACT_WIDEN = 64;

function unique(text: string, part: string): boolean {
  const first = part ? text.indexOf(part) : -1;
  return first >= 0 && text.indexOf(part, first + 1) < 0;
}

/**
 * The smallest span of `text` that holds [start, end), is not empty, and occurs once in `text`: widened a character at
 * a time on either side, every split of each width tried, up to MAX_EXACT_WIDEN; past that, by doubling on both sides,
 * which is not always the smallest but stays fast on a long, repetitive file. The whole text always qualifies, unless
 * it is empty.
 */
export function uniqueSpan(text: string, start: number, end: number): [number, number] {
  for (let w = 0; w <= MAX_EXACT_WIDEN; w++) {
    for (let left = 0; left <= w; left++) {
      const s = start - left;
      const e = end + (w - left);
      if (s >= 0 && e <= text.length && unique(text, text.slice(s, e))) {
        return [s, e];
      }
    }
  }
  for (let pad = MAX_EXACT_WIDEN * 2; ; pad *= 2) {
    const s = Math.max(0, start - pad);
    const e = Math.min(text.length, end + pad);
    if ((s === 0 && e === text.length) || unique(text, text.slice(s, e))) {
      return [s, e];
    }
  }
}

/**
 * The input that allows the call with the user's `edited` version of the file instead of Claude's `proposed` one.
 * Edited text the same as the proposal (line ends aside) gives `input` back unchanged. Write gets `content`. Edit and
 * MultiEdit get one edit on the same file: `old_string` is the smallest span of `current` (the file as the diff showed
 * it) that covers every change and occurs once in it, and `new_string` what the edited text has there, both with LF line
 * ends, as Claude Code matches them. MultiEdit keeps its own shape, `edits` holding that one edit, since the reply goes
 * to the tool that asked. A missing or empty file gets an old_string of "", which writes it.
 */
export function editedInput(
  toolName: string,
  input: Record<string, unknown>,
  current: string | undefined,
  proposed: string,
  edited: string,
): Record<string, unknown> {
  if (edited === proposed || lf(edited) === lf(proposed)) {
    return input;
  }
  if (toolName === 'Write') {
    return { ...input, content: edited };
  }
  const before = lf(current ?? '');
  const after = lf(edited);
  let oldText = '';
  let newText = after;
  if (before) {
    let p = 0;
    const max = Math.min(before.length, after.length);
    while (p < max && before[p] === after[p]) {
      p++;
    }
    let s = 0;
    while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) {
      s++;
    }
    const [from, to] = uniqueSpan(before, p, before.length - s);
    oldText = before.slice(from, to);
    newText = after.slice(from, after.length - (before.length - to));
  }
  if (toolName === 'MultiEdit') {
    return { file_path: input.file_path, edits: [{ old_string: oldText, new_string: newText }] };
  }
  const out: Record<string, unknown> = { ...input, old_string: oldText, new_string: newText };
  if ('replace_all' in out) {
    out.replace_all = false;
  }
  return out;
}
