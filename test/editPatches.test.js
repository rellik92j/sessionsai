// Each Claude Code Edit, MultiEdit and Write keeps the change its result logged (structuredPatch, with line numbers),
// and where the file before it (originalFile) can be read back from the log when a diff needs it. The text of the file
// before is never kept in what is parsed (SA-166).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscript, parseSession, patchHunks, MAX_PATCH_LINES } = require('../out/sessionParser');
const { collectInsights } = require('../out/insights');
const { readFileBefore, readFilesBefore, readFileBeforeSession, readFilesBeforeSession, firstChangeOf } = require('../out/loggedEdits');
const { parseCopilotTranscript } = require('../out/copilotCliParser');

// Record shapes from Claude Code 2.1.332 (the MultiEdit's from 1.x, the old-style Edit's from 0.2); the text, ids and
// paths are synthetic.
const LOG = path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl');
const text = fs.readFileSync(LOG, 'utf8');
const toolsOf = (entries) => entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
const byName = (tools, file) => tools.find((t) => t.args?.file_path === file);

const APP0 = 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 6;\nconst g = 7;\nconst h = 8;\nconst i = 9;\nconst j = 10;\n// ONLY-IN-THE-FILE-BEFORE: never in a hunk\nexport {};\n';
const APP1 = APP0.replace('const b = 2;', 'const b = 20;');
const CONFIG0 = '{\n  "name": "demo",\n  "debug": false\n}\n';
const MARKER = 'ONLY-IN-THE-FILE-BEFORE';

/** A temp folder that is removed when the test ends, also when it fails. */
function tempFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-patches-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('an Edit, a MultiEdit and an overwriting Write keep their hunks, with line numbers', () => {
  const [edit, multi, create, overwrite, large, old] = toolsOf(parseTranscript(text));
  assert.deepEqual(edit.patch, [
    { oldStart: 1, oldLines: 5, newStart: 1, newLines: 5, lines: [' const a = 1;', '-const b = 2;', '+const b = 20;', ' const c = 3;', ' const d = 4;', ' const e = 5;'] },
  ]);
  assert.equal(multi.name, 'MultiEdit');
  assert.equal(multi.patch.length, 1);
  assert.deepEqual(multi.patch[0].lines.filter((l) => l[0] !== ' '), ['-const d = 4;', '+const d = 40;', '-const f = 6;', '+const f = 60;']);
  assert.deepEqual(overwrite.patch, [{ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [' {', '   "name": "demo",', '-  "debug": false', '+  "debug": true', ' }'] }]);
  // A Write that created its file logs no hunks; a file of 10,000+ characters still has them.
  assert.equal(create.patch, undefined);
  assert.equal(large.patch[0].oldStart, 410);
  // Nothing was clipped.
  for (const t of [edit, multi, overwrite, large]) {
    assert.equal(t.patchOmitted, undefined);
  }
  // The rest of the part is as before.
  assert.deepEqual(edit.diff, { before: 'const b = 2;', after: 'const b = 20;' });
  assert.equal(old.result.isError, false);
});

test('each call points at where the file before it is, never holding it', () => {
  const [edit, multi, create, overwrite, large, old] = toolsOf(parseTranscript(text));
  assert.deepEqual(edit.fileBefore, { line: 2, uuid: '7c7c7c7c-1003-4000-8000-000000000001' });
  assert.deepEqual(multi.fileBefore, { line: 4, uuid: '7c7c7c7c-1005-4000-8000-000000000001' });
  assert.deepEqual(create.fileBefore, { created: true });
  assert.deepEqual(overwrite.fileBefore, { line: 8, uuid: '7c7c7c7c-1009-4000-8000-000000000001' });
  assert.equal(large.fileBefore, undefined);
  assert.equal(old.fileBefore, undefined);
});

test('an old-style record parses exactly as before: no patch fields at all', () => {
  const old = toolsOf(parseTranscript(text)).find((t) => t.args?.file_path === 'C:\\repo\\old.txt');
  assert.deepEqual(Object.keys(old).sort(), ['args', 'diff', 'hint', 'id', 'input', 'kind', 'name', 'result']);
});

test('the file before a given edit is read from the log on demand', async () => {
  const tools = toolsOf(parseTranscript(text));
  const [edit, multi, create, overwrite, large, old] = tools;
  assert.equal(await readFileBefore(LOG, edit), APP0);
  assert.equal(await readFileBefore(LOG, multi), APP1);
  assert.equal(await readFileBefore(LOG, create), '');
  assert.equal(await readFileBefore(LOG, overwrite), CONFIG0);
  assert.equal(await readFileBefore(LOG, large), undefined);
  assert.equal(await readFileBefore(LOG, old), undefined);
  // All at once, with one read of the log.
  assert.deepEqual(await readFilesBefore(LOG, tools), [APP0, APP1, '', CONFIG0, undefined, undefined]);
});

