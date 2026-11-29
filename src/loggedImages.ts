// Reads a prompt's images back out of the session's log, each from its own line only (SA-111).
// No VS Code imports here so it can be unit-tested with plain Node.

import { promises as fs } from 'fs';
import { imageFromLogLine, LoggedImage } from './sessionParser';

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
