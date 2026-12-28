import { Editor, type EditorOptions, type JSONContent } from '@tiptap/core';
import {
  blocksFromDoc,
  docFromBlocks,
  isLosslessDescription,
  parseDescription,
  serializeDescription,
  type Block,
} from '../../vendor/vault/rules.cjs';
import { EXTENSIONS } from './extensions';
import { keepSpacing, sameLines, splitLines } from './keepSpacing';
import { isEditorKey } from './keys';
import { linkAddress, savedAddress } from './links';

// The formatted editor for a vault item's description. esbuild bundles this for the page as
// dist/webview/descriptionEditor.js, a script that sets `sessionsaiDescriptionEditor` to what is exported here. The item
// panel's page (media/vaultItem.js) loads it the first time a description is edited, and has the toolbar and the drafts.
//
// The grammar and the mapping to the editor's document are core's (vendor/vault/rules.cjs). What is here is the
// editor, and the promise that a file changes only where somebody changed it.

export { isEditorKey, linkAddress };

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

/** Whether `line` is the row of dashes under a table's first row. */
function isTableRule(line: string): boolean {
  const row = line.trim();
  return row.includes('|') && row.replace(/^\||\|$/g, '').split('|').every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/**
 * What the panel draws as a table, a line across or a heading, and the editor would show as its characters. The grammar
 * reads these as plain lines, so they are saved unchanged, but somebody could take the characters for a mistake. `above`
 * is the line before, or ''.
 */
function notShown(line: string, above: string): string | undefined {
  if (above.trim() && isTableRule(line)) return 'part of a table';
  if (above.trim() && /^ {0,3}(=+|-+)$/.test(line.trimEnd())) return "a heading's underline";
  if (/^([-*_])(\s*\1){2,}$/.test(line.trim())) return 'a horizontal rule';
  return undefined;
}

/** The first such line in `source`, which core writes back with the same lines but for blank ones. */
function firstNotShown(source: string): string | undefined {
  const { numbers } = splitLines(source);
  let before = 0;
  for (const block of parseDescription(source)) {
    const { lines } = splitLines(serializeDescription([block]));
    // The same characters in a code block are shown as they should be.
    if (block.kind !== 'code') {
      const texts = block.kind === 'quote' ? lines.map((line) => line.replace(/^> ?/, '')) : lines;
      for (const [i, text] of texts.entries()) {
        // Each line of a list is an item of its own, so it is under nothing.
        const what = notShown(text, block.kind === 'list' ? '' : (texts[i - 1] ?? ''));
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

/** The editor's document as the grammar's blocks. */
function blocksOf(doc: JSONContent): Block[] {
  const blocks = blocksFromDoc(doc);
  for (const block of blocks) {
    const runs = block.kind === 'list' ? block.items : 'content' in block ? [block.content] : [];
    // Here and not where a link is made, since a paste makes them too.
    for (const inline of runs.flat()) if (inline.kind === 'link') inline.href = savedAddress(inline.href);
  }
  return blocks;
}

/**
 * Opens `source`, or says why it can't be opened without changing it.
 *
 * The check is made twice. The grammar can hold `** bold** text`, but the mapping moves the space out of the bold, and
 * the editor joins two bold runs side by side. Only the loaded editor shows that, so it is loaded before it is put in
 * `element` and nothing can have been typed yet.
 *
 * `doc` is the document of an editor that was open on `source` before (`editor.getJSON()`), to go on from there: the
 * text alone would lose an empty paragraph, or a typed `*` that is not italic yet.
 *
 * `text()` is the Markdown to save: `source` itself until something is changed, and after that `source` with only the
 * changed lines different.
 */
export function openDescription(
  source: string,
  {
    element,
    doc,
    ...options
  }: Partial<Omit<EditorOptions, 'content' | 'extensions' | 'injectCSS'>> & { doc?: JSONContent } = {},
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
  const written = (): string => serializeDescription(blocksOf(editor.getJSON()));

  const normal = serializeDescription(parseDescription(source));
  const loaded = written();
  if (loaded !== normal) {
    editor.destroy();
    return { reason: firstChange(source, loaded) ?? 'The blank lines inside a block would change.' };
  }
  if (doc) {
    try {
      const was = editor.schema.nodeFromJSON(doc);
      was.check();
      // Before it is in the page, where it gets its undo history: undo stops at the draft.
      const { state } = editor;
      editor.view.dispatch(state.tr.replaceWith(0, state.doc.content.size, was.content).setMeta('preventUpdate', true));
    } catch {
      editor.destroy();
      return { reason: 'The draft was made with another version of the formatted editor.' };
    }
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
