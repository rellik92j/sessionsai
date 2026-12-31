// Reads what a child process prints as text. A pipe hands over at most 64 KB at a time and cuts where it likes, also inside
// a character: a chunk turned into text by itself then ends in replacement characters, and so did a file whose large
// Write was allowed in the chat (docs/dev/claude-stream-json.md section 6b). Every reader of a child's stdout or stderr goes
// through here; test/childOutput.test.js looks for others.

import { StringDecoder } from 'string_decoder';

/** A child's stdout or stderr as `onText` needs it; a fake in tests. */
export interface OutputStream {
  on(event: 'data', f: (chunk: Buffer | string) => void): unknown;
}

/**
 * Calls `take` with what `stream` prints, as text with whole characters: part of one waits for the chunk with the rest.
 * Call it once for each stream, as its process starts, so half a character never runs into another process's output. A
 * last character the process never finished is dropped.
 */
export function onText(stream: OutputStream | null | undefined, take: (text: string) => void): void {
  const decoder = new StringDecoder('utf8');
  stream?.on('data', (chunk) => {
    const text = decoder.write(chunk);
    if (text) {
      take(text);
    }
  });
}
