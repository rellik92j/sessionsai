// Reads a prompt's images back out of the session's log, each from its own line only (SA-111).
// No VS Code imports here so it can be unit-tested with plain Node.

import { isUtf8 } from 'buffer';
import { promises as fs } from 'fs';
import { imageFromLogLine, LoggedImage, TranscriptEntry } from './sessionParser';

/**
 * Makes the byte ranges the parser gave the entries' images right for the log's bytes as on disk (`raw`, the bytes the
 * parsed text was decoded from). The parser counts the UTF-8 bytes of the decoded text, which are the bytes on disk
 * unless the log holds invalid UTF-8 (a line torn mid-character): each invalid byte decoded as U+FFFD, 3 bytes, and
 * every later range would be off. Only then are the ranges taken again from the raw bytes, by line, up to the last
 * image's line; a valid log (the usual case) is checked in one native pass and left as it is.
 */
export function fixImageRanges(raw: Buffer, entries: readonly TranscriptEntry[]): void {
  const images = entries.flatMap((e) => (e.role === 'user' ? e.images ?? [] : []));
  if (!images.length || isUtf8(raw)) {
    return;
  }
  images.sort((a, b) => a.line - b.line);
  let line = 0;
  let start = 0;
  for (const image of images) {
    // Decoding never adds or drops a `\n` (an ASCII byte is never part of an invalid sequence), so lines are the same.
    for (; line < image.line && start <= raw.length; line++) {
      const nl = raw.indexOf(0x0a, start);
      start = nl === -1 ? raw.length + 1 : nl + 1;
    }
    const nl = raw.indexOf(0x0a, start);
    image.offset = start;
    image.length = start > raw.length ? 0 : (nl === -1 ? raw.length : nl) - start;
  }
}

/**
 * The images, as `data:` URIs in the order given, each read from the bytes of the log line the parser found it on
 * (`offset`, `length`) rather than from the whole log. Undefined for one that line no longer holds (the log was
 * rewritten or cut short since it was parsed), or that is larger than `maxBytes` or not an image the transcript draws;
 * all undefined when the log cannot be opened. Images on the same line are read with one read.
 */
export async function readLoggedImages(file: string, images: readonly LoggedImage[], maxBytes = Infinity): Promise<(string | undefined)[]> {
  if (!images.length) {
    return [];
  }
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, 'r');
  } catch {
    return images.map(() => undefined);
  }
  try {
    const readLine = async (offset: number, length: number): Promise<string | undefined> => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0) {
        return undefined;
      }
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
        if (!bytesRead) {
          return undefined; // The log is shorter now.
        }
        read += bytesRead;
      }
      return buffer.toString('utf8');
    };
    // The images by line, so each line is read once and let go once its images are out.
    const byLine = new Map<string, number[]>();
    images.forEach((image, i) => {
      const key = `${image.offset}:${image.length}`;
      byLine.set(key, [...(byLine.get(key) ?? []), i]);
    });
    const out: (string | undefined)[] = images.map(() => undefined);
    for (const indexes of byLine.values()) {
      if (indexes.every((i) => !(images[i].bytes <= maxBytes))) {
        continue; // Too large to send: not worth reading.
      }
      const { offset, length } = images[indexes[0]];
      const text = await readLine(offset, length).catch(() => undefined);
      if (text !== undefined) {
        for (const i of indexes) {
          out[i] = imageFromLogLine(text, images[i], maxBytes);
        }
      }
    }
    return out;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
