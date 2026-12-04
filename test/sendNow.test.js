// Send now on a queued Chat here message (SA-136): written to the running Claude Code turn at once, it joins the turn at
// the next tool result (one reply, one result, logged as a queued command) or runs as its own turn after the result
// (docs/dev/claude-stream-json.md section 1). Stream and log fixtures are in real record shapes with synthetic text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ClaudeChat, LiveChat } = require('../out/claudeChat');
const { CopilotChat } = require('../out/copilotChat');
const { renderLive, chatStateMessage, SEND_NOW_TITLE } = require('../out/chatView');
const { parseSession, parseTranscript, imageFromLogLine } = require('../out/sessionParser');

const lines = (...parts) =>
  fs
    .readFileSync(path.join(__dirname, 'fixtures', ...parts), 'utf8')
    .split('\n')
    .filter(Boolean);
const toolStream = lines('claude-stream', 'send-now-tool-call.jsonl').map((l) => JSON.parse(l));
const textStream = lines('claude-stream', 'send-now-text-only.jsonl').map((l) => JSON.parse(l));
const LOG = lines('claude-code', 'send-now-tool-call.jsonl');

const FIRST = 'Run the slow check, then tell me what it printed.';
const SECOND = 'Also say how long it took.';
const THIRD = 'And list the files after.';
const SECOND_UUID = '5e4d0001-0000-4000-8000-000000000004';

/** The log fixture with its timestamps moved so its first record is at `start`: claimLogged reads them against now. */
function logAt(start, upTo = LOG.length) {
  const base = Date.parse(JSON.parse(LOG[0]).timestamp);
  return (
    LOG.slice(0, upTo)
      .map((l) => l.replace(/"timestamp":"([^"]+)"/g, (_, ts) => `"timestamp":"${new Date(start + Date.parse(ts) - base).toISOString()}"`))
      .join('\n') + '\n'
  );
}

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
    child.say = (...events) => child.stdout.emit('data', Buffer.from(events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n'));
    child.users = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type === 'user').map((m) => m.message.content);
    child.controls = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type !== 'user');
    spawns.push({ exe, args, cwd, child });
    return child;
  };
  return { spawns, spawn };
}

function makeChat(overrides = {}) {
  const { spawns, spawn } = fakeSpawner();
  const unsent = [];
  const turns = [];
  const logs = [];
  const chat = new ClaudeChat({
    sessionId: '5e4d0e0e-1111-4222-8333-944455556666',
    mode: 'ask',
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn,
    onChange: () => {},
    onUnsent: (t) => unsent.push(...t),
    onTurnEnd: (t) => turns.push(t),
    log: (l) => logs.push(l),
    ...overrides,
  });
  return { chat, spawns, unsent, turns, logs };
}

const tick = () => new Promise((r) => setImmediate(r));
const users = (chat) => chat.live.pieces.filter((p) => p.kind === 'user');
const bubble = (chat, text) => users(chat).find((p) => p.text === text);
const live = (chat) => renderLive(chat.live.pieces, !!chat.status.busy, [], undefined, undefined, undefined, !!chat.status.sendNow);

/** A chat with FIRST running and SECOND and THIRD queued behind it. */
async function running(overrides) {
  const c = makeChat(overrides);
  c.chat.send(FIRST);
  await tick();
  c.chat.send(SECOND);
  c.chat.send(THIRD);
  c.child = c.spawns[0].child;
  return c;
}

test('the session log of a Send now during a tool call shows the message once, mid-turn, in the one turn (real 2.1.332 shapes)', () => {
  const text = LOG.join('\n') + '\n';
  // Logged as a queued command only: no user record has its text.
  assert.ok(!LOG.some((l) => l.includes('"type":"user"') && l.includes(SECOND)));
  const t = parseTranscript(text);
  const prompts = t.filter((e) => e.role === 'user');
  assert.deepEqual(
    prompts.map((e) => e.parts[0].text),
    [FIRST, SECOND],
  );
  assert.equal(prompts[1].queued, true, 'marked as sent mid-turn');
  assert.equal(t.filter((e) => e.turn).length, 1, 'one turn: the reply answered both');
  const s = parseSession(text, 'f', 'p', 'id');
  assert.equal(s.promptCount, 2);
  assert.equal(s.searchText.split(SECOND).length - 1, 1);
});

