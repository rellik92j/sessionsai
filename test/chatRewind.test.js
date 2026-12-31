// Rewind in Chat here (SA-324): the two control requests and their replies, when the chat refuses them, the confirm's
// text and buttons, and the prompt uuids the transcript gives the Rewind button. Reply shapes are Claude Code 2.1.337's
// (docs/dev/rewind-and-checkpoints.md); text, ids and paths are made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  ClaudeChat,
  rewindConversationLine,
  rewindFilesLine,
  rewindFilesReply,
  rewindConversationReply,
  REWIND_BUSY_REASON,
  REWIND_CARD_REASON,
  REWIND_IN_FLIGHT_REASON,
} = require('../out/claudeChat');
const {
  rewindConfirm,
  noCodeReason,
  rewindDoneNotice,
  rewindCodeNotice,
  rewoundImages,
  REWIND_KEEP,
  REWIND_BOTH,
  REWIND_CONVERSATION,
  REWIND_CODE,
  REWIND_STOP_FIRST,
  stopFirstRefusal,
  rewindConversationAfterStops,
} = require('../out/chatRewind');
const { isRewindCommand, isClearCommand } = require('../out/claudeChat');
const { parseTranscript } = require('../out/sessionParser');

const SESSION = '7e0a0e0e-1111-4222-8333-944455556666';
const PROMPT = '7e0a0001-0000-4000-8000-000000000001';
const LATEST = '7e0a0001-0000-4000-8000-000000000009';

function fakeSpawner() {
  const spawns = [];
  const spawn = (exe, args, cwd, env) => {
    const child = new EventEmitter();
    child.written = [];
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => child.written.push(s),
      end: () => setImmediate(() => child.emit('exit', 0, null)),
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    child.say = (...events) => child.stdout.emit('data', Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
    child.requests = (subtype) => child.written.map((l) => JSON.parse(l)).filter((m) => m.type === 'control_request' && m.request.subtype === subtype);
    spawns.push({ exe, args, cwd, env, child });
    return child;
  };
  return { spawns, spawn };
}

function makeChat(overrides = {}) {
  const { spawns, spawn } = fakeSpawner();
  const logs = [];
  const chat = new ClaudeChat({
    sessionId: SESSION,
    mode: 'ask',
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn,
    onChange: () => {},
    onUnsent: () => {},
    log: (l) => logs.push(l),
    ...overrides,
  });
  return { chat, spawns, logs };
}

const tick = () => new Promise((r) => setImmediate(r));
const success = (request_id, response) => ({ type: 'control_response', response: { subtype: 'success', request_id, response } });

test('the request lines: rewind_conversation names the target and the latest prompt seen, rewind_files the user message', () => {
  assert.deepEqual(JSON.parse(rewindConversationLine('r1', PROMPT, LATEST)), {
    type: 'control_request',
    request_id: 'r1',
    request: { subtype: 'rewind_conversation', target_message_uuid: PROMPT, last_seen_user_message_uuid: LATEST },
  });
  assert.deepEqual(JSON.parse(rewindConversationLine('r1', PROMPT)).request, { subtype: 'rewind_conversation', target_message_uuid: PROMPT });
  assert.deepEqual(JSON.parse(rewindFilesLine('r2', PROMPT, true)).request, { subtype: 'rewind_files', user_message_id: PROMPT, dry_run: true });
  assert.deepEqual(JSON.parse(rewindFilesLine('r3', PROMPT, false)).request, { subtype: 'rewind_files', user_message_id: PROMPT });
  assert.ok(rewindFilesLine('r3', PROMPT, false).endsWith('\n'));
});

test('replies as Claude Code gives them: a dry run, a refusal with or without dry_run, a rewind and its refusal', () => {
  assert.deepEqual(rewindFilesReply({ requestId: 'r', ok: true, response: { canRewind: true, filesChanged: ['C:\\w\\notes.txt', 'C:\\w\\extra.txt'], insertions: 1, deletions: 2 } }), {
    canRewind: true,
    filesChanged: ['C:\\w\\notes.txt', 'C:\\w\\extra.txt'],
    insertions: 1,
    deletions: 2,
  });
  assert.deepEqual(rewindFilesReply({ requestId: 'r', ok: true, response: { canRewind: true, skippedLinks: 0 } }), { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 });
  assert.equal(rewindFilesReply({ requestId: 'r', ok: true, response: { canRewind: false, error: 'File rewinding is not enabled.' } }).error, 'File rewinding is not enabled.');
  assert.equal(rewindFilesReply({ requestId: 'r', ok: false, error: 'File rewinding is not enabled.' }).canRewind, false);
  const cut = rewindConversationReply({
    requestId: 'r',
    ok: true,
    response: { rewound: true, targetMessageUuid: PROMPT, prefillText: 'Remember banana.', removedUserMessageUuids: [PROMPT, LATEST], firstRemovedUuids: [PROMPT] },
  });
  assert.deepEqual(cut, { rewound: true, prefillText: 'Remember banana.', removedUserMessageUuids: [PROMPT, LATEST] });
  assert.deepEqual(rewindConversationReply({ requestId: 'r', ok: true, response: { rewound: false, prefillText: null, error: 'stale target', reason: 'stale_target' } }), {
    rewound: false,
    removedUserMessageUuids: [],
    error: 'stale target',
    reason: 'stale_target',
  });
  assert.equal(rewindConversationReply({ requestId: 'r', ok: false, error: 'rewind_conversation: target_message_uuid must be a string' }).rewound, false);
});

test('a rewind with no process up starts one, sends no message, and is answered by request id', async () => {
  const { chat, spawns } = makeChat();
  assert.equal(chat.rewindRefusal(), undefined);
  assert.equal(await chat.readyForRewind(), true);
  const child = spawns[0].child;
  assert.ok(spawns[0].env && spawns[0].env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING === '1', 'started with file checkpoints on');
  const dry = chat.rewindFiles(PROMPT, true);
  await tick();
  const [req] = child.requests('rewind_files');
  assert.equal(req.request.dry_run, true);
  // Another request's reply is not this one's.
  child.say(success('other-1', { canRewind: false }));
  child.say(success(req.request_id, { canRewind: true, filesChanged: ['/work/demo/notes.txt'], insertions: 1, deletions: 1 }));
  assert.deepEqual(await dry, { canRewind: true, filesChanged: ['/work/demo/notes.txt'], insertions: 1, deletions: 1 });
  assert.equal(child.written.filter((l) => JSON.parse(l).type === 'user').length, 0, 'no message was sent');
  assert.equal(chat.status.busy, false);
});

test('rewinding the conversation clears what the chat still shows of the cut turns, and gives back the prompt text', async () => {
  const { chat, spawns } = makeChat();
  chat.send('Remember banana.');
  await tick();
  const child = spawns[0].child;
  child.say({ type: 'system', subtype: 'init', session_id: SESSION, model: 'claude-haiku', permissionMode: 'default' });
  child.say({ type: 'user', message: { role: 'user', content: 'Remember banana.' }, uuid: LATEST, isReplay: true });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 10 });
  chat.rewindNotice('A note from before.', 'info');
  assert.ok(chat.live.pieces.length > 0);
  const done = chat.rewindConversation(LATEST, LATEST);
  await tick();
  const [req] = child.requests('rewind_conversation');
  assert.equal(req.request.target_message_uuid, LATEST);
  assert.equal(req.request.last_seen_user_message_uuid, LATEST);
  child.say(success(req.request_id, { rewound: true, prefillText: 'Remember banana.', removedUserMessageUuids: [LATEST] }));
  const r = await done;
  assert.equal(r.rewound, true);
  assert.equal(r.prefillText, 'Remember banana.');
  assert.deepEqual(chat.live.pieces, []);
  assert.equal(chat.status.lastTurn, undefined, 'the cut turn is no longer the last one');
});

