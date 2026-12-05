// Chat here: hook runs shown as notices, and Claude's to-do list carried on from the log through the live stream
// (docs/dev/claude-stream-json.md section 17).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { chatArgs, ClaudeChat, hookEventsRefused, hookRun, hookText, LiveChat, MAX_HOOK_DETAIL, resetHookEventsSupport, runOneShot } = require('../out/claudeChat');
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
  // Left out for a CLI that refused it; everything else is the same.
  assert.deepEqual(
    chatArgs('sess-0001', 'ask', 'opus', undefined, false),
    chatArgs('sess-0001', 'ask', 'opus').filter((a) => a !== '--include-hook-events'),
  );
});

// ---------- a Claude Code older than 2.1.89, which refuses --include-hook-events ----------

/** A fake `claude`: records what it was given; `refuse()` is what an older CLI does with the flag. */
function fakeSpawner() {
  const spawns = [];
  const spawn = (exe, args, cwd) => {
    const child = new EventEmitter();
    child.written = [];
    child.ended = false;
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => child.written.push(s),
      end: () => {
        child.ended = true;
        setImmediate(() => child.emit('exit', 0, null));
      },
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    child.say = (...events) => child.stdout.emit('data', Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
    child.users = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type === 'user').map((m) => m.message.content);
    // The CLI's own words (its option parser), on stderr, then exit code 1, before it reads stdin.
    child.refuse = (stderrFirst = true) => {
      const say = () => child.stderr.emit('data', Buffer.from("error: unknown option '--include-hook-events'\n"));
      if (stderrFirst) say();
      child.emit('exit', 1, null);
      if (!stderrFirst) say();
    };
    spawns.push({ exe, args, cwd, child });
    return child;
  };
  return { spawns, spawn };
}

function makeChat(exe = '/bin/claude') {
  const { spawns, spawn } = fakeSpawner();
  const unsent = [];
  const logs = [];
  const chat = new ClaudeChat({
    sessionId: 'sess-0001',
    mode: 'ask',
    launch: () => ({ exe, cwd: '/work/demo' }),
    spawn,
    onChange: () => {},
    onUnsent: (t) => unsent.push(...t),
    log: (l) => logs.push(l),
  });
  return { chat, spawns, unsent, logs };
}

const tick = () => new Promise((r) => setImmediate(r));
const okResult = { type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 10 };
const hasFlag = (s) => s.args.includes('--include-hook-events');

test('hookEventsRefused reads the CLI refusing the flag, and nothing else', () => {
  assert.equal(hookEventsRefused(["error: unknown option '--include-hook-events'"]), true);
  assert.equal(hookEventsRefused(["error: unknown option '--include-hook-events' (Did you mean --include-partial-messages?)"]), true);
  assert.equal(hookEventsRefused(["error: unknown option '--frobnicate'", 'Hook --include-hook-events ran']), false);
  assert.equal(hookEventsRefused([]), false);
});

test('a CLI that refuses --include-hook-events starts again without it, with the same message, and the chat goes on', async () => {
  resetHookEventsSupport();
  const { chat, spawns, unsent, logs } = makeChat('/old/claude');
  chat.send('hi');
  await tick();
  assert.equal(spawns.length, 1);
  assert.ok(hasFlag(spawns[0]), 'asked for while the CLI has not refused it');
  spawns[0].child.refuse();
  await tick();
  assert.equal(spawns.length, 2, 'started again at once');
  assert.equal(hasFlag(spawns[1]), false);
  assert.deepEqual(spawns[1].args, spawns[0].args.filter((a) => a !== '--include-hook-events'));
  assert.deepEqual(spawns[1].child.users(), ['hi'], 'the same message, sent once to the new process');
  assert.deepEqual(unsent, [], 'nothing handed back to the message box');
  assert.equal(chat.status.busy, true);
  assert.deepEqual(chat.live.pieces.filter((p) => p.kind === 'notice'), [], 'no error notice: the chat simply has no hook notices');
  assert.deepEqual(chat.live.pieces.filter((p) => p.kind === 'user').map((p) => p.text), ['hi']);
  assert.ok(logs.some((l) => /does not know --include-hook-events/.test(l)));

  // The turn runs; the next message goes to the same process; a new chat on this CLI leaves the flag out from the start.
  spawns[1].child.say(okResult);
  await tick();
  assert.equal(chat.status.busy, false);
  chat.send('again');
  await tick();
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[1].child.users(), ['hi', 'again']);
  const other = makeChat('/old/claude');
  other.chat.send('hello');
  await tick();
  assert.equal(hasFlag(other.spawns[0]), false);
  // Another install is asked on its own.
  const fresh = makeChat('/new/claude');
  fresh.chat.send('hello');
  await tick();
  assert.ok(hasFlag(fresh.spawns[0]));
  await Promise.all([chat.stopNow(10), other.chat.stopNow(10), fresh.chat.stopNow(10)]);
  resetHookEventsSupport();
});

test('a refusal heard only after the exit hands the message back once; the next start leaves the flag out', async () => {
  resetHookEventsSupport();
  const { chat, spawns, unsent } = makeChat('/old/claude');
  chat.send('hi');
  await tick();
  spawns[0].child.refuse(false);
  await tick();
  assert.equal(spawns.length, 1);
  assert.deepEqual(unsent, ['hi']);
  chat.send('hi');
  await tick();
  assert.equal(spawns.length, 2);
  assert.equal(hasFlag(spawns[1]), false);
  assert.deepEqual(spawns[1].child.users(), ['hi']);
  await chat.stopNow(10);
  resetHookEventsSupport();
});

