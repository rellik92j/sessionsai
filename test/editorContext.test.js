// Chat here's editor context (SA-345): the snapshot of the last editor, the blocks a message carries in Claude Code's own
// words, the chip's label, and the same blocks found again in a logged prompt (Chat here's or the official extension's),
// where they show as chips and stay out of the text, the title, search and handoffs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  contextBlocks,
  contextLabel,
  contextTitle,
  holdsContextBack,
  ideContextLabel,
  ideContextOf,
  MAX_SELECTION_CHARS,
  selectedLines,
  sessionPath,
  snapshotOf,
  splitIdeContext,
} = require('../out/editorContext');
const { ClaudeChat, LiveChat, userLine } = require('../out/claudeChat');
const { renderLive } = require('../out/chatView');
const { classifyUserContent, parseSession, parseTranscript } = require('../out/sessionParser');
const { collectHandoffFacts } = require('../out/handoff');

const read = (...p) => fs.readFileSync(path.join(__dirname, 'fixtures', ...p), 'utf8');
const cwd = path.join(os.tmpdir(), 'demo');
const file = path.join(cwd, 'src', 'app.ts');
const RELATED = 'This may or may not be related to the current task.';

/** A fake editor on `uri`, with the text `text` and a selection from [line, character] to [line, character]. */
function editor(uri, text, from = [0, 0], to = from) {
  return {
    document: { uri, getText: () => text },
    selection: { start: { line: from[0], character: from[1] }, end: { line: to[0], character: to[1] }, isEmpty: from[0] === to[0] && from[1] === to[1] },
  };
}
const fileUri = (p) => ({ scheme: 'file', fsPath: p, path: p.replace(/\\/g, '/') });

test('selected lines are 1-based, and a selection ending at the start of a line ends on the line before', () => {
  assert.deepEqual(selectedLines({ line: 1, character: 0 }, { line: 3, character: 0 }), { start: 2, end: 3 });
  assert.deepEqual(selectedLines({ line: 1, character: 4 }, { line: 3, character: 2 }), { start: 2, end: 4 });
  assert.deepEqual(selectedLines({ line: 5, character: 2 }, { line: 5, character: 9 }), { start: 6, end: 6 });
  // Within one line, ending at column 0 is not possible for a non-empty selection; a line from its start stays itself.
  assert.deepEqual(selectedLines({ line: 5, character: 0 }, { line: 5, character: 3 }), { start: 6, end: 6 });
});

test('a selection becomes an <ide_selection> block, the open file alone an <ide_opened_file> block', () => {
  const sel = snapshotOf(editor(fileUri(file), 'function alpha() {}', [11, 0], [13, 5]));
  assert.deepEqual(sel, { file, selection: { start: 12, end: 14, text: 'function alpha() {}' } });
  assert.deepEqual(contextBlocks(sel, cwd), [`<ide_selection>The user selected the lines 12 to 14 from src/app.ts:\nfunction alpha() {}\n\n${RELATED}</ide_selection>`]);
  assert.equal(contextLabel(sel, cwd), 'src/app.ts:12-14');
  assert.match(contextTitle(sel), /lines 12 to 14 of .*app\.ts, and their text/);

  const open = snapshotOf(editor(fileUri(file), 'whatever'));
  assert.deepEqual(open, { file });
  assert.deepEqual(contextBlocks(open, cwd), [`<ide_opened_file>The user opened the file src/app.ts in the IDE. ${RELATED}</ide_opened_file>`]);
  assert.equal(contextLabel(open, cwd), 'src/app.ts');
  assert.match(contextTitle(open), /the name of the open file/);

  const one = snapshotOf(editor(fileUri(file), 'x', [4, 1], [4, 2]));
  assert.equal(contextLabel(one, cwd), 'src/app.ts:5');
});

test('a file outside the session folder goes by its absolute path', () => {
  const outside = path.join(os.tmpdir(), 'elsewhere', 'notes.md');
  assert.equal(sessionPath(outside, cwd), outside);
  assert.equal(sessionPath(file, undefined), file);
  assert.equal(sessionPath(path.join(cwd, 'a', 'b.ts'), cwd), 'a/b.ts');
  assert.equal(contextLabel({ file: outside }, cwd), outside);
  // The session folder itself, and its parent, are not inside it.
  assert.equal(sessionPath(cwd, cwd), cwd);
  assert.equal(sessionPath(path.dirname(cwd), cwd), path.dirname(cwd));
});

