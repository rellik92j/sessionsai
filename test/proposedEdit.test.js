// View diff and Edit, then allow on a Chat here card (SA-123): what an Edit, MultiEdit or Write would make of its
// file, the input that allows the user's own version instead, and what the card shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { DIFF_TOOLS, diffFile, editedInput, KEPT_MESSAGE, proposedContent, uniqueSpan } = require('../out/proposedEdit');
const { allowLine, denyLine, LiveChat } = require('../out/claudeChat');
const { renderLive } = require('../out/chatView');

const FILE = '/work/demo/notes.txt';
const NOTES = 'alpha\nhelo world\nomega\n';

/** What Claude Code's Edit makes of `text` with one Edit input: the old text, once, replaced. */
function applyEditInput(text, input) {
  const at = text.indexOf(input.old_string);
  assert.ok(at >= 0, `old_string ${JSON.stringify(input.old_string)} is in the file`);
  assert.equal(text.indexOf(input.old_string, at + 1), -1, `old_string ${JSON.stringify(input.old_string)} occurs once`);
  return text.slice(0, at) + input.new_string + text.slice(at + input.old_string.length);
}

test('the diff tools are Edit, MultiEdit and Write, and only with a file path', () => {
  assert.deepEqual([...DIFF_TOOLS].sort(), ['Edit', 'MultiEdit', 'Write']);
  assert.equal(diffFile('Edit', { file_path: FILE }), FILE);
  assert.equal(diffFile('Write', { file_path: FILE, content: '' }), FILE);
  assert.equal(diffFile('Bash', { command: 'ls', file_path: FILE }), undefined);
  assert.equal(diffFile('NotebookEdit', { notebook_path: FILE }), undefined);
  assert.equal(diffFile('Edit', {}), undefined);
  assert.equal(diffFile('Edit', { file_path: '' }), undefined);
});

test('proposed content: Edit replaces its text once, replace_all every time', () => {
  assert.deepEqual(proposedContent('Edit', { file_path: FILE, old_string: 'helo', new_string: 'hello' }, NOTES), { content: 'alpha\nhello world\nomega\n', problem: undefined });
  const twice = 'a-x-b-x-c';
  assert.equal(proposedContent('Edit', { file_path: FILE, old_string: 'x', new_string: 'yy', replace_all: true }, twice).content, 'a-yy-b-yy-c');
  // `$&` and the like are text, not replacement patterns.
  assert.equal(proposedContent('Edit', { file_path: FILE, old_string: 'helo', new_string: '$&$1' }, NOTES).content, 'alpha\n$&$1 world\nomega\n');
});

test('proposed content: an Edit that would fail still has content, and says why', () => {
  const missing = proposedContent('Edit', { file_path: FILE, old_string: 'goodbye', new_string: 'farewell' }, NOTES);
  assert.equal(missing.content, NOTES, 'the file unchanged');
  assert.equal(missing.problem, 'the text it replaces is not in the file');
  assert.equal(proposedContent('Edit', { file_path: FILE, old_string: 'x', new_string: 'y' }, 'x x x').problem, 'the text it replaces is in the file 3 times, and it replaces only one');
  assert.equal(proposedContent('Edit', { file_path: FILE, old_string: 'a', new_string: 'b' }, undefined).problem, 'the file does not exist');
  assert.equal(proposedContent('Edit', { file_path: FILE, old_string: 'alpha', new_string: 'alpha' }, NOTES).problem, 'it changes nothing');
  assert.match(proposedContent('Edit', { file_path: FILE, old_string: '', new_string: 'new' }, NOTES).problem, /already exists/);
  // An empty old_string writes a file that is missing or empty.
  assert.deepEqual(proposedContent('Edit', { file_path: FILE, old_string: '', new_string: 'new\n' }, undefined), { content: 'new\n', problem: undefined });
  assert.deepEqual(proposedContent('Edit', { file_path: FILE, old_string: '', new_string: 'new\n' }, ''), { content: 'new\n', problem: undefined });
});

