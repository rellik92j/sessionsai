// One logged edit as the two sides of a diff, for Open diff on its transcript row (SA-168): the whole file before and
// after when the log has the file before, otherwise the changed text alone, read from the call's result record.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { canOpenEditDiff, editDiffCalls, editDiffTitle, editSides, readEditSides } = require('../out/loggedEdits');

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