test('a name inside the session folder that starts with .. stays relative', () => {
  assert.equal(sessionPath(path.join(cwd, '..cache', 'x.ts'), cwd), '..cache/x.ts');
  assert.equal(sessionPath(path.join(cwd, '..x'), cwd), '..x');
  assert.equal(contextLabel({ file: path.join(cwd, '..cache', 'x.ts') }, cwd), '..cache/x.ts');
});

test('a file on another drive goes by its absolute path', { skip: process.platform !== 'win32' }, () => {
  const winCwd = 'C:\\work\\demo';
  const other = 'D:\\notes\\a.md';
  assert.equal(sessionPath(other, winCwd), other);
});

test('a selection past 20,000 characters is cut, with a note to read the file', () => {
  const long = 'x'.repeat(MAX_SELECTION_CHARS + 50);
  const [block] = contextBlocks({ file, selection: { start: 1, end: 400, text: long } }, cwd);
  assert.ok(block.includes('x'.repeat(MAX_SELECTION_CHARS)));
  assert.ok(!block.includes('x'.repeat(MAX_SELECTION_CHARS + 1)));
  assert.match(block, /past 20,000 characters and was cut here\. Read the file for the rest\.\]\n\nThis may or may not/);
  assert.ok(ideContextOf(block), 'still a block the parser takes out');
});

test('untitled documents, notebook cells and other editors', () => {
  const untitled = { scheme: 'untitled', fsPath: 'Untitled-1', path: 'Untitled-1' };
  assert.equal(snapshotOf(editor(untitled, '')), undefined, 'an unsaved document with nothing selected sends nothing');
  const sel = snapshotOf(editor(untitled, 'draft text', [0, 0], [0, 5]));
  assert.deepEqual(sel, { untitled: 'Untitled-1', selection: { start: 1, end: 1, text: 'draft text' } });
  assert.match(contextBlocks(sel, cwd)[0], /^<ide_selection>The user selected the lines 1 to 1 from Untitled-1 \(unsaved\):\ndraft text/);
  assert.equal(contextLabel(sel, cwd), 'Untitled-1 (unsaved):1');

  const cell = { scheme: 'vscode-notebook-cell', fsPath: '', path: '/nb.ipynb' };
  const nb = path.join(cwd, 'nb.ipynb');
  const notebookOf = () => ({ file: nb, cell: 3 });
  const inCell = snapshotOf(editor(cell, 'print(1)', [0, 0], [1, 0]), notebookOf);
  assert.deepEqual(inCell, { file: nb, cell: 3, selection: { start: 1, end: 1, text: 'print(1)' } });
  assert.match(contextBlocks(inCell, cwd)[0], /from nb\.ipynb \(cell 3\):\nprint\(1\)/);
  assert.equal(contextLabel(inCell, cwd), 'nb.ipynb (cell 3):1');
  assert.deepEqual(contextBlocks(snapshotOf(editor(cell, ''), notebookOf), cwd), [`<ide_opened_file>The user opened the file nb.ipynb in the IDE. ${RELATED}</ide_opened_file>`]);
  assert.equal(snapshotOf(editor(cell, 'x'), () => undefined), undefined, 'a cell of no saved notebook');

  for (const scheme of ['output', 'git', 'vscode-userdata', 'vscode-settings']) {
    assert.equal(snapshotOf(editor({ scheme, fsPath: '/x', path: '/x' }, 'text', [0, 0], [0, 4])), undefined, scheme);
  }
  assert.deepEqual(contextBlocks(undefined, cwd), []);
  assert.equal(contextLabel(undefined, cwd), undefined);
});