test('proposed content: MultiEdit applies its edits in order, and names the one that fails', () => {
  const input = {
    file_path: FILE,
    edits: [
      { old_string: 'helo', new_string: 'hello' },
      { old_string: 'hello world', new_string: 'hello there' },
      { old_string: 'nowhere', new_string: 'x' },
      null,
    ],
  };
  const p = proposedContent('MultiEdit', input, NOTES);
  assert.equal(p.content, 'alpha\nhello there\nomega\n', 'the second edit sees the first');
  assert.equal(p.problem, 'edit 3 of 3: the text it replaces is not in the file');
  assert.equal(proposedContent('MultiEdit', { file_path: FILE }, NOTES), undefined, 'no edits list');
});

test('proposed content: Write is its content; a CRLF file is matched with LF and keeps CRLF', () => {
  assert.deepEqual(proposedContent('Write', { file_path: FILE, content: 'fresh\n' }, NOTES), { content: 'fresh\n' });
  assert.deepEqual(proposedContent('Write', { file_path: FILE }, undefined), { content: '' });
  const crlf = 'alpha\r\nhelo world\r\nomega\r\n';
  const p = proposedContent('Edit', { file_path: FILE, old_string: 'alpha\nhelo', new_string: 'alpha\nhello' }, crlf);
  assert.deepEqual(p, { content: 'alpha\r\nhello world\r\nomega\r\n', problem: undefined });
  assert.equal(proposedContent('Bash', { command: 'ls' }, NOTES), undefined);
});

test('edited input: an edit the same as the proposal sends the original input unchanged', () => {
  const input = { file_path: FILE, old_string: 'helo', new_string: 'hello', replace_all: false };
  const proposed = proposedContent('Edit', input, NOTES).content;
  assert.equal(editedInput('Edit', input, NOTES, proposed, proposed).input, input);
  // Line ends alone do not count as an edit.
  assert.equal(editedInput('Edit', input, NOTES, proposed, proposed.replace(/\n/g, '\r\n')).input, input);
  const write = { file_path: FILE, content: 'x\n' };
  assert.equal(editedInput('Write', write, undefined, 'x\n', 'x\n').input, write);
});

test('edited input: Write sends the edited text as its content', () => {
  assert.deepEqual(editedInput('Write', { file_path: FILE, content: 'first line\n' }, undefined, 'first line\n', 'my line\n'), { input: { file_path: FILE, content: 'my line\n' } });
});

test('edited input: Edit sends the smallest run of whole lines of the file that covers every change and occurs once', () => {
  const input = { file_path: FILE, old_string: 'helo', new_string: 'hello', replace_all: false };
  const proposed = proposedContent('Edit', input, NOTES).content;
  const edited = 'alpha\nhello, world\nomega\n';
  const { input: out } = editedInput('Edit', input, NOTES, proposed, edited);
  // A change inside one line sends that line, with its "\n", not the few characters that differ.
  assert.deepEqual(out, { file_path: FILE, old_string: 'helo world\n', new_string: 'hello, world\n', replace_all: false });
  assert.equal(applyEditInput(NOTES, out), edited);

  // Changes far apart: one run of lines covers both.
  const far = 'alpha\nhello world\nOMEGA\n';
  const both = editedInput('Edit', input, NOTES, proposed, far).input;
  assert.equal(applyEditInput(NOTES, both), far);
  assert.equal(both.old_string, 'helo world\nomega\n');
  assert.equal(both.new_string, 'hello world\nOMEGA\n');

  // A line the user ends with spaces keeps them: the span ends at the "\n", after them.
  const spaced = editedInput('Edit', input, NOTES, proposed, 'alpha\nhello world  \nomega\n').input;
  assert.equal(spaced.new_string, 'hello world  \n');

  // A change on a line that repeats: the run grows a line at a time until it occurs once.
  const repeats = 'x = 1;\nx = 1;\nx = 1;\ny = 0;\n';
  const changed = 'x = 1;\nx = 1;\nx = 2;\ny = 0;\n';
  const r = editedInput('Edit', { file_path: FILE, old_string: 'a', new_string: 'b' }, repeats, repeats, changed).input;
  assert.equal(applyEditInput(repeats, r), changed);
  assert.equal(r.old_string, 'x = 1;\ny = 0;\n', 'the changed line and the unique one below it');

  // A pure insertion still has a non-empty old_string: a whole line next to it.
  const inserted = editedInput('Edit', input, NOTES, proposed, 'alpha\nNEW\nhelo world\nomega\n').input;
  assert.match(inserted.old_string, /^[^\n]*\n$/, 'one whole line');
  assert.equal(applyEditInput(NOTES, inserted), 'alpha\nNEW\nhelo world\nomega\n');
  // So does a line added at the end, after the file's last "\n", and a line added to a file with no last "\n".
  const appended = editedInput('Edit', input, NOTES, proposed, NOTES + 'tail\n').input;
  assert.deepEqual([appended.old_string, appended.new_string], ['omega\n', 'omega\ntail\n']);
  const bare = 'one\ntwo';
  const added = editedInput('Edit', input, bare, bare, 'one\ntwo\nthree').input;
  assert.deepEqual([added.old_string, added.new_string], ['two', 'two\nthree']);
});

