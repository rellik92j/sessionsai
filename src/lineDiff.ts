import { escapeHtml } from './format';
import { PatchHunk, TranscriptPart } from './sessionParser';

type ToolPart = Extract<TranscriptPart, { kind: 'tool_use' }>;

/**
 * One row of a line diff as the transcript draws it: a line the change kept (`context`), took out or put in, or a
 * `gap` between two hunks or two edits. The line numbers are the file's, in the file before (`oldLine`) and after
 * (`newLine`); a diff worked out from an edit's own text has none. `words` are the character ranges, [start, end), of
 * what changed within a removed line and the added line it pairs with.
 */
export interface DiffRow {
  kind: 'context' | 'removed' | 'added' | 'gap';
  text: string;
  oldLine?: number;
  newLine?: number;
  words?: Array<[number, number]>;
}

/** An edit's change, ready to draw: its rows, and what is not in them. */
export interface EditChange {
  rows: DiffRow[];
  /** The rows carry the file's line numbers. */
  numbered: boolean;
  /** Lines the parser left out of the logged patch (`patchOmitted`). */
  omittedLines?: number;
  /** Characters cut from the edit's text before it reached the transcript (it keeps 4,000 of a tool's input). */
  omittedChars?: number;
  /** A file that was created with no content: nothing to show but a note. */
  empty?: boolean;
}

/** Rows an expanded edit shows before it says how many more lines there are. */
export const MAX_DIFF_ROWS = 200;
/** Characters of line text it shows: the old Change pane showed up to 4,000 of the text before and 4,000 after. */
export const MAX_DIFF_TEXT = 8000;

/** One step of an edit script: an item both sequences have, or one only `a` (removed) or only `b` (added) has. */
export type EditStep = { op: '='; a: number; b: number } | { op: '-'; a: number } | { op: '+'; b: number };

/**
 * The shortest edit script from `a` to `b` (Myers' O(ND) algorithm), after setting aside the items both start and end
 * with. Undefined when it would take more than `maxEdits` removals and additions, so a large, unlike pair costs a
 * bounded amount of work; the caller then shows all of `a` removed and all of `b` added.
 */
export function diffSequences<T>(a: readonly T[], b: readonly T[], maxEdits = 1000): EditStep[] | undefined {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const middle = shortestScript(a, b, start, endA, start, endB, maxEdits);
  if (!middle) {
    return undefined;
  }
  const steps: EditStep[] = [];
  for (let i = 0; i < start; i++) {
    steps.push({ op: '=', a: i, b: i });
  }
  steps.push(...middle);
  for (let i = 0; endA + i < a.length; i++) {
    steps.push({ op: '=', a: endA + i, b: endB + i });
  }
  return steps;
}

function shortestScript<T>(a: readonly T[], b: readonly T[], a0: number, a1: number, b0: number, b1: number, maxEdits: number): EditStep[] | undefined {
  const n = a1 - a0;
  const m = b1 - b0;
  if (!n || !m) {
    const steps: EditStep[] = [];
    for (let i = a0; i < a1; i++) {
      steps.push({ op: '-', a: i });
    }
    for (let j = b0; j < b1; j++) {
      steps.push({ op: '+', b: j });
    }
    return steps;
  }
  const max = Math.min(n + m, maxEdits);
  const off = max + 1;
  // v[off + k]: the furthest x reached on diagonal k (x - y = k) so far.
  const v = new Int32Array(2 * max + 3);
  // trace[d]: v after round d, diagonals -d..d only, for walking the path back.
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        return walkBack(trace, d, n, m, a0, b0);
      }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  return undefined;
}