test("keep-warm's one-shot run starts again without the flag on a CLI that refuses it, and its ping still goes", async () => {
  resetHookEventsSupport();
  const { spawns, spawn } = fakeSpawner();
  const done = runOneShot({ sessionId: 'sess-0001', launch: () => ({ exe: '/old/claude', cwd: '/w' }), spawn, log: () => {}, text: 'ping' });
  await tick();
  assert.ok(hasFlag(spawns[0]));
  spawns[0].child.refuse();
  await tick();
  assert.equal(spawns.length, 2);
  assert.equal(hasFlag(spawns[1]), false);
  assert.ok(spawns[1].args.includes('--no-session-persistence'), 'still the one-shot command line');
  assert.deepEqual(spawns[1].child.users(), ['ping']);
  spawns[1].child.say({ type: 'system', subtype: 'init', model: 'claude-haiku-test' }, okResult);
  const r = await done;
  assert.equal(r.ok, true);
  assert.equal(r.turn.model, 'claude-haiku-test');
  resetHookEventsSupport();
});

test("a one-shot run's error is why it ended, not a hook's block before that", async () => {
  const { spawns, spawn } = fakeSpawner();
  const done = runOneShot({ sessionId: 'sess-0001', launch: () => ({ exe: '/bin/claude', cwd: '/w' }), spawn, log: () => {}, text: 'ping' });
  await tick();
  const { child } = spawns[0];
  child.say({ type: 'system', subtype: 'hook_response', hook_name: 'UserPromptSubmit', exit_code: 2, stderr: 'No pings here', outcome: 'success' });
  child.stderr.emit('data', Buffer.from('fatal: out of memory\n'));
  child.emit('exit', 1, null);
  const r = await done;
  assert.equal(r.ok, false);
  assert.match(r.error, /^Claude Code stopped in the middle of the turn \(exit code 1\)\. fatal: out of memory/);
});

test('a message sent from the queue clears the hook lines of the turns before it, and leaves other notices', () => {
  const live = new LiveChat();
  live.addUser('First.', false);
  live.apply({ type: 'system', subtype: 'hook_response', hook_name: 'PreToolUse:Bash', exit_code: 2, stderr: 'No shell', outcome: 'success' });
  live.notice('Remote Control is off: Claude Code exited.', 'info');
  live.addUser('Second.', true);
  live.apply(okResult);
  assert.equal(hookNotices(live).length, 1, 'kept through the turn end, and through the next log read');
  live.forget('');
  assert.equal(hookNotices(live).length, 1);
  live.markSent();
  assert.equal(hookNotices(live).length, 0);
  assert.deepEqual(
    live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text),
    ['Remote Control is off: Claude Code exited.'],
  );
  // The new turn's own block shows.
  live.apply({ type: 'system', subtype: 'hook_response', hook_name: 'Stop', exit_code: 2, stderr: 'Tests are red', outcome: 'success' });
  assert.deepEqual(hookNotices(live).map((n) => n.hook.name), ['Stop']);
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
    // What the panel shows: the text and state (the call a task is held by is checked below).
    seen.push(JSON.stringify(liveTodos(undefined, live.pieces).map(({ text, status }) => ({ text, status }))));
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
  assert.equal(liveTodos(undefined, live.pieces).at(-1).createId, 'toolu_C1', 'held by the call that made it');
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
  assert.deepEqual(liveTodos(base, live.pieces), [{ text: 'Build', status: 'active', createId: 't2' }]);
  assert.deepEqual(base.todos, [
    { text: 'Plan', status: 'pending', createId: 't1' },
    { text: 'Build', status: 'pending', createId: 't2' },
  ]);
  // A TaskCreate still without a result takes the next id after the log's.
  const copy = base.clone();
  copy.add({ kind: 'tool_use', name: 'TaskCreate', input: '', args: { subject: 'Ship' } });
  copy.add({ kind: 'tool_use', name: 'TaskUpdate', input: '', args: { taskId: '9', status: 'completed' } });
  assert.deepEqual(copy.todos.at(-1), { text: 'Ship', status: 'done' });
  assert.equal(base.todos.length, 2);
  assert.ok(new TodoTracker().clone().todos.length === 0);
});

test('a TaskCreate the log has already is not counted again from the live stream', () => {
  // A log read landed after the log recorded the call, but before stdout's assistant event gave the live piece its
  // uuid, so forget() kept the piece. The call is still one task.
  const rec = (o) => JSON.stringify(o);
  const log = [
    rec({ type: 'user', message: { role: 'user', content: 'Start' }, uuid: 'u1', timestamp: '2026-11-29T10:00:00.000Z' }),
    rec({ type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'TaskCreate', input: { subject: 'Plan' } }] } }),
  ].join('\n');
  const base = todoTracker(parseTranscript(log));
  const live = new LiveChat();
  live.apply({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  live.apply({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'TaskCreate', input: {} } } });
  assert.equal(live.forget(log), false, 'still streaming, no uuid: the piece stays');
  live.apply({ type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'TaskCreate', input: { subject: 'Plan' } }] } });
  assert.deepEqual(liveTodos(base, live.pieces), [{ text: 'Plan', status: 'pending', createId: 't1' }]);
  // Its result, and a TaskUpdate the log does not have yet, still carry on from it.
  live.apply({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Task #1 created successfully: Plan' }] } });
  live.apply({ type: 'assistant', uuid: 'a2', message: { id: 'm2', content: [{ type: 'tool_use', id: 't2', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } }] } });
  assert.deepEqual(liveTodos(base, live.pieces), [{ text: 'Plan', status: 'active', createId: 't1' }]);
  // Without the log's copy, the live call alone makes the task.
  assert.deepEqual(liveTodos(undefined, live.pieces), [{ text: 'Plan', status: 'active', createId: 't1' }]);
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
