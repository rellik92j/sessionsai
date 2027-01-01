// "Chat here": the stream-json events of a resumed Claude Code session, the automatic deny, and the process lifecycle.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { emitCut, halves, insideCharacter } = require('./helpers/splitOutput');
const {
  chatArgs,
  ClaudeChat,
  allowLine,
  ASK_SKIP_MESSAGE,
  askQuestions,
  DENY_MESSAGE,
  denyNoteMessage,
  MAX_ANSWER_CHARS,
  MAX_DENY_NOTE_CHARS,
  PLAN_DENY_NOTE_PREFIX,
  USER_DENY_NOTE_PREFIX,
  questionAnswers,
  denyLine,
  ENDED_DENY_MESSAGE,
  LiveChat,
  ONE_SHOT_ARGS,
  ONE_SHOT_DENY_MESSAGE,
  PLAN_DENY_MESSAGE,
  RESTART_DENY_MESSAGE,
  isPlanApproveMode,
  planApproveModes,
  planModeGrants,
  pickerMode,
  cliModeName,
  argPermissionMode,
  DEFAULT_PERMISSION_MODE,
  FOLLOW_CLAUDE_CODE,
  modeFallbackNotice,
  settingsFallbackNotice,
  startingPermissionMode,
  userSetValue,
  remoteCommand,
  isClearCommand,
  remoteControlLine,
  requestUsage,
  resetHookEventsSupport,
  runOneShot,
  chatEnv,
  FILE_CHECKPOINT_ENV,
  localRuleGrants,
  LOCAL_SETTINGS_FILE,
  sessionGrants,
  STOP_DENY_MESSAGE,
  USER_DENY_MESSAGE,
  resolveClaudeExecutable,
  resultError,
  turnCost,
  unsafeClaudeSessionId,
  userLine,
} = require('../out/claudeChat');
const { renderLive, chatStateMessage, permissionDetail, shortModelName } = require('../out/chatView');

const fixture = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'turn.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));

test('the chat process is resumed in stream-json mode with an explicit permission mode and stdio prompts', () => {
  const args = chatArgs('sess-0001', 'acceptEdits');
  assert.deepEqual(args.slice(0, 3), ['-p', '--resume', 'sess-0001']);
  for (const flag of ['--include-partial-messages', '--verbose', '--replay-user-messages']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.ok(!args.includes('--permission-prompts'), 'never --permission-prompts none: it poisons the session');
  // "Ask me" and decline-prompts both run Claude Code in its default mode; only the chat's answer differs.
  for (const mode of ['ask', 'deny']) {
    const a = chatArgs('sess-0001', mode);
    assert.equal(a[a.indexOf('--permission-mode') + 1], 'default', mode);
  }
  assert.deepEqual(JSON.parse(userLine('Say "ok"\nplease')), {
    type: 'user',
    message: { role: 'user', content: 'Say "ok"\nplease' },
    parent_tool_use_id: null,
    session_id: '',
  });
});

test('a new session starts with the same flags as Chat here, minus --resume (doc section 15)', () => {
  for (const mode of ['ask', 'acceptEdits', 'plan', 'auto', 'deny']) {
    const resumed = chatArgs('sess-0001', mode);
    const fresh = chatArgs(undefined, mode);
    assert.ok(!fresh.includes('--resume'), mode);
    assert.deepEqual(fresh, resumed.filter((a, i) => a !== '--resume' && resumed[i - 1] !== '--resume'), mode);
    // The permission mode applies from the first turn.
    assert.equal(fresh[fresh.indexOf('--permission-mode') + 1], resumed[resumed.indexOf('--permission-mode') + 1], mode);
  }
});

test('an agent is passed as --agent to a new session only: a resumed one keeps the agent it started as', () => {
  const fresh = chatArgs(undefined, 'ask', 'opus', 'planner');
  assert.equal(fresh[fresh.indexOf('--agent') + 1], 'planner');
  assert.ok(!chatArgs('sess-0001', 'ask', 'opus', 'planner').includes('--agent'));
  assert.ok(!chatArgs(undefined, 'ask').includes('--agent'));
});

test('a name is passed as --name to a new session only (a continued one); a plain new session and a resumed one get none', () => {
  // A session continued in Chat here: the args its first process starts with, pinned whole.
  assert.deepEqual(chatArgs(undefined, 'ask', undefined, 'planner', true, undefined, 'Continued: Plan the release'), [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--replay-user-messages',
    '--include-hook-events',
    '--permission-prompt-tool',
    'stdio',
    '--permission-mode',
    'default',
    '--agent',
    'planner',
    '--name',
    'Continued: Plan the release',
  ]);
  // New Session, Chat Here: the same with no --agent and no --name.
  assert.deepEqual(chatArgs(undefined, 'ask'), chatArgs(undefined, 'ask', undefined, 'planner', true, undefined, 'Continued: Plan the release').slice(0, -4));
  // A later process resumes the session, which keeps the name it was logged with.
  assert.ok(!chatArgs('sess-0001', 'ask', undefined, undefined, true, undefined, 'Continued: Plan the release').includes('--name'));
});

test('a prompt logged before its replay leaves the pending part at that log read, and its replay then names no other bubble', () => {
  const live = new LiveChat();
  const rec = (uuid, content, at, extra = {}) => JSON.stringify({ type: 'user', message: { role: 'user', content }, uuid, timestamp: new Date(at).toISOString(), ...extra });
  const old = Date.now() - 60_000;
  live.addUser('ok', false);
  live.addUser('next one', true);
  const now = Date.now();
  // An older prompt with the same text, a tool result and a meta record are never this bubble's.
  const log = [
    rec('u-old', 'ok', old),
    rec('u-tool', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }], now + 10),
    rec('u-meta', 'ok', now + 20, { isMeta: true }),
    'not json "timestamp":"x" "user"',
  ].join('\n');
  assert.equal(live.forget(log), false, 'nothing of this turn is logged yet');
  assert.equal(live.pieces.filter((p) => p.kind === 'user').length, 2);
  // Its own record, logged as the turn starts: the bubble goes at once, before the replay.
  assert.equal(live.forget(log + '\n' + rec('u-new', 'ok', now + 30) + '\n'), true);
  assert.deepEqual(live.pieces.filter((p) => p.kind === 'user').map((p) => p.text), ['next one']);
  // The replay that follows does not hand its uuid to the queued bubble.
  live.apply({ type: 'user', message: { role: 'user', content: 'ok' }, uuid: 'u-new', isReplay: true });
  assert.equal(live.pieces.find((p) => p.kind === 'user').uuid, undefined);
  // The queued one, once sent, is matched by its own record; a text with images matches its text blocks.
  live.markSent();
  live.addUser('look', false, [IMAGE]);
  const later = Date.now() + 40;
  assert.equal(live.forget([rec('u-next', 'next one', later), rec('u-img', [{ type: 'text', text: 'look' }, { type: 'image', source: {} }], later + 1)].join('\n')), true);
  assert.deepEqual(live.pieces.filter((p) => p.kind === 'user'), []);
});

test('a prompt whose replay names a uuid the log does not have still leaves the pending part, turn after turn (SA-195)', () => {
  const live = new LiveChat();
  const notes = [];
  live.log = (line) => notes.push(line);
  // A new session's log as Claude Code 2.1.333 writes it: real record shapes, cut down; synthetic text and ids.
  const sessionId = 'c195c195-0000-4000-8000-000000000001';
  const lines = [JSON.stringify({ type: 'session-owner', sessionId }), JSON.stringify({ type: 'derived-from', sessionId })];
  let parent = null;
  const at = () => new Date().toISOString();
  const record = (r) => {
    const uuid = `rec-${lines.length}`;
    lines.push(JSON.stringify({ parentUuid: parent, isSidechain: false, ...r, uuid, timestamp: at(), cwd: 'C:\\work', sessionId, version: '2.1.333' }));
    parent = uuid;
    return uuid;
  };
  const log = () => lines.join('\n') + '\n';
  const pendingPrompts = () => live.pieces.filter((p) => p.kind === 'user').map((p) => p.text);
  const turn = (n, text, tools) => {
    live.addUser(text, false);
    lines.push(JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: at(), sessionId, content: text }));
    lines.push(JSON.stringify({ type: 'queue-operation', operation: 'dequeue', timestamp: at(), sessionId }));
    record({ promptId: `prompt-${n}`, type: 'user', message: { role: 'user', content: text }, permissionMode: 'auto', promptSource: 'sdk', userType: 'external', entrypoint: 'sdk-cli' });
    live.apply({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-stand-in', permissionMode: 'auto' });
    // The replay names a uuid the log's record does not carry.
    live.apply({ type: 'user', message: { role: 'user', content: text }, session_id: sessionId, parent_tool_use_id: null, uuid: `replay-${n}`, timestamp: at(), isReplay: true });
    for (let i = 0; i < tools; i++) {
      const message = { id: `msg-${n}-${i}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu-${n}-${i}`, name: 'Bash', input: { command: `echo ${i}` } }] };
      const a = record({ type: 'assistant', message, requestId: `req-${n}-${i}` });
      live.apply({ type: 'assistant', message, session_id: sessionId, parent_tool_use_id: null, uuid: a });
      const content = [{ type: 'tool_result', tool_use_id: `toolu-${n}-${i}`, content: `${i}` }];
      const r = record({ type: 'user', message: { role: 'user', content }, sourceToolAssistantUUID: a });
      live.apply({ type: 'user', message: { role: 'user', content }, session_id: sessionId, parent_tool_use_id: null, uuid: r });
      // The log is read mid-turn too (the watcher), after the replay.
      live.forget(log());
    }
    const message = { id: `msg-${n}`, role: 'assistant', content: [{ type: 'text', text: `Reply ${n}.` }] };
    const a = record({ type: 'assistant', message, requestId: `req-${n}` });
    live.apply({ type: 'assistant', message, session_id: sessionId, parent_tool_use_id: null, uuid: a });
    lines.push(JSON.stringify({ type: 'last-prompt', lastPrompt: text, leafUuid: a, sessionId }));
    live.apply({ type: 'result', subtype: 'success', is_error: false, result: `Reply ${n}.`, duration_ms: 5, session_id: sessionId });
    live.forget(log());
  };
  turn(1, 'Set up a project from the intake notes.', 0);
  assert.deepEqual(pendingPrompts(), [], 'the first prompt is logged, and still pending');
  turn(2, 'Wait for my instructions.', 0);
  assert.deepEqual(pendingPrompts(), [], 'the second prompt is logged, and still pending');
  turn(3, 'Now read the notes and make the folders.', 6);
  assert.deepEqual(pendingPrompts(), [], 'a prompt is logged, and still pending, after a turn of six tool calls');
  assert.deepEqual(live.pieces, [], 'something of the turns is still pending');
  assert.equal(notes.length, 3, notes.join('\n'));
  assert.match(notes[0], /replay named replay-1, which the log does not have; its record there is rec-\d+/);
  // A late event naming a replay's uuid lands on no other bubble.
  live.addUser('One more.', false);
  live.apply({ type: 'user', message: { role: 'user', content: 'Wait for my instructions.' }, uuid: 'replay-2', isReplay: true });
  assert.equal(live.pieces.find((p) => p.kind === 'user').uuid, undefined);
});

test('a prompt replayed under its log uuid is not matched by text again, and a stale read changes nothing', () => {
  const live = new LiveChat();
  const notes = [];
  live.log = (line) => notes.push(line);
  const rec = (uuid, content) => JSON.stringify({ type: 'user', message: { role: 'user', content }, uuid, timestamp: new Date().toISOString() });
  live.addUser('same words', false);
  live.apply({ type: 'user', message: { role: 'user', content: 'same words' }, uuid: 'u-1', isReplay: true });
  // A read begun before the record was written: neither its uuid nor its text is there yet, so the bubble stays.
  assert.equal(live.forget(''), false);
  assert.equal(live.pieces[0].uuid, 'u-1');
  assert.equal(live.forget(rec('u-1', 'same words') + '\n'), true);
  // The same words sent again: the first record is the first bubble's, so the second waits for its own.
  live.addUser('same words', false);
  live.apply({ type: 'user', message: { role: 'user', content: 'same words' }, uuid: 'u-2', isReplay: true });
  assert.equal(live.forget(rec('u-1', 'same words') + '\n'), false);
  assert.equal(live.pieces[0].uuid, 'u-2');
  assert.deepEqual(notes, []);
});

test('a prompt that starts with a skill leaves the pending part by the text its replay echoed (SA-195)', () => {
  const live = new LiveChat();
  const notes = [];
  live.log = (line) => notes.push(line);
  // Claude Code 2.1.333 logs, and replays, a message that starts with a skill as the command's tags, not as typed, and
  // logs the skill's text after it as a meta record: real record shapes, synthetic text and ids.
  const sessionId = 'c195c195-0000-4000-8000-000000000002';
  const rec = (uuid, r) => JSON.stringify({ parentUuid: null, isSidechain: false, ...r, uuid, timestamp: new Date().toISOString(), sessionId, version: '2.1.333' });
  const typed = '/intake-scaffold Make the folders.\nThen wait for me.';
  const echoed = '<command-message>intake-scaffold</command-message>\n<command-name>/intake-scaffold</command-name>\n<command-args>Make the folders.\nThen wait for me.</command-args>';
  live.addUser(typed, false);
  const log = [
    rec('rec-1', { promptId: 'prompt-1', type: 'user', message: { role: 'user', content: echoed }, permissionMode: 'default', promptSource: 'sdk' }),
    rec('rec-2', { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: C:\\work\\.claude\\skills\\intake-scaffold\n\nMake folders.' }] }, isMeta: true, sourceToolUseID: 'toolu-0' }),
  ].join('\n');
  // Read before the replay, on a chat of its own: the record's tags say which message it is, so it does not show twice
  // until the replay (SA-533). The replay then names nothing else.
  const early = new LiveChat();
  early.addUser(typed, false);
  early.addUser(typed, true);
  assert.equal(early.forget(log + '\n'), true);
  assert.deepEqual(early.pieces.map((p) => p.queued), [true], 'the queued one stays');
  early.apply({ type: 'user', message: { role: 'user', content: echoed }, session_id: sessionId, parent_tool_use_id: null, uuid: 'rec-1', timestamp: new Date().toISOString(), isReplay: true });
  assert.equal(early.pieces[0].uuid, undefined);
  // The replay echoes the record's text, and names a uuid the log does not have.
  live.apply({ type: 'user', message: { role: 'user', content: echoed }, session_id: sessionId, parent_tool_use_id: null, uuid: 'replay-1', timestamp: new Date().toISOString(), isReplay: true });
  const message = { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: 'Folders made.' }] };
  live.apply({ type: 'assistant', message, session_id: sessionId, parent_tool_use_id: null, uuid: 'rec-3' });
  live.apply({ type: 'result', subtype: 'success', is_error: false, result: 'Folders made.', duration_ms: 5, session_id: sessionId });
  live.forget(log + '\n' + rec('rec-3', { type: 'assistant', message }) + '\n');
  assert.deepEqual(live.pieces, [], 'the skill prompt is logged, and still pending');
  assert.equal(notes.length, 1, notes.join('\n'));
  assert.match(notes[0], /replay named replay-1, which the log does not have; its record there is rec-1/);
});

test('a read that came before a prompt was logged writes no line about its replay, even when it matched by text (SA-195)', () => {
  const live = new LiveChat();
  const notes = [];
  live.log = (line) => notes.push(line);
  const rec = (uuid, content) => JSON.stringify({ type: 'user', message: { role: 'user', content }, uuid, timestamp: new Date().toISOString() });
  // A record with these words that no bubble took (sent from elsewhere) comes before this prompt's own.
  const earlier = rec('u-0', 'go on');
  live.addUser('go on', false);
  live.apply({ type: 'user', message: { role: 'user', content: 'go on' }, uuid: 'u-1', isReplay: true });
  // The read came before u-1 was written: the bubble is matched to u-0 and goes, a little early.
  assert.equal(live.forget(earlier + '\n'), true);
  assert.deepEqual(live.pieces, []);
  // The replay's uuid turns up in the next read: it was no mismatch, so nothing is said.
  live.forget(earlier + '\n' + rec('u-1', 'go on') + '\n');
  live.apply({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
  live.forget(earlier + '\n' + rec('u-1', 'go on') + '\n');
  assert.deepEqual(notes, []);
});

test('nothing a replay left on the chat outlives its bubble when the turn is interrupted (SA-200)', () => {
  const live = new LiveChat();
  const notes = [];
  live.log = (line) => notes.push(line);
  // Real record shapes, cut down; synthetic text and ids.
  const sessionId = 'c200c200-0000-4000-8000-000000000001';
  const lines = [];
  const record = (uuid, r) => lines.push(JSON.stringify({ parentUuid: null, isSidechain: false, ...r, uuid, timestamp: new Date().toISOString(), sessionId, version: '2.1.333' }));
  const log = () => lines.join('\n') + '\n';
  const replay = (text, uuid) => live.apply({ type: 'user', message: { role: 'user', content: text }, session_id: sessionId, parent_tool_use_id: null, uuid, timestamp: new Date().toISOString(), isReplay: true });
  const stopped = (n) => {
    const message = { id: `msg-${n}`, role: 'assistant', content: [{ type: 'text', text: '1\n2\n3' }], stop_reason: null };
    record(`asst-${n}`, { type: 'assistant', message });
    live.apply({ type: 'assistant', message, session_id: sessionId, parent_tool_use_id: null, uuid: `asst-${n}` });
    const content = [{ type: 'text', text: '[Request interrupted by user]' }];
    record(`int-${n}`, { type: 'user', message: { role: 'user', content } });
    live.apply({ type: 'user', message: { role: 'user', content }, session_id: sessionId, parent_tool_use_id: null, uuid: `int-${n}` });
    live.interrupting = true;
    const end = live.apply({ type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: null, terminal_reason: 'aborted_streaming', session_id: sessionId }).turnEnd;
    assert.equal(end.interrupted, true);
  };
  const records = () => Object.entries(live).filter(([, v]) => v instanceof Map && v.size).map(([k, v]) => `${k}: ${[...v.keys()]}`);

  // Turn 1: the replay names a uuid the log does not have, and the turn is stopped mid-reply.
  live.addUser('Count to 100.', false);
  record('rec-1', { type: 'user', message: { role: 'user', content: 'Count to 100.' }, promptSource: 'sdk' });
  replay('Count to 100.', 'replay-1');
  stopped(1);
  live.forget(log());
  assert.deepEqual(live.pieces, [], 'the stopped prompt is still pending');
  // Its replay came before the turn ended, so the first read after the stop is late enough to say so.
  assert.equal(notes.length, 1, notes.join('\n'));
  assert.match(notes[0], /replay named replay-1, which the log does not have; its record there is rec-1/);
  assert.deepEqual(records(), []);

  // Turn 2: the replay names the log's own uuid, and a message sent with Send now is taken in before the stop.
  live.addUser('Count to 200.', false);
  record('rec-2', { type: 'user', message: { role: 'user', content: 'Count to 200.' }, promptSource: 'sdk' });
  replay('Count to 200.', 'rec-2');
  live.addUser('Only the even ones.', true);
  assert.equal(live.sendEarly(live.pieces.find((p) => p.kind === 'user' && p.queued).id, 1), 0);
  replay('Only the even ones.', 'replay-3');
  live.addUser('And then stop.', true);
  live.dropQueued();
  stopped(2);
  live.forget(log());
  assert.deepEqual(live.pieces, [], 'a stopped turn left a bubble behind');
  assert.deepEqual(records(), []);
  assert.equal(notes.length, 1, notes.join('\n'));
});

test('a session id a shell could act on is refused before it is typed into a terminal', () => {
  for (const id of ['c0c0c0c0-0000-4000-8000-000000000001', 'agent-a2222222222222222', 'abc_DEF.9-x', '1.0']) {
    assert.equal(unsafeClaudeSessionId(id), undefined, `${id} is accepted`);
  }
  for (const id of ['a&calc', 'a|more', 'a"b', 'a b', '%PATH%', 'a^b', 'a<b', 'a>b', 'a;b', 'a$(b)', 'a`b`', "a'b", 'a\nb', '', 'é']) {
    assert.match(unsafeClaudeSessionId(id), /This Claude Code session's id, .*, has characters a shell could run as a command/s, `${JSON.stringify(id)} is refused`);
  }
  assert.match(unsafeClaudeSessionId('x&calc'), /id, "x&calc", has .* Claude Code is not started\. .* log file under Claude Code's projects folder/);
});

test('a session id that starts with a dash is refused, as Claude Code would read it as an option (SA-587)', () => {
  for (const id of ['-', '-p', '--version', '--sa587-as-id', '-c0c0c0c0-0000-4000-8000-000000000001']) {
    assert.match(
      unsafeClaudeSessionId(id),
      /^This Claude Code session's id, "-.*", starts with "-", which Claude Code would read as an option, so it is not put on a command line and Claude Code is not started\. An id cannot start with "-"\. .* log file/,
      `${id} is refused`,
    );
  }
  // One that has both faults is refused for the shell characters, which matter more.
  assert.match(unsafeClaudeSessionId('--x&calc'), /has characters a shell could run as a command/);
});

test('Chat here does not start on a session whose id is refused: nothing runs, the message goes back, and the tab says why (SA-587)', async () => {
  for (const [sessionId, why] of [['--sa587-as-id', /^This Claude Code session's id, "--sa587-as-id", starts with "-"/], ['x&calc', /^This Claude Code session's id, "x&calc", has characters a shell/]]) {
    let launched = 0;
    const { chat, spawns, unsent } = makeChat({
      sessionId,
      launch: () => {
        launched++;
        return { exe: 'claude' };
      },
    });
    chat.send('hello');
    await tick();
    const notices = () => chat.live.pieces.filter((p) => p.kind === 'notice');
    assert.deepEqual(unsent, ['hello']);
    assert.equal(notices().length, 1);
    assert.equal(notices()[0].tone, 'error');
    assert.match(notices()[0].text, why);
    assert.ok(!chat.status.busy && !chat.active);
    // The two starts that send no message: Remote Control, and a rewind.
    chat.setRemoteControl(true);
    assert.equal(await chat.readyForRewind(), false);
    assert.equal(spawns.length, 0, 'a process started');
    assert.equal(launched, 0, 'it is refused before claude is even looked for');
    assert.ok(notices().every((n) => why.test(n.text)));
    await chat.end(50);
  }
});

test('a turn streams in, a tool request is denied with the neutral message (decline-prompts mode), and the result ends it', () => {
  const live = new LiveChat();
  live.decline = DENY_MESSAGE;
  live.addUser('Write hello.txt, then tell me what you did.', false);
  const replies = [];
  let end;
  let init;
  const texts = [];
  for (const ev of fixture) {
    const r = live.apply(ev);
    if (r.reply) replies.push(JSON.parse(r.reply));
    if (r.turnEnd) end = r.turnEnd;
    if (r.init) init = r.init;
    const t = live.pieces.find((p) => p.kind === 'text');
    if (t) texts.push(t.text);
  }
  assert.deepEqual(init, { permissionMode: 'default', model: 'claude-haiku-test', sessionId: 'sess-0001' });
  // Text grew delta by delta before the finished block replaced it.
  assert.ok(texts.includes("I'll create "));
  assert.ok(texts.includes("I'll create the file."));

  // The can_use_tool request got the deny; an unknown control request got an error reply, so nothing hangs.
  assert.deepEqual(replies[0], {
    type: 'control_response',
    response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'deny', message: DENY_MESSAGE } },
  });
  assert.equal(replies[1].response.subtype, 'error');
  assert.equal(replies[1].response.request_id, 'req-2');
  assert.equal(replies.length, 2);
  assert.doesNotMatch(DENY_MESSAGE, /rest of (this|the) session/i, 'never says approvals are gone for good');

  const kinds = live.pieces.map((p) => p.kind + (p.uuid ? `:${p.uuid}` : ''));
  assert.deepEqual(kinds, ['user:u-user-1', 'text:u-asst-1', 'tool:u-asst-2', 'notice', 'thinking:u-asst-3', 'text:u-asst-4']);
  const tool = live.pieces.find((p) => p.kind === 'tool');
  assert.equal(tool.name, 'Write');
  assert.equal(tool.status, 'denied');
  assert.equal(tool.hint, '/work/demo/hello.txt');
  assert.match(live.pieces.find((p) => p.kind === 'notice').text, /^Declined Write/);
  assert.ok(!live.pieces.some((p) => p.text === "A subagent's own reply."), "a subagent's stream is not this session's");
  assert.ok(live.pieces.every((p) => !p.streaming));

  // Per-turn cost from model_usage_since_last_result, never the session total.
  assert.ok(Math.abs(end.cost - 0.015) < 1e-12, 'not total_cost_usd (4.25)');
  assert.deepEqual({ ...end, cost: undefined }, { isError: false, error: undefined, cost: undefined, durationMs: 2800, interrupted: false });

  // The log catches up: what it records (by uuid) leaves, and so do the turn's notes.
  assert.equal(live.forget('{"uuid":"u-user-1"}\n{"uuid":"u-asst-1"}\n'), true);
  assert.deepEqual(live.pieces.map((p) => p.uuid ?? p.kind), ['u-asst-2', 'u-asst-3', 'u-asst-4']);
  live.forget('{"uuid":"u-asst-2"}{"uuid":"u-asst-3"}{"uuid":"u-asst-4"}');
  assert.deepEqual(live.pieces, []);
  assert.equal(live.forget(''), false);
});

test('per-turn cost, and what a failed turn says', () => {
  assert.equal(turnCost({ total_cost_usd: 9, model_usage_since_last_result: { a: { costUSD: 0.5 }, b: { costUSD: 0.25 } } }), 0.75);
  assert.equal(turnCost({ total_cost_usd: 9 }), undefined);
  assert.equal(turnCost({ model_usage_since_last_result: { a: { costUSD: 'x' } } }), undefined);
  assert.equal(resultError({ errors: ['No conversation found with session ID: x'], result: '' }), 'No conversation found with session ID: x');
  assert.equal(resultError({ result: 'API Error: 404' }), 'API Error: 404');
  assert.equal(resultError({ subtype: 'error_max_turns' }), 'The turn failed (error_max_turns).');

  const live = new LiveChat();
  live.addUser('hi', false);
  const r = live.apply({ type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', result: 'API Error: 404 model not found' });
  assert.equal(r.turnEnd.isError, true);
  const notice = live.pieces.find((p) => p.kind === 'notice');
  assert.equal(notice.tone, 'error');
  assert.equal(notice.text, 'API Error: 404 model not found');
  // An error stays through log reads, until the next message.
  live.forget('');
  assert.ok(live.pieces.some((p) => p.kind === 'notice'));
  live.addUser('again', false);
  assert.ok(!live.pieces.some((p) => p.kind === 'notice'));

  // An interrupt ends the turn without an error, in the doc's shape and in the one Claude Code 2.1.332 sends, whose
  // `errors` holds a diagnostic rather than a message for the user.
  const stopped = new LiveChat().apply({ type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: null });
  assert.equal(stopped.turnEnd.interrupted, true);
  assert.equal(stopped.turnEnd.isError, false);
  const interrupted = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'interrupted.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  for (const asked of [false, true]) {
    const live = new LiveChat();
    live.addUser('Count to 100', false);
    live.interrupting = asked;
    const ends = interrupted.map((ev) => live.apply(ev).turnEnd).filter(Boolean);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].interrupted, true, `Stop pressed: ${asked}`);
    assert.equal(ends[0].isError, false);
    assert.ok(!live.pieces.some((p) => p.kind === 'notice'), 'no error shown for a stop');
    assert.equal(live.interrupting, false, 'reset for the next turn');
  }
});

test('in the decline-prompts mode, ExitPlanMode is declined the same way, with a note about the plan', () => {
  const live = new LiveChat();
  live.decline = DENY_MESSAGE;
  const r = live.apply({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Step 1' }, tool_use_id: 'toolu_P' } });
  assert.equal(r.reply, denyLine('p1'));
  assert.match(live.pieces[0].text, /^Declined the plan/);
});

test('unknown events and shapes are skipped, never thrown on', () => {
  const live = new LiveChat();
  for (const ev of [null, 1, 'x', [], {}, { type: 'assistant' }, { type: 'assistant', message: { content: 'text' } }, { type: 'user', message: {} }, { type: 'stream_event' }, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'orphan' } } }, { type: 'control_request', request: {} }, { type: 'result' }]) {
    assert.doesNotThrow(() => live.apply(ev));
  }
});

test('claude.exe is found on the PATH or in ~/.local/bin, and a .cmd shim is refused', () => {
  const files = new Set();
  const env = (platform, pathEnv) => ({ platform, pathEnv, home: platform === 'win32' ? 'C:\\Users\\u' : '/home/u', isFile: (p) => files.has(p) });
  // Windows: the .exe on the PATH.
  files.add(path.join('C:\\tools', 'claude.exe'));
  assert.deepEqual(resolveClaudeExecutable('claude', env('win32', 'C:\\nothing;C:\\tools')), { exe: path.join('C:\\tools', 'claude.exe') });
  files.clear();
  // Only an npm shim: refused, never run through cmd.exe.
  files.add(path.join('C:\\npm', 'claude.cmd'));
  const shim = resolveClaudeExecutable('claude', env('win32', 'C:\\npm'));
  assert.match(shim.error, /script shim/);
  // The native installer's folder, even when the extension host's PATH lacks it.
  files.add(path.join('C:\\Users\\u', '.local', 'bin', 'claude.exe'));
  assert.deepEqual(resolveClaudeExecutable('claude', env('win32', 'C:\\npm')), { exe: path.join('C:\\Users\\u', '.local', 'bin', 'claude.exe') });
  files.clear();
  // A configured path is used as it is, unless it is a shim.
  files.add('D:\\bin\\claude.exe');
  files.add('D:\\bin\\claude.cmd');
  assert.deepEqual(resolveClaudeExecutable('D:\\bin\\claude.exe', env('win32', '')), { exe: 'D:\\bin\\claude.exe' });
  assert.match(resolveClaudeExecutable('D:\\bin\\claude.cmd', env('win32', '')).error, /script shim/);
  // A command line, or a path that is not there, is not the executable.
  assert.match(resolveClaudeExecutable('npx claude', env('win32', '')).error, /needs the Claude Code executable/);
  assert.match(resolveClaudeExecutable('D:\\missing\\claude.exe', env('win32', '')).error, /needs the Claude Code executable/);
  assert.match(resolveClaudeExecutable('claude', env('win32', 'C:\\empty')).error, /Claude Code was not found: no claude\.exe/);
  // Elsewhere: the plain name on the PATH.
  files.add(path.join('/usr/local/bin', 'claude'));
  assert.deepEqual(resolveClaudeExecutable('claude', env('linux', '/usr/bin:/usr/local/bin')), { exe: path.join('/usr/local/bin', 'claude') });
});

// ---------- the process lifecycle, against a fake child process ----------

function fakeSpawner() {
  const spawns = [];
  const spawn = (exe, args, cwd, env) => {
    const child = new EventEmitter();
    child.written = [];
    child.ended = false;
    child.killed = false;
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => child.written.push(s),
      end: () => {
        child.ended = true;
        if (child.exitOnEnd !== false) setImmediate(() => child.emit('exit', 0, null));
      },
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    };
    /** Writes events to stdout, split across chunks the way a pipe may. */
    child.say = (...events) => {
      const text = events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
      halves(text).forEach((chunk) => child.stdout.emit('data', chunk));
    };
    child.users = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type === 'user').map((m) => m.message.content);
    child.controls = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type !== 'user');
    spawns.push({ exe, args, cwd, env, child });
    return child;
  };
  return { spawns, spawn };
}

function makeChat(overrides = {}) {
  const { spawns, spawn } = fakeSpawner();
  const unsent = [];
  const logs = [];
  let changes = 0;
  const chat = new ClaudeChat({
    sessionId: 'sess-0001',
    mode: 'ask',
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn,
    onChange: () => changes++,
    onUnsent: (t) => unsent.push(...t),
    log: (l) => logs.push(l),
    ...overrides,
  });
  return { chat, spawns, unsent, logs, changes: () => changes };
}

const result = (extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', model_usage_since_last_result: { m: { costUSD: 0.01 } }, duration_ms: 1000, ...extra });
const tick = () => new Promise((r) => setImmediate(r));

test('one process takes several turns; a message typed during a turn waits for its result', async () => {
  const { chat, spawns } = makeChat();
  chat.send('first');
  await tick();
  assert.equal(spawns.length, 1);
  const { child, exe, args, cwd } = spawns[0];
  assert.equal(exe, '/bin/claude');
  assert.equal(cwd, '/work/demo');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
  assert.deepEqual(child.users(), ['first']);
  assert.equal(chat.status.busy, true);

  chat.send('second');
  chat.send('third');
  await tick();
  assert.deepEqual(child.users(), ['first'], 'queued, not written while a turn runs');
  assert.equal(chat.status.queued, 2);
  assert.deepEqual(chat.live.pieces.filter((p) => p.kind === 'user').map((p) => !!p.queued), [false, true, true]);

  child.say(result());
  await tick();
  assert.deepEqual(child.users(), ['first', 'second']);
  child.say(result());
  await tick();
  child.say('not json at all', result());
  await tick();
  assert.deepEqual(child.users(), ['first', 'second', 'third']);
  assert.equal(spawns.length, 1, 'the same process for every turn');
  assert.equal(chat.status.busy, false);
  assert.equal(chat.status.running, true);
  assert.deepEqual(chat.status.lastTurn, { cost: 0.01, durationMs: 1000, error: undefined, interrupted: undefined });
  assert.equal(chatStateMessage(chat.status, 'default').last, 'Last turn $0.01 · 1.0s');
});

const newSessionStream = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'new-session.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const NEW_ID = 'c0c0c0c0-0000-4000-8000-00000000new1';

test('a new session: nothing starts before the first message, which starts claude with no --resume; its init names the session, and a restart resumes it', async () => {
  const ids = [];
  const { chat, spawns } = makeChat({ sessionId: undefined, mode: 'acceptEdits', onSessionId: (id) => ids.push(id) });
  await tick();
  assert.equal(spawns.length, 0, 'no process until a message is sent');
  assert.equal(chat.active, false);

  chat.send('Say ok.');
  await tick();
  assert.equal(spawns.length, 1);
  const { child, args, cwd } = spawns[0];
  assert.deepEqual(args, chatArgs(undefined, 'acceptEdits'));
  assert.equal(cwd, '/work/demo');
  assert.deepEqual(child.users(), ['Say ok.']);

  // An unknown event type in the stream is skipped; the turn still ends.
  child.say(...newSessionStream);
  await tick();
  assert.deepEqual(ids, [NEW_ID], 'told once, from the first init');
  assert.equal(chat.status.busy, false);
  assert.equal(chat.status.mode, 'acceptEdits', 'the picked mode held from the first turn');
  assert.ok(chat.live.pieces.some((p) => p.kind === 'text' && p.text === 'ok'));

  // Every later init names the same session: it is not reported again.
  chat.send('again');
  await tick();
  child.say(newSessionStream[0], newSessionStream.at(-1));
  await tick();
  assert.deepEqual(ids, [NEW_ID]);

  // A new permission mode restarts the process: the new one resumes the session the first one started.
  chat.setMode('plan');
  await tick();
  await tick();
  chat.send('next');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[1].args, chatArgs(NEW_ID, 'plan'));
  spawns[1].child.say(result());
  await tick();
  await chat.end(50);
});

test('a new chat passes its name to its first process only; the restart that resumes it does not', async () => {
  const { chat, spawns } = makeChat({ sessionId: undefined, mode: 'acceptEdits', name: 'Continued: Plan the release' });
  chat.send('Say ok.');
  await tick();
  assert.deepEqual(spawns[0].args, chatArgs(undefined, 'acceptEdits', undefined, undefined, true, undefined, 'Continued: Plan the release'));
  spawns[0].child.say(...newSessionStream);
  await tick();
  chat.setMode('plan');
  await tick();
  await tick();
  chat.send('next');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[1].args, chatArgs(NEW_ID, 'plan'));
  spawns[1].child.say(result());
  await tick();
  await chat.end(50);
});

test('startArgs go first on every start, asked again each time, and init reports the agent-vault status (SA-430)', async () => {
  const config = JSON.stringify({ mcpServers: { 'agent-vault': { type: 'stdio', command: '/vscode', args: ['/s.cjs'], env: { VAULT_DIR: '/v', VAULT_GIT: '1', ELECTRON_RUN_AS_NODE: '1' } } } });
  let on = true;
  let asked = 0;
  const inits = [];
  const { chat, spawns } = makeChat({
    sessionId: undefined,
    mode: 'acceptEdits',
    startArgs: () => (asked++, on ? ['--mcp-config', config] : []),
    onInit: (init) => inits.push(init.agentVault),
  });
  chat.send('Say ok.');
  await tick();
  assert.deepEqual(spawns[0].args, ['--mcp-config', config, ...chatArgs(undefined, 'acceptEdits')]);
  assert.ok(!spawns[0].args.includes('--strict-mcp-config'));
  spawns[0].child.say({ ...newSessionStream[0], mcp_servers: [{ name: 'agent-vault', status: 'connected', source: 'dynamic' }] }, ...newSessionStream.slice(1));
  await tick();
  assert.deepEqual(inits, ['connected']);
  // The setting turned off: the restart is asked again and gets nothing.
  on = false;
  chat.setMode('plan');
  await tick();
  await tick();
  chat.send('next');
  await tick();
  await tick();
  assert.equal(asked, 2);
  assert.deepEqual(spawns[1].args, chatArgs(NEW_ID, 'plan'));
  spawns[1].child.say(result());
  await tick();
  await chat.end(50);
});