test('edited input: the span holds the changed lines only, not a neighbour the text after the change repeats', () => {
  const input = { file_path: FILE, old_string: 'x', new_string: 'y' };
  const lines = 'one\ntwo\nthree\n';
  const deleted = editedInput('Edit', input, lines, lines, 'one\nthree\n').input;
  assert.deepEqual([deleted.old_string, deleted.new_string], ['two\n', '']);
  assert.equal(applyEditInput(lines, deleted), 'one\nthree\n');
  // A change on the first line, where the common prefix is empty, is unaffected.
  const first = editedInput('Edit', input, lines, lines, 'three\n').input;
  assert.equal(applyEditInput(lines, first), 'three\n');
  assert.equal(first.old_string, 'one\ntwo\n');
});

test('edited input: the file edited back to what it is now is kept, not an edit that changes nothing', () => {
  const input = { file_path: FILE, old_string: 'helo', new_string: 'hello' };
  const proposed = proposedContent('Edit', input, NOTES).content;
  assert.deepEqual(editedInput('Edit', input, NOTES, proposed, NOTES), { kept: true });
  assert.deepEqual(editedInput('Edit', input, NOTES, proposed, NOTES.replace(/\n/g, '\r\n')), { kept: true }, 'line ends aside');
  const crlf = NOTES.replace(/\n/g, '\r\n');
  assert.deepEqual(editedInput('Edit', input, crlf, proposedContent('Edit', input, crlf).content, crlf), { kept: true });
  const multi = { file_path: FILE, edits: [{ old_string: 'helo', new_string: 'hello' }] };
  assert.deepEqual(editedInput('MultiEdit', multi, NOTES, proposedContent('MultiEdit', multi, NOTES).content, NOTES), { kept: true });
  // A new file edited down to nothing stays missing.
  assert.deepEqual(editedInput('Edit', { file_path: FILE, old_string: '', new_string: 'new\n' }, undefined, 'new\n', ''), { kept: true });
  // A Write of the file as it is does no harm, so it is sent.
  assert.deepEqual(editedInput('Write', { file_path: FILE, content: 'x\n' }, NOTES, 'x\n', NOTES), { input: { file_path: FILE, content: NOTES } });
});

test('edited input: replace_all is turned off, and MultiEdit keeps its shape with one edit', () => {
  const text = 'a-x-b-x-c\n';
  const all = { file_path: FILE, old_string: 'x', new_string: 'y', replace_all: true };
  const proposed = proposedContent('Edit', all, text).content;
  const out = editedInput('Edit', all, text, proposed, 'a-y-b-z-c\n').input;
  assert.equal(out.replace_all, false);
  assert.equal(applyEditInput(text, out), 'a-y-b-z-c\n');

  const multi = { file_path: FILE, edits: [{ old_string: 'helo', new_string: 'hello' }, { old_string: 'omega', new_string: 'zeta' }] };
  const mp = proposedContent('MultiEdit', multi, NOTES).content;
  const m = editedInput('MultiEdit', multi, NOTES, mp, 'alpha\nhello world\nzeta!\n').input;
  assert.deepEqual(Object.keys(m).sort(), ['edits', 'file_path']);
  assert.equal(m.edits.length, 1);
  assert.equal(applyEditInput(NOTES, m.edits[0]), 'alpha\nhello world\nzeta!\n');
});

