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

/** A chat with FIRST running and `queued` (SECOND and THIRD) queued behind it. */
async function running(overrides, queued = [SECOND, THIRD]) {
  const c = makeChat(overrides);
  c.chat.send(FIRST);
  await tick();
  for (const q of queued) {
    c.chat.send(...(Array.isArray(q) ? q : [q]));
  }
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
  // The fixture's second message, sent as its replay names it.
  const SNOW = textStream[10].message.content;
  const { chat, child, turns } = await running({}, [SNOW, THIRD]);
  child.say(...textStream.slice(0, 5));
  assert.equal(chat.sendNow(bubble(chat, SNOW).id), true);
  child.say(...textStream.slice(5, 9));
  await tick();
  assert.equal(turns.length, 1);
  assert.equal(chat.status.busy, true, 'still working: Claude Code runs it next');
  assert.equal(chat.status.sendNow, true, 'Send now is still offered for the one still queued');
  assert.deepEqual(child.users(), [FIRST, SNOW], 'the queued one waits for that turn');
  // A log read between the two turns keeps its bubble: the log has no record of it yet.
  chat.live.forget(JSON.stringify({ type: 'user', message: { role: 'user', content: FIRST }, uuid: textStream[1].uuid, timestamp: new Date().toISOString() }) + '\n');
  assert.deepEqual(
    users(chat).map((p) => p.text),
    [SNOW, THIRD],
  );
  assert.match(live(chat), /sent, reaches Claude after the running tool/);
  // Its own turn: init, the replay naming it, the reply, its own result.
  child.say(...textStream.slice(9));
  await tick();
  assert.equal(turns.length, 2);
  assert.equal(bubble(chat, SNOW).uuid, textStream[10].uuid);
  assert.doesNotMatch(live(chat), /reaches Claude after the running tool/);
  assert.deepEqual(child.users(), [FIRST, SNOW, THIRD]);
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

// ---------- which message a replay names (SA-529) ----------
// The order Claude Code 2.1.354 runs messages in, and what it replays, is in docs/dev/claude-stream-json.md section 1.

const INIT = textStream[0];
const RESULT = { type: 'result', subtype: 'success', is_error: false, duration_ms: 5 };
const replay = (content, uuid) => ({ type: 'user', message: { role: 'user', content }, uuid, isReplay: true });
const tags = (name, args) => `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>${args ? `\n<command-args>${args}</command-args>` : ''}`;
const record = (content, uuid) => JSON.stringify({ type: 'user', message: { role: 'user', content }, uuid, timestamp: new Date().toISOString() }) + '\n';
const texts = (l) => l.pieces.filter((p) => p.kind === 'user').map((p) => p.text);

/** FIRST running and taken in, the `queued` messages sent with Send now in the order `press` gives (as queued). */
async function sentNow(queued, press = queued.map((_, i) => i)) {
  const c = await running({}, queued);
  c.child.say(INIT, replay(FIRST, 'u-first'));
  const ids = users(c.chat).slice(1).map((p) => p.id);
  for (const i of press) {
    assert.equal(c.chat.sendNow(ids[i]), true);
  }
  c.die = async () => {
    c.child.emit('exit', 1, null);
    await tick();
    return c.unsent;
  };
  return c;
}

/** A LiveChat with `early` sent with Send now, in order, behind a running message; `queued` still wait. */
function sentLive(early, queued = []) {
  const l = new LiveChat();
  l.addUser(FIRST, false);
  l.apply(replay(FIRST, 'u-first'));
  [...early, ...queued].forEach((t) => l.addUser(t, true));
  l.pieces.slice(1, 1 + early.length).forEach((p, i) => assert.equal(l.sendEarly(p.id, early.length + queued.length - i), 0));
  l.forget(record(FIRST, 'u-first'));
  return l;
}

test('two sent messages, each its own turn: a process that dies between them gives back only the one that did not run', async () => {
  // The second one pressed first, so it runs first; and the other way round.
  for (const [press, ran, waits] of [[[1, 0], THIRD, SECOND], [[0, 1], SECOND, THIRD]]) {
    const c = await sentNow([SECOND, THIRD], press);
    c.child.say(RESULT, INIT, replay(ran, 'u-ran'));
    assert.equal(bubble(c.chat, ran).uuid, 'u-ran');
    assert.equal(bubble(c.chat, waits).uuid, undefined);
    assert.deepEqual(await c.die(), [waits]);
  }
});

test('a message sent once the other one\'s turn has started, before its replay, is the one given back', async () => {
  const c = await running();
  c.child.say(INIT, replay(FIRST, 'u-first'));
  c.chat.sendNow(bubble(c.chat, THIRD).id);
  c.child.say(RESULT, INIT);
  c.chat.sendNow(bubble(c.chat, SECOND).id);
  c.child.say(replay(THIRD, 'u-third'));
  c.child.emit('exit', 1, null);
  await tick();
  assert.deepEqual(c.unsent, [SECOND]);
});

test('a skill or command that an ordinary message overtook at a tool result is given back, by any name it was typed', async () => {
  const c = await sentNow(['/tidy the notes', SECOND]);
  c.child.say(replay(SECOND, 'u-second'));
  assert.deepEqual(await c.die(), ['/tidy the notes']);

  // The command runs, and the ordinary one waits: its replay is its tags, not the text typed.
  for (const [typed, name, args] of [
    ['/tidy the notes', 'tidy', 'the notes'],
    ['/tidy the notes', 'desk:tidy', 'the notes'],
    ['/desk:tidy', 'desk:tidy', ''],
    ['/tidy  two\nlines </command-args> of it ', 'tidy', 'two\nlines </command-args> of it'],
  ]) {
    const d = await sentNow([SECOND, typed]);
    d.child.say(RESULT, INIT, replay(tags(name, args), 'u-cmd'));
    assert.deepEqual(await d.die(), [SECOND], `${typed} as ${name}`);
  }
});

test('of two commands, the replay names the one with its name and arguments', async () => {
  const c = await sentNow(['/tidy one', '/tidy two', '/desk:tidy three', '/tidy three']);
  c.child.say(RESULT, INIT, replay(tags('tidy', 'two'), 'u-2'), RESULT, INIT, replay(tags('tidy', 'three'), 'u-4'));
  assert.deepEqual(await c.die(), ['/tidy one', '/desk:tidy three']);
  // Another skill whose name only ends the same is not it.
  const d = await sentNow(['/idy']);
  d.child.say(RESULT, INIT, replay(tags('desk:tidy', ''), 'u-1'));
  assert.deepEqual(await d.die(), ['/idy']);
});

test('messages that ran together as one turn all have its replay: none is given back, and the chat is free at its result', async () => {
  const ctx = (path) => ({ blocks: [`<ide_opened_file>The user opened the file ${path} in the IDE. This may or may not be related to the current task.</ide_opened_file>`], label: 'a.ts' });
  const block = (text) => ({ type: 'text', text });
  const [one, two] = [ctx('/work/demo/a.ts'), ctx('/work/demo/b.ts')];
  for (const [queued, content] of [
    [[SECOND, THIRD], `${SECOND}\n${THIRD}`],
    [[SECOND, THIRD, 'And the last one.'], `${SECOND}\n${THIRD}\nAnd the last one.`],
    [['Go on.', 'Go on.'], 'Go on.\nGo on.'],
    // Text of several lines, with blank ones around it.
    [['One\n\ntwo\n\n', '\nThree\n'], 'One\n\ntwo\n\n\n\nThree\n'],
    // Editor context: each message's text, then its block, which has the line break.
    [[[SECOND, [], one], [THIRD, [], two]], [block(SECOND), block(`${one.blocks[0]}\n`), block(THIRD), block(two.blocks[0])]],
    [[SECOND, [THIRD, [], two]], [block(`${SECOND}\n`), block(THIRD), block(two.blocks[0])]],
  ]) {
    const c = await sentNow(queued);
    c.child.say(RESULT);
    assert.equal(c.chat.status.busy, true);
    c.child.say(INIT, replay(content, 'u-joined'));
    assert.deepEqual(users(c.chat).slice(1).map((p) => p.uuid), queued.map(() => 'u-joined'));
    c.child.say(RESULT);
    await tick();
    assert.equal(c.chat.status.busy, false, 'nothing more to wait for');
    c.chat.live.forget(record(FIRST, 'u-first') + record(content, 'u-joined'));
    assert.deepEqual(users(c.chat), []);
    assert.deepEqual(await c.die(), []);
  }
});

test('two waiting messages with the same text: one replay takes one, and the other is given back', async () => {
  const c = await sentNow(['Go on.', '/tidy', 'Go on.']);
  c.child.say(RESULT, INIT, replay('Go on.', 'u-1'));
  assert.deepEqual(users(c.chat).map((p) => p.uuid), ['u-first', 'u-1', undefined, undefined]);
  assert.deepEqual(await c.die(), ['/tidy', 'Go on.']);
});

test('a message whose text is two others joined is told from them by the order sent', async () => {
  const both = `${SECOND}\n${THIRD}`;
  // The two ran together; the long one was sent once their turn had started.
  let l = sentLive([SECOND, THIRD, both]);
  l.apply(replay(both, 'u-1'));
  assert.deepEqual(l.pieces.map((p) => p.uuid), ['u-1', 'u-1', undefined]);
  // Sent first, it ran first.
  l = sentLive([both, SECOND, THIRD]);
  l.apply(replay(both, 'u-1'));
  assert.deepEqual(l.pieces.map((p) => p.uuid), ['u-1', undefined, undefined]);
  // A log read before the replay goes by the same order: the long one is not taken for the record of the two.
  l = sentLive([SECOND, THIRD, both]);
  l.forget(record(both, 'u-1'));
  assert.deepEqual(texts(l), [both]);
  l.apply(replay(both, 'u-1'));
  assert.equal(l.pieces[0].uuid, undefined);
  assert.equal(l.pendingEarly().length, 1);
});

test('a replay that is no sent message\'s text names no Send now message and no queued one, only an ordinary one', () => {
  const l = sentLive([SECOND], [THIRD]);
  for (const text of ['Something else.', `${SECOND} More.`, `${SECOND}\nMore.`, `Before.\n${SECOND}`, tags('tidy', ''), THIRD, '']) {
    l.apply(replay(text, `u-${text}`));
  }
  assert.deepEqual(l.pieces.map((p) => p.uuid), [undefined, undefined]);
  assert.equal(l.pieces[1].queued, true);
  // One sent the ordinary way still takes it, past the Send now one before it.
  const m = sentLive([SECOND]);
  m.addUser(THIRD, false);
  m.apply(replay('Something else.', 'u-1'));
  assert.deepEqual(m.pieces.map((p) => p.uuid), [undefined, 'u-1']);
});

test('messages with images that ran together have no line break after an image; one with no text counts only between two others', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  const make = (...list) => {
    const l = new LiveChat();
    list.forEach((t) => l.addUser(t, true, t ? 0 : 1));
    l.pieces.slice().forEach((p, i) => l.sendEarly(p.id, list.length - i));
    return l;
  };
  // Real 2.1.354 shape: a message's blocks, then the next one's; only a text block at a message's end gets a line break.
  let l = new LiveChat();
  [[SECOND, 1], [THIRD, 0], ['Last.', 1]].forEach(([t, n]) => l.addUser(t, true, n));
  l.pieces.slice().forEach((p, i) => l.sendEarly(p.id, 3 - i));
  l.apply(replay([{ type: 'text', text: SECOND }, image, { type: 'text', text: `${THIRD}\n` }, { type: 'text', text: 'Last.' }, image], 'u-1'));
  assert.deepEqual(l.pieces.map((p) => p.uuid), ['u-1', 'u-1', 'u-1']);
  l = make('', SECOND);
  l.apply(replay([image, { type: 'text', text: SECOND }], 'u-1'));
  assert.deepEqual(l.pieces.map((p) => p.uuid), [undefined, 'u-1'], 'given back rather than lost');
  l = make(SECOND, '', THIRD);
  l.apply(replay([{ type: 'text', text: `${SECOND}\n` }, image, { type: 'text', text: THIRD }], 'u-1'));
  assert.deepEqual(l.pieces.map((p) => p.uuid), ['u-1', 'u-1', 'u-1']);
  l = make(SECOND, '');
  l.apply(replay([image], 'u-1'));
  assert.deepEqual(l.pieces.map((p) => p.uuid), [undefined, 'u-1']);
});

