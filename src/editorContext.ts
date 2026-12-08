// Chat here's editor context (SA-345): the file open in the last text editor and the lines selected in it, sent with a
// message as Claude Code's own `<ide_selection>` / `<ide_opened_file>` text blocks (docs/dev/claude-stream-json.md
// section 22), and found again in a logged prompt so the transcript shows a chip instead of the block's text.
// No vscode import: transcriptPanel.ts turns an editor into a snapshot with snapshotOf, and the rest is plain data.
import * as path from 'path';

/** The most characters of a selection sent with a message; the rest is cut, with a note that says so. */
export const MAX_SELECTION_CHARS = 20_000;

/** What the chip shows and the message sends: a file (or an unsaved one), and its selected lines if any. */
export interface EditorSnapshot {
  /** A saved file's absolute path (a notebook's, for a cell). */
  file?: string;
  /** An untitled document's name ("Untitled-1"), for a document never saved. */
  untitled?: string;
  /** A notebook cell's number, from 1: the lines are the cell's. */
  cell?: number;
  /** The selection, by 1-based line numbers, and its text. None for an empty selection. */
  selection?: { start: number; end: number; text: string };
}

/** The parts of a VS Code position snapshotOf reads. */
interface PositionLike {
  line: number;
  character: number;
}

/** The parts of a VS Code text editor snapshotOf reads. */
export interface EditorLike {
  document: { uri: { scheme: string; fsPath: string; path: string }; getText(range?: unknown): string };
  selection: { start: PositionLike; end: PositionLike; isEmpty: boolean };
}

/**
 * The 1-based first and last lines of a selection from `start` to `end`. A selection that ends at the start of a line
 * (a whole line picked with Shift+Down) ends on the line before, as the lines it covers show.
 */
export function selectedLines(start: PositionLike, end: PositionLike): { start: number; end: number } {
  const last = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
  return { start: start.line + 1, end: last + 1 };
}

/**
 * What an editor gives Chat here: its file and its primary selection, as Claude Code's own IDE integration sends (one
 * selection only). A notebook cell is its notebook's file (`notebookOf` finds it, with the cell's number). An untitled
 * document counts only with a selection. Any other kind of editor (output, a diff's git side, settings) gives none.
 */
export function snapshotOf(editor: EditorLike, notebookOf?: (uri: EditorLike['document']['uri']) => { file: string; cell: number } | undefined): EditorSnapshot | undefined {
  const uri = editor.document.uri;
  const snap: EditorSnapshot = {};
  if (uri.scheme === 'file') {
    snap.file = uri.fsPath;
  } else if (uri.scheme === 'untitled') {
    snap.untitled = uri.path.split('/').pop() || 'Untitled';
  } else if (uri.scheme === 'vscode-notebook-cell') {
    const nb = notebookOf?.(uri);
    if (!nb) {
      return undefined;
    }
    snap.file = nb.file;
    snap.cell = nb.cell;
  } else {
    return undefined;
  }
  const sel = editor.selection;
  if (!sel.isEmpty) {
    const text = editor.document.getText(sel);
    if (text) {
      snap.selection = { ...selectedLines(sel.start, sel.end), text };
    }
  }
  return snap.untitled && !snap.selection ? undefined : snap;
}

/**
 * Whether a message's context is held back by its text (docs/dev/claude-stream-json.md section 22): a slash command
 * (Claude Code runs it), or an `@path` mention, which Claude Code reads only in a message of text alone, while context
 * blocks make the message a list of blocks. The page greys its chip out for these too.
 */
export function holdsContextBack(text: string): boolean {
  const t = text.trim();
  return t.startsWith('/') || /(^|\s)@("[^"\n]+"|[^\s"]+)/.test(t);
}

