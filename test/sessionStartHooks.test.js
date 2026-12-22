// SessionStart hook output (SA-417): one collapsed row at the head of the reply, read from the log's hook attachments
// for the transcript and from stdout's hook_response events for Chat here, the same on both sides, so the log taking
// over from the live stream moves nothing (docs/dev/claude-stream-json.md section 17).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { LiveChat, hookRun, hookText, MAX_HOOK_DETAIL } = require('../out/claudeChat');
const { renderLive } = require('../out/chatView');
const { parseTranscript } = require('../out/sessionParser');
const { loggedStartHook, renderStartHooks, startHooksLabel, startHooksKey } = require('../out/loggedHooks');

const logText = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'session-start-hooks.jsonl'), 'utf8');
const stream = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'session-start-hooks.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
/** The log as it stood after its first `count` lines. */
const logUpTo = (count) => logText.split('\n').slice(0, count).join('\n') + '\n';
/** How many lines of the log come before the record with this uuid, plus that one. */
const linesThrough = (uuid) => logText.split('\n').findIndex((l) => l.includes(`"uuid":"${uuid}"`)) + 1;

const PROMPT_UUID = '7e7e7e7e-1013-4000-8000-000000000001';
const FIRST_STEP_UUID = '7e7e7e7e-1014-4000-8000-000000000001';
const LONG = `# Demo protocol\n\n${'Keep every note short and dated. '.repeat(40)}`.trim();

const startRows = (live) => live.pieces.filter((p) => p.kind === 'notice' && p.startHooks);
const hooksOf = (entry) => entry.parts.filter((p) => p.kind === 'hooks').flatMap((p) => p.hooks);

test('the log: each start opens the reply to the next prompt, its hooks in the order they finished', () => {
  const entries = parseTranscript(logText);
  const replies = entries.filter((e) => e.role === 'assistant');
  assert.equal(replies.length, 4);
  // The first reply: the hooks part first, then what Claude did.
  assert.deepEqual(
    replies[0].parts.map((p) => p.kind),
    ['hooks', 'tool_use', 'text'],
  );
  assert.deepEqual(hooksOf(replies[0]), [
    { name: 'SessionStart:startup', outcome: 'ran', detail: 'Usage: 12% of the 5-hour window.', exitCode: 0 },
    // JSON on stdout: only its systemMessage shows (hook_system_message beside it is not a second line).
    { name: 'SessionStart:startup', outcome: 'ran', detail: 'Notes server is up.', exitCode: 0 },
    // A long output: read from stdout, not the 2 KB <persisted-output> preview in content, and clipped as live.
    { name: 'SessionStart:startup', outcome: 'ran', detail: `${LONG.slice(0, MAX_HOOK_DETAIL).trimEnd()}…`, exitCode: 0 },
    // Claude Code's prefixes on a failed hook's stderr are not shown.
    { name: 'SessionStart:startup', outcome: 'failed', detail: 'lint: not found', exitCode: 1 },
    // SessionStart cannot block: exit code 2 failed.
    { name: 'SessionStart:startup', outcome: 'failed', detail: 'missing config', exitCode: 2 },
    // Timed out.
    { name: 'SessionStart:startup', outcome: 'failed', detail: undefined, exitCode: undefined },
  ]);
  // A quiet hook, one with only additionalContext, and the sidechain's line show nothing.
  const all = JSON.stringify(entries);
  assert.doesNotMatch(all, /Use tabs|Sidechain hook said/);
  // A resume's hook opens the second reply, a compaction's the third (after the compact line, under its prompt).
  assert.deepEqual(hooksOf(replies[1]).map(hookText), ['SessionStart:resume hook: Usage: 30% of the 5-hour window.']);
  assert.deepEqual(hooksOf(replies[2]).map(hookText), ['SessionStart:compact hook: Compacted: notes kept.']);
  assert.deepEqual(
    entries.map((e) => e.role),
    ['user', 'assistant', 'user', 'assistant', 'system', 'user', 'assistant', 'user', 'assistant'],
  );
  // Two starts with no prompt between: the later one's.
  assert.deepEqual(hooksOf(replies[3]).map((h) => h.detail), ['Usage: 32% of the 5-hour window.']);
  // A start with no prompt after it shows nothing yet.
  assert.doesNotMatch(all, /Usage: 40%/);
  // The reply's own text and tool call are where they always were.
  assert.equal(replies[0].parts[2].text, 'The notes are short.');
});

test('the row is there as soon as the prompt is logged, before Claude says anything', () => {
  const entries = parseTranscript(logUpTo(linesThrough(PROMPT_UUID)));
  assert.deepEqual(
    entries.map((e) => [e.role, e.parts.map((p) => p.kind)]),
    [
      ['user', ['text']],
      ['assistant', ['hooks']],
    ],
  );
  // Before the prompt is logged, the hooks wait.
  assert.deepEqual(parseTranscript(logUpTo(linesThrough(PROMPT_UUID) - 1)), []);
});