test('messages that ran together leave at the log read, whether it comes before or after their replay', () => {
  const both = `${SECOND}\n${THIRD}`;
  // Before: the record alone tells, and the replay after it names nothing else.
  let l = sentLive([SECOND, THIRD], ['Later.']);
  l.forget(record(both, 'u-1'));
  assert.deepEqual(texts(l), ['Later.']);
  assert.deepEqual(l.pendingEarly(), []);
  l.apply(replay(both, 'u-1'));
  assert.equal(l.pieces[0].uuid, undefined);
  // A read before the record, then the replay, then one with it.
  l = sentLive([SECOND, THIRD]);
  l.forget(record(FIRST, 'u-first'));
  assert.deepEqual(texts(l), [SECOND, THIRD]);
  l.apply(replay(both, 'u-1'));
  l.forget(record(FIRST, 'u-first') + record(both, 'u-1'));
  assert.deepEqual(texts(l), []);
});

test('messages that ran together leave when the log does not have the uuid their replay named (SA-195)', () => {
  const both = `${SECOND}\n${THIRD}`;
  const l = new LiveChat();
  const notes = [];
  l.log = (x) => notes.push(x);
  // Two sent the ordinary way, the first one's turn never seen; Claude Code runs them together.
  l.addUser(SECOND, false);
  l.addUser(THIRD, false);
  l.apply(replay(both, 'u-replay'));
  assert.deepEqual(l.pieces.map((p) => p.echo), [both, both]);
  l.apply(RESULT);
  l.forget(record(both, 'u-record'));
  assert.deepEqual(texts(l), [], 'both take the one record');
  assert.deepEqual(notes, ["A prompt's replay named u-replay, which the log does not have; its record there is u-record."], 'said once');
  // With one of them sent with Send now, that one goes with its turn, as ever.
  const m = sentLive([]);
  m.addUser(SECOND, false);
  m.addUser(THIRD, true);
  m.sendEarly(m.pieces[1].id, 1);
  m.apply(replay(both, 'u-replay'));
  m.apply(RESULT);
  m.forget(record(both, 'u-record'));
  assert.deepEqual(texts(m), []);
});