test("a worker tab's settings reach the process as a file's path: neither the arguments nor the log carry them (SA-438)", async () => {
  const { WorkerSettingsFiles } = require('../out/vaultWorkerFiles');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-chat-'));
  try {
    const secret = 'synthetic-secret-in-settings-local';
    const settings = JSON.stringify({ env: { TOKEN: secret }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "C:/x.js"' }] }] } });
    const handle = new WorkerSettingsFiles(path.join(dir, 'worker-settings'), () => undefined).handle(() => settings);
    const { chat, spawns, logs } = makeChat({ sessionId: undefined, mode: 'acceptEdits', startArgs: () => handle.args() });
    chat.send('Say ok.');
    await tick();
    const args = spawns[0].args;
    assert.equal(args[0], '--settings');
    assert.equal(fs.readFileSync(args[1], 'utf8'), settings);
    assert.ok(!args.some((a) => a.includes(secret) || a.includes('SessionStart')), 'the settings are in the arguments');
    const started = logs.filter((l) => l.startsWith('Starting:'));
    assert.equal(started.length, 1);
    assert.ok(started[0].includes(args[1]), 'the log line names the file');
    assert.ok(!logs.join('\n').includes(secret) && !logs.join('\n').includes('SessionStart'), 'the settings are in the log');
    spawns[0].child.say(result());
    await tick();
    await chat.end(50);
    handle.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a new session whose first init names no usable id keeps starting new ones, and is never told an unsafe id', async () => {
  const ids = [];
  const { chat, spawns } = makeChat({ sessionId: undefined, onSessionId: (id) => ids.push(id) });
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  child.say({ ...newSessionStream[0], session_id: 'x&calc' }, newSessionStream.at(-1));
  await tick();
  child.say({ ...newSessionStream[0], session_id: '' }, newSessionStream.at(-1));
  await tick();
  assert.deepEqual(ids, []);
  await chat.end(50);
  chat.send('ignored after end');
  assert.equal(spawns.length, 1);
});

test('a resumed chat is never told a session id, even when init names another (the /clear case, doc section 13)', async () => {
  const ids = [];
  const { chat, spawns } = makeChat({ onSessionId: (id) => ids.push(id) });
  chat.send('hi');
  await tick();
  spawns[0].child.say(newSessionStream[0], newSessionStream.at(-1));
  await tick();
  assert.deepEqual(ids, []);
  await chat.end(50);
});

test('in the decline-prompts mode, a can_use_tool request is answered with the deny on stdin', async () => {
  const { chat, spawns } = makeChat({ mode: 'deny' });
  chat.send('write it');
  await tick();
  const { child } = spawns[0];
  child.say({ type: 'control_request', request_id: 'r-9', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'mkdir out' }, tool_use_id: 'toolu_B' } });
  assert.deepEqual(child.controls(), [JSON.parse(denyLine('r-9'))]);
  assert.equal(chat.status.busy, true, 'the turn carries on');

  // A request that names a subagent's tool call is still answered, though the subagent's own stream is skipped.
  child.say({ type: 'control_request', parent_tool_use_id: 'toolu_Task', request_id: 'r-10', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: {}, tool_use_id: 'toolu_E' } });
  assert.deepEqual(child.controls().at(-1), JSON.parse(denyLine('r-10')));
  child.say({ type: 'control_request', parent_tool_use_id: 'toolu_Task', request_id: 'r-11', request: { subtype: 'mcp_message' } });
  assert.equal(child.controls().at(-1).response.subtype, 'error', 'an unknown request from a subagent gets an error reply');
});

test('Stop sends the interrupt control request and never kills; waiting messages come back', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('long job');
  chat.send('after it');
  await tick();
  const { child } = spawns[0];
  chat.interrupt();
  assert.deepEqual(child.controls().map((c) => c.request.subtype), ['interrupt']);
  assert.equal(child.killed, false);
  assert.equal(child.ended, false);
  assert.deepEqual(unsent, ['after it']);
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'user' && p.queued));
  child.say({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }, result({ subtype: 'error_during_execution', is_error: true, stop_reason: null }));
  await tick();
  assert.equal(chat.status.busy, false);
  assert.equal(chat.status.lastTurn.interrupted, true);
  // The message box can send again, to the same process.
  chat.send('next');
  await tick();
  assert.deepEqual(child.users(), ['long job', 'next']);
  assert.equal(spawns.length, 1);
});

test('a new permission mode restarts the process between turns, never during one', async () => {
  const { chat, spawns } = makeChat();
  chat.send('one');
  await tick();
  const first = spawns[0].child;
  chat.setMode('plan');
  assert.equal(first.ended, false, 'busy: waits for the turn');
  chat.send('two');
  await tick();
  first.say(result());
  await tick();
  await tick();
  assert.equal(first.ended, true);
  assert.equal(spawns.length, 2);
  const { args, child } = spawns[1];
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan');
  assert.deepEqual(child.users(), ['two'], 'the queued message goes to the new process');

  // Idle: the process closes at once, and the next message starts one in the new mode.
  child.say(result());
  await tick();
  chat.setMode('acceptEdits');
  await tick();
  assert.equal(child.ended, true);
  assert.equal(chat.status.running, false);
  chat.send('three');
  await tick();
  assert.equal(spawns.length, 3);
  assert.equal(spawns[2].args[spawns[2].args.indexOf('--permission-mode') + 1], 'acceptEdits');
});

test('ending the chat during a turn lets the reply finish: no interrupt, stdin closes after its result, waiting messages come back', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('long job');
  chat.send('queued behind it');
  await tick();
  const { child } = spawns[0];
  let exited = false;
  const done = chat.end().then(() => (exited = true));
  assert.deepEqual(child.controls(), [], 'no interrupt line');
  assert.equal(child.ended, false, 'stdin stays open while the turn runs');
  assert.deepEqual(unsent, ['queued behind it']);
  assert.equal(chat.status.busy, true);
  assert.equal(chat.status.finishing, true);
  assert.equal(chat.replying, true);
  assert.equal(chatStateMessage(chat.status, 'default').finishing, true);

  // The finishing turn still has its tool requests answered: nobody is left to answer a card, so they are denied.
  child.say({ type: 'control_request', request_id: 'r-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {}, tool_use_id: 'toolu_1' } });
  assert.deepEqual(child.controls(), [JSON.parse(denyLine('r-1', ENDED_DENY_MESSAGE))]);
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'permission'), 'no card for a chat that has ended');
  await tick();
  assert.equal(exited, false);

  child.say(result());
  await done;
  assert.equal(child.ended, true);
  assert.equal(child.killed, false);
  assert.equal(chat.status.lastTurn.interrupted, undefined, 'the reply finished');
  assert.deepEqual(child.users(), ['long job'], 'the waiting message was never sent');
  assert.equal(chat.active, false);
  chat.send('after');
  assert.equal(spawns.length, 1, 'an ended chat starts nothing');

  // No time limit on the finishing turn, but a process that has not exited some time after its result is killed.
  const b = makeChat();
  b.chat.send('long job');
  await tick();
  const bChild = b.spawns[0].child;
  bChild.exitOnEnd = false;
  const bDone = b.chat.end(20);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(bChild.killed, false, 'not killed while the turn runs');
  bChild.say(result());
  await bDone;
  assert.equal(bChild.ended, true);
  assert.equal(bChild.killed, true);
});

test('stop now interrupts a reply that is finishing after the chat ended', async () => {
  const { chat, spawns } = makeChat();
  chat.send('long job');
  await tick();
  const { child } = spawns[0];
  const done = chat.end();
  assert.equal(child.ended, false);
  void chat.stopNow();
  void chat.stopNow();
  assert.deepEqual(child.controls().map((c) => c.request.subtype), ['interrupt'], 'one interrupt line');
  assert.equal(child.ended, true);
  await done;
  assert.equal(chat.status.running, false);

  // Stop in the chat bar works on a finishing chat too: the interrupt, then stdin closes after the result.
  const b = makeChat();
  b.chat.send('long job');
  await tick();
  const bChild = b.spawns[0].child;
  const bDone = b.chat.end();
  b.chat.interrupt();
  assert.deepEqual(bChild.controls().map((c) => c.request.subtype), ['interrupt']);
  assert.equal(bChild.ended, false);
  bChild.say(result({ subtype: 'error_during_execution', is_error: true, stop_reason: null }));
  await bDone;
  assert.equal(bChild.ended, true);
  assert.equal(b.chat.status.lastTurn.interrupted, true);
});

test('window close: a running turn gets a grace period, then the interrupt; a process that will not exit is killed', async () => {
  // Finishes within the grace period: no interrupt.
  const a = makeChat();
  a.chat.send('quick');
  await tick();
  const aChild = a.spawns[0].child;
  const aDone = a.chat.dispose(200, 1000);
  await tick();
  aChild.say(result());
  await aDone;
  assert.deepEqual(aChild.controls(), []);
  assert.equal(aChild.killed, false);

  const { chat, spawns } = makeChat();
  chat.send('hi');
  await tick();
  const { child } = spawns[0];
  child.exitOnEnd = false;
  const done = chat.dispose(40, 30);
  assert.deepEqual(child.controls(), [], 'not interrupted straight away');
  assert.equal(child.ended, false);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(child.controls().map((c) => c.request.subtype), ['interrupt'], 'interrupted after the grace period');
  assert.equal(child.ended, true);
  await done;
  assert.equal(child.killed, true, 'killed when it would not exit');
  assert.equal(chat.status.running, false);
  assert.equal(chat.active, false);

  // An idle process that exits on its own is not killed.
  const b = makeChat();
  b.chat.send('hi');
  await tick();
  b.spawns[0].child.say(result());
  await b.chat.dispose(1000);
  assert.equal(b.spawns[0].child.ended, true);
  assert.equal(b.spawns[0].child.killed, false);
  b.chat.send('after');
  assert.equal(b.spawns.length, 1, 'a disposed chat starts nothing');

  // A kill whose exit is never reported: whoever waits (window close) is let go after a short wait.
  const c = makeChat();
  c.chat.send('hi');
  await tick();
  const stuck = c.spawns[0].child;
  stuck.exitOnEnd = false;
  stuck.kill = () => (stuck.killed = true);
  const started = Date.now();
  await c.chat.dispose(10, 10);
  assert.equal(stuck.killed, true);
  assert.ok(Date.now() - started < 5000);
  assert.ok(c.logs.some((l) => /No exit reported after the kill/.test(l)));
  // The message it never began came back as the chat let go of it.
  assert.deepEqual(c.unsent, ['hi']);
  // Its exit, reported after all, is only logged: nothing shows in the closed tab, nothing more comes back.
  stuck.emit('exit', null, 'SIGTERM');
  await tick();
  assert.ok(!c.chat.live.pieces.some((p) => p.kind === 'notice'));
  assert.deepEqual(c.unsent, ['hi']);
  assert.ok(c.logs.some((l) => /Exited after the chat let go of it/.test(l)));
});

// SA-380: a closing process whose exit is not reported after the kill is let go of, so a restart still happens.

/** A process that ignores both its stdin closing and the kill: its exit is reported only when the test emits it. */
function hang(child) {
  child.exitOnEnd = false;
  child.kill = () => (child.killed = true);
}

/** Runs out the close's grace period, then the wait after the kill (mocked setTimeout). */
async function outwait(t) {
  t.mock.timers.tick(3000);
  await tick();
  t.mock.timers.tick(1000);
  await tick();
  await tick();
}

test('Default restart, old exit never reported: the waiting message starts a new process, and the late exit and output touch nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chat, spawns, unsent, logs } = makeChat();
  chat.send('hi');
  await tick();
  const old = spawns[0].child;
  old.say(result());
  await tick();
  chat.setEffort('high');
  old.say(effortReply(true, effortRequests(old)[0].request_id));
  hang(old);
  chat.setEffort(undefined);
  assert.ok(old.ended, 'Default restarts it: stdin closed');
  chat.send('again');
  await tick();
  assert.equal(spawns.length, 1, 'the message waits for the old process to go');

  await outwait(t);
  assert.equal(old.killed, true);
  assert.equal(spawns.length, 2, 'a new process starts once the chat stops waiting for the old one');
  const fresh = spawns[1].child;
  assert.ok(!spawns[1].args.includes('--effort'));
  assert.deepEqual(fresh.users(), ['again'], 'the message goes to the new process');
  assert.deepEqual(old.users(), ['hi'], 'not to the old one');
  assert.equal(chat.status.running, true);
  assert.equal(chat.status.busy, true);
  assert.ok(logs.some((l) => /No exit reported after the kill/.test(l)));

  // The old process still prints a result: it does not end the new process's turn.
  old.say(result());
  await tick();
  assert.equal(chat.status.busy, true, "the old process's late result is not read");
  // Its exit comes at last: no notice, nothing back in the box, the new process still current.
  old.emit('exit', 0, null);
  await tick();
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'), JSON.stringify(chat.live.pieces.filter((p) => p.kind === 'notice')));
  assert.deepEqual(unsent, []);
  assert.equal(chat.status.running, true);
  assert.equal(chat.status.busy, true);
  assert.ok(logs.some((l) => /^Exited after the chat let go of it: code 0$/.test(l)));

  fresh.say(result());
  await tick();
  assert.equal(chat.status.busy, false);
  chat.send('third');
  await tick();
  assert.deepEqual(fresh.users(), ['again', 'third']);
  assert.equal(spawns.length, 2);
});

test('mode-change restart, old exit never reported: the next message starts a new process; a late exit leaves its End chat alone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  await tick();
  const old = spawns[0].child;
  old.say(result());
  await tick();
  hang(old);
  chat.setMode('plan');
  assert.ok(old.ended);
  chat.send('two');
  await tick();
  await outwait(t);
  assert.equal(spawns.length, 2);
  const fresh = spawns[1].child;
  assert.equal(spawns[1].args[spawns[1].args.indexOf('--permission-mode') + 1], 'plan');
  assert.deepEqual(fresh.users(), ['two']);
  assert.deepEqual(old.users(), ['one']);

  // End chat while the new turn runs waits for its result; the old exit arriving meanwhile does not cancel that.
  const done = chat.end();
  old.emit('exit', null, 'SIGTERM');
  await tick();
  assert.equal(fresh.ended, false);
  fresh.say(result());
  await tick();
  assert.equal(fresh.ended, true, "stdin closes after the new process's result");
  await done;
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'));
  assert.deepEqual(unsent, []);
});

test('Remote Control restart, old exit never reported: the new process turns it on again and the late exit says nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chat, spawns } = makeChat();
  chat.setRemoteControl(true);
  const old = spawns[0].child;
  old.say(withRequestId(rcFixture[2], remoteRequests(old)[0].request_id));
  assert.equal(chat.status.remote.state, 'on');
  hang(old);
  chat.setMode('acceptEdits');
  const off = remoteRequests(old).at(-1);
  assert.equal(off.request.enabled, false);
  old.say(withRequestId(rcFixture[12], off.request_id));
  assert.ok(old.ended);
  await outwait(t);
  assert.equal(spawns.length, 2, 'the new process starts at once, not at the next message');
  const fresh = spawns[1].child;
  assert.deepEqual(remoteRequests(fresh).map((c) => c.request.enabled), [true]);
  assert.equal(chat.status.remote.state, 'starting');

  old.emit('exit', null, 'SIGTERM');
  await tick();
  assert.equal(chat.status.remote.state, 'starting');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'), 'no "Remote Control is off" notice');
  fresh.say(withRequestId(rcFixture[2], remoteRequests(fresh)[0].request_id));
  assert.equal(chat.status.remote.state, 'on');
});

test("an abandoned process's pid stays the chat's until its late exit is heard", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chat, spawns } = makeChat();
  chat.send('one');
  await tick();
  const old = spawns[0].child;
  old.pid = 101;
  old.say(result());
  await tick();
  assert.deepEqual(chat.pids, [101]);
  hang(old);
  chat.setMode('plan');
  chat.send('two');
  await tick();
  await outwait(t);
  assert.equal(spawns.length, 2);
  const fresh = spawns[1].child;
  fresh.pid = 202;
  assert.equal(chat.pid, 202, 'the running process is the new one');
  assert.deepEqual(chat.pids, [202, 101], 'the old one may still be alive, so it is not "open elsewhere"');

  old.emit('exit', null, 'SIGTERM');
  await tick();
  assert.deepEqual(chat.pids, [202], 'dropped once its exit is heard');
  fresh.say(result());
  await tick();
  await chat.end();
  assert.deepEqual(chat.pids, []);
});

test("an abandoned process's late stderr is logged and changes nothing on the new process", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // An executable of its own: a hook-events refusal read from stderr is remembered per executable for the whole run.
  const { chat, spawns, logs } = makeChat({ launch: () => ({ exe: '/bin/claude-stderr-guard', cwd: '/work/demo' }) });
  chat.send('one');
  await tick();
  const old = spawns[0].child;
  old.say(result());
  await tick();
  hang(old);
  chat.setMode('plan');
  chat.send('two');
  await tick();
  await outwait(t);
  assert.equal(spawns.length, 2);
  const fresh = spawns[1].child;

  // The old process, still alive, prints a hook-events refusal and an error.
  old.stderr.emit('data', Buffer.from("error: unknown option '--include-hook-events'\nfatal: old one broke\n"));
  await tick();
  assert.ok(logs.some((l) => l.startsWith('stderr: ') && l.includes('fatal: old one broke')), 'logged');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'));

  // The new process crashes: its notice carries no stderr of the old one's, and it is not taken as a hook-events
  // refusal (that would restart it without the flag rather than show the crash).
  fresh.emit('exit', 1, null);
  await tick();
  assert.equal(spawns.length, 2, 'no restart without --include-hook-events');
  const notice = chat.live.pieces.find((p) => p.kind === 'notice');
  assert.match(notice.text, /stopped in the middle of the turn \(exit code 1\)/);
  assert.doesNotMatch(notice.text, /old one broke|unknown option/);
  // Nor is the executable remembered as refusing the flag: the next process still gets it.
  chat.send('three');
  await tick();
  assert.equal(spawns.length, 3);
  assert.ok(spawns[2].args.includes('--include-hook-events'));
});

test('errors show in the tab: CLI not found, a spawn failure, a crash', async () => {
  const missing = makeChat({ launch: () => ({ error: 'Claude Code was not found.' }) });
  missing.chat.send('hello');
  await tick();
  assert.equal(missing.spawns.length, 0);
  assert.deepEqual(missing.unsent, ['hello'], 'the message goes back to the box');
  assert.deepEqual(missing.chat.live.pieces.map((p) => [p.kind, p.text]), [['notice', 'Claude Code was not found.']]);
  assert.equal(missing.chat.status.busy, false);

  const throws = makeChat({
    spawn: () => {
      throw new Error('spawn EINVAL');
    },
  });
  throws.chat.send('hello');
  await tick();
  assert.match(throws.chat.live.pieces[0].text, /Could not start Claude Code: spawn EINVAL/);
  assert.deepEqual(throws.unsent, ['hello']);

  // ENOENT arrives as an error event after spawn() returned.
  const enoent = makeChat();
  enoent.chat.send('hello');
  await tick();
  enoent.spawns[0].child.emit('error', new Error('spawn claude ENOENT'));
  assert.match(enoent.chat.live.pieces.find((p) => p.kind === 'notice').text, /ENOENT/);
  assert.deepEqual(enoent.unsent, ['hello']);

  // A crash mid-turn: its exit code and stderr, logged and shown; the next message starts a new process.
  const crash = makeChat();
  crash.chat.send('hello');
  await tick();
  const { child } = crash.spawns[0];
  child.stderr.emit('data', Buffer.from('fatal: something broke\n'));
  child.emit('exit', 1, null);
  const notice = crash.chat.live.pieces.find((p) => p.kind === 'notice');
  assert.equal(notice.tone, 'error');
  assert.match(notice.text, /stopped in the middle of the turn \(exit code 1\)\. fatal: something broke/);
  assert.ok(crash.logs.some((l) => l.includes('stderr: fatal: something broke')));
  assert.equal(crash.chat.status.busy, false);
  assert.equal(crash.chat.status.running, false);
  crash.chat.send('again');
  await tick();
  assert.equal(crash.spawns.length, 2);
});

