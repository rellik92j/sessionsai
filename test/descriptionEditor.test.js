// The formatted description editor, as the page will load it: the built bundle, run as a script. An editor needs no
// window until it is given an element, so everything but keys, clicks and pasting is tested here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BUNDLE = path.join(__dirname, '..', 'dist', 'webview', 'descriptionEditor.js');
vm.runInThisContext(fs.readFileSync(BUNDLE, 'utf8'), { filename: BUNDLE });
const { openDescription, whyNotFormatted, linkAddress, isEditorKey } = globalThis.sessionsaiDescriptionEditor;
const { isLosslessDescription, parseDescription } = require('../vendor/vault/rules.cjs');

/** Opens a description that is expected to open. */
function open(t, source) {
  const opened = openDescription(source);
  assert.equal(opened.reason, undefined);
  t.after(() => opened.editor.destroy());
  return opened;
}

/** Why a description does not open. */
function refused(source) {
  const opened = openDescription(source);
  opened.editor?.destroy();
  assert.equal(opened.editor, undefined, 'it opened');
  return opened.reason;
}

/** The position of `text`, which is in one run, from its first character to after its last. The nth one, from 0. */
function find(editor, text, nth = 0) {
  const at = [];
  editor.state.doc.descendants((node, pos) => {
    const i = node.text?.indexOf(text) ?? -1;
    if (i >= 0) at.push({ from: pos + i, to: pos + i + text.length });
  });
  assert.ok(at[nth], `"${text}" is not in the document`);
  return at[nth];
}

/** Types `by` over `text`. By a transaction: tiptap reads a string it is told to insert as HTML, which needs a window. */
function replace(editor, text, by, nth) {
  const { from, to } = find(editor, text, nth);
  editor.view.dispatch(editor.state.tr.insertText(by, from, to));
}

/** Removes the top-level block or list item that holds `text`. */
function removeBlock(editor, text, nth) {
  const $pos = editor.state.doc.resolve(find(editor, text, nth).from);
  const depth = $pos.node(-1).type.name === 'listItem' ? -1 : 0;
  assert.equal(editor.commands.deleteRange({ from: $pos.before(depth || undefined), to: $pos.after(depth || undefined) }), true);
}

const LOSSLESS = {
  'an empty description': '',
  'a paragraph with every inline kind':
    'plain **bold** *italic* `code` [link](https://example.com)\nand a second line',
  'headings of every level': '# a\n\n## b\n\n### c\n\n#### d\n\n##### e\n\n###### f',
  'both kinds of list': '- one\n- **two**\n\n1. first\n2. second',
  'a quote': '> said *this*\n> \n> and that',
  'code blocks': '```ts\nif (a) {\n  b();\n}\n```\n\n```\nplain\n```\n\n```\n\n```',
  'empty blocks': '# \n\n- \n- b\n\n> ',
  'runs of spaces': 'a  b   c\n  d',
};
for (const [name, source] of Object.entries(LOSSLESS)) {
  test(`${name} opens and comes back unchanged`, (t) => {
    assert.equal(isLosslessDescription(source), true);
    assert.equal(open(t, source).text(), source);
  });
}

// Core would write a blank line between the blocks of all of these, or fewer than there are.
const SPACING = {
  'a list right after its line': 'Why.\n\nDone when:\n- one\n- two',
  'a heading right before its text': '## Why\nBecause.\n## How\n1. first\n2. second\n> quoted',
  'more than one blank line, one with spaces': 'a\n\n\n\nb\n  \nc',
  'blank lines inside a code block': 'Run:\n```sh\na\n\n\nb\n\n```\nthen\n- c',
  'blank lines at both ends': '\na\n- b\n\n',
  'only blank lines': '\n  \n',
};
for (const [name, source] of Object.entries(SPACING)) {
  test(`${name}: opens, and comes back unchanged`, (t) => {
    assert.equal(isLosslessDescription(source), false);
    assert.equal(open(t, source).text(), source);
  });
}