test('a slash command or an @ mention holds the context back', () => {
  for (const text of ['/review', '  /compact now', 'Compare with @notes.txt', '@src/app.ts why?', 'See @"my folder/a b.txt"']) {
    assert.equal(holdsContextBack(text), true, text);
  }
  for (const text of ['Why does this fail?', 'mail me at a@b.com', 'a / b', 'the @ sign', '@']) {
    assert.equal(holdsContextBack(text), false, text);
  }
});

test('the stdin line carries the context blocks after the text and before the images', () => {
  const image = { mediaType: 'image/png', data: 'AAAA' };
  const block = contextBlocks({ file, selection: { start: 2, end: 3, text: 'a\nb' } }, cwd)[0];
  assert.deepEqual(JSON.parse(userLine('Why?', [], false, [block])).message.content, [
    { type: 'text', text: 'Why?' },
    { type: 'text', text: block },
  ]);
  assert.deepEqual(JSON.parse(userLine('Why?', [image], false, [block])).message.content, [
    { type: 'text', text: 'Why?' },
    { type: 'text', text: block },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ]);
  // No context, no images: the plain string, as before.
  assert.equal(JSON.parse(userLine('Why?', [], false, [])).message.content, 'Why?');
});

test('the chat sends the context with its message, and a bubble claims its replay with no echo', async () => {
  const spawns = [];
  const chat = new ClaudeChat({
    sessionId: 'sess-ctx',
    mode: 'ask',
    launch: () => ({ exe: '/bin/claude', cwd }),
    spawn: () => {
      const child = new EventEmitter();
      child.written = [];
      child.stdin = Object.assign(new EventEmitter(), { write: (s) => child.written.push(s), end: () => setImmediate(() => child.emit('exit', 0, null)) });
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
      spawns.push(child);
      return child;
    },
    onChange: () => undefined,
    onUnsent: () => undefined,
    log: () => undefined,
  });
  const block = contextBlocks({ file, selection: { start: 2, end: 3, text: 'a\nb' } }, cwd)[0];
  chat.send('Why?', [], { blocks: [block], label: 'src/app.ts:2-3' });
  await new Promise((r) => setImmediate(r));
  const sent = spawns[0].written.map((l) => JSON.parse(l)).filter((m) => m.type === 'user');
  assert.deepEqual(sent[0].message.content, [{ type: 'text', text: 'Why?' }, { type: 'text', text: block }]);
  const bubble = chat.live.pieces.find((p) => p.kind === 'user');
  assert.equal(bubble.text, 'Why?');
  assert.equal(bubble.context, 'src/app.ts:2-3');
  const html = renderLive(chat.live.pieces, true);
  assert.match(html, /prompt-context-chip/);
  assert.match(html, /src\/app\.ts:2-3/);
  assert.doesNotMatch(html, /ide_selection/);

  // Claude Code replays the line as it was given: the bubble takes its uuid, and its text matches with no echo.
  spawns[0].stdout.emit('data', Buffer.from(JSON.stringify({ type: 'user', isReplay: true, uuid: 'u-ctx-1', message: { role: 'user', content: sent[0].message.content } }) + '\n'));
  assert.equal(bubble.uuid, 'u-ctx-1');
  assert.equal(bubble.echo, undefined);
});

test('a live bubble finds its logged record by its typed text, the block left out', () => {
  const live = new LiveChat();
  live.addUser('Rename alpha to first', false, 0, 'src/app.ts:3-5');
  live.pieces[0].sentAt = Date.parse('2026-12-01T10:01:00.000Z');
  live.forget(read('claude-code', 'ide-context.jsonl'));
  assert.ok(!live.pieces.some((p) => p.kind === 'user'), 'gone once the log has it');
});