test('the pending part shows the message at once, a typing indicator, and the reply as it streams', () => {
  const live = new LiveChat();
  live.addUser('Hi **there**', false);
  live.addUser('and then', true);
  let html = renderLive(live.pieces, true);
  assert.match(html, /<strong>there<\/strong>/);
  assert.match(html, /queued/);
  assert.match(html, /chat-typing/);
  live.apply(fixture[3]);
  live.apply(fixture[4]);
  live.apply(fixture[5]);
  html = renderLive(live.pieces, true);
  assert.match(html, /<p>I'll create<\/p>/);
  assert.doesNotMatch(html, /chat-typing/);
  live.apply(fixture[15]);
  html = renderLive(live.pieces, false);
  assert.match(html, /Claude wants to use <strong>Write<\/strong>/, 'a card, by default');
  assert.equal(renderLive([], false), '');
});

test('a queued bubble has Edit and Remove, by its id; a sent one has neither (SA-117)', () => {
  const live = new LiveChat();
  live.addUser('Running', false);
  live.addUser('Waiting one', true);
  live.addUser('Waiting two', true);
  const [running, one, two] = live.pieces;
  const html = renderLive(live.pieces, true);
  assert.equal(html.match(/data-queued="edit"/g).length, 2);
  assert.equal(html.match(/data-queued="remove"/g).length, 2);
  assert.match(html, new RegExp(`data-queued="edit" data-id="${one.id}"`));
  assert.match(html, new RegExp(`data-queued="remove" data-id="${two.id}"`));
  assert.doesNotMatch(html, new RegExp(`data-id="${running.id}"`));
  // Its place among the waiting, and its bubble goes; the queue it is told of must match, or nothing is taken.
  const logged = [];
  assert.equal(live.takeQueued(two.id, 3, (l) => logged.push(l)), -1, 'a queue of another length: not taken');
  assert.deepEqual(logged, ['Edit/Remove on a queued message took nothing: 2 queued in the tab, 3 in the queue.'], 'and not silently');
  assert.equal(live.pieces.length, 3);
  assert.equal(live.takeQueued(running.id, 2, (l) => logged.push(l)), -1, 'not queued');
  assert.equal(logged.length, 1, 'one not waiting is no disagreement');
  assert.equal(live.takeQueued(two.id, 2), 1);
  assert.deepEqual(live.pieces.map((p) => p.text), ['Running', 'Waiting one']);
  assert.equal(live.takeQueued(two.id, 1), -1, 'already gone');
  assert.equal(live.takeQueued(one.id, 1), 0);
  assert.doesNotMatch(renderLive(live.pieces, true), /data-queued/);
});

test('messages waiting for an ended chat show after its finishing reply, marked as waiting (SA-32)', () => {
  const live = new LiveChat();
  live.addUser('Finish this', false);
  live.markSent();
  let html = renderLive(live.pieces, true, ['Next **one**', 'and another']);
  const typing = html.indexOf('chat-typing');
  const first = html.indexOf('Next <strong>one</strong>');
  assert.ok(html.indexOf('Finish this') < typing && typing < first, 'the reply in progress, then the waiting messages');
  assert.ok(first < html.indexOf('and another'), 'in the order sent');
  assert.equal(html.match(/waits for the previous reply to finish/g).length, 2);
  assert.equal(html.match(/chat-pending waiting/g).length, 2);
  assert.doesNotMatch(html, /queued/);
  // Once the ended chat has gone, only the waiting messages are left.
  html = renderLive([], false, ['Next one']);
  assert.match(html, /waits for the previous reply to finish/);
  assert.doesNotMatch(html, /chat-typing/);
  assert.doesNotMatch(renderLive(live.pieces, true), /waits for the previous reply/);
  assert.equal(chatStateMessage(undefined, 'ask', 2).waiting, 2);
  assert.equal(chatStateMessage(undefined, 'ask').waiting, 0);
});

// ---------- permission cards (SA-26) ----------

const readStream = (name) =>
  fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test('"Ask me": each request shows a card, answered in order; Allow and Deny reply on stdin and the turn carries on', () => {
  const events = readStream('permissions.jsonl');
  const live = new LiveChat();
  live.addUser('Make the out folder and fix the typo in notes.txt.', false);
  const firstResult = events.findIndex((e) => e.type === 'user' && Array.isArray(e.message.content) && e.message.content[0]?.type === 'tool_result');
  const replies = [];
  for (const ev of events.slice(0, firstResult)) {
    const r = live.apply(ev);
    if (r.reply) replies.push(r.reply);
  }
  assert.deepEqual(replies, [], 'nothing is answered until the user does');
  const cards = live.pendingPermissions();
  assert.deepEqual(cards.map((c) => [c.requestId, c.toolName, c.toolUseId]), [
    ['req-b1', 'Bash', 'toolu_B1'],
    ['req-e1', 'Edit', 'toolu_E1'],
  ]);
  assert.equal(cards[0].description, 'Create directory out');
  assert.equal(cards[1].blockedPath, '/work/demo/notes.txt');

  // Only the oldest card has buttons; the next one waits.
  let html = renderLive(live.pieces, true);
  assert.equal((html.match(/data-perm="allow"/g) ?? []).length, 1);
  assert.match(html, /data-perm="allow" data-request="req-b1"/);
  assert.match(html, /Claude wants to use <strong>Bash<\/strong>/);
  assert.match(html, /mkdir out/);
  assert.match(html, /Waiting: answer the request above first/);
  assert.doesNotMatch(html, /chat-typing/, 'a card, not the typing dots');

  // Out of order, or twice: ignored.
  assert.equal(live.answer('req-e1', true), undefined);
  assert.equal(live.answer('nope', true), undefined);
  const allow = live.answer('req-b1', true);
  assert.equal(allow, allowLine('req-b1', { command: 'mkdir out', description: 'Create directory out' }));
  assert.deepEqual(JSON.parse(allow).response, {
    subtype: 'success',
    request_id: 'req-b1',
    response: { behavior: 'allow', updatedInput: { command: 'mkdir out', description: 'Create directory out' } },
  });
  assert.equal(live.answer('req-b1', false), undefined, 'already answered');
  html = renderLive(live.pieces, true);
  assert.match(html, /data-perm="deny" data-request="req-e1"/);
  assert.match(html, /perm-outcome allowed/);

  const deny = JSON.parse(live.answer('req-e1', false));
  assert.deepEqual(deny.response, { subtype: 'success', request_id: 'req-e1', response: { behavior: 'deny', message: USER_DENY_MESSAGE } });
  assert.doesNotMatch(USER_DENY_MESSAGE, /rest of (this|the) session|do not retry/i, 'never says approvals are gone for good');
  assert.deepEqual(live.pendingPermissions(), []);

  // The rest of the turn: the allowed call ran, the denied one failed with the message Claude carries on from.
  let end;
  for (const ev of events.slice(firstResult)) {
    const r = live.apply(ev);
    assert.equal(r.reply, undefined);
    if (r.turnEnd) end = r.turnEnd;
  }
  assert.equal(end.isError, false);
  const tools = live.pieces.filter((p) => p.kind === 'tool');
  assert.deepEqual(tools.map((t) => [t.name, t.status]), [
    ['Bash', 'ok'],
    ['Edit', 'denied'],
  ]);
  // Both outcomes stay visible until the log has the turn, which then shows the tool output and the denial.
  html = renderLive(live.pieces, false);
  assert.match(html, /perm-outcome allowed[\s\S]*Allowed/);
  assert.match(html, /perm-outcome denied[\s\S]*Denied/);
  live.forget(['p-user-1', 'p-asst-1', 'p-asst-2', 'p-asst-3'].map((u) => `{"uuid":"${u}"}`).join('\n'));
  assert.deepEqual(live.pieces, []);
});

test('plan mode: ExitPlanMode shows the plan with the approve choices and Keep planning', () => {
  const events = readStream('plan.jsonl');
  for (const approve of [true, false]) {
    const live = new LiveChat();
    live.addUser('Plan a greeting module.', false);
    for (const ev of events) {
      assert.equal(live.apply(ev).reply, undefined);
    }
    const html = renderLive(live.pieces, true);
    assert.match(html, /Claude has a plan/);
    assert.match(html, /<strong>greeting<\/strong>/, 'the plan is rendered as markdown');
    assert.match(html, /Approve and ask me/);
    assert.match(html, /Keep planning/);
    // The call's id, so the page hides the transcript's logged card for the same plan while this one waits (SA-228).
    assert.match(html, /class="chat-permission pending active" data-request="req-plan" data-tool-use="toolu_X1"/);
    const reply = JSON.parse(live.answer('req-plan', approve));
    assert.deepEqual(
      reply.response.response,
      approve ? { behavior: 'allow', updatedInput: { plan: '## Plan\n\n1. Add a **greeting** module.\n2. Test it.' } } : { behavior: 'deny', message: PLAN_DENY_MESSAGE },
    );
    assert.match(renderLive(live.pieces, true), approve ? /Plan approved: Claude goes on in Ask me/ : /Plan not approved/);
  }
});

// ---------- Approving a plan into a mode (SA-186) ----------

test('the approve choices a plan card offers: the mode before Plan first, Auto only when offered', () => {
  assert.deepEqual(planApproveModes(undefined, true), ['ask', 'auto', 'acceptEdits']);
  assert.deepEqual(planApproveModes('ask', true), ['ask', 'auto', 'acceptEdits']);
  assert.deepEqual(planApproveModes('auto', true), ['auto', 'acceptEdits', 'ask']);
  assert.deepEqual(planApproveModes('acceptEdits', true), ['acceptEdits', 'auto', 'ask']);
  // Decline prompts and Plan itself are no approve choice: Ask me comes first.
  assert.deepEqual(planApproveModes('deny', true), ['ask', 'auto', 'acceptEdits']);
  assert.deepEqual(planApproveModes('plan', true), ['ask', 'auto', 'acceptEdits']);
  // Auto refused: never offered, and a chat that was in Auto falls back to Ask me.
  assert.deepEqual(planApproveModes('auto', false), ['ask', 'acceptEdits']);
  assert.deepEqual(planApproveModes('acceptEdits', false), ['acceptEdits', 'ask']);
  assert.deepEqual(planModeGrants('ask'), []);
  assert.deepEqual(planModeGrants('auto'), [{ type: 'setMode', mode: 'auto', destination: 'session' }]);
  assert.ok(isPlanApproveMode('acceptEdits') && !isPlanApproveMode('plan') && !isPlanApproveMode('deny') && !isPlanApproveMode(undefined));
});

test('a plan approved into Auto, Accept edits or Ask me: the reply line and the mode it switches to', () => {
  const events = readStream('plan-approve-mode.jsonl');
  const input = { plan: '## Plan\n\n1. Write hello.txt.', planFilePath: '/home/user/.claude/plans/a-test-plan.md' };
  const cases = [
    ['auto', [{ type: 'setMode', mode: 'auto', destination: 'session' }], 'auto', 'Auto'],
    ['acceptEdits', [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], 'acceptEdits', 'Accept edits'],
    ['ask', undefined, 'default', 'Ask me'],
  ];
  for (const [mode, grants, cliMode, name] of cases) {
    const live = new LiveChat();
    live.planModes = () => planApproveModes('acceptEdits', true);
    for (const ev of events.slice(0, 5)) {
      assert.equal(live.apply(ev).reply, undefined);
    }
    const card = live.pendingPermissions()[0];
    assert.deepEqual(card.planModes, ['acceptEdits', 'auto', 'ask']);
    const html = renderLive(live.pieces, true);
    // The main button is the mode before Plan; every choice names its mode for the page.
    assert.match(html, /class="btn primary" data-perm="allow" data-plan-mode="acceptEdits"[^>]*>.*?Approve and accept edits/);
    assert.match(html, /data-plan-mode="auto"[^>]*>.*?Approve and use Auto/);
    assert.match(html, /data-plan-mode="ask"[^>]*>.*?Approve and ask me/);
    assert.equal((html.match(/btn primary/g) ?? []).length, 1);
    const answered = live.answerLine('req-plan-mode', true, 'once', mode);
    assert.equal(answered.cliMode, cliMode, mode);
    const response = JSON.parse(answered.line).response.response;
    assert.deepEqual(response, grants ? { behavior: 'allow', updatedInput: input, updatedPermissions: grants } : { behavior: 'allow', updatedInput: input });
    assert.equal(card.approvedMode, mode);
    assert.match(renderLive(live.pieces, false), new RegExp(`perm-outcome allowed[^]*Plan approved: Claude goes on in ${name}`));
  }
  // The status event Claude Code sends as it switches is a mode report; the others are skipped.
  const live = new LiveChat();
  const results = events.map((ev) => live.apply(ev));
  assert.deepEqual(results[1], { changed: false });
  assert.deepEqual(results[5], { changed: false, mode: 'auto' });
  assert.deepEqual(results[7], { changed: false });
  assert.deepEqual(live.apply({ type: 'system', subtype: 'status', permissionMode: 7 }), { changed: false });
});

test('a plan card does not take a mode it does not offer, and offers no Auto when auto is refused', () => {
  const live = new LiveChat();
  live.planModes = () => planApproveModes(undefined, false);
  for (const ev of readStream('plan-approve-mode.jsonl').slice(0, 5)) {
    live.apply(ev);
  }
  const html = renderLive(live.pieces, true);
  assert.doesNotMatch(html, /data-plan-mode="auto"/);
  assert.doesNotMatch(html, /Approve and use Auto/);
  assert.match(html, /class="btn primary" data-perm="allow" data-plan-mode="ask"/);
  assert.equal(live.answerLine('req-plan-mode', true, 'once', 'auto'), undefined, 'Auto is not on the card');
  assert.equal(live.pendingPermissions().length, 1, 'still waiting');
  assert.equal(live.answerLine('req-plan-mode', true, 'once', 'acceptEdits').cliMode, 'acceptEdits');
});

test('a chat approves a plan into the mode picked: the picker shows it, and the process is not restarted', async () => {
  const modeArg = (spawn) => spawn.args[spawn.args.indexOf('--permission-mode') + 1];
  for (const [mode, cliMode] of [
    ['auto', 'auto'],
    ['acceptEdits', 'acceptEdits'],
    ['ask', 'default'],
  ]) {
    const h = makeChat({ mode: 'plan' });
    h.chat.send('Plan a hello file, then make it.');
    await tick();
    const child = h.spawns[0].child;
    const events = readStream('plan-approve-mode.jsonl');
    child.say(...events.slice(0, 5));
    assert.equal(h.chat.status.mode, 'plan');
    // Started in Plan: nothing came before it, so Ask me is the main button.
    assert.deepEqual(h.chat.live.pendingPermissions()[0].planModes, ['ask', 'auto', 'acceptEdits']);
    assert.equal(h.chat.answer('req-plan-mode', true, 'once', mode), true);
    assert.equal(h.chat.status.mode, mode, 'the picker shows the mode at once');
    const reply = child.controls().find((m) => m.type === 'control_response');
    assert.deepEqual(reply.response.response.updatedPermissions, mode === 'ask' ? undefined : [{ type: 'setMode', mode: cliMode, destination: 'session' }]);
    // Claude Code agrees: the status event, then the next turn's init.
    child.say({ type: 'system', subtype: 'status', status: null, permissionMode: cliMode, session_id: 'sess-0004' });
    child.say(result());
    await tick();
    h.chat.send('Go on.');
    await tick();
    child.say({ type: 'system', subtype: 'init', session_id: 'sess-0004', permissionMode: cliMode });
    assert.equal(h.chat.status.mode, mode);
    assert.equal(child.ended, false, 'no restart: the process switched itself');
    assert.equal(h.spawns.length, 1);
    assert.ok(!h.chat.live.pieces.some((p) => p.kind === 'notice'), mode);
    // The next process goes on in the mode the plan was approved into (SA-829).
    child.say(result());
    await tick();
    child.emit('exit', 0, null);
    assert.equal(h.chat.status.mode, mode);
    h.chat.send('Next.');
    await tick();
    assert.equal(modeArg(h.spawns[1]), cliMode);
  }
});

test('the main approve button is the mode the chat was in before Plan was picked', async () => {
  const h = makeChat({ mode: 'ask' });
  h.chat.setMode('acceptEdits');
  h.chat.setMode('plan');
  h.chat.send('Plan it.');
  await tick();
  h.spawns[0].child.say(...readStream('plan-approve-mode.jsonl').slice(0, 5));
  assert.deepEqual(h.chat.live.pendingPermissions()[0].planModes, ['acceptEdits', 'auto', 'ask']);
  assert.match(renderLive(h.chat.live.pieces, true), /class="btn primary" data-perm="allow" data-plan-mode="acceptEdits"/);

  const a = makeChat({ mode: 'auto' });
  a.chat.setMode('plan');
  a.chat.send('Plan it.');
  await tick();
  a.spawns[0].child.say(...readStream('plan-approve-mode.jsonl').slice(0, 5));
  assert.deepEqual(a.chat.live.pendingPermissions()[0].planModes, ['auto', 'acceptEdits', 'ask']);

  // Picked before the chat started: the tab passes it on.
  const t = makeChat({ mode: 'plan', beforePlan: 'auto' });
  t.chat.send('Plan it.');
  await tick();
  t.spawns[0].child.say(...readStream('plan-approve-mode.jsonl').slice(0, 5));
  assert.deepEqual(t.chat.live.pendingPermissions()[0].planModes, ['auto', 'acceptEdits', 'ask']);
});

test('Auto is not offered once Claude Code refused it, at the start or after a plan approved into it', async () => {
  // Started in Auto, init reports default: the next plan card has no Auto, and Ask me leads.
  const a = makeChat({ mode: 'auto' });
  a.chat.send('hi');
  await tick();
  const aChild = a.spawns[0].child;
  aChild.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'default' });
  aChild.say(result());
  await tick();
  a.chat.setMode('plan');
  await tick();
  a.chat.send('Plan it.');
  await tick();
  a.spawns.at(-1).child.say(...readStream('plan-approve-mode.jsonl').slice(0, 5));
  assert.deepEqual(a.chat.live.pendingPermissions()[0].planModes, ['ask', 'acceptEdits']);

  // A plan approved into Auto, and Claude Code reports default: the picker follows, the chat says so, no Auto next time.
  const b = makeChat({ mode: 'plan' });
  b.chat.send('Plan it.');
  await tick();
  const bChild = b.spawns[0].child;
  bChild.say(...readStream('plan-approve-mode.jsonl').slice(0, 5));
  b.chat.answer('req-plan-mode', true, 'once', 'auto');
  assert.equal(b.chat.status.mode, 'auto');
  bChild.say({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id: 'sess-0004' });
  assert.equal(b.chat.status.mode, 'ask');
  const notice = b.chat.live.pieces.find((p) => p.kind === 'notice');
  assert.match(notice.text, /went on in the "Ask me" mode, not "Auto"/);
  assert.ok(b.logs.some((l) => /approved into auto, but Claude Code reports default/.test(l)));
  bChild.say({ type: 'control_request', request_id: 'req-plan-2', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Again.' }, tool_use_id: 'toolu_Y2' } });
  assert.deepEqual(b.chat.live.pendingPermissions()[0].planModes, ['ask', 'acceptEdits']);
});

// ---------- Deny with note (SA-118) ----------

/** The permissions fixture applied up to its first tool result: two cards waiting, req-b1 then req-e1. */
function twoCards() {
  const events = readStream('permissions.jsonl');
  const live = new LiveChat();
  live.addUser('Make the out folder and fix the typo in notes.txt.', false);
  const firstResult = events.findIndex((e) => e.type === 'user' && Array.isArray(e.message.content) && e.message.content[0]?.type === 'tool_result');
  for (const ev of events.slice(0, firstResult)) {
    assert.equal(live.apply(ev).reply, undefined);
  }
  return live;
}

test('Deny with note: the typed note reaches Claude in the deny message; plain Deny is unchanged', () => {
  const live = twoCards();
  let html = renderLive(live.pieces, true);
  assert.equal((html.match(/data-deny-note="open"/g) ?? []).length, 1, 'only the waiting card offers Deny with note');
  assert.match(html, /data-deny-note="open" data-request="req-b1"[\s\S]*Deny with note…/);
  assert.match(html, /<div class="perm-note" hidden>[\s\S]*data-deny-text maxlength="2000"/, 'the note box starts closed');

  // Out of order, or for a card that is not waiting: nothing is sent.
  assert.equal(live.denyWithNoteLine('req-e1', 'no'), undefined);
  assert.equal(live.denyWithNoteLine('nope', 'no'), undefined);

  const line = live.denyWithNoteLine('req-b1', '  Put it under build/ instead.\n');
  assert.equal(line, denyLine('req-b1', 'The user declined this tool call and said: Put it under build/ instead.'));
  assert.deepEqual(JSON.parse(line).response, {
    subtype: 'success',
    request_id: 'req-b1',
    response: { behavior: 'deny', message: `${USER_DENY_NOTE_PREFIX}Put it under build/ instead.` },
  });
  assert.equal(live.denyWithNoteLine('req-b1', 'again'), undefined, 'already answered');
  html = renderLive(live.pieces, true);
  assert.match(html, /perm-outcome denied[\s\S]*Denied[\s\S]*You said: Put it under build\/ instead\./);
  assert.equal(live.pieces.find((p) => p.kind === 'tool' && p.toolUseId === 'toolu_B1').status, 'denied');

  // Plain Deny on the next card: the fixed message, as before, and no note shown.
  const deny = JSON.parse(live.answer('req-e1', false));
  assert.deepEqual(deny.response.response, { behavior: 'deny', message: USER_DENY_MESSAGE });
  assert.equal(live.pieces.filter((p) => p.kind === 'permission' && p.note).length, 1);
});

test('Deny with note: an empty note denies as plain Deny; a long one is cut; its tool result counts as denied', () => {
  for (const note of ['', '   \n ', undefined, 42]) {
    const live = twoCards();
    assert.deepEqual(JSON.parse(live.denyWithNoteLine('req-b1', note)).response.response, { behavior: 'deny', message: USER_DENY_MESSAGE });
    assert.equal(live.pieces.find((p) => p.kind === 'permission').note, undefined);
  }
  const live = twoCards();
  const message = JSON.parse(live.denyWithNoteLine('req-b1', 'x'.repeat(MAX_DENY_NOTE_CHARS + 50))).response.response.message;
  assert.equal(message, USER_DENY_NOTE_PREFIX + 'x'.repeat(MAX_DENY_NOTE_CHARS));

  // A tool result carrying a note-deny message is the extension's own deny, not a failure.
  const other = new LiveChat();
  other.addUser('go', false);
  other.apply({ type: 'assistant', message: { id: 'm-n', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_N1', name: 'Bash', input: { command: 'ls' } }] }, uuid: 'n-1' });
  other.apply({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_N1', is_error: true, content: `${USER_DENY_NOTE_PREFIX}not now` }] }, uuid: 'n-2' });
  const tool = other.pieces.find((p) => p.kind === 'tool');
  assert.ok(tool, 'the tool call is shown');
  assert.equal(tool.status, 'denied');

  // A question card has Skip, not Deny with note.
  const { live: asked } = askCard();
  assert.doesNotMatch(renderLive(asked.pieces, true), /data-deny-note/);
  assert.equal(asked.denyWithNoteLine(asked.pendingPermissions()[0].requestId, 'x'), undefined);
});

test('Deny with note on a plan card: Keep planning with note sends the note in the plan deny', () => {
  const live = new LiveChat();
  live.addUser('Plan a greeting module.', false);
  for (const ev of readStream('plan.jsonl')) {
    live.apply(ev);
  }
  assert.match(renderLive(live.pieces, true), /data-deny-note="open" data-request="req-plan"[\s\S]*Keep planning with note…/);
  const reply = JSON.parse(live.denyWithNoteLine('req-plan', 'Add a test for the empty name.'));
  assert.deepEqual(reply.response.response, { behavior: 'deny', message: denyNoteMessage('Add a test for the empty name.', true) });
  assert.ok(reply.response.response.message.startsWith(PLAN_DENY_NOTE_PREFIX));
  assert.match(renderLive(live.pieces, true), /Plan not approved[\s\S]*You said: Add a test for the empty name\./);
});

// ---------- Claude's questions: AskUserQuestion (SA-114) ----------

const ASK_COLOUR = 'Which colour should the label be?';
const ASK_FRUIT = 'Which fruits go in the bowl?';

/** The ask-user-question fixture applied up to its control_request: one question card waiting. */
function askCard() {
  const events = readStream('ask-user-question.jsonl');
  const at = events.findIndex((e) => e.type === 'control_request');
  const live = new LiveChat();
  live.addUser('Set up the label and the bowl.', false);
  for (const ev of events.slice(0, at + 1)) {
    assert.equal(live.apply(ev).reply, undefined, 'a question waits for the user, never an automatic answer');
  }
  return { live, events, rest: events.slice(at + 1) };
}

test('AskUserQuestion shows a question card with each question, its options, multi-select and Other', () => {
  const { live } = askCard();
  const [card] = live.pendingPermissions();
  assert.equal(card.toolName, 'AskUserQuestion');
  assert.deepEqual(card.questions, [
    { question: ASK_COLOUR, header: 'Colour', options: [{ label: 'Red', description: 'Label is red' }, { label: 'Blue', description: 'Label is blue' }], multiSelect: false },
    {
      question: ASK_FRUIT,
      header: 'Fruit',
      options: [
        { label: 'Apple', description: 'Put apple in the bowl' },
        { label: 'Banana', description: 'Put banana in the bowl' },
        { label: 'Cherry', description: 'Put cherry in the bowl' },
      ],
      multiSelect: true,
    },
  ]);
  const html = renderLive(live.pieces, true);
  assert.match(html, /Claude has 2 questions for you/);
  assert.doesNotMatch(html, /Claude wants to use/, 'not the generic permission card');
  assert.doesNotMatch(html, /&quot;questions&quot;/, 'no raw JSON');
  assert.equal((html.match(/type="radio"/g) ?? []).length, 3, 'Red, Blue and Other');
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 4, 'Apple, Banana, Cherry and Other');
  assert.equal((html.match(/data-ask-text/g) ?? []).length, 2, 'an Other box per question');
  assert.match(html, /<span class="ask-header">Colour<\/span><span class="ask-question">Which colour should the label be\?<\/span>/);
  assert.match(html, /Put cherry in the bowl/);
  assert.match(html, /Pick any that apply/);
  assert.match(html, /data-ask="submit" data-request="req-ask" disabled/, 'Send answers waits for an answer to every question');
  assert.match(html, /data-ask="skip" data-request="req-ask"/);
  assert.doesNotMatch(html, /data-perm="allow"/, 'no plain Allow, which would send no answers');
});

test('Send answers allows the call with the questions and the answers keyed by question text, as Claude Code takes them', () => {
  const { live, rest } = askCard();
  const [card] = live.pendingPermissions();
  // A plain Allow would tell Claude "The user did not answer the questions." (doc section 14): it is refused.
  assert.equal(live.answer('req-ask', true), undefined);
  assert.equal(live.answer('req-ask', true, 'session'), undefined);
  assert.equal(live.answerQuestionsLine('other-request', [{ options: [0] }, { options: [0] }]), undefined);
  const line = live.answerQuestionsLine('req-ask', [{ options: [0] }, { options: [1, 0] }]);
  // The reply line as the real CLI took it (and echoed it back) in the fixture.
  const echoed = rest.find((e) => e.type === 'control_response');
  assert.deepEqual(JSON.parse(line), echoed);
  assert.deepEqual(JSON.parse(line).response.response.updatedInput.questions, card.input.questions, 'the questions go back unchanged');
  assert.equal(live.answerQuestionsLine('req-ask', [{ options: [0] }, { options: [0] }]), undefined, 'already answered');
  let html = renderLive(live.pieces, true);
  assert.match(html, /Answers sent/);
  assert.match(html, /<div class="ask-reply">Apple, Banana<\/div>/);
  assert.doesNotMatch(html, /data-ask=/);

  // The rest of the turn: the echoed control_response names no request of the chat's, the tool result lands, and
  // Claude's reply shows it got the answers.
  let end;
  for (const ev of rest) {
    const r = live.apply(ev);
    assert.equal(r.reply, undefined);
    if (r.turnEnd) end = r.turnEnd;
  }
  assert.equal(end.isError, false);
  assert.deepEqual(live.pieces.filter((p) => p.kind === 'tool').map((t) => [t.name, t.status]), [['AskUserQuestion', 'ok']]);
  html = renderLive(live.pieces, false);
  assert.match(html, /A red label, and apples and bananas in the bowl\./);
});

test('question answers: Other text, joined multi-select labels, and picks that do not answer every question are refused', () => {
  const { live } = askCard();
  const questions = live.pendingPermissions()[0].questions;
  assert.deepEqual(questionAnswers(questions, [{ options: [], other: '  Green, please ' }, { options: [2], other: 'Plums' }]), {
    answers: { [ASK_COLOUR]: 'Green, please', [ASK_FRUIT]: 'Cherry, Plums' },
    skipped: [],
  });
  for (const bad of [
    undefined,
    'Red',
    [{ options: [0] }],
    [{ options: [0] }, { options: [] }],
    [{ options: [0, 1] }, { options: [0] }],
    [{ options: [0], other: 'Green' }, { options: [0] }],
    [{ options: [2] }, { options: [0] }],
    [{ options: [-1] }, { options: [0] }],
    [{ options: ['0'] }, { options: [0] }],
    [{ options: [0] }, { options: [1, 1] }],
    [{ options: [], other: '   ' }, { options: [0] }],
    [{ options: [], other: 'x'.repeat(MAX_ANSWER_CHARS + 1) }, { options: [0] }],
    [null, { options: [0] }],
    // Skipped has to be said outright, and not of a question that was answered; a card skipped whole is declined instead.
    [{ options: [0] }, { options: [], skipped: 'yes' }],
    [{ options: [0] }, { options: [1], skipped: true }],
    [{ options: [0] }, { options: [], other: 'Plums', skipped: true }],
    [{ options: [], skipped: true }, { options: [], skipped: true }],
  ]) {
    assert.equal(questionAnswers(questions, bad), undefined, JSON.stringify(bad)?.slice(0, 60));
    assert.equal(live.answerQuestionsLine('req-ask', bad), undefined);
  }
  assert.equal(live.pendingPermissions().length, 1, 'still waiting after answers that did not fit');
});

test('a skipped question goes with the answers as Claude Code marks one, and reads as skipped on the card (SA-488)', () => {
  const { live } = askCard();
  const line = live.answerQuestionsLine('req-ask', [{ options: [1] }, { options: [], skipped: true }]);
  const { updatedInput } = JSON.parse(line).response.response;
  assert.deepEqual(updatedInput.answers, { [ASK_COLOUR]: 'Blue', [ASK_FRUIT]: '[No preference]' });
  assert.deepEqual(updatedInput.annotations, { [ASK_FRUIT]: { unanswered: 'skipped' } });
  const html = renderLive(live.pieces, true);
  assert.match(html, /<div class="ask-reply">Blue<\/div>/);
  assert.match(html, /<div class="ask-reply ask-unanswered">.*?<span>Skipped<\/span>/);
  assert.doesNotMatch(html, /No preference/, 'the stand-in answer never shows');

  const all = askCard().live;
  const sent = JSON.parse(all.answerQuestionsLine('req-ask', [{ options: [1] }, { options: [0] }]));
  assert.ok(!('annotations' in sent.response.response.updatedInput), 'nothing extra when no question is skipped');
});

test('a waiting card with several questions has the controls of both layouts; one with a single question has neither (SA-488)', () => {
  const html = renderLive(askCard().live.pieces, true);
  assert.match(html, /class="chat-permission chat-ask pending active ask-many"/);
  assert.match(html, /data-ask-nav="prev" aria-label="Previous question"[^>]* disabled>/, 'it starts on the first question');
  assert.match(html, /<span class="ask-sr">Question <\/span><span data-ask-pos>1 of 2<\/span>/);
  assert.match(html, /data-ask-nav="next" aria-label="Next question"/);
  assert.equal((html.match(/class="ask-q ask-shown"/g) ?? []).length, 1);
  assert.match(html, /<fieldset class="ask-q ask-shown" data-q="0">/);
  assert.match(html, /data-ask-skip title="Skip this question only/);
  assert.match(html, /data-ask="skip"[^>]*><i[^>]*><\/i><span>Skip all<\/span>/, "the stacked layout's button says it skips them all");

  const one = new LiveChat();
  one.apply({ type: 'control_request', request_id: 'req-one', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] }, tool_use_id: 'toolu_one' } });
  const single = renderLive(one.pieces, true);
  assert.match(single, /data-ask="skip"[^>]*><i[^>]*><\/i><span>Skip<\/span>/);
  assert.doesNotMatch(single, /ask-many|ask-pager|ask-shown|ask-missing|ask-skipped|data-ask-nav|data-ask-skip/);
});

test('Skip declines the questions with a message Claude carries on from; Stop and an ended chat close the card too', () => {
  const { live } = askCard();
  const deny = JSON.parse(live.answer('req-ask', false));
  assert.deepEqual(deny.response.response, { behavior: 'deny', message: ASK_SKIP_MESSAGE });
  assert.match(renderLive(live.pieces, true), /Not answered/);
  // The tool result the CLI gives for a deny is that message as an error: shown as declined, not failed.
  live.apply({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_Q1', is_error: true, content: ASK_SKIP_MESSAGE }] }, session_id: 'sess-0010', uuid: 'q-user-x' });
  assert.equal(live.pieces.find((p) => p.kind === 'tool').status, 'denied');

  const stopped = askCard().live;
  const [line] = stopped.denyPending(STOP_DENY_MESSAGE, 'Stopped before it was answered.');
  assert.equal(JSON.parse(line).response.response.behavior, 'deny');
  assert.match(renderLive(stopped.pieces, false), /Not answered\. Stopped before it was answered\./);
});

// ---------- An answered card leaves when the log has its call's result (SA-227) ----------

/** A log's tool result record for the call `toolUseId`, as Claude Code writes it (compact JSON, one line). */
const resultRecord = (toolUseId, uuid, isError = false) =>
  JSON.stringify({ parentUuid: null, type: 'user', message: { role: 'user', content: [{ tool_use_id: toolUseId, type: 'tool_result', content: 'ok', ...(isError ? { is_error: true } : {}) }] }, uuid, timestamp: '2026-11-29T12:00:09.000Z' });

test('an answered question card is dropped by the log read that has its call result; a waiting one is not', () => {
  const { live } = askCard();
  const callLogged = '{"type":"assistant","uuid":"q-asst-1"}\n';
  // Waiting: the log has the call, and another call's result, but not this one's answer. Even a result for it (one
  // answered elsewhere, before the withdrawal reaches the chat) leaves a waiting card where it is.
  live.forget(callLogged + resultRecord('toolu_other', 'u-other') + '\n');
  assert.equal(live.pendingPermissions().length, 1);
  live.forget(callLogged + resultRecord('toolu_Q1', 'u-early') + '\n');
  assert.equal(live.pendingPermissions().length, 1, 'a card waiting for the user stays until it is answered');

  assert.ok(live.answerQuestionsLine('req-ask', [{ options: [0] }, { options: [0] }]));
  // Answered, and the log has not caught up: it stays, showing the answers.
  assert.equal(live.forget(callLogged), false);
  assert.match(renderLive(live.pieces, true), /Answers sent/);
  // The log read that has its result drops it, before the turn ends: the transcript shows the answers from here on.
  assert.equal(live.forget(callLogged + resultRecord('toolu_Q1', 'q-log-2') + '\n'), true);
  assert.equal(live.pieces.some((p) => p.kind === 'permission'), false);
  assert.doesNotMatch(renderLive(live.pieces, true), /Answers sent|chat-ask/);
});

test('text, question, text, question: the second card follows the text that asks it, before and after the log read', () => {
  const { live } = askCard();
  live.answerQuestionsLine('req-ask', [{ options: [1] }, { options: [0] }]);
  const log = ['{"type":"user","uuid":"q-user-1"}', '{"type":"assistant","uuid":"q-asst-1"}', resultRecord('toolu_Q1', 'q-log-2')];
  live.forget(log.join('\n') + '\n');
  // The rest of the turn, after the answer: a text, then a second question close behind it.
  live.apply({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_Q1', content: 'answered' }] }, session_id: 'sess-0010', uuid: 'q-log-2' });
  live.apply({ type: 'assistant', message: { id: 'msg_Q3', role: 'assistant', content: [{ type: 'text', text: 'Now the place.' }] }, session_id: 'sess-0010', uuid: 'q-asst-3' });
  live.apply({ type: 'assistant', message: { id: 'msg_Q3', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_Q2', name: 'AskUserQuestion', input: {} }] }, session_id: 'sess-0010', uuid: 'q-asst-4' });
  const second = { questions: [{ question: 'Where should the bowl go?', header: 'Place', options: [{ label: 'Kitchen' }, { label: 'Hall' }], multiSelect: false }] };
  live.apply({ type: 'control_request', request_id: 'req-ask-2', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: second, tool_use_id: 'toolu_Q2', requires_user_interaction: true } });
  // All live: the text, then the waiting card, with no answered card anywhere.
  let html = renderLive(live.pieces, true);
  assert.doesNotMatch(html, /Answers sent/);
  assert.ok(html.indexOf('Now the place.') < html.indexOf('Where should the bowl go?'));
  assert.match(html, /data-tool-use="toolu_Q2"/, 'the card names its call, for the page to match the logged one');
  // The log read that takes the text and the call into the transcript leaves the waiting card alone in the live part.
  live.forget([...log, '{"type":"assistant","uuid":"q-asst-3"}', '{"type":"assistant","uuid":"q-asst-4"}'].join('\n') + '\n');
  assert.deepEqual(
    live.pieces.map((p) => (p.kind === 'permission' ? [p.kind, p.requestId, p.state] : [p.kind])),
    [['permission', 'req-ask-2', 'pending']],
  );
  html = renderLive(live.pieces, true);
  assert.doesNotMatch(html, /Answers sent|Now the place/);
});

test('answered permission and plan cards also leave when the log has their call result, allowed or denied', () => {
  const live = twoCards();
  live.answer('req-b1', true);
  live.forget('');
  assert.deepEqual(live.pieces.filter((p) => p.kind === 'permission').map((p) => [p.requestId, p.state]), [['req-b1', 'allowed'], ['req-e1', 'pending']]);
  live.forget(resultRecord('toolu_B1', 'u-b1') + '\n');
  assert.deepEqual(live.pieces.filter((p) => p.kind === 'permission').map((p) => [p.requestId, p.state]), [['req-e1', 'pending']]);
  live.answer('req-e1', false);
  live.forget([resultRecord('toolu_B1', 'u-b1'), resultRecord('toolu_E1', 'u-e1', true)].join('\n') + '\n');
  assert.equal(live.pieces.some((p) => p.kind === 'permission'), false, 'a denied card goes too: the log has its error result');

  const plan = new LiveChat();
  plan.apply({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Step 1' }, tool_use_id: 'toolu_P' } });
  plan.answer('p1', true);
  plan.forget('');
  assert.equal(plan.pieces.filter((p) => p.kind === 'permission').length, 1);
  plan.forget(resultRecord('toolu_P', 'u-p') + '\n');
  assert.equal(plan.pieces.filter((p) => p.kind === 'permission').length, 0);
});

// ---------- Only the call's tool_result block drops an answered card (SA-230) ----------

const dataFlowLog = () => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'answered-card-data-flow.jsonl'), 'utf8').split('\n').filter(Boolean);

/** An answered MCP permission card for the fixture's call `toolUseId`. */
function answeredMcpCard(toolUseId) {
  const live = new LiveChat();
  live.apply({ type: 'control_request', request_id: 'req-mcp', request: { subtype: 'can_use_tool', tool_name: 'mcp__notes__save', input: { text: 'A note' }, tool_use_id: toolUseId } });
  assert.ok(live.answer('req-mcp', true));
  return live;
}
const cards = (live) => live.pieces.filter((p) => p.kind === 'permission').length;

test('a data-flow-records record or a hook attachment naming an answered MCP card\'s call does not drop it; its tool_result does', () => {
  const lines = dataFlowLog();
  const id = 'toolu_01DataFlowFixture0000001';
  const at = (type) => lines.findIndex((l) => JSON.parse(l).type === type);
  const resultAt = lines.findIndex((l) => l.includes(`"tool_use_id":"${id}"`) && JSON.parse(l).type === 'user');
  const live = answeredMcpCard(id);
  // Up to the data-flow record and the hook attachment, both before the call's result: the card stays.
  assert.ok(lines[at('data-flow-records')].includes(`"tool_use_id":"${id}"`), 'the data-flow record names the call by the same key');
  assert.ok(lines[at('attachment')].includes(`"toolUseID":"${id}"`));
  live.forget(lines.slice(0, resultAt).join('\n') + '\n');
  assert.equal(cards(live), 1, 'the call is still running');
  // A half-written result line (the read came mid-write) does not count either.
  live.forget(lines.slice(0, resultAt).join('\n') + '\n' + lines[resultAt].slice(0, 300));
  assert.equal(cards(live), 1);
  // The result, with its block's keys in the type-first order: the card goes.
  assert.ok(lines[resultAt].indexOf('"type":"tool_result"') < lines[resultAt].indexOf('"tool_use_id"'));
  live.forget(lines.slice(0, resultAt + 1).join('\n') + '\n');
  assert.equal(cards(live), 0);

  // The second call: data-flow record first, then the result in the tool_use_id-first order.
  const id2 = 'toolu_01DataFlowFixture0000002';
  const result2 = lines.findIndex((l) => l.includes(`"tool_use_id":"${id2}"`) && JSON.parse(l).type === 'user');
  const second = answeredMcpCard(id2);
  second.forget(lines.slice(0, result2).join('\n') + '\n');
  assert.equal(cards(second), 1);
  second.forget(lines.join('\n') + '\n');
  assert.equal(cards(second), 0);
  // The whole log without a trailing newline: the last line still parses.
  const third = answeredMcpCard(id2);
  third.forget(lines.join('\n'));
  assert.equal(cards(third), 0);
});

test('an answered question card leaves on its result while a later Agent call still runs, which stays last', () => {
  const { live } = askCard();
  assert.ok(live.answerQuestionsLine('req-ask', [{ options: [0] }, { options: [0] }]));
  live.apply({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_Q1', content: 'answered' }] }, session_id: 'sess-0010', uuid: 'q-log-2' });
  live.apply({ type: 'assistant', message: { id: 'msg_A1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_A1', name: 'Agent', input: { description: 'Survey the files', prompt: 'Look around.' } }] }, session_id: 'sess-0010', uuid: 'q-asst-agent' });
  assert.equal(cards(live), 1, 'the answered card is still there before the log read');
  // The log has the question's result but not yet the Agent call, which is still running.
  live.forget(['{"type":"user","uuid":"q-user-1"}', '{"type":"assistant","uuid":"q-asst-1"}', resultRecord('toolu_Q1', 'q-log-2')].join('\n') + '\n');
  assert.equal(cards(live), 0);
  const last = live.pieces[live.pieces.length - 1];
  assert.deepEqual([last.kind, last.name], ['tool', 'Agent'], 'the running Agent call is the last thing on the page');
});

test('AskUserQuestion with no question the card can show falls back to the plain card; decline-prompts declines it', () => {
  assert.equal(askQuestions({ questions: [{ question: 'Pick one', options: [] }, { question: '', options: [{ label: 'A' }] }, { options: [{ label: 'A' }] }, 'junk'] }), undefined);
  assert.equal(askQuestions(undefined), undefined);
  assert.deepEqual(askQuestions({ questions: [{ question: 'Pick one', options: [{ label: '' }, { label: 'A', description: '' }, 7], multiSelect: 'yes' }] }), [
    { question: 'Pick one', options: [{ label: 'A' }], multiSelect: false },
  ]);
  const live = new LiveChat();
  live.apply({ type: 'control_request', request_id: 'r-odd', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: 'none' }, tool_use_id: 'toolu_odd' } });
  const [card] = live.pendingPermissions();
  assert.equal(card.questions, undefined);
  assert.match(renderLive(live.pieces, true), /Claude wants to use <strong>AskUserQuestion<\/strong>/);

  const declining = new LiveChat();
  declining.decline = DENY_MESSAGE;
  const r = declining.apply(readStream('ask-user-question.jsonl').find((e) => e.type === 'control_request'));
  assert.deepEqual(JSON.parse(r.reply), JSON.parse(denyLine('req-ask')));
  assert.match(renderLive(declining.pieces, true), /Declined Claude&#39;s questions|Declined Claude's questions/);
});

test('ClaudeChat.answerQuestions writes the answers to stdin; answers that do not fit write nothing', async () => {
  const { chat, spawns } = makeChat();
  chat.send('Set up the label and the bowl.');
  await tick();
  const { child } = spawns[0];
  child.say(readStream('ask-user-question.jsonl').find((e) => e.type === 'control_request'));
  assert.equal(chat.status.awaiting, 1);
  assert.equal(chat.answerQuestions('req-ask', [{ options: [0] }]), false);
  assert.deepEqual(child.controls(), []);
  assert.equal(chat.answerQuestions('req-ask', [{ options: [1] }, { options: [], other: 'Figs' }]), true);
  assert.deepEqual(child.controls().map((c) => c.response.response.updatedInput.answers), [{ [ASK_COLOUR]: 'Blue', [ASK_FRUIT]: 'Figs' }]);
  assert.ok(!chat.status.awaiting, 'nothing left waiting');
});

test('"Allow for this session" sends the suggestions scoped to the process, never to a settings file', () => {
  // Real shapes from Claude Code 2.1.332 (doc section 6a): a Bash rule offered for localSettings, and a Write outside
  // the working folder offering Accept edits and the folder.
  assert.deepEqual(
    sessionGrants([
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git tag *' }], behavior: 'allow', destination: 'localSettings' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      { type: 'addDirectories', directories: ['/work/notes'], destination: 'userSettings' },
      { type: 'addRules', rules: [{ toolName: 'Read' }], behavior: 'allow', destination: 'projectSettings' },
    ]),
    [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git tag *' }], behavior: 'allow', destination: 'session' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      { type: 'addDirectories', directories: ['/work/notes'], destination: 'session' },
      { type: 'addRules', rules: [{ toolName: 'Read' }], behavior: 'allow', destination: 'session' },
    ],
  );
  // What it does not know or would not grant is left out; a bad entry is skipped, not a crash.
  assert.deepEqual(
    sessionGrants([
      { type: 'replaceRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' },
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm *' }], behavior: 'deny', destination: 'session' },
      { type: 'addRules', rules: [{ ruleContent: 'x' }, 7], behavior: 'allow', destination: 'session' },
      { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
      { type: 'setMode', mode: 'plan', destination: 'session' },
      { type: 'addDirectories', directories: [], destination: 'session' },
      null,
      'addRules',
    ]),
    [],
  );
  assert.deepEqual(sessionGrants(undefined), []);
  assert.deepEqual(sessionGrants({ type: 'setMode' }), []);

  const events = readStream('session-permissions.jsonl');
  const live = new LiveChat();
  live.addUser('Tag this commit v1, then write a note in /work/notes.', false);
  const at = (id) => events.findIndex((e) => e.type === 'control_request' && e.request_id === id);
  for (const ev of events.slice(0, at('req-g1') + 1)) {
    assert.equal(live.apply(ev).reply, undefined);
  }
  let html = renderLive(live.pieces, true);
  assert.match(html, /data-perm="allow" data-request="req-g1"[\s\S]*data-perm="session" data-request="req-g1"[\s\S]*data-perm="deny" data-request="req-g1"/, 'Allow, then for this session, then Deny');
  assert.match(html, /Allow for this session/);
  assert.match(html, /For this session: allows Bash\(git tag \*\) without asking\./);
  assert.match(html, /Nothing is written to settings files/, 'the button says it writes no settings file');

  const g1 = JSON.parse(live.answer('req-g1', true, true));
  assert.deepEqual(g1.response.response, {
    behavior: 'allow',
    updatedInput: { command: 'git tag v1', description: 'Create git tag v1' },
    updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git tag *' }], behavior: 'allow', destination: 'session' }],
  });
  assert.match(renderLive(live.pieces, true), /perm-outcome allowed[\s\S]*Allowed for this session: allows Bash\(git tag \*\) without asking/);

  for (const ev of events.slice(at('req-g1') + 1, at('req-w1') + 1)) {
    assert.equal(live.apply(ev).reply, undefined);
  }
  html = renderLive(live.pieces, true);
  assert.match(html, /For this session: switches the permission mode to Accept edits; lets Claude use \/work\/notes\./);
  const w1 = live.answerLine('req-w1', true, true);
  assert.equal(w1.cliMode, 'acceptEdits', 'the process leaves default mode');
  assert.deepEqual(JSON.parse(w1.line).response.response.updatedPermissions, [
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    { type: 'addDirectories', directories: ['/work/notes'], destination: 'session' },
  ]);

  // The second turn asks nothing: the grants hold for the process, and its init reports the new mode.
  let init;
  for (const ev of events.slice(at('req-w1') + 1)) {
    const r = live.apply(ev);
    assert.equal(r.reply, undefined);
    if (r.init) init = r.init;
  }
  assert.equal(init.permissionMode, 'acceptEdits');
  assert.deepEqual(live.pendingPermissions(), []);
  assert.deepEqual(
    live.pieces.filter((p) => p.kind === 'tool').map((t) => t.status),
    ['ok', 'ok', 'ok', 'ok'],
  );

  // Plain Allow on a card with grants sends none; a card without grants has no third button.
  const once = new LiveChat();
  once.apply(events[at('req-g1')]);
  assert.deepEqual(JSON.parse(once.answer('req-g1', true)).response.response, { behavior: 'allow', updatedInput: { command: 'git tag v1', description: 'Create git tag v1' } });
  assert.doesNotMatch(renderLive(once.pieces, false), /for this session/i);
  const bare = new LiveChat();
  bare.apply({ type: 'control_request', request_id: 'r', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, permission_suggestions: [{ type: 'replaceRules' }] } });
  assert.doesNotMatch(renderLive(bare.pieces, true), /data-perm="session"/);
  // Asked for the session anyway (a stale page): allowed once, with nothing to grant.
  assert.equal(JSON.parse(bare.answer('r', true, true)).response.response.updatedPermissions, undefined);
});

test('"Always allow" is offered only for allow rules Claude Code proposes for localSettings', () => {
  assert.equal(LOCAL_SETTINGS_FILE, '.claude/settings.local.json');
  // Real shapes from Claude Code 2.1.332 (doc section 6a). Only an allow rule for localSettings is kept, as it came.
  assert.deepEqual(
    localRuleGrants([
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git tag *' }, { toolName: 'Bash', ruleContent: 'git push' }], behavior: 'allow', destination: 'localSettings' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      { type: 'addDirectories', directories: ['/work/notes'], destination: 'session' },
      { type: 'addDirectories', directories: ['/work/notes'], destination: 'localSettings' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'localSettings' },
      { type: 'addRules', rules: [{ toolName: 'Read', ruleContent: '//work/other/**' }], behavior: 'allow', destination: 'session' },
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'projectSettings' },
      { type: 'addRules', rules: [{ toolName: 'WebFetch' }], behavior: 'allow', destination: 'userSettings' },
    ]),
    [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git tag *' }, { toolName: 'Bash', ruleContent: 'git push' }], behavior: 'allow', destination: 'localSettings' }],
  );
  // A deny rule, another rule type, a malformed or unknown entry: left out, never a crash.
  assert.deepEqual(
    localRuleGrants([
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm *' }], behavior: 'deny', destination: 'localSettings' },
      { type: 'replaceRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' },
      { type: 'addRules', rules: [{ ruleContent: 'x' }, 7, null], behavior: 'allow', destination: 'localSettings' },
      { type: 'addRules', behavior: 'allow', destination: 'localSettings' },
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls', extra: true }], behavior: 'allow', destination: 'localSettings', future: 1 },
      null,
      'addRules',
    ]),
    [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], behavior: 'allow', destination: 'localSettings' }],
  );
  assert.deepEqual(localRuleGrants(undefined), []);
  assert.deepEqual(localRuleGrants({ type: 'addRules' }), []);
});

test('"Always allow" sends the localSettings rule back unchanged, and the card names the file and the rule', () => {
  const events = readStream('local-settings-rule.jsonl');
  const at = (id) => events.findIndex((e) => e.type === 'control_request' && e.request_id === id);
  const live = new LiveChat();
  live.addUser('Run git tag first-tag.', false);
  for (const ev of events.slice(0, at('req-l1') + 1)) {
    assert.equal(live.apply(ev).reply, undefined);
  }
  let html = renderLive(live.pieces, true);
  assert.match(
    html,
    /data-perm="allow" data-request="req-l1"[\s\S]*data-perm="session" data-request="req-l1"[\s\S]*data-perm="project" data-request="req-l1"[\s\S]*data-perm="deny" data-request="req-l1"/,
    'Allow, for this session, Always allow, then Deny',
  );
  assert.match(html, /Always allow in settings\.local\.json/, 'the label names the file');
  assert.match(html, /Always allow saves <code>Bash\(git tag \*\)<\/code> to \.claude\/settings\.local\.json\./, 'the card shows the exact rule');
  const title = /data-perm="project"[^>]*title="([^"]*)"/.exec(html)[1];
  assert.match(title, /save Bash\(git tag \*\) to this project&#39;s \.claude\/settings\.local\.json/, 'the tooltip names the rule and the file');
  assert.match(title, /git status/, 'the tooltip says what happens when the file is not ignored');

  // The reply carries the suggestion as Claude Code offered it: destination localSettings, so Claude Code writes the file.
  const answered = live.answerLine('req-l1', true, 'project');
  assert.equal(answered.cliMode, undefined, 'a saved rule does not change the mode');
  assert.deepEqual(JSON.parse(answered.line), {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'req-l1',
      response: {
        behavior: 'allow',
        updatedInput: { command: 'git tag first-tag', description: 'Create git tag first-tag' },
        updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git tag *' }], behavior: 'allow', destination: 'localSettings' }],
      },
    },
  });
  html = renderLive(live.pieces, true);
  assert.match(html, /perm-outcome allowed"><i class="codicon codicon-save"><\/i><span>Allowed and saved to \.claude\/settings\.local\.json: Bash\(git tag \*\)/);
  assert.doesNotMatch(html, /data-perm=/, 'no buttons once answered');

  // The rest: the echoed control_response is ignored, the second git tag runs without a request, and the Read outside
  // the folder (a rule offered for the session only) has no Always allow.
  for (const ev of events.slice(at('req-l1') + 1, at('req-r1') + 1)) {
    assert.equal(live.apply(ev).reply, undefined);
  }
  assert.deepEqual(live.pendingPermissions().map((p) => p.requestId), ['req-r1']);
  html = renderLive(live.pieces, true);
  assert.match(html, /data-perm="session" data-request="req-r1"/);
  assert.doesNotMatch(html, /data-perm="project" data-request="req-r1"/);
  assert.doesNotMatch(html.slice(html.indexOf('data-request="req-r1"')), /Always allow saves/);
  // Asked to save anyway (a stale page): allowed once, with nothing sent to a settings file.
  assert.equal(JSON.parse(live.answer('req-r1', true, 'project')).response.response.updatedPermissions, undefined);

  // "Allow for this session" on the same card still rewrites to session; plain Allow sends nothing.
  for (const [scope, want] of [
    ['session', [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git tag *' }], behavior: 'allow', destination: 'session' }]],
    ['once', undefined],
    [false, undefined],
  ]) {
    const one = new LiveChat();
    one.apply(events[at('req-l1')]);
    assert.deepEqual(JSON.parse(one.answer('req-l1', true, scope)).response.response.updatedPermissions, want, String(scope));
    assert.doesNotMatch(renderLive(one.pieces, true), /saved to/);
  }

  // A plan card never offers it, even if the request were to carry a rule.
  const plan = new LiveChat();
  plan.apply({
    type: 'control_request',
    request_id: 'p',
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Do it.' }, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' }] },
  });
  assert.doesNotMatch(renderLive(plan.pieces, true), /data-perm="project"/);
});

test('ClaudeChat writes the Always allow reply to the process', async () => {
  const { chat, spawns } = makeChat();
  chat.send('Run git tag first-tag.');
  await tick();
  const child = spawns[0].child;
  child.say(readStream('local-settings-rule.jsonl').find((e) => e.request_id === 'req-l1' && e.type === 'control_request'));
  assert.equal(chat.answer('req-l1', true, 'project'), true);
  const reply = child.controls().find((m) => m.type === 'control_response');
  assert.deepEqual(reply.response.response.updatedPermissions, [
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git tag *' }], behavior: 'allow', destination: 'localSettings' },
  ]);
  assert.equal(chat.answer('req-l1', true, 'project'), false, 'answered once');
  assert.equal(chat.status.mode, 'ask', 'the mode stays');
});

test('the picker follows the mode Claude Code switches to: a session grant, an approved plan, or what init reports', async () => {
  // "Allow for this session" with Accept edits: the picker says so at once, and the process is not restarted for it.
  const a = makeChat();
  a.chat.send('Write a note.');
  await tick();
  const aChild = a.spawns[0].child;
  const events = readStream('session-permissions.jsonl');
  aChild.say(events.find((e) => e.request_id === 'req-w1'));
  assert.equal(a.chat.status.mode, 'ask');
  assert.equal(a.chat.answer('req-w1', true, true), true);
  assert.equal(a.chat.status.mode, 'acceptEdits');
  assert.equal(chatStateMessage(a.chat.status, 'ask').mode, 'acceptEdits', 'the page is told the new mode');
  aChild.say(result());
  await tick();
  await tick();
  assert.equal(aChild.ended, false, 'already in acceptEdits: no restart');
  // Picking "Ask me" again does restart it: the session grants go with the process.
  a.chat.setMode('ask');
  await tick();
  assert.equal(aChild.ended, true);

  // An approved plan: Claude Code leaves plan mode for default (doc section 6a), so the picker says "Ask me".
  const b = makeChat({ mode: 'plan' });
  b.chat.send('Plan a greeting module.');
  await tick();
  const bChild = b.spawns[0].child;
  bChild.say(...readStream('plan.jsonl'));
  assert.equal(b.chat.status.mode, 'plan');
  b.chat.answer('req-plan', true);
  assert.equal(b.chat.status.mode, 'ask');
  bChild.say(result());
  await tick();
  b.chat.send('Go on.');
  await tick();
  bChild.say({ type: 'system', subtype: 'init', session_id: 'sess-0003', permissionMode: 'default' });
  assert.equal(b.chat.status.mode, 'ask');
  assert.equal(bChild.ended, false, 'no restart: the process is already in default');
  assert.equal(b.spawns.length, 1);

  // A plan not approved stays in plan mode.
  const c = makeChat({ mode: 'plan' });
  c.chat.send('Plan it.');
  await tick();
  c.spawns[0].child.say(...readStream('plan.jsonl'));
  c.chat.answer('req-plan', false);
  assert.equal(c.chat.status.mode, 'plan');

  // init is the CLI's word on it, whatever changed it; a mode the picker has no entry for leaves the picker alone.
  const d = makeChat();
  d.chat.send('hi');
  await tick();
  const dChild = d.spawns[0].child;
  dChild.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'default' });
  assert.equal(d.chat.status.mode, 'ask');
  dChild.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'auto' });
  assert.equal(d.chat.status.mode, 'auto');
  dChild.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'dontAsk' });
  assert.equal(d.chat.status.mode, 'auto');
  assert.ok(d.logs.some((l) => /now in dontAsk mode/.test(l)));

  // Decline-prompts runs as default too: an init saying default keeps it.
  const e = makeChat({ mode: 'deny' });
  e.chat.send('hi');
  await tick();
  e.spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'default' });
  assert.equal(e.chat.status.mode, 'deny');

  // A mode the user picked during the turn wins over one the CLI switched to: it restarts into it after the turn.
  const f = makeChat();
  f.chat.send('Write a note.');
  await tick();
  const fChild = f.spawns[0].child;
  fChild.say(events.find((ev) => ev.request_id === 'req-w1'));
  f.chat.setMode('plan');
  f.chat.answer('req-w1', true, true);
  assert.equal(f.chat.status.mode, 'plan');
  fChild.say(result());
  await tick();
  await tick();
  assert.equal(fChild.ended, true, 'restarted into the mode the user picked');

  assert.equal(pickerMode('acceptEdits', 'ask'), 'acceptEdits');
  assert.equal(pickerMode('default', 'deny'), 'deny');
  assert.equal(pickerMode('default', 'plan'), 'ask');
  assert.equal(pickerMode('bypassPermissions', 'ask'), undefined);

  // A CLI mode named as the picker names it (SA-313): `default` is Ask me unless the picker is on Decline prompts.
  assert.equal(cliModeName('auto'), 'Auto');
  assert.equal(cliModeName('acceptEdits'), 'Accept edits');
  assert.equal(cliModeName('default'), 'Ask me');
  assert.equal(cliModeName('default', 'deny'), 'Decline prompts');
  assert.equal(cliModeName('bypassPermissions'), 'bypassPermissions');
});

