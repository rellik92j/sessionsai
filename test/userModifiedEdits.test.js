// An Edit or Write the user changed before allowing it: the log's tool call keeps Claude's proposal, and only the
// result's toolUseResult (userModified: true) has what ran (docs/dev/claude-stream-json.md section 6b). The transcript
// and the session's edits show what ran (SA-157).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript, appliedInput } = require('../out/sessionParser');
const { collectInsights, editsAsDiff, USER_MODIFIED_NOTE } = require('../out/insights');

const FIXTURES = path.join(__dirname, 'fixtures', 'claude-code');
// Record shapes from Claude Code 2.1.332; the words, ids and paths are synthetic.
const read = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const toolsOf = (entries) => entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));

test('an edited Edit shows the applied change; an edited Write the content it wrote; others as proposed', () => {
  const [edit, write, plain] = toolsOf(parseTranscript(read('user-modified-edits.jsonl')));

  assert.equal(edit.userModified, true);
  assert.deepEqual(edit.diff, { before: 'helo world\n', after: 'farewell world\n' });
  assert.deepEqual(JSON.parse(edit.input), { file_path: 'C:\\repo\\greet.txt', old_string: 'helo world\n', new_string: 'farewell world\n', replace_all: false });
  assert.equal(edit.args.new_string, 'farewell world\n');
  assert.equal(edit.hint, 'C:\\repo\\greet.txt');
  assert.equal(edit.result.isError, false);

  assert.equal(write.userModified, true);
  assert.equal(write.diff, undefined);
  assert.deepEqual(JSON.parse(write.input), { file_path: 'C:\\repo\\notes.md', content: '# Notes\n\nThe version the user kept.\n' });

  assert.equal(plain.userModified, undefined);
  assert.deepEqual(plain.diff, { before: '# Notes', after: '# Project notes' });
});

test("the session's edits carry what ran, and the diff document notes the edited one", () => {
  const ins = collectInsights(parseTranscript(read('user-modified-edits.jsonl')));
  const greet = ins.changed.find((f) => f.path === 'C:\\repo\\greet.txt');
  assert.deepEqual(greet.edits, [{ before: 'helo world\n', after: 'farewell world\n', userModified: true }]);
  const doc = editsAsDiff(greet);
  assert.match(doc, new RegExp(`@@ edit 1 of 1 @@\\n# ${USER_MODIFIED_NOTE.replace(/[.]/g, '\\.')}\\n-helo world\\n`));
  assert.match(doc, /\n\+farewell world\n/);
  assert.doesNotMatch(doc, /goodbye/);

  const notes = ins.changed.find((f) => f.path === 'C:\\repo\\notes.md');
  assert.equal(notes.written, true);
  assert.deepEqual(notes.edits, [{ before: '# Notes', after: '# Project notes' }]);
  assert.doesNotMatch(editsAsDiff(notes), /You changed/);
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

test('a result without toolUseResult, or with a shape this does not know, leaves the call as proposed', () => {
  const cases = [
    undefined,
    'Error: something went wrong',
    { userModified: true },
    { userModified: true, oldString: 'one', newString: 42 },
    { userModified: true, content: 'not an edit field' },
    { userModified: 'yes', oldString: 'one', newString: 'three' },
    { oldString: 'one', newString: 'three' },
  ];
  for (const useResult of cases) {
    const [tool] = toolsOf(parseTranscript([prompt, call('t1', 'Edit', EDIT), result(['t1'], useResult)].join('\n')));
    assert.deepEqual(tool.diff, { before: 'one', after: 'two' }, JSON.stringify(useResult));
    assert.equal(tool.userModified, undefined);
    assert.deepEqual(JSON.parse(tool.input), EDIT);
  }
});

test('a toolUseResult on a record with two tool results changes neither call', () => {
  const log = [prompt, call('t1', 'Edit', EDIT), call('t2', 'Edit', { ...EDIT, file_path: 'C:\\repo\\b.txt' }), result(['t1', 't2'], { userModified: true, oldString: 'one', newString: 'three' })].join('\n');
  const tools = toolsOf(parseTranscript(log));
  assert.deepEqual(
    tools.map((t) => [t.diff.after, t.userModified]),
    [
      ['two', undefined],
      ['two', undefined],
    ],
  );
});

test('a MultiEdit, whose result shape is not recorded, shows as proposed', () => {
  const input = { file_path: 'C:\\repo\\a.txt', edits: [{ old_string: 'one', new_string: 'two' }] };
  const log = [prompt, call('t1', 'MultiEdit', input), result(['t1'], { userModified: true, edits: [{ old_string: 'one', new_string: 'three' }] })].join('\n');
  const [tool] = toolsOf(parseTranscript(log));
  assert.equal(tool.userModified, undefined);
  assert.deepEqual(JSON.parse(tool.input), input);
});

test('appliedInput keeps the call fields the result does not name', () => {
  assert.deepEqual(appliedInput({ ...EDIT, replace_all: true }, { userModified: true, oldString: 'one\n', newString: 'three\n', replaceAll: false }), {
    file_path: 'C:\\repo\\a.txt',
    old_string: 'one\n',
    new_string: 'three\n',
    replace_all: true,
  });
  assert.deepEqual(appliedInput({ file_path: 'x', content: 'a' }, { type: 'update', userModified: true, content: 'b' }), { file_path: 'x', content: 'b' });
  for (const [input, useResult] of [
    [null, { userModified: true, content: 'b' }],
    ['text', { userModified: true, content: 'b' }],
    [[], { userModified: true, content: 'b' }],
    [{ content: 'a' }, null],
    [{ content: 'a' }, 'Error: no'],
    [{ command: 'ls' }, { userModified: true, content: 'b' }],
  ]) {
    assert.equal(appliedInput(input, useResult), undefined, JSON.stringify([input, useResult]));
  }
});

test('no call in the other Claude Code fixtures reads as changed by the user', () => {
  for (const name of fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.jsonl') && f !== 'user-modified-edits.jsonl')) {
    const edited = toolsOf(parseTranscript(read(name))).filter((t) => t.userModified);
    assert.deepEqual(edited, [], name);
  }
});