/** Whether two snapshots say the same thing, so the chip (and a dismissal) stays as it is. */
export function sameSnapshot(a: EditorSnapshot | undefined, b: EditorSnapshot | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * A path as the session sees it: relative to its folder `cwd`, with `/`, when inside it; absolute otherwise. Only a
 * `..` segment means outside, so a name inside the folder that starts with `..` (`..cache/x.ts`) stays relative; a
 * file on another drive gives an absolute `rel` and stays absolute.
 */
export function sessionPath(file: string, cwd: string | undefined): string {
  if (cwd) {
    const rel = path.relative(cwd, file);
    const outside = rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
    if (rel && !outside) {
      return rel.split(path.sep).join('/');
    }
  }
  return file;
}

/** The snapshot's document as named in the message: its path, a notebook cell's number, or an unsaved document's name. */
function documentName(s: EditorSnapshot, cwd: string | undefined): string {
  if (s.untitled) {
    return `${s.untitled} (unsaved)`;
  }
  const p = sessionPath(s.file ?? '', cwd);
  return s.cell ? `${p} (cell ${s.cell})` : p;
}

const RELATED = 'This may or may not be related to the current task.';

/**
 * The text blocks a message carries for a snapshot, in Claude Code's own words (what its VS Code extension sends):
 * the selected lines and their text, or with nothing selected the open file. A selection longer than
 * MAX_SELECTION_CHARS is cut, with a note telling Claude to read the file for the rest.
 */
export function contextBlocks(s: EditorSnapshot | undefined, cwd: string | undefined): string[] {
  if (!s || (!s.file && !s.untitled)) {
    return [];
  }
  const name = documentName(s, cwd);
  if (s.selection) {
    const { start, end } = s.selection;
    let text = s.selection.text;
    if (text.length > MAX_SELECTION_CHARS) {
      text = `${text.slice(0, MAX_SELECTION_CHARS)}\n[The selection goes on past ${MAX_SELECTION_CHARS.toLocaleString('en-US')} characters and was cut here. Read the file for the rest.]`;
    }
    return [`<ide_selection>The user selected the lines ${start} to ${end} from ${name}:\n${text}\n\n${RELATED}</ide_selection>`];
  }
  if (s.untitled) {
    return [];
  }
  const file = s.cell ? sessionPath(s.file!, cwd) : name;
  return [`<ide_opened_file>The user opened the file ${file} in the IDE. ${RELATED}</ide_opened_file>`];
}

/** `a-b`, or `a` for one line. */
function lineRange(lines: readonly [number, number]): string {
  return lines[0] === lines[1] ? `${lines[0]}` : `${lines[0]}-${lines[1]}`;
}

/** The chip's text for a snapshot: `src/foo.ts:12-30`, or `src/foo.ts` with nothing selected. */
export function contextLabel(s: EditorSnapshot | undefined, cwd: string | undefined): string | undefined {
  if (!contextBlocks(s, cwd).length) {
    return undefined;
  }
  const name = documentName(s!, cwd);
  return s!.selection ? `${name}:${lineRange([s!.selection.start, s!.selection.end])}` : name;
}

/** The chip's tooltip: what goes with the message, with the full path. */
export function contextTitle(s: EditorSnapshot | undefined): string | undefined {
  if (!s || (!s.file && !s.untitled)) {
    return undefined;
  }
  const where = s.untitled ? `${s.untitled} (unsaved)` : s.cell ? `${s.file} (cell ${s.cell})` : s.file!;
  return s.selection
    ? `Goes with the message: ${s.selection.start === s.selection.end ? `line ${s.selection.start}` : `lines ${s.selection.start} to ${s.selection.end}`} of ${where}, and their text.`
    : `Goes with the message: the name of the open file, ${where}.`;
}

// ---------- found again in a logged prompt ----------

/** A context block found in a prompt: the file it names and, for a selection, its lines. */
export interface IdeContext {
  path: string;
  lines?: [number, number];
}

const SELECTION_BLOCK = /^<ide_selection>The user selected the lines (\d+) to (\d+) from ([^\n]+?):\n[\s\S]*<\/ide_selection>$/;
const OPENED_BLOCK = /^<ide_opened_file>The user opened the file ([^\n]+?) in the IDE\.[\s\S]*<\/ide_opened_file>$/;

/** The context a text block carries, when the whole block is one of Claude Code's IDE context blocks. */
export function ideContextOf(text: string): IdeContext | undefined {
  const t = text.trim();
  const sel = SELECTION_BLOCK.exec(t);
  if (sel) {
    return { path: sel[3], lines: [Number(sel[1]), Number(sel[2])] };
  }
  const open = OPENED_BLOCK.exec(t);
  return open ? { path: open[1] } : undefined;
}

/**
 * A user message's content with its IDE context blocks taken out, and what they named. Only whole text blocks count,
 * as Claude Code itself takes them out of what the user typed; a string content, or a block with other text around a
 * tag, is left as it is. Anything else in the content (images, tool results, unknown blocks) stays where it was.
 */
export function splitIdeContext(content: unknown): { rest: unknown; context: IdeContext[] } {
  if (!Array.isArray(content)) {
    return { rest: content, context: [] };
  }
  const context: IdeContext[] = [];
  const rest = content.filter((b) => {
    const c = b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' ? ideContextOf(b.text) : undefined;
    if (c) {
      context.push(c);
    }
    return !c;
  });
  return context.length ? { rest, context } : { rest: content, context };
}

/** How a context found in a prompt shows on its chip: the file's name and its lines. A long path shows its last part. */
export function ideContextLabel(c: IdeContext): string {
  const name = path.isAbsolute(c.path) || /^[A-Za-z]:[\\/]/.test(c.path) ? c.path.split(/[\\/]/).pop() || c.path : c.path;
  return c.lines ? `${name}:${lineRange(c.lines)}` : name;
}

/** The text a prompt made only of context blocks shows as, so it neither vanishes nor reads as a block's text. */
export function ideContextPlaceholder(context: readonly IdeContext[]): string {
  return `[${context.map(ideContextLabel).join(', ')}]`;
}