test('the next process starts in the newest mode, but for one an "Allow for this session" grant switched to, which ends with its process', async () => {
  const events = readStream('session-permissions.jsonl');
  const modeArg = (spawn) => spawn.args[spawn.args.indexOf('--permission-mode') + 1];
  const grantAcceptEdits = async (h) => {
    h.chat.send('Write a note.');
    await tick();
    const child = h.spawns.at(-1).child;
    child.say(events.find((e) => e.request_id === 'req-w1'));
    h.chat.answer('req-w1', true, true);
    assert.equal(h.chat.status.mode, 'acceptEdits');
    return child;
  };

  // End chat during the turn: the picker shows Accept edits while the process finishes, then goes back to "Ask me".
  const a = makeChat();
  const aChild = await grantAcceptEdits(a);
  const done = a.chat.end();
  assert.equal(a.chat.status.mode, 'acceptEdits', 'the process still runs in Accept edits');
  aChild.say(result());
  await done;
  assert.equal(a.chat.status.mode, 'ask');
  assert.ok(a.logs.some((l) => /Back to the picked mode, ask/.test(l)));

  // The process exits on its own and the next message starts another: back in "Ask me", the grant gone with it.
  const b = makeChat();
  const bChild = await grantAcceptEdits(b);
  bChild.say(result());
  await tick();
  bChild.emit('exit', 0, null);
  assert.equal(b.chat.status.mode, 'ask');
  b.chat.send('Another note.');
  await tick();
  assert.equal(b.spawns.length, 2);
  assert.equal(modeArg(b.spawns[1]), 'default');
  assert.equal(b.chat.status.mode, 'ask');

  // A mode the user picks while the grant's mode is shown is theirs, and the next process starts in it.
  const c = makeChat();
  const cChild = await grantAcceptEdits(c);
  c.chat.setMode('acceptEdits');
  cChild.say(result());
  await tick();
  assert.equal(cChild.ended, false, 'picking the mode it is already in restarts nothing');
  cChild.emit('exit', 0, null);
  c.chat.send('Another note.');
  await tick();
  assert.equal(modeArg(c.spawns[1]), 'acceptEdits');
  assert.equal(c.chat.status.mode, 'acceptEdits');

  // An approved plan leaves plan mode for the next process too (SA-829).
  const d = makeChat({ mode: 'plan' });
  d.chat.send('Plan a greeting module.');
  await tick();
  const dChild = d.spawns[0].child;
  dChild.say(...readStream('plan.jsonl'));
  d.chat.answer('req-plan', true);
  assert.equal(d.chat.status.mode, 'ask');
  dChild.say(result());
  await tick();
  dChild.emit('exit', 0, null);
  assert.equal(d.chat.status.mode, 'ask');
  d.chat.send('Next task.');
  await tick();
  assert.equal(modeArg(d.spawns[1]), 'default');

  // Decline-prompts comes back with its declining: a card in the next process is answered at once.
  const e = makeChat({ mode: 'deny' });
  e.chat.send('hi');
  await tick();
  const eChild = e.spawns[0].child;
  eChild.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'auto' });
  assert.equal(e.chat.status.mode, 'auto');
  eChild.say(result());
  await tick();
  eChild.emit('exit', 0, null);
  assert.equal(e.chat.status.mode, 'deny');
  e.chat.send('again');
  await tick();
  e.spawns[1].child.say({ type: 'control_request', request_id: 'r-d', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_d' } });
  assert.deepEqual(e.spawns[1].child.controls(), [JSON.parse(denyLine('r-d', DENY_MESSAGE))]);
});

test('a card never hangs the turn: Stop, ending the chat, switching to decline, or the process exiting resolves it', async () => {
  const ask = (child, id, tool = 'Bash') =>
    child.say({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input: { command: `echo ${id}` }, tool_use_id: `toolu_${id}` } });

  // Stop: every open card is denied, in order, before the interrupt.
  const a = makeChat();
  a.chat.send('two calls');
  await tick();
  const aChild = a.spawns[0].child;
  ask(aChild, 'r1');
  ask(aChild, 'r2');
  assert.equal(a.chat.status.awaiting, 2);
  assert.equal(chatStateMessage(a.chat.status, 'ask').awaiting, 2);
  assert.deepEqual(aChild.controls(), []);
  a.chat.interrupt();
  assert.deepEqual(
    aChild.controls().map((c) => c.response?.request_id ?? c.request.subtype),
    ['r1', 'r2', 'interrupt'],
  );
  assert.ok(aChild.controls().slice(0, 2).every((c) => c.response.response.behavior === 'deny' && c.response.response.message === STOP_DENY_MESSAGE));
  assert.equal(a.chat.status.awaiting, undefined);
  assert.match(renderLive(a.chat.live.pieces, true), /Denied\. Stopped before it was answered/);
  assert.equal(a.chat.answer('r1', true), false, 'too late to answer');

  // The tab closes (end): open cards are denied, the reply finishes, then the process exits.
  const b = makeChat();
  b.chat.send('one call');
  await tick();
  const bChild = b.spawns[0].child;
  ask(bChild, 'r1', 'Write');
  const done = b.chat.end();
  assert.deepEqual(bChild.controls(), [JSON.parse(denyLine('r1', ENDED_DENY_MESSAGE))]);
  assert.equal(bChild.ended, false, 'the reply still finishes');
  bChild.say(result());
  await done;
  assert.equal(bChild.ended, true);

  // Window close (dispose) mid-card: denied at once, then the usual grace and interrupt.
  const c = makeChat();
  c.chat.send('one call');
  await tick();
  const cChild = c.spawns[0].child;
  ask(cChild, 'r1');
  const cDone = c.chat.dispose(20, 1000);
  assert.deepEqual(cChild.controls()[0], JSON.parse(denyLine('r1', ENDED_DENY_MESSAGE)));
  await cDone;
  assert.equal(cChild.ended, true);

  // Switching to decline-prompts denies an open card and changes no process; back to "Ask me" asks again.
  const d = makeChat();
  d.chat.send('one call');
  await tick();
  const dChild = d.spawns[0].child;
  ask(dChild, 'r1');
  d.chat.setMode('deny');
  assert.deepEqual(dChild.controls(), [JSON.parse(denyLine('r1', DENY_MESSAGE))]);
  ask(dChild, 'r2');
  assert.deepEqual(dChild.controls().at(-1), JSON.parse(denyLine('r2', DENY_MESSAGE)));
  d.chat.setMode('ask');
  ask(dChild, 'r3');
  assert.equal(dChild.controls().length, 2, 'asks the user again');
  assert.equal(d.chat.answer('r3', true), true);
  assert.equal(dChild.controls().at(-1).response.response.behavior, 'allow');
  dChild.say(result());
  await tick();
  await tick();
  assert.equal(dChild.ended, false, 'same --permission-mode: no restart');
  assert.equal(d.spawns.length, 1);

  // The process exits with a card open: it is closed, says why, and nothing is written.
  const e = makeChat();
  e.chat.send('one call');
  await tick();
  const eChild = e.spawns[0].child;
  ask(eChild, 'r1');
  eChild.emit('exit', 1, null);
  assert.equal(e.chat.status.awaiting, undefined);
  assert.equal(e.chat.status.busy, false);
  assert.deepEqual(eChild.controls(), []);
  assert.match(renderLive(e.chat.live.pieces, false), /Denied\. Claude Code exited before it was answered/);
});

// ---- A subagent's card outlives the turn (doc section 6, SA-892)

const agentCards = readStream('background-agent-cards.jsonl');
const [AGENT, FORK_AGENT] = ['a0000000000000001', 'a0000000000000002'];
const agentAsk = agentCards.find((e) => e.request_id === 'req-agent');
const forkAsk = agentCards.find((e) => e.request_id === 'req-fork');
const [agentStarted, forkStarted] = agentCards.filter((e) => e.subtype === 'task_started');
const agentWithdrawn = agentCards.find((e) => e.type === 'control_cancel_request');
const agentStopped = agentCards.find((e) => e.subtype === 'task_notification');
const forkStopped = { ...agentStopped, task_id: FORK_AGENT, run_id: forkStarted.run_id };
/** What the main session itself asks: the same request with no `agent_id`. */
const mainAsk = { type: 'control_request', request_id: 'req-main', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' }, tool_use_id: 'toolu_M1' } };
const waitingIds = (live) => live.pendingPermissions().map((c) => c.requestId);
const cardWhy = (live, id) => live.pieces.find((p) => p.kind === 'permission' && p.requestId === id)?.why;

/** A chat whose first turn has started both agents, with `asks` on cards; `over`: and ended. */
async function askingChat(asks, over = true, overrides = {}) {
  const made = makeChat(overrides);
  made.chat.send('start the agents');
  await tick();
  made.child = made.spawns[0].child;
  made.child.say(agentStarted, forkStarted, ...asks);
  if (over) {
    made.child.say(result());
    await tick();
  }
  return made;
}

test("a turn's end leaves a subagent's permission card and a fork's question card; the main session's closes", async () => {
  for (const end of [result(), result({ is_error: true, subtype: 'success', result: 'API Error: made up' })]) {
    const { chat, child } = await askingChat([mainAsk, agentAsk, forkAsk], false);
    assert.equal(chat.status.awaiting, 3);
    child.say(end);
    await tick();
    assert.deepEqual(waitingIds(chat.live), ['req-agent', 'req-fork']);
    assert.equal(cardWhy(chat.live, 'req-main'), 'The turn ended before it was answered.');
    // The turn is over, and the chat says that it waits for the user.
    assert.equal(chat.status.busy, false);
    assert.equal(chatStateMessage(chat.status, 'ask').awaiting, 2);
    // Another turn runs beside them.
    chat.send('and another thing');
    await tick();
    assert.deepEqual(child.users(), ['start the agents', 'and another thing'], 'sent at once');
    child.say(result());
    await tick();
    assert.deepEqual(waitingIds(chat.live), ['req-agent', 'req-fork']);
    assert.deepEqual(child.controls(), [], 'nothing answered for the user');
    // The answers go to the agents.
    assert.equal(chat.answer('req-agent', true), true);
    assert.equal(chat.answerQuestions('req-fork', [{ options: [1] }]), true);
    assert.deepEqual(
      child.controls().map((c) => [c.response.request_id, c.response.response.behavior]),
      [['req-agent', 'allow'], ['req-fork', 'allow']],
    );
    assert.deepEqual(child.controls()[1].response.response.updatedInput.answers, { 'Which colour?': 'Blue' });
    assert.equal(chat.status.awaiting, undefined);
  }
});

test("a card of the main session that waits behind a subagent's shows once that one is answered", async () => {
  const { chat, child } = await askingChat([agentAsk]);
  chat.send('run a command');
  await tick();
  child.say(mainAsk);
  let html = renderLive(chat.live.pieces, true);
  assert.match(html, /data-perm="allow" data-request="req-agent"/);
  assert.doesNotMatch(html, /data-perm="allow" data-request="req-main"/);
  assert.match(html, /Waiting: answer the request above first/);
  assert.equal(chat.answer('req-main', true), false, 'not before the one above it');
  assert.equal(chat.answer('req-agent', false), true);
  html = renderLive(chat.live.pieces, true);
  assert.match(html, /data-perm="allow" data-request="req-main"/);
  assert.equal(chat.answer('req-main', true), true);
  assert.deepEqual(child.controls().map((c) => [c.response.request_id, c.response.response.behavior]), [['req-agent', 'deny'], ['req-main', 'allow']]);
});

test("a log read leaves a subagent's card while it waits, and drops it once it is answered", async () => {
  const { chat } = await askingChat([agentAsk]);
  chat.live.forget('');
  assert.deepEqual(waitingIds(chat.live), ['req-agent']);
  chat.answer('req-agent', true);
  assert.equal(chat.live.forget(''), true);
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'permission'));
});

test("a subagent's card closes when Claude Code withdraws it, or says that this agent ended", async () => {
  // Withdrawn, as when the agent is stopped: nothing is written, and it says why. The other one stays.
  const a = await askingChat([agentAsk, forkAsk]);
  a.child.say(agentWithdrawn, agentStopped);
  assert.deepEqual(waitingIds(a.chat.live), ['req-fork']);
  assert.equal(cardWhy(a.chat.live, 'req-agent'), 'What asked for it was stopped first.');
  assert.equal(a.chat.answer('req-agent', true), false);
  assert.deepEqual(a.child.controls(), []);

  // The notification alone does too, whatever its status, but only for the agent's own card: a background subagent goes
  // on when the one that started it has ended.
  for (const [status, why] of [['stopped', 'What asked for it was stopped first.'], ['killed', 'What asked for it was stopped first.'], ['completed', 'The subagent that asked ended first.'], ['failed', 'The subagent that asked ended first.']]) {
    const b = await askingChat([agentAsk, forkAsk]);
    b.child.say({ ...agentStopped, task_id: 'a00000000000parent', status });
    assert.deepEqual(waitingIds(b.chat.live), ['req-agent', 'req-fork'], status);
    const changes = b.changes();
    b.child.say({ ...forkStopped, status });
    assert.deepEqual(waitingIds(b.chat.live), ['req-agent'], status);
    assert.equal(cardWhy(b.chat.live, 'req-fork'), why);
    assert.ok(b.changes() > changes, 'the page is told');
  }
});

test("a resumed agent's card outlives the late notice of its earlier run, and closes on its own run's", async () => {
  // Sent a message once it had ended, the agent runs again under the same task id. A run started by a message queued
  // before has the launch's tool_use_id too, so only run_id tells the notices apart.
  const again = { ...agentStarted, run_id: 'run-9' };
  const late = { ...agentStopped, status: 'completed' };
  for (const [starts, notice] of [
    [[again], late],
    // With a run missing on either side they can't be told apart, and the card stays: nothing else is known of it.
    [[again], { ...late, run_id: undefined }],
    [[{ ...again, run_id: undefined }], late],
    [[{ ...again, run_id: undefined }], { ...late, run_id: undefined }],
  ]) {
    const { chat, child } = await askingChat([...starts, agentAsk]);
    child.say(notice);
    assert.deepEqual(waitingIds(chat.live), ['req-agent']);
    assert.equal(chat.answer('req-agent', true), true);
    assert.deepEqual(child.controls().map((c) => [c.response.request_id, c.response.response.behavior]), [['req-agent', 'allow']]);
  }
  const own = await askingChat([again, agentAsk]);
  own.child.say(late, { ...late, run_id: 'run-9' });
  assert.deepEqual(waitingIds(own.chat.live), []);
  assert.equal(cardWhy(own.chat.live, 'req-agent'), 'The subagent that asked ended first.');
});

test('with Remote Control on, a withdrawn card says it was answered there, unless its agent was stopped', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const live = new LiveChat();
  live.remoteOn = () => true;
  live.apply(agentStarted);
  live.apply(agentAsk);
  live.apply(agentWithdrawn);
  assert.equal(cardWhy(live, 'req-agent'), 'Answered through Remote Control.');
  // The agent's own notification, right after: it was stopped. Another's says nothing about it.
  live.apply(forkStopped);
  // Nor does that of an earlier run of it.
  live.apply({ ...agentStopped, run_id: 'run-0' });
  assert.equal(cardWhy(live, 'req-agent'), 'Answered through Remote Control.');
  assert.equal(live.apply(agentStopped).changed, true);
  assert.equal(cardWhy(live, 'req-agent'), 'What asked for it was stopped first.');

  // Answered there, and the agent ended or was stopped only later.
  for (const [status, ms] of [['completed', 0], ['stopped', 60_000]]) {
    const later = new LiveChat();
    later.remoteOn = () => true;
    later.apply(agentStarted);
    later.apply(agentAsk);
    later.apply(agentWithdrawn);
    t.mock.timers.setTime(Date.now() + ms);
    later.apply({ ...agentStopped, status });
    assert.equal(cardWhy(later, 'req-agent'), 'Answered through Remote Control.', status);
  }
});

test("Stop during a turn, End chat, Decline prompts, a restart and Claude Code exiting each close a subagent's card", async () => {
  const deny = (id, message) => JSON.parse(denyLine(id, message));

  const stop = await askingChat([agentAsk], false);
  stop.chat.interrupt();
  assert.deepEqual(stop.child.controls()[0], deny('req-agent', STOP_DENY_MESSAGE));
  assert.equal(stop.child.controls()[1].request.subtype, 'interrupt');

  // With no turn running there is nothing to stop.
  const idle = await askingChat([agentAsk]);
  idle.chat.interrupt();
  assert.deepEqual(waitingIds(idle.chat.live), ['req-agent']);
  assert.deepEqual(idle.child.controls(), []);

  const ended = await askingChat([agentAsk]);
  const done = ended.chat.end();
  assert.deepEqual(ended.child.controls(), [deny('req-agent', ENDED_DENY_MESSAGE)]);
  await done;
  assert.equal(cardWhy(ended.chat.live, 'req-agent'), 'The chat was ended before it was answered.');

  const declined = await askingChat([agentAsk]);
  declined.chat.setMode('deny');
  assert.deepEqual(declined.child.controls(), [deny('req-agent', DENY_MESSAGE)]);
  assert.equal(declined.spawns.length, 1);

  // A mode that takes a new process: denied while the old one still reads, since it can't be answered afterwards.
  const restarted = await askingChat([agentAsk]);
  restarted.chat.setMode('acceptEdits');
  assert.deepEqual(restarted.child.controls(), [deny('req-agent', RESTART_DENY_MESSAGE)]);
  assert.equal(cardWhy(restarted.chat.live, 'req-agent'), 'Claude Code was restarted before it was answered.');
  assert.equal(restarted.chat.answer('req-agent', true), false);

  // The same after a turn: the card stays until the turn is over.
  const later = await askingChat([agentAsk], false);
  later.chat.setMode('acceptEdits');
  assert.deepEqual(waitingIds(later.chat.live), ['req-agent']);
  later.child.say(result());
  assert.deepEqual(later.child.controls(), [deny('req-agent', RESTART_DENY_MESSAGE)]);

  const exited = await askingChat([agentAsk]);
  exited.child.emit('exit', 1, null);
  assert.equal(exited.chat.status.awaiting, undefined);
  assert.equal(cardWhy(exited.chat.live, 'req-agent'), 'Claude Code exited before it was answered.');
});

test('a card shows what the call does: the command, the file and its content or diff, or the input', () => {
  assert.match(permissionDetail('Bash', { command: 'rm -rf <out>' }), /<pre class="perm-pre">rm -rf &lt;out&gt;<\/pre>/);
  const write = permissionDetail('Write', { file_path: '/work/a.txt', content: Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') });
  assert.match(write, /\/work\/a\.txt/);
  assert.match(write, /Writes 30 lines/);
  assert.match(write, /line 12\n… 18 more lines/);
  const edit = permissionDetail('Edit', { file_path: '/work/b.txt', old_string: 'helo', new_string: 'hello\nworld' });
  assert.match(edit, /−1 \+2 lines/);
  assert.match(edit, /- helo\n\+ hello\n\+ world/);
  assert.match(permissionDetail('MultiEdit', { file_path: '/work/c.txt', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] }), /2 edits/);
  assert.match(permissionDetail('WebFetch', { url: 'https://example.com/x' }), /https:\/\/example\.com\/x/);
  assert.match(permissionDetail('mcp__thing__do', { target: 'x', count: 2 }), /&quot;target&quot;: &quot;x&quot;/);
  assert.equal(permissionDetail('Mystery', {}), '');
  assert.doesNotThrow(() => permissionDetail('Edit', { file_path: 3, old_string: null }));
});

// ---------- one-shot runs: the keep-warm ping (SA-34, keep-alive doc section 9) ----------

const pingFixture = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'ping.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const pingUsage = {
  messageId: 'msg_P',
  model: 'claude-haiku-test',
  input: 2,
  cacheRead: 51969,
  cacheWrite: 469,
  cacheWrite5m: 0,
  cacheWrite1h: 469,
  output: 4,
};

test("a request's usage: cache read and write with the TTL split; unknown fields skipped, odd counts read as 0", () => {
  const asst = pingFixture.find((e) => e.type === 'assistant');
  assert.deepEqual(requestUsage(asst.message), pingUsage);
  assert.deepEqual(new LiveChat().apply(asst).request, pingUsage, 'apply hands the usage back with the event');
  assert.equal(requestUsage({ id: 'msg_X', content: [] }), undefined, 'no usage, no request');
  for (const bad of [undefined, null, 'x', 3, [], { usage: 'x' }, { usage: [] }]) {
    assert.equal(requestUsage(bad), undefined);
  }
  assert.deepEqual(requestUsage({ usage: { input_tokens: '5', cache_read_input_tokens: -1, cache_creation_input_tokens: NaN, cache_creation: 'x', output_tokens: 3 } }), {
    messageId: undefined,
    model: undefined,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    output: 3,
  });
  // The existing turn fixture's assistant events, which carry only input and output, still parse.
  assert.deepEqual(
    fixture.filter((e) => e.type === 'assistant' && !e.parent_tool_use_id).map((e) => requestUsage(e.message)?.output),
    [6, 30, undefined, undefined],
  );
});

test('extra arguments go after chatArgs; declineAll answers every request at once, in any mode, and never shows a card', async () => {
  const turns = [];
  const inits = [];
  const { chat, spawns } = makeChat({
    mode: 'ask',
    extraArgs: ['--no-session-persistence', '--permission-mode', 'dontAsk'],
    declineAll: 'no tools here',
    onInit: (i) => inits.push(i),
    onTurnEnd: (t) => turns.push(t),
  });
  chat.send('ping');
  await tick();
  const { child, args } = spawns[0];
  assert.deepEqual(args, [...chatArgs('sess-0001', 'ask'), '--no-session-persistence', '--permission-mode', 'dontAsk']);

  child.say({ type: 'system', subtype: 'init', model: 'claude-haiku-test', permissionMode: 'dontAsk' });
  assert.deepEqual(inits, [{ permissionMode: 'dontAsk', model: 'claude-haiku-test' }]);
  child.say({ type: 'control_request', request_id: 'r-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1' } });
  assert.deepEqual(child.controls(), [JSON.parse(denyLine('r-1', 'no tools here'))]);
  // In "Ask me" this would be a card; the plan too is declined.
  child.say({ type: 'control_request', request_id: 'r-2', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: {} } });
  assert.deepEqual(child.controls().at(-1), JSON.parse(denyLine('r-2', 'no tools here')));
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'permission'), 'no card');
  assert.equal(chat.status.awaiting, undefined);
  assert.match(renderLive(chat.live.pieces, true), /Declined Bash: this run takes no tool calls/);

  // Two requests: one sends an event per content block (the last usage wins), and one with no usage is left out.
  child.say(
    { type: 'assistant', message: { id: 'msg_1', model: 'm', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 1, cache_read_input_tokens: 10, output_tokens: 1 } } },
    { type: 'assistant', message: { id: 'msg_1', model: 'm', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }], usage: { input_tokens: 1, cache_read_input_tokens: 10, output_tokens: 9 } } },
    { type: 'assistant', parent_tool_use_id: 'toolu_T', message: { id: 'msg_sub', usage: { input_tokens: 99 } } },
    { type: 'assistant', message: { id: 'msg_2', content: [] } },
    { type: 'assistant', message: { id: 'msg_3', model: 'm', content: [{ type: 'text', text: 'b' }], usage: { cache_creation_input_tokens: 5, output_tokens: 2 } } },
    result(),
  );
  await tick();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].model, 'claude-haiku-test');
  assert.equal(turns[0].cost, 0.01);
  assert.deepEqual(
    turns[0].requests.map((r) => [r.messageId, r.cacheRead, r.cacheWrite, r.output]),
    [
      ['msg_1', 10, 0, 9],
      ['msg_3', 0, 5, 2],
    ],
    "a subagent's requests are not the turn's",
  );

  // The next turn starts its own list; the model stays the process's.
  chat.send('again');
  await tick();
  child.say(result());
  await tick();
  assert.deepEqual(turns[1].requests, []);
  assert.equal(turns[1].model, 'claude-haiku-test');
});