test('the reply led by the row shows the time of Claude\'s first record, not the prompt\'s', () => {
  const [prompt, reply] = parseTranscript(logUpTo(linesThrough(FIRST_STEP_UUID)));
  assert.equal(prompt.timestamp, '2026-12-01T09:00:04.800Z');
  assert.equal(reply.timestamp, '2026-12-01T09:00:05.200Z');
  assert.equal(parseTranscript(logText).find((e) => e.role === 'assistant').timestamp, '2026-12-01T09:00:05.200Z');
});

test('a log with no SessionStart hooks parses as before', () => {
  const blocked = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'hook-blocked.jsonl'), 'utf8');
  assert.ok(!parseTranscript(blocked).some((e) => e.parts.some((p) => p.kind === 'hooks')));
});

test('loggedStartHook reads the three run attachments and skips the rest, never throwing', () => {
  assert.equal(loggedStartHook({ type: 'hook_system_message', hookName: 'SessionStart:startup', hookEvent: 'SessionStart', content: 'x' }), undefined);
  assert.equal(loggedStartHook({ type: 'hook_success', hookName: 'PreToolUse:Bash', hookEvent: 'PreToolUse', stdout: 'x' }), undefined);
  assert.deepEqual(loggedStartHook({ type: 'hook_success', hookName: 'SessionStart:startup', hookEvent: 'SessionStart', stdout: '', exitCode: 0 }), { start: '', run: undefined });
  // "No stderr output" is Claude Code's placeholder: stdout says what happened then.
  assert.equal(
    loggedStartHook({ type: 'hook_non_blocking_error', hookName: 'SessionStart:startup', hookEvent: 'SessionStart', stderr: 'Failed with non-blocking status code: No stderr output', stdout: 'partial\n', exitCode: 1 }).run.detail,
    'partial',
  );
  // A bracketed prefix with no command named is still taken off.
  assert.equal(loggedStartHook({ type: 'hook_non_blocking_error', hookName: 'SessionStart:resume', stderr: '[sh x.sh]: nope', exitCode: 3 }).run.detail, 'nope');
  for (const odd of [undefined, null, 7, 'x', [], { type: 'hook_success' }, { type: 'hook_success', hookName: 7, hookEvent: 'SessionStart', stdout: 5 }]) {
    assert.doesNotThrow(() => loggedStartHook(odd));
  }
});