test('a late replay of messages already taken as answered names no other bubble, joined or a command', () => {
  const both = `${SECOND}\n${THIRD}`;
  // Both of them taken as answered, then another sent each way.
  for (const early of [true, false]) {
    const l = sentLive([SECOND, THIRD, '/tidy up']);
    l.settleEarly();
    assert.deepEqual(texts(l), []);
    l.addUser('Another.', early);
    if (early) {
      l.sendEarly(l.pieces[0].id, 1);
    }
    l.apply(replay(both, 'u-1'));
    l.apply(replay(tags('tidy', 'up'), 'u-2'));
    assert.equal(l.pieces[0].uuid, undefined, 'still to run');
    l.apply(replay('Another.', 'u-3'));
    assert.equal(l.pieces[0].uuid, 'u-3');
  }
  // One taken as answered, and it ran together with one sent since: that one ran, so it does not come back.
  const l = sentLive([SECOND]);
  l.settleEarly();
  l.addUser(THIRD, true);
  l.addUser('Another.', true);
  l.sendEarly(l.pieces[0].id, 2);
  l.sendEarly(l.pieces[1].id, 1);
  l.apply(replay(both, 'u-1'));
  assert.deepEqual(l.pieces.map((p) => p.uuid), ['u-1', undefined]);
  assert.deepEqual(l.pendingEarly(), [l.pieces[1].id]);
  l.forget(record(both, 'u-1'));
  assert.deepEqual(texts(l), ['Another.']);
});

