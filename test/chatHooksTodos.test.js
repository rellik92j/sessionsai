// Chat here: hook runs shown as notices, and Claude's to-do list carried on from the log through the live stream
// (docs/dev/claude-stream-json.md section 17).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { chatArgs, hookRun, hookText, LiveChat, MAX_HOOK_DETAIL } = require('../out/claudeChat');
const { liveTodos, renderLive, renderTodos } = require('../out/chatView');
const { TodoTracker, todoTracker, collectInsights } = require('../out/insights');
const { parseTranscript } = require('../out/sessionParser');

const stream = (name) =>
  fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const hookNotices = (live) => live.pieces.filter((p) => p.kind === 'notice' && p.hook);

test('the chat asks Claude Code for hook events, new session or resumed', () => {
  assert.ok(chatArgs('sess-0001', 'ask').includes('--include-hook-events'));
  assert.ok(chatArgs(undefined, 'plan').includes('--include-hook-events'));
});

test('a blocking PreToolUse hook shows why, its call shows declined, and a quiet hook shows nothing', () => {
  const live = new LiveChat();
  live.addUser('List the files here.', false);
  let end;
  for (const ev of stream('hooks.jsonl')) {
    const r = live.apply(ev);
    if (r.turnEnd) end = r.turnEnd;
  }
  assert.equal(end.isError, false);
  const notes = hookNotices(live);
  // UserPromptSubmit printed something, PreToolUse blocked, Stop ran quietly: two notices, in order.
  assert.deepEqual(
    notes.map((n) => n.hook),
    [
      { name: 'UserPromptSubmit', outcome: 'ran', detail: 'Reminder: this folder is a demo.', exitCode: 0 },
      { name: 'PreToolUse:Bash', outcome: 'blocked', detail: 'Shell commands are not allowed in this folder', exitCode: 2 },
    ],
  );
  assert.equal(notes[1].text, 'PreToolUse:Bash hook blocked this: Shell commands are not allowed in this folder');
  assert.equal(notes[1].tone, 'error');
  // The hook refused the call (tool_result_meta source "hook"): declined, not failed.
  assert.equal(live.pieces.find((p) => p.kind === 'tool').status, 'denied');

  // The block sits after the call in Claude's reply, as a small hook line, not an alert.
  const html = renderLive(live.pieces, false);
  assert.match(html, /chat-tool denied.*chat-hook blocked.*PreToolUse:Bash hook blocked this: Shell commands are not allowed/s);
  assert.doesNotMatch(html, /role="alert"/);
  assert.match(html, /chat-hook ran.*UserPromptSubmit hook: Reminder: this folder is a demo\./s);

  // The next log read drops what only said something; the block stays until the next message.
  live.forget('');
  assert.deepEqual(hookNotices(live).map((n) => n.hook.outcome), ['blocked']);
  live.addUser('Then read notes.txt.', true);
  assert.equal(hookNotices(live).length, 1, 'a queued message leaves the running turn alone');
  live.addUser('Something else.', false);
  assert.equal(hookNotices(live).length, 0);
});

