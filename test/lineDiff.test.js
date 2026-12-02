// An expanded Edit, MultiEdit or Write row in the transcript shows its change as a unified line diff: the logged hunks
// with line numbers when there are some, a new file's lines all added, or else a line diff of the edit's own text
// (SA-167).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  diffSequences,
  splitLines,
  patchRows,
  textRows,
  addedRows,
  changedWords,
  clipRows,
  inputString,
  editChange,
  changeCounts,
  renderChange,
} = require('../out/lineDiff');
const { parseTranscript, truncate } = require('../out/sessionParser');

/** Applies an edit script to `a`, to check it really gives `b`. */
const apply = (a, b, steps) => steps.filter((s) => s.op !== '-').map((s) => (s.op === '=' ? a[s.a] : b[s.b]));
const kinds = (rows) => rows.map((r) => `${{ context: ' ', removed: '-', added: '+', gap: '~' }[r.kind]}${r.text}`);

test('the edit script turns one sequence into the other, with as few changes as can be', () => {
  const cases = [
    [[], []],
    [['a'], []],
    [[], ['a']],
    [['a', 'b', 'c'], ['a', 'b', 'c']],
    [['a', 'b', 'c', 'a', 'b', 'b', 'a'], ['c', 'b', 'a', 'b', 'a', 'c']],
    [['x', 'a', 'b', 'y'], ['x', 'b', 'a', 'y']],
    ['the quick brown fox'.split(''), 'the quack brown box'.split('')],
  ];
  for (const [a, b] of cases) {
    const steps = diffSequences(a, b);
    assert.deepEqual(apply(a, b, steps), b);
    // Every item of a is either kept or removed, in order.
    assert.deepEqual(steps.filter((s) => s.op !== '+').map((s) => s.a), a.map((_, i) => i));
  }
  // Myers' classic example: 5 edits.
  const steps = diffSequences([...'abcabba'], [...'cbabac']);
  assert.equal(steps.filter((s) => s.op !== '=').length, 5);
});

test('a pair too unlike to diff cheaply gives no script', () => {
  const a = Array.from({ length: 50 }, (_, i) => `a${i}`);
  const b = Array.from({ length: 50 }, (_, i) => `b${i}`);
  assert.equal(diffSequences(a, b, 20), undefined);
  assert.equal(diffSequences(a, b).filter((s) => s.op !== '=').length, 100);
});

test('lines: CRLF reads as LF, and a final newline ends the last line', () => {
  assert.deepEqual(splitLines(''), []);
  assert.deepEqual(splitLines('one\r\ntwo\n'), ['one', 'two']);
  assert.deepEqual(splitLines('one\n\n'), ['one', '']);
});

test('logged hunks become numbered rows, with a gap between hunks', () => {
  const rows = patchRows([
    { oldStart: 9, oldLines: 4, newStart: 9, newLines: 5, lines: [' a();', '-b(1);', '+b(2);', '+c();', ' d();', '\\ No newline at end of file'] },
    { oldStart: 40, oldLines: 2, newStart: 41, newLines: 1, lines: [' x();', '-y();'] },
  ]);
  assert.deepEqual(kinds(rows), [' a();', '-b(1);', '+b(2);', '+c();', ' d();', '~', ' x();', '-y();']);
  assert.deepEqual(
    rows.map((r) => [r.oldLine, r.newLine]),
    [[9, 9], [10, undefined], [undefined, 10], [undefined, 11], [11, 12], [undefined, undefined], [40, 41], [41, undefined]],
  );
  // The changed number is marked, in the removed line and the added line it pairs with.
  assert.deepEqual(rows[1].words, [[2, 3]]);
  assert.deepEqual(rows[2].words, [[2, 3]]);
  assert.equal(rows[3].words, undefined);
});

test('an edit with no hunks: a line diff of its own text, context kept, unnumbered', () => {
  const before = 'function f() {\n  const mode = "slow";\n  return mode;\n}';
  const after = 'function f() {\n  const mode = "fast";\n  log(mode);\n  return mode;\n}';
  const rows = textRows(before, after);
  assert.deepEqual(kinds(rows), [' function f() {', '-  const mode = "slow";', '+  const mode = "fast";', '+  log(mode);', '   return mode;', ' }']);
  assert.ok(rows.every((r) => r.oldLine === undefined && r.newLine === undefined));
  assert.equal(rows[1].text.slice(...rows[1].words[0]), 'slow');
  assert.equal(rows[2].text.slice(...rows[2].words[0]), 'fast');
});