test('the same text sent again after one was taken as answered leaves with its own record, before its replay', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T10:00:00Z') });
  const l = sentLive(['Go on.']);
  // The running turn took it in, and its replay never came.
  const queued = JSON.stringify({ type: 'attachment', uuid: 'r-1', attachment: { type: 'queued_command', prompt: 'Go on.', source_uuid: 'u-1', commandMode: 'prompt' }, timestamp: new Date().toISOString() }) + '\n';
  t.mock.timers.tick(10_000);
  l.settleEarly();
  l.addUser('Go on.', false);
  l.forget(queued + record('Go on.', 'u-2'));
  assert.deepEqual(texts(l), []);
});

test('a turn of Claude Code\'s own that takes in a Send now message leaves the one sent before it to run next', async () => {
  const note = { ...replay('<task-notification>done</task-notification>', 'u-note'), isSynthetic: true };
  const c = await running();
  // Claude Code runs its own turn first, with a tool call: SECOND joins it, and FIRST still waits.
  c.child.say(INIT, note);
  c.chat.sendNow(bubble(c.chat, SECOND).id);
  c.child.say(replay(SECOND, 'u-second'), RESULT);
  await tick();
  assert.equal(c.chat.status.busy, true, 'FIRST runs next');
  assert.deepEqual(c.child.users(), [FIRST, SECOND], 'nothing queued goes ahead of it');
  c.chat.live.forget('');
  assert.ok(bubble(c.chat, FIRST), 'and it still shows');
  c.child.say(INIT, replay(FIRST, 'u-first'), RESULT);
  await tick();
  assert.equal(bubble(c.chat, FIRST).uuid, 'u-first');
  assert.deepEqual(c.child.users(), [FIRST, SECOND, THIRD]);

  // In the chat's own turn, a note of Claude Code's own changes nothing: the turn ends with its result.
  const d = await running({}, [SECOND]);
  d.child.say(INIT, replay(FIRST, 'u-first'), note);
  d.chat.sendNow(bubble(d.chat, SECOND).id);
  d.child.say(replay(SECOND, 'u-second'), RESULT);
  await tick();
  assert.equal(d.chat.status.busy, false);

  // Nor does a note from a process that died count in the next one's first turn.
  const e = await running({}, []);
  e.child.say(INIT, note);
  e.child.emit('exit', 1, null);
  await tick();
  e.chat.send(FIRST);
  await tick();
  e.spawns[1].child.say(INIT, replay(FIRST, 'u-1'), RESULT);
  await tick();
  assert.equal(e.chat.status.busy, false);
});

