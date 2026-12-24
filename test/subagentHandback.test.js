// Chat here while Claude Code runs a subagent or a background task (SA-233): a subagent's hand-back and a task's
// notification reach the main thread as replayed user messages Claude Code put in itself, mid-turn or as a turn of their
// own (docs/dev/claude-stream-json.md section 1a). Stream fixtures are in real 2.1.336 shapes with synthetic text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ClaudeChat, LiveChat, ownReplay } = require('../out/claudeChat');
const { renderLive, chatStateMessage } = require('../out/chatView');

const stream = (name) =>
  fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const midTurn = stream('subagent-handback.jsonl');
const ownTurn = stream('handback-own-turn.jsonl');
/** Where each fixture's events are, by what they are. */
const HANDBACK_REPLAY = midTurn.findIndex((e) => e.isReplay && e.isSynthetic);
const AGENT_RESULT = midTurn.findIndex((e) => e.type === 'user' && !e.isReplay && !e.parent_tool_use_id && Array.isArray(e.message.content) && e.message.content[0].tool_use_id === 'toolu_HBAGENT');
const FIRST_RESULT = ownTurn.findIndex((e) => e.type === 'result');

const FIRST = 'Have the waiter run the slow check, then tidy up.';
const SECOND = 'Also say how long it took.';
const THIRD = 'And list the files after.';

function fakeSpawner() {
  const spawns = [];
  const spawn = (exe, args, cwd) => {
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
    child.users = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type === 'user').map((m) => m.message.content);
    spawns.push({ exe, args, cwd, child });
    return child;
  };
  return { spawns, spawn };
}

function makeChat(overrides = {}) {
  const { spawns, spawn } = fakeSpawner();
  const turns = [];
  const logs = [];
  const chat = new ClaudeChat({
    sessionId: '5e4d0e0e-1111-4222-8333-944455556666',
    mode: 'ask',
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn,
    onChange: () => {},
    onUnsent: () => {},
    onTurnEnd: (t) => turns.push(t),
    log: (l) => logs.push(l),
    ...overrides,
  });
  return { chat, spawns, turns, logs };
}

const tick = () => new Promise((r) => setImmediate(r));
const bubble = (chat, text) => chat.live.pieces.find((p) => p.kind === 'user' && p.text === text);
const replayOf = (text, uuid) => ({ type: 'user', message: { role: 'user', content: text }, session_id: '5e4d0e0e-1111-4222-8333-944455556666', parent_tool_use_id: null, uuid, timestamp: new Date().toISOString(), isReplay: true });
const live = (chat) => renderLive(chat.live.pieces, !!chat.status.busy, [], undefined, undefined, undefined, !!chat.status.sendNow);

test("a replay is the chat's own unless Claude Code put it in: a hand-back or a task notification, by its fields or its text", () => {
  const handback = midTurn[HANDBACK_REPLAY];
  assert.equal(ownReplay(handback), false, 'isSynthetic, origin peer');
  assert.equal(ownReplay(ownTurn.find((e) => e.isSynthetic)), false, 'between turns: "Another Claude session sent a message:" first');
  assert.equal(ownReplay(midTurn[1]), true, 'a typed prompt');
  // A CLI that leaves the fields out: the text tells, unless the chat sent that very text.
  const { isSynthetic, origin, ...bare } = handback;
  assert.equal(ownReplay(bare), false);
  const notification = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
  assert.equal(ownReplay(replayOf(notification, 'u-1')), false);
  assert.equal(ownReplay(replayOf(notification, 'u-1'), (t) => t === notification), true, 'the chat sent it: a pasted tag');
  assert.equal(ownReplay(replayOf(notification, 'u-1'), () => false), false, 'a text the chat did not send');
  assert.equal(ownReplay({ ...replayOf('Note: a task notification is due', 'u-2') }), true, 'words alone are not a tag');
  assert.equal(ownReplay({ ...replayOf('hello', 'u-3'), origin: { kind: 'human' } }), true);
  assert.equal(ownReplay({ ...replayOf(notification, 'u-3'), origin: { kind: 'human' } }), true, 'an origin of kind human wins over the text');
  assert.equal(ownReplay({ ...replayOf('hello', 'u-4'), origin: { kind: 'task-notification' } }), false);
  assert.equal(ownReplay({ ...replayOf([{ type: 'text', text: '<agent-message from="a1">hi</agent-message>' }], 'u-5') }), false, 'block content');
});