test('without the new options the chat is as before: no extra arguments, and "Ask me" still shows a card', async () => {
  const { chat, spawns } = makeChat();
  chat.send('hi');
  await tick();
  assert.deepEqual(spawns[0].args, chatArgs('sess-0001', 'ask'));
  spawns[0].child.say({ type: 'control_request', request_id: 'r-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
  assert.equal(chat.status.awaiting, 1);
  assert.deepEqual(spawns[0].child.controls(), []);
});

function oneShot(overrides = {}) {
  const { spawns, spawn } = fakeSpawner();
  const logs = [];
  const done = runOneShot({
    sessionId: 'sess-0001',
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn,
    log: (l) => logs.push(l),
    text: 'Keep-alive ping. Reply with only: ok',
    ...overrides,
  });
  return { spawns, logs, done };
}

test('a one-shot ping: chatArgs plus the no-persist arguments, one turn, then the process ends; model and usage come back', async () => {
  const { spawns, done } = oneShot();
  await tick();
  assert.equal(spawns.length, 1);
  const { child, args, cwd } = spawns[0];
  assert.equal(cwd, '/work/demo');
  assert.deepEqual(args.slice(-ONE_SHOT_ARGS.length), [...ONE_SHOT_ARGS]);
  assert.deepEqual(args.slice(0, -ONE_SHOT_ARGS.length), chatArgs('sess-0001', 'deny'));
  assert.deepEqual(ONE_SHOT_ARGS, ['--no-session-persistence', '--max-turns', '1', '--permission-mode', 'dontAsk']);
  assert.deepEqual(child.users(), ['Keep-alive ping. Reply with only: ok']);
  assert.equal(child.ended, false, 'stdin stays open until the result');

  child.say(...pingFixture);
  const r = await done;
  assert.equal(child.ended, true, 'the process was ended after its one turn');
  assert.equal(r.ok, true);
  assert.equal(r.turn.model, 'claude-haiku-test');
  assert.ok(Math.abs(r.turn.cost - 0.0058) < 1e-12, 'the turn cost, not total_cost_usd');
  assert.equal(r.turn.durationMs, 1900);
  assert.deepEqual(r.turn.requests, [pingUsage]);
  assert.equal(spawns.length, 1);
  assert.deepEqual(child.users(), ['Keep-alive ping. Reply with only: ok'], 'one turn only');
});

test('file checkpoints: every chat process, new or resumed, restarted or not, starts with the env; a one-shot run without', async () => {
  assert.deepEqual(FILE_CHECKPOINT_ENV, { CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1' });

  // A new session, then a restart after a mode change (which resumes it).
  const fresh = makeChat({ sessionId: undefined });
  fresh.chat.send('one');
  await tick();
  assert.equal(fresh.spawns.length, 1);
  assert.deepEqual(fresh.spawns[0].env, FILE_CHECKPOINT_ENV);
  fresh.spawns[0].child.say(...newSessionStream);
  await tick();
  fresh.chat.setMode('plan');
  await tick();
  await tick();
  fresh.chat.send('two');
  await tick();
  await tick();
  assert.equal(fresh.spawns.length, 2);
  assert.ok(fresh.spawns[1].args.includes('--resume'));
  assert.deepEqual(fresh.spawns[1].env, FILE_CHECKPOINT_ENV, 'a restart gets it again');
  fresh.spawns[1].child.say(result());
  await tick();
  await fresh.chat.end(50);

  // A resumed session.
  const resumed = makeChat();
  resumed.chat.send('hi');
  await tick();
  assert.deepEqual(resumed.spawns[0].env, FILE_CHECKPOINT_ENV);
  resumed.spawns[0].child.say(result());
  await tick();
  await resumed.chat.end(50);

  // fileCheckpoints: false spawns with no env argument at all.
  const off = makeChat({ fileCheckpoints: false });
  off.chat.send('hi');
  await tick();
  assert.equal(off.spawns[0].env, undefined);
  off.spawns[0].child.say(result());
  await tick();
  await off.chat.end(50);

  // A one-shot run (keep-warm's path) makes no edits: no env.
  const { spawns, done } = oneShot();
  await tick();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].env, undefined);
  spawns[0].child.say(...pingFixture);
  assert.equal((await done).ok, true);
});

test('chatEnv adds a variable to the inherited env, keeps a user\'s own value and every other variable, and changes nothing it was given', () => {
  const base = { PATH: '/bin', CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1' };
  const env = chatEnv(base, FILE_CHECKPOINT_ENV, 'linux');
  assert.deepEqual(env, { PATH: '/bin', CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1', CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1' });
  assert.deepEqual(base, { PATH: '/bin', CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1' }, 'base is not changed');

  // The user's own value wins, even 0.
  assert.equal(chatEnv({ CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '0' }, FILE_CHECKPOINT_ENV, 'linux').CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING, '0');
  // An unset (undefined) entry is not a user's value.
  assert.equal(chatEnv({ CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: undefined }, FILE_CHECKPOINT_ENV, 'linux').CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING, '1');

  // Names ignore case on Windows only.
  const win = chatEnv({ Claude_Code_Enable_Sdk_File_Checkpointing: '0' }, FILE_CHECKPOINT_ENV, 'win32');
  assert.deepEqual(win, { Claude_Code_Enable_Sdk_File_Checkpointing: '0' });
  const posix = chatEnv({ Claude_Code_Enable_Sdk_File_Checkpointing: '0' }, FILE_CHECKPOINT_ENV, 'linux');
  assert.equal(posix.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING, '1');
});

test('a one-shot run that asks for a tool is denied at once and never waits on a card', async () => {
  const { spawns, done } = oneShot();
  await tick();
  const { child } = spawns[0];
  child.say(
    pingFixture[0],
    { type: 'control_request', request_id: 'req-7', request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: '/work/demo/a.txt' }, tool_use_id: 'toolu_R' } },
    { type: 'control_request', request_id: 'req-8', request: { subtype: 'some_future_request' } },
  );
  assert.deepEqual(child.controls()[0], JSON.parse(denyLine('req-7', ONE_SHOT_DENY_MESSAGE)));
  assert.equal(child.controls()[1].response.subtype, 'error');
  child.say({ type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['Reached maximum number of turns (1)'], model_usage_since_last_result: { m: { costUSD: 0.002 } } });
  const r = await done;
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Reached maximum number of turns (1)');
  assert.equal(r.turn.cost, 0.002, 'a failed ping still says what it cost');
  assert.equal(r.model, 'claude-haiku-test');
  assert.equal(child.ended, true);
});

test('a one-shot run stops when checkInit refuses the model, when it times out, or when the CLI fails', async () => {
  // The wrong model: the turn is interrupted and the process ends.
  const a = oneShot({ checkInit: (init) => (init.model === 'claude-opus-test' ? undefined : `Runs on ${init.model}, not the session's model.`) });
  await tick();
  const aChild = a.spawns[0].child;
  aChild.say(pingFixture[0]);
  const ra = await a.done;
  assert.deepEqual(ra, { ok: false, error: "Runs on claude-haiku-test, not the session's model.", model: 'claude-haiku-test' });
  assert.deepEqual(aChild.controls().map((c) => c.request?.subtype), ['interrupt']);
  assert.equal(aChild.ended, true);

  // No result in time.
  const b = oneShot({ timeoutMs: 20 });
  await tick();
  const rb = await b.done;
  assert.equal(rb.ok, false);
  assert.match(rb.error, /^No reply within 0s\.$/);
  assert.equal(b.spawns[0].child.ended, true);

  // The CLI cannot be found.
  const c = oneShot({ launch: () => ({ error: 'Claude Code was not found.' }) });
  assert.deepEqual(await c.done, { ok: false, error: 'Claude Code was not found.', model: undefined });
  assert.equal(c.spawns.length, 0);

  // spawn throws (a .cmd shim without a shell).
  const d = oneShot({
    spawn: () => {
      throw new Error('spawn EINVAL');
    },
  });
  assert.deepEqual(await d.done, { ok: false, error: 'Could not start Claude Code: spawn EINVAL', model: undefined });

  // The process dies mid-turn.
  const e = oneShot();
  await tick();
  const eChild = e.spawns[0].child;
  eChild.say(pingFixture[0]);
  eChild.emit('exit', 3, null);
  const re = await e.done;
  assert.equal(re.ok, false);
  assert.match(re.error, /Claude Code stopped in the middle of the turn \(exit code 3\)/);
  assert.equal(re.model, 'claude-haiku-test');

  // Nothing to send.
  assert.deepEqual(await runOneShot({ sessionId: 's', launch: () => ({ error: 'x' }), spawn: () => assert.fail('no spawn'), log: () => {}, text: '  ' }), {
    ok: false,
    error: 'Nothing to send.',
  });
});

// ---------- Remote Control (SA-77) ----------

const rcFixture = readStream('remote-control.jsonl');
/** The fixture's line with `request_id` (in a control_response or a control_cancel_request) changed to `id`. */
const withRequestId = (ev, id) => (ev.type === 'control_response' ? { ...ev, response: { ...ev.response, request_id: id } } : { ...ev, request_id: id });
const rcLine = (subtype, pred = () => true) => rcFixture.find((e) => (e.type === subtype || e.subtype === subtype) && pred(e));
const remoteRequests = (child) => child.controls().filter((c) => c.type === 'control_request' && c.request.subtype === 'remote_control');

test('/rc and /remote-control are caught as the Remote Control button; other messages are not', () => {
  assert.equal(remoteCommand('/rc'), 'on');
  assert.equal(remoteCommand('  /remote-control  '), 'on');
  assert.equal(remoteCommand('/RC on'), 'on');
  assert.equal(remoteCommand('/rc My laptop'), 'on', 'a name, as the terminal takes one, still turns it on');
  assert.equal(remoteCommand('/rc off'), 'off');
  assert.equal(remoteCommand('/remote-control stop'), 'off');
  assert.equal(remoteCommand('/rcx'), undefined);
  assert.equal(remoteCommand('please run /rc'), undefined);
  assert.equal(remoteCommand('/rc\nand then more'), undefined, 'a message of several lines is a message');
  assert.equal(remoteCommand('/resume'), undefined);
  assert.deepEqual(JSON.parse(remoteControlLine('rc-1', true)), { type: 'control_request', request_id: 'rc-1', request: { subtype: 'remote_control', enabled: true } });
});

// ---------- /clear (SA-115) ----------

test('/clear and its aliases are caught, whatever follows them; other messages are not', () => {
  for (const text of ['/clear', '  /clear  ', '/CLEAR', '/reset', '/new', '/clear please', '/clear\nand then more']) {
    assert.equal(isClearCommand(text), true, JSON.stringify(text));
  }
  for (const text of ['/clearer', '/news', 'please /clear', 'clear', '/compact', '/rc', '']) {
    assert.equal(isClearCommand(text), false, JSON.stringify(text));
  }
});

test('a /clear stream: conversation_reset and the new session\'s init and empty result are read without trouble', () => {
  const live = new LiveChat();
  for (const ev of readStream('clear.jsonl')) {
    const r = live.apply(ev);
    if (ev.type === 'conversation_reset') {
      assert.equal(r.changed, false, 'conversation_reset is skipped');
    }
  }
  assert.ok(!live.pieces.some((p) => p.kind === 'notice'), JSON.stringify(live.pieces));
  assert.ok(live.pieces.some((p) => p.kind === 'text' && p.text === 'apple'), 'the reply before /clear is kept');
});

test('Remote Control stream: the reply, an error reply, bridge_state and control_cancel_request, from the fixture', () => {
  const live = new LiveChat();
  live.remoteOn = () => true;
  const results = rcFixture.map((ev) => live.apply(ev));
  // bridge_state is status; background_tasks_changed and post_turn_summary are skipped.
  assert.deepEqual(results[0], { changed: false, bridge: 'ready' });
  assert.deepEqual(results[1], { changed: false });
  assert.deepEqual(results[3], { changed: false, bridge: 'connected' });
  assert.deepEqual(results[10], { changed: false });
  const on = results[2].control;
  assert.equal(on.requestId, 'rc-on');
  assert.equal(on.ok, true);
  assert.equal(on.response.session_url, 'https://example.invalid/code/session-test-0007');
  assert.deepEqual(results[12].control, { requestId: 'rc-off', ok: true, response: undefined });
  assert.deepEqual(results[13].control, { requestId: 'rc-refused', ok: false, error: 'Remote Control is turned off for your organization.' });
  // The card the request raised was withdrawn: closed, never answered from here.
  assert.equal(results[7].changed, true);
  const card = live.pieces.find((p) => p.kind === 'permission');
  assert.equal(card.state, 'cancelled');
  assert.equal(live.pendingPermissions().length, 0);
  assert.equal(live.answer('req-rc-1', true), undefined, 'a withdrawn request is not answered');
  assert.match(renderLive(live.pieces, false), /perm-outcome cancelled[^]*Answered through Remote Control/);
  assert.ok(!renderLive(live.pieces, false).includes('data-perm="allow"'));
  // A cancel for no open card changes nothing; one of an odd shape is skipped.
  assert.deepEqual(live.apply({ type: 'control_cancel_request', request_id: 'nobody' }), { changed: false });
  assert.deepEqual(live.apply({ type: 'control_cancel_request' }), { changed: false });
  assert.deepEqual(live.apply({ type: 'control_response' }), { changed: false, control: undefined });
  assert.deepEqual(live.apply({ type: 'system', subtype: 'bridge_state', state: 42 }), { changed: false });
  assert.ok(!live.pieces.some((p) => p.kind === 'notice'), 'nothing in the stream became a notice');
});

test('the Remote Control button starts a process with no turn, shows the link, and turns it off', async () => {
  const { chat, spawns, logs } = makeChat();
  chat.setRemoteControl(true);
  assert.equal(spawns.length, 1, 'no message needed: the process starts for it');
  const { child } = spawns[0];
  assert.deepEqual(child.users(), [], 'no turn is sent');
  const [ask] = remoteRequests(child);
  assert.equal(ask.request.enabled, true);
  assert.equal(chat.status.remote.state, 'starting');
  assert.equal(chatStateMessage(chat.status, 'ask').remote.state, 'starting');
  assert.equal(chat.status.running, true);
  assert.equal(chat.active, true, 'the session has a writer now');

  child.say(rcFixture[0], rcFixture[1], withRequestId(rcLine('control_response', (e) => e.response.request_id === 'rc-on'), ask.request_id), rcFixture[3]);
  assert.deepEqual(chat.status.remote, { state: 'on', url: 'https://example.invalid/code/session-test-0007', bridge: 'connected' });
  assert.deepEqual(chatStateMessage(chat.status, 'ask').remote, { state: 'on', url: 'https://example.invalid/code/session-test-0007', bridge: 'connected' });
  assert.ok(!logs.join('\n').includes('example.invalid'), 'the link is never logged');
  assert.equal(chat.status.busy, false);

  // Pressing it again while on changes nothing.
  chat.setRemoteControl(true);
  assert.equal(remoteRequests(child).length, 1);

  // A turn sent from the other side: its init marks the chat busy, and a card it raises closes when withdrawn.
  child.say(rcFixture[4], rcFixture[5], rcFixture[6]);
  assert.equal(chat.status.busy, true);
  assert.equal(chat.status.awaiting, 1);
  child.say(rcFixture[7]);
  assert.equal(chat.status.awaiting, undefined);
  assert.equal(chat.answer('req-rc-1', true), false, 'the withdrawn card cannot be answered');
  assert.ok(!child.controls().some((c) => c.type === 'control_response'), 'nothing answered the cancelled request');
  chat.send('from here meanwhile');
  assert.deepEqual(child.users(), [], 'a message typed during the remote turn waits for it');
  child.say(rcFixture[8], rcFixture[9], rcFixture[10], rcFixture[11]);
  await tick();
  assert.deepEqual(child.users(), ['from here meanwhile']);
  child.say(result());
  await tick();

  chat.setRemoteControl(false);
  const off = remoteRequests(child).at(-1);
  assert.equal(off.request.enabled, false);
  assert.deepEqual(chat.status.remote, { state: 'off' });
  assert.equal(chatStateMessage(chat.status, 'ask').remote, undefined);
  child.say(withRequestId(rcLine('control_response', (e) => e.response.request_id === 'rc-off'), off.request_id));
  assert.deepEqual(chat.status.remote, { state: 'off' });
  // Off, a turn's init still counts as running: Claude Code also starts turns of its own, for a background agent's
  // hand-back or a task's notification (SA-233).
  child.say(rcFixture[4]);
  assert.equal(chat.status.busy, true);
});

test('a refused Remote Control request shows its text and leaves it off', () => {
  const { chat, spawns } = makeChat();
  chat.send('hello');
  const { child } = spawns[0];
  child.say(result());
  chat.setRemoteControl(true);
  const [ask] = remoteRequests(child);
  child.say(withRequestId(rcLine('control_response', (e) => e.response.subtype === 'error'), ask.request_id));
  assert.deepEqual(chat.status.remote, { state: 'off' });
  const notes = chat.live.pieces.filter((p) => p.kind === 'notice');
  assert.deepEqual(
    notes.map((n) => [n.tone, n.text]),
    [['error', 'Remote Control did not turn on: Remote Control is turned off for your organization.']],
  );
  // Another chat's control replies (an interrupt's) are not Remote Control's.
  child.say({ type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-9', response: { still_queued: [] } } });
  assert.deepEqual(chat.status.remote, { state: 'off' });
  // Turned off before the on's reply came: the late reply does not turn it back on.
  chat.setRemoteControl(true);
  const second = remoteRequests(child).at(-1);
  chat.setRemoteControl(false);
  child.say(withRequestId(rcLine('control_response', (e) => e.response.request_id === 'rc-on'), second.request_id));
  assert.deepEqual(chat.status.remote, { state: 'off' });
  // A process that will not start: nothing is left half on.
  const bad = makeChat({ launch: () => ({ error: 'Claude Code was not found.' }) });
  bad.chat.setRemoteControl(true);
  assert.equal(bad.spawns.length, 0);
  assert.deepEqual(bad.chat.status.remote, { state: 'off' });
  assert.equal(bad.chat.live.pieces.at(-1).text, 'Claude Code was not found.');
});

test('ending a chat with Remote Control on turns it off before stdin closes', async () => {
  const { chat, spawns } = makeChat();
  chat.setRemoteControl(true);
  const { child } = spawns[0];
  child.say(withRequestId(rcFixture[2], remoteRequests(child)[0].request_id));
  const done = chat.end();
  const off = remoteRequests(child).at(-1);
  assert.equal(off.request.enabled, false, 'enabled: false is sent first');
  assert.equal(child.ended, false, 'stdin waits for its reply');
  assert.deepEqual(chat.status.remote, { state: 'off' });
  child.say(withRequestId(rcFixture[12], off.request_id));
  assert.equal(child.ended, true, 'the reply closes stdin');
  await done;
  assert.equal(remoteRequests(child).length, 2);

  // No reply: stdin closes after a short wait anyway.
  const b = makeChat();
  b.chat.setRemoteControl(true);
  const bChild = b.spawns[0].child;
  bChild.say(withRequestId(rcFixture[2], remoteRequests(bChild)[0].request_id));
  const started = Date.now();
  await b.chat.end();
  assert.equal(bChild.ended, true);
  assert.ok(Date.now() - started >= 900, 'waited for the reply');
  assert.ok(!b.chat.live.pieces.some((p) => p.kind === 'notice'), 'End chat says nothing about Remote Control');

  // Off already: stdin closes at once, with no remote_control request.
  const c = makeChat();
  c.chat.send('hi');
  const cChild = c.spawns[0].child;
  cChild.say(result());
  await c.chat.end();
  assert.equal(remoteRequests(cChild).length, 0);
});

test('a restart with Remote Control on: a subagent that asks again before stdin closes is denied, with no card', async () => {
  const { chat, child, spawns } = await askingChat([agentAsk]);
  chat.setRemoteControl(true);
  child.say(withRequestId(rcFixture[2], remoteRequests(child)[0].request_id));
  chat.setMode('acceptEdits');
  const off = remoteRequests(child).at(-1);
  assert.equal(off.request.enabled, false);
  assert.equal(child.ended, false, 'stdin waits for the reply, so the agent can still ask');
  const again = (id) => ({ ...agentAsk, request_id: id, request: { ...agentAsk.request, tool_use_id: 'toolu_W2' } });
  child.say(again('req-again'));
  assert.equal(chat.status.awaiting, undefined);
  assert.ok(!chat.live.pieces.some((p) => p.requestId === 'req-again'));
  assert.match(renderLive(chat.live.pieces, true), /Declined Write: Claude Code was being restarted, so it could not be approved/);
  const answers = child.controls().filter((c) => c.type === 'control_response');
  assert.deepEqual(answers, ['req-agent', 'req-again'].map((id) => JSON.parse(denyLine(id, RESTART_DENY_MESSAGE))));
  child.say(withRequestId(rcFixture[12], off.request_id));
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  // The new process's requests are cards again.
  spawns[1].child.say(again('req-new'));
  assert.deepEqual(waitingIds(chat.live), ['req-new']);
});

test('End chat or closing the tab while Remote Control is turning on never reports it on or shows the link', async () => {
  const onReply = rcLine('control_response', (e) => e.response.request_id === 'rc-on');
  const seen = (chat) => {
    const s = chatStateMessage(chat.status, 'ask').remote;
    return s ? [s.state, s.url] : ['off'];
  };
  for (const how of ['end', 'dispose']) {
    const { chat, spawns } = makeChat();
    const states = [];
    chat.setRemoteControl(true);
    const { child } = spawns[0];
    const [ask] = remoteRequests(child);
    assert.equal(chat.status.remote.state, 'starting');
    const done = how === 'end' ? chat.end() : chat.dispose();
    states.push(seen(chat));
    const off = remoteRequests(child).at(-1);
    assert.equal(off.request.enabled, false, `${how}: enabled: false is sent before stdin closes`);
    // The on's reply, with its link, arrives while the process closes.
    child.say(withRequestId(onReply, ask.request_id));
    states.push(seen(chat));
    child.say(withRequestId(rcFixture[12], off.request_id));
    states.push(seen(chat));
    await done;
    states.push(seen(chat));
    assert.ok(!states.some(([s]) => s === 'on'), `${how}: reported on: ${JSON.stringify(states)}`);
    assert.ok(!states.some(([, url]) => url), `${how}: the link showed`);
    assert.deepEqual(chat.status.remote, { state: 'off' });
  }

  // With a turn running, End chat lets it finish: the reply that comes meanwhile is not shown as on either.
  const { chat, spawns } = makeChat();
  chat.send('hello');
  const { child } = spawns[0];
  chat.setRemoteControl(true);
  const [ask] = remoteRequests(child);
  const done = chat.end();
  child.say(withRequestId(onReply, ask.request_id));
  assert.notEqual(chat.status.remote.state, 'on');
  assert.equal(chat.status.remote.url, undefined);
  child.say(result());
  const off = remoteRequests(child).at(-1);
  assert.equal(off.request.enabled, false, 'it is turned off once the turn has finished, before stdin closes');
  child.say(withRequestId(rcFixture[12], off.request_id));
  await done;
  assert.deepEqual(chat.status.remote, { state: 'off' });
});

test('Remote Control is per process: a mode-change restart turns it on again, an exit leaves it off', async () => {
  const { chat, spawns } = makeChat();
  chat.setRemoteControl(true);
  const first = spawns[0].child;
  first.say(withRequestId(rcFixture[2], remoteRequests(first)[0].request_id));
  chat.setMode('acceptEdits');
  // The old process is told to turn it off, then its stdin closes.
  const off = remoteRequests(first).at(-1);
  assert.equal(off.request.enabled, false);
  first.say(withRequestId(rcFixture[12], off.request_id));
  await tick();
  await tick();
  assert.equal(spawns.length, 2, 'the new process starts at once, not at the next message');
  const second = spawns[1].child;
  assert.equal(spawns[1].args[spawns[1].args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.deepEqual(remoteRequests(second).map((c) => c.request.enabled), [true]);
  assert.equal(chat.status.remote.state, 'starting');
  second.say(withRequestId(rcFixture[2], remoteRequests(second)[0].request_id));
  assert.equal(chat.status.remote.state, 'on');

  // Claude Code exits on its own: Remote Control is off, it says so, and the next process does not turn it on.
  second.emit('exit', 1, null);
  assert.deepEqual(chat.status.remote, { state: 'off' });
  assert.ok(chat.live.pieces.some((p) => p.kind === 'notice' && /Remote Control is off: Claude Code exited/.test(p.text)));
  chat.send('again');
  await tick();
  assert.equal(spawns.length, 3);
  assert.equal(remoteRequests(spawns[2].child).length, 0);
});

test("only a value the user set counts, never the default VS Code has registered (an earlier version's, SA-207)", () => {
  // After Restart Extensions, inspect() still reports 0.5.100's default; the setting is left unset, so Claude Code decides.
  assert.equal(userSetValue({ defaultValue: 'ask' }), undefined);
  assert.equal(startingPermissionMode(userSetValue({ defaultValue: 'ask' })), 'claudeCode');
  assert.equal(startingPermissionMode(userSetValue(undefined)), 'claudeCode');
  // A value set in the user's settings, the workspace's or the folder's: the most specific one.
  assert.equal(userSetValue({ defaultValue: 'claudeCode', globalValue: 'ask' }), 'ask');
  assert.equal(userSetValue({ globalValue: 'ask', workspaceValue: 'plan' }), 'plan');
  assert.equal(userSetValue({ globalValue: 'ask', workspaceValue: 'plan', workspaceFolderValue: 'auto' }), 'auto');
  // `claudeCode` set by hand is a value like any other.
  assert.equal(startingPermissionMode(userSetValue({ defaultValue: 'ask', globalValue: 'claudeCode' })), 'claudeCode');
});

test('claudeSessions.chatPermissionMode picks the mode a chat starts in; a missing or unknown value follows Claude Code', () => {
  for (const mode of ['ask', 'acceptEdits', 'plan', 'auto', 'deny']) {
    assert.equal(startingPermissionMode(mode), mode);
  }
  // The default (SA-86): Claude Code's own settings decide, with no --permission-mode.
  assert.equal(FOLLOW_CLAUDE_CODE, 'claudeCode');
  assert.equal(startingPermissionMode('claudeCode'), 'claudeCode');
  for (const v of [undefined, null, '', 'default', 'bypassPermissions', 'dontAsk', 'Auto', 3, {}]) {
    assert.equal(startingPermissionMode(v), 'claudeCode', JSON.stringify(v));
  }
  // The picker's mode for Claude Code's own default.
  assert.equal(DEFAULT_PERMISSION_MODE, 'ask');
  // An explicit "Ask me" still passes the flag.
  assert.equal(argPermissionMode(chatArgs('s', startingPermissionMode('ask'))), 'default');
  assert.ok(!chatArgs('s', undefined).includes('--permission-mode'), 'no mode: no flag');
  assert.ok(!chatArgs(undefined, undefined).includes('--permission-mode'), 'a new session too');
  assert.equal(argPermissionMode(chatArgs('s', 'auto')), 'auto');
  assert.equal(argPermissionMode([...chatArgs('s', 'ask'), '--permission-mode', 'dontAsk']), 'dontAsk', 'the last one wins');
  assert.equal(argPermissionMode(['-p']), undefined);
});

test('a chat started in each mode launches Claude Code with it and shows it in the picker', async () => {
  const cli = { ask: 'default', acceptEdits: 'acceptEdits', plan: 'plan', auto: 'auto', deny: 'default' };
  for (const [mode, cliMode] of Object.entries(cli)) {
    const { chat, spawns } = makeChat({ mode: startingPermissionMode(mode) });
    assert.equal(chat.status.mode, mode);
    chat.send('hi');
    await tick();
    const args = spawns[0].args;
    assert.equal(args[args.indexOf('--permission-mode') + 1], cliMode, mode);
    // Claude Code takes it: no notice.
    spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: cliMode });
    assert.equal(chat.status.mode, mode);
    assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'), `a notice for ${mode}`);
  }
});

test("a chat following Claude Code's settings starts with no mode, model or effort flag, and shows the settings' mode", async () => {
  for (const sessionId of ['sess-0001', undefined]) {
    const { chat, spawns } = makeChat({ sessionId, settingsMode: 'acceptEdits' });
    // Before the first message, the picker shows what the settings give, marked as theirs.
    assert.equal(chat.status.mode, 'acceptEdits');
    assert.equal(chat.status.modeFromSettings, true);
    chat.send('hi');
    await tick();
    const args = spawns[0].args;
    for (const flag of ['--permission-mode', '--model', '--effort']) {
      assert.ok(!args.includes(flag), `${flag} for ${sessionId ?? 'a new session'}: ${args.join(' ')}`);
    }
    spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 'sess-0001', permissionMode: 'acceptEdits' });
    assert.equal(chat.status.mode, 'acceptEdits');
    assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'), 'no fallback notice: nothing was asked for');
    // A permission request in a mode the chat did not pass still gets a card.
    spawns[0].child.say({ type: 'control_request', request_id: 'r-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'curl x' }, tool_use_id: 'toolu_B' } });
    assert.equal(chat.live.pendingPermissions().length, 1);
    assert.ok(!spawns[0].child.controls().some((m) => m.response?.request_id === 'r-1'), 'answered without the user');
  }
});

test("following Claude Code's settings: a mode the picker lacks shows by its CLI name, and picking a mode ends following", async () => {
  const { chat, spawns } = makeChat({ settingsMode: 'bypassPermissions' });
  assert.equal(chat.status.mode, 'bypassPermissions');
  chat.send('hi');
  await tick();
  assert.ok(!spawns[0].args.includes('--permission-mode'));
  spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 'sess-0001', permissionMode: 'bypassPermissions' });
  spawns[0].child.say(result());
  await tick();
  assert.equal(chat.status.mode, 'bypassPermissions');
  // Picking Ask me: the running process is in another mode, so it restarts in the picked one, flag and all.
  chat.setMode('ask');
  assert.equal(chat.status.mode, 'ask');
  assert.equal(chat.status.modeFromSettings, undefined);
  await tick();
  await tick();
  chat.send('again');
  await tick();
  await tick();
  assert.equal(spawns.length, 2, 'restarted for the picked mode');
  assert.equal(argPermissionMode(spawns[1].args), 'default');
  // dontAsk the same way, from an init.
  const other = makeChat({ settingsMode: 'default' });
  assert.equal(other.chat.status.mode, 'ask');
  other.chat.send('hi');
  await tick();
  other.spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 'sess-0001', permissionMode: 'dontAsk' });
  assert.equal(other.chat.status.mode, 'dontAsk', 'the picker shows the mode Claude Code reports, by its CLI name');
});

test("following Claude Code's settings: the first init wins over the files read, for this process and the next", async () => {
  const { chat, spawns, logs } = makeChat({ settingsMode: 'default' });
  assert.equal(chat.status.mode, 'ask');
  chat.send('hi');
  await tick();
  // Settings the extension could not read (managed ones, say) put Claude Code in Plan.
  spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 'sess-0001', permissionMode: 'plan' });
  assert.equal(chat.status.mode, 'plan');
  assert.ok(logs.some((l) => /settings give the plan mode/.test(l)));
  // The picker moved: the chat says why (SA-207).
  const notices = chat.live.pieces.filter((p) => p.kind === 'notice');
  assert.deepEqual(
    notices.map((n) => n.text),
    [settingsFallbackNotice('default', 'plan')],
  );
  assert.match(notices[0].text, /started in the "Plan" mode, not the "Ask me" mode its settings files give: a setting this chat does not read chose it\. The permission picker now shows/);
  spawns[0].child.say(result());
  await tick();
  // The process exits: the next one starts with no flag again, and the picker keeps what Claude Code reported.
  spawns[0].child.emit('exit', 0, null);
  await tick();
  chat.send('again');
  await tick();
  assert.equal(spawns.length, 2);
  assert.ok(!spawns[1].args.includes('--permission-mode'));
  assert.equal(chat.status.mode, 'plan');
  assert.equal(chat.status.modeFromSettings, true);
  // The next process reports what the last one did: nothing new to explain.
  spawns[1].child.say({ type: 'system', subtype: 'init', session_id: 'sess-0001', permissionMode: 'plan' });
  assert.equal(chat.live.pieces.filter((p) => p.kind === 'notice').length, 0);
});

test("following Claude Code's settings: Auto from them that Claude Code does not take moves the picker, and the chat says why", async () => {
  // The user's settings give Auto; this Claude Code or account does not offer it, so it starts in its default.
  const { chat, spawns } = makeChat({ settingsMode: 'auto' });
  assert.equal(chat.status.mode, 'auto');
  assert.equal(chat.status.modeFromSettings, true);
  chat.send('hi');
  await tick();
  assert.ok(!spawns[0].args.includes('--permission-mode'));
  spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 'sess-0001', permissionMode: 'default' });
  assert.equal(chat.status.mode, 'ask', 'the picker shows the mode Claude Code runs in');
  assert.equal(chat.status.modeFromSettings, true, 'still nothing picked');
  const notices = chat.live.pieces.filter((p) => p.kind === 'notice');
  assert.deepEqual(
    notices.map((n) => n.text),
    [settingsFallbackNotice('auto', 'default')],
  );
  assert.match(
    notices[0].text,
    /^Claude Code started in the "Ask me" mode, not the "Auto" mode its settings files give: Auto may not be available to this Claude Code version or account, or a setting this chat does not read chose another mode\. The permission picker now shows the mode it runs in\.$/,
  );
  // A mode the picker has no entry for keeps its CLI name.
  assert.match(settingsFallbackNotice('auto', 'dontAsk'), /started in the "dontAsk" mode, not the "Auto" mode/);
  // The picker's tooltip names no settings file for the mode Claude Code reported (SA-209); a file is named otherwise.
  const tip = (defaults) => chatStateMessage(chat.status, 'ask', 0, false, undefined, undefined, defaults).modeSource;
  assert.equal(tip({ mode: true, modeReported: true }), "Claude Code reports this mode, not the one its settings files give");
  assert.equal(tip({ mode: true, modeSource: 'user' }), 'from your ~/.claude/settings.json');
  assert.equal(tip({ mode: false, modeReported: true }), undefined, 'a picked mode has no source');
  // A keep-warm ping is watched by nobody: no notice.
  const ping = makeChat({ settingsMode: 'auto', declineAll: 'no' });
  ping.chat.send('ping');
  await tick();
  ping.spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 'sess-0001', permissionMode: 'default' });
  assert.equal(ping.chat.live.pieces.filter((p) => p.kind === 'notice').length, 0);
});

test("following Claude Code's settings: picking the mode it already shows makes it a pick, with no restart", async () => {
  const { chat, spawns } = makeChat({ settingsMode: 'default' });
  chat.send('hi');
  await tick();
  spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 'sess-0001', permissionMode: 'default' }, result());
  await tick();
  chat.setMode('ask');
  assert.equal(chat.status.modeFromSettings, undefined);
  chat.send('again');
  await tick();
  assert.equal(spawns.length, 1, 'the running process is already in it');
  spawns[0].child.emit('exit', 0, null);
  await tick();
  chat.send('third');
  await tick();
  assert.equal(argPermissionMode(spawns[1].args), 'default', 'the next process passes the picked mode');
});

test('a mode Claude Code does not take falls back the way the picker follows any init, and the chat says so', async () => {
  const { chat, spawns, logs } = makeChat({ mode: startingPermissionMode('auto') });
  chat.send('Say hello.');
  await tick();
  const child = spawns[0].child;
  assert.equal(spawns[0].args[spawns[0].args.indexOf('--permission-mode') + 1], 'auto');
  child.say(...readStream('mode-fallback.jsonl'));
  assert.equal(chat.status.mode, 'ask', 'the picker shows the mode Claude Code runs in');
  const notices = chat.live.pieces.filter((p) => p.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, modeFallbackNotice('auto', 'default', true));
  assert.match(notices[0].text, /started in the "Ask me" mode, not the "Auto" mode this chat asked for: Auto may not be available/, "the modes are named as the picker names them");
  assert.match(notices[0].text, /picker now shows/);
  assert.ok(logs.some((l) => /Started with --permission-mode auto, but init reports default/.test(l)));
  await tick();

  // Only a process's first init is checked: a later one that differs is a switch the CLI made, not a refusal.
  chat.send('Again.');
  await tick();
  child.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'acceptEdits' });
  assert.equal(chat.status.mode, 'acceptEdits');
  assert.equal(chat.live.pieces.filter((p) => p.kind === 'notice').length, 0, 'the earlier notice went with the next message, and no new one');

  // A mode the picker has no entry for leaves the picker alone, and the notice does not claim otherwise.
  const other = makeChat({ mode: 'plan' });
  other.chat.send('Plan.');
  await tick();
  other.spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'dontAsk' });
  assert.equal(other.chat.status.mode, 'plan');
  const n = other.chat.live.pieces.find((p) => p.kind === 'notice');
  assert.equal(n.text, modeFallbackNotice('plan', 'dontAsk', false));
  assert.doesNotMatch(n.text, /picker/);
  assert.match(n.text, /started in the "dontAsk" mode, not the "Plan" mode/, "a mode the picker has no name for keeps its own");

  // A keep-warm ping's own --permission-mode is the one it asked for, and nobody watches it: no notice.
  const ping = makeChat({ extraArgs: ['--permission-mode', 'dontAsk'], declineAll: 'no' });
  ping.chat.send('ping');
  await tick();
  ping.spawns[0].child.say({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'dontAsk' });
  assert.ok(!ping.chat.live.pieces.some((p) => p.kind === 'notice'));
});

// ---------- the plan's usage limits (SA-83) ----------

const rlFixture = readStream('rate-limits.jsonl');
const usageRequests = (child) => child.controls().filter((c) => c.type === 'control_request' && c.request.subtype === 'get_usage');

test('usage limits: a rate_limit_event reaches onLimits; each turn asks get_usage, at most every 30 s, and its reply does too', async () => {
  const got = [];
  const { chat, spawns } = makeChat({ onLimits: (l) => got.push(l) });
  chat.send('first');
  await tick();
  const { child } = spawns[0];
  // The event comes before the turn's result; a stray line and an empty event among it change nothing.
  child.say(rlFixture[0], 'not json', rlFixture[3]);
  assert.deepEqual(got.map((l) => l.windows.map((w) => [w.id, w.usedPct])), [[['five_hour', 42], ['seven_day', 7]]]);
  assert.deepEqual(usageRequests(child), [], 'nothing asked during the turn');
  child.say(result());
  await tick();
  const asked = usageRequests(child);
  assert.equal(asked.length, 1, 'asked once the turn ended');
  assert.equal(asked[0].request.skip_behaviors, true);
  child.say(withRequestId(rlFixture[4], asked[0].request_id));
  assert.deepEqual(got.at(-1).windows.map((w) => [w.id, w.usedPct]), [['five_hour', 61], ['seven_day', 9]]);
  // A reply to a request it did not send, or one that says there are no limits, is not the chat's figure.
  child.say(withRequestId(rlFixture[4], 'someone-else'), withRequestId(rlFixture[5], asked[0].request_id));
  assert.equal(got.length, 2);
  // The next turn, within 30 s: not asked again.
  chat.send('second');
  await tick();
  child.say(result());
  await tick();
  assert.equal(usageRequests(child).length, 1, 'not asked again within USAGE_ASK_MS');
  assert.equal(chat.status.busy, false);
});

test('usage limits: a refused get_usage changes nothing; a chat without onLimits never asks', async () => {
  const got = [];
  const a = makeChat({ onLimits: (l) => got.push(l) });
  a.chat.send('hi');
  await tick();
  a.spawns[0].child.say(result());
  await tick();
  const [req] = usageRequests(a.spawns[0].child);
  a.spawns[0].child.say(withRequestId(rlFixture[6], req.request_id));
  assert.deepEqual(got, []);
  assert.ok(!a.chat.live.pieces.some((p) => p.kind === 'notice'), 'no notice for a refused usage request');

  const b = makeChat();
  b.chat.send('hi');
  await tick();
  b.spawns[0].child.say(rlFixture[0], result());
  await tick();
  assert.deepEqual(usageRequests(b.spawns[0].child), []);
});

// ---------- how the login is billed (SA-160) ----------

const billingFixture = readStream('login-billing.jsonl');
/** A control reply from the login fixture, by its request id. */
const billingReply = (id) => billingFixture.find((l) => l.type === 'control_response' && l.response.request_id === id);
const billingInits = billingFixture.filter((l) => l.type === 'system' && l.subtype === 'init');

/**
 * A chat turn whose process answers `initialize` with the fixture's `account` (none when `name` is undefined), may
 * send `init` and a rate_limit_event, then answers the get_usage after the turn with `usage`. Returns what reached
 * onBilling and onLimits, and how often onNoApiKey was called (`noApiKey`).
 */
async function billingTurn({ name, init, usage, event }) {
  const billing = [];
  const limits = [];
  const out = { billing, limits, noApiKey: 0 };
  const { chat, spawns } = makeChat({ onLimits: (l) => limits.push(l), onBilling: (b) => billing.push(b), onNoApiKey: () => out.noApiKey++, onCommands: () => undefined });
  chat.send('hi');
  await tick();
  const { child } = spawns[0];
  const asked = child.controls().find((c) => c.type === 'control_request' && c.request.subtype === 'initialize');
  if (name) child.say(withRequestId(billingReply(`initialize-${name}`), asked.request_id));
  if (init) child.say(init);
  if (event) child.say(event);
  child.say(result());
  await tick();
  child.say(withRequestId(billingReply(usage), usageRequests(child)[0].request_id));
  return out;
}

test("usage limits: get_usage with initialize's account tells an API key from a setup-token subscription (SA-160)", async () => {
  // `rate_limits_available: false`, no subscription, and an API key in use.
  assert.deepEqual((await billingTurn({ name: 'api-key', usage: 'usage-no-plan' })).billing, [{ billing: 'api', kind: 'API key' }]);
  assert.deepEqual((await billingTurn({ name: 'console', usage: 'usage-no-plan' })).billing, [{ billing: 'api', kind: 'Console login' }]);
  assert.deepEqual((await billingTurn({ name: 'bedrock', usage: 'usage-no-plan' })).billing, [{ billing: 'api', kind: 'Amazon Bedrock' }]);
  // The same reply for a setup-token subscription says nothing, even after a turn whose rate_limit_event had figures.
  const token = await billingTurn({ name: 'setup-token', init: billingInits[1], event: rlFixture[0], usage: 'usage-no-plan' });
  assert.deepEqual(token.billing, []);
  assert.equal(token.limits.length, 1, "the event's figures still reach onLimits");
  // It plainly uses no API key, so an API billing learned earlier is to be forgotten. An API key never says so.
  assert.equal(token.noApiKey, 1);
  assert.equal((await billingTurn({ name: 'setup-token', usage: 'usage-no-plan' })).noApiKey, 1);
  assert.equal((await billingTurn({ name: 'api-key', usage: 'usage-no-plan' })).noApiKey, 0);
  assert.equal((await billingTurn({ name: 'pro', usage: 'usage-pro' })).noApiKey, 0);
  // A CLI whose initialize has no account: the key source a turn's init names decides it.
  assert.deepEqual((await billingTurn({ name: 'no-account', init: billingInits[0], usage: 'usage-no-plan' })).billing, [{ billing: 'api', kind: 'API key' }]);
  const noAccount = await billingTurn({ name: 'no-account', init: billingInits[1], usage: 'usage-no-plan' });
  assert.deepEqual(noAccount.billing, []);
  assert.equal(noAccount.noApiKey, 0, "init's `none` alone is not plain: a cloud provider says it too");
});

test('usage limits: a plan says plan, and an Enterprise seat billed by usage brings its spend figure (SA-160)', async () => {
  // A plan with extra usage on brings that figure along (SA-161); with it off, the plan alone.
  const pro = await billingTurn({ name: 'pro', usage: 'usage-pro' });
  assert.deepEqual(pro.billing, [{ billing: 'plan', kind: 'Claude Pro', reported: { used: 0, currency: 'USD', limit: 20, pct: 0 } }]);
  assert.equal(pro.limits.length, 1);
  assert.deepEqual((await billingTurn({ name: 'pro', usage: 'usage-pro-extra-off' })).billing, [{ billing: 'plan', kind: 'Claude Pro' }]);
  const ent = await billingTurn({ name: 'enterprise', usage: 'usage-enterprise-spend-limit' });
  assert.deepEqual(ent.billing, [{ billing: 'usage', kind: 'Claude Enterprise, billed by usage', reported: { used: 125.5, currency: 'USD', limit: 500, pct: 25, note: 'Synthetic disclaimer about how spend is counted.' } }]);
  assert.deepEqual(ent.limits, [], 'no windows');
  assert.deepEqual((await billingTurn({ name: 'enterprise', usage: 'usage-enterprise-no-scope' })).billing, []);
});

test('usage limits: an ended chat does not ask as its last turn finishes', async () => {
  const { chat, spawns } = makeChat({ onLimits: () => undefined });
  chat.send('hi');
  await tick();
  void chat.end();
  spawns[0].child.say(result());
  await tick();
  assert.deepEqual(usageRequests(spawns[0].child), []);
});

// ---------- the model picker (SA-119, doc section 16) ----------

const { CHAT_MODELS, isChatModel, setModelLine } = require('../out/claudeChat');
const modelFixture = readStream('set-model.jsonl');
const modelRequests = (child) => child.controls().filter((c) => c.type === 'control_request' && c.request.subtype === 'set_model');
const modelReply = (ok, id) => withRequestId(modelFixture.find((e) => e.type === 'control_response' && (e.response.subtype === 'success') === ok), id);
const [modelInit1, , , modelResult1, localStdout, , modelInit2, , , modelResult2] = modelFixture;
const argModel = (args) => (args.includes('--model') ? args[args.indexOf('--model') + 1] : undefined);

test('the model picker offers the aliases; a model is passed as --model, for a new and a resumed session alike', () => {
  assert.deepEqual(CHAT_MODELS.map((m) => m.id), ['opus', 'sonnet', 'haiku', 'fable']);
  for (const m of ['opus', 'claude-opus-5-5', 'claude-opus-5-5[1m]', 'us.anthropic.claude-opus-5-5-v1:0']) {
    assert.ok(isChatModel(m), m);
  }
  for (const m of ['', '-p', '--model', 'a b', 'a;b', 'a&b', '"a"', 'x'.repeat(101), undefined, 7, null]) {
    assert.ok(!isChatModel(m), String(m));
  }
  for (const id of ['sess-0001', undefined]) {
    assert.equal(argModel(chatArgs(id, 'ask', 'sonnet')), 'sonnet');
    assert.ok(!chatArgs(id, 'ask').includes('--model'), 'no pick, no --model: Claude Code decides');
  }
  assert.deepEqual(JSON.parse(setModelLine('model-1', 'sonnet')), { type: 'control_request', request_id: 'model-1', request: { subtype: 'set_model', model: 'sonnet' } });
});

test('a picked model applies from the first turn, also of a new session, and to every later process', async () => {
  const fresh = makeChat({ sessionId: undefined, model: 'haiku' });
  fresh.chat.send('first');
  await tick();
  assert.equal(argModel(fresh.spawns[0].args), 'haiku', 'a new session starts on the picked model');
  assert.ok(!fresh.spawns[0].args.includes('--resume'));
  assert.deepEqual(modelRequests(fresh.spawns[0].child), [], 'no set_model for a process started on it');
  assert.equal(fresh.chat.status.model, 'haiku');

  const { chat, spawns } = makeChat({ model: 'opus' });
  chat.send('hi');
  await tick();
  assert.equal(argModel(spawns[0].args), 'opus');
  spawns[0].child.say(result());
  await tick();
  // A permission-mode change restarts the process: the new one starts on the model too.
  chat.setMode('acceptEdits');
  await tick();
  chat.send('again');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  assert.equal(argModel(spawns[1].args), 'opus');
});

test('picking a model between turns switches the running process with set_model, no restart; the next init shows it', async () => {
  const { chat, spawns } = makeChat();
  chat.send('Say ok.');
  await tick();
  const { child } = spawns[0];
  assert.ok(!spawns[0].args.includes('--model'), 'nothing picked: no --model');
  child.say(...modelFixture.slice(0, 4));
  await tick();
  assert.equal(chat.status.model, 'claude-haiku-test', 'with nothing picked, the picker shows what init reported');
  chat.setModel('sonnet');
  const [req] = modelRequests(child);
  assert.equal(req.request.model, 'sonnet', 'sent at once, between turns');
  assert.equal(chat.status.model, 'sonnet');
  // Claude Code also echoes the switch as a local-command user event: nothing the chat shows.
  const pieces = chat.live.pieces.length;
  child.say(localStdout, modelReply(true, req.request_id));
  assert.equal(chat.live.pieces.length, pieces);
  assert.equal(chat.status.modelId, 'claude-sonnet-test', 'the reply names the model it resolved');
  chat.send('Say ok again.');
  await tick();
  child.say(modelInit2, modelResult2);
  await tick();
  assert.equal(spawns.length, 1, 'no restart');
  assert.equal(chat.status.modelId, 'claude-sonnet-test');
  assert.equal(chat.status.model, 'sonnet');
  assert.equal(chatStateMessage(chat.status, 'ask').model, 'sonnet');
  assert.equal(chatStateMessage(chat.status, 'ask').modelId, 'claude-sonnet-test');
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, 'claude-opus-test').model, 'claude-opus-test', "the tab's model with no chat");
  // The same model again sends nothing.
  chat.setModel('sonnet');
  assert.equal(modelRequests(child).length, 1);
});