test('a turn that ran an ordinary message is the chat\'s own, also when its replay named another bubble or none', async () => {
  const handBack = { ...replay('<agent-message from="a1">done</agent-message>', 'u-back'), isSynthetic: true };
  const toolResult = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] }, uuid: 'u-result' };
  const next = 'What is next?';
  /** Sends `text`, queues `next`, and runs a turn that replays `echo` and then a subagent's hand-back. */
  const turn = async (c, text, echo, beforeReplay = () => {}) => {
    c.chat.send(text);
    await tick();
    c.chat.send(next);
    const { child } = c.spawns.at(-1);
    child.say(INIT);
    beforeReplay();
    child.say(replay(echo, 'u-turn'), toolResult, handBack, RESULT);
    await tick();
    assert.equal(child.users().at(-1), next, 'the queued one goes at once');
    assert.ok(!c.logs.some((l) => l.startsWith('A turn the chat did not send')));
    c.chat.live.forget('');
    assert.equal(users(c.chat).filter((p) => p.text === text && !p.uuid).length, 0, 'none stays under the answer');
    c.chat.dispose();
  };
  const died = async () => {
    const c = makeChat();
    c.chat.send('fix it');
    await tick();
    c.spawns[0].child.say(INIT);
    c.spawns[0].child.emit('exit', 1, null);
    await tick();
    assert.ok(bubble(c.chat, 'fix it'), 'still shown');
    return c;
  };
  // The same text sent again after the process died before its replay: that bubble is the one the replay names.
  await turn(await died(), 'fix it', 'fix it');
  // The same with a log read before the replay, which finds the turn's record: the replay names nothing.
  const read = await died();
  await turn(read, 'fix it', 'fix it', () => read.chat.live.forget(record('fix it', 'u-turn')));

  // `/context` sends no replay, so its bubble is still there for a command logged under another name.
  const context = makeChat();
  context.chat.send('/context');
  await tick();
  context.spawns[0].child.say(INIT, RESULT);
  await tick();
  await turn(context, '/tidy', tags('neaten', ''));

  // One taken as answered with the same text: the replay names that one, which has no bubble.
  const settled = makeChat({ earlyTurnWaitMs: 1 });
  settled.chat.send(FIRST);
  await tick();
  settled.chat.send('go');
  settled.spawns[0].child.say(INIT, replay(FIRST, 'u-first'));
  settled.chat.sendNow(bubble(settled.chat, 'go').id);
  settled.spawns[0].child.say(RESULT);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled.chat.status.busy, false, 'taken as answered');
  await turn(settled, 'go', 'go');
});

test('a log read before the replay gives the record to the message shown, not to one taken as answered with no record', () => {
  const l = sentLive(['go']);
  l.settleEarly();
  l.addUser('go', false);
  l.forget(record('go', 'u-2'));
  assert.deepEqual(texts(l), []);
  // Its replay then names nothing else.
  l.addUser('Another.', false);
  l.apply(replay('go', 'u-2'));
  assert.equal(l.pieces[0].uuid, undefined);
});