test('hookRun reads exit codes and JSON answers, and skips what is not a hook response', () => {
  const ev = (o) => ({ type: 'system', subtype: 'hook_response', hook_id: 'h', hook_name: 'PreToolUse:Write', hook_event: 'PreToolUse', stdout: '', stderr: '', output: '', exit_code: 0, outcome: 'success', ...o });
  // A JSON deny or block with exit code 0 blocks too, with its reason.
  assert.deepEqual(hookRun(ev({ stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Not in src/' } }) })), {
    name: 'PreToolUse:Write',
    outcome: 'blocked',
    detail: 'Not in src/',
    exitCode: 0,
  });
  assert.equal(hookRun(ev({ hook_name: 'Stop', stdout: '{"decision":"block","reason":"Tests are red"}' })).detail, 'Tests are red');
  assert.equal(hookRun(ev({ stdout: '{"continue":false,"stopReason":"Paused by policy"}' })).outcome, 'blocked');
  // Another exit code fails without blocking.
  const failed = hookRun(ev({ exit_code: 1, outcome: 'error', stderr: 'lint: not found' }));
  assert.deepEqual(failed, { name: 'PreToolUse:Write', outcome: 'failed', detail: 'lint: not found', exitCode: 1 });
  assert.equal(hookText(failed), 'PreToolUse:Write hook failed (exit code 1): lint: not found');
  assert.equal(hookText(hookRun(ev({ exit_code: 2 }))), 'PreToolUse:Write hook blocked this.');
  // JSON that allows and says nothing, or plain silence: nothing to show.
  assert.equal(hookRun(ev({ stdout: '{"hookSpecificOutput":{"permissionDecision":"allow"}}' })), undefined);
  assert.equal(hookRun(ev({})), undefined);
  assert.equal(hookRun(ev({ stdout: '{"systemMessage":"Formatted 2 files"}' })).detail, 'Formatted 2 files');
  // Long output is clipped; a name-less event still reads.
  const long = hookRun(ev({ hook_name: undefined, hook_event: undefined, exit_code: 2, stderr: 'x'.repeat(5000) }));
  assert.equal(long.detail.length, MAX_HOOK_DETAIL + 1);
  assert.match(hookText(long), /^A hook blocked this: x+…$/);
  // hook_started, other events and broken shapes are skipped, never a crash.
  assert.equal(hookRun({ type: 'system', subtype: 'hook_started', hook_name: 'Stop' }), undefined);
  assert.equal(hookRun({ type: 'system', subtype: 'status' }), undefined);
  const live = new LiveChat();
  for (const odd of [{ type: 'system', subtype: 'hook_response' }, { type: 'system', subtype: 'hook_response', exit_code: 'two', stdout: 7 }, { type: 'system', subtype: 'hook_started' }]) {
    live.apply(odd);
  }
  assert.deepEqual(hookNotices(live).map((n) => n.hook.outcome), []);
  live.apply({ type: 'system', subtype: 'hook_response', outcome: 'cancelled' });
  assert.equal(hookNotices(live)[0].text, 'A hook failed.');
});

test('the to-do list follows each TodoWrite and TaskCreate/TaskUpdate as they stream in', () => {
  const live = new LiveChat();
  live.addUser('Plan the three steps, then do the first.', false);
  const seen = [];
  for (const ev of stream('todos.jsonl')) {
    live.apply(ev);
    seen.push(JSON.stringify(liveTodos(undefined, live.pieces)));
  }
  const lists = [...new Set(seen)].map((s) => JSON.parse(s));
  assert.deepEqual(lists, [
    // Nothing while the first call's input is still streaming in.
    [],
    [
      { text: 'Read the notes', status: 'active' },
      { text: 'Write the summary', status: 'pending' },
      { text: 'Check the summary', status: 'pending' },
    ],
    [
      { text: 'Read the notes', status: 'done' },
      { text: 'Write the summary', status: 'active' },
      { text: 'Check the summary', status: 'pending' },
    ],
    [
      { text: 'Read the notes', status: 'done' },
      { text: 'Write the summary', status: 'active' },
      { text: 'Check the summary', status: 'pending' },
      { text: 'Send the summary', status: 'pending' },
    ],
    [
      { text: 'Read the notes', status: 'done' },
      { text: 'Write the summary', status: 'active' },
      { text: 'Check the summary', status: 'pending' },
      { text: 'Send the summary', status: 'active' },
    ],
  ]);
  // A live TaskCreate takes its id from its result, so the TaskUpdate that names #4 finds it.
  assert.equal(live.pieces.find((p) => p.kind === 'tool' && p.name === 'TaskCreate').result, 'Task #4 created successfully: Send the summary');
});

test('the list carries on from the log: a live call changes what the log left, and the log copy stays as it was', () => {
  const rec = (o) => JSON.stringify(o);
  const log = [
    rec({ type: 'user', message: { role: 'user', content: 'Start' }, uuid: 'u1', timestamp: '2026-11-29T10:00:00.000Z' }),
    rec({ type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'TaskCreate', input: { subject: 'Plan' } }] } }),
    rec({ type: 'user', uuid: 'r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Task #7 created successfully: Plan' }] } }),
    rec({ type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'TaskCreate', input: { subject: 'Build' } }] } }),
    rec({ type: 'user', uuid: 'r2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'Task #8 created successfully: Build' }] } }),
  ].join('\n');
  const entries = parseTranscript(log);
  const base = todoTracker(entries);
  assert.deepEqual(base.todos, collectInsights(entries).todos, 'the same list the details panel shows');
  const live = new LiveChat();
  live.apply({ type: 'assistant', uuid: 'a3', message: { id: 'm3', content: [{ type: 'tool_use', id: 't3', name: 'TaskUpdate', input: { taskId: '8', status: 'in_progress' } }] } });
  live.apply({ type: 'assistant', uuid: 'a4', message: { id: 'm4', content: [{ type: 'tool_use', id: 't4', name: 'TaskUpdate', input: { taskId: '7', status: 'deleted' } }] } });
  // A failed call changes nothing.
  live.apply({ type: 'assistant', uuid: 'a5', message: { id: 'm5', content: [{ type: 'tool_use', id: 't5', name: 'TodoWrite', input: { todos: [] } }] } });
  live.apply({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't5', is_error: true, content: 'boom' }] } });
  assert.deepEqual(liveTodos(base, live.pieces), [{ text: 'Build', status: 'active' }]);
  assert.deepEqual(base.todos, [
    { text: 'Plan', status: 'pending' },
    { text: 'Build', status: 'pending' },
  ]);
  // A TaskCreate still without a result takes the next id after the log's.
  const copy = base.clone();
  copy.add({ kind: 'tool_use', name: 'TaskCreate', input: '', args: { subject: 'Ship' } });
  copy.add({ kind: 'tool_use', name: 'TaskUpdate', input: '', args: { taskId: '9', status: 'completed' } });
  assert.deepEqual(copy.todos.at(-1), { text: 'Ship', status: 'done' });
  assert.equal(base.todos.length, 2);
  assert.ok(new TodoTracker().clone().todos.length === 0);
});

test('the to-do panel: hidden with no list, and once every item is done and the turn is over', () => {
  assert.equal(renderTodos([], true), '');
  const all = [
    { text: 'One', status: 'done' },
    { text: 'Two', status: 'done' },
  ];
  assert.equal(renderTodos(all, false), '');
  assert.match(renderTodos(all, true), /2 of 2 done/);
  const html = renderTodos(
    [
      { text: 'Read <notes>', status: 'done' },
      { text: 'Write & check', status: 'active' },
      { text: 'Send', status: 'pending' },
    ],
    false,
  );
  assert.match(html, /data-todos="toggle" aria-expanded="true"/);
  assert.match(html, /1 of 3 done/);
  assert.match(html, /<span class="todos-now">Write &amp; check<\/span>/);
  assert.match(html, /<li class="todo done"><i class="codicon codicon-pass-filled" title="Done"><\/i><span>Read &lt;notes&gt;<\/span><\/li>/);
  assert.match(html, /<li class="todo active">.*<li class="todo pending">/s);
  // Nothing in progress: no "now" in the head.
  assert.doesNotMatch(renderTodos([{ text: 'Send', status: 'pending' }], true), /todos-now/);
});