test("the model picker's chip shows a short, readable name made from the model's full name (SA-212)", () => {
  // Synthetic names in each shape Claude Code and the providers use.
  const cases = [
    ['claude-opus-5-5', 'Opus 5.5'],
    ['claude-sonnet-4-6[1m]', 'Sonnet 4.6 (1M)'],
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-opus-4-20250514', 'Opus 4'],
    ['claude-3-5-sonnet-20241022', 'Sonnet 3.5'],
    ['claude-3-opus-latest', 'Opus 3'],
    ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'Sonnet 4.5'],
    ['anthropic.claude-opus-4-1-20250805-v1:0', 'Opus 4.1'],
    ['claude-opus-4-1@20250805', 'Opus 4.1'],
    ['CLAUDE-FABLE-2-0', 'Fable 2.0'],
    // Dotted versions, as gateways write them.
    ['claude-sonnet-4.5', 'Sonnet 4.5'],
    ['claude-opus-4.1', 'Opus 4.1'],
    ['claude-3.7-sonnet', 'Sonnet 3.7'],
    ['claude-2.1', 'Claude 2.1'],
    // A gateway's or proxy's prefix.
    ['anthropic/claude-sonnet-4.5', 'Sonnet 4.5'],
    ['some-gateway/anthropic/claude-opus-4-1', 'Opus 4.1'],
    // Bedrock ARNs: an inference profile and a foundation model by their model; an application profile by its own id.
    ['arn:aws:bedrock:us-east-1:000000000000:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'Sonnet 4.5'],
    ['arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-opus-4-1-20250805-v1:0', 'Opus 4.1'],
    ['arn:aws:bedrock:eu-west-1:000000000000:inference-profile/global.anthropic.claude-haiku-4-5-20251001-v1:0[1m]', 'Haiku 4.5 (1M)'],
    ['arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/abc123def456', 'Bedrock profile abc123def456'],
    // Suffixes that say something stay as a tag.
    ['claude-sonnet-4-5-thinking', 'Sonnet 4.5 (Thinking)'],
    ['anthropic/claude-3.7-sonnet:thinking', 'Sonnet 3.7 (Thinking)'],
    ['anthropic/claude-sonnet-4.5:beta', 'Sonnet 4.5 (Beta)'],
    ['claude-opus-5-5-preview', 'Opus 5.5 (Preview)'],
    ['some-gateway/claude-haiku-4.5:free', 'Haiku 4.5 (Free)'],
    ['claude-sonnet-4-5-thinking[1m]', 'Sonnet 4.5 (Thinking, 1M)'],
    // The aliases go by the picker's own labels, and the ones Claude Code takes besides.
    ['opus', 'Opus'],
    ['sonnet[1m]', 'Sonnet (1M)'],
    ['haiku', 'Haiku'],
    ['fable', 'Fable'],
    ['opusplan', 'Opus Plan'],
    ['opusplan[1m]', 'Opus Plan (1M)'],
    ['default', 'Default'],
    // Anything else, made readable from the name itself: never cut, never left as it is.
    ['gpt-5-codex', 'GPT 5 Codex'],
    ['my-proxy/foo_model-2', 'Foo Model 2'],
    ['gpt-4-1-mini', 'GPT 4.1 Mini'],
    ['gpt-test-1', 'GPT Test 1'],
    ['claude-stand-in', 'Claude Stand In'],
    ['claude-sonnet-stand-in', 'Claude Sonnet Stand In'],
    ['claude-opus-5-5-extra', 'Claude Opus 5.5 Extra'],
    ['gpt-4o-2024-08-06', 'GPT 4o'],
    ['', ''],
  ];
  for (const [id, short] of cases) assert.equal(shortModelName(id), short, id);
  for (const [id] of cases) assert.ok(!shortModelName(id).includes('…'), `${id} was cut`);
  // The page gets the short names with the full ones.
  const s = chatStateMessage(undefined, 'ask', 0, false, 'claude-opus-5-5', undefined, { mode: false, model: { value: 'claude-sonnet-4-6[1m]', source: 'user' } });
  assert.equal(s.model, 'claude-opus-5-5');
  assert.equal(s.modelLabel, 'Opus 5.5');
  assert.equal(s.defaultModel, 'claude-sonnet-4-6[1m]');
  assert.equal(s.defaultModelLabel, 'Sonnet 4.6 (1M)');
  const none = chatStateMessage(undefined, 'ask');
  assert.equal(none.modelLabel, undefined);
  assert.equal(none.defaultModelLabel, undefined);
});

test('a model picked during a turn is sent once the turn ends, before the queued message', async () => {
  const turns = [];
  const { chat, spawns } = makeChat({ onTurnEnd: (t) => turns.push(t) });
  chat.send('first');
  await tick();
  const { child } = spawns[0];
  child.say(modelInit1);
  chat.setModel('fable');
  chat.setModel('sonnet');
  chat.send('second');
  assert.deepEqual(modelRequests(child), [], 'never halfway through a turn');
  child.say(modelResult1);
  await tick();
  assert.equal(turns[0].model, 'claude-haiku-test', 'the turn that ran is reported on its own model');
  const lines = child.written.map((l) => JSON.parse(l));
  const sw = lines.findIndex((m) => m.type === 'control_request' && m.request.subtype === 'set_model');
  const next = lines.findIndex((m) => m.type === 'user' && m.message.content === 'second');
  assert.ok(sw >= 0 && next > sw, 'set_model goes before the next message');
  assert.deepEqual(modelRequests(child).map((r) => r.request.model), ['sonnet'], 'only the last pick');
});

test('a model Claude Code refuses is put back, and the chat says why', async () => {
  const { chat, spawns } = makeChat({ model: 'sonnet' });
  chat.send('hi');
  await tick();
  const { child } = spawns[0];
  child.say(modelInit2, result());
  await tick();
  chat.setModel('no-such-model');
  const [req] = modelRequests(child);
  child.say(modelReply(false, req.request_id));
  assert.equal(chat.chosenModel, 'sonnet', 'the pick before');
  assert.equal(chat.status.model, 'sonnet');
  const notice = chat.live.pieces.find((p) => p.kind === 'notice');
  assert.equal(notice.text, "Claude Code did not switch to no-such-model: Model 'no-such-model' not found. It stays on sonnet.");
  assert.equal(notice.tone, 'error');
  // A reply nobody asked for (or one already answered) changes nothing.
  child.say(modelReply(false, req.request_id), modelReply(true, 'model-999'));
  assert.equal(chat.live.pieces.filter((p) => p.kind === 'notice').length, 1);
});

test('a model picked with no process up goes on the next start as --model; one picked while it closes too', async () => {
  const { chat, spawns } = makeChat();
  chat.setModel('haiku');
  chat.setModel('--evil');
  assert.equal(chat.chosenModel, 'haiku', 'an unsafe value is ignored');
  chat.send('hi');
  await tick();
  assert.equal(argModel(spawns[0].args), 'haiku');
  assert.deepEqual(modelRequests(spawns[0].child), []);
  spawns[0].child.say(result());
  await tick();
  chat.setMode('plan');
  chat.setModel('opus');
  chat.send('again');
  await tick();
  await tick();
  assert.equal(argModel(spawns[1].args), 'opus');
  assert.deepEqual(modelRequests(spawns[0].child), [], 'no set_model to a process on its way out');
});

// ---------- the effort picker (SA-164, doc section 16a) ----------

const { EFFORTS, isChatEffort, setEffortLine } = require('../out/claudeChat');
const effortFixture = readStream('effort.jsonl');
const effortRequests = (child) => child.controls().filter((c) => c.type === 'control_request' && c.request.subtype === 'apply_flag_settings');
const effortReply = (ok, id) => withRequestId(effortFixture.find((e) => (e.response.subtype === 'success') === ok), id);
const argEffort = (args) => (args.includes('--effort') ? args[args.indexOf('--effort') + 1] : undefined);

test('the effort picker offers the levels; a level is passed as --effort, for a new and a resumed session alike', () => {
  assert.deepEqual(EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
  for (const e of EFFORTS) {
    assert.ok(isChatEffort(e), e);
  }
  for (const e of ['', 'Default', 'HIGH', '--effort', 'high ', undefined, null, 3]) {
    assert.ok(!isChatEffort(e), String(e));
  }
  for (const id of ['sess-0001', undefined]) {
    const args = chatArgs(id, 'ask', 'sonnet', undefined, true, 'xhigh');
    assert.equal(argEffort(args), 'xhigh');
    assert.equal(args.indexOf('--effort'), args.indexOf('--model') + 2, '--effort right after --model');
    assert.ok(!chatArgs(id, 'ask', 'sonnet').includes('--effort'), 'Default: no --effort, Claude Code decides');
    assert.ok(!chatArgs(id, 'ask', undefined, undefined, true, undefined).includes('--effort'));
  }
  assert.ok(chatArgs(undefined, 'ask', undefined, 'planner', true, 'low').includes('--agent'), 'with an agent for a new session');
  assert.deepEqual(JSON.parse(setEffortLine('effort-1', 'high')), {
    type: 'control_request',
    request_id: 'effort-1',
    request: { subtype: 'apply_flag_settings', settings: { effortLevel: 'high' } },
  });
});

test('a picked effort applies from the first turn of a new session, and goes on every --resume', async () => {
  const fresh = makeChat({ sessionId: undefined, effort: 'high' });
  fresh.chat.send('first');
  await tick();
  assert.equal(argEffort(fresh.spawns[0].args), 'high', 'a new session starts at the picked effort');
  assert.ok(!fresh.spawns[0].args.includes('--resume'));
  assert.deepEqual(effortRequests(fresh.spawns[0].child), [], 'no request for a process started at it');

  const { chat, spawns } = makeChat({ effort: 'max' });
  chat.send('hi');
  await tick();
  assert.equal(argEffort(spawns[0].args), 'max');
  assert.equal(spawns[0].args[spawns[0].args.indexOf('--resume') + 1], 'sess-0001');
  spawns[0].child.say(result());
  await tick();
  // A permission-mode change restarts the process: the new one, resumed, starts at the effort too.
  chat.setMode('acceptEdits');
  await tick();
  chat.send('again');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  assert.ok(spawns[1].args.includes('--resume'));
  assert.equal(argEffort(spawns[1].args), 'max');
  // An unknown level from the start is ignored.
  const odd = makeChat({ effort: '--evil' });
  odd.chat.send('hi');
  await tick();
  assert.ok(!odd.spawns[0].args.includes('--effort'));
});

test('picking an effort between turns sets the running process with apply_flag_settings, no restart', async () => {
  const { chat, spawns, logs } = makeChat();
  chat.send('Say ok.');
  await tick();
  const { child } = spawns[0];
  assert.ok(!spawns[0].args.includes('--effort'), 'nothing picked: no --effort');
  child.say(result());
  await tick();
  chat.setEffort('high');
  const [req] = effortRequests(child);
  assert.deepEqual(req.request.settings, { effortLevel: 'high' }, 'sent at once, between turns');
  assert.equal(chat.chosenEffort, 'high');
  child.say(effortReply(true, req.request_id));
  assert.ok(logs.some((l) => /set the effort to high/.test(l)));
  // The same level again sends nothing, and neither does an unknown one.
  chat.setEffort('high');
  chat.setEffort('bogus');
  assert.equal(effortRequests(child).length, 1, 'an unknown level is ignored');
  chat.setEffort('low');
  assert.deepEqual(effortRequests(child)[1].request.settings, { effortLevel: 'low' });
  chat.send('Say ok again.');
  await tick();
  assert.equal(spawns.length, 1, 'no restart');
});

// SA-242: `{ effortLevel: null }` puts Claude Code 2.1.336 on the model's own default, not its settings' level, and no
// request puts it back on the settings' level. So Default restarts a process that was given a level, with no --effort.

test('Default between turns, after a level was sent, restarts the process with no --effort and sends no request', async () => {
  const { chat, spawns, logs } = makeChat();
  chat.send('hi');
  await tick();
  const { child } = spawns[0];
  child.say(result());
  await tick();
  chat.setEffort('high');
  const [req] = effortRequests(child);
  child.say(effortReply(true, req.request_id));
  chat.setEffort(undefined);
  assert.equal(chat.chosenEffort, undefined);
  assert.equal(effortRequests(child).length, 1, 'no apply_flag_settings for Default');
  assert.ok(child.ended, 'closed at once, between turns');
  assert.ok(logs.some((l) => /Effort: default \(was high\): restarting Claude Code between turns/.test(l)));
  chat.send('again');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].args[spawns[1].args.indexOf('--resume') + 1], 'sess-0001', 'the conversation goes on');
  assert.ok(!spawns[1].args.includes('--effort'), 'no --effort: Claude Code runs at its settings level');
  assert.deepEqual(effortRequests(spawns[1].child), []);
  assert.deepEqual(spawns[1].child.users(), ['again']);
});

test('Default on a process started with --effort restarts it too, and during a turn only after its result', async () => {
  const { chat, spawns } = makeChat({ effort: 'max' });
  chat.send('first');
  await tick();
  const { child } = spawns[0];
  assert.equal(argEffort(spawns[0].args), 'max');
  chat.setEffort(undefined);
  chat.send('second');
  await tick();
  assert.equal(child.ended, false, 'never halfway through a turn');
  assert.equal(chat.status.sendNow, undefined, 'a restart is due, so no Send now');
  // A mode picked and picked back in the same turn does not cancel it (SA-177).
  chat.setMode('acceptEdits');
  chat.setMode('ask');
  child.say(result());
  await tick();
  assert.ok(child.ended, 'closed once the turn is over');
  assert.deepEqual(effortRequests(child), [], 'no apply_flag_settings for Default');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  assert.ok(!spawns[1].args.includes('--effort'));
  assert.deepEqual(spawns[1].child.users(), ['second']);
});

test('Default with a level still waiting for the turn to end drops the level and restarts nothing', async () => {
  const { chat, spawns, logs } = makeChat();
  chat.send('first');
  await tick();
  const { child } = spawns[0];
  chat.setEffort('high');
  chat.setEffort(undefined);
  chat.send('second');
  child.say(result());
  await tick();
  assert.deepEqual(effortRequests(child), [], 'the level never went, so nothing is sent');
  assert.equal(child.ended, false, 'and the process stays');
  assert.equal(spawns.length, 1);
  assert.deepEqual(child.users(), ['first', 'second']);
  assert.ok(logs.some((l) => /^Effort: default \(was high\)\.$/.test(l)));
});

test('Default with no process up only changes the pick: the next process starts with no --effort', async () => {
  const { chat, spawns } = makeChat({ effort: 'low' });
  chat.setEffort(undefined);
  assert.equal(chat.chosenEffort, undefined);
  chat.send('hi');
  await tick();
  const { child } = spawns[0];
  assert.ok(!spawns[0].args.includes('--effort'));
  child.say(result());
  await tick();
  // Started with no --effort, so a level picked and dropped in one go leaves it as it is.
  chat.send('more');
  await tick();
  chat.setEffort('medium');
  chat.setEffort(undefined);
  child.say(result());
  await tick();
  assert.equal(child.ended, false);
  assert.deepEqual(effortRequests(child), []);
  // Once a level was sent, Default restarts it.
  chat.setEffort('medium');
  chat.setEffort(undefined);
  assert.ok(child.ended);
});

test('an effort picked during a turn is sent once the turn ends, before the queued message', async () => {
  const { chat, spawns } = makeChat();
  chat.send('first');
  await tick();
  const { child } = spawns[0];
  chat.setEffort('low');
  chat.setEffort('medium');
  chat.setModel('sonnet');
  chat.send('second');
  assert.deepEqual(effortRequests(child), [], 'never halfway through a turn');
  child.say(result());
  await tick();
  const lines = child.written.map((l) => JSON.parse(l));
  const set = lines.findIndex((m) => m.type === 'control_request' && m.request.subtype === 'apply_flag_settings');
  const model = lines.findIndex((m) => m.type === 'control_request' && m.request.subtype === 'set_model');
  const next = lines.findIndex((m) => m.type === 'user' && m.message.content === 'second');
  assert.ok(set >= 0 && next > set, 'the effort goes before the next message');
  assert.ok(model >= 0 && next > model, 'and so does a model picked in the same turn');
  assert.deepEqual(effortRequests(child).map((r) => r.request.settings.effortLevel), ['medium'], 'only the last pick');
  assert.equal(spawns.length, 1, 'no restart');
});

test('a CLI that refuses the effort request is restarted between turns, and the new process starts with --effort', async () => {
  const { chat, spawns } = makeChat();
  chat.send('hi');
  await tick();
  spawns[0].child.say(result());
  await tick();
  chat.setEffort('xhigh');
  const [req] = effortRequests(spawns[0].child);
  spawns[0].child.say(effortReply(false, req.request_id));
  await tick();
  assert.ok(spawns[0].child.ended, 'the old process is closed');
  chat.send('again');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  assert.equal(argEffort(spawns[1].args), 'xhigh');
  assert.deepEqual(effortRequests(spawns[1].child), [], 'nothing to send to a process started at it');
  // A reply nobody asked for changes nothing.
  spawns[1].child.say(effortReply(false, 'effort-999'));
  await tick();
  assert.ok(!spawns[1].child.ended);
});

/** A chat whose effort request, picked during the first turn, went out after it and is waiting while 'second' runs. */
async function effortSentBeforeTurn(overrides = {}) {
  const h = makeChat(overrides);
  h.chat.send('first');
  await tick();
  h.chat.setEffort('xhigh');
  h.chat.send('second');
  h.spawns[0].child.say(result());
  await tick();
  const [req] = effortRequests(h.spawns[0].child);
  assert.ok(req, 'the effort request went once the first turn ended');
  assert.equal(h.chat.status.busy, true, "and 'second' is running");
  return { ...h, req, child: h.spawns[0].child };
}

test('an effort refusal during a turn still restarts after it when Claude Code changes its own mode in that turn', async () => {
  const { chat, spawns, req, child } = await effortSentBeforeTurn();
  child.say(effortReply(false, req.request_id));
  await tick();
  assert.equal(child.ended, false, 'never halfway through a turn');
  assert.equal(chat.status.sendNow, undefined, 'a restart is due, so no Send now');
  // Claude Code goes into Plan by itself and back out of it into the mode the picker shows, all in this turn.
  child.say({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan', session_id: 'sess-0001' });
  child.say({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id: 'sess-0001' });
  chat.send('third');
  child.say(result());
  await tick();
  assert.ok(child.ended, 'the process that kept the old effort is closed');
  await tick();
  await tick();
  assert.equal(spawns.length, 2);
  assert.equal(argEffort(spawns[1].args), 'xhigh', 'the next process starts at the picked effort');
  assert.deepEqual(spawns[1].child.users(), ['third']);
});

test('an effort refusal during a turn still restarts after it when the user picks back the mode the process runs in', async () => {
  const { chat, spawns, req, child } = await effortSentBeforeTurn();
  child.say(effortReply(false, req.request_id));
  // A pick that needs a restart, then one that does not: the effort's restart stays due.
  chat.setMode('acceptEdits');
  chat.setMode('ask');
  child.say(result());
  await tick();
  assert.ok(child.ended);
  chat.send('third');
  await tick();
  await tick();
  assert.equal(argEffort(spawns[1].args), 'xhigh');
});

test('an effort request with no reply is taken as refused: the process restarts between turns with --effort', async (t) => {
  // Mocked time: each 20 ms wait ends when the test ticks it, however slow the run is.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Between turns: the process closes once the wait is over.
  const idle = makeChat({ effortReplyWaitMs: 20 });
  idle.chat.send('hi');
  await tick();
  idle.spawns[0].child.say(result());
  await tick();
  idle.chat.setEffort('low');
  assert.equal(effortRequests(idle.spawns[0].child).length, 1);
  t.mock.timers.tick(20);
  await tick();
  assert.ok(idle.spawns[0].child.ended, 'no reply: the process is closed');
  assert.ok(idle.logs.some((l) => /no reply to the effort/i.test(l)));
  idle.chat.send('again');
  await tick();
  await tick();
  assert.equal(argEffort(idle.spawns[1].args), 'low');
  assert.deepEqual(effortRequests(idle.spawns[1].child), []);

  // During a turn: the restart waits for the turn's result. A late reply after that changes nothing.
  const { chat, spawns, req, child, logs } = await effortSentBeforeTurn({ effortReplyWaitMs: 20 });
  t.mock.timers.tick(20);
  await tick();
  assert.equal(child.ended, false, 'never halfway through a turn');
  child.say(effortReply(true, req.request_id));
  assert.ok(logs.some((l) => /after the chat gave up/.test(l)));
  child.say(result());
  await tick();
  assert.ok(child.ended, 'closed once the turn is over');
  chat.send('third');
  await tick();
  await tick();
  assert.equal(argEffort(spawns[1].args), 'xhigh');

  // A reply in time settles it: no restart once the wait is over.
  const ok = makeChat({ effortReplyWaitMs: 20 });
  ok.chat.send('hi');
  await tick();
  ok.spawns[0].child.say(result());
  await tick();
  ok.chat.setEffort('high');
  ok.spawns[0].child.say(effortReply(true, effortRequests(ok.spawns[0].child)[0].request_id));
  t.mock.timers.tick(20);
  await tick();
  assert.equal(ok.spawns[0].child.ended, false);

  // A process that is restarted anyway drops the wait: the new one starts at the level.
  const gone = makeChat({ effortReplyWaitMs: 20 });
  gone.chat.send('hi');
  await tick();
  gone.spawns[0].child.say(result());
  await tick();
  gone.chat.setEffort('max');
  gone.chat.setMode('acceptEdits');
  gone.chat.send('again');
  await tick();
  await tick();
  assert.equal(gone.spawns.length, 2);
  t.mock.timers.tick(20);
  await tick();
  assert.equal(gone.spawns[1].child.ended, false, "the old process's wait does not close the new one");
});

test('an effort picked with no process up, or while one closes, goes on the next start as --effort', async () => {
  const { chat, spawns } = makeChat();
  chat.setEffort('low');
  chat.send('hi');
  await tick();
  assert.equal(argEffort(spawns[0].args), 'low');
  assert.deepEqual(effortRequests(spawns[0].child), []);
  spawns[0].child.say(result());
  await tick();
  chat.setMode('plan');
  chat.setEffort('max');
  chat.send('again');
  await tick();
  await tick();
  assert.equal(argEffort(spawns[1].args), 'max');
  assert.deepEqual(effortRequests(spawns[0].child), [], 'no request to a process on its way out');
});

test("the chat bar's state carries the effort picked and the session's last one", () => {
  const s = chatStateMessage(undefined, 'ask', 0, false, undefined, { picked: 'high', used: 'medium' });
  assert.equal(s.effort, 'high');
  assert.equal(s.usedEffort, 'medium');
  assert.equal(chatStateMessage(undefined, 'ask').effort, '', 'Default');
});

test('a message for a subagent goes as a client-composed turn asking the main session to pass it on (SA-279)', async () => {
  const { chat, spawns } = makeChat();
  const text = 'Also check "the docs" folder\n/help is not a command here, nor is @notes.txt a file.';
  chat.sendToSubagent('a0123456789abcdef', 'Subagent "Watch the build"', text);
  await tick();
  const { child } = spawns[0];
  const userLines = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type === 'user');
  const [line] = userLines();
  assert.equal(line.client_composed, true, 'Claude Code runs no slash command and expands no @path in it');
  assert.equal(line.parent_tool_use_id, null, 'a main-thread turn: Claude Code routes nothing to a subagent itself');
  assert.ok(line.message.content.includes(`<message-for-subagent>\n${text}\n</message-for-subagent>`), 'the text, word for word');
  assert.match(
    line.message.content,
    /^Pass the message below on to the running subagent Subagent "Watch the build" \(agent ID a0123456789abcdef\) with SendMessage, to: "a0123456789abcdef"/,
  );
  // Shown in the chat as it goes, like any message; a typed one after it is not composed, and waits its turn.
  assert.equal(chat.live.pieces.filter((p) => p.kind === 'user').length, 1);
  chat.send('And a typed one.');
  child.say(result());
  await tick();
  assert.equal(userLines().length, 2);
  assert.equal(userLines()[1].message.content, 'And a typed one.');
  assert.ok(!('client_composed' in userLines()[1]), 'a typed message is sent as before');
  // Queued behind a running turn, it waits like a typed one.
  chat.sendToSubagent('a0123456789abcdef', 'Subagent', 'Later.');
  await tick();
  assert.equal(userLines().length, 2, 'not written while a turn runs');
  assert.equal(chat.status.queued, 1);
  child.say(result());
  await tick();
  const last = userLines().at(-1);
  assert.equal(last.client_composed, true);
  assert.match(last.message.content, /<message-for-subagent>\nLater\.\n<\/message-for-subagent>$/);
  // An empty message is not sent.
  chat.sendToSubagent('a0123456789abcdef', 'Subagent', '  \n ');
  assert.equal(chat.status.queued, 0);
});

// ---------- a message for a subagent taken back unsent (SA-279, was SA-284) ----------

/** A chat with a turn running and, queued behind it, a typed message, a message for a subagent, and another typed one. */
async function chatWithQueuedRelay(overrides = {}) {
  const relays = [];
  const made = makeChat({ onRelayUnsent: (r) => relays.push(...r), ...overrides });
  made.chat.send('first');
  made.chat.sendToSubagent('a0123456789abcdef', 'Subagent', 'Check the docs too.');
  made.chat.send('after');
  made.chat.send('later');
  await tick();
  return { ...made, relays };
}
const { relayUnsentNote } = require('../out/runMessage');
const relayBubble = (chat) => chat.live.pieces.find((p) => p.kind === 'user' && p.queued && p.text.startsWith('Pass the message below'));

test('Stop: typed messages go back to the box in their order, a queued relay goes back to its run only', async () => {
  const { chat, spawns, unsent, relays } = await chatWithQueuedRelay();
  chat.send('second');
  // The queue is now: the relay, "after", "later", "second".
  chat.interrupt();
  assert.deepEqual(unsent, ['after', 'later', 'second'], 'no wrapper text in the main box');
  assert.deepEqual(relays, [{ agentId: 'a0123456789abcdef', text: 'Check the docs too.', why: 'stop' }], 'the text the user typed, not the wrapper');
  assert.equal(chat.status.queued, 0);
  assert.ok(!spawns[0].child.users().some((u) => u.includes('message-for-subagent')), 'never written');
});

test('Edit and Remove on a queued relay: it goes back to its run, never to the main box; a typed one comes back as before', async () => {
  const { chat, unsent, relays } = await chatWithQueuedRelay();
  const edited = chat.takeQueued(relayBubble(chat).id, 'edit');
  assert.deepEqual(edited.relay, { agentId: 'a0123456789abcdef', text: 'Check the docs too.' }, 'marked, so the caller keeps it out of the box');
  assert.deepEqual(relays, [{ agentId: 'a0123456789abcdef', text: 'Check the docs too.', why: 'edit' }]);
  assert.deepEqual(unsent, []);
  const typed = chat.live.pieces.find((p) => p.kind === 'user' && p.queued && p.text === 'after');
  const back = chat.takeQueued(typed.id, 'edit');
  assert.equal(back.text, 'after');
  assert.equal(back.relay, undefined);
  assert.equal(relays.length, 1, 'a typed message is not a relay');
  assert.equal(chat.status.queued, 1, '"later" still waits');

  chat.sendToSubagent('a0123456789abcdef', 'Subagent', 'Never mind.');
  chat.takeQueued(relayBubble(chat).id, 'remove');
  assert.deepEqual(relays.at(-1), { agentId: 'a0123456789abcdef', text: 'Never mind.', why: 'remove' });
  assert.deepEqual(unsent, []);
});

test('end(): typed messages go back to the box, a queued relay to its run', async () => {
  const { chat, spawns, unsent, relays } = await chatWithQueuedRelay();
  const ended = chat.end(50);
  // The running turn may finish; nothing queued is written after it.
  spawns[0].child.say(result());
  await ended;
  assert.ok(!spawns[0].child.users().some((u) => u.includes('message-for-subagent')), 'never written');
  assert.deepEqual(unsent, ['after', 'later']);
  assert.deepEqual(relays, [{ agentId: 'a0123456789abcdef', text: 'Check the docs too.', why: 'end' }]);
});

test('a crash: the unheard message and typed ones go back to the box in order, a queued relay to its run', async () => {
  const { chat, spawns, unsent, relays } = await chatWithQueuedRelay();
  spawns[0].child.emit('exit', 1, null);
  assert.deepEqual(unsent, ['first', 'after', 'later']);
  assert.deepEqual(relays, [{ agentId: 'a0123456789abcdef', text: 'Check the docs too.', why: 'exit' }]);
});

test('Claude Code would not start: typed messages go back to the box, a relay to its run', async () => {
  const { unsent, relays } = await chatWithQueuedRelay({
    spawn: () => {
      throw new Error('spawn EINVAL');
    },
  });
  assert.deepEqual(unsent, ['first', 'after', 'later']);
  assert.deepEqual(relays, [{ agentId: 'a0123456789abcdef', text: 'Check the docs too.', why: 'start' }]);
});

test('with nothing to take a relay back, it is dropped with a log line and still kept out of the box', async () => {
  const { chat, unsent, logs } = await chatWithQueuedRelay({ onRelayUnsent: undefined });
  chat.interrupt();
  assert.deepEqual(unsent, ['after', 'later']);
  assert.ok(logs.some((l) => /1 message\(s\) for a subagent taken back unsent \(stop\)/.test(l)));
});

test('relayUnsentNote says why the run\'s message was not sent and that its text is back', () => {
  for (const why of ['stop', 'edit', 'remove', 'end', 'exit', 'start']) {
    assert.match(relayUnsentNote(why), /^Not sent: .+\. Your message is back in the box\.$/, why);
  }
  assert.match(relayUnsentNote('stop'), /main session was stopped/);
});

test('userLine marks a composed turn and nothing else', () => {
  assert.deepEqual(JSON.parse(userLine('hi', [], true)), { type: 'user', message: { role: 'user', content: 'hi' }, parent_tool_use_id: null, session_id: '', client_composed: true });
  assert.ok(!('client_composed' in JSON.parse(userLine('hi'))));
});

// ---------- stopping one subagent (SA-280) ----------

const { stopTaskLine, STOP_TASK_WAIT_MS } = require('../out/claudeChat');
const stopRequests = (child) => child.controls().filter((m) => m.type === 'control_request' && m.request?.subtype === 'stop_task');
const taskNote = (taskId, status) => ({ type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: 'toolu_X', status, summary: 'Agent stopped', session_id: 'sess-0001' });

test('the stop_task line names the task and nothing else', () => {
  const line = stopTaskLine('stop-task-3', 'a0123456789abcdef');
  assert.ok(line.endsWith('\n'));
  assert.deepEqual(JSON.parse(line), { type: 'control_request', request_id: 'stop-task-3', request: { subtype: 'stop_task', task_id: 'a0123456789abcdef' } });
});

test("stopTask writes stop_task and says stopped only on the task's own notification, not on the reply", async () => {
  const { chat, spawns } = makeChat();
  chat.send('Start a subagent.');
  await tick();
  const { child } = spawns[0];
  let settled;
  const done = chat.stopTask('a0123456789abcdef').then((r) => (settled = r));
  const [req] = stopRequests(child);
  assert.equal(req.request.task_id, 'a0123456789abcdef');
  // A second press while it waits shares the same request.
  void chat.stopTask('a0123456789abcdef');
  assert.equal(stopRequests(child).length, 1);
  // Claude Code's success reply comes for any id, so it settles nothing; another task's notification neither.
  child.say({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response: {} } });
  child.say(taskNote('b0000001', 'stopped'));
  await tick();
  assert.equal(settled, undefined);
  child.say(taskNote('a0123456789abcdef', 'stopped'));
  assert.equal(await done, 'stopped');
  // The turn it stopped from goes on: the chat is still replying.
  assert.equal(chat.replying, true);
  assert.ok(!child.controls().some((m) => m.request?.subtype === 'interrupt'), 'the turn is not interrupted');
});

test('stopTask: a run that ended by itself first, the process exiting, or no chat process, is not running', async () => {
  const { chat, spawns } = makeChat();
  assert.equal(await chat.stopTask('a0123456789abcdef'), 'not-running', 'no process: nothing written');
  chat.send('Start a subagent.');
  await tick();
  const { child } = spawns[0];
  assert.equal(await chat.stopTask('not an id!'), 'not-running');
  assert.equal(stopRequests(child).length, 0, 'an id that is not one is never written');
  const ended = chat.stopTask('a0123456789abcdef');
  child.say(taskNote('a0123456789abcdef', 'completed'));
  assert.equal(await ended, 'not-running');
  const gone = chat.stopTask('a0123456789abcdef');
  child.emit('exit', 1, null);
  assert.equal(await gone, 'not-running');
});

test("stopTask stops a background shell by its task id, as Claude Code's notification for it says (SA-294)", async () => {
  const { chat, spawns } = makeChat();
  chat.send('Start a background shell.');
  await tick();
  const { child } = spawns[0];
  const done = chat.stopTask('bhxqfgix5');
  const [req] = stopRequests(child);
  assert.deepEqual(req.request, { subtype: 'stop_task', task_id: 'bhxqfgix5' });
  // What Claude Code 2.1.337 writes for a stopped shell: the task's update, its notification, the list, then the reply.
  child.say({ type: 'system', subtype: 'task_updated', task_id: 'bhxqfgix5', patch: { status: 'killed' }, session_id: 'sess-0001' });
  child.say({ type: 'system', subtype: 'task_notification', task_id: 'bhxqfgix5', tool_use_id: 'toolu_SH', status: 'stopped', summary: 'Watch the build', session_id: 'sess-0001' });
  child.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id: 'sess-0001' });
  child.say({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response: {} } });
  assert.equal(await done, 'stopped');
  assert.ok(!child.controls().some((m) => m.request?.subtype === 'interrupt'), 'the turn is not interrupted');
});

test('stopTask gives up when no notification comes in time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chat } = makeChat();
  chat.send('Start a subagent.');
  await tick();
  const waiting = chat.stopTask('a0123456789abcdef');
  t.mock.timers.tick(STOP_TASK_WAIT_MS);
  assert.equal(await waiting, 'not-running');
});

test('a chat is left behind once the log has a message from after its process exited, or after it was made if none started (SA-478)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { chat, spawns } = makeChat();
  chat.send('hello');
  await tick();
  spawns[0].child.say(result());
  t.mock.timers.tick(5_000);
  assert.equal(chat.leftBehind({ lastTime: Date.now() + 1 }), false, 'its process is up');
  spawns[0].child.emit('exit', 0, null);
  assert.equal(chat.active, false);
  assert.equal(chat.leftBehind({}), false);
  assert.equal(chat.leftBehind({ lastTime: Date.now() }), false, "its own process's last message");
  assert.equal(chat.leftBehind({ lastTime: Date.now() + 1 }), true);

  const { chat: never } = makeChat({ launch: () => ({ error: 'No claude here.' }) });
  never.send('hello');
  await tick();
  assert.equal(never.active, false);
  assert.equal(never.leftBehind({ lastTime: Date.now() - 1 }), false, 'the session as it was when the chat was made');
  assert.equal(never.leftBehind({ lastTime: Date.now() + 1 }), true);
});