test('live: the same hooks, the same words and the same markup as the log, in one row after the prompt', () => {
  const live = new LiveChat();
  live.addUser('Read the notes, then summarize them.', false);
  for (const ev of stream) {
    live.apply(ev);
  }
  const rows = startRows(live);
  assert.equal(rows.length, 1, 'one row for the start, not a line per hook');
  const logged = hooksOf(parseTranscript(logText).find((e) => e.role === 'assistant'));
  assert.deepEqual(rows[0].startHooks, logged);
  // Right after the bubble it goes with, at the head of the reply.
  const users = live.pieces.filter((p) => p.kind === 'user');
  assert.equal(rows[0].owner, users[0].id);
  assert.equal(live.pieces.indexOf(rows[0]), live.pieces.indexOf(users[0]) + 1);
  // Drawn as the transcript draws it: the same HTML, collapsed, counting the failed ones.
  const html = renderLive(live.pieces, true);
  const row = renderStartHooks(logged);
  assert.ok(html.includes(row));
  assert.match(row, /^<details class="chat-start-hooks failed" data-hooks-key="\w+">/);
  assert.doesNotMatch(row, /\bopen\b/);
  assert.match(row, /SessionStart hooks \(6, 3 failed\)/);
  assert.match(html, /<strong>Claude<\/strong><\/div><details class="chat-start-hooks/);
  // Inside, each line in finish order.
  assert.deepEqual(
    [...row.matchAll(/<div class="chat-hook (\w+)"/g)].map((m) => m[1]),
    ['ran', 'ran', 'ran', 'failed', 'failed', 'failed'],
  );
  assert.match(row, /SessionStart:startup hook failed \(exit code 2\): missing config/);
});

test('live: the row stays through a multi-step turn and its end, and goes at the read that drops its prompt', () => {
  const live = new LiveChat();
  live.addUser('Read the notes, then summarize them.', false);
  const at = (type, pred = () => true) => stream.findIndex((e) => e.type === type && pred(e));
  const replay = at('user', (e) => e.isReplay);
  stream.slice(0, replay + 1).forEach((e) => live.apply(e));
  // A read before the prompt is logged changes nothing.
  live.forget(logUpTo(linesThrough(PROMPT_UUID) - 1));
  assert.equal(startRows(live).length, 1);
  // The first step streams in.
  live.apply(stream[replay + 1]);
  // The read that has the prompt drops the bubble and the row together: the logged reply shows the row from then on.
  live.forget(logUpTo(linesThrough(PROMPT_UUID)));
  assert.equal(live.pieces.filter((p) => p.kind === 'user').length, 0);
  assert.equal(startRows(live).length, 0);
  // The rest of the turn and its end, then the last read: nothing about the row changes in the log's copy.
  stream.slice(replay + 2).forEach((e) => live.apply(e));
  live.forget(logText);
  const firstReply = parseTranscript(logUpTo(linesThrough(FIRST_STEP_UUID))).find((e) => e.role === 'assistant');
  const lastReply = parseTranscript(logText).find((e) => e.role === 'assistant');
  assert.equal(renderStartHooks(hooksOf(firstReply)), renderStartHooks(hooksOf(lastReply)));
});

test('live: the row survives the turn end while its prompt is not logged yet', () => {
  const live = new LiveChat();
  live.addUser('Read the notes, then summarize them.', false);
  stream.forEach((e) => live.apply(e));
  // The turn ended; a read whose log does not have the prompt yet keeps both.
  live.forget('');
  assert.equal(startRows(live).length, 1);
  assert.equal(live.pieces.filter((p) => p.kind === 'user').length, 1);
  // A message sent from the queue clears hook lines, not the row of a prompt still showing.
  live.markSent();
  assert.equal(startRows(live).length, 1);
});

test('live: a start with no prompt before it (a compaction mid-turn) goes with its turn', () => {
  const live = new LiveChat();
  live.apply({ type: 'system', subtype: 'hook_response', hook_name: 'SessionStart:compact', hook_event: 'SessionStart', stdout: 'Compacted.', exit_code: 0, outcome: 'success' });
  assert.equal(startRows(live)[0].owner, undefined);
  live.apply({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: 'sess-0001' });
  live.forget('');
  assert.equal(startRows(live).length, 0);
});

test('live: a prompt that never reached Claude takes its row with it', () => {
  const live = new LiveChat();
  live.addUser('Hello.', false);
  live.apply({ type: 'system', subtype: 'hook_response', hook_name: 'SessionStart:startup', stdout: 'Usage: 1%.', exit_code: 0, outcome: 'success' });
  live.dropUnsent();
  assert.deepEqual(live.pieces, []);
});

test('live: other hooks are unchanged: their own lines, gone or kept as before', () => {
  const live = new LiveChat();
  live.addUser('Go.', false);
  live.apply({ type: 'system', subtype: 'hook_response', hook_name: 'SessionStart:startup', stdout: 'Usage: 1%.', exit_code: 0, outcome: 'success' });
  live.apply({ type: 'system', subtype: 'hook_response', hook_name: 'UserPromptSubmit', stdout: 'Reminder.', exit_code: 0, outcome: 'success' });
  live.apply({ type: 'system', subtype: 'hook_response', hook_name: 'PreToolUse:Bash', stderr: 'No shell', exit_code: 2, outcome: 'error' });
  const lines = live.pieces.filter((p) => p.kind === 'notice' && p.hook);
  assert.deepEqual(lines.map((p) => p.text), ['UserPromptSubmit hook: Reminder.', 'PreToolUse:Bash hook blocked this: No shell']);
  // The SessionStart hook is in its start's row, not a line of its own.
  assert.equal(startRows(live).length, 1);
});

test('hookRun: a SessionStart exit code 2 failed, as the log says; other events still block', () => {
  const ev = (o) => ({ type: 'system', subtype: 'hook_response', stdout: '', stderr: 'no', exit_code: 2, outcome: 'error', ...o });
  assert.equal(hookText(hookRun(ev({ hook_name: 'SessionStart:resume' }))), 'SessionStart:resume hook failed (exit code 2): no');
  assert.equal(hookRun(ev({ hook_name: 'PreToolUse:Bash' })).outcome, 'blocked');
  assert.equal(hookRun(ev({ hook_name: 'Stop' })).outcome, 'blocked');
});

test('the row: its label, and a key that the same hooks share live and logged', () => {
  const a = [{ name: 'SessionStart:startup', outcome: 'ran', detail: 'One.' }];
  assert.equal(startHooksLabel(a), 'SessionStart hook (1)');
  assert.equal(startHooksLabel([...a, { name: 'SessionStart:startup', outcome: 'failed', exitCode: 1 }]), 'SessionStart hooks (2, 1 failed)');
  assert.equal(startHooksKey(a), startHooksKey([{ ...a[0] }]));
  assert.notEqual(startHooksKey(a), startHooksKey([{ ...a[0], detail: 'Two.' }]));
  assert.equal(renderStartHooks([]), '');
  // Escaped like every other line.
  assert.match(renderStartHooks([{ name: 'SessionStart:startup', outcome: 'ran', detail: '<b>' }]), /&lt;b&gt;/);
});