test('edited input: a missing or empty file is written whole; a CRLF file is matched with LF', () => {
  const create = { file_path: FILE, old_string: '', new_string: 'new\n' };
  assert.deepEqual(editedInput('Edit', create, undefined, 'new\n', 'mine\n'), { input: { file_path: FILE, old_string: '', new_string: 'mine\n' } });
  assert.deepEqual(editedInput('Edit', create, '', 'new\n', 'mine\n'), { input: { file_path: FILE, old_string: '', new_string: 'mine\n' } });

  const crlf = 'alpha\r\nhelo world\r\nomega\r\n';
  const input = { file_path: FILE, old_string: 'helo', new_string: 'hello' };
  const proposed = proposedContent('Edit', input, crlf).content;
  const out = editedInput('Edit', input, crlf, proposed, 'alpha\r\nhello world\r\nomega!\r\n').input;
  assert.doesNotMatch(out.old_string + out.new_string, /\r/, 'LF line ends, as Claude Code matches them');
  assert.equal(applyEditInput(NOTES, out), 'alpha\nhello world\nomega!\n');
});

test('uniqueSpan: whole lines, the fewest that occur once, and on a long repetitive text it still ends', () => {
  const text = 'ab\ncd\nab\nef';
  assert.deepEqual(uniqueSpan(text, 4, 5), [3, 6], 'inside "cd": that line, which occurs once');
  assert.deepEqual(uniqueSpan(text, 0, 1), [0, 6], '"ab\\n" occurs twice; with the line below, once');
  assert.deepEqual(uniqueSpan(text, 3, 3), [3, 6], 'an empty change at a line start: "ab\\n" above occurs twice, "cd\\n" below once');
  assert.deepEqual(uniqueSpan(text, 11, 11), [9, 11], 'an empty change at the very end: the last line');
  assert.deepEqual(uniqueSpan(text, 1, 7), [0, 9], 'a change across lines: every line it touches');
  // Never part of a character: a change to one emoji in a line sends the whole line.
  const emoji = 'a😀b\nzz\n';
  const [s, e] = uniqueSpan(emoji, 1, 3);
  assert.equal(emoji.slice(s, e), 'a😀b\n');
  const long = 'ab\n'.repeat(5000);
  const [a, b] = uniqueSpan(long, 7500, 7501);
  assert.ok(a <= 7500 && b >= 7501);
  const part = long.slice(a, b);
  assert.equal(long.indexOf(part), long.lastIndexOf(part));
  assert.ok(a === 0 || long[a - 1] === '\n', 'starts at a line');
  assert.ok(b === long.length || long[b - 1] === '\n', 'ends at a line');
});

// ---------- the card ----------

const readStream = (name) =>
  fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

/** The permissions fixture up to its first tool result: a Bash card (req-b1), then an Edit card (req-e1). */
function twoCards() {
  const events = readStream('permissions.jsonl');
  const live = new LiveChat();
  live.addUser('Make the out folder and fix the typo in notes.txt.', false);
  const firstResult = events.findIndex((e) => e.type === 'user' && Array.isArray(e.message.content) && e.message.content[0]?.type === 'tool_result');
  for (const ev of events.slice(0, firstResult)) {
    live.apply(ev);
  }
  return live;
}