test("the file before the session's first change of it, read on demand", async () => {
  const entries = parseTranscript(text);
  // app.ts was edited twice: before the session is before the first edit, not the MultiEdit.
  assert.equal(await readFileBeforeSession(LOG, entries, 'C:\\repo\\app.ts'), APP0);
  assert.equal(firstChangeOf(entries, 'C:\\repo\\app.ts').name, 'Edit');
  assert.deepEqual(
    await readFilesBeforeSession(LOG, entries, ['C:\\repo\\app.ts', 'C:\\repo\\notes.md', 'C:\\repo\\config.json', 'C:\\repo\\large.ts', 'C:\\repo\\old.txt', 'C:\\repo\\never.txt']),
    [APP0, '', CONFIG0, undefined, undefined, undefined],
  );
  // The paths are the ones Changed files lists.
  const changed = collectInsights(entries).changed.map((f) => f.path);
  assert.deepEqual(changed, ['C:\\repo\\app.ts', 'C:\\repo\\notes.md', 'C:\\repo\\config.json', 'C:\\repo\\large.ts', 'C:\\repo\\old.txt']);
});

test('a failed first change is skipped; the first one that ran is the one before the session', async (t) => {
  const lines = text.trimEnd().split('\n');
  const failedCall = JSON.stringify({
    type: 'assistant', uuid: 'f-call', parentUuid: '7c7c7c7c-1001-4000-8000-000000000001', timestamp: '2026-11-30T11:00:01.000Z',
    message: { id: 'm-f', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 'toolu_failed', name: 'Edit', input: { file_path: 'C:\\repo\\app.ts', old_string: 'nope', new_string: 'x' } }] },
  });
  const failedResult = JSON.stringify({
    type: 'user', uuid: 'f-result', parentUuid: 'f-call', timestamp: '2026-11-30T11:00:01.500Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_failed', content: '<tool_use_error>String to replace not found in file.</tool_use_error>', is_error: true }] },
    toolUseResult: 'Error: String to replace not found in file.',
  });
  const log = [lines[0], failedCall, failedResult, ...lines.slice(1)].join('\n') + '\n';
  const file = path.join(tempFolder(t), 'session.jsonl');
  fs.writeFileSync(file, log);
  const entries = parseTranscript(log);
  const failed = toolsOf(entries)[0];
  assert.equal(failed.result.isError, true);
  assert.equal(failed.patch, undefined);
  assert.equal(failed.fileBefore, undefined);
  assert.equal(await readFileBeforeSession(file, entries, 'C:\\repo\\app.ts'), APP0);
});

test('a log rewritten or gone since it was parsed gives no file before, rather than the wrong one', async (t) => {
  const tools = toolsOf(parseTranscript(text));
  const dir = tempFolder(t);
  // A line inserted at the top: every result is one line further down.
  const moved = path.join(dir, 'moved.jsonl');
  fs.writeFileSync(moved, '{"type":"summary","summary":"x"}\n' + text);
  assert.deepEqual(await readFilesBefore(moved, tools), [undefined, undefined, '', undefined, undefined, undefined]);
  // Cut short.
  const cut = path.join(dir, 'cut.jsonl');
  fs.writeFileSync(cut, text.split('\n').slice(0, 3).join('\n'));
  assert.equal(await readFileBefore(cut, tools[0]), APP0);
  assert.equal(await readFileBefore(cut, tools[1]), undefined);
  // Gone.
  assert.equal(await readFileBefore(path.join(dir, 'missing.jsonl'), tools[0]), undefined);
  assert.equal(await readFileBefore(path.join(dir, 'missing.jsonl'), tools[2]), '');
});

test('a CRLF log reads the same file before', async (t) => {
  const tools = toolsOf(parseTranscript(text.replace(/\n/g, '\r\n')));
  const file = path.join(tempFolder(t), 'crlf.jsonl');
  fs.writeFileSync(file, text.replace(/\n/g, '\r\n'));
  assert.equal(await readFileBefore(file, tools[0]), APP0);
  assert.equal(await readFileBefore(file, tools[3]), CONFIG0);
});

test('the file before is in nothing parsed: transcript, session index and Changed files', () => {
  assert.ok(text.includes(MARKER), 'the fixture carries the marker, in originalFile only');
  const entries = parseTranscript(text);
  assert.doesNotMatch(JSON.stringify(entries), new RegExp(MARKER));
  assert.doesNotMatch(JSON.stringify(collectInsights(entries)), new RegExp(MARKER));
  assert.doesNotMatch(JSON.stringify(parseSession(text, LOG, 'C--repo', '7c7c7c7c-2222-4333-8444-955566667777')), new RegExp(MARKER));
});

const rec = (r) => JSON.stringify(r);
const prompt = rec({ type: 'user', message: { role: 'user', content: 'edit it' }, uuid: 'u1', timestamp: '2026-11-30T10:00:00.000Z' });
const call = (id, name, input) =>
  rec({ type: 'assistant', uuid: `a-${id}`, timestamp: '2026-11-30T10:00:01.000Z', message: { id: `m-${id}`, role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id, name, input }] } });
const result = (ids, toolUseResult) =>
  rec({
    type: 'user',
    uuid: `r-${ids.join('-')}`,
    timestamp: '2026-11-30T10:00:02.000Z',
    message: { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'The file has been updated successfully.' })) },
    ...(toolUseResult === undefined ? {} : { toolUseResult }),
  });