function walkBack(trace: Int32Array[], D: number, n: number, m: number, a0: number, b0: number): EditStep[] {
  const at = (d: number, k: number) => trace[d][k + d];
  const steps: EditStep[] = [];
  let x = n;
  let y = m;
  for (let d = D; d > 0; d--) {
    const k = x - y;
    const prevK = k === -d || (k !== d && at(d - 1, k - 1) < at(d - 1, k + 1)) ? k + 1 : k - 1;
    const prevX = at(d - 1, prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      steps.push({ op: '=', a: a0 + x, b: b0 + y });
    }
    if (x === prevX) {
      y--;
      steps.push({ op: '+', b: b0 + y });
    } else {
      x--;
      steps.push({ op: '-', a: a0 + x });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    steps.push({ op: '=', a: a0 + x, b: b0 + y });
  }
  return steps.reverse();
}

/** A text's lines: CRLF read as LF, and a final newline ending the last line rather than starting an empty one. */
export function splitLines(text: string): string[] {
  const t = text.replace(/\r\n/g, '\n');
  return t ? t.replace(/\n$/, '').split('\n') : [];
}

/**
 * The rows of a logged patch (`structuredPatch` hunks), numbered from each hunk's start, with a gap row between hunks.
 * A line with a prefix other than ` `, `-` or `+` ("\ No newline at end of file", or one this does not know) is left out.
 */
export function patchRows(hunks: readonly PatchHunk[], mark = true): DiffRow[] {
  const rows: DiffRow[] = [];
  hunks.forEach((h, i) => {
    if (i) {
      rows.push({ kind: 'gap', text: '' });
    }
    let oldLine = h.oldStart;
    let newLine = h.newStart;
    for (const line of h.lines) {
      const text = line.slice(1);
      if (line[0] === ' ') {
        rows.push({ kind: 'context', text, oldLine: oldLine++, newLine: newLine++ });
      } else if (line[0] === '-') {
        rows.push({ kind: 'removed', text, oldLine: oldLine++ });
      } else if (line[0] === '+') {
        rows.push({ kind: 'added', text, newLine: newLine++ });
      }
    }
  });
  return mark ? markWords(rows) : rows;
}

/**
 * A line diff of an edit's replaced and replacement text, with no line numbers: the text alone does not say where in
 * the file it is. Lines both keep are context; each run of changes lists its removed lines, then its added ones.
 */
export function textRows(before: string, after: string, mark = true): DiffRow[] {
  const a = splitLines(before);
  const b = splitLines(after);
  const steps = diffSequences(a, b) ?? [...a.map((_, i): EditStep => ({ op: '-', a: i })), ...b.map((_, j): EditStep => ({ op: '+', b: j }))];
  const rows: DiffRow[] = [];
  let removed: DiffRow[] = [];
  let added: DiffRow[] = [];
  const flush = () => {
    rows.push(...removed, ...added);
    removed = [];
    added = [];
  };
  for (const s of steps) {
    if (s.op === '=') {
      flush();
      rows.push({ kind: 'context', text: a[s.a] });
    } else if (s.op === '-') {
      removed.push({ kind: 'removed', text: a[s.a] });
    } else {
      added.push({ kind: 'added', text: b[s.b] });
    }
  }
  flush();
  return mark ? markWords(rows) : rows;
}

/** A new file's content as rows, every one added, numbered from 1. */
export function addedRows(content: string): DiffRow[] {
  return splitLines(content).map((text, i) => ({ kind: 'added', text, newLine: i + 1 }));
}

const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;
/** Lines longer than this are not compared word by word. */
const MAX_WORD_LINE = 1000;

/**
 * The words that changed between a removed line and the added line that replaced it, as character ranges in each, or
 * undefined when the two have no word in common (the whole line changed, and marking all of it says nothing).
 * Whitespace between two changed words is marked with them, so a changed phrase reads as one span.
 */
export function changedWords(before: string, after: string): { before: Array<[number, number]>; after: Array<[number, number]> } | undefined {
  if (before.length > MAX_WORD_LINE || after.length > MAX_WORD_LINE) {
    return undefined;
  }
  const ta = before.match(TOKEN) ?? [];
  const tb = after.match(TOKEN) ?? [];
  const steps = diffSequences(ta, tb, 200);
  if (!steps) {
    return undefined;
  }
  const changedA = ta.map(() => true);
  const changedB = tb.map(() => true);
  let common = 0;
  for (const s of steps) {
    if (s.op === '=') {
      changedA[s.a] = false;
      changedB[s.b] = false;
      if (/\S/.test(ta[s.a])) {
        common++;
      }
    }
  }
  if (!common) {
    return undefined;
  }
  const ranges = (tokens: string[], changed: boolean[]) => {
    for (let i = 1; i < tokens.length - 1; i++) {
      if (!changed[i] && !/\S/.test(tokens[i]) && changed[i - 1] && changed[i + 1]) {
        changed[i] = true;
      }
    }
    const out: Array<[number, number]> = [];
    let at = 0;
    tokens.forEach((t, i) => {
      if (changed[i]) {
        const last = out[out.length - 1];
        if (last && last[1] === at) {
          last[1] = at + t.length;
        } else {
          out.push([at, at + t.length]);
        }
      }
      at += t.length;
    });
    return out;
  };
  return { before: ranges(ta, changedA), after: ranges(tb, changedB) };
}

/**
 * Marks the changed words of each removed line and the added line it pairs with, in order, within one run of changes.
 * Only the first `limit` rows are worked on (the ones a clipped diff shows): a pair is compared when its removed line is
 * among them, and a mark lands only on a row among them.
 */
export function markWords(rows: DiffRow[], limit = rows.length): DiffRow[] {
  let i = 0;
  while (i < Math.min(rows.length, limit)) {
    if (rows[i].kind !== 'removed') {
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].kind === 'removed') {
      j++;
    }
    let k = j;
    while (k < rows.length && rows[k].kind === 'added') {
      k++;
    }
    for (let p = 0; p < Math.min(j - i, k - j) && i + p < limit; p++) {
      const words = changedWords(rows[i + p].text, rows[j + p].text);
      if (words) {
        if (words.before.length) {
          rows[i + p].words = words.before;
        }
        if (words.after.length && j + p < limit) {
          rows[j + p].words = words.after;
        }
      }
    }
    i = k;
  }
  return rows;
}

