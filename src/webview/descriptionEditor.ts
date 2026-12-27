import { Editor, type EditorOptions } from '@tiptap/core';
import {
  ALLOWED_EXTERNAL_SCHEMES,
  blocksFromDoc,
  docFromBlocks,
  isLosslessDescription,
  parseDescription,
  serializeDescription,
} from '../../vendor/vault/rules.cjs';
import { EXTENSIONS } from './extensions';
import { keepSpacing, sameLines, splitLines } from './keepSpacing';

// The formatted editor for a vault item's description. esbuild bundles this for the page as
// dist/webview/descriptionEditor.js, a script that sets `sessionsaiDescriptionEditor` to what is exported here. No page
// loads it yet (SA-522).
//
// The grammar and the mapping to the editor's document are core's (vendor/vault/rules.cjs). What is here is the
// editor, and the promise that a file changes only where somebody changed it.

export { ALLOWED_EXTERNAL_SCHEMES };

/** An open editor, or why the text has to be edited as Markdown instead. */
export type Opened = { editor: Editor; text: () => string } | { reason: string };

/** A line as the reason quotes it: the part from just before `at`, with the characters nobody can see spelled out. */
function quoted(line: string, at = 0): string {
  const from = at > 40 ? at - 20 : 0;
  const part = line.slice(from, from + 60);
  const shown = part.replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `"${from ? '…' : ''}${shown}${from + 60 < line.length ? '…' : ''}"`;
}

/** The first line of `source` that `written` would change, not counting blank lines, or undefined. */
function firstChange(source: string, written: string): string | undefined {
  const a = splitLines(source);
  const b = splitLines(written);
  if (sameLines(a.lines, b.lines)) return undefined;
  let i = 0;
  while (a.lines[i] === b.lines[i]) i++;
  const [was, now] = [a.lines[i], b.lines[i]];
  if (was === undefined) return `A line would be added at the end: ${quoted(now)}.`;
  if (now === undefined) return `Line ${a.numbers[i]} would be left out: ${quoted(was)}.`;
  let at = 0;
  while (at < was.length && was[at] === now[at]) at++;
  return `Line ${a.numbers[i]} would change from ${quoted(was, at)} to ${quoted(now, at)}.`;
}

/**
 * Tables and rules. The grammar reads them as plain lines, so they are saved unchanged, but the editor would show their
 * characters where the panel shows a table or a line across.
 */
const NOT_SHOWN: [string, RegExp][] = [
  ['part of a table', /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$|^\s*\|\s*:?-+:?\s*\|\s*$/],
  ['a horizontal rule', /^\s*(-{3,}|\*{3,}|_{3,})\s*$/],
];

/** The first line of a table or rule in `source`, which core writes back with the same lines but for blank ones. */
function firstNotShown(source: string): string | undefined {
  const { numbers } = splitLines(source);
  let before = 0;
  for (const block of parseDescription(source)) {
    const { lines } = splitLines(serializeDescription([block]));
    // Only in a paragraph: the same characters in a code block are shown as they should be.
    if (block.kind === 'paragraph') {
      for (const [i, line] of lines.entries()) {
        const what = NOT_SHOWN.find(([, pattern]) => pattern.test(line))?.[0];
        if (what) return `Line ${numbers[before + i]} is ${what}, which the formatted editor can't show.`;
      }
    }
    before += lines.length;
  }
  return undefined;
}

/** Why `source` can't be edited as formatted text, as far as its text alone says; undefined when it can. */
export function whyNotFormatted(source: string): string | undefined {
  if (!isLosslessDescription(source)) {
    const change = firstChange(source, serializeDescription(parseDescription(source)));
    if (change) return change;
  }
  return firstNotShown(source);
}

/** Whether core reads both texts as the same document. */
function readsTheSame(a: string, b: string): boolean {
  return JSON.stringify(parseDescription(a)) === JSON.stringify(parseDescription(b));
}

/**
 * Opens `source`, or says why it can't be opened without changing it.
 *
 * The check is made twice. The grammar can hold `** bold** text`, but the mapping moves the space out of the bold, and
 * the editor joins two bold runs side by side. Only the loaded editor shows that, so it is loaded before it is put in
 * `element` and nothing can have been typed yet.
 *
 * `text()` is the Markdown to save: `source` itself until something is changed, and after that `source` with only the
 * changed lines different.
 */
export function openDescription(
  source: string,
  { element, ...options }: Partial<Omit<EditorOptions, 'content' | 'extensions' | 'injectCSS'>> = {},
): Opened {
  const reason = whyNotFormatted(source);
  if (reason) return { reason };

  const editor = new Editor({
    ...options,
    element: null,
    extensions: EXTENSIONS,
    // tiptap would add a <style> element, which the page's content security policy blocks.
    injectCSS: false,
    content: docFromBlocks(parseDescription(source)),
  });
  const written = (): string => serializeDescription(blocksFromDoc(editor.getJSON()));

  const normal = serializeDescription(parseDescription(source));
  const loaded = written();
  if (loaded !== normal) {
    editor.destroy();
    return { reason: firstChange(source, loaded) ?? 'The blank lines inside a block would change.' };
  }
  if (element) editor.mount(element);

  return {
    editor,
    text: () => {
      const text = written();
      if (text === normal) return source;
      return keepSpacing(source, normal, text).find((kept) => readsTheSame(kept, text)) ?? text;
    },
  };
}
