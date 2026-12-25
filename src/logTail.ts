// The end of a session's log, read at once. No VS Code imports here, so it can be unit-tested with plain Node.

import * as fs from 'fs';

/** The most of a log's end that readLogTail reads. */
export const LOG_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * The end of the JSONL log `file` in whole lines, back to at least `since` (ms): `maxBytes` of it at most, so it is quick
 * enough to read while an event is handled. Undefined when the file cannot be read, or when its first record in that part
 * is later than `since`: an earlier one may be missing then, and "not in the log" would be wrong.
 */
export function readLogTail(file: string, since: number, maxBytes = LOG_TAIL_BYTES): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const from = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - from);
    const text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, from));
    if (from === 0) {
      return text;
    }
    // The first line is most likely cut: only what follows it counts.
    const cut = text.indexOf('\n');
    const tail = cut < 0 ? '' : text.slice(cut + 1);
    const first = firstTime(tail);
    return first !== undefined && first <= since ? tail : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/** When the first record that says so was written (ms). */
function firstTime(text: string): number | undefined {
  for (const line of text.split('\n')) {
    try {
      const at = Date.parse(JSON.parse(line).timestamp);
      if (!Number.isNaN(at)) {
        return at;
      }
    } catch {
      // Not a record, or a torn line: the next one tells.
    }
  }
  return undefined;
}