const DESCRIPTION = [
  '## Why',
  'It is slow.',
  '',
  '',
  'Done when:',
  '- it is fast',
  '- it is tested',
  '- the guide says so',
  'Run it with:',
  '```sh',
  'npm test',
  '',
  '',
  'npm run bundle',
  '```',
  'See [the guide](https://example.com/guide).',
].join('\n');

test('an edited line changes that line only', (t) => {
  for (const [from, to] of [
    ['slow', 'very slow'],
    ['tested', 'tested twice'],
    ['Why', 'Reason'],
    ['npm test', 'npm ci'],
    ['See ', 'Read '],
  ]) {
    const { editor, text } = open(t, DESCRIPTION);
    replace(editor, from, to);
    assert.equal(text(), DESCRIPTION.replace(from, to));
  }
});

test('an edit taken back by hand gives the file back as it was', (t) => {
  const { editor, text } = open(t, DESCRIPTION);
  replace(editor, 'slow', 'fast');
  assert.notEqual(text(), DESCRIPTION);
  replace(editor, 'fast', 'slow');
  assert.equal(text(), DESCRIPTION);
});

test('edits in two places leave the lines between them alone', (t) => {
  const { editor, text } = open(t, DESCRIPTION);
  replace(editor, 'slow', 'very slow');
  replace(editor, 'See ', 'Read ');
  assert.equal(text(), DESCRIPTION.replace('slow', 'very slow').replace('See ', 'Read '));
});

test('bold on a word changes its line only', (t) => {
  const { editor, text } = open(t, DESCRIPTION);
  editor.chain().setTextSelection(find(editor, 'fast')).toggleBold().run();
  assert.equal(text(), DESCRIPTION.replace('fast', '**fast**'));
});

test('a removed block takes only its own lines', (t) => {
  for (const gone of ['- it is fast\n', '- it is tested\n', '- the guide says so\n']) {
    const { editor, text } = open(t, DESCRIPTION);
    removeBlock(editor, gone.slice(2, -1));
    assert.equal(text(), DESCRIPTION.replace(gone, ''));
  }
});

test('the blank lines at the end stay when the last list item is removed', (t) => {
  for (const end of ['\n', '\n\n\n']) {
    const { editor, text } = open(t, `Done when:\n- one\n- two${end}`);
    removeBlock(editor, 'two');
    assert.equal(text(), `Done when:\n- one${end}`);
  }
});

test('the blank lines at the end stay when the last line of the last paragraph is removed', (t) => {
  for (const end of ['\n', '\n\n\n']) {
    const { editor, text } = open(t, `- one\n\ntwo\nthree${end}`);
    editor.commands.deleteRange({ from: find(editor, 'two').to, to: find(editor, 'three').to });
    assert.equal(text(), `- one\n\ntwo${end}`);
  }
});

test('a very long run of blank lines is kept', (t) => {
  const blank = '\n'.repeat(200_000);
  const { editor, text } = open(t, `one${blank}two`);
  replace(editor, 'two', 'three');
  // Not assert.equal: a failure would print both texts.
  assert.ok(text() === `one${blank}three`);
});

