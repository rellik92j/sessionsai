// View diff and Edit, then allow on a Chat here card (SA-123): what an Edit, MultiEdit or Write would make of its
// file, the input that allows the user's own version instead, and what the card shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { DIFF_TOOLS, diffFile, editedInput, proposedContent, uniqueSpan } = require('../out/proposedEdit');
const { allowLine, LiveChat } = require('../out/claudeChat');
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
  assert.equal(editedInput('Edit', input, NOTES, proposed, proposed), input);
  // Line ends alone do not count as an edit.
  assert.equal(editedInput('Edit', input, NOTES, proposed, proposed.replace(/\n/g, '\r\n')), input);
  const write = { file_path: FILE, content: 'x\n' };
  assert.equal(editedInput('Write', write, undefined, 'x\n', 'x\n'), write);
});

test('edited input: Write sends the edited text as its content', () => {
  assert.deepEqual(editedInput('Write', { file_path: FILE, content: 'first line\n' }, undefined, 'first line\n', 'my line\n'), { file_path: FILE, content: 'my line\n' });
});

test('edited input: Edit sends the smallest unique span of the file that covers every change', () => {
  const input = { file_path: FILE, old_string: 'helo', new_string: 'hello', replace_all: false };
  const proposed = proposedContent('Edit', input, NOTES).content;
  const edited = 'alpha\nhello, world\nomega\n';
  const out = editedInput('Edit', input, NOTES, proposed, edited);
  // Against the file now, "helo" became "hello,": the changed "o" occurs four times, "o " once.
  assert.deepEqual(out, { file_path: FILE, old_string: 'o ', new_string: 'lo, ', replace_all: false });
  assert.equal(applyEditInput(NOTES, out), edited);

  // Changes far apart: one span covers both, and it is unique.
  const far = 'alpha\nhello world\nOMEGA\n';
  const both = editedInput('Edit', input, NOTES, proposed, far);
  assert.equal(applyEditInput(NOTES, both), far);
  assert.equal(both.old_string, 'o world\nomega');
  assert.equal(both.new_string, 'lo world\nOMEGA');

  // A change inside a run that repeats: the span widens until it occurs once.
  const repeats = 'x = 1;\nx = 1;\nx = 1;\n';
  const changed = 'x = 1;\nx = 2;\nx = 1;\n';
  const r = editedInput('Edit', { file_path: FILE, old_string: 'a', new_string: 'b' }, repeats, repeats, changed);
  assert.equal(applyEditInput(repeats, r), changed);
  assert.ok(r.old_string.length <= 'x = 1;\nx = 1;\nx'.length, `a small span, not ${JSON.stringify(r.old_string)}`);

  // A pure insertion still has a non-empty old_string.
  const inserted = editedInput('Edit', input, NOTES, proposed, 'alpha\nNEW\nhelo world\nomega\n');
  assert.ok(inserted.old_string.length > 0);
  assert.equal(applyEditInput(NOTES, inserted), 'alpha\nNEW\nhelo world\nomega\n');
});

test('edited input: replace_all is turned off, and MultiEdit keeps its shape with one edit', () => {
  const text = 'a-x-b-x-c\n';
  const all = { file_path: FILE, old_string: 'x', new_string: 'y', replace_all: true };
  const proposed = proposedContent('Edit', all, text).content;
  const out = editedInput('Edit', all, text, proposed, 'a-y-b-z-c\n');
  assert.equal(out.replace_all, false);
  assert.equal(applyEditInput(text, out), 'a-y-b-z-c\n');

  const multi = { file_path: FILE, edits: [{ old_string: 'helo', new_string: 'hello' }, { old_string: 'omega', new_string: 'zeta' }] };
  const mp = proposedContent('MultiEdit', multi, NOTES).content;
  const m = editedInput('MultiEdit', multi, NOTES, mp, 'alpha\nhello world\nzeta!\n');
  assert.deepEqual(Object.keys(m).sort(), ['edits', 'file_path']);
  assert.equal(m.edits.length, 1);
  assert.equal(applyEditInput(NOTES, m.edits[0]), 'alpha\nhello world\nzeta!\n');
});

test('edited input: a missing or empty file is written whole; a CRLF file is matched with LF', () => {
  const create = { file_path: FILE, old_string: '', new_string: 'new\n' };
  assert.deepEqual(editedInput('Edit', create, undefined, 'new\n', 'mine\n'), { file_path: FILE, old_string: '', new_string: 'mine\n' });
  assert.deepEqual(editedInput('Edit', create, '', 'new\n', 'mine\n'), { file_path: FILE, old_string: '', new_string: 'mine\n' });

  const crlf = 'alpha\r\nhelo world\r\nomega\r\n';
  const input = { file_path: FILE, old_string: 'helo', new_string: 'hello' };
  const proposed = proposedContent('Edit', input, crlf).content;
  const out = editedInput('Edit', input, crlf, proposed, 'alpha\r\nhello world\r\nomega!\r\n');
  assert.doesNotMatch(out.old_string + out.new_string, /\r/, 'LF line ends, as Claude Code matches them');
  assert.equal(applyEditInput(NOTES, out), 'alpha\nhello world\nomega!\n');
});

test('uniqueSpan: the smallest unique span, and on a long repetitive text it still ends', () => {
  assert.deepEqual(uniqueSpan('abcabd', 0, 2), [0, 3], 'ab occurs twice; abc once');
  assert.deepEqual(uniqueSpan('abcabd', 5, 5), [5, 6], 'an empty change widens to one character, d, which occurs once');
  assert.deepEqual(uniqueSpan('abcabd', 3, 4), [2, 4], 'a and ab occur twice; ca once');
  const long = 'ab'.repeat(5000);
  const [a, b] = uniqueSpan(long, 5000, 5001);
  assert.ok(a <= 5000 && b >= 5001);
  const part = long.slice(a, b);
  assert.equal(long.indexOf(part), long.lastIndexOf(part));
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