test('the card: View diff and Edit, then allow only on the waiting Edit card, not on Bash or answered ones', () => {
  const live = twoCards();
  let html = renderLive(live.pieces, true);
  assert.doesNotMatch(html, /data-perm-diff/, 'the Bash card waits first, and the Edit card behind it has no buttons');
  live.answer('req-b1', true);
  html = renderLive(live.pieces, true);
  assert.match(html, /data-perm-diff="view" data-request="req-e1"[\s\S]*View diff/);
  assert.match(html, /data-perm-diff="edit" data-request="req-e1"[\s\S]*Edit, then allow/);
  assert.doesNotMatch(html, /data-perm-diff="allow"/, 'no Allow with my edits before the editable diff is open');
  assert.match(html, /data-perm="allow" data-request="req-e1"/, 'Allow is still there');

  // While the editable diff is open: Allow with my edits; and a change that won't apply says so.
  html = renderLive(live.pieces, true, [], undefined, undefined, undefined, false, (rid) => (rid === 'req-e1' ? { editing: true, problem: 'the text it replaces is not in the file' } : undefined));
  assert.match(html, /data-perm-diff="allow" data-request="req-e1"[\s\S]*Allow with my edits/);
  assert.doesNotMatch(html, /data-perm-diff="edit"/);
  assert.match(html, /won't apply as proposed: the text it replaces is not in the file\./);

  // Answered: no diff buttons.
  live.answer('req-e1', true);
  assert.doesNotMatch(renderLive(live.pieces, true), /data-perm-diff/);
});

test('Allow with my edits: the waiting card is allowed once with the edited input, and says so', () => {
  const live = twoCards();
  const edited = { file_path: '/work/demo/notes.txt', old_string: 'helo world', new_string: 'hello, world' };
  assert.equal(live.allowEditedLine('req-e1', edited), undefined, 'not the waiting card');
  live.answer('req-b1', true);
  const line = live.allowEditedLine('req-e1', edited);
  assert.equal(line, allowLine('req-e1', edited));
  assert.deepEqual(JSON.parse(line).response.response, { behavior: 'allow', updatedInput: edited });
  assert.equal(live.allowEditedLine('req-e1', edited), undefined, 'already answered');
  assert.match(renderLive(live.pieces, true), /perm-outcome allowed[\s\S]*Allowed with your edits/);

  // The input unchanged (edits the same as the proposal) is a plain Allow on the card.
  const again = twoCards();
  again.answer('req-b1', true);
  const card = again.pendingPermissions()[0];
  assert.equal(again.allowEditedLine('req-e1', card.input), allowLine('req-e1', card.input));
  assert.match(renderLive(again.pieces, true), /perm-outcome allowed[\s\S]*<span>Allowed<\/span>/);
});

test('Allow with my edits on the file edited back to what it is: a deny saying the user kept it, and the card says so', () => {
  const live = twoCards();
  assert.equal(live.keptFileLine('req-e1'), undefined, 'not the waiting card');
  live.answer('req-b1', true);
  const line = live.keptFileLine('req-e1');
  assert.equal(line, denyLine('req-e1', KEPT_MESSAGE));
  assert.deepEqual(JSON.parse(line).response.response, { behavior: 'deny', message: 'The user reviewed the change and kept the file as it is.' });
  assert.equal(live.keptFileLine('req-e1'), undefined, 'already answered');
  assert.match(renderLive(live.pieces, true), /perm-outcome denied[\s\S]*Denied\. You kept the file as it is/);

  // Claude Code's error result for the kept call: the live row reads Declined, not Failed, as the logged one does (SA-238).
  const edit = live.pieces.find((p) => p.kind === 'tool' && p.name === 'Edit');
  assert.ok(edit?.toolUseId, 'the Edit call has a live row');
  live.apply({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: edit.toolUseId, is_error: true, content: KEPT_MESSAGE }] }, uuid: 'kept-1' });
  assert.equal(live.pieces.find((p) => p.kind === 'tool' && p.toolUseId === edit.toolUseId).status, 'denied');
  assert.match(renderLive(live.pieces, true), /class="chat-tool denied"[\s\S]*?<span class="tool-name">Edit<\/span>[\s\S]*?title="Declined"/);

  // The result's text alone, with no card this chat answered (one it never had the call's id for): declined too.
  const other = new LiveChat();
  other.addUser('go', false);
  other.apply({ type: 'assistant', message: { id: 'm-k', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_K1', name: 'Edit', input: { file_path: FILE, old_string: 'helo world', new_string: 'hello world' } }] }, uuid: 'k-1' });
  other.apply({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_K1', is_error: true, content: KEPT_MESSAGE }] }, uuid: 'k-2' });
  assert.equal(other.pieces.find((p) => p.kind === 'tool').status, 'denied');
});
