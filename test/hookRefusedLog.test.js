// A tool call a PreToolUse hook refused, as the session's log keeps it: only the error tool result, whose text names
// the hook (docs/dev/claude-stream-json.md section 17). It reads as declined, not failed (SA-140).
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

test("the hook's error text is recognised, with or without a wrapper or an Error: prefix; nothing else is", () => {
  for (const text of [
    'PreToolUse:Bash hook error: [node hooks/no-shell.js]: blocked',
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
  for (const name of fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.jsonl') && f !== 'hook-blocked.jsonl')) {
    const declined = toolsOf(parseTranscript(read(name))).filter((t) => t.result?.declined);
    assert.deepEqual(declined, [], name);
  }
});