test('changed words: a phrase marks as one span, an unrelated line not at all', () => {
  const w = changedWords('if (a && b) return x;', 'if (a || c) return x;');
  assert.deepEqual(w.before.map(([s, e]) => 'if (a && b) return x;'.slice(s, e)), ['&& b']);
  assert.deepEqual(w.after.map(([s, e]) => 'if (a || c) return x;'.slice(s, e)), ['|| c']);
  assert.equal(changedWords('alpha beta', 'gamma delta'), undefined);
  assert.equal(changedWords('x'.repeat(2000), 'y'), undefined);
});

test('a new file: every line added, numbered from 1', () => {
  const rows = addedRows('one\ntwo\n');
  assert.deepEqual(kinds(rows), ['+one', '+two']);
  assert.deepEqual(rows.map((r) => r.newLine), [1, 2]);
});

test('clipping keeps whole rows to the budget and counts the lines left out', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ kind: 'added', text: `line ${i}` }));
  assert.deepEqual(clipRows(rows, 4).hidden, 6);
  assert.equal(clipRows(rows, 4).rows.length, 4);
  // By characters: each row is 6 long.
  assert.equal(clipRows(rows, 100, 20).rows.length, 3);
  // A gap is not a line, and is not left hanging at the end.
  const withGap = [{ kind: 'context', text: 'a' }, { kind: 'gap', text: '' }, { kind: 'added', text: 'b' }];
  assert.deepEqual(clipRows(withGap, 2), { rows: [{ kind: 'context', text: 'a' }], hidden: 1 });
});

test('a string field reads back from a tool input, whole or cut', () => {
  const content = 'line "one"\n\tline two é\n'.repeat(300);
  const json = JSON.stringify({ file_path: 'C:\\repo\\a.txt', content }, null, 2);
  assert.deepEqual(inputString(json, 'content'), { text: content });
  const cut = inputString(truncate(json), 'content');
  assert.ok(cut.cut > 0);
  assert.ok(content.startsWith(cut.text) && cut.text.length > 3000);
  // A cut inside an escape drops it rather than failing.
  for (const at of [100, 101, 102, 103, 104, 105, 106]) {
    const text = JSON.stringify({ content: 'ab\u00e9\\\n'.repeat(40) }, null, 2);
    const r = inputString(truncate(text, at), 'content');
    assert.ok(r && 'ab\u00e9\\\n'.repeat(40).startsWith(r.text), `cut at ${at}`);
  }
  assert.equal(inputString(json, 'missing'), undefined);
  assert.equal(inputString('not json', 'content'), undefined);
});

// The SA-166 fixture: an Edit, a MultiEdit, a Write that created a file, one that overwrote one, an Edit of a file of
// 10,000+ characters (no file before, hunks still logged), and an old-style Edit with neither.
const LOG = path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl');
const tools = parseTranscript(fs.readFileSync(LOG, 'utf8')).flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));

test('each edit in a log picks the right source for its change', () => {
  const [edit, multi, create, overwrite, large, old] = tools;
  // Logged hunks: numbered.
  for (const t of [edit, multi, overwrite, large]) {
    const c = editChange(t);
    assert.equal(c.numbered, true, t.name);
  }
  assert.deepEqual(kinds(editChange(overwrite).rows), [' {', '   "name": "demo",', '-  "debug": false', '+  "debug": true', ' }']);
  assert.equal(editChange(large).rows[0].oldLine, 410);
  // A new file: its content, all added.
  const created = editChange(create);
  assert.equal(created.numbered, true);
  assert.ok(created.rows.length > 0 && created.rows.every((r) => r.kind === 'added'));
  assert.equal(created.rows[0].newLine, 1);
  // No hunks: the edit's own text, unnumbered.
  const plain = editChange(old);
  assert.equal(plain.numbered, false);
  assert.ok(plain.rows.some((r) => r.kind === 'removed') && plain.rows.some((r) => r.kind === 'added'));
});

test('fallbacks: a MultiEdit without hunks diffs edit by edit; a Write that overwrote with no hunks shows its input', () => {
  const input = JSON.stringify({ file_path: 'C:\\repo\\a.ts', edits: [{ old_string: 'a = 1', new_string: 'a = 2' }, { old_string: 'b = 1', new_string: 'b = 2' }] }, null, 2);
  const c = editChange({ kind: 'tool_use', name: 'MultiEdit', input });
  assert.deepEqual(kinds(c.rows), ['-a = 1', '+a = 2', '~', '-b = 1', '+b = 2']);
  assert.equal(c.numbered, false);
  const write = { kind: 'tool_use', name: 'Write', input: JSON.stringify({ file_path: 'C:\\repo\\a.ts', content: 'x' }, null, 2) };
  assert.equal(editChange(write), undefined);
  assert.equal(editChange({ ...write, fileBefore: { line: 3 } }), undefined);
  assert.equal(editChange({ kind: 'tool_use', name: 'Bash', input: '{}' }), undefined);
});

