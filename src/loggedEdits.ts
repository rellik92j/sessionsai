// Reads a file as it was before a Claude Code edit back out of the session's log, when a diff needs it (SA-166).
// The parser keeps only where it is (FileBeforeRef): `originalFile` is the whole file, on every edit.
// No VS Code imports here so it can be unit-tested with plain Node.

import { promises as fs } from 'fs';
import { fileBeforeFromLogLine, FileBeforeRef, TranscriptEntry, TranscriptPart } from './sessionParser';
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

/** The file as it was just before this Edit, MultiEdit or Write (`originalFile`), or undefined when the log lacks it. */
export async function readFileBefore(logFile: string, call: ToolPart): Promise<string | undefined> {
  return (await readFilesBefore(logFile, [call.fileBefore]))[0];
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
    paths.map((path) => firstChangeOf(entries, path)?.fileBefore),
  );
}

/** The file as it was before the session's first change of it; see readFilesBeforeSession. */
export async function readFileBeforeSession(logFile: string, entries: readonly TranscriptEntry[], path: string): Promise<string | undefined> {
  return (await readFilesBeforeSession(logFile, entries, [path]))[0];
}