test('a chat is left behind once its process exited after a reply it never said was logged; its own replies never count (SA-478)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { chat, spawns } = makeChat();
  // What the session's log says of its last reply, logged `ago` before now.
  const log = (id, ago = 0) => ({ lastTime: Date.now() - ago, lastReply: { id, at: Date.now() - ago } });
  const before = log('msg_before', 1);
  chat.send('hello');
  await tick();
  const { child } = spawns[0];
  t.mock.timers.tick(1_000);
  child.say({ type: 'assistant', message: { id: 'msg_own', content: [{ type: 'text', text: 'Hi.' }] }, uuid: 'u-own' }, result());
  // A turn Claude Code starts by itself, for a background agent that reports back.
  child.say({ type: 'system', subtype: 'init' }, { type: 'assistant', message: { id: 'msg_handback', content: [] }, uuid: 'u-handback' }, result());
  // A record without a message id goes by its uuid.
  child.say({ type: 'system', subtype: 'init' }, { type: 'assistant', message: { content: [] }, uuid: 'u-no-id' }, result());
  // A turn still running as the process ends: only its reply's start was said.
  child.say({ type: 'system', subtype: 'init' }, { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_cut', content: [] } } });
  t.mock.timers.tick(1_000);
  assert.equal(chat.leftBehind(log('msg_elsewhere')), false, 'its process is up');
  child.emit('exit', 1, null);
  assert.equal(chat.active, false);
  for (const id of ['msg_own', 'msg_handback', 'u-no-id', 'msg_cut']) {
    assert.equal(chat.leftBehind(log(id, 500)), false, id);
  }
  assert.equal(chat.leftBehind(before), false, 'from before the chat');
  assert.equal(chat.leftBehind(log('msg_elsewhere', 500)), true);
});

test("a chat's errors can be taken to another chat, and go with its next message (SA-478)", async () => {
  const { chat: failed } = makeChat({ launch: () => ({ error: 'No claude here.' }) });
  failed.send('hello');
  await tick();
  failed.live.notice('Only a note.', 'info');
  const errors = failed.live.takeErrors();
  assert.deepEqual(errors.map((p) => p.text), ['No claude here.']);
  assert.deepEqual(failed.live.pieces.map((p) => p.text), ['Only a note.']);

  const { chat } = makeChat();
  chat.live.addErrors(errors);
  assert.match(renderLive(chat.live.pieces, false), /No claude here\./);
  chat.send('again');
  assert.deepEqual(chat.live.pieces.map((p) => p.text), ['again']);
});

// ---------- a worker's settings that Claude Code refused (SA-622) ----------

const WORKER_FILE = path.join(path.sep, 'storage', 'worker-settings', 'settings-0123456789abcdef.json');
const settingsReplies = Object.fromEntries(readStream('worker-settings.jsonl').map(({ case: name, ...reply }) => [name, reply]));
const settingsRequests = (child) => child.controls().filter((c) => c.request?.subtype === 'get_settings');
const interrupts = (child) => child.controls().filter((c) => c.request?.subtype === 'interrupt').length;
const subtypes = (child) => child.written.map((l) => JSON.parse(l)).map((m) => (m.type === 'user' ? 'user' : m.request.subtype));
const errorNotices = (chat) => chat.live.pieces.filter((p) => p.kind === 'notice' && p.tone === 'error').map((p) => p.text);
const turnInit = (mode = 'default') => ({ type: 'system', subtype: 'init', session_id: 'sess-0001', model: 'm', permissionMode: mode });
const replayed = (text, uuid) => ({ type: 'user', message: { role: 'user', content: text }, session_id: 'sess-0001', uuid, isReplay: true });
const stoppedResult = () => result({ subtype: 'error_during_execution', is_error: true, stop_reason: null, terminal_reason: 'aborted_streaming', errors: ['[ede_diagnostic]'] });

/** A chat whose processes get WORKER_FILE, and refuse it when the reply says so. `answer` replies to its process's request. */
function workerChat(overrides = {}) {
  const asked = [];
  const made = makeChat({
    onCommands: () => undefined,
    startArgs: () => ['--mcp-config', '{}', '--settings', WORKER_FILE],
    onSettings: (response, file, running) => {
      asked.push({ file, running });
      return response.errors ? `REFUSED${running ? ', stopped' : ''}` : undefined;
    },
    ...overrides,
  });
  const answer = (child, name) => child.say(withRequestId(settingsReplies[name], settingsRequests(child)[0].request_id));
  const answerInitialize = (child) => child.say({ type: 'control_response', response: { subtype: 'success', request_id: child.controls()[0].request_id, response: { commands: [] } } });
  return { ...made, asked, answer, answerInitialize };
}

test('a process given --settings is asked once whether it took them, ahead of the message, which waits for no reply; any other is not asked', async () => {
  const { chat, spawns, asked, answer, unsent } = workerChat();
  chat.setEffort('high');
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  assert.deepEqual(subtypes(child), ['initialize', 'get_settings', 'user']);
  answer(child, 'good');
  assert.deepEqual(asked, [{ file: WORKER_FILE, running: true }]);
  child.say(turnInit(), replayed('one', 'u-1'), result());
  await tick();
  chat.send('two');
  await tick();
  child.say(turnInit(), replayed('two', 'u-2'), result());
  await tick();
  assert.deepEqual([settingsRequests(child).length, interrupts(child), errorNotices(chat), unsent], [1, 0, [], []]);
  // A restart asks its own process.
  chat.setMode('plan');
  await tick();
  chat.send('three');
  await tick();
  assert.deepEqual(subtypes(spawns[1].child), ['initialize', 'get_settings', 'user']);
  assert.notEqual(settingsRequests(spawns[1].child)[0].request_id, settingsRequests(child)[0].request_id);

  for (const other of [workerChat({ startArgs: () => ['--mcp-config', '{}'] }), workerChat({ startArgs: undefined }), workerChat({ onSettings: undefined })]) {
    other.chat.send('one');
    await tick();
    assert.deepEqual(subtypes(other.spawns[0].child), ['initialize', 'user']);
  }
});

test('refused settings stop the running turn as Stop does, say so, and the next message runs in the same process', async () => {
  const { chat, spawns, unsent, asked, answer, answerInitialize } = workerChat();
  chat.send('one');
  chat.send('waiting');
  await tick();
  const { child } = spawns[0];
  answerInitialize(child);
  answer(child, 'refused');
  assert.deepEqual(asked, [{ file: WORKER_FILE, running: true }]);
  assert.equal(interrupts(child), 1);
  assert.deepEqual([child.killed, child.ended], [false, false]);
  assert.deepEqual(unsent, ['waiting'], 'the queue comes back, as with Stop');
  assert.deepEqual(errorNotices(chat), ['REFUSED, stopped']);
  // The turn that begins after the interrupt was read gets one of its own.
  child.say({ type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-3', response: { still_queued: [] } } }, turnInit(), replayed('one', 'u-1'));
  assert.equal(interrupts(child), 2);
  // One sent after the warning waits for the turn to end, and can't be sent into it.
  chat.send('again');
  assert.equal(chat.status.sendNow ?? false, false);
  assert.equal(chat.sendNow(chat.live.pieces.find((p) => p.kind === 'user' && p.queued).id), false);
  child.say(stoppedResult());
  await tick();
  assert.equal(chat.status.lastTurn.interrupted, true);
  assert.deepEqual(unsent, ['waiting'], 'Claude Code had taken the first message in: it is in the session');
  assert.deepEqual(child.users(), ['one', 'again']);
  child.say(turnInit(), replayed('again', 'u-2'));
  assert.equal(interrupts(child), 2, 'not stopped again');
  child.say(result());
  await tick();
  assert.equal(chat.status.lastTurn.interrupted, undefined);
  assert.equal(spawns.length, 1);

  // A new process that refuses them again stops its first turn again.
  chat.setMode('plan');
  await tick();
  chat.send('later');
  await tick();
  answer(spawns[1].child, 'refused');
  assert.equal(interrupts(spawns[1].child), 1);
});

test('a reply that comes in the middle of the turn stops it too, and an open card is denied', async () => {
  const { chat, spawns, answer } = workerChat();
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  child.say(turnInit(), replayed('one', 'u-1'), { type: 'control_request', request_id: 'ask-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1' } });
  assert.equal(chat.live.pendingPermissions().length, 1);
  answer(child, 'refused');
  assert.equal(chat.live.pendingPermissions().length, 0);
  assert.equal(interrupts(child), 1);
  child.say(stoppedResult());
  await tick();
  assert.equal(chat.status.busy, false);
  assert.deepEqual(errorNotices(chat), ['REFUSED, stopped']);
});

test('a message Claude Code had not taken in when refused settings stopped the turn goes back to the box, once', async () => {
  const log = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, uuid: 'u-1', timestamp: new Date().toISOString() });
  for (const [name, readLog, back] of [
    ['no log to read', undefined, ['one']],
    ['not in the log', () => '', ['one']],
    ['in the log', () => log('one'), []],
  ]) {
    const { chat, spawns, unsent, answer } = workerChat({ readLog });
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    answer(child, 'refused');
    child.say(stoppedResult());
    await tick();
    assert.deepEqual(unsent, back, name);
    assert.equal(chat.live.pieces.filter((p) => p.kind === 'user').length, back.length ? 0 : 1, name);
    assert.equal(chat.status.busy, false, name);
    assert.deepEqual(errorNotices(chat), ['REFUSED, stopped'], name);
    assert.deepEqual(child.users(), ['one'], `${name}: never sent twice`);
    // Its process ending later gives nothing back again.
    child.emit('exit', 1, null);
    assert.deepEqual(unsent, back, name);
  }
  // One for a subagent goes back to the run, never to the box.
  const relays = [];
  const { chat, spawns, unsent, answer } = workerChat({ onRelayUnsent: (r) => relays.push(...r) });
  chat.sendToSubagent('agent-1', 'demo', 'to the run');
  await tick();
  answer(spawns[0].child, 'refused');
  spawns[0].child.say(stoppedResult());
  await tick();
  assert.deepEqual([unsent, relays], [[], [{ agentId: 'agent-1', text: 'to the run', why: 'stop' }]]);
});

test("a turn of Claude Code's own ends first: the message behind it is stopped as its turn begins, not given back", async () => {
  const { chat, spawns, unsent, answer } = workerChat();
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  child.say(turnInit(), { type: 'user', message: { role: 'user', content: '<task-notification>done</task-notification>' }, uuid: 'n-1', isReplay: true, isSynthetic: true, origin: { kind: 'task-notification' } });
  answer(child, 'refused');
  child.say(stoppedResult());
  await tick();
  assert.equal(chat.status.busy, true);
  assert.deepEqual(unsent, []);
  child.say(turnInit(), replayed('one', 'u-1'));
  assert.equal(interrupts(child), 2);
  child.say(stoppedResult());
  await tick();
  assert.deepEqual([chat.status.busy, unsent], [false, []]);
});

test('a process started without a message (Remote Control) only warns, and what is sent after that runs', async () => {
  const { chat, spawns, asked, answer } = workerChat();
  chat.setRemoteControl(true);
  await tick();
  const { child } = spawns[0];
  assert.deepEqual(subtypes(child), ['initialize', 'get_settings', 'remote_control']);
  answer(child, 'refused');
  assert.deepEqual(asked, [{ file: WORKER_FILE, running: false }]);
  assert.deepEqual([interrupts(child), errorNotices(chat)], [0, ['REFUSED']]);
  chat.send('one');
  await tick();
  child.say(turnInit(), replayed('one', 'u-1'), result());
  await tick();
  assert.deepEqual([interrupts(child), chat.status.lastTurn.interrupted], [0, undefined]);
});

test('a refused, odd, late or missing get_settings reply shows nothing and stops nothing', async () => {
  const quiet = async (say, passed = []) => {
    const { chat, spawns, asked, unsent, logs } = workerChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    say(child, settingsRequests(child)[0].request_id);
    child.say(turnInit(), replayed('one', 'u-1'), result());
    await tick();
    assert.deepEqual([interrupts(child), errorNotices(chat), unsent, chat.status.busy], [0, [], [], false]);
    assert.equal(asked.length, passed.length);
    return logs;
  };
  await quiet(() => undefined);
  const logs = await quiet((child, id) => child.say({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'Unsupported control request subtype: get_settings' } }));
  // Claude Code's text could hold a value: it is not logged.
  assert.ok(logs.some((l) => /^get_settings: an error reply/.test(l)) && !logs.some((l) => l.includes('Unsupported')), logs.join('\n'));
  await quiet((child) => child.say(withRequestId(settingsReplies.refused, 'settings-of-an-older-process')));
  await quiet((child, id) => child.say({ type: 'control_response', response: { subtype: 'success', request_id: id, response: {} } }), ['odd']);

  // The process has exited: its reply is not about the next one.
  const { chat, spawns, asked, answer } = workerChat();
  chat.send('one');
  await tick();
  {
    const { child } = spawns[0];
    child.say(turnInit(), replayed('one', 'u-1'), result());
    await tick();
    child.emit('exit', 0, null);
    answer(child, 'refused');
  }
  assert.deepEqual(asked, []);
});

test('a process that dies after only the replies to initialize and get_settings gives the message back', async () => {
  for (const name of ['good', 'refused']) {
    const { chat, spawns, unsent, answer, answerInitialize } = workerChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    answerInitialize(child);
    answer(child, name);
    child.emit('exit', 1, null);
    assert.deepEqual(unsent, ['one'], name);
    assert.equal(chat.status.busy, false);
  }
});
const interruptReplies = (child, from = 0) =>
  child
    .controls()
    .filter((c) => c.request?.subtype === 'interrupt')
    .slice(from)
    .map((c) => ({ type: 'control_response', response: { subtype: 'success', request_id: c.request_id, response: { still_queued: [] } } }));

test("a process that dies after the reply to the refused settings' own interrupt gives the message back, once", async () => {
  const other = JSON.stringify({ type: 'user', message: { role: 'user', content: 'something else' }, uuid: 'u-9', timestamp: new Date().toISOString() });
  for (const [name, text, overrides] of [
    ['a new session, no log to read', 'one', { sessionId: undefined }],
    ['a command, with a log', '/review the change', { readLog: () => other }],
    ['a plain message, with a log', 'one', { readLog: () => other }],
  ]) {
    const { chat, spawns, unsent, answer, answerInitialize } = workerChat(overrides);
    chat.send(text);
    await tick();
    const { child } = spawns[0];
    answerInitialize(child);
    answer(child, 'refused');
    child.say(...interruptReplies(child));
    child.emit('exit', 1, null);
    assert.deepEqual(unsent, [text], name);
    assert.equal(chat.live.pieces.filter((p) => p.kind === 'user').length, 0, name);
    assert.equal(chat.status.busy, false, name);
  }
});

test("a late reply to the refused settings' interrupts is no sign that the next message was read", async () => {
  const { chat, spawns, unsent, answer } = workerChat();
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  answer(child, 'refused');
  child.say(turnInit(), replayed('one', 'u-1'));
  chat.send('again');
  child.say(stoppedResult());
  await tick();
  assert.deepEqual(child.users(), ['one', 'again']);
  assert.equal(interruptReplies(child).length, 2);
  child.say(...interruptReplies(child));
  child.emit('exit', 1, null);
  assert.deepEqual(unsent, ['again']);
});

test('End chat now while refused settings stop the turn gives a message never taken in back, unless the log has it', async () => {
  const record = JSON.stringify({ type: 'user', message: { role: 'user', content: 'one' }, uuid: 'u-1', timestamp: new Date().toISOString() });
  for (const [name, readLog, back] of [
    ['no log to read', undefined, ['one']],
    ['not in the log', () => '', ['one']],
    ['in the log', () => record, []],
  ]) {
    const { chat, spawns, unsent, answer } = workerChat({ readLog });
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    answer(child, 'refused');
    const ended = chat.stopNow();
    child.say(...interruptReplies(child));
    child.emit('exit', 0, null);
    await ended;
    assert.deepEqual(unsent, back, name);
  }
});

test('a Send now message that refused settings stopped is given back when neither a replay nor the log has it', async (t) => {
  // The wait for its turn is moved by hand, so a slow machine can't end it early (SA-661).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const record = JSON.stringify({ type: 'user', message: { role: 'user', content: 'two' }, uuid: 'u-2', timestamp: new Date().toISOString() });
  const run = async ({ readLog, say = [], refuse = true }) => {
    const made = workerChat({ readLog, earlyTurnWaitMs: 20 });
    const { chat, spawns, answer } = made;
    chat.send('one');
    await tick();
    chat.send('two');
    assert.equal(chat.sendNow(chat.live.pieces.find((p) => p.kind === 'user' && p.queued).id), true);
    const { child } = spawns[0];
    answer(child, refuse ? 'refused' : 'good');
    child.say(turnInit(), replayed('one', 'u-1'), stoppedResult());
    await tick();
    assert.deepEqual([chat.status.busy, made.unsent], [true, []], 'Claude Code may still run it');
    child.say(turnInit(), ...say, stoppedResult());
    assert.equal(interrupts(child), refuse ? 3 : 0, 'its turn is stopped as well');
    t.mock.timers.tick(19);
    assert.deepEqual(made.unsent, [], 'not before the wait is over');
    t.mock.timers.tick(1);
    assert.equal(chat.status.busy, false);
    assert.deepEqual(child.users(), ['one', 'two'], 'never sent twice');
    return made;
  };
  for (const readLog of [undefined, () => '']) {
    const { chat, unsent } = await run({ readLog });
    assert.deepEqual(unsent, ['two']);
    assert.equal(chat.live.pieces.filter((p) => p.kind === 'user' && p.text === 'two').length, 0);
  }
  assert.deepEqual((await run({ readLog: () => record })).unsent, []);
  assert.deepEqual((await run({ say: [replayed('two', 'u-2')] })).unsent, []);
  // Settings that were taken: as before, it counts as answered.
  assert.deepEqual((await run({ refuse: false })).unsent, []);
});

test("a message still waiting behind a turn of Claude Code's own that refused settings stopped is given back when no turn comes for it", async () => {
  const { chat, spawns, unsent, answer } = workerChat({ earlyTurnWaitMs: 20 });
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  child.say(turnInit(), { type: 'user', message: { role: 'user', content: '<task-notification>done</task-notification>' }, uuid: 'n-1', isReplay: true, isSynthetic: true, origin: { kind: 'task-notification' } });
  answer(child, 'refused');
  child.say(stoppedResult());
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual([chat.status.busy, unsent], [false, ['one']]);
  assert.equal(chat.live.pieces.filter((p) => p.kind === 'user').length, 0);
});

// ---------- a message that never began comes back (SA-576, SA-653) ----------

const TASK_NOTE = { type: 'user', message: { role: 'user', content: '<task-notification>done</task-notification>' }, uuid: 'n-1', isReplay: true, isSynthetic: true, origin: { kind: 'task-notification' } };
/** The log's record of a prompt with this text, logged now. */
const promptRecord = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, uuid: 'u-1', timestamp: new Date().toISOString() });
const reply = (id, response = {}) => ({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
/** Claude Code's replies to the requests of this kind it was sent. */
const repliesTo = (child, subtype) => child.controls().filter((c) => c.request?.subtype === subtype).map((c) => reply(c.request_id));
const hookLines = (event) => ['hook_started', 'hook_response'].map((subtype) => ({ type: 'system', subtype, hook_id: 'h-1', hook_name: event, hook_event: event, output: '', stdout: '', stderr: '', exit_code: 0, outcome: 'success', uuid: `h-${subtype}` }));

/** How the process ends: by itself, or with the chat, which the process then exits from or is killed for. */
const ENDINGS = {
  'it dies': async (chat, child) => void child.emit('exit', 1, null),
  'Stop It Now': (chat) => chat.stopNow(),
  'End chat': async (chat, child) => {
    const done = chat.end();
    child.emit('exit', 0, null);
    await done;
  },
  'Stop It Now, and it has to be killed': (chat, child) => {
    child.exitOnEnd = false;
    return chat.stopNow(1);
  },
};

test('a message that Claude Code never began is back in the box once, whatever was printed before and however the process ends', async () => {
  // What is printed after the message is written, and whether it comes back: with a log that lacks it, with none to read
  // (a new session), and the same two for one that starts with `/`.
  const always = [true, true, true, true];
  const never = [false, false, false, false];
  const rows = [
    ['nothing', () => [], always],
    ['the replies to initialize and get_settings', (child) => [...repliesTo(child, 'initialize'), withRequestId(settingsReplies.good, settingsRequests(child)[0].request_id)], always],
    ['the reply to Stop', (child, chat) => (chat.interrupt(), repliesTo(child, 'interrupt')), always],
    ['the reply to remote_control', (child, chat) => (chat.setRemoteControl(true), repliesTo(child, 'remote_control')), always],
    ['a SessionStart hook', () => hookLines('SessionStart'), always],
    ['a UserPromptSubmit hook', () => hookLines('UserPromptSubmit'), always],
    ['commands_changed', () => [{ type: 'system', subtype: 'commands_changed', commands: [] }], always],
    ['a line that is not JSON', () => ['a stray line'], always],
    ["a background subagent's line", () => [{ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { id: 'm-1', content: [] } }], always],
    // `init` opens a turn, but not always this message's.
    ["init, with nothing that says whose turn it is", () => [turnInit()], [true, false, false, false]],
    ["the init and replay of Claude Code's own turn", () => [turnInit(), TASK_NOTE], always],
    ['its init and replay', (child, chat, text) => [turnInit(), replayed(text, 'u-1')], never],
    ['its init and a stopped result', () => [turnInit(), stoppedResult()], never],
  ];
  for (const [printed, lines, back] of rows) {
    for (const [i, [text, readLog]] of [['one', () => ''], ['one', undefined], ['/review it', () => ''], ['/review it', undefined]].entries()) {
      for (const [how, end] of Object.entries(ENDINGS)) {
        const name = `${printed}; "${text}", ${readLog ? 'a log' : 'no log'}; ${how}`;
        const { chat, spawns, unsent } = workerChat({ readLog, ...(readLog ? {} : { sessionId: undefined }) });
        chat.send(text);
        await tick();
        const { child } = spawns[0];
        child.say(...lines(child, chat, text));
        await end(chat, child);
        assert.deepEqual(unsent, back[i] ? [text] : [], name);
        assert.equal(chat.live.pieces.some((p) => p.kind === 'user' && p.text === text), !back[i], `${name}: in the box or in the chat, never both`);
        assert.equal(chat.status.busy, false, name);
        assert.deepEqual([spawns.length, child.users()], [1, [text]], `${name}: never sent again`);
        child.emit('exit', 1, null);
        assert.equal(unsent.length, back[i] ? 1 : 0, `${name}: once`);
      }
    }
  }
});

test("replies to what the chat asked as the turn before ended are no sign that the next message began", async () => {
  for (const [name, overrides, text] of [
    ['a new session, no log to read', { sessionId: undefined }, 'two'],
    ['a command, no log', {}, '/review it'],
    ['a command, with a log', { readLog: () => '' }, '/review it'],
  ]) {
    for (const subtype of ['get_usage', 'set_model', 'apply_flag_settings']) {
      const { chat, spawns, unsent } = makeChat({ onLimits: () => undefined, ...overrides });
      chat.send('one');
      await tick();
      const { child } = spawns[0];
      child.say(turnInit(), replayed('one', 'u-0'));
      chat.setModel('sonnet');
      chat.setEffort('high');
      chat.send(text);
      child.say(result());
      await tick();
      assert.deepEqual(child.users(), ['one', text]);
      const replies = repliesTo(child, subtype);
      assert.equal(replies.length, 1, subtype);
      child.say(...replies);
      child.emit('exit', 1, null);
      assert.deepEqual(unsent, [text], `${name}, ${subtype}`);
    }
  }
});

test('a message that the log has is never given back, also when the process printed nothing', async () => {
  for (const text of ['one', '/review it']) {
    for (const [how, end] of Object.entries(ENDINGS)) {
      let log = '';
      const { chat, spawns, unsent } = makeChat({ readLog: () => log });
      chat.send(text);
      await tick();
      // Claude Code ran it after stdin had closed, say, and what it printed was never read.
      log = promptRecord(text);
      await end(chat, spawns[0].child);
      assert.deepEqual(unsent, [], `${text}; ${how}`);
      chat.live.forget(log);
      assert.equal(chat.live.pieces.filter((p) => p.kind === 'user').length, 0, `${text}; ${how}: only the log shows it`);
    }
  }
  // The turn it begins between End chat and the exit counts as well.
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  await tick();
  const done = chat.stopNow();
  spawns[0].child.say(turnInit());
  await done;
  assert.deepEqual(unsent, []);
});

const IMAGE = { mediaType: 'image/png', data: 'iVBORw0KGgo=' };
const OTHER_IMAGE = { mediaType: 'image/png', data: 'iVBORw0KGgoB' };
const blocksOf = (...images) => images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } }));
/** The log's record of a prompt that is an image alone, logged now. */
const imageRecord = (extra = {}, content = blocksOf(IMAGE)) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content }, uuid: 'u-1', timestamp: new Date().toISOString(), ...extra });
const queuedImage = (prompt = blocksOf(IMAGE), uuid = 'u-1') =>
  JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt, source_uuid: uuid, commandMode: 'prompt' }, uuid: 'a-1', timestamp: new Date().toISOString() });
/** A chat whose images given back are kept, and the texts of the messages they went with. */
function imageChat(overrides) {
  const back = [];
  return { ...makeChat({ onUnsent: (texts, images) => back.push({ texts, images }), ...overrides }), back };
}

test('an image sent with no text is not given back when the log has its record, and is when the log has none', async () => {
  const has = {
    'its prompt': () => imageRecord(),
    'its prompt, sent with an open file': () => imageRecord({}, [{ type: 'text', text: '<ide_opened_file>The user opened the file /work/demo/a.ts in the IDE.</ide_opened_file>' }, ...blocksOf(IMAGE)]),
    'its queued command': () => queuedImage(),
    "its prompt after another image's": () => [imageRecord({ uuid: 'u-0' }, blocksOf(OTHER_IMAGE)), imageRecord()].join('\n'),
  };
  const lacks = {
    nothing: () => '',
    "another image's prompt": () => imageRecord({}, blocksOf(OTHER_IMAGE)),
    "another image's queued command": () => queuedImage(blocksOf(OTHER_IMAGE)),
    'a prompt with one image more': () => imageRecord({}, blocksOf(IMAGE, OTHER_IMAGE)),
    'a prompt whose image is not in the record': () => imageRecord({}, [{ type: 'image', source: { type: 'file', file_id: 'f-1' } }]),
    'an image with a text': () => imageRecord({}, [{ type: 'text', text: 'look' }, ...blocksOf(IMAGE)]),
    'a prompt with neither': () => imageRecord({}, []),
    'a queued command with neither': () => queuedImage([]),
    'the same image from before it was sent': (sentAt) => imageRecord({ timestamp: new Date(sentAt - 1).toISOString() }),
    "Claude Code's own message": () => imageRecord({ origin: { kind: 'peer' } }),
    'a note of Claude Code': () => imageRecord({ isMeta: true }),
    "a tool's result": () => imageRecord({}, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: blocksOf(IMAGE) }, ...blocksOf(IMAGE)]),
  };
  for (const [records, comesBack] of [[has, false], [lacks, true]]) {
    for (const [what, record] of Object.entries(records)) {
      for (const [printed, lines] of [['nothing', []], ['a hook', hookLines('UserPromptSubmit')]]) {
        for (const [how, end] of Object.entries(ENDINGS)) {
          const name = `the log has ${what}; printed: ${printed}; ${how}`;
          let log = '';
          const { chat, spawns, back } = imageChat({ readLog: () => log });
          chat.send('', [IMAGE]);
          await tick();
          log = record(chat.live.pieces.find((p) => p.kind === 'user').sentAt);
          const { child } = spawns[0];
          child.say(...lines);
          await end(chat, child);
          child.emit('exit', 1, null);
          assert.deepEqual(back, comesBack ? [{ texts: [''], images: [IMAGE] }] : [], name);
          chat.live.forget(log);
          assert.equal(chat.live.pieces.filter((p) => p.kind === 'user').length, 0, `${name}: in the box or in the log, never in the chat as well`);
        }
      }
    }
  }
});

test('images sent with no text are known by all of them, in their order', async () => {
  for (const [logged, comesBack] of [[[IMAGE, OTHER_IMAGE], false], [[OTHER_IMAGE, IMAGE], true], [[IMAGE], true], [[OTHER_IMAGE], true]]) {
    let log = '';
    const { chat, spawns, back } = imageChat({ readLog: () => log });
    chat.send('', [IMAGE, OTHER_IMAGE]);
    await tick();
    log = imageRecord({}, blocksOf(...logged));
    spawns[0].child.emit('exit', 1, null);
    assert.deepEqual(back, comesBack ? [{ texts: [''], images: [IMAGE, OTHER_IMAGE] }] : []);
  }
});

test('one record of an image alone never counts for two messages', async () => {
  const own = (uuid) => imageRecord({ uuid });
  // The first ran, and its replay named its record. The same image, sent again, has one of its own or has not.
  for (const [log, comesBack] of [[() => own('u-1'), true], [() => [own('u-1'), own('u-2')].join('\n'), false]]) {
    let text = '';
    const { chat, spawns, back } = imageChat({ readLog: () => text });
    chat.send('', [IMAGE]);
    await tick();
    const { child } = spawns[0];
    child.say(turnInit(), replayed(blocksOf(IMAGE), 'u-1'), result());
    chat.send('', [IMAGE]);
    await tick();
    assert.equal(child.users().length, 2);
    text = log();
    await chat.stopNow();
    assert.deepEqual(back, comesBack ? [{ texts: [''], images: [IMAGE] }] : []);
  }
  // Neither has a replay, and the second was sent with Send now: the one record is the first's.
  for (const [log, comesBack] of [[() => own('u-1'), true], [() => [own('u-1'), queuedImage(undefined, 'u-2')].join('\n'), false]]) {
    let text = '';
    const { chat, spawns, back } = imageChat({ readLog: () => text });
    chat.send('', [IMAGE]);
    chat.send('', [IMAGE]);
    await tick();
    chat.sendNow(chat.live.pieces.find((p) => p.kind === 'user' && p.queued).id);
    assert.equal(spawns[0].child.users().length, 2);
    text = log();
    spawns[0].child.emit('exit', 1, null);
    assert.deepEqual(back, comesBack ? [{ texts: [''], images: [IMAGE] }] : []);
  }
});

test('of two images sent with no text, the one that never ran comes back, whichever the log has', async (t) => {
  // The second was sent with Send now, and neither has a replay.
  for (const [record, lost] of [
    [() => imageRecord(), OTHER_IMAGE],
    [() => imageRecord({}, blocksOf(OTHER_IMAGE)), IMAGE],
    [() => queuedImage(blocksOf(OTHER_IMAGE)), IMAGE],
  ]) {
    let log = '';
    const { chat, spawns, back } = imageChat({ readLog: () => log });
    chat.send('', [IMAGE]);
    chat.send('', [OTHER_IMAGE]);
    await tick();
    chat.sendNow(chat.live.pieces.find((p) => p.kind === 'user' && p.queued).id);
    log = record();
    spawns[0].child.emit('exit', 1, null);
    assert.deepEqual(back, [{ texts: [''], images: [lost] }]);
  }

  // The first one's replay named a uuid the log lacks (SA-195), and its record came after the second was sent, also when
  // that is the same image.
  let log = '';
  for (const second of [OTHER_IMAGE, IMAGE]) {
    log = '';
    const { chat, spawns, back } = imageChat({ readLog: () => log });
    chat.send('', [IMAGE]);
    await tick();
    spawns[0].child.say(turnInit(), replayed(blocksOf(IMAGE), 'u-elsewhere'));
    chat.send('', [second]);
    chat.sendNow(chat.live.pieces.find((p) => p.kind === 'user' && p.queued).id);
    log = imageRecord();
    spawns[0].child.emit('exit', 1, null);
    assert.deepEqual(back, [{ texts: [''], images: [second] }]);
  }

  // The first was sent with Send now and taken as answered after the wait, and is logged only after the second was sent.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  log = '';
  const settled = imageChat({ readLog: () => log, earlyTurnWaitMs: 20 });
  settled.chat.send('one');
  await tick();
  const { child } = settled.spawns[0];
  child.say(turnInit(), replayed('one', 'u-0'));
  settled.chat.send('', [IMAGE]);
  settled.chat.sendNow(settled.chat.live.pieces.find((p) => p.kind === 'user' && p.queued).id);
  child.say(result());
  t.mock.timers.tick(20);
  await tick();
  assert.equal(settled.chat.status.busy, false, 'taken as answered');
  settled.chat.send('', [OTHER_IMAGE]);
  await tick();
  assert.equal(child.users().length, 3);
  log = imageRecord();
  child.emit('exit', 1, null);
  assert.deepEqual(settled.back, [{ texts: [''], images: [OTHER_IMAGE] }]);
});

test('an image that Claude Code scaled down is known by its replay', () => {
  const live = new LiveChat();
  live.addUser('', false, [IMAGE]);
  const scaled = blocksOf({ mediaType: 'image/jpeg', data: '/9j/4AAQ' });
  // The log has the scaled copy: before the replay nothing says that it is this message's, so it shows twice (SA-684).
  live.forget(imageRecord({ uuid: 'u-log' }, scaled));
  assert.equal(live.pieces.length, 1);
  // The replay has it too, so the record is found also when the uuid it names is not the log's (SA-195).
  live.apply(replayed(scaled, 'u-elsewhere'));
  live.forget(imageRecord({ uuid: 'u-log' }, scaled));
  assert.deepEqual(live.pieces, []);
});

test('a message for a subagent that never began goes back to its run, never to the box', async () => {
  for (const [how, why] of [['it dies', 'exit'], ['Stop It Now', 'end']]) {
    const relays = [];
    const { chat, spawns, unsent } = makeChat({ onRelayUnsent: (r) => relays.push(...r) });
    chat.sendToSubagent('agent-1', 'demo', 'to the run');
    await tick();
    spawns[0].child.say(...hookLines('SessionStart'));
    await ENDINGS[how](chat, spawns[0].child);
    assert.deepEqual([unsent, relays], [[], [{ agentId: 'agent-1', text: 'to the run', why }]], how);
  }
});

// ---------- Stop pressed before Claude Code has begun the turn (SA-670) ----------

const NO_REPLAY_PROMPT = () => JSON.stringify({ ...TASK_NOTE, isReplay: undefined, isSynthetic: undefined, timestamp: new Date(Date.now() + 1000).toISOString() });
const bubbles = (chat, text) => chat.live.pieces.filter((p) => p.kind === 'user' && p.text === text).length;
const queuedId = (chat) => chat.live.pieces.find((p) => p.kind === 'user' && p.queued).id;

test('a turn that begins after Stop is stopped as it begins; what was sent after that Stop runs', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  assert.equal(chatStateMessage(chat.status, 'ask').stopping, false);
  chat.interrupt();
  child.say(...repliesTo(child, 'interrupt'));
  assert.equal(interrupts(child), 1);
  assert.deepEqual([chat.status.busy, chat.status.stopping, chatStateMessage(chat.status, 'ask').stopping], [true, true, true]);
  // Typed after Stop: it waits, and can't be sent into the turn that is to be stopped.
  chat.send('two');
  assert.equal(chat.status.sendNow, undefined);
  assert.equal(chat.sendNow(queuedId(chat)), false);
  child.say(turnInit());
  assert.equal(interrupts(child), 2);
  child.say(replayed('one', 'u-1'));
  assert.equal(chat.status.stopping, true);
  child.say(stoppedResult());
  await tick();
  assert.deepEqual([chat.status.lastTurn.interrupted, chat.status.stopping], [true, undefined]);
  assert.deepEqual([child.users(), unsent, bubbles(chat, 'one')], [['one', 'two'], [], 1]);
  child.say(turnInit(), replayed('two', 'u-2'));
  // Send now works again, and neither turn is stopped.
  chat.send('three');
  assert.equal(chat.sendNow(queuedId(chat)), true);
  child.say(result());
  child.say(turnInit(), replayed('three', 'u-3'), result());
  await tick();
  assert.deepEqual([interrupts(child), chat.status.busy, chat.status.lastTurn.interrupted, unsent], [2, false, undefined, []]);
});

test('Stop in the middle of a turn sends one interrupt, and a message sent with Send now, before it or after, runs', async () => {
  for (const [when, lines] of [['replayed', [turnInit(), replayed('one', 'u-1')]], ['before its replay', [turnInit()]]]) {
    const { chat, spawns, unsent } = makeChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    child.say(...lines);
    chat.send('early');
    assert.equal(chat.sendNow(queuedId(chat)), true);
    chat.interrupt();
    child.say(...repliesTo(child, 'interrupt'));
    if (lines.length === 1) {
      child.say(replayed('one', 'u-1'));
    } else {
      chat.send('after');
      assert.equal(chat.sendNow(queuedId(chat)), true, 'the turn is known to be the one that was stopped');
    }
    child.say(stoppedResult());
    await tick();
    assert.deepEqual([interrupts(child), chat.status.busy, chat.status.stopping], [1, true, undefined], when);
    child.say(turnInit(), replayed(lines.length === 1 ? 'early' : 'early\nafter', 'u-2'), result());
    await tick();
    assert.deepEqual([interrupts(child), chat.status.busy, unsent], [1, false, []], when);
  }
});

test("a turn of Claude Code's own that ends first doesn't use up the stop", async () => {
  // Whatever tells of that turn, or nothing does; and it can end by itself before the interrupt.
  for (const [name, lines, readLog] of [
    ['a replay', [TASK_NOTE], undefined],
    ['its prompt in the log', [], NO_REPLAY_PROMPT],
    ['nothing, the log is behind', [], () => ''],
    ['nothing, no log to read', [], undefined],
  ]) {
    for (const end of [stoppedResult, result]) {
      for (const stopAt of ['before', 'during']) {
        const { chat, spawns, unsent } = makeChat({ readLog });
        chat.send('one');
        await tick();
        const { child } = spawns[0];
        if (stopAt === 'before') chat.interrupt();
        child.say(turnInit(), ...lines);
        if (stopAt === 'during') chat.interrupt();
        const sent = interrupts(child);
        assert.equal(sent, stopAt === 'before' ? 2 : 1);
        child.say(end());
        await tick();
        const about = `${name}; ${end === result ? 'ended' : 'stopped'}; Stop ${stopAt}`;
        assert.deepEqual([chat.status.busy, chat.status.stopping, unsent, bubbles(chat, 'one')], [true, true, [], 1], about);
        child.say(turnInit());
        assert.equal(interrupts(child), sent + 1, about);
        child.say(replayed('one', 'u-1'), stoppedResult());
        await tick();
        assert.deepEqual([chat.status.busy, unsent, bubbles(chat, 'one')], [false, [], 1], about);
      }
    }
  }
});

test('a stopped turn that never said whose it was: the message is given back once no other begins, unless the log has it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [name, readLog, back] of [
    ['no log to read', undefined, true],
    ['not in the log', () => '', true],
    ['in the log', () => promptRecord('one'), false],
  ]) {
    for (const how of ['the wait ends', 'it dies', 'Stop It Now']) {
      const { chat, spawns, unsent } = makeChat({ readLog, earlyTurnWaitMs: 20 });
      chat.send('one');
      await tick();
      const { child } = spawns[0];
      chat.interrupt();
      child.say(turnInit(), stoppedResult());
      await tick();
      chat.send('two');
      assert.deepEqual([chat.status.busy, unsent, child.users()], [true, [], ['one']]);
      const about = `${name}; ${how}`;
      if (how === 'the wait ends') {
        t.mock.timers.tick(20);
        await tick();
        assert.deepEqual([unsent, child.users()], [back ? ['one'] : [], ['one', 'two']], about);
        child.say(turnInit(), replayed('two', 'u-2'), result());
        assert.equal(interrupts(child), 2, about);
      } else {
        if (how === 'it dies') child.emit('exit', 1, null);
        else await chat.stopNow();
        assert.deepEqual([...unsent].sort(), back ? ['one', 'two'] : ['two'], about);
      }
      if (back) assert.equal(bubbles(chat, 'one'), 0, about);
      assert.equal(chat.status.busy, false, about);
    }
  }
});

