// A tool call a PreToolUse hook refused, as the session's log keeps it: an error tool result whose text names the
// hook, and in newer builds a permissionDecision whose source is the hook (docs/dev/claude-stream-json.md section 17).
// It reads as declined, not failed (SA-140, SA-141).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript, isHookRefusal } = require('../out/sessionParser');
const { collectInsights } = require('../out/insights');

const FIXTURES = path.join(__dirname, 'fixtures', 'claude-code');
// Record shapes from Claude Code 2.1.332; the words, ids and paths are synthetic.
const read = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const toolsOf = (entries) => entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));

test('a call a PreToolUse hook refused is declined in the logged transcript; a failed call is still failed', () => {
  const tools = toolsOf(parseTranscript(read('hook-blocked.jsonl')));
  assert.deepEqual(
    tools.map((t) => [t.name, t.result?.isError, t.result?.declined]),
    [
      ['Bash', true, true],
      ['Glob', true, undefined],
      ['Glob', false, undefined],
    ],
  );
  // The hook's reason is kept as the result text.
  assert.match(tools[0].result.text, /Shell commands are blocked in this folder$/);
});

test('a call a hook refused in JSON (permissionDecision "deny", or the older decision "block") is declined too', () => {
  // Record shapes from Claude Code 2.1.333, whose log has permissionDecision beside the result.
  const tools = toolsOf(parseTranscript(read('hook-denied-json.jsonl')));
  assert.deepEqual(
    tools.map((t) => [t.name, t.result?.isError, t.result?.declined]),
    [
      ['Bash', true, true],
      ['Bash', true, true],
      ['Glob', false, undefined],
    ],
  );
  // A JSON answer's reason follows "hook error:" with no [command] before it.
  assert.equal(tools[0].result.text, 'PreToolUse:Bash hook error: Shell commands are not allowed in this folder');
  const ins = collectInsights(parseTranscript(read('hook-denied-json.jsonl')));
  assert.equal(ins.failedTools, 0);
});

test("a result the log marks as a hook's rejection is declined whatever its text; only a lone result, only a hook's", () => {
  const rec = (r) => JSON.stringify(r);
  const call = (uuid, ids) =>
    rec({
      type: 'assistant',
      uuid,
      timestamp: '2026-11-21T10:00:01.000Z',
      message: { id: `m-${uuid}`, role: 'assistant', model: 'claude-haiku-4-5', content: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'date' } })) },
    });
  const results = (uuid, ids, permissionDecision) =>
    rec({
      type: 'user',
      uuid,
      timestamp: '2026-11-21T10:00:02.000Z',
      message: { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Refused: not here' })) },
      ...(permissionDecision === undefined ? {} : { permissionDecision }),
    });
  const hook = { decision: 'reject', source: 'hook', reasonType: 'hook', reasonCode: 'hook:PreToolUse' };
  const log = [
    rec({ type: 'user', message: { role: 'user', content: 'show the date' }, uuid: 'u0', timestamp: '2026-11-21T10:00:00.000Z' }),
    // A future text, but the record says a hook rejected it: declined.
    call('a1', ['t1']),
    results('u1', ['t1'], hook),
    // Rejected, but not by a hook (a rule or the user): failed, as before.
    call('a2', ['t2']),
    results('u2', ['t2'], { decision: 'reject', source: 'rule' }),
    // One decision for two results cannot say which one it was about.
    call('a3', ['t3', 't4']),
    results('u3', ['t3', 't4'], hook),
    // Shapes that are not a decision at all.
    call('a4', ['t5']),
    results('u4', ['t5'], 'hook'),
    call('a5', ['t6']),
    results('u5', ['t6'], null),
  ].join('\n');
  assert.deepEqual(
    toolsOf(parseTranscript(log)).map((t) => [t.id, t.result?.declined]),
    [
      ['t1', true],
      ['t2', undefined],
      ['t3', undefined],
      ['t4', undefined],
      ['t5', undefined],
      ['t6', undefined],
    ],
  );
  // A result that is not an error is never declined, even with the field.
  const ok = [call('a6', ['t7']), rec({ type: 'user', uuid: 'u6', timestamp: '2026-11-21T10:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't7', content: 'Mon' }] }, permissionDecision: hook })].join('\n');
  assert.equal(toolsOf(parseTranscript(ok))[0].result.declined, undefined);
});

test("the hook's error text is recognised, with or without a wrapper or an Error: prefix; nothing else is", () => {
  for (const text of [
    'PreToolUse:Bash hook error: [node hooks/no-shell.js]: blocked',
    // A hook that answers in JSON: its reason, with no [command] before it.
    'PreToolUse:Bash hook error: Shell commands are not allowed in this folder',
    'PreToolUse:Edit|Write hook error: [check]: no edits here',
    'PreToolUse hook error: [check]: blocked',
    '<tool_use_error>PreToolUse:Bash hook error: [check]: blocked</tool_use_error>',
    'Error: PreToolUse:Bash hook error: [check]: blocked',
  ]) {
    assert.ok(isHookRefusal(text), text);
  }
  for (const text of [
    // A PostToolUse hook runs after the call: the call did run.
    'PostToolUse:Bash hook error: [check]: too late',
    'Permission for this tool use was denied. It requires approval, and this session has no approval surface',
    'Exit code 1\nPreToolUse:Bash hook error: quoted from a file the command printed',
    'The tool said PreToolUse:Bash hook error: in the middle of its output',
    '',
  ]) {
    assert.ok(!isHookRefusal(text), text);
  }
});

test('an error result that is not an error is never declined, whatever its text says', () => {
  const rec = (r) => JSON.stringify(r);
  const log = [
    rec({ type: 'user', message: { role: 'user', content: 'cat the notes' }, uuid: 'u1', timestamp: '2026-11-20T10:00:00.000Z' }),
    rec({ type: 'assistant', uuid: 'a1', timestamp: '2026-11-20T10:00:01.000Z', message: { id: 'm1', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat notes.md' } }] } }),
    rec({ type: 'user', uuid: 'u2', timestamp: '2026-11-20T10:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'PreToolUse:Bash hook error: a line in the notes' }] } }),
  ].join('\n');
  const [tool] = toolsOf(parseTranscript(log));
  assert.deepEqual(tool.result, { text: 'PreToolUse:Bash hook error: a line in the notes', isError: false });
});

test('the details panel counts a refused call under its tool but not as failed', () => {
  const entries = parseTranscript(read('hook-blocked.jsonl'));
  const ins = collectInsights(entries);
  assert.equal(ins.failedTools, 1);
  assert.deepEqual(
    ins.tools.map((t) => [t.name, t.count, t.failed]).sort(),
    [
      ['Bash', 1, 0],
      ['Glob', 2, 1],
    ],
  );
});

test('no call in the other Claude Code fixtures reads as declined', () => {
  const hooked = ['hook-blocked.jsonl', 'hook-denied-json.jsonl', 'user-denied.jsonl', 'exit-plan-mode.jsonl', 'failed-skill.jsonl'];
  for (const name of fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.jsonl') && !hooked.includes(f))) {
    const declined = toolsOf(parseTranscript(read(name))).filter((t) => t.result?.declined);
    assert.deepEqual(declined, [], name);
  }
});