const EDIT = { file_path: 'C:\\repo\\a.txt', old_string: 'one', new_string: 'two' };
const HUNK = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-one', '+two'] };

test('a patch of a shape this does not know is skipped, never a crash', () => {
  const shapes = [
    undefined,
    'Error: something went wrong',
    ['not an object'],
    {},
    { structuredPatch: 'nope' },
    { structuredPatch: [] },
    { structuredPatch: [null] },
    { structuredPatch: [{ ...HUNK, oldStart: '1' }] },
    { structuredPatch: [{ ...HUNK, newLines: -1 }] },
    { structuredPatch: [{ ...HUNK, lines: ['-one', 2] }] },
    { structuredPatch: [HUNK, { ...HUNK, lines: undefined }] },
    { originalFile: 42 },
    { originalFile: null },
  ];
  for (const useResult of shapes) {
    const [tool] = toolsOf(parseTranscript([prompt, call('t1', 'Edit', EDIT), result(['t1'], useResult)].join('\n')));
    assert.equal(tool.patch, undefined, JSON.stringify(useResult));
    assert.equal(tool.fileBefore, undefined, JSON.stringify(useResult));
    assert.deepEqual(tool.diff, { before: 'one', after: 'two' });
  }
  // An unknown field on a known shape is ignored.
  const [tool] = toolsOf(parseTranscript([prompt, call('t1', 'Edit', EDIT), result(['t1'], { structuredPatch: [{ ...HUNK, extra: true }], originalFile: 'one\n', newField: {} })].join('\n')));
  assert.deepEqual(tool.patch, [HUNK]);
  assert.deepEqual(tool.fileBefore, { line: 2, uuid: 'r-t1' });
  assert.equal(patchHunks([{ ...HUNK }]).length, 1);
});

test('a record holding two tool results says nothing about which call its patch is for', () => {
  const tools = toolsOf(parseTranscript([prompt, call('t1', 'Edit', EDIT), call('t2', 'Edit', EDIT), result(['t1', 't2'], { structuredPatch: [HUNK], originalFile: 'one\n' })].join('\n')));
  assert.equal(tools.length, 2);
  for (const t of tools) {
    assert.equal(t.patch, undefined);
    assert.equal(t.fileBefore, undefined);
  }
});

test('only Edit, MultiEdit and Write keep a patch', () => {
  const [tool] = toolsOf(parseTranscript([prompt, call('t1', 'NotebookEdit', { notebook_path: 'C:\\repo\\n.ipynb' }), result(['t1'], { structuredPatch: [HUNK], originalFile: 'x' })].join('\n')));
  assert.equal(tool.patch, undefined);
  assert.equal(tool.fileBefore, undefined);
});

test('a very large patch is clipped, with the lines left out counted', () => {
  const big = { oldStart: 1, oldLines: 1500, newStart: 1, newLines: 1500, lines: Array.from({ length: 3000 }, (_, i) => (i % 2 ? `+new ${i}` : `-old ${i}`)) };
  const after = { oldStart: 2000, oldLines: 1, newStart: 2000, newLines: 1, lines: ['-x', '+y'] };
  const input = { file_path: 'C:\\repo\\big.txt', content: 'new' };
  const [tool] = toolsOf(parseTranscript([prompt, call('t1', 'Write', input), result(['t1'], { type: 'update', structuredPatch: [big, after], originalFile: null })].join('\n')));
  assert.equal(tool.patch.length, 1);
  assert.equal(tool.patch[0].lines.length, MAX_PATCH_LINES);
  assert.equal(tool.patch[0].oldLines, 1500, 'the counts stay as logged');
  assert.equal(tool.patchOmitted, 3000 - MAX_PATCH_LINES + 2);

  // Very long lines are clipped by characters.
  const wide = { oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: ['-' + 'a'.repeat(150_000), '+' + 'b'.repeat(150_000), ' c'] };
  const [w] = toolsOf(parseTranscript([prompt, call('t1', 'Write', input), result(['t1'], { type: 'update', structuredPatch: [wide], originalFile: null })].join('\n')));
  assert.equal(w.patch[0].lines.length, 1);
  assert.equal(w.patchOmitted, 2);
});

test('Copilot CLI transcripts have no patch fields', () => {
  const dir = path.join(__dirname, 'fixtures', 'copilot-cli');
  for (const id of fs.readdirSync(dir)) {
    const tools = toolsOf(parseCopilotTranscript(fs.readFileSync(path.join(dir, id, 'events.jsonl'), 'utf8')));
    for (const t of tools) {
      assert.equal('patch' in t || 'fileBefore' in t || 'patchOmitted' in t, false);
    }
  }
});

test('every older Claude Code fixture parses with no file before where its records have none', () => {
  const dir = path.join(__dirname, 'fixtures', 'claude-code');
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== 'edit-patches.jsonl')) {
    const log = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const t of toolsOf(parseTranscript(log))) {
      if (t.fileBefore && 'line' in t.fileBefore) {
        assert.ok(log.split('\n')[t.fileBefore.line].includes('"originalFile":"'), `${name}: ${t.name}`);
      }
    }
  }
});