/** The rows that fit in `maxRows` rows and `maxText` characters of line text, and how many lines that leaves out. */
export function clipRows(rows: readonly DiffRow[], maxRows = MAX_DIFF_ROWS, maxText = MAX_DIFF_TEXT): { rows: DiffRow[]; hidden: number } {
  let chars = 0;
  let keep = 0;
  while (keep < rows.length && keep < maxRows && (keep === 0 || chars + rows[keep].text.length <= maxText)) {
    chars += rows[keep].text.length;
    keep++;
  }
  // A gap with nothing after it says nothing.
  const kept = rows.slice(0, keep);
  while (kept.length && kept[kept.length - 1].kind === 'gap') {
    kept.pop();
  }
  return { rows: kept, hidden: rows.slice(keep).filter((r) => r.kind !== 'gap').length };
}

/** The marker `truncate` in sessionParser.ts ends a cut text with. */
const CUT = /\n… \((\d+) more characters\)$/;

function uncut(text: string): { text: string; cut: number } {
  const m = CUT.exec(text);
  return m ? { text: text.slice(0, m.index), cut: Number(m[1]) } : { text, cut: 0 };
}

/**
 * A string field of a tool call's input as the transcript keeps it: JSON, indented by two, and cut at 4,000 characters
 * with a marker saying how many more there were. A cut input is not JSON any more, so the field is read up to where the
 * text stops, and `cut` is that marker's count. Undefined when the field is not there or not a string.
 */
export function inputString(input: string, key: string): { text: string; cut?: number } | undefined {
  try {
    const value = JSON.parse(input)?.[key];
    return typeof value === 'string' ? { text: value } : undefined;
  } catch {
    // Cut, or not JSON at all: read what is there.
  }
  const m = CUT.exec(input);
  if (!m) {
    return undefined;
  }
  const head = `\n  ${JSON.stringify(key)}: "`;
  const at = input.indexOf(head);
  if (at < 0 || at > m.index) {
    return undefined;
  }
  let s = input.slice(at + head.length, m.index);
  let escape = -1;
  let i = 0;
  for (; i < s.length; i++) {
    if (s[i] === '\\') {
      escape = i;
      i++;
    } else if (s[i] === '"') {
      break;
    }
  }
  if (i < s.length) {
    // The field ends before the cut: it is whole.
    try {
      return { text: JSON.parse(`"${s.slice(0, i)}"`) };
    } catch {
      return undefined;
    }
  }
  // An escape the cut fell inside (`\` or `\u00`) is dropped.
  if (escape >= 0 && (s[escape + 1] === 'u' ? s.length - escape < 6 : s.length - escape < 2)) {
    s = s.slice(0, escape);
  }
  try {
    return { text: JSON.parse(`"${s}"`), cut: Number(m[1]) };
  } catch {
    return undefined;
  }
}

/**
 * What an edit-style tool call's expanded row shows as its change, or undefined to show its input as before:
 * - the hunks its result logged (`patch`), with line numbers: an Edit, a MultiEdit, a Write that overwrote a file;
 * - a Write that created its file: the content, every line added;
 * - otherwise a line diff of its replaced and replacement text (`diff`; a MultiEdit's, edit by edit), unnumbered.
 */
