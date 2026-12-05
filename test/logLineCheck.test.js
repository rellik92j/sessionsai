// A log line read on demand (an edit's result record, for its diff or the file before it) is used only while it is
// still that edit's own result: the same uuid when the record had one, and, with or without a uuid, its tool result is
// for this call (SA-216). A record with no uuid in a rewritten log must never lend this call another Edit's result.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { readEditSides, readFileBefore, readFilesBeforeSession, readWholeChange, changesByFile } = require('../out/loggedEdits');

const toolsOf = (entries) => entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
const FILE = '/w/a.txt';

// Record shapes from Claude Code 2.1 (as in fixtures/claude-code/edit-patches.jsonl); the text, ids and paths are
// synthetic.
const prompt = { parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: 'edit a.txt' }, uuid: 'p-1', timestamp: '2026-12-04T10:00:00.000Z', sessionId: 's-216', version: '2.1.332' };

/** An Edit call and its result record, with uuids; `n` numbers them. */
function edit(n, oldText, newText, fileBefore) {
  const id = `toolu_216_${n}`;
  return [
    {
      parentUuid: 'p-1',
      isSidechain: false,
      message: { model: 'claude-haiku-4-5', id: `msg_216_${n}`, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: FILE, old_string: oldText, new_string: newText, replace_all: false } }], stop_reason: 'tool_use' },
      type: 'assistant',
      uuid: `a-${n}`,
      timestamp: `2026-12-04T10:00:0${n}.000Z`,
      sessionId: 's-216',
      version: '2.1.332',
    },
    {
      parentUuid: `a-${n}`,
      isSidechain: false,
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: `The file ${FILE} has been updated successfully.` }] },
      uuid: `r-${n}`,
      timestamp: `2026-12-04T10:00:0${n}.500Z`,
      toolUseResult: { filePath: FILE, oldString: oldText, newString: newText, originalFile: fileBefore, structuredPatch: [], userModified: false, replaceAll: false },
      sourceToolAssistantUUID: `a-${n}`,
      sessionId: 's-216',
      version: '2.1.332',
    },
  ];
}

/** The same records with no uuid (nor parentUuid): the shape this guards against. */
const withoutUuids = (records) => records.map(({ uuid, parentUuid, ...r }) => r);

/** A temporary log of these records, one per line; removed after the test. */
function tempLog(t, records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-log-line-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  write(file, records);
  return file;
}
const write = (file, records) => fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');

// Two Edits of one file: 'a' to 'b', then 'b' to 'c'. Lines: 0 prompt, 1 call one, 2 result one, 3 call two, 4 result two.
const twoEdits = () => [prompt, ...edit(1, 'a', 'b', 'a\n'), ...edit(2, 'b', 'c', 'b\n')];
/** The log with the two results on each other's lines. */
const swapped = (r) => [r[0], r[1], r[4], r[3], r[2]];

test('a uuid match still reads the result, as before', async (t) => {
  const file = tempLog(t, twoEdits());
  const [one, two] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(one.resultRef, { line: 2, uuid: 'r-1' });
  assert.deepEqual(await readEditSides(file, one), { before: 'a\n', after: 'b\n', span: false });
  assert.deepEqual(await readEditSides(file, two), { before: 'b\n', after: 'c\n', span: false });
  assert.equal(await readFileBefore(file, one), 'a\n');
  assert.equal(await readFileBefore(file, two), 'b\n');
});

test('no uuid, and the line is still this call\'s result (its tool_use_id): read as before', async (t) => {
  const file = tempLog(t, withoutUuids(twoEdits()));
  const entries = parseTranscript(fs.readFileSync(file, 'utf8'));
  const [one, two] = toolsOf(entries);
  assert.deepEqual(one.resultRef, { line: 2 }, 'nothing but the line to go by');
  assert.deepEqual(two.fileBefore, { line: 4 });
  assert.deepEqual(await readEditSides(file, one), { before: 'a\n', after: 'b\n', span: false });
  assert.deepEqual(await readEditSides(file, two), { before: 'b\n', after: 'c\n', span: false });
  assert.equal(await readFileBefore(file, one), 'a\n');
  assert.deepEqual(await readFilesBeforeSession(file, entries, [FILE]), ['a\n']);
  assert.deepEqual(await readWholeChange(file, changesByFile(entries).get(FILE)), { before: 'a\n', after: 'c\n', created: false, changes: 2, outside: false });
});