test('an added list item adds only its own line', (t) => {
  const { editor, text } = open(t, DESCRIPTION);
  const end = find(editor, 'it is tested').to;
  editor.commands.insertContentAt(end + 2, { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new' }] }] });
  assert.equal(text(), DESCRIPTION.replace('- it is tested\n', '- it is tested\n- new\n'));
});

test('a paragraph added before a list gets the blank line it needs, and the rest stays', (t) => {
  // With the file's own spacing on both sides, `Done when:` and the new line would be one paragraph.
  const { editor, text } = open(t, DESCRIPTION);
  editor.commands.insertContentAt(find(editor, 'Done when:').to + 1, { type: 'paragraph', content: [{ type: 'text', text: 'All of it.' }] });
  assert.equal(text(), DESCRIPTION.replace('Done when:\n', 'Done when:\n\nAll of it.\n\n'));
});

test('a list turned into plain lines is not joined to the line above it', (t) => {
  const { editor, text } = open(t, 'a\n\n\nb:\n- one\n## c\nd');
  editor.chain().setTextSelection(find(editor, 'one')).toggleBulletList().run();
  assert.equal(text(), 'a\n\n\nb:\n\none\n\n## c\nd');
});

test('repeated lines each keep their own spacing', (t) => {
  const source = 'To do:\n- a\n- a\n\nTo do:\n\n\n- a\n- a\nTo do:\n- a';
  assert.equal(open(t, source).text(), source);
  const { editor, text } = open(t, source);
  replace(editor, 'a', 'b', 2);
  assert.equal(text(), 'To do:\n- a\n- a\n\nTo do:\n\n\n- b\n- a\nTo do:\n- a');
  const removed = open(t, source);
  removeBlock(removed.editor, 'a', 1);
  assert.equal(removed.text(), 'To do:\n- a\n\nTo do:\n\n\n- a\n- a\nTo do:\n- a');
});

test('blank lines inside a code block are text: one removed there is gone, and the others stay', (t) => {
  const { editor, text } = open(t, DESCRIPTION);
  replace(editor, 'npm test\n\n\nnpm run bundle', 'npm test\n\nnpm run bundle');
  assert.equal(text(), DESCRIPTION.replace('npm test\n\n\n', 'npm test\n\n'));
});

test('everything removed, or a first word typed, is written as it is', (t) => {
  const all = open(t, DESCRIPTION);
  all.editor.chain().selectAll().deleteSelection().run();
  assert.equal(all.text(), '');
  const none = open(t, '');
  none.editor.view.dispatch(none.editor.state.tr.insertText('hello', 1));
  assert.equal(none.text(), 'hello');
});

test('every edit of a line reads back as what the editor holds', (t) => {
  // Whatever the spacing, core must read the saved text as the document that was on the screen.
  for (const source of [DESCRIPTION, ...Object.values(SPACING)]) {
    const count = parseDescription(source).length;
    for (let i = 0; i < count; i++) {
      const { editor, text } = open(t, source);
      const start = editor.state.doc.children.slice(0, i).reduce((n, node) => n + node.nodeSize, 0);
      editor.commands.deleteRange({ from: start, to: start + editor.state.doc.child(i).nodeSize });
      const blocks = parseDescription(source);
      blocks.splice(i, 1);
      assert.deepEqual(parseDescription(text()), blocks);
    }
  }
});

test('what the grammar would rewrite does not open, and the reason names the first line', () => {
  const cases = {
    '- a\n  - nested\n  - more': 'Line 2 would change from "  - nested" to "- nested".',
    'x\n\n* a\n* b': 'Line 3 would change from "* a" to "- a".',
    '1. a\n\n2. b': 'Line 3 would change from "2. b" to "1. b".',
    'an _old_ way': 'Line 1 would change from "an _old_ way" to "an *old* way".',
    '```\nnever closed': 'A line would be added at the end: "```".',
    'a\r\nb': 'Line 1 would change from "a\\u000d" to "a".',
  };
  for (const [source, reason] of Object.entries(cases)) {
    assert.equal(whyNotFormatted(source), reason);
    assert.equal(refused(source), reason);
  }
});

test('a long line is quoted from just before what would change', () => {
  const reason = refused(`${'word '.repeat(60)}_old_ ${'word '.repeat(60)}`);
  assert.match(reason, /^Line 1 would change from "….*_old_ .*…" to "….*\*old\* .*…"\.$/);
  assert.ok(reason.length < 200, reason);
});

test('a table or a rule does not open, since the editor would show its characters', () => {
  assert.equal(refused('Sizes:\n\n| a | b |\n| --- | ---: |\n| 1 | 2 |'), "Line 4 is part of a table, which the formatted editor can't show.");
  assert.equal(refused('Sizes:\na | b\n--|--\n1 | 2'), "Line 3 is part of a table, which the formatted editor can't show.");
  assert.equal(refused('- a\n\n\n---\nb'), "Line 4 is a horizontal rule, which the formatted editor can't show.");
});

test('the unusual ways to write a table, a rule or a heading do not open either', () => {
  const cases = {
    'a |\n-- |\n1 |': 'Line 2 is part of a table',
    'x\n\n> | a | b |\n> |---|:-:|\n> | 1 | 2 |': 'Line 4 is part of a table',
    '- - -': 'Line 1 is a horizontal rule',
    '- a\n- ---': 'Line 2 is a horizontal rule',
    '> a\n> \n> ---': 'Line 3 is a horizontal rule',
    'a\n===': "Line 2 is a heading's underline",
    'x\n\na\n---\nb': "Line 4 is a heading's underline",
    '> a\n> ==': "Line 2 is a heading's underline",
  };
  for (const [source, reason] of Object.entries(cases)) assert.equal(refused(source), `${reason}, which the formatted editor can't show.`);
});

test('the same characters in a code block, or a pipe in a sentence, do open', (t) => {
  for (const source of ['```\n---\n| --- | --- |\n```', 'a | b\n-- c', 'use `--a|--b`\n- x', '===\na', '-- |', '- a\n- -', '> a\n> | b |']) {
    assert.equal(open(t, source).text(), source);
  }
});

test('the check for tables and rules takes no time on a very long line', { timeout: 20_000 }, () => {
  for (const line of [`-${' '.repeat(50_000)}x`, `|-${' '.repeat(50_000)}x`, `${'- '.repeat(25_000)}x`, `${'-|'.repeat(25_000)}x`]) whyNotFormatted(`a\n${line}`);
});

// The grammar holds each of these, so only the loaded editor can say no.
const ALTERED = {
  'a space at the edge of bold': '** bold** text',
  'a space at the edge of italic': '*a *b',
  'spaces at the edges of a link': '[ l ](https://x.y)',
  'two bold runs side by side': '**a****b**',
  'a space inside bold at the start of a bullet': '- ** a**',
  'a lone carriage return in a bullet': '- a\rb',
  'a line separator at the start of a bullet': '- \u2028a',
};
for (const [name, source] of Object.entries(ALTERED)) {
  test(`${name} is caught once loaded`, () => {
    assert.equal(whyNotFormatted(source), undefined);
    assert.match(refused(source), /^Line 1 would change from ".+" to ".+"\.$/);
  });
}

test('unusual line ends never hang, and come back unchanged where the editor holds them', { timeout: 20_000 }, (t) => {
  for (const source of ['a\u2028b', '- a\u2028b', '- a\u2029b\n- c', 'a\rb']) assert.equal(open(t, source).text(), source);
  for (const source of ['- \r', '-\u2028a', '# a\rb', '> a\rb', '1.\u2029a']) {
    const opened = openDescription(source);
    if (opened.editor) {
      assert.equal(opened.text(), source);
      opened.editor.destroy();
    } else assert.match(opened.reason, /line/i);
  }
});

const LINK = { href: 'https://example.com' };
const MARKS = [
  ['bold', (c) => c.toggleBold(), '**word**'],
  ['italic', (c) => c.toggleItalic(), '*word*'],
  ['link', (c) => c.setLink(LINK), '[word](https://example.com)'],
];

test('bold, italic and link take each other\'s place on a selection', (t) => {
  for (const [first, on, was] of MARKS) {
    for (const [second, then, now] of MARKS.filter(([name]) => name !== first)) {
      const { editor, text } = open(t, 'a word here');
      editor.commands.setTextSelection(find(editor, 'word'));
      assert.equal(on(editor.chain()).run(), true);
      assert.equal(text(), `a ${was} here`);
      assert.equal(then(editor.chain()).run(), true, `${second} on ${first}`);
      assert.equal(text(), `a ${now} here`);
      assert.deepEqual([editor.isActive(first), editor.isActive(second)], [false, true]);
    }
  }
});

test('the direct commands say they worked, so a key is not left to the browser too', (t) => {
  const { editor, text } = open(t, 'a **word** here');
  editor.commands.setTextSelection(find(editor, 'word'));
  assert.equal(editor.commands.toggleItalic(), true);
  assert.equal(text(), 'a *word* here');
  assert.equal(editor.commands.toggleItalic(), true);
  assert.equal(text(), 'a word here');
});

test('with nothing selected, the next mark takes the place of the one being typed', (t) => {
  const { editor, text } = open(t, 'a ');
  editor.commands.setTextSelection(3);
  editor.chain().toggleBold().toggleItalic().run();
  assert.deepEqual([editor.isActive('bold'), editor.isActive('italic')], [false, true]);
  editor.view.dispatch(editor.state.tr.insertText('word'));
  assert.equal(text(), 'a *word*');
});

test('a mark over a mixed selection leaves one mark on every word', (t) => {
  const { editor, text } = open(t, '**a** *b* [c](https://x.y) `d` e');
  editor.commands.selectAll();
  editor.commands.toggleBold();
  // Code keeps its text and takes no other mark.
  assert.equal(text(), '**a b c** `d` **e**');
});

test('an address with a parenthesis is saved so that core reads all of it', (t) => {
  const { editor, text } = open(t, 'a word\n- [old](https://x.y/a(b)');
  editor.chain().setTextSelection(find(editor, 'word')).setLink({ href: 'https://x.y/a(b)c' }).run();
  assert.equal(text(), 'a [word](https://x.y/a(b%29c)\n- [old](https://x.y/a(b)');
  assert.equal(parseDescription(text())[0].content[1].href, 'https://x.y/a(b%29c');
});

test('a link the file has already keeps its address, whatever that is', (t) => {
  const source = 'See [notes](../a.md) and [files](ftp://example.com/f).\n- [call](tel:+123)\n\nLast';
  const { editor, text } = open(t, source);
  assert.equal(text(), source);
  replace(editor, 'Last', 'The end');
  replace(editor, 'ote', 'ew note');
  const edited = 'See [new notes](../a.md) and [files](ftp://example.com/f).\n- [call](tel:+123)\n\nThe end';
  assert.equal(text(), edited);
  // And in the draft that comes back after the tab was hidden.
  const again = openDescription(source, { doc: editor.getJSON() });
  t.after(() => again.editor.destroy());
  assert.equal(again.text(), edited);
});

test('a typed address is a web page or a mail address, or no link', () => {
  const cases = {
    'https://x.y/a?b=c#d': 'https://x.y/a?b=c#d',
    ' example.com/a b) ': 'https://example.com/a%20b%29',
    'localhost:3000/x': 'https://localhost:3000/x',
    'http://localhost': 'http://localhost',
    'someone@example.com': 'mailto:someone@example.com',
    'MAILTO:someone@example.com': 'MAILTO:someone@example.com',
  };
  for (const [typed, href] of Object.entries(cases)) assert.equal(linkAddress(typed), href);
  for (const typed of ['', 'word', '../a.md', 'C:\\a', 'https://', 'ftp://x.y', 'file:///c:/a', 'command:x', 'javascript:alert(1)']) assert.equal(linkAddress(typed), undefined, typed);
});

/** A key as the page's keydown event has it, from `Ctrl+Shift+B`. */
function key(combo, over = {}) {
  const parts = combo.split('+');
  const k = parts.at(-1);
  return { key: k, keyCode: k.charCodeAt(0), ctrlKey: parts.includes('Ctrl'), metaKey: parts.includes('Cmd'), altKey: parts.includes('Alt'), shiftKey: parts.includes('Shift'), getModifierState: () => false, ...over };
}

test('the editor keeps its formatting keys, and leaves the rest to VS Code', () => {
  const own = ['B', 'I', 'E', 'K', 'U', 'Z', 'Y', 'A', 'Shift+B', 'Shift+7', 'Shift+8', 'Shift+Z', 'Alt+C', 'Alt+0', 'Alt+2', 'Alt+6'];
  for (const k of own) {
    assert.equal(isEditorKey(key(`Ctrl+${k}`), false), true, k);
    assert.equal(isEditorKey(key(`Cmd+${k}`), true), true, k);
    // Ctrl+B on macOS moves the caret.
    assert.equal(isEditorKey(key(`Ctrl+${k}`), true), false, k);
    assert.equal(isEditorKey(key(k), false), false, k);
  }
  // Copy, cut and paste above all: VS Code does them for the page.
  for (const k of ['C', 'X', 'V', 'P', 'S', 'F', 'W', 'Shift+P', 'Shift+E', 'Alt+B', 'Alt+7']) assert.equal(isEditorKey(key(`Ctrl+${k}`), false), false, k);
  assert.equal(isEditorKey(key('Ctrl+Enter', { key: 'Enter', keyCode: 13 }), false), true);
  // A keyboard that types other letters, and AltGr, which types a character.
  assert.equal(isEditorKey(key('Ctrl+B', { key: 'и' }), false), true);
  assert.equal(isEditorKey(key('Ctrl+Alt+0', { key: '}', getModifierState: (m) => m === 'AltGraph' }), false), false);
});

test('an editor goes on from the document another one was left with', (t) => {
  const first = open(t, DESCRIPTION);
  replace(first.editor, 'slow', 'slow *');
  first.editor.commands.insertContentAt(0, { type: 'paragraph' });
  const doc = JSON.parse(JSON.stringify(first.editor.getJSON()));
  let updates = 0;
  const next = openDescription(DESCRIPTION, { doc, onUpdate: () => updates++ });
  t.after(() => next.editor.destroy());
  assert.deepEqual(next.editor.getJSON(), first.editor.getJSON());
  assert.equal(next.text(), first.text());
  assert.equal(updates, 0);
  // The lines nobody changed still have the file's own spacing.
  assert.ok(next.text().endsWith(DESCRIPTION.slice(DESCRIPTION.indexOf('Done when:'))));
});

test('a document this editor has no place for is refused, not shown in part', () => {
  for (const doc of [{ type: 'doc', content: [{ type: 'table' }] }, { type: 'doc', content: [{ type: 'bulletList' }] }, { nothing: 1 }]) {
    assert.match(openDescription('a', { doc }).reason, /another version/);
  }
});

const LIST = '- first\n- second\n- third';
const PRESSES = [
  ['bullets make an item of each paragraph', 'x\n\na\n\nb\n\ny', ['a', 'b'], 'toggleBulletList', 'x\n\n- a\n- b\n\ny'],
  ['bullets join the lists on either side', '- x\n\na\n\nb\n\n- y', ['a', 'b'], 'toggleBulletList', '- x\n- a\n- b\n- y'],
  ['bullets make one flat list of everything', 'a\n\n1. b\n2. c\n\n> d\n\n## e', 'all', 'toggleBulletList', '- a\n- b\n- c\n- d\n- e'],
  ['bullets again take one item out', LIST, ['second', 'second'], 'toggleBulletList', '- first\n\nsecond\n\n- third'],
  ['numbers turn a bullet list into a numbered one', LIST, ['first', 'second'], 'toggleOrderedList', '1. first\n2. second\n3. third'],
  ['a quote takes one item out of its list', LIST, ['second', 'second'], 'toggleBlockquote', '- first\n\n> second\n\n- third'],
  ['a quote takes a heading as a line', '## h', ['h', 'h'], 'toggleBlockquote', '> h'],
  ['a quote again gives the line back', '> a', ['a', 'a'], 'toggleBlockquote', 'a'],
];
for (const [name, source, select, button, expected] of PRESSES) {
  test(`flat lists and quotes: ${name}`, (t) => {
    const { editor, text } = open(t, source);
    if (select === 'all') editor.commands.selectAll();
    else editor.commands.setTextSelection({ from: find(editor, select[0]).from, to: find(editor, select[1]).to });
    assert.equal(editor.commands[button](), true);
    editor.state.doc.check();
    assert.equal(text(), expected);
  });
}