test('refused, never queued, while a turn runs or a card waits; nothing is written', async () => {
  const { chat, spawns } = makeChat();
  chat.send('Tell me twelve lines.');
  await tick();
  const child = spawns[0].child;
  assert.equal(chat.rewindRefusal(), REWIND_BUSY_REASON);
  const r = await chat.rewindConversation(PROMPT, LATEST);
  assert.equal(r.rewound, false);
  assert.match(r.error, /Wait for Claude to finish, or press Stop/);
  const f = await chat.rewindFiles(PROMPT, true);
  assert.equal(f.canRewind, false);
  assert.equal(child.requests('rewind_conversation').length + child.requests('rewind_files').length, 0);
  // A card waiting with the turn: still refused.
  child.say({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1' } });
  assert.equal(chat.rewindRefusal(), REWIND_BUSY_REASON);
});

test("refused while a background subagent's card waits with the turn over, where there is no Stop to press", async () => {
  const { chat, spawns } = makeChat();
  chat.send('Start an agent.');
  await tick();
  const child = spawns[0].child;
  child.say({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1', agent_id: 'a0000000000000001' } });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 10 });
  assert.equal(chat.rewindRefusal(), REWIND_CARD_REASON);
  const r = await chat.rewindConversation(PROMPT, LATEST);
  assert.match(r.error, /Answer the card that waits first/);
  assert.equal(child.requests('rewind_conversation').length, 0);
  chat.answer('perm-1', true);
  assert.equal(chat.rewindRefusal(), undefined);
});

test('refused while a message waits behind the turn; the queue is kept as it was', async () => {
  const { chat } = makeChat();
  chat.send('First.');
  await tick();
  chat.send('Second.');
  assert.equal(chat.status.queued, 1);
  // A turn runs, which comes first; the queue alone is the next reason once the turn is done (tested with the live
  // state below: busy wins over queued, as the page shows one reason).
  assert.equal(chat.rewindRefusal(), REWIND_BUSY_REASON);
  assert.equal(chat.status.queued, 1);
});

test('refused while another rewind waits for its reply; a reply that never comes is given up on', async (t) => {
  const { chat, spawns } = makeChat({ rewindReplyWaitMs: 30 });
  await chat.readyForRewind();
  const child = spawns[0].child;
  // The reply wait runs on fake time (SA-413): on real time, a loaded machine could let its 30 ms pass before the
  // check below, and the rewind was no longer under way. The stall stands in for that load.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = chat.rewindFiles(PROMPT, true);
  for (const until = Date.now() + 50; Date.now() < until; );
  await tick();
  assert.equal(chat.rewindRefusal(), REWIND_IN_FLIGHT_REASON);
  t.mock.timers.tick(29);
  assert.equal(chat.rewindRefusal(), REWIND_IN_FLIGHT_REASON);
  t.mock.timers.tick(1);
  const r = await first;
  assert.equal(r.canRewind, false);
  assert.match(r.error, /did not answer the rewind/);
  assert.equal(chat.rewindRefusal(), undefined);
  // A reply that comes after the chat gave up changes nothing.
  child.say(success(child.requests('rewind_files')[0].request_id, { canRewind: true }));
});

test('a process that exits with a rewind waiting answers it with an error', async () => {
  const { chat, spawns } = makeChat();
  await chat.readyForRewind();
  const child = spawns[0].child;
  const waiting = chat.rewindConversation(PROMPT, LATEST);
  await tick();
  child.emit('exit', 1, null);
  const r = await waiting;
  assert.equal(r.rewound, false);
  assert.match(r.error, /exited before it answered/);
});

test('the confirm offers Conversation and Code first when files changed, with the files, counts and the shell caveat', () => {
  const ask = rewindConfirm('Write notes.\nMore lines.', { canRewind: true, filesChanged: ['/work/demo/notes.txt', '/elsewhere/x.txt'], insertions: 1, deletions: 2 }, '/work/demo');
  assert.deepEqual(ask.buttons, [REWIND_KEEP, REWIND_BOTH, REWIND_CONVERSATION, REWIND_CODE]);
  assert.match(ask.detail, /Code Only puts back the files and leaves the conversation as it is\./);
  assert.equal(ask.message, 'Rewind to before this prompt?');
  assert.match(ask.detail, /^“Write notes\.”/);
  assert.doesNotMatch(ask.detail, /More lines/);
  assert.match(ask.detail, /puts back 2 files Claude changed since \(\+1 −2 lines\)/);
  assert.match(ask.detail, new RegExp(`\\n  ${path.join('notes.txt').replace(/\\/g, '\\\\')}\\n`));
  assert.match(ask.detail, /\/elsewhere\/x\.txt/);
  assert.match(ask.detail, /Changes made by shell commands are not undone\./);
});

test('in a fork the confirm says that the files are shared with the original, only when files would go back (SA-737)', () => {
  const changed = { canRewind: true, filesChanged: ['/w/a.txt'], insertions: 1, deletions: 0 };
  const detail = (dry, midTurn, fork) => rewindConfirm('p', dry, '/w', undefined, midTurn, fork).detail;
  const line = "This session is a fork, and its files are shared with the original. The original's later changes to these files are undone too.";
  assert.ok(detail(changed, undefined, true).includes(line));
  assert.ok(detail(changed, { start: 'q' }, true).includes(line));
  assert.ok(!detail(changed, undefined, false).includes(line));
  assert.ok(!detail({ ...changed, filesChanged: [] }, undefined, true).includes(line));
});

test('the confirm lists at most ten files, then says how many more', () => {
  const files = Array.from({ length: 13 }, (_, i) => `/w/f${i}.txt`);
  const ask = rewindConfirm('p', { canRewind: true, filesChanged: files, insertions: 13, deletions: 0 }, '/w');
  assert.match(ask.detail, /f9\.txt\n  and 3 more/);
  assert.doesNotMatch(ask.detail, /f10\.txt/);
});

test('with no files changed, or no checkpoint, only Conversation Only is offered, and the detail says why', () => {
  const none = rewindConfirm('p', { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }, '/w');
  assert.deepEqual(none.buttons, [REWIND_KEEP, REWIND_CONVERSATION]);
  assert.doesNotMatch(none.detail, /Code Only/);
  assert.match(none.detail, /Claude changed no files since this prompt\./);
  const old = rewindConfirm('p', { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: 'No file checkpoint found for this message.' }, '/w');
  assert.deepEqual(old.buttons, [REWIND_KEEP, REWIND_CONVERSATION]);
  assert.match(old.detail, /made before SessionsAI turned file checkpoints on/);
  assert.match(noCodeReason('File rewinding is not enabled.'), /file checkpoints are off for this Claude Code/);
  assert.equal(noCodeReason('Something new'), "Code can't be restored: Something new.");
});

const CHANGED = { canRewind: true, filesChanged: ['/w/notes.txt', '/w/extra.txt'], insertions: 0, deletions: 2 };
const NO_TASKS = { cutAgents: 0, cutShells: 0, kept: 0 };

test('SA-418: a message taken into a running turn offers Conversation Only, then Code Only for the whole turn', () => {
  const ask = rewindConfirm('Edit notes.txt to two.', CHANGED, '/w', NO_TASKS, { start: 'Write notes.txt.\nThen wait.' });
  // Never Conversation and Code: Claude would remember edits that are gone.
  assert.deepEqual(ask.buttons, [REWIND_KEEP, REWIND_CONVERSATION, REWIND_CODE]);
  assert.equal(ask.message, 'Rewind to before this message?');
  assert.equal(
    ask.detail,
    [
      '“Edit notes.txt to two.”',
      '',
      'This message was sent while Claude was working. The conversation goes back to just before Claude read it, partway through that turn: what Claude did earlier in the turn stays. The message goes back in the message box to edit and send again.',
      '',
      "Code Only undoes the whole turn's file changes, not just those after this message: Claude Code keeps file checkpoints only for the prompt that starts a turn.",
      'It puts back 2 files Claude changed since “Write notes.txt.”, in later turns too (+0 −2 lines):',
      '  notes.txt',
      '  extra.txt',
      'Changes made by shell commands are not undone. The conversation stays as it is.',
    ].join('\n'),
  );
  const many = rewindConfirm('p', { canRewind: true, filesChanged: Array.from({ length: 13 }, (_, i) => `/w/f${i}.txt`), insertions: 13, deletions: 0 }, '/w', NO_TASKS, { start: 's' });
  assert.match(many.detail, /f9\.txt\n  and 3 more\n/);
  assert.doesNotMatch(many.detail, /f10\.txt/);
});

test('SA-418: with no text for the prompt that started the turn, the confirm names it plainly and still offers Code Only', () => {
  for (const start of ['', '  \n']) {
    const ask = rewindConfirm('p', CHANGED, '/w', NO_TASKS, { start });
    assert.deepEqual(ask.buttons, [REWIND_KEEP, REWIND_CONVERSATION, REWIND_CODE]);
    assert.match(ask.detail, /It puts back 2 files Claude changed since the prompt that started this turn, in later turns too \(/);
    assert.doesNotMatch(ask.detail, /“”/);
  }
});

test('SA-418: no Code Only on a mid-turn message when nothing changed or its turn has no checkpoint, with why', () => {
  const none = { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 };
  const unchanged = rewindConfirm('p', none, '/w', NO_TASKS, { start: 'Look around.' });
  assert.deepEqual(unchanged.buttons, [REWIND_KEEP, REWIND_CONVERSATION]);
  assert.match(unchanged.detail, /Claude changed no files since “Look around\.”, the prompt that started this turn\.$/);
  assert.match(rewindConfirm('p', none, '/w', NO_TASKS, { start: '' }).detail, /Claude changed no files since the prompt that started this turn\.$/);
  const old = rewindConfirm('p', { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: 'No file checkpoint found for this message.' }, '/w', NO_TASKS, { start: 's' });
  assert.deepEqual(old.buttons, [REWIND_KEEP, REWIND_CONVERSATION]);
  assert.match(old.detail, /Code can't be restored for the prompt that started this turn: it was made before SessionsAI turned file checkpoints on/);
  for (const ask of [unchanged, old]) assert.doesNotMatch(ask.detail, /Code Only/);
});

test('SA-418: background tasks on a mid-turn message: split at the message, while Code Only goes back to the turn start', () => {
  const ask = rewindConfirm('p', CHANGED, '/w', { cutAgents: 1, cutShells: 1, kept: 1 }, { start: 's' });
  assert.deepEqual(ask.buttons, [REWIND_KEEP, REWIND_CONVERSATION, REWIND_CODE, REWIND_STOP_FIRST]);
  assert.equal(ask.stopThen, REWIND_CONVERSATION);
  assert.deepEqual(ask.detail.split('\n').slice(-5), [
    '',
    'Claude Code stops the 1 background agent started since this message when the conversation goes back.',
    '1 background shell started since this message keeps running after the rewind, and reports to a Claude that no longer knows about it. Stop Them and Rewind stops it first, then rewinds the conversation.',
    '1 background task started before this message keeps running, and its result goes to the rewound conversation.',
    'Code Only stops no background tasks, including any started earlier in this turn. Files they change after it are not put back.',
  ]);
});

test('SA-408, SA-418: a message in a turn no prompt started offers only Conversation Only, and says why code cannot go back', () => {
  const ask = rewindConfirm('Edit notes.txt to two.', undefined, '/w', NO_TASKS, { start: undefined });
  assert.deepEqual(ask.buttons, [REWIND_KEEP, REWIND_CONVERSATION]);
  assert.equal(ask.message, 'Rewind to before this message?');
  assert.match(ask.detail, /^“Edit notes\.txt to two\.”/);
  assert.match(ask.detail, /sent while Claude was working/);
  assert.match(ask.detail, /what Claude did earlier in the turn stays/);
  assert.match(ask.detail, /Claude Code keeps file checkpoints only for the prompt that starts a turn/);
  assert.match(ask.detail, /this turn wasn't started by one\. A background task's notification, an agent's report or a message from another session can start a turn too\./);
  assert.doesNotMatch(ask.detail, /Claude changed no files|made before SessionsAI|Code Only/);
  // Background tasks are still named, as of this message (SA-421).
  const bg = rewindConfirm('p', undefined, '/w', { cutAgents: 0, cutShells: 1, kept: 1 }, { start: undefined });
  assert.match(bg.detail, /1 background shell started since this message keeps running after the rewind/);
  assert.match(bg.detail, /1 background task started before this message keeps running, and its result goes to the rewound conversation\./);
  assert.deepEqual(bg.buttons, [REWIND_KEEP, REWIND_CONVERSATION, REWIND_STOP_FIRST]);
  assert.equal(bg.stopThen, REWIND_CONVERSATION);
});

test('SA-421: with no background tasks the confirm says nothing of them and offers no Stop Them and Rewind', () => {
  for (const dry of [{ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }, { canRewind: true, filesChanged: ['/w/a'], insertions: 1, deletions: 0 }]) {
    for (const ask of [rewindConfirm('p', dry, '/w'), rewindConfirm('p', dry, '/w', NO_TASKS), rewindConfirm('p', dry, '/w', NO_TASKS, { start: 's' })]) {
      assert.doesNotMatch(ask.detail, /background/);
      assert.ok(!ask.buttons.includes(REWIND_STOP_FIRST));
      assert.equal(ask.stopThen, undefined);
    }
  }
});

test('SA-421: tasks started before the prompt keep running and report to the rewound conversation; nothing is stopped', () => {
  const one = rewindConfirm('p', { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }, '/w', { cutAgents: 0, cutShells: 0, kept: 1 });
  assert.match(one.detail, /\n\n1 background task started before this prompt keeps running, and its result goes to the rewound conversation\.$/);
  assert.deepEqual(one.buttons, [REWIND_KEEP, REWIND_CONVERSATION]);
  assert.equal(one.stopThen, undefined);
  const two = rewindConfirm('p', { canRewind: true, filesChanged: ['/w/a'], insertions: 1, deletions: 0 }, '/w', { cutAgents: 0, cutShells: 0, kept: 2 });
  assert.match(two.detail, /2 background tasks started before this prompt keep running, and their results go to the rewound conversation\./);
  // With code to put back, the files they change later are not.
  assert.match(two.detail, /Files a background task changes after the rewind are not put back\.$/);
  assert.deepEqual(two.buttons, [REWIND_KEEP, REWIND_BOTH, REWIND_CONVERSATION, REWIND_CODE]);
});

test('SA-421: tasks from the cut turns: Claude Code stops the agents, Stop Them and Rewind is offered for the shells', () => {
  // Agents only: Claude Code stops them, so there is nothing for the button to stop.
  const agents = rewindConfirm('p', { canRewind: true, filesChanged: ['/w/a'], insertions: 1, deletions: 0 }, '/w', { cutAgents: 2, cutShells: 0, kept: 0 });
  assert.match(agents.detail, /Claude Code stops the 2 background agents started since this prompt when the conversation goes back\. Code Only leaves them running\./);
  assert.deepEqual(agents.buttons, [REWIND_KEEP, REWIND_BOTH, REWIND_CONVERSATION, REWIND_CODE]);
  // Shells: they keep running, so the button is offered last, rewinding as the first button does.
  const shells = rewindConfirm('p', { canRewind: true, filesChanged: ['/w/a'], insertions: 1, deletions: 0 }, '/w', { cutAgents: 1, cutShells: 2, kept: 1 });
  assert.deepEqual(shells.buttons, [REWIND_KEEP, REWIND_BOTH, REWIND_CONVERSATION, REWIND_CODE, REWIND_STOP_FIRST]);
  assert.equal(shells.stopThen, REWIND_BOTH);
  assert.match(shells.detail, /Claude Code stops the 1 background agent started since this prompt when the conversation goes back\. Code Only leaves it running\./);
  assert.match(shells.detail, /2 background shells started since this prompt keep running after the rewind, and report to a Claude that no longer knows about them\. Stop Them and Rewind stops them first, then rewinds the conversation and code\./);
  assert.match(shells.detail, /1 background task started before this prompt keeps running/);
  // No code to put back: the button rewinds the conversation, and Code Only is not mentioned.
  const conv = rewindConfirm('p', { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }, '/w', { cutAgents: 1, cutShells: 1, kept: 0 });
  assert.deepEqual(conv.buttons, [REWIND_KEEP, REWIND_CONVERSATION, REWIND_STOP_FIRST]);
  assert.equal(conv.stopThen, REWIND_CONVERSATION);
  assert.match(conv.detail, /1 background shell started since this prompt keeps running after the rewind, and reports to a Claude that no longer knows about it\. Stop Them and Rewind stops it first, then rewinds the conversation\./);
  assert.doesNotMatch(conv.detail, /Code Only|not put back/);
});

test('SA-421: what the chat says when Stop Them and Rewind stopped the shells but the rewind could not go', () => {
  assert.equal(
    stopFirstRefusal(2, 'Wait for Claude to finish, or press Stop'),
    'Stopped 2 background shells, but the rewind could not go: Wait for Claude to finish, or press Stop. The conversation and files are as they were.',
  );
  assert.equal(stopFirstRefusal(0, 'commands queued.'), 'The rewind could not go: commands queued. The conversation and files are as they were.');
});

test('SA-421: waitForRewind waits out a turn Claude Code starts by itself, and gives up at its cap', async (t) => {
  const { chat } = makeChat();
  // Nothing refuses: it resolves at once, with no turn to watch for.
  assert.equal(await chat.waitForRewind(0, 1000, 5), undefined);
  // The clock and the timers are fake (SA-413): on real ones a loaded machine could read the clock past the wait's
  // limits before the turn's timers had run, so the wait gave up early and the turn ended during the next one.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const settle = async (p) => {
    let out;
    p.then((v) => (out = { v }));
    while (!out) {
      t.mock.timers.tick(5);
      await tick();
    }
    return out.v;
  };
  // A turn starts a little after the stops and ends a little later.
  let refusal;
  chat.rewindRefusal = () => refusal;
  setTimeout(() => (refusal = REWIND_BUSY_REASON), 20);
  setTimeout(() => (refusal = undefined), 80);
  const started = Date.now();
  assert.equal(await settle(chat.waitForRewind(200, 2000, 5)), undefined);
  const waited = Date.now() - started;
  assert.ok(waited >= 80 && waited < 200, `it waited for the turn to end, and no longer (${waited} ms)`);
  // A turn that does not end: the refusal still standing at the cap.
  refusal = REWIND_BUSY_REASON;
  const capped = Date.now();
  assert.equal(await settle(chat.waitForRewind(0, 60, 5)), REWIND_BUSY_REASON);
  assert.ok(Date.now() - capped >= 60, 'it gave up at the cap');
});

/** A rewind_conversation reply as rewindConversationReply gives it. */
const refused = (reason, error) => ({ rewound: false, removedUserMessageUuids: [], reason, error });
const rewound = { rewound: true, prefillText: 'Watch the notes.', removedUserMessageUuids: [PROMPT] };
/** rewindConversationAfterStops with fakes: the replies in turn, the wait's answer, and what each was called. */
async function afterStops(opts) {
  const { replies, waits = [undefined], gone = false } = opts;
  const calls = { rewind: 0, wait: 0, retry: [] };
  const out = await rewindConversationAfterStops({
    // Undefined when given so: a rewind with no Stop Them first.
    stopped: 'stopped' in opts ? opts.stopped : 2,
    rewind: async () => replies[calls.rewind++],
    wait: async () => waits[calls.wait++],
    gone: () => gone,
    onRetry: (reason) => calls.retry.push(reason),
  });
  return { out, calls };
}

test('SA-439: after the stops, a commands_queued refusal is tried again once the turn ends, and goes', async () => {
  const { out, calls } = await afterStops({ replies: [refused('commands_queued', 'commands queued'), rewound] });
  assert.deepEqual(out, { conversation: rewound });
  assert.deepEqual(calls, { rewind: 2, wait: 1, retry: ['commands_queued'] });
  // turn_running is tried again the same way.
  const running = await afterStops({ replies: [refused('turn_running', 'turn running'), rewound] });
  assert.deepEqual(running.out, { conversation: rewound });
  assert.deepEqual(running.calls.retry, ['turn_running']);
});

test('SA-439: refused again after the wait: the reason is in the chat and nothing is rewound', async () => {
  const { out, calls } = await afterStops({ replies: [refused('commands_queued', 'commands queued'), refused('commands_queued', 'commands queued')] });
  assert.equal(out.conversation, undefined);
  assert.equal(out.notice, 'Stopped 2 background shells, but the rewind could not go: commands queued. The conversation and files are as they were.');
  assert.equal(calls.rewind, 2, 'tried again only once');
});

test('SA-439: a wait that gives up, or a tab closed during it, sends no second rewind', async () => {
  const capped = await afterStops({ replies: [refused('commands_queued', 'commands queued')], waits: [REWIND_BUSY_REASON] });
  assert.equal(capped.out.notice, 'Stopped 2 background shells, but the rewind could not go: Wait for Claude to finish, or press Stop. The conversation and files are as they were.');
  assert.equal(capped.calls.rewind, 1);
  const closed = await afterStops({ replies: [refused('commands_queued', 'commands queued')], gone: true });
  assert.deepEqual(closed.out, {});
  assert.equal(closed.calls.rewind, 1);
});

test('SA-439: no retry for another refusal, or for a rewind with no stops before it', async () => {
  const stale = await afterStops({ replies: [refused('stale_target', 'stale target')] });
  assert.equal(stale.out.notice, 'Stopped 2 background shells, but the rewind could not go: stale target. The conversation and files are as they were.');
  assert.deepEqual([stale.calls.rewind, stale.calls.wait], [1, 0]);
  const plain = await afterStops({ stopped: undefined, replies: [refused('commands_queued', 'commands queued')] });
  assert.equal(plain.out.notice, 'Could not rewind: commands queued.');
  assert.deepEqual([plain.calls.rewind, plain.calls.wait], [1, 0]);
  const ok = await afterStops({ stopped: undefined, replies: [rewound] });
  assert.deepEqual(ok.out, { conversation: rewound });
});

test('SA-439: the retry through the chat: refused while Claude Code has a turn queued, sent again once that turn ends', async () => {
  const { chat, spawns } = makeChat();
  await chat.readyForRewind();
  const child = spawns[0].child;
  const step = rewindConversationAfterStops({
    stopped: 2,
    rewind: () => chat.rewindConversation(PROMPT, LATEST),
    wait: () => chat.waitForRewind(2000, 5000, 5),
    onRetry: () => {},
  });
  await tick();
  const [first] = child.requests('rewind_conversation');
  child.say(success(first.request_id, { rewound: false, prefillText: null, error: 'commands queued', reason: 'commands_queued' }));
  await tick();
  // The queued turn starts and ends; only then is the rewind sent again.
  child.say({ type: 'system', subtype: 'init', session_id: SESSION, model: 'claude-haiku', permissionMode: 'default' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(child.requests('rewind_conversation').length, 1, 'not sent again while the turn runs');
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 10 });
  for (let i = 0; i < 200 && child.requests('rewind_conversation').length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  const [, second] = child.requests('rewind_conversation');
  assert.ok(second, 'sent again after the turn');
  assert.equal(second.request.target_message_uuid, PROMPT);
  child.say(success(second.request_id, { rewound: true, prefillText: 'Watch the notes.', removedUserMessageUuids: [PROMPT] }));
  const out = await step;
  assert.equal(out.conversation?.rewound, true);
  assert.equal(out.conversation?.prefillText, 'Watch the notes.');
});

test('what the chat says after a rewind', () => {
  assert.equal(rewindDoneNotice(undefined).tone, 'info');
  assert.match(rewindDoneNotice({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }).text, /restored the files/);
  const failed = rewindDoneNotice({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: 'Disk full' });
  assert.equal(failed.tone, 'error');
  assert.match(failed.text, /files were not restored: Disk full\./);
});

test('SA-330: what the chat says after Code Only, and after a rewind that put images back', () => {
  assert.deepEqual(rewindCodeNotice({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }, 2), {
    text: 'Files restored to before this prompt (2 files).',
    tone: 'info',
  });
  assert.equal(rewindCodeNotice({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }, 1).text, 'Files restored to before this prompt (1 file).');
  assert.equal(rewindCodeNotice({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }, 2, true).text, 'Files restored to before the turn this message was sent into (2 files).');
  const failed = rewindCodeNotice({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: 'Disk full' }, 1);
  assert.equal(failed.tone, 'error');
  assert.equal(failed.text, 'The files were not restored: Disk full.');
  assert.match(rewindDoneNotice(undefined, 2).text, /Its text and images are back in the message box\.$/);
  assert.match(rewindDoneNotice(undefined).text, /Its text is back in the message box\.$/);
  assert.match(rewindDoneNotice(undefined, 1, 1).text, /1 image could not be put back\.$/);
  assert.match(rewindDoneNotice({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }, 0, 2).text, /2 images could not be put back\.$/);
});

test('SA-330: /rewind typed in the box is caught, with or without words after it; other messages are not', () => {
  for (const t of ['/rewind', '  /REWIND  ', '/rewind to before the refactor', '/rewind\nmore']) {
    assert.equal(isRewindCommand(t), true, t);
  }
  for (const t of ['/rewinds', 'rewind', 'please /rewind', '/rewind-files', '/clear']) {
    assert.equal(isRewindCommand(t), false, t);
  }
  assert.equal(isClearCommand('/rewind'), false);
});

test("SA-330: a rewound prompt's images come back from the log, as the message box takes them", async () => {
  const file = path.join(__dirname, 'fixtures', 'claude-code', 'image-prompt.jsonl');
  const users = parseTranscript(fs.readFileSync(file, 'utf8')).filter((e) => e.role === 'user');
  const two = users[1].images;
  assert.equal(two.length, 2);
  const byId = new Map(users.flatMap((u) => u.images ?? []).map((im) => [`${im.line}.${im.block}`, im]));
  const ids = two.map((im) => `${im.line}.${im.block}`);
  const back = await rewoundImages(file, byId, ids);
  assert.equal(back.missing, 0);
  assert.equal(back.images.length, 2);
  for (const im of back.images) {
    assert.equal(im.mediaType, 'image/png');
    assert.ok(Buffer.from(im.data, 'base64').subarray(1, 4).toString('latin1') === 'PNG', 'not the logged PNG');
  }
  // An id the tab did not draw, a repeat and a non-string are not images; the unknown one counts as missing.
  const odd = await rewoundImages(file, byId, [ids[0], ids[0], 'nope.0', 7]);
  assert.deepEqual([odd.images.length, odd.missing], [1, 1]);
  // A log that is gone gives none back, and says so.
  const gone = await rewoundImages(path.join(__dirname, 'fixtures', 'no-such-log.jsonl'), byId, ids);
  assert.deepEqual([gone.images.length, gone.missing], [0, 2]);
  // Nothing asked for: nothing back.
  assert.deepEqual(await rewoundImages(file, byId, undefined), { images: [], missing: 0 });
});

test("SA-408: a prompt taken in mid-turn with images gets them back after a rewind, read from its attachment's line", async () => {
  const file = path.join(__dirname, 'fixtures', 'claude-code', 'send-now-image.jsonl');
  const entries = parseTranscript(fs.readFileSync(file, 'utf8'));
  const queued = entries.find((e) => e.queued && e.images?.length);
  assert.ok(queued, 'the fixture has a queued prompt with images');
  assert.equal(queued.midTurn, true);
  assert.equal(typeof queued.uuid, 'string');
  const byId = new Map(entries.flatMap((u) => u.images ?? []).map((im) => [`${im.line}.${im.block}`, im]));
  const back = await rewoundImages(file, byId, queued.images.map((im) => `${im.line}.${im.block}`));
  assert.equal(back.missing, 0);
  assert.equal(back.images.length, queued.images.length);
});

test('the transcript gives each typed prompt its log uuid, and a prompt sent mid-turn its source_uuid (SA-408)', () => {
  const read = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', name), 'utf8');
  const rewound = parseTranscript(read('rewound-in-place.jsonl')).filter((e) => e.role === 'user');
  assert.ok(rewound.length >= 2);
  assert.ok(rewound.every((e) => /^7e000001-/.test(e.uuid)), JSON.stringify(rewound.map((e) => e.uuid)));
  assert.ok(rewound.every((e) => e.midTurn === undefined));
  const queued = parseTranscript(read('queued-prompt.jsonl')).filter((e) => e.role === 'user');
  // Changed on purpose from SA-332's "no uuid": a prompt taken in mid-turn is a rewind target too.
  assert.ok(queued.some((e) => e.queued && e.uuid === 'c67799aa-6531-4e1e-8135-8257ee3e0b05' && e.midTurn === true), 'a prompt sent mid-turn has its source_uuid');
  assert.ok(queued.some((e) => !e.queued && typeof e.uuid === 'string' && e.midTurn === undefined));
  // Assistant entries never carry one.
  assert.ok(parseTranscript(read('rewound-in-place.jsonl')).filter((e) => e.role !== 'user').every((e) => e.uuid === undefined));
});

// SA-332: Claude Code 2.1.340 refuses a rewind whose last_seen_user_message_uuid is not the latest prompt it knows,
// and a slash command or a prompt taken in mid-turn counts as one (docs/dev/rewind-and-checkpoints.md section 7).
const readFixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', name), 'utf8');
const lastSeen = (entries) => entries.filter((e) => e.seen).pop()?.seen;

test('SA-332: a typed prompt is seen as its uuid, and a slash command as its <command-name> record', () => {
  const users = parseTranscript(readFixture('rewind-latest-command.jsonl')).filter((e) => e.role === 'user');
  assert.deepEqual(
    users.map((e) => [e.parts[0].text, e.uuid, e.seen]),
    [
      ['Remember the word apple. Reply ok.', '5a332000-0000-4000-8000-000000000001', '5a332000-0000-4000-8000-000000000001'],
      ['Remember the word banana. Reply ok.', '5a332000-0000-4000-8000-000000000003', '5a332000-0000-4000-8000-000000000003'],
      // A prompt command, then a local one: neither gets a Rewind button, and the meta records around them count for nothing.
      ['/say', undefined, '5a332000-0000-4000-8000-000000000005'],
      ['/context', undefined, '5a332000-0000-4000-8000-000000000009'],
    ],
  );
  assert.equal(lastSeen(users), '5a332000-0000-4000-8000-000000000009');
});

test("SA-332, SA-408: a prompt taken in mid-turn is seen and rewound to as its queued_command's source_uuid", () => {
  const entries = parseTranscript(readFixture('rewind-latest-queued.jsonl'));
  const queued = entries.find((e) => e.queued);
  assert.equal(queued.parts[0].text, 'Also remember the word cherry.');
  // SA-332 gave it no uuid; SA-408 gives it a Rewind button, marked mid-turn.
  assert.equal(queued.uuid, '5a332100-0000-4000-8000-0000000000cc');
  assert.equal(queued.midTurn, true);
  assert.equal(queued.seen, '5a332100-0000-4000-8000-0000000000cc');
  assert.equal(lastSeen(entries), '5a332100-0000-4000-8000-0000000000cc');
  // The older fixture, from 2.1.292: the same rule.
  const old = parseTranscript(readFixture('queued-prompt.jsonl'));
  assert.equal(old.find((e) => e.queued).seen, 'c67799aa-6531-4e1e-8135-8257ee3e0b05');
  assert.equal(lastSeen(old), '0effb273-7a47-4ebb-90e1-6cc7d5ff952c');
});

test('SA-332: a queued prompt repeated by a user record that starts its own turn gets that record as uuid and seen', () => {
  const users = parseTranscript(readFixture('queued-then-own-turn.jsonl')).filter((e) => e.role === 'user');
  // Shown once, where it was queued, as before.
  assert.equal(users.length, 2);
  const again = users[1];
  assert.equal(again.queued, true);
  assert.equal(again.uuid, '5a332200-0000-4000-8000-000000000006');
  assert.equal(again.seen, '5a332200-0000-4000-8000-000000000006');
  // It starts a turn, with a checkpoint of its own: a full Rewind, not a mid-turn one (SA-408).
  assert.equal(again.midTurn, undefined);
  assert.equal(again.turnPrompt, undefined);
  assert.ok(again.turn, 'it still has the turn it started');
  // Before its own record is written it is a mid-turn message of the first prompt's turn.
  const log = readFixture('queued-then-own-turn.jsonl').trimEnd().split('\n');
  const own = log.findIndex((l) => l.includes('"uuid":"5a332200-0000-4000-8000-000000000006"'));
  const early = parseTranscript(log.slice(0, own).join('\n') + '\n').filter((e) => e.role === 'user');
  assert.equal(early[1].midTurn, true);
  assert.equal(early[1].turnPrompt, early[0].uuid);
});

test('SA-332: hand-backs, peer messages and a subagent log carry no seen id', () => {
  for (const name of fs.readdirSync(path.join(__dirname, 'fixtures', 'claude-code')).filter((n) => n.endsWith('.jsonl'))) {
    const entries = parseTranscript(readFixture(name));
    for (const e of entries) {
      if (e.role !== 'user') assert.equal(e.seen, undefined, `${name}: a ${e.role} entry has seen`);
      if (e.uuid) assert.equal(e.seen, e.uuid, `${name}: a prompt with a Rewind button is seen as its uuid`);
    }
    const sub = parseTranscript(readFixture(name), { sidechain: true });
    assert.ok(sub.every((e) => e.seen === undefined), `${name}: a subagent log entry has seen`);
  }
});