test('a queued bubble offers Send now only when the chat says so; once sent it has no Send now, Edit or Remove', () => {
  const l = new LiveChat();
  l.addUser('Running', false);
  l.addUser('One', true);
  l.addUser('Two', true);
  const [, one, two] = l.pieces;
  assert.doesNotMatch(renderLive(l.pieces, true), /data-queued="send"/, 'not offered by default (Copilot CLI, or no turn)');
  let html = renderLive(l.pieces, true, [], undefined, undefined, undefined, true);
  assert.equal(html.match(/data-queued="send"/g).length, 2);
  assert.match(html, new RegExp(`data-queued="send" data-id="${one.id}"[^>]*title="Send now: Claude gets it when the running tool call finishes`));
  assert.match(SEND_NOW_TITLE, /If no tool call is running, it runs as its own turn once this reply ends/);
  // Send now on the first: it stays where it was, as sent; the other keeps its place and its buttons.
  const logged = [];
  assert.equal(l.sendEarly(one.id, 3, (x) => logged.push(x)), -1, 'a queue of another length: not sent');
  assert.match(logged[0], /^Send now on a queued message took nothing/);
  assert.equal(l.sendEarly(one.id, 2), 0);
  assert.deepEqual(l.pieces.map((p) => p.text), ['Running', 'One', 'Two']);
  assert.equal(one.queued, undefined);
  assert.equal(one.early, true);
  html = renderLive(l.pieces, true, [], undefined, undefined, undefined, true);
  assert.doesNotMatch(html, new RegExp(`data-id="${one.id}"`), 'no buttons on the sent one');
  for (const action of ['send', 'edit', 'remove']) {
    assert.match(html, new RegExp(`data-queued="${action}" data-id="${two.id}"`), action);
  }
  assert.match(html, /chat-pending sent-now[\s\S]*sent, reaches Claude after the running tool/);
  assert.equal(l.takeQueued(one.id, 1), -1, 'Edit and Remove cannot take it any more');
  assert.equal(l.sendEarly(one.id, 1), -1, 'nor send it twice');
});

test('Send now during a tool call: written at once, one reply and one result answer both, and it shows once', async () => {
  const { chat, child, turns, logs } = await running();
  const start = Date.now();
  child.say(...toolStream.slice(0, 7));
  assert.equal(chat.status.sendNow, true, 'offered while the turn runs');
  assert.equal(chatStateMessage(chat.status, 'default').queued, 2);
  assert.equal(chat.sendNow(bubble(chat, SECOND).id), true);
  assert.deepEqual(child.users(), [FIRST, SECOND], 'written to the running turn, ahead of the one queued before it');
  assert.equal(chat.status.queued, 1, 'the queue count drops');
  assert.equal(chat.status.busy, true);
  assert.ok(logs.some((l) => /^Send now: a queued message went to the running turn \(1 still queued\)/.test(l)));
  assert.equal(chat.sendNow(bubble(chat, SECOND).id), false, 'not twice');
  assert.equal(chat.takeQueued(bubble(chat, SECOND).id), undefined, 'no Edit or Remove for it');

  // The tool result, then the replay naming it, the reply to both, and the single result.
  child.say(...toolStream.slice(7));
  await tick();
  assert.equal(turns.length, 1, 'one turn report for both prompts');
  assert.equal(turns[0].cost, 0.004);
  assert.deepEqual(child.users(), [FIRST, SECOND, THIRD], 'the next queued message goes after the one result');
  assert.equal(bubble(chat, SECOND).uuid, SECOND_UUID);
  assert.equal(users(chat).filter((p) => p.text === SECOND).length, 1);

  // The log read: the queued command names it by source_uuid, so it leaves the pending part, as the first prompt does.
  chat.live.forget(logAt(start));
  assert.deepEqual(
    users(chat).map((p) => p.text),
    [THIRD],
  );
  // A late second replay of it names no other bubble.
  chat.live.apply({ ...toolStream[8] });
  assert.equal(bubble(chat, THIRD).uuid, undefined);
});

test('a log read before the replay matches a Send now message to its queued command, so it never shows twice', () => {
  const l = new LiveChat();
  const start = Date.now();
  l.addUser(FIRST, false);
  l.addUser(SECOND, true);
  l.addUser(THIRD, true);
  l.apply(toolStream[1]);
  l.sendEarly(l.pieces[1].id, 2);
  // The log so far: the prompt, the tool call, the enqueue; the queued command comes after the tool result.
  l.forget(logAt(start, 3));
  assert.deepEqual(
    l.pieces.filter((p) => p.kind === 'user').map((p) => p.text),
    [SECOND, THIRD],
    'still pending: Claude has not taken it in',
  );
  l.forget(logAt(start));
  assert.deepEqual(
    l.pieces.filter((p) => p.kind === 'user').map((p) => p.text),
    [THIRD],
    'gone with its queued command',
  );
  // Its replay, coming after that read, does not land on the queued bubble behind it.
  l.apply(toolStream[8]);
  const third = l.pieces.find((p) => p.text === THIRD);
  assert.equal(third.uuid, undefined);
  assert.equal(third.queued, true);
  // A queued command is never taken for a bubble sent the usual way.
  const plain = new LiveChat();
  plain.addUser(SECOND, false);
  plain.forget(logAt(start));
  assert.equal(plain.pieces.length, 1);
  assert.equal(plain.pieces[0].uuid, undefined);
});

