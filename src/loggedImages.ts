// Reads a prompt's images back out of the session's log, each from its own line only (SA-111), or for a Copilot CLI
// attachment the log does not hold, from the file it names (SA-341).
// No VS Code imports here so it can be unit-tested with plain Node.

import { isUtf8 } from 'buffer';
import { constants as fsConstants, promises as fs } from 'fs';
import * as path from 'path';
import { copilotImageFromLogLine, imageTypeOfPath } from './copilotCliParser';
import { imageFromLogLine, LoggedImage, TranscriptEntry } from './sessionParser';

/** Whether the image's bytes are in the log: every Claude Code image; a Copilot CLI one held as an asset or inline. */
const inLog = (image: LoggedImage): boolean => !image.copilot || !!image.copilot.assetId || !!image.copilot.inline;

/**
 * Makes the byte ranges the parser gave the entries' images right for the log's bytes as on disk (`raw`, the bytes the
 * parsed text was decoded from). The parser counts the UTF-8 bytes of the decoded text, which are the bytes on disk
 * unless the log holds invalid UTF-8 (a line torn mid-character): each invalid byte decoded as U+FFFD, 3 bytes, and
 * every later range would be off. Only then are the ranges taken again from the raw bytes, by line, up to the last
 * image's line; a valid log (the usual case) is checked in one native pass and left as it is.
 */
export function fixImageRanges(raw: Buffer, entries: readonly TranscriptEntry[]): void {
  const images = entries.flatMap((e) => (e.role === 'user' || e.role === 'peer' ? e.images ?? [] : [])).filter(inLog);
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

/** The image type a file's first bytes say it is (PNG, JPEG, GIF or WebP), or undefined. */
export function imageTypeOfBytes(b: Buffer): string | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return 'image/jpeg';
  }
  const head = b.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) {
    return 'image/gif';
  }
  if (b.length >= 12 && head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

/**
 * True for a UNC or device path: two separators first (`\\host\share\…`, `//host/share/…`, `\\?\…`, `\\.\…`, in
 * either slash) or an NT object path (`\??\…`). Opening one can reach the network (an SMB connection that may hang on
 * an unreachable host) or a device, so an attachment's file is never read from one.
 */
export function isNetworkOrDevicePath(file: string): boolean {
  return /^[\\/]{2}/.test(file) || /^[\\/]\?\?[\\/]/.test(file);
}

/**
 * A Copilot CLI image attachment's file as a `data:` URI (SA-341), or undefined when it is not there to read: the path
 * is not absolute, is a UNC or device path (isNetworkOrDevicePath), does not end in an image extension (.png, .jpg,
 * .jpeg, .gif, .webp), is not a file, is empty or larger than `maxBytes`, or its first bytes are not a PNG, JPEG, GIF
 * or WebP image. The URI's type is the one those bytes say, whatever the extension.
 *
 * The file is read through one handle, at most `maxBytes + 1` bytes (and at most one byte more than its size when
 * opened), so a file that grows while it is read is refused rather than read whole into memory.
 */
export async function imageFromFile(file: string, maxBytes = Infinity): Promise<string | undefined> {
  if (!path.isAbsolute(file) || isNetworkOrDevicePath(file) || !imageTypeOfPath(file)) {
    return undefined;
  }
  let handle: fs.FileHandle | undefined;
  try {
    // O_NONBLOCK (POSIX only) so a FIFO at that path cannot hold the open; it changes nothing for a regular file.
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
      return undefined;
    }
    const limit = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(limit + 1);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await handle.read(buf, got, buf.length - got, got);
      if (bytesRead === 0) {
        break;
      }
      got += bytesRead;
    }
    // More than the cap, or more than the file held when opened: it grew while being read.
    if (got === 0 || got > limit) {
      return undefined;
    }
    const bytes = buf.subarray(0, got);
    const type = imageTypeOfBytes(bytes);
    return type ? `data:${type};base64,${bytes.toString('base64')}` : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The images, as `data:` URIs in the order given, each read from the bytes of the log line the parser found it on
 * (`offset`, `length`) rather than from the whole log. Undefined for one that line no longer holds (the log was
 * rewritten or cut short since it was parsed), or that is larger than `maxBytes` or not an image the transcript draws.
 * Images on the same line are read with one read. A Copilot CLI image the log does not give is read from the file its
 * attachment names, if it names one (imageFromFile); otherwise every image is undefined when the log cannot be opened.
 */
export async function readLoggedImages(file: string, images: readonly LoggedImage[], maxBytes = Infinity): Promise<(string | undefined)[]> {
  if (!images.length) {
    return [];
  }
  const out: (string | undefined)[] = images.map(() => undefined);
  if (images.some(inLog)) {
    await readFromLog(file, images, maxBytes, out);
  }
  for (let i = 0; i < images.length; i++) {
    const at = images[i].copilot?.path;
    if (out[i] === undefined && at) {
      out[i] = await imageFromFile(at, maxBytes);
    }
  }
  return out;
}

async function readFromLog(file: string, images: readonly LoggedImage[], maxBytes: number, out: (string | undefined)[]): Promise<void> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, 'r');
  } catch {
    return;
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
      if (inLog(image)) {
        const key = `${image.offset}:${image.length}`;
        byLine.set(key, [...(byLine.get(key) ?? []), i]);
      }
    });
    for (const indexes of byLine.values()) {
      if (indexes.every((i) => !(images[i].bytes <= maxBytes))) {
        continue; // Too large to send: not worth reading.
      }
      const { offset, length } = images[indexes[0]];
      const text = await readLine(offset, length).catch(() => undefined);
      if (text !== undefined) {
        for (const i of indexes) {
          const image = images[i];
          out[i] = image.copilot ? copilotImageFromLogLine(text, image, maxBytes) : imageFromLogLine(text, image, maxBytes);
        }
      }
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}