test('a message the user typed that starts with a pasted tag is still the chat\'s own: its replay names it, its result ends the turn', async () => {
  const pasted = '<task-notification>\n<task-id>b1</task-id>\n</task-notification>\nWhy did this notification come twice?';
  const { chat, spawns, turns, logs } = makeChat();
  chat.send(pasted);
  await tick();
  const child = spawns[0].child;
  chat.send(SECOND);
  assert.equal(bubble(chat, SECOND).queued, true);
  // As a CLI that sets neither isSynthetic nor origin replays it.
  child.say(ownTurn[0], replayOf(pasted, 'u-typed'));
  assert.equal(bubble(chat, pasted).uuid, 'u-typed', 'the replay names its bubble');
  assert.equal(bubble(chat, SECOND).queued, true, 'the queued one keeps its place');
  child.say({ type: 'assistant', message: { id: 'msg_P', role: 'assistant', content: [{ type: 'text', text: 'It was sent twice.' }] }, parent_tool_use_id: null, session_id: 's', uuid: 'u-p' });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' });
  await tick();
  assert.equal(turns.length, 1);
  assert.deepEqual(child.users(), [pasted, SECOND], 'the queued message goes at once, with no wait');
  assert.ok(!logs.some((l) => /did not send/.test(l)), 'no turn is taken for one the chat did not send');
});

test('a foreground subagent hands back mid-turn: a message queued meanwhile stays queued, and the turn runs until its result', async () => {
  const { chat, spawns, turns } = makeChat();
  chat.send(FIRST);
  await tick();
  const child = spawns[0].child;
  child.say(...midTurn.slice(0, AGENT_RESULT));
  chat.send(SECOND);
  assert.equal(bubble(chat, SECOND).queued, true);
  // The Agent call's result, then the hand-back, which Claude Code replays as a user message of its own.
  child.say(...midTurn.slice(AGENT_RESULT, HANDBACK_REPLAY + 1));
  assert.equal(chat.status.busy, true);
  assert.equal(chatStateMessage(chat.status, 'auto').queued, 1);
  const second = bubble(chat, SECOND);
  assert.equal(second.queued, true, 'still shown as queued, behind the reply');
  assert.equal(second.uuid, undefined, "the hand-back's uuid is not the message's");
  assert.match(live(chat), new RegExp(`data-queued="edit" data-id="${second.id}"`), 'Edit and Remove are still there');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'user' && /agent-message/.test(p.text)), 'the hand-back is no bubble');
  assert.deepEqual(child.users(), [FIRST], 'nothing written yet: the turn goes on');
  // The turn carries on with more tool calls, and only its result ends it.
  child.say(...midTurn.slice(HANDBACK_REPLAY + 1, -1));
  assert.equal(chat.status.busy, true);
  child.say(midTurn.at(-1));
  await tick();
  assert.equal(turns.length, 1);
  assert.deepEqual(child.users(), [FIRST, SECOND], 'the queued message goes after the result');
  assert.equal(bubble(chat, SECOND).queued, undefined);
  child.say(replayOf(SECOND, '5e4d0002-0000-4000-8000-0000000000aa'));
  assert.equal(bubble(chat, SECOND).uuid, '5e4d0002-0000-4000-8000-0000000000aa', 'its own replay names it');
});

test('Send now during a foreground subagent: its replay names it, the hand-back after it names no queued bubble', async () => {
  const { chat, spawns, turns } = makeChat();
  chat.send(FIRST);
  await tick();
  const child = spawns[0].child;
  child.say(...midTurn.slice(0, AGENT_RESULT));
  chat.send(SECOND);
  chat.send(THIRD);
  assert.equal(chat.sendNow(bubble(chat, SECOND).id), true);
  // As 2.1.336 sends it: the Agent result, the line's replay, then the hand-back's.
  child.say(midTurn[AGENT_RESULT], replayOf(SECOND, 'u-second'), ...midTurn.slice(AGENT_RESULT + 1, HANDBACK_REPLAY + 1));
  assert.equal(bubble(chat, SECOND).uuid, 'u-second');
  assert.equal(bubble(chat, THIRD).queued, true, 'the one still queued keeps its place');
  assert.equal(bubble(chat, THIRD).uuid, undefined);
  child.say(...midTurn.slice(HANDBACK_REPLAY + 1));
  await tick();
  assert.equal(turns.length, 1);
  assert.deepEqual(child.users(), [FIRST, SECOND, THIRD]);
});