test('Send now during a text-only reply: it runs as its own turn after the result, and nothing queued goes before it', async () => {
  const { chat, child, turns } = await running();
  child.say(...textStream.slice(0, 5));
  assert.equal(chat.sendNow(bubble(chat, SECOND).id), true);
  child.say(...textStream.slice(5, 9));
  await tick();
  assert.equal(turns.length, 1);
  assert.equal(chat.status.busy, true, 'still working: Claude Code runs it next');
  assert.equal(chat.status.sendNow, true, 'Send now is still offered for the one still queued');
  assert.deepEqual(child.users(), [FIRST, SECOND], 'the queued one waits for that turn');
  // A log read between the two turns keeps its bubble: the log has no record of it yet.
  chat.live.forget(JSON.stringify({ type: 'user', message: { role: 'user', content: FIRST }, uuid: textStream[1].uuid, timestamp: new Date().toISOString() }) + '\n');
  assert.deepEqual(
    users(chat).map((p) => p.text),
    [SECOND, THIRD],
  );
  assert.match(live(chat), /sent, reaches Claude after the running tool/);
  // Its own turn: init, the replay naming it, the reply, its own result.
  child.say(...textStream.slice(9));
  await tick();
  assert.equal(turns.length, 2);
  assert.equal(bubble(chat, SECOND).uuid, textStream[10].uuid);
  assert.doesNotMatch(live(chat), /reaches Claude after the running tool/);
  assert.deepEqual(child.users(), [FIRST, SECOND, THIRD]);
});

test('Stop after Send now: the queued one comes back, the sent one stays and runs next, once', async () => {
  const { chat, child, unsent, turns } = await running();
  child.say(...toolStream.slice(0, 7));
  chat.sendNow(bubble(chat, SECOND).id);
  chat.interrupt();
  assert.deepEqual(unsent, [THIRD], 'only the one still queued goes back to the box');
  assert.deepEqual(
    users(chat).map((p) => p.text),
    [FIRST, SECOND],
  );
  child.say({ type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-1', response: { still_queued: [] } } });
  child.say({ type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: null, terminal_reason: 'aborted_tools', duration_ms: 900, model_usage_since_last_result: {} });
  await tick();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].interrupted, true);
  assert.equal(chat.status.busy, true, 'Claude Code runs the sent line as the next turn anyway');
  chat.live.forget('');
  assert.ok(bubble(chat, SECOND), 'its bubble survives the log read after the stopped turn');
  // That turn.
  child.say(textStream[9], { ...textStream[10], message: { role: 'user', content: SECOND }, uuid: SECOND_UUID }, ...textStream.slice(11));
  await tick();
  assert.equal(chat.status.busy, false);
  assert.deepEqual(child.users(), [FIRST, SECOND], 'never written twice');
  assert.equal(users(chat).filter((p) => p.text === SECOND).length, 1);
  assert.deepEqual(unsent, [THIRD], 'and never handed back');
});

test('no turn comes for a sent message after the result: the chat takes it as answered and goes on', async (t) => {
  // Mocked time: the 20 ms wait ends when the test ticks it, however slow the run is.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chat, child, logs } = await running({ earlyTurnWaitMs: 20 });
  child.say(...toolStream.slice(0, 7));
  chat.sendNow(bubble(chat, SECOND).id);
  // A result with no replay naming it, and no init after.
  child.say(toolStream[7], ...toolStream.slice(9));
  await tick();
  assert.equal(chat.status.busy, true);
  t.mock.timers.tick(20);
  await tick();
  assert.ok(logs.includes('No turn started for the message sent with Send now: taking it as answered.'));
  assert.deepEqual(child.users(), [FIRST, SECOND, THIRD]);
  chat.live.forget('');
  assert.equal(bubble(chat, SECOND), undefined, 'it goes at the next log read');
});

test('when the wait for a sent message gives up, its bubble goes at once and the next message keeps its own replay (SA-143)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chat, child } = await running({ earlyTurnWaitMs: 20 });
  child.say(...toolStream.slice(0, 7));
  chat.sendNow(bubble(chat, SECOND).id);
  child.say(toolStream[7], ...toolStream.slice(9));
  await tick();
  t.mock.timers.tick(20);
  await tick();
  assert.deepEqual(child.users(), [FIRST, SECOND, THIRD], 'the next queued message went');
  assert.equal(bubble(chat, SECOND), undefined, 'gone before any log read');
  // The next message's replay names its own bubble, not the one taken as answered.
  const thirdUuid = '5e4d0001-0000-4000-8000-000000000044';
  chat.live.apply({ ...toolStream[8], message: { role: 'user', content: THIRD }, uuid: thirdUuid });
  assert.equal(bubble(chat, THIRD).uuid, thirdUuid);
  assert.equal(users(chat).filter((p) => p.text === THIRD).length, 1);
});