export function editChange(p: ToolPart): EditChange | undefined {
  if (p.patch?.length || p.patchOmitted) {
    return { rows: patchRows(p.patch ?? [], false), numbered: true, omittedLines: p.patchOmitted };
  }
  if (p.name === 'Write' && p.fileBefore && 'created' in p.fileBefore) {
    const content = inputString(p.input, 'content');
    if (content) {
      return { rows: addedRows(content.text), numbered: true, omittedChars: content.cut, empty: !content.text && !content.cut };
    }
  }
  if (p.diff) {
    const before = uncut(p.diff.before);
    const after = uncut(p.diff.after);
    return { rows: textRows(before.text, after.text, false), numbered: false, omittedChars: before.cut + after.cut || undefined };
  }
  if (p.name === 'MultiEdit') {
    let edits: unknown;
    try {
      edits = JSON.parse(p.input)?.edits;
    } catch {
      return undefined;
    }
    if (!Array.isArray(edits)) {
      return undefined;
    }
    const rows: DiffRow[] = [];
    for (const e of edits) {
      if (e && typeof e.old_string === 'string' && typeof e.new_string === 'string') {
        if (rows.length) {
          rows.push({ kind: 'gap', text: '' });
        }
        rows.push(...textRows(e.old_string, e.new_string, false));
      }
    }
    return rows.length ? { rows, numbered: false } : undefined;
  }
  return undefined;
}

/** How many lines the change removes and adds, when the rows hold all of it. */
export function changeCounts(c: EditChange): { removed: number; added: number } | undefined {
  if (c.omittedLines || c.omittedChars) {
    return undefined;
  }
  return { removed: c.rows.filter((r) => r.kind === 'removed').length, added: c.rows.filter((r) => r.kind === 'added').length };
}

function marked(text: string, words: Array<[number, number]> | undefined): string {
  if (!words?.length) {
    return escapeHtml(text);
  }
  let out = '';
  let at = 0;
  for (const [start, end] of words) {
    out += `${escapeHtml(text.slice(at, start))}<span class="w">${escapeHtml(text.slice(start, end))}</span>`;
    at = end;
  }
  return out + escapeHtml(text.slice(at));
}

const ROW_CLASS: Record<DiffRow['kind'], string> = { context: 'ctx', removed: 'del', added: 'add', gap: 'gap' };
const SIGN: Record<DiffRow['kind'], string> = { context: ' ', removed: '-', added: '+', gap: '' };

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} more ${word}${n === 1 ? '' : 's'}`;

/**
 * An edit's change as a unified line diff: a table of rows with the old and new line numbers in a gutter when it has
 * them, a sign, and the line, its changed words marked. Clipped to `maxRows` rows and `maxText` characters, with a note
 * of the lines (and characters) not shown.
 */
export function renderChange(c: EditChange, maxRows = MAX_DIFF_ROWS, maxText = MAX_DIFF_TEXT): string {
  const { rows, hidden } = clipRows(c.rows, maxRows, maxText);
  // Words are marked here, on the rows that are shown, not when the rows are made.
  markWords(c.rows, rows.length);
  const cols = c.numbered ? 4 : 2;
  const body = rows
    .map((r) => {
      if (r.kind === 'gap') {
        return `<tr class="gap"><td colspan="${cols}">⋯</td></tr>`;
      }
      const gutter = c.numbered ? `<td class="ln">${r.oldLine ?? ''}</td><td class="ln">${r.newLine ?? ''}</td>` : '';
      // A single line longer than the whole budget (a minified file) is cut too.
      const line = r.text.length > maxText ? escapeHtml(`${r.text.slice(0, maxText)}…`) : marked(r.text, r.words);
      return `<tr class="${ROW_CLASS[r.kind]}">${gutter}<td class="sign">${SIGN[r.kind]}</td><td class="code">${line}</td></tr>`;
    })
    .join('');
  const lines = hidden + (c.omittedLines ?? 0);
  const more = [lines ? plural(lines, 'line') : '', c.omittedChars ? plural(c.omittedChars, 'character') : ''].filter(Boolean).join(', ');
  const table = rows.length ? `<div class="diff line-diff"><table>${body}</table></div>` : '';
  const empty = c.empty && !rows.length && !more ? '<div class="diff-more">(empty file)</div>' : '';
  return `${table}${empty}${more ? `<div class="diff-more">… ${more}</div>` : ''}`;
}