test("no uuid, and another call's result on the line: the changed text alone, never that call's", async (t) => {
  const records = withoutUuids(twoEdits());
  const file = tempLog(t, records);
  const entries = parseTranscript(fs.readFileSync(file, 'utf8'));
  const [one, two] = toolsOf(entries);
  // Rewritten: each result now stands on the other's line.
  write(file, swapped(records));
  assert.deepEqual(await readEditSides(file, one), { before: 'a', after: 'b', span: true });
  assert.deepEqual(await readEditSides(file, two), { before: 'b', after: 'c', span: true });
  assert.equal(await readFileBefore(file, one), undefined);
  assert.equal(await readFileBefore(file, two), undefined);
  assert.deepEqual(await readFilesBeforeSession(file, entries, [FILE]), [undefined]);
  assert.deepEqual(await readWholeChange(file, changesByFile(entries).get(FILE)), { missing: 'before' });
});

test("a uuid match with another call's tool result on the line is not read either", async (t) => {
  const records = twoEdits();
  const file = tempLog(t, records);
  const [one] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  // The line keeps this call's uuid, but its tool result and toolUseResult are the other call's.
  write(file, [records[0], records[1], { ...records[4], uuid: 'r-1' }, records[3], records[4]]);
  assert.deepEqual(await readEditSides(file, one), { before: 'a', after: 'b', span: true });
  assert.equal(await readFileBefore(file, one), undefined);
});

test('a line with several tool results is no one call\'s', async (t) => {
  const records = withoutUuids(twoEdits());
  const file = tempLog(t, records);
  const [one] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  const both = { ...records[2], message: { role: 'user', content: [...records[2].message.content, ...records[4].message.content] } };
  write(file, [records[0], records[1], both, records[3], records[4]]);
  assert.deepEqual(await readEditSides(file, one), { before: 'a', after: 'b', span: true });
  assert.equal(await readFileBefore(file, one), undefined);
});

test('no uuid and no tool_use_id on the line: its toolUseResult.filePath must be the call\'s file', async (t) => {
  const records = withoutUuids(twoEdits());
  const file = tempLog(t, records);
  const [one] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  // A shape this does not know: the result without its tool_result part.
  const bare = (useResult) => ({ ...records[2], message: { role: 'user', content: 'The file has been updated successfully.' }, toolUseResult: useResult });
  const useResult = records[2].toolUseResult;

  write(file, [records[0], records[1], bare(useResult), records[3], records[4]]);
  assert.deepEqual(await readEditSides(file, one), { before: 'a\n', after: 'b\n', span: false });
  assert.equal(await readFileBefore(file, one), 'a\n');

  for (const other of [{ ...useResult, filePath: '/w/other.txt' }, (({ filePath, ...u }) => u)(useResult), { ...useResult, filePath: 42 }]) {
    write(file, [records[0], records[1], bare(other), records[3], records[4]]);
    assert.deepEqual(await readEditSides(file, one), { before: 'a', after: 'b', span: true }, JSON.stringify(other.filePath));
    assert.equal(await readFileBefore(file, one), undefined, JSON.stringify(other.filePath));
  }
});

test('a line that is not a record, or not an object, falls back too, never a crash', async (t) => {
  const records = withoutUuids(twoEdits());
  const file = tempLog(t, records);
  const [one] = toolsOf(parseTranscript(fs.readFileSync(file, 'utf8')));
  for (const line of ['not json', '[1,2]', 'null', '{"message":{"content":[null,1,"x"]}}', '{"message":{"content":[{"type":"tool_result","tool_use_id":7}]}}']) {
    fs.writeFileSync(file, [JSON.stringify(records[0]), JSON.stringify(records[1]), line].join('\n') + '\n');
    assert.deepEqual(await readEditSides(file, one), { before: 'a', after: 'b', span: true }, line);
    assert.equal(await readFileBefore(file, one), undefined, line);
  }
});