test('a late replay of a sent message taken as answered names no other bubble', () => {
  const l = new LiveChat();
  l.addUser(FIRST, false);
  l.addUser(SECOND, true);
  l.addUser(THIRD, true);
  l.apply(toolStream[1]);
  l.sendEarly(l.pieces[1].id, 2);
  l.settleEarly();
  assert.deepEqual(
    l.pieces.filter((p) => p.kind === 'user').map((p) => p.text),
    [FIRST, THIRD],
  );
  l.takeQueued(l.pieces[1].id, 1);
  l.addUser(THIRD, false);
  // SECOND's replay comes after all: it is not THIRD's.
  l.apply({ ...toolStream[8], message: { role: 'user', content: SECOND } });
  assert.equal(l.pieces.find((p) => p.text === THIRD).uuid, undefined);
  l.apply({ ...toolStream[8], message: { role: 'user', content: THIRD }, uuid: 'u-third' });
  assert.equal(l.pieces.find((p) => p.text === THIRD).uuid, 'u-third');
});

test('a Send now message with an image is logged as a block list and shows once, with its image (real 2.1.332 shapes)', () => {
  const IMG_LOG = lines('claude-code', 'send-now-image.jsonl');
  const ASKED = 'Also, what colour is this swatch?';
  const text = IMG_LOG.join('\n') + '\n';
  const t = parseTranscript(text);
  const prompts = t.filter((e) => e.role === 'user');
  assert.deepEqual(
    prompts.map((e) => e.parts.map((p) => p.text)),
    [[FIRST], [ASKED, '[image]']],
  );
  assert.equal(prompts[1].queued, true);
  assert.equal(prompts[1].images.length, 1);
  const [image] = prompts[1].images;
  assert.equal(image.mediaType, 'image/png');
  assert.match(imageFromLogLine(IMG_LOG[image.line], image), /^data:image\/png;base64,iVBOR/);
  assert.equal(Buffer.from(text, 'utf8').subarray(image.offset, image.offset + image.length).toString('utf8'), IMG_LOG[image.line]);
  assert.equal(t.filter((e) => e.turn).length, 1);
  const s = parseSession(text, 'f', 'p', 'id');
  assert.equal(s.promptCount, 2);
  assert.equal(s.searchText.split(ASKED).length - 1, 1);

  // The live bubble: matched to the queued command at the log read, so the prompt shows once.
  const l = new LiveChat();
  const base = Date.parse(JSON.parse(IMG_LOG[0]).timestamp);
  const now = Date.now();
  const shifted = IMG_LOG.map((x) => x.replace(/"timestamp":"([^"]+)"/g, (_, ts) => `"timestamp":"${new Date(now + Date.parse(ts) - base).toISOString()}"`)).join('\n') + '\n';
  l.addUser(FIRST, false);
  l.addUser(ASKED, true, 1);
  l.apply({ type: 'user', message: { role: 'user', content: FIRST }, uuid: '5e4d0021-0000-4000-8000-000000000001', isReplay: true });
  l.sendEarly(l.pieces[1].id, 1);
  l.forget(shifted);
  assert.deepEqual(l.pieces.filter((p) => p.kind === 'user'), []);
});

test('a process that dies with a Send now message not taken in hands it back; a mode change due after the turn offers no Send now', async () => {
  const { chat, child, unsent } = await running();
  child.say(...toolStream.slice(0, 3));
  chat.sendNow(bubble(chat, SECOND).id);
  child.emit('exit', 1, null);
  await tick();
  assert.deepEqual(unsent.sort(), [SECOND, THIRD].sort());
  assert.equal(bubble(chat, SECOND), undefined);

  const b = await running();
  b.child.say(...toolStream.slice(0, 3));
  b.chat.setMode('plan');
  assert.equal(b.chat.status.sendNow, undefined);
  assert.equal(b.chat.sendNow(bubble(b.chat, SECOND).id), false);
  assert.deepEqual(b.child.users(), [FIRST]);
  assert.doesNotMatch(live(b.chat), /data-queued="send"/);
});

test('Send now is never offered between turns, and Copilot CLI has none', async () => {
  const { chat, spawns } = makeChat();
  assert.equal(chat.status.sendNow, undefined, 'no turn');
  chat.send(FIRST);
  await tick();
  assert.equal(chat.status.sendNow, true);
  spawns[0].child.say(...textStream.slice(0, 9));
  await tick();
  assert.equal(chat.status.sendNow, undefined, 'the turn is over');
  assert.equal(typeof CopilotChat.prototype.sendNow, 'undefined', 'one process per turn: nothing to write to');
});