test('Stop pressed twice, then End chat or Stop It Now, or no answer at all: the message is in one place', async () => {
  // Twice, before the turn began: each press sends one, and the turn one more.
  {
    const { chat, spawns, unsent } = makeChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    chat.interrupt();
    chat.interrupt();
    child.say(turnInit(), replayed('one', 'u-1'));
    assert.equal(interrupts(child), 3);
    child.say(stoppedResult());
    await tick();
    chat.send('two');
    await tick();
    child.say(turnInit(), replayed('two', 'u-2'), result());
    await tick();
    assert.deepEqual([interrupts(child), chat.status.busy, unsent], [3, false, []]);
  }
  // End chat keeps stdin open until the turn has ended: it is still stopped as it begins.
  {
    const { chat, spawns, unsent } = makeChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    chat.interrupt();
    const done = chat.end();
    child.say(turnInit());
    assert.deepEqual([interrupts(child), child.ended], [2, false]);
    child.say(replayed('one', 'u-1'), stoppedResult());
    await done;
    assert.deepEqual([child.ended, child.killed, unsent, bubbles(chat, 'one')], [true, false, [], 1]);
  }
  // Stop It Now closes stdin at once: nothing more is written, and the process is killed if the turn goes on.
  for (const began of [true, false]) {
    const { chat, spawns, unsent } = makeChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    child.exitOnEnd = false;
    chat.interrupt();
    const done = chat.stopNow(1);
    assert.equal(child.ended, true);
    if (began) child.say(turnInit(), replayed('one', 'u-1'));
    await done;
    assert.deepEqual([interrupts(child), child.killed, unsent, bubbles(chat, 'one')], [1, true, began ? [] : ['one'], began ? 1 : 0]);
  }
  // It never answers: the chat goes on saying that it stops, and what was typed since comes back with the message.
  {
    const { chat, spawns, unsent } = makeChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    child.exitOnEnd = false;
    chat.interrupt();
    chat.send('two');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([chat.status.busy, chat.status.stopping, chat.status.queued, unsent], [true, true, 1, []]);
    await chat.stopNow(1);
    assert.deepEqual([child.killed, [...unsent].sort(), child.users()], [true, ['one', 'two'], ['one']]);
  }
});

test('Stop with only a message sent with Send now still to run stops that one as it begins', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  child.say(turnInit(), replayed('one', 'u-1'));
  chat.send('early');
  chat.sendNow(queuedId(chat));
  child.say(result());
  await tick();
  assert.equal(chat.status.busy, true);
  chat.interrupt();
  chat.send('two');
  child.say(turnInit());
  assert.equal(interrupts(child), 2);
  child.say(replayed('early', 'u-2'), stoppedResult());
  await tick();
  child.say(turnInit(), replayed('two', 'u-3'), result());
  await tick();
  assert.deepEqual([interrupts(child), child.users(), unsent, chat.status.busy], [2, ['one', 'early', 'two'], [], false]);
});

test('a turn whose end is read together with its init gets no late interrupt, which could stop the next one', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  chat.interrupt();
  child.stdout.emit('data', [turnInit(), replayed('one', 'u-1'), stoppedResult()].map((e) => `${JSON.stringify(e)}\n`).join(''));
  await tick();
  assert.deepEqual([interrupts(child), chat.status.busy, unsent], [1, false, []]);
});

test('a stop outlives a restart without the hook flag, and nothing else', async () => {
  const { chat, spawns, unsent } = makeChat({ launch: () => ({ exe: '/bin/claude-old-stop', cwd: '/work/demo' }) });
  chat.send('one');
  await tick();
  chat.interrupt();
  spawns[0].child.stderr.emit('data', "error: unknown option '--include-hook-events'\n");
  spawns[0].child.emit('exit', 1, null);
  await tick();
  const second = spawns[1].child;
  assert.deepEqual([second.users(), chat.status.stopping], [['one'], true]);
  second.say(turnInit());
  assert.equal(interrupts(second), 1);
  // It dies before its turn is over: the next process has nothing to stop.
  second.emit('exit', 1, null);
  chat.send('two');
  await tick();
  const third = spawns[2].child;
  assert.equal(chat.status.stopping, undefined);
  third.say(turnInit(), replayed('two', 'u-2'), result({ is_error: true, subtype: 'error_during_execution', stop_reason: 'x', errors: ['Synthetic failure'] }));
  await tick();
  assert.deepEqual([interrupts(third), chat.status.lastTurn.interrupted, chat.status.lastTurn.error], [0, undefined, true]);
  assert.deepEqual(unsent, []);
});

test('a Stop pressed while the chat waits for a turn that never comes is not for the next message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The wait after a stopped turn with no replay, and the one for a message sent with Send now that a turn took in.
  for (const how of ['stopped, no replay', 'Send now']) {
    const { chat, spawns } = makeChat({ earlyTurnWaitMs: 20 });
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    if (how === 'Send now') {
      child.say(turnInit(), replayed('one', 'u-1'));
      chat.send('early');
      assert.equal(chat.sendNow(queuedId(chat)), true);
      child.say(result());
    } else {
      chat.interrupt();
      child.say(turnInit(), stoppedResult());
    }
    await tick();
    assert.equal(chat.status.busy, true, how);
    chat.interrupt();
    chat.send('two');
    const sent = interrupts(child);
    t.mock.timers.tick(20);
    await tick();
    assert.equal(child.users().at(-1), 'two', how);
    assert.deepEqual([chat.status.busy, chat.status.stopping], [true, undefined], how);
    child.say(turnInit(), replayed('two', 'u-2'));
    assert.equal(chat.status.stopping, undefined, how);
    child.say(result({ is_error: true, result: 'API Error: 529 overloaded' }));
    await tick();
    assert.deepEqual([interrupts(child), chat.status.busy, chat.status.lastTurn.error, chat.status.lastTurn.interrupted], [sent, false, true, undefined], how);
    assert.ok(chat.live.pieces.some((p) => p.kind === 'notice' && p.tone === 'error' && p.text.includes('529 overloaded')), how);
  }
});

test('a command Claude Code answers itself is over at its result, also after an early Stop', async () => {
  for (const [text, extra, over] of [
    ['/context', { num_turns: 0, result: 'Synthetic table' }, true],
    ['/context', { num_turns: 0, result: '', local_command: 'context' }, true],
    // These can be a task notification's turn, with the message still to run.
    ['/context', { num_turns: 0, result: '' }, false],
    ['/context', { num_turns: 1, result: 'ok' }, false],
    ['one', { num_turns: 0, result: 'ok' }, false],
  ]) {
    const { chat, spawns, unsent } = makeChat();
    chat.send(text);
    await tick();
    const { child } = spawns[0];
    chat.interrupt();
    chat.send('two');
    child.say(turnInit(), result(extra));
    await tick();
    const about = JSON.stringify([text, extra]);
    assert.deepEqual([child.users(), chat.status.stopping, unsent], [over ? [text, 'two'] : [text], over ? undefined : true, []], about);
  }
});

// ---------- a fork: one or none, and the message in one place (SA-737) ----------

const { forkSource, forkStillStarting, FORK_FIRST_TURN, FORK_LOG_UNREADABLE, FORK_ORIGINAL_GONE, FORK_SAME_ID, FORK_UNSURE } = require('../out/forkStart');
const BACK = ' Your message is back in the box.';

const ORIGINAL = 'a0000000-1111-4222-8333-000000000001';
const forkInit = (id, extra = {}) => ({ ...turnInit(), session_id: id, ...extra });
/** Claude Code refuses to fork: an error result, no init, and exit 1 (docs/dev/claude-fork.md section 2). */
const refusal = (why) => ({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, stop_reason: null, errors: [why], startup_failure_reason: 'resume_target_not_found' });
/** The turn that a fork of a session with unfinished background work runs before the message's. */
const extraTurn = (id) => [
  { type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'stopped', reason: 'unfinished_at_resume' },
  forkInit(id),
  result({ num_turns: 0, result: '', stop_reason: null, origin: { kind: 'task-notification' } }),
];

/**
 * A fork's chat with a made-up disk: `disk.logs` has the text of each log by id, and `disk.original` false takes the
 * original away. `disk.locked`: another program has the fork's log open for itself. As in the tab, the chat reads the
 * fork's own log only.
 */
function forkChat({ now, ...overrides } = {}) {
  const disk = { original: true, locked: false, logs: new Map() };
  const fork = { original: ORIGINAL, id: 'f0000000-1111-4222-8333-000000000001', left: new Set() };
  const named = [];
  const first = JSON.stringify({ type: 'user', message: { role: 'user', content: 'first' }, uuid: 'o-1', timestamp: '2026-01-01T00:00:00Z' });
  const original = { text: `${first}\n`, working: false };
  const find = (id) => (disk.logs.has(id) ? { file: id, holds: disk.locked ? 'unreadable' : disk.logs.get(id).includes('"user"') ? 'message' : 'none' } : undefined);
  const source = forkSource(fork, find, now ?? (() => ({ ...original, text: disk.original ? original.text : undefined })));
  const options = {
    sessionId: undefined,
    name: 'Fork: Plan the release',
    agent: 'planner',
    onSessionId: (id) => named.push(id),
    readLog: () => (disk.locked ? undefined : (disk.logs.get(fork.id) ?? '')),
    fork: source,
    ...overrides,
  };
  /** The log Claude Code writes for the fork: the copied conversation, and what is said in it. */
  const write = (...lines) => disk.logs.set(fork.id, [first, ...lines, ''].join('\n'));
  /** The chat the tab makes for the same fork once this one was ended. */
  const next = () => makeChat(options);
  return { ...makeChat(options), next, disk, fork, source, named, write };
}
/** What each process was started to do: `fork <id>`, or `resume <id>`. */
const starts = (spawns) =>
  spawns.map(({ args }) => {
    const after = (flag) => args[args.indexOf(flag) + 1];
    return args.includes('--fork-session') ? (assert.equal(after('--resume'), ORIGINAL), `fork ${after('--session-id')}`) : `resume ${after('--resume')}`;
  });
const sentHere = (chat) => chat.live.pieces.filter((p) => p.kind === 'user').map((p) => p.text);

test('a fork starts with the original resumed into its own id and name; every later process resumes the fork alone', () => {
  const plain = ['-p', '--resume', 'f-1', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose', '--replay-user-messages', '--include-hook-events', '--permission-prompt-tool', 'stdio', '--permission-mode', 'plan', '--model', 'opus', '--effort', 'low'];
  const args = (id, fork) => chatArgs(id, 'plan', 'opus', 'planner', true, 'low', 'Fork: Plan the release', fork);
  const original = plain.with(2, 'o-1');
  // No --agent: the fork keeps the original's.
  assert.deepEqual(args(undefined, { original: 'o-1', id: 'f-1' }), [...original, '--fork-session', '--session-id', 'f-1', '--name', 'Fork: Plan the release']);
  assert.deepEqual(args(undefined, { original: 'o-1', id: 'f-1', at: 'u-9' }).slice(-2), ['--resume-session-at', 'u-9']);
  assert.deepEqual(args('f-1', undefined), plain);
  assert.deepEqual(args('f-1', { original: 'o-1', id: 'f-1', at: 'u-9' }), plain, 'a fork that is there is never made again');
});

test('a fork is made once: a restart, another mode and a later process resume it', async () => {
  const { chat, spawns, fork, named, write, unsent } = forkChat();
  assert.equal(spawns.length, 0, 'nothing runs before the first message');
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  child.say(forkInit(fork.id), replayed('one', 'u-1'), result());
  write(promptRecord('one'));
  assert.deepEqual(named, [fork.id]);
  chat.setMode('plan');
  await tick();
  chat.send('two');
  await tick();
  spawns[1].child.say(forkInit(fork.id), replayed('two', 'u-2'), result());
  spawns[1].child.emit('exit', 0, null);
  chat.send('three');
  await tick();
  assert.deepEqual(starts(spawns), [`fork ${fork.id}`, `resume ${fork.id}`, `resume ${fork.id}`]);
  assert.deepEqual([named, unsent], [[fork.id], []]);
});

test('a fork that Claude Code refuses gives every message back, with the reason, and the next one forks again', async () => {
  for (const [how, stop] of [['it is refused', false], ['Stop was pressed first', true]]) {
    const { chat, spawns, fork, unsent, named } = forkChat();
    chat.send('one');
    chat.send('two');
    await tick();
    if (stop) {
      chat.interrupt();
      assert.deepEqual(unsent.splice(0), ['two']);
      chat.send('two');
    }
    const { child } = spawns[0];
    child.say(refusal('No message found with message.uuid of: x'));
    assert.deepEqual(unsent, ['one', 'two'], `${how}: in the order sent`);
    assert.deepEqual([sentHere(chat), chat.status.busy, named], [[], false, []], how);
    // One sent before the process is gone waits for that, and isn't written to it.
    chat.send('three');
    assert.deepEqual(child.users(), ['one'], how);
    child.emit('exit', 1, null);
    await tick();
    assert.deepEqual(starts(spawns), [`fork ${fork.id}`, `fork ${fork.id}`], how);
    assert.deepEqual([spawns[1].child.users(), unsent], [['three'], ['one', 'two']], how);
  }
  const { chat, spawns } = forkChat();
  chat.send('one');
  await tick();
  spawns[0].child.say(refusal('No conversation found with session ID: x'));
  spawns[0].child.emit('exit', 1, null);
  await tick();
  assert.deepEqual(errorNotices(chat), ['The fork was not started: No conversation found with session ID: x. Your message is back in the box.'], 'and no second line about the exit');
});

test("the turn that the original's unfinished work adds first is not the message's, with or without a log to read", async () => {
  for (const [name, overrides] of [['a log', {}], ['no log', { readLog: undefined }]]) {
    const { chat, spawns, fork, unsent, write } = forkChat(overrides);
    chat.send('one');
    chat.send('two');
    await tick();
    const { child } = spawns[0];
    write();
    child.say(...extraTurn(fork.id));
    await tick();
    assert.deepEqual([chat.status.busy, child.users(), sentHere(chat)], [true, ['one'], ['one', 'two']], `${name}: it still waits`);
    // The message then runs as the next turn, and the queue goes on after it.
    const other = forkChat(overrides);
    other.chat.send('one');
    await tick();
    other.write();
    other.spawns[0].child.say(...extraTurn(other.fork.id), forkInit(other.fork.id), replayed('one', 'u-1'), result());
    assert.equal(other.chat.status.busy, false, name);
    // Or the process dies with the message still to run.
    child.emit('exit', 1, null);
    assert.deepEqual([unsent, sentHere(chat)], [['one', 'two'], []], name);
    chat.send('one');
    await tick();
    assert.deepEqual(starts(spawns), [`fork ${fork.id}`, `resume ${fork.id}`], `${name}: the extra turn had made the fork`);
  }
});

test('however a process ends before a turn has: one fork or none, and the message in the box or in the log', async () => {
  // What had been printed, what is on the disk at the exit (nothing, a log that was just begun, the copied conversation,
  // or that with the message), whether the message comes back, and how the next process starts.
  const begun = JSON.stringify({ type: 'mode', mode: 'default' });
  const rows = [
    ['nothing', () => [], 'none', true, 'fork'],
    ['nothing', () => [], 'begun', true, 'new id'],
    ['nothing', () => [], 'copied', true, 'resume'],
    ['nothing', () => [], 'with the message', false, 'resume'],
    ['init', (id) => [forkInit(id)], 'none', true, 'fork'],
    ['init', (id) => [forkInit(id)], 'begun', true, 'new id'],
    ['init', (id) => [forkInit(id)], 'copied', true, 'resume'],
    ['init', (id) => [forkInit(id)], 'with the message', false, 'resume'],
    ['the extra turn', extraTurn, 'copied', true, 'resume'],
    ['init and the replay', (id) => [forkInit(id), replayed('one', 'u-1')], 'with the message', false, 'resume'],
    // Not seen with Claude Code, which logs the message before it replays it. No session would have it, though.
    ['init and the replay', (id) => [forkInit(id), replayed('one', 'u-1')], 'none', true, 'fork'],
    ['init and the replay', (id) => [forkInit(id), replayed('one', 'u-1')], 'begun', true, 'new id'],
  ];
  for (const [printed, lines, onDisk, back, next] of rows) {
    for (const [how, end] of Object.entries(ENDINGS)) {
      const name = `${printed}; ${onDisk}; ${how}`;
      const { chat, spawns, fork, source, disk, write, unsent, named } = forkChat();
      const { id } = fork;
      chat.send('one');
      await tick();
      const { child } = spawns[0];
      child.say(...lines(id));
      if (onDisk === 'begun') {
        disk.logs.set(id, begun);
      } else if (onDisk !== 'none') {
        write(...(onDisk === 'copied' ? [] : [promptRecord('one')]));
      }
      await end(chat, child);
      assert.deepEqual(unsent, back ? ['one'] : [], name);
      assert.ok(!back || !sentHere(chat).length, `${name}: never in both`);
      assert.equal(named.at(-1), next === 'resume' || printed !== 'nothing' ? id : undefined, `${name}: the tab knows the fork that is there`);
      if (how !== 'it dies') {
        // The tab makes a new chat after this one. Its id, if it had one, comes from the disk again.
        assert.equal(source.start().kind, next === 'resume' ? 'resume' : 'fork', name);
        continue;
      }
      const [said] = errorNotices(chat);
      assert.match(said, next === 'resume' ? /^Claude Code (stopped in the middle of the turn|exited) / : /^The fork was not started: Claude Code exited \(exit code 1\)\. Your message is back in the box\.$/, name);
      chat.send('two');
      await tick();
      assert.deepEqual(starts(spawns), [`fork ${id}`, `${next === 'resume' ? 'resume' : 'fork'} ${fork.id}`], name);
      assert.equal(fork.id !== id, next === 'new id', name);
      assert.deepEqual(spawns[1].child.users(), ['two'], name);
    }
  }
});

test('a command that a fork never got to comes back too, as no session has it', async () => {
  const { chat, spawns, fork, unsent } = forkChat();
  chat.send('/review it');
  await tick();
  spawns[0].child.say(forkInit(fork.id));
  spawns[0].child.emit('exit', 1, null);
  assert.deepEqual(unsent, ['/review it']);
});

test('an id that Claude Code says is in use is a fork that is there: the next process resumes it, found or not', async () => {
  const { chat, spawns, fork, unsent } = forkChat();
  chat.send('one');
  await tick();
  spawns[0].child.stderr.emit('data', `Error: Session ID ${fork.id} is already in use.\n`);
  spawns[0].child.emit('exit', 1, null);
  assert.deepEqual(unsent, ['one']);
  assert.deepEqual(errorNotices(chat), ['This fork has been started before. Your message is back in the box. Send it again to go on in the fork.']);
  chat.send('one');
  await tick();
  assert.deepEqual(starts(spawns), [`fork ${fork.id}`, `resume ${fork.id}`]);
  // It can't be resumed after all: the message comes back again, and the disk decides the next time.
  spawns[1].child.say(refusal(`No conversation found with session ID: ${fork.id}`));
  spawns[1].child.emit('exit', 1, null);
  await tick();
  assert.deepEqual(unsent, ['one', 'one']);
  chat.send('one');
  await tick();
  assert.equal(starts(spawns)[2], `fork ${fork.id}`);
});

test('a turn that ended in the fork says it is there, even when its log is not found', async () => {
  const { chat, spawns, fork, unsent } = forkChat();
  chat.send('one');
  await tick();
  spawns[0].child.say(forkInit(fork.id), result({ is_error: true, result: 'API Error: Unable to connect' }));
  assert.deepEqual(errorNotices(chat), ['API Error: Unable to connect'], 'an error after init is the turn’s own');
  spawns[0].child.emit('exit', 1, null);
  chat.send('two');
  await tick();
  assert.deepEqual([starts(spawns), unsent], [[`fork ${fork.id}`, `resume ${fork.id}`], []]);
});

test('a process that does not know the hook flag has forked nothing: it starts again with the same id and message', async () => {
  resetHookEventsSupport();
  const { chat, spawns, fork, unsent } = forkChat();
  chat.send('one');
  await tick();
  spawns[0].child.stderr.emit('data', "error: unknown option '--include-hook-events'\n");
  spawns[0].child.emit('exit', 1, null);
  assert.deepEqual(starts(spawns), [`fork ${fork.id}`, `fork ${fork.id}`]);
  assert.deepEqual([spawns[1].child.users(), unsent, spawns[1].args.includes('--include-hook-events')], [['one'], [], false]);
  resetHookEventsSupport();
});

test('nothing starts for a fork that cannot be made, and the message comes back with the reason', async () => {
  const running = { text: `${promptRecord('first')}\n`, working: true };
  for (const [name, setup, why] of [
    ['the original is gone', ({ disk }) => (disk.original = false), FORK_ORIGINAL_GONE],
    ['its first turn is running', () => undefined, FORK_FIRST_TURN],
    ["the original's id", ({ fork }) => (fork.id = ORIGINAL.toUpperCase()), FORK_SAME_ID],
  ]) {
    const made = forkChat(why === FORK_FIRST_TURN ? { now: () => running } : {});
    setup(made);
    made.chat.send('one');
    await tick();
    assert.deepEqual([made.spawns.length, made.unsent, errorNotices(made.chat), sentHere(made.chat)], [0, ['one'], [why + BACK], []], name);
  }
});

/** The chat's process is told to end and killed, and its exit is not reported. */
async function letGo(t, { child }, end) {
  child.exitOnEnd = false;
  child.pid = 4242;
  child.kill = () => (child.killed = true);
  end();
  t.mock.timers.tick(3_000);
  assert.ok(child.killed);
  t.mock.timers.tick(1_000);
  await tick();
}

test('a fork is not started again while the process that was starting it is still there, and is once that is gone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const heard of [true, false]) {
    let alive = true;
    const { chat, spawns, fork, disk, unsent } = forkChat({ isAlive: (pid) => (assert.equal(pid, 4242), alive) });
    const { id } = fork;
    chat.send('one');
    await tick();
    await letGo(t, spawns[0], () => spawns[0].child.say(refusal('No conversation found with session ID: x')));
    // It may just have begun the log: that is no reason for a new id yet.
    disk.logs.set(id, JSON.stringify({ type: 'mode', mode: 'default' }));
    chat.send('one');
    await tick();
    assert.deepEqual([spawns.length, unsent, errorNotices(chat), fork.id], [1, ['one', 'one'], [forkStillStarting([4242]) + BACK], id]);
    assert.match(forkStillStarting([4242]), /process 4242.* Once it is gone you can send again\. If it stays, end that process yourself\.$/);
    alive = false;
    if (heard) {
      spawns[0].child.emit('exit', 1, null);
    }
    chat.send('one');
    await tick();
    assert.deepEqual([starts(spawns), fork.id !== id], [[`fork ${id}`, `fork ${fork.id}`], true], `exit heard: ${heard}`);
  }
});

test('a new chat of the same fork waits too for the process that the ended one could not stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let alive = true;
  const { chat, spawns, fork, next } = forkChat({ isAlive: () => alive });
  chat.send('one');
  await tick();
  await letGo(t, spawns[0], () => void chat.stopNow());
  const then = next();
  then.chat.send('two');
  await tick();
  assert.deepEqual([then.spawns.length, then.unsent, errorNotices(then.chat)], [0, ['two'], [forkStillStarting([4242]) + BACK]]);
  alive = false;
  then.chat.send('two');
  await tick();
  assert.deepEqual(starts(then.spawns), [`fork ${fork.id}`]);
});

test('a fork that is there goes on beside a process whose exit is never reported, as any other chat', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [name, logged, ended] of [['a turn has ended in it', false, true], ['its log has a message', true, false], ['both', true, true]]) {
    const { chat, spawns, fork, unsent, write, next } = forkChat({ isAlive: () => true });
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    child.say(forkInit(fork.id), replayed('one', 'u-1'), ...(ended ? [result()] : []));
    if (logged) {
      write(promptRecord('one'));
    }
    await letGo(t, spawns[0], () => (ended ? chat.setMode('plan') : void chat.stopNow()));
    // Without the mode change it is a new chat, which has to know as much.
    const then = ended ? { chat, spawns, unsent } : next();
    then.chat.send('two');
    await tick();
    assert.deepEqual([starts(then.spawns).at(-1), then.unsent, errorNotices(then.chat)], [`resume ${fork.id}`, [], []], name);
    assert.deepEqual(then.spawns.at(-1).child.users(), ['two'], name);
  }
});

test("while the fork's log can't be read nothing starts and the id stays; then the fork goes on", async () => {
  // Held by another program (EBUSY) after a turn ended in it, or before anything said that the message ran.
  for (const [name, lines, back] of [
    ['a turn has ended', (id) => [forkInit(id), replayed('one', 'u-1'), result()], []],
    ['the message was replayed', (id) => [forkInit(id), replayed('one', 'u-1')], []],
    ['only the init came', (id) => [forkInit(id)], ['one']],
    ['nothing came', () => [], ['one']],
  ]) {
    for (const how of ['it dies', 'End chat']) {
      const { chat, spawns, fork, disk, unsent, write, next } = forkChat();
      const { id } = fork;
      chat.send('one');
      await tick();
      spawns[0].child.say(...lines(id));
      write(promptRecord('one'));
      disk.locked = true;
      await ENDINGS[how](chat, spawns[0].child);
      const at = `${name}; ${how}`;
      // What may be in the fork comes back with a word of that, rather than being lost.
      assert.deepEqual([unsent, errorNotices(chat).some((n) => n.endsWith(FORK_UNSURE))], [back, back.length > 0], at);
      assert.ok(!errorNotices(chat).some((n) => n.includes('was not started')), `${at}: it may well be there`);
      unsent.length = 0;
      const then = how === 'it dies' ? { chat, spawns, unsent } : next();
      const before = then.spawns.length;
      then.chat.send('two');
      await tick();
      assert.deepEqual([then.spawns.length, then.unsent, errorNotices(then.chat).at(-1), fork.id], [before, ['two'], FORK_LOG_UNREADABLE + BACK, id], at);
      disk.locked = false;
      then.chat.send('two');
      await tick();
      assert.deepEqual([then.spawns.length, starts(then.spawns).at(-1)], [before + 1, `resume ${id}`], at);
    }
  }
});

test('a fork in which a turn ended keeps its id, though its log has no message in it', async () => {
  const { chat, spawns, fork, disk } = forkChat();
  const { id } = fork;
  chat.send('one');
  await tick();
  spawns[0].child.say(forkInit(id), replayed('one', 'u-1'), result());
  disk.logs.set(id, JSON.stringify({ type: 'mode', mode: 'default' }));
  spawns[0].child.emit('exit', 1, null);
  chat.send('two');
  await tick();
  assert.deepEqual([starts(spawns), fork.id], [[`fork ${id}`, `resume ${id}`], id]);
});

test('with no fork at the exit, a message sent with Send now comes back too, taken in or not', async () => {
  const { chat, spawns, fork, unsent } = forkChat();
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  child.say(forkInit(fork.id), replayed('one', 'u-1'));
  chat.send('now');
  assert.ok(chat.sendNow(chat.live.pieces.find((p) => p.kind === 'user' && p.queued).id));
  chat.send('later');
  child.say(replayed('now', 'u-2'));
  child.emit('exit', 1, null);
  assert.deepEqual([unsent.sort(), sentHere(chat)], [['later', 'now', 'one'], []]);
});

test("a turn whose result names a person as its origin is the message's own, with no replay", async () => {
  for (const origin of [undefined, null, { kind: 'human' }]) {
    const { chat, spawns } = makeChat({ readLog: () => '' });
    chat.send('/context');
    chat.send('next');
    await tick();
    spawns[0].child.say(turnInit(), result({ num_turns: 0, result: 'Context', origin }));
    await tick();
    assert.deepEqual(spawns[0].child.users(), ['/context', 'next'], JSON.stringify(origin));
  }
});

// ---------- output cut inside a character (SA-750) ----------

/** A Write request for `content`, as a stdout line. */
const writeRequest = (content) => JSON.stringify({ type: 'control_request', request_id: 'r-w', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: '/work/demo/notes.md', content }, tool_use_id: 'toolu_W' } }) + '\n';

test('Allow on a large write sends back exactly the text that came, though its characters were cut between chunks', async () => {
  const { chat, spawns } = makeChat();
  chat.send('write it');
  await tick();
  const { child } = spawns[0];
  // Over 100 KB of 2, 3 and 4 byte characters, in chunks of 64 KB as a pipe gives them.
  let content = '';
  for (let i = 0; Buffer.byteLength(content) < 100 * 1024; i++) content += `${i} 日本語の文章です é ü 🎨 end\n`;
  const CHUNK = 64 * 1024;
  let line = writeRequest(content);
  // A few letters more, until the first cut is inside a character.
  while (!insideCharacter(Buffer.from(line), CHUNK)) line = writeRequest((content = `x${content}`));
  const bytes = Buffer.from(line);
  for (let at = 0; at < bytes.length; at += CHUNK) child.stdout.emit('data', bytes.subarray(at, at + CHUNK));
  assert.equal(chat.answer('r-w', true), true);
  const { behavior, updatedInput } = child.controls().at(-1).response.response;
  assert.equal(behavior, 'allow');
  assert.deepEqual(updatedInput, { file_path: '/work/demo/notes.md', content });
});

test("a crash notice's stderr is whole when a character was cut between chunks", async () => {
  const { chat, spawns, logs } = makeChat();
  chat.send('hello');
  await tick();
  emitCut(spawns[0].child.stderr, 'fatal: it broke\n日本 is gone\n', '日');
  spawns[0].child.emit('exit', 1, null);
  assert.match(chat.live.pieces.find((p) => p.kind === 'notice').text, /fatal: it broke 日本 is gone/);
  assert.ok(!logs.join('').includes('\uFFFD'), logs.join('\n'));
});

test("half a character from a process that ended does not reach the next one's output", async () => {
  const { chat, spawns, logs } = makeChat();
  chat.send('one');
  await tick();
  const half = Buffer.from('é').subarray(0, 1);
  spawns[0].child.stdout.emit('data', half);
  spawns[0].child.stderr.emit('data', half);
  spawns[0].child.emit('exit', 1, null);
  chat.send('two');
  await tick();
  assert.equal(spawns.length, 2);
  spawns[1].child.stdout.emit('data', Buffer.from(JSON.stringify(result()) + '\n'));
  spawns[1].child.stderr.emit('data', Buffer.from('a warning\n'));
  assert.equal(chat.status.busy, false, 'the first line of the new process is read');
  assert.ok(logs.includes('stderr: a warning'), logs.join('\n'));
});

// ---------- a session that Claude Code refuses to resume (SA-809) ----------

const { sessionRefused } = require('../out/claudeChat');
const LOG_GONE = 'No conversation found with session ID: sess-0001';
const GONE_BACK = `Claude Code could not resume this session: ${LOG_GONE}. Its log may have been deleted or moved. Your message is back in the box. To carry on without it, use New Session.`;

test('a session that Claude Code refuses to resume gives every message back once, in order, with the reason', async () => {
  for (const readLog of [undefined, () => undefined, () => '']) {
    const { chat, spawns, back } = imageChat({ readLog });
    chat.send('one', [IMAGE]);
    chat.send('two');
    chat.send('three', [OTHER_IMAGE]);
    await tick();
    const { child } = spawns[0];
    assert.equal(chat.sendNow(chat.live.pieces.find((p) => p.text === 'two').id), true);
    child.say(refusal(LOG_GONE));
    child.stderr.emit('data', `${LOG_GONE}\n`);
    child.emit('exit', 1, null);
    await tick();
    assert.deepEqual(back, [{ texts: ['one', 'two', 'three'], images: [IMAGE, OTHER_IMAGE] }]);
    assert.deepEqual([sentHere(chat), chat.status.busy, chat.status.queued, spawns.length], [[], false, 0, 1]);
    assert.deepEqual(chat.live.pieces.map((p) => p.text), [GONE_BACK], 'the reason once, and no second line about the exit');
  }
});

test('a message sent after a refused resume starts one new process, whether the old one has exited or not', async () => {
  for (const exited of [true, false]) {
    const { chat, spawns, unsent } = makeChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    child.exitOnEnd = false;
    child.say(refusal(LOG_GONE));
    if (exited) {
      child.emit('exit', 1, null);
      await tick();
    }
    chat.send('again');
    await tick();
    if (!exited) {
      assert.deepEqual([spawns.length, child.users()], [1, ['one']], 'it waits for the exit');
      child.emit('exit', 1, null);
      await tick();
    }
    assert.deepEqual([starts(spawns), spawns[1].child.users(), unsent], [['resume sess-0001', 'resume sess-0001'], ['again'], ['one']]);
    // The log is there again: the turn runs as any other.
    spawns[1].child.say(turnInit(), replayed('again', 'u-1'), result());
    await tick();
    assert.deepEqual([spawns.length, unsent, sentHere(chat), chat.status.busy, chat.status.lastTurn.error], [2, ['one'], ['again'], false, undefined]);
  }
});

test('a session whose log goes while its tab is open is refused at the next start, not before', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  await tick();
  spawns[0].child.say(turnInit(), replayed('one', 'u-1'), result());
  spawns[0].child.emit('exit', 0, null);
  chat.send('two');
  await tick();
  spawns[1].child.say(refusal(LOG_GONE));
  spawns[1].child.emit('exit', 1, null);
  await tick();
  assert.deepEqual([unsent, sentHere(chat), errorNotices(chat), spawns.length], [['two'], ['one'], [GONE_BACK], 2]);
});

test('a refusal read after the exit takes nothing from the next process, and its reason shows once', async () => {
  for (const [name, stderr] of [['stderr was read first', true], ['stderr was not read', false]]) {
    const { chat, spawns, unsent } = makeChat();
    chat.send('one');
    await tick();
    const { child } = spawns[0];
    if (stderr) {
      child.stderr.emit('data', `${LOG_GONE}\n`);
    }
    child.emit('exit', 1, null);
    chat.send('two');
    await tick();
    child.say(refusal(LOG_GONE));
    await tick();
    assert.deepEqual([unsent, spawns.length, spawns[1].child.users(), chat.status.busy, sentHere(chat)], [['one'], 2, ['two'], true, ['two']], name);
    assert.equal(chat.live.pieces.filter((p) => p.kind === 'notice' && p.text.includes(LOG_GONE)).length, 1, name);
  }
});

test("a refusal read after the next process's init leaves that one's turn alone", async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  await tick();
  const old = spawns[0].child;
  old.emit('exit', 1, null);
  chat.send('two');
  await tick();
  spawns[1].child.say(turnInit(), replayed('two', 'u-2'));
  old.say(refusal(LOG_GONE));
  await tick();
  assert.deepEqual([unsent, chat.status.busy, chat.status.lastTurn], [['one'], true, undefined]);
  spawns[1].child.say(result());
  await tick();
  assert.deepEqual([chat.status.busy, chat.status.lastTurn.error, sentHere(chat)], [false, undefined, ['two']]);
});

test('a refused start is told about once, as a failed turn is, unless Stop was pressed; so is a fork that is refused', async () => {
  const { chatAttention } = require('../out/chatNotify');
  for (const [name, make] of [['a session', makeChat], ['a fork', forkChat]]) {
    for (const stop of [false, true]) {
      const { chat, spawns } = make();
      const before = chatAttention(undefined, chat, chat.status, chat.live.pieces).seen;
      chat.send('one');
      await tick();
      if (stop) {
        chat.interrupt();
      }
      spawns[0].child.say(refusal(LOG_GONE));
      const first = chatAttention(before, chat, chat.status, chat.live.pieces);
      assert.deepEqual(first.events, stop ? [] : [{ kind: 'turn', error: true }], `${name}, stopped: ${stop}`);
      spawns[0].child.emit('exit', 1, null);
      await tick();
      assert.deepEqual(chatAttention(first.seen, chat, chat.status, chat.live.pieces).events, [], name);
    }
  }
});

test("a refused one-shot run reports Claude Code's reason alone, and its process ends", async () => {
  const { spawns, done } = oneShot();
  await tick();
  spawns[0].child.say(refusal(LOG_GONE));
  assert.deepEqual(await done, { ok: false, error: LOG_GONE, model: undefined });
  assert.deepEqual([spawns.length, spawns[0].child.ended], [1, true]);
});

test('Remote Control asked for on a session that is gone is off, with the reason and no message to give back', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.setRemoteControl(true);
  await tick();
  spawns[0].child.say(refusal(LOG_GONE));
  spawns[0].child.emit('exit', 1, null);
  await tick();
  assert.deepEqual([chat.status.remote?.state ?? 'off', unsent, spawns.length], ['off', [], 1]);
  assert.deepEqual(errorNotices(chat), [GONE_BACK.replace(BACK, '')]);
});

test("an error after init, one of a turn that ran, and a stopped turn's are the turn's own", async () => {
  const cases = {
    'after init': [turnInit(), result({ is_error: true, num_turns: 0, errors: ['Synthetic failure'] })],
    'after a reply, with no init': [{ type: 'assistant', message: { id: 'm-1', content: [{ type: 'text', text: 'Hi' }] } }, result({ is_error: true, num_turns: 0, errors: ['Synthetic failure'] })],
    'a turn that ran, with no init': [result({ is_error: true, num_turns: 1, errors: ['Synthetic failure'] })],
    'a stopped turn, with no init': [{ ...stoppedResult(), num_turns: 0 }],
  };
  for (const [name, lines] of Object.entries(cases)) {
    const { chat, spawns, unsent } = makeChat();
    chat.send('one');
    await tick();
    spawns[0].child.say(...lines);
    await tick();
    assert.deepEqual([unsent, sentHere(chat), chat.status.busy, spawns[0].child.ended ?? false], [[], ['one'], false, false], name);
    assert.deepEqual(errorNotices(chat), name.startsWith('a stopped') ? [] : ['Synthetic failure'], name);
  }
});

test("an error result of a turn of Claude Code's own, with no init, leaves the message waiting for its turn", async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  await tick();
  const { child } = spawns[0];
  child.say(result({ is_error: true, num_turns: 0, errors: ['Synthetic failure'], origin: { kind: 'task-notification' } }));
  await tick();
  assert.deepEqual([unsent, sentHere(chat), chat.status.busy, child.ended], [[], ['one'], true, false]);
  child.say(turnInit(), replayed('one', 'u-1'), result());
  await tick();
  assert.deepEqual([unsent, chat.status.busy, spawns.length], [[], false, 1]);
});

test('the words for a refused start say which it was, and point at New Session only when the log is gone', () => {
  assert.equal(sessionRefused('Synthetic reason', false, true), 'Claude Code could not start this session: Synthetic reason. Your message is back in the box.');
  assert.equal(sessionRefused('Failed to resume session!', true, false), 'Claude Code could not resume this session: Failed to resume session!');
  assert.equal(sessionRefused(LOG_GONE, true, true), GONE_BACK);
});