test('blocks are found only as whole text blocks, in either order, and other content stays', () => {
  const opened = { type: 'text', text: `<ide_opened_file>The user opened the file c:\\work\\demo\\src\\app.ts in the IDE. ${RELATED}</ide_opened_file>` };
  const typed = { type: 'text', text: 'Explain' };
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  assert.deepEqual(splitIdeContext([opened, typed, image]), { rest: [typed, image], context: [{ path: 'c:\\work\\demo\\src\\app.ts' }] });
  assert.deepEqual(splitIdeContext([typed]).context, []);
  // A tag inside other text, or in a string content, is the user's text.
  const inline = `Look at <ide_opened_file>The user opened the file a.ts in the IDE.</ide_opened_file>`;
  assert.deepEqual(splitIdeContext([{ type: 'text', text: inline }]).context, []);
  assert.deepEqual(splitIdeContext(inline), { rest: inline, context: [] });
  // Malformed wording, or an unknown tag: left as text.
  assert.equal(ideContextOf('<ide_selection>Something else</ide_selection>'), undefined);
  assert.equal(ideContextOf('<ide_diagnostics>2 warnings</ide_diagnostics>'), undefined);
  assert.deepEqual(ideContextOf(`<ide_selection>The user selected the lines 3 to 5 from src/app.ts:\nx\n\n${RELATED}</ide_selection>`), { path: 'src/app.ts', lines: [3, 5] });
  assert.equal(ideContextLabel({ path: 'c:\\work\\demo\\src\\app.ts', lines: [3, 5] }), 'app.ts:3-5');
  assert.equal(ideContextLabel({ path: '/work/demo/src/app.ts' }), 'app.ts');
  assert.equal(ideContextLabel({ path: 'src/app.ts', lines: [7, 7] }), 'src/app.ts:7');
});

test('a logged prompt with context blocks: chips, not text; a prompt of blocks alone still shows (fixture)', () => {
  const log = read('claude-code', 'ide-context.jsonl');
  const users = parseTranscript(log).filter((e) => e.role === 'user');
  assert.deepEqual(
    users.map((e) => e.parts.map((p) => p.text)),
    [
      ['Explain the app entry point'],
      ['Rename alpha to first'],
      ['[src/app.ts:7]'],
      ['<ide_diagnostics>2 warnings</ide_diagnostics>\nFix the warnings'],
      ['Does the logo match this?', '[image]'],
    ],
  );
  assert.deepEqual(
    users.map((e) => e.context),
    [[{ path: 'c:\\work\\demo\\src\\app.ts' }], [{ path: 'src/app.ts', lines: [3, 5] }], [{ path: 'src/app.ts', lines: [7, 7] }], undefined, [{ path: 'src/logo.svg' }]],
  );
  assert.equal(users[4].images.length, 1, 'the image is still found beside the block');
  assert.ok(users.every((e) => e.turn), 'each prompt starts its own turn, the one of blocks alone too');
  assert.ok(!users.some((e) => e.parts.some((p) => /ide_selection|ide_opened_file/.test(p.text))));

  const info = parseSession(log, 'f', 'p', '1dec0000-2222-4333-8444-955566667777');
  assert.equal(info.title, 'Explain the app entry point', 'the title is the typed text, not the block');
  assert.equal(info.firstPrompt, 'Explain the app entry point');
  assert.equal(info.lastPrompt, 'Does the logo match this?');
  assert.equal(info.promptCount, 5);
  assert.doesNotMatch(info.searchText, /ide_selection|ide_opened_file|may or may not be related/);
  assert.doesNotMatch(JSON.stringify(collectHandoffFacts(log)), /ide_selection|ide_opened_file|may or may not be related/);

  // A prompt of blocks alone is a prompt named by its file, never noise and never an empty title.
  const alone = classifyUserContent([{ type: 'text', text: `<ide_opened_file>The user opened the file src/x.ts in the IDE. ${RELATED}</ide_opened_file>` }]);
  assert.deepEqual(alone, { kind: 'prompt', text: '[src/x.ts]', context: [{ path: 'src/x.ts' }] });
  const onlyBlocks = parseSession(
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `<ide_selection>The user selected the lines 1 to 2 from src/x.ts:\nab\n\n${RELATED}</ide_selection>` }] }, uuid: 'x-1', timestamp: '2026-12-01T10:00:00.000Z', cwd: 'C:\\work\\demo' }),
      JSON.stringify({ type: 'assistant', message: { id: 'm', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] }, uuid: 'x-2', timestamp: '2026-12-01T10:00:01.000Z' }),
    ].join('\n'),
    'f',
    'p',
    'only-blocks',
  );
  assert.equal(onlyBlocks.title, '[src/x.ts:1-2]');
});
