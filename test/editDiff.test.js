// One logged edit as the two sides of a diff, for Open diff on its transcript row (SA-168): the whole file before and
// after when the log has the file before, otherwise the changed text alone, read from the call's result record.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { canOpenEditDiff, changesByFile, editDiffCalls, editDiffTitle, editSides, readEditSides, readWholeChange, readWholeChanges, wholeChangeTitle } = require('../out/loggedEdits');
const { collectInsights } = require('../out/insights');

const FIXTURES = path.join(__dirname, 'fixtures', 'claude-code');
const PATCHES = path.join(FIXTURES, 'edit-patches.jsonl');
const EDITED = path.join(FIXTURES, 'user-modified-edits.jsonl');
const toolsOf = (entries) => entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));

const APP0 = 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 6;\nconst g = 7;\nconst h = 8;\nconst i = 9;\nconst j = 10;\n// ONLY-IN-THE-FILE-BEFORE: never in a hunk\nexport {};\n';
const APP1 = APP0.replace('const b = 2;', 'const b = 20;');
const APP2 = APP1.replace('const d = 4;', 'const d = 40;').replace('const f = 6;', 'const f = 60;');
const CONFIG0 = '{\n  "name": "demo",\n  "debug": false\n}\n';

/** A temporary log of these records, one per line; removed after the test. */
function tempLog(t, records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-edit-diff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

/** An assistant record with one tool call, and the user record with its result and `toolUseResult`. */
function editRecords(n, name, input, useResult) {
  const id = `toolu_e2d_${n}`;
  return [
    { type: 'assistant', uuid: `a-${n}`, message: { id: `m-${n}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', uuid: `u-${n}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Done.' }] }, toolUseResult: useResult },
  ];
}

test('each new-style edit points at its result record; an old-style one does not', () => {
  const [edit, multi, create, overwrite, large, old] = toolsOf(parseTranscript(fs.readFileSync(PATCHES, 'utf8')));
  assert.deepEqual(edit.resultRef, { line: 2, uuid: '7c7c7c7c-1003-4000-8000-000000000001' });
  assert.deepEqual(multi.resultRef, { line: 4, uuid: '7c7c7c7c-1005-4000-8000-000000000001' });
  assert.equal(create.resultRef.line, 6);
  assert.equal(overwrite.resultRef.line, 8);
  // No file before, but hunks: the record still has the whole old and new text.
  assert.equal(large.resultRef.line, 10);
  assert.equal(old.resultRef, undefined);
});

test('with the file before, the diff is the whole file before and after the call', async () => {
  const [edit, multi, create, overwrite, large, old] = toolsOf(parseTranscript(fs.readFileSync(PATCHES, 'utf8')));
  assert.deepEqual(await readEditSides(PATCHES, edit), { before: APP0, after: APP1, span: false });
  // A MultiEdit's edits, all applied, from its result's edits.
  assert.deepEqual(await readEditSides(PATCHES, multi), { before: APP1, after: APP2, span: false });
  // A Write that created its file: empty before.
  assert.deepEqual(await readEditSides(PATCHES, create), { before: '', after: '# Notes\n\nA first draft.\n', span: false });
  assert.deepEqual(await readEditSides(PATCHES, overwrite), { before: CONFIG0, after: CONFIG0.replace('false', 'true'), span: false });
  // Without it (a file of 10,000 characters or more; older Claude Code): the old text against the new text alone.
  assert.deepEqual(await readEditSides(PATCHES, large), { before: 'const limit = 5;', after: 'const limit = 50;', span: true });
  assert.deepEqual(await readEditSides(PATCHES, old), { before: 'red', after: 'blue', span: true });
});

test('an edit the user changed before allowing it shows what ran', async () => {
  const [edit, write, plain] = toolsOf(parseTranscript(fs.readFileSync(EDITED, 'utf8')));
  assert.deepEqual(await readEditSides(EDITED, edit), { before: 'helo world\nsecond line\n', after: 'farewell world\nsecond line\n', span: false });
  assert.deepEqual(await readEditSides(EDITED, write), { before: '', after: '# Notes\n\nThe version the user kept.\n', span: false });
  assert.deepEqual(await readEditSides(EDITED, plain), { before: '# Notes\n\nThe version the user kept.\n', after: '# Project notes\n\nThe version the user kept.\n', span: false });
});

test('text the transcript cut at 4,000 characters comes whole from the result record', async (t) => {
  const long = Array.from({ length: 300 }, (_, i) => `line ${i} of a long replacement`).join('\n');
  const file = tempLog(t, editRecords(1, 'Edit', { file_path: '/w/big.ts', old_string: 'export {};', new_string: long }, {
    filePath: '/w/big.ts',
    oldString: 'export {};',
    newString: long,
    originalFile: null,
    structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-export {};', '+line 0'] }],
    userModified: false,
    replaceAll: false,
  }));
  const [call] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  assert.match(call.input, /more characters\)$/, 'the transcript keeps the input cut');
  assert.deepEqual(await readEditSides(file, call), { before: 'export {};', after: long, span: true });
});

test('a file with CRLF line ends keeps them after the edit', async (t) => {
  const before = 'one\r\ntwo\r\nthree\r\n';
  const file = tempLog(t, editRecords(1, 'Edit', { file_path: 'C:\\w\\crlf.txt', old_string: 'two', new_string: 'TWO' }, {
    filePath: 'C:\\w\\crlf.txt',
    oldString: 'two',
    newString: 'TWO',
    originalFile: before,
    structuredPatch: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-two', '+TWO'] }],
    replaceAll: false,
  }));
  const [call] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(await readEditSides(file, call), { before, after: 'one\r\nTWO\r\nthree\r\n', span: false });
});

test('a Write over a file the log has no file before for shows its hunks; with neither, nothing', async (t) => {
  const file = tempLog(t, [
    ...editRecords(1, 'Write', { file_path: '/w/a.txt', content: 'x\nB\ny\nz\nD\n' }, {
      type: 'update',
      filePath: '/w/a.txt',
      content: 'x\nB\ny\nz\nD\n',
      originalFile: null,
      structuredPatch: [
        { oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' x', '-b', '+B', ' y'] },
        { oldStart: 9, oldLines: 2, newStart: 9, newLines: 2, lines: [' z', '-d', '+D'] },
      ],
    }),
    ...editRecords(2, 'Write', { file_path: '/w/b.txt', content: 'new\n' }, { type: 'update', filePath: '/w/b.txt', content: 'new\n', originalFile: null, structuredPatch: [] }),
  ]);
  const [hunks, neither] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(await readEditSides(file, hunks), { before: 'x\nb\ny\n⋯\nz\nd\n', after: 'x\nB\ny\n⋯\nz\nD\n', span: true });
  assert.equal(await readEditSides(file, neither), undefined);
});

test('a log rewritten since it was drawn, or gone, falls back to what the transcript kept', async (t) => {
  const records = editRecords(1, 'Edit', { file_path: '/w/a.txt', old_string: 'a', new_string: 'b' }, { oldString: 'a', newString: 'b', originalFile: 'a\n', structuredPatch: [], replaceAll: false });
  const file = tempLog(t, records);
  const [call] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(await readEditSides(file, call), { before: 'a\n', after: 'b\n', span: false });
  // Another record on that line now: its uuid does not match.
  records[1].uuid = 'someone-else';
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.deepEqual(await readEditSides(file, call), { before: 'a', after: 'b', span: true });
  assert.deepEqual(await readEditSides(path.join(path.dirname(file), 'missing.jsonl'), call), { before: 'a', after: 'b', span: true });
});

test('another source: the replaced and replacement text it kept', () => {
  const call = { kind: 'tool_use', id: 'c1', name: 'str_replace_editor', input: '{}', args: { path: '/w/a.py' }, diff: { before: 'x = 1', after: 'x = 2' }, result: { text: '', isError: false } };
  assert.equal(canOpenEditDiff(call), true);
  assert.deepEqual(editSides(call, undefined), { before: 'x = 1', after: 'x = 2', span: true });
});

test('a MultiEdit with no file before shows its edits one after another', () => {
  const input = JSON.stringify({ file_path: '/w/a.ts', edits: [{ old_string: 'a\n', new_string: 'A\n' }, { old_string: 'b', new_string: 'B' }] }, null, 2);
  const call = { kind: 'tool_use', id: 'm1', name: 'MultiEdit', input, args: { file_path: '/w/a.ts' }, result: { text: '', isError: false } };
  assert.deepEqual(editSides(call, undefined), { before: 'a\n⋯\nb', after: 'A\n⋯\nB', span: true });
});

test('which rows offer Open diff, and how their diffs are titled', () => {
  const entries = parseTranscript(fs.readFileSync(PATCHES, 'utf8'));
  const [edit, multi, create, overwrite, large] = toolsOf(entries);
  const calls = editDiffCalls(entries);
  assert.equal(calls.length, 6);
  assert.equal(editDiffTitle(calls, edit, false), 'app.ts, edit 1 of 2');
  assert.equal(editDiffTitle(calls, multi, false), 'app.ts, edit 2 of 2');
  assert.equal(editDiffTitle(calls, create, false), 'notes.md, edit 1 of 1');
  assert.equal(editDiffTitle(calls, overwrite, false), 'config.json, edit 1 of 1');
  assert.equal(editDiffTitle(calls, large, true), 'large.ts, edit 1 of 1, changed text only');
  // A failed edit, one with no id, and a tool that edits nothing offer none.
  const base = { kind: 'tool_use', id: 'x', name: 'Edit', input: '{}', args: { file_path: '/w/a.ts' } };
  assert.equal(canOpenEditDiff(base), true);
  assert.equal(canOpenEditDiff({ ...base, result: { text: 'String not found', isError: true } }), false);
  assert.equal(canOpenEditDiff({ ...base, id: undefined }), false);
  assert.equal(canOpenEditDiff({ ...base, name: 'Read' }), false);
});

// ---------- a file's whole change in a session (SA-169) ----------

test("a file's whole change: before the session's first change of it against after its last", async () => {
  const entries = parseTranscript(fs.readFileSync(PATCHES, 'utf8'));
  const changes = changesByFile(entries);
  assert.deepEqual([...changes.keys()], ['C:\\repo\\app.ts', 'C:\\repo\\notes.md', 'C:\\repo\\config.json', 'C:\\repo\\large.ts', 'C:\\repo\\old.txt']);
  // The Edit then the MultiEdit of app.ts: the file before the first against the file after the second.
  const app = await readWholeChange(PATCHES, changes.get('C:\\repo\\app.ts'));
  assert.deepEqual(app, { before: APP0, after: APP2, created: false, changes: 2, outside: false });
  assert.equal(wholeChangeTitle('C:\\repo\\app.ts', app), 'app.ts (before the session) ↔ after its 2 changes');
  // A file the session created: empty before.
  const notes = await readWholeChange(PATCHES, changes.get('C:\\repo\\notes.md'));
  assert.deepEqual(notes, { before: '', after: '# Notes\n\nA first draft.\n', created: true, changes: 1, outside: false });
  assert.equal(wholeChangeTitle('/w/notes.md', notes), 'notes.md (new in the session) ↔ after its change');
  // No file before the first change (a file of 10,000 characters or more; older Claude Code): none to build.
  assert.deepEqual(await readWholeChange(PATCHES, changes.get('C:\\repo\\large.ts')), { missing: 'before' });
  assert.deepEqual(await readWholeChange(PATCHES, changes.get('C:\\repo\\old.txt')), { missing: 'before' });
  // Session details offers it where the log has the file before the first change.
  const changed = collectInsights(entries).changed;
  const logged = Object.fromEntries(changed.map((f) => [f.path.split('\\').pop(), !!f.beforeLogged]));
  assert.deepEqual(logged, { 'app.ts': true, 'notes.md': true, 'config.json': true, 'large.ts': false, 'old.txt': false });
});

test("every changed file's whole change in one read, the same as each file's on its own (SA-171)", async () => {
  const changes = changesByFile(parseTranscript(fs.readFileSync(PATCHES, 'utf8')));
  const all = await readWholeChanges(PATCHES, changes);
  assert.deepEqual([...all.keys()], [...changes.keys()]);
  for (const [file, calls] of changes) {
    assert.deepEqual(all.get(file), await readWholeChange(PATCHES, calls), file);
  }
  // A file with no changes listed has none to build, and a log that cannot be read leaves what the transcript kept.
  const none = await readWholeChanges(PATCHES, new Map([['/w/none.txt', []]]));
  assert.deepEqual(none.get('/w/none.txt'), { missing: 'before' });
  const gone = await readWholeChanges(path.join(path.dirname(PATCHES), 'no-such-log.jsonl'), changes);
  assert.deepEqual([...gone.keys()], [...changes.keys()]);
});

test('a change the log has no file before is applied to what the changes before it left', async (t) => {
  const before = 'one\ntwo\nthree\n';
  const file = tempLog(t, [
    ...editRecords(1, 'Edit', { file_path: '/w/a.txt', old_string: 'one', new_string: 'ONE' }, { oldString: 'one', newString: 'ONE', originalFile: before, structuredPatch: [], replaceAll: false }),
    ...editRecords(2, 'Edit', { file_path: '/w/a.txt', old_string: 'three', new_string: 'THREE' }, { oldString: 'three', newString: 'THREE', originalFile: null, structuredPatch: [], replaceAll: false }),
    ...editRecords(3, 'Write', { file_path: '/w/b.txt', content: 'b\n' }, { type: 'create', filePath: '/w/b.txt', content: 'b\n', structuredPatch: [], originalFile: null }),
    ...editRecords(4, 'Edit', { file_path: '/w/b.txt', old_string: 'b', new_string: 'B' }, { oldString: 'b', newString: 'B', originalFile: null, structuredPatch: [], replaceAll: false }),
  ]);
  const changes = changesByFile(parseTranscript(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(await readWholeChange(file, changes.get('/w/a.txt')), { before, after: 'ONE\ntwo\nTHREE\n', created: false, changes: 2, outside: false });
  assert.deepEqual(await readWholeChange(file, changes.get('/w/b.txt')), { before: '', after: 'B\n', created: true, changes: 2, outside: false });
});

test('a file changed from outside the session between its changes: the last change starts from the file it logged', async (t) => {
  const file = tempLog(t, [
    ...editRecords(1, 'Edit', { file_path: '/w/a.txt', old_string: 'one', new_string: 'ONE' }, { oldString: 'one', newString: 'ONE', originalFile: 'one\ntwo\n', structuredPatch: [], replaceAll: false }),
    // Someone added a line between the two edits.
    ...editRecords(2, 'Edit', { file_path: '/w/a.txt', old_string: 'two', new_string: 'TWO' }, { oldString: 'two', newString: 'TWO', originalFile: 'ONE\ntwo\nadded outside\n', structuredPatch: [], replaceAll: false }),
  ]);
  const change = await readWholeChange(file, changesByFile(parseTranscript(fs.readFileSync(file, 'utf8'))).get('/w/a.txt'));
  assert.deepEqual(change, { before: 'one\ntwo\n', after: 'ONE\nTWO\nadded outside\n', created: false, changes: 2, outside: true });
  assert.equal(wholeChangeTitle('/w/a.txt', change), 'a.txt (before the session) ↔ after its 2 changes, with changes from outside the session between them');
});

test("a whole change over edits the user modified: the after side is the user's version, none flagged as from outside (SA-221)", async () => {
  const changes = changesByFile(parseTranscript(fs.readFileSync(EDITED, 'utf8')));
  // An Edit the user changed: the file before is the logged one, the after is what ran, not Claude's proposal.
  const greet = await readWholeChange(EDITED, changes.get('C:\\repo\\greet.txt'));
  assert.deepEqual(greet, { before: 'helo world\nsecond line\n', after: 'farewell world\nsecond line\n', created: false, changes: 1, outside: false });
  assert.equal(wholeChangeTitle('C:\\repo\\greet.txt', greet), 'greet.txt (before the session) ↔ after its change');
  // A Write the user changed, then a plain Edit of it: the user's content is what the Edit started from.
  const notes = await readWholeChange(EDITED, changes.get('C:\\repo\\notes.md'));
  assert.deepEqual(notes, { before: '', after: '# Project notes\n\nThe version the user kept.\n', created: true, changes: 2, outside: false });
  assert.equal(wholeChangeTitle('C:\\repo\\notes.md', notes), 'notes.md (new in the session) ↔ after its 2 changes');
  assert.doesNotMatch(notes.after, /A first draft/);
});

test('a later change with no file before that does not apply to what the earlier ones left: none to build', async (t) => {
  const file = tempLog(t, [
    ...editRecords(1, 'Edit', { file_path: '/w/a.txt', old_string: 'one', new_string: 'ONE' }, { oldString: 'one', newString: 'ONE', originalFile: 'one\n', structuredPatch: [], replaceAll: false }),
    ...editRecords(2, 'Edit', { file_path: '/w/a.txt', old_string: 'not there', new_string: 'x' }, { oldString: 'not there', newString: 'x', originalFile: null, structuredPatch: [], replaceAll: false }),
  ]);
  const changes = changesByFile(parseTranscript(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(await readWholeChange(file, changes.get('/w/a.txt')), { missing: 'between' });
  // A failed change is not one of the file's changes.
  const failed = editRecords(5, 'Edit', { file_path: '/w/c.txt', old_string: 'q', new_string: 'Q' }, undefined);
  failed[1].message.content[0].is_error = true;
  const failedLog = tempLog(t, failed);
  assert.equal(changesByFile(parseTranscript(fs.readFileSync(failedLog, 'utf8'))).get('/w/c.txt'), undefined);
});