test('a cut edit text says how much is not shown', () => {
  const before = 'x\n'.repeat(3000);
  const c = editChange({ kind: 'tool_use', name: 'Edit', input: '{}', diff: { before: truncate(before), after: 'y' } });
  assert.ok(c.omittedChars > 0);
  assert.equal(changeCounts(c), undefined);
  assert.ok(!c.rows.some((r) => /more characters/.test(r.text)), 'the cut marker is not a line of the diff');
  assert.match(renderChange(c), /<div class="diff-more">… [\d,]+ more lines, [\d,]+ more characters<\/div>/);
});

test('the rendered diff: a gutter when numbered, signs, marked words, escaped text, and a count of what is clipped', () => {
  const numbered = renderChange({ rows: patchRows([{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, lines: [' <a>', '-x = 1', '+x = 2'] }]), numbered: true });
  assert.match(numbered, /^<div class="diff line-diff"><table>/);
  assert.match(numbered, /<tr class="ctx"><td class="ln">3<\/td><td class="ln">3<\/td><td class="sign"> <\/td><td class="code">&lt;a&gt;<\/td><\/tr>/);
  assert.match(numbered, /<tr class="del"><td class="ln">4<\/td><td class="ln"><\/td><td class="sign">-<\/td><td class="code">x = <span class="w">1<\/span><\/td><\/tr>/);
  assert.match(numbered, /<tr class="add"><td class="ln"><\/td><td class="ln">4<\/td><td class="sign">\+<\/td><td class="code">x = <span class="w">2<\/span><\/td><\/tr>/);
  assert.doesNotMatch(numbered, /diff-more/);
  const plain = renderChange({ rows: textRows('a', 'b'), numbered: false });
  assert.doesNotMatch(plain, /class="ln"/);
  // Clipped: the rows that fit, then how many lines more, the parser's omitted ones included.
  const long = renderChange({ rows: addedRows(Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n')), numbered: true, omittedLines: 5 }, 10);
  assert.equal((long.match(/<tr /g) || []).length, 10);
  assert.match(long, /<div class="diff-more">… 25 more lines<\/div>$/);
  assert.match(renderChange({ rows: [], numbered: true, omittedLines: 1 }), /^<div class="diff-more">… 1 more line<\/div>$/);
});

test('words are marked only on the rows a clipped diff shows', () => {
  // A patch at the parser's cap: 1,000 removed lines, then the 1,000 that replaced them.
  const lines = [...Array.from({ length: 1000 }, (_, i) => `-let value${i} = 1;`), ...Array.from({ length: 1000 }, (_, i) => `+let value${i} = 2;`)];
  const c = editChange({ kind: 'tool_use', name: 'Edit', input: '{}', patch: [{ oldStart: 1, oldLines: 1000, newStart: 1, newLines: 1000, lines }] });
  assert.ok(c.rows.every((r) => !r.words), 'making the rows marks nothing');
  const html = renderChange(c);
  const shown = (html.match(/<tr /g) || []).length;
  assert.equal(shown, 200);
  const marked = c.rows.map((r, i) => (r.words ? i : -1)).filter((i) => i >= 0);
  assert.ok(marked.length > 0 && marked.every((i) => i < shown), 'only shown rows carry words');
  assert.equal((html.match(/<span class="w">/g) || []).length, marked.length);
  // The shown rows are marked as they were when every row was.
  assert.match(html, /<td class="code">let value0 = <span class="w">1<\/span>;<\/td>/);
});

test('a created file with no content says so', () => {
  const write = { kind: 'tool_use', name: 'Write', input: JSON.stringify({ file_path: 'C:\\repo\\empty.txt', content: '' }, null, 2), fileBefore: { created: true } };
  const c = editChange(write);
  assert.equal(c.empty, true);
  assert.match(renderChange(c), /^<div class="diff-more">\(empty file\)<\/div>$/);
  const filled = editChange({ ...write, input: JSON.stringify({ content: 'x' }, null, 2) });
  assert.doesNotMatch(renderChange(filled), /empty file/);
});

test('counts: lines removed and added, when the rows hold the whole change', () => {
  assert.deepEqual(changeCounts({ rows: textRows('a\nb', 'a\nc\nd'), numbered: false }), { removed: 1, added: 2 });
  assert.equal(changeCounts({ rows: [], numbered: true, omittedLines: 3 }), undefined);
});
