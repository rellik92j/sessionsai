// A tool call the user denied, as the session's log keeps it: an error tool result with Chat here's deny message (with
// or without the user's note) or Claude Code's own rejection text from its terminal prompt, and in newer builds a
// permissionDecision whose source is user_reject. It reads as declined, not failed, with the note kept (SA-229).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { isUserDenial, denialNote, USER_DENY_MESSAGE, denyNoteMessage, STOP_DENY_MESSAGE, ENDED_DENY_MESSAGE, DENY_MESSAGE, KEPT_MESSAGE } = require('../out/denyMessages');
const { collectInsights } = require('../out/insights');

const FIXTURES = path.join(__dirname, 'fixtures', 'claude-code');
// Record shapes from Claude Code 2.1.293, 2.1.332 and 2.1.333; the words, ids and paths are synthetic.
const read = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const toolsOf = (entries) => entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
const summary = (tools) => tools.map((t) => [t.name, t.result?.isError, t.result?.declined, t.result?.declinedBy, t.result?.note]);

test('calls the user denied, in Chat here or at the terminal, are declined with their note; a failed call is still failed', () => {
  const tools = toolsOf(parseTranscript(read('user-denied.jsonl')));
  assert.deepEqual(summary(tools), [
    ['Bash', true, true, 'user', undefined],
    ['Write', true, true, 'user', 'Move it to notes/archive instead.'],
    ['Edit', true, true, 'user', undefined],
    ['Bash', true, true, 'user', 'Keep the old notes, just list them.'],
    ['Read', true, undefined, undefined, undefined],
    ['Glob', false, undefined, undefined, undefined],
  ]);
  // The deny message is kept whole as the result text.
  assert.equal(tools[0].result.text, USER_DENY_MESSAGE);
  assert.match(tools[3].result.text, /the user said:\nKeep the old notes, just list them\.$/);
});

test('the text alone marks a denial when the record has no fields for it; the fields alone do when the text is new', () => {
  const lines = read('user-denied.jsonl').trimEnd().split('\n').map((l) => JSON.parse(l));
  const strip = (r) => {
    delete r.permissionDecision;
    delete r.toolDenialKind;
    delete r.userFeedback;
    return r;
  };
  // Older logs: no permissionDecision, no toolDenialKind.
  const bare = lines.map((r) => (r.type === 'user' && Array.isArray(r.message.content) ? strip({ ...r }) : r));
  assert.deepEqual(
    summary(toolsOf(parseTranscript(bare.map((r) => JSON.stringify(r)).join('\n')))).map((s) => s.slice(2)),
    [
      [true, 'user', undefined],
      [true, 'user', 'Move it to notes/archive instead.'],
      [true, 'user', undefined],
      [true, 'user', 'Keep the old notes, just list them.'],
      [undefined, undefined, undefined],
      [undefined, undefined, undefined],
    ],
  );
  // A future wording, but the record says the user rejected it: declined, with userFeedback as the note.
  const future = lines.map((r) => {
    const c = r.message?.content;
    if (r.type === 'user' && Array.isArray(c) && c[0]?.tool_use_id === 'toolu_01UserRejectTermNote01') {
      return { ...r, message: { ...r.message, content: [{ ...c[0], content: 'Rejected by the user.' }] } };
    }
    return r;
  });
  const tool = toolsOf(parseTranscript(future.map((r) => JSON.stringify(r)).join('\n')))[3];
  assert.deepEqual([tool.result.declined, tool.result.declinedBy, tool.result.note], [true, 'user', 'Keep the old notes, just list them.']);
});

test('an Edit the user kept as it is from a Chat here card is declined, with or without the record saying so (SA-238)', () => {
  const ask = {
    type: 'assistant',
    uuid: 'k1',
    timestamp: '2026-11-22T10:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tk', name: 'Edit', input: { file_path: '/work/demo/notes.txt', old_string: 'a', new_string: 'b' } }] },
  };
  const result = {
    type: 'user',
    uuid: 'k2',
    timestamp: '2026-11-22T10:00:01.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tk', is_error: true, content: KEPT_MESSAGE }] },
    toolUseResult: `Error: ${KEPT_MESSAGE}`,
  };
  for (const r of [result, { ...result, permissionDecision: { decision: 'reject', source: 'user_reject' } }]) {
    const [tool] = toolsOf(parseTranscript([ask, r].map((x) => JSON.stringify(x)).join('\n')));
    assert.deepEqual([tool.result.isError, tool.result.declined, tool.result.declinedBy, tool.result.note], [true, true, 'user', undefined]);
  }
});

test("a record's user_reject speaks for a lone result only, and never for a result that is not an error", () => {
  const ask = {
    type: 'assistant',
    uuid: 'a1',
    timestamp: '2026-11-22T10:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Glob', input: {} }, { type: 'tool_use', id: 't2', name: 'Glob', input: {} }] },
  };
  const results = {
    type: 'user',
    uuid: 'u1',
    timestamp: '2026-11-22T10:00:01.000Z',
    permissionDecision: { decision: 'reject', source: 'user_reject' },
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Something else went wrong.' },
        { type: 'tool_result', tool_use_id: 't2', content: 'ok' },
      ],
    },
  };
  const log = [ask, results].map((r) => JSON.stringify(r)).join('\n');
  assert.deepEqual(toolsOf(parseTranscript(log)).map((t) => t.result.declined), [undefined, undefined]);
});

test('the deny texts the chat and Claude Code use are recognised, and other errors are not', () => {
  for (const text of [
    USER_DENY_MESSAGE,
    denyNoteMessage('Use the scratch folder.', false),
    denyNoteMessage('Add a test first.', true),
    STOP_DENY_MESSAGE,
    ENDED_DENY_MESSAGE,
    DENY_MESSAGE,
    KEPT_MESSAGE,
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
    "Error: The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nTwo\nlines.",
  ]) {
    assert.ok(isUserDenial(text), text);
  }
  for (const text of [
    '<tool_use_error>File does not exist.</tool_use_error>',
    'PreToolUse:Bash hook error: blocked',
    'Exit code 1\nThe user declined this tool call.',
    'Permission for this action was denied by the auto mode classifier.',
  ]) {
    assert.ok(!isUserDenial(text), text);
  }
  assert.equal(denialNote(denyNoteMessage('  Use the scratch folder.  ', false)), 'Use the scratch folder.');
  assert.equal(
    denialNote("The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nTwo\nlines."),
    'Two\nlines.',
  );
  assert.equal(denialNote(USER_DENY_MESSAGE), undefined);
  assert.equal(denialNote('<tool_use_error>File does not exist.</tool_use_error>'), undefined);
});

test('the Session details panel counts a denied call as declined, not failed', () => {
  const ins = collectInsights(parseTranscript(read('user-denied.jsonl')));
  assert.equal(ins.failedTools, 1);
  assert.deepEqual(
    ins.tools.map((t) => [t.name, t.count, t.failed]).sort(),
    [
      ['Bash', 2, 0],
      ['Edit', 1, 0],
      ['Glob', 1, 0],
      ['Read', 1, 1],
      ['Write', 1, 0],
    ],
  );
});