test('a background agent reports back between turns: the turn Claude Code starts for it counts as running', async () => {
  const { chat, spawns, turns, logs } = makeChat();
  chat.send('Start the waiter on the slow check in the background.');
  await tick();
  const child = spawns[0].child;
  child.say(...ownTurn.slice(0, FIRST_RESULT + 1));
  await tick();
  assert.equal(chat.status.busy, false, 'the chat is idle between turns');
  // The agent finishes: Claude Code starts a turn for its hand-back.
  child.say(...ownTurn.slice(FIRST_RESULT + 1, FIRST_RESULT + 4));
  assert.equal(chat.status.busy, true, 'Stop shows, and the reply status');
  assert.ok(logs.some((l) => /^A turn started that the chat did not send/.test(l)));
  chat.send(SECOND);
  assert.equal(bubble(chat, SECOND).queued, true, 'a message typed now is queued behind the reply');
  assert.deepEqual(child.users(), ['Start the waiter on the slow check in the background.'], 'and not written yet');
  child.say(...ownTurn.slice(FIRST_RESULT + 4, -1));
  assert.equal(bubble(chat, SECOND).queued, true, 'the hand-back names no bubble');
  child.say(ownTurn.at(-1));
  await tick();
  assert.equal(turns.length, 2);
  assert.deepEqual(child.users().at(-1), SECOND, 'it goes once that turn ends');
  assert.equal(chat.status.busy, true);
});

test("a hand-back's own turn that ends before the chat's message ran keeps the chat busy until that message's result", async (t) => {
  // The wait for the next turn's init runs on mocked time, so a slow run (the test files run in parallel) cannot end
  // it before the assertions below: only tick() moves it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const EARLY_WAIT = 60;
  const { chat, spawns, turns, logs } = makeChat({ earlyTurnWaitMs: EARLY_WAIT });
  chat.send('Start the waiter on the slow check in the background.');
  await tick();
  const child = spawns[0].child;
  child.say(...ownTurn.slice(0, FIRST_RESULT + 1));
  await tick();
  // The chat writes a message as the hand-back arrives; Claude Code runs the hand-back's turn first.
  chat.send(SECOND);
  chat.send(THIRD);
  assert.deepEqual(child.users().slice(1), [SECOND]);
  child.say(...ownTurn.slice(FIRST_RESULT + 1));
  await tick();
  assert.equal(turns.length, 2, 'its cost is reported');
  assert.deepEqual(child.users().slice(1), [SECOND], 'nothing more is written before it ran');
  assert.equal(chat.status.busy, true, 'the message sent has not run yet');
  assert.equal(chat.status.queued, 1);
  assert.ok(logs.includes('A turn the chat did not send ended first: the message sent runs as the next one.'));
  const second = bubble(chat, SECOND);
  chat.live.forget('');
  assert.ok(chat.live.pieces.includes(second), 'its bubble stays until it runs');
  // Its own turn: init, its replay, the reply, the result.
  child.say(ownTurn[0], replayOf(SECOND, 'u-second'), { type: 'assistant', message: { id: 'msg_X', role: 'assistant', content: [{ type: 'text', text: 'It took 20 seconds.' }] }, parent_tool_use_id: null, session_id: 's', uuid: 'u-x' });
  // Well past the wait: had the init not stopped it, it would end the turn here and write THIRD.
  t.mock.timers.tick(EARLY_WAIT * 2);
  await tick();
  assert.equal(chat.status.busy, true, 'the wait for its init ended when it came');
  assert.deepEqual(child.users().slice(1), [SECOND]);
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' });
  await tick();
  assert.equal(turns.length, 3);
  assert.deepEqual(child.users().slice(1), [SECOND, THIRD], 'now the next one goes');
});

test('a hand-back\'s own turn that failed leaves the chat\'s message to run next; a turn with no replay at all ends it', async () => {
  // Only the hand-back was replayed, so its turn failed and not the chat's: a message's own replay comes before any other
  // in its turn (SA-533).
  const a = makeChat();
  a.chat.send(FIRST);
  await tick();
  const ca = a.spawns[0].child;
  ca.say(ownTurn[0], ownTurn.find((e) => e.isSynthetic), { type: 'result', subtype: 'success', is_error: true, result: 'API error', session_id: 's' });
  await tick();
  assert.equal(a.chat.status.busy, true);
  // Once it has been replayed, a hand-back later in the same turn changes nothing: the failure is the chat's.
  ca.say(ownTurn[0], replayOf(FIRST, 'u-first'), ownTurn.find((e) => e.isSynthetic), { type: 'result', subtype: 'success', is_error: true, result: 'API error', session_id: 's' });
  await tick();
  assert.equal(a.chat.status.busy, false);
  // A local command makes no replay: its result ends the turn.
  const b = makeChat();
  b.chat.send('/context');
  await tick();
  b.spawns[0].child.say(ownTurn[0], { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, session_id: 's' });
  await tick();
  assert.equal(b.chat.status.busy, false);
});

test('a hand-back replay on a bare LiveChat names no bubble, sent or queued', () => {
  const l = new LiveChat();
  l.addUser(FIRST, false);
  l.addUser(SECOND, true);
  l.apply(midTurn[HANDBACK_REPLAY]);
  assert.deepEqual(
    l.pieces.map((p) => [p.text, p.uuid, p.queued]),
    [
      [FIRST, undefined, undefined],
      [SECOND, undefined, true],
    ],
  );
});
