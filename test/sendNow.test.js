// Send now on a queued Chat here message (SA-136): written to the running Claude Code turn at once, it joins the turn at
// the next tool result (one reply, one result, logged as a queued command) or runs as its own turn after the result
// (docs/dev/claude-stream-json.md section 1). Stream and log fixtures are in real record shapes with synthetic text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ClaudeChat, LiveChat, resetHookEventsSupport } = require('../out/claudeChat');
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
  l.addUser(ASKED, true, [{ mediaType: 'image/png', data: 'AA==' }]);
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
  const sent = { mediaType: 'image/png', data: 'AA==' };
  const make = (...list) => {
    const l = new LiveChat();
    list.forEach((t) => l.addUser(t, true, t ? [] : [sent]));
    l.pieces.slice().forEach((p, i) => l.sendEarly(p.id, list.length - i));
    return l;
  };
  // Real 2.1.354 shape: a message's blocks, then the next one's; only a text block at a message's end gets a line break.
  let l = new LiveChat();
  [[SECOND, [sent]], [THIRD, []], ['Last.', [sent]]].forEach(([t, images]) => l.addUser(t, true, images));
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

// ---------- a message waiting behind a turn of Claude Code's own (SA-533) ----------
// The order of events and the log records are the real 2.1.357 ones (docs/dev/claude-stream-json.md section 1a).

const NOTE_TEXT = '<task-notification>\n<task-id>b0000001</task-id>\n<status>completed</status>\n</task-notification>';
const NOTE = { ...replay(NOTE_TEXT, 'u-note'), isSynthetic: true };
const STOPPED = { type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: null, terminal_reason: 'aborted_streaming', duration_ms: 5 };
const FAILED = { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded', stop_reason: 'stop_sequence', duration_ms: 5 };
/** The log's record of the prompt Claude Code's own turn runs, a moment after now (the process has just started). A hand-back's has `isMeta`. */
const ownTurn = (extra = {}) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: NOTE_TEXT }, origin: { kind: 'task-notification' }, uuid: 'l-note', timestamp: new Date(Date.now() + 5).toISOString(), ...extra }) + '\n';
/** The log's record of a message a tool call took in. */
const takenIn = (text, uuid) =>
  JSON.stringify({ type: 'attachment', uuid: `a-${uuid}`, attachment: { type: 'queued_command', prompt: text, source_uuid: uuid, commandMode: 'prompt' }, timestamp: new Date().toISOString() }) + '\n';
const CONTEXT = '<command-name>/context</command-name>\n            <command-message>context</command-message>\n            <command-args></command-args>';

/** A chat with `message` written to its process and `queued` behind it; `c.log` is what the session's log holds. */
async function waiting(message = FIRST, queued = [], overrides = {}) {
  const c = makeChat({ readLog: () => c.log, ...overrides });
  c.log = '';
  c.chat.send(...(Array.isArray(message) ? message : [message]));
  await tick();
  queued.forEach((q) => c.chat.send(q));
  c.child = c.spawns[0].child;
  c.die = async () => {
    c.child.emit('exit', 1, null);
    await tick();
    return c.unsent;
  };
  return c;
}

test('a process that dies during or after a turn of Claude Code\'s own gives back the message that waited behind it', async () => {
  for (const [name, events, log] of [
    ['before that turn replays anything', [INIT], ''],
    ['the same, with its prompt logged', [INIT], () => ownTurn()],
    ['after its replay', [INIT, NOTE], undefined],
    ['after its result', [INIT, NOTE, RESULT], undefined],
    ['after it was stopped', [INIT, NOTE, STOPPED], undefined],
    ['after it failed', [INIT, NOTE, FAILED], undefined],
    ['after it ended with no replay', [INIT, RESULT], () => ownTurn()],
    ['after it was stopped with no replay', [INIT, STOPPED], () => ownTurn()],
    ['as the next turn starts, before its prompt is logged', [INIT, NOTE, RESULT, INIT], ''],
    ['before any turn, once it has printed something', [{ type: 'system', subtype: 'hook_started' }], ''],
  ]) {
    const c = await waiting();
    c.log = typeof log === 'function' ? log() : log;
    c.child.say(...events);
    assert.deepEqual(await c.die(), [FIRST], name);
    assert.equal(bubble(c.chat, FIRST), undefined, `${name}: it is in the box, not in the chat`);
    assert.equal(c.chat.status.busy, false);
  }
  // With another one queued, both come back, and the next message starts a new process that is sent only that.
  const c = await waiting(FIRST, [SECOND]);
  c.child.say(INIT, NOTE);
  assert.deepEqual(await c.die(), [FIRST, SECOND]);
  c.chat.send(THIRD);
  await tick();
  assert.deepEqual(c.spawns[1].child.users(), [THIRD]);
});

test('a turn of Claude Code\'s own that was stopped or failed, or had no replay, leaves the message behind it to run next', async () => {
  for (const [name, events, log] of [
    ['stopped', [INIT, NOTE, STOPPED], undefined],
    ['failed', [INIT, NOTE, FAILED], undefined],
    ['no replay', [INIT, RESULT], () => ownTurn()],
    ['a hand-back, no replay', [INIT, RESULT], () => ownTurn({ isMeta: true, origin: { kind: 'peer' } })],
    ['stopped, no replay', [INIT, STOPPED], () => ownTurn()],
  ]) {
    const c = await waiting(FIRST, [SECOND]);
    c.log = typeof log === 'function' ? log() : log;
    c.child.say(...events);
    await tick();
    assert.equal(c.chat.status.busy, true, name);
    assert.deepEqual(c.child.users(), [FIRST], `${name}: nothing queued goes ahead of it`);
    c.chat.live.forget(c.log ?? '');
    assert.ok(bubble(c.chat, FIRST), `${name}: it still shows`);
    c.child.say(INIT, replay(FIRST, 'u-first'), RESULT);
    await tick();
    assert.deepEqual(c.child.users(), [FIRST, SECOND], name);
    c.child.say(INIT, replay(SECOND, 'u-second'));
    assert.deepEqual(await c.die(), [], `${name}: both ran`);
  }
});

test('a Send now message beside the one that waits: each that never ran comes back, and one that ran does not', async () => {
  // Two different texts, and the same one twice.
  for (const other of [SECOND, FIRST]) {
    const box = [];
    const start = async () => {
      const c = await waiting(FIRST, [other]);
      c.child.say(INIT, NOTE);
      c.chat.sendNow(users(c.chat)[1].id);
      return c;
    };
    // Neither ran. The page puts what comes back above what the box holds, so the first one written ends up first.
    let c = await waiting(FIRST, [other], { onUnsent: (t) => box.unshift(...t) });
    c.child.say(INIT, NOTE);
    c.chat.sendNow(users(c.chat)[1].id);
    await c.die();
    assert.deepEqual(box, [FIRST, other]);
    // Claude Code's own turn took in the one sent with Send now, and may have ended, been stopped or failed since.
    for (const end of [[], [RESULT], [STOPPED], [FAILED]]) {
      c = await start();
      c.child.say(replay(other, 'u-other'), ...end);
      assert.equal(c.chat.status.busy, true);
      assert.deepEqual(await c.die(), [FIRST]);
    }
    // Stopped, and then the two ran together: neither comes back.
    for (const end of [[], [RESULT]]) {
      c = await start();
      c.child.say(STOPPED, INIT, replay(`${FIRST}\n${other}`, 'u-both'), ...end);
      assert.equal(c.chat.status.busy, !end.length);
      assert.deepEqual(await c.die(), []);
    }
    // The same, dying before that turn's replay: the log has its record.
    c = await start();
    c.child.say(STOPPED, INIT);
    c.log = ownTurn() + record(`${FIRST}\n${other}`, 'u-both');
    assert.deepEqual(await c.die(), []);
  }
});

test('a message the log shows was taken in is not given back when the process dies before saying so', async () => {
  for (const [name, events, log] of [
    ["Claude Code's own turn took it in, with no replay of its own", [INIT], () => ownTurn() + takenIn(FIRST, 'u-first')],
    ["Claude Code's own turn took it in, after its replay", [INIT, NOTE], () => ownTurn() + takenIn(FIRST, 'u-first')],
    ["its own turn began right after Claude Code's own", [INIT, NOTE, RESULT], () => ownTurn() + record(FIRST, 'u-first')],
    ['the same, after a stop', [INIT, NOTE, STOPPED], () => ownTurn() + record(FIRST, 'u-first')],
    // Records can be out of time order: an older one after it does not end the search.
    ['an older record after it', [INIT, NOTE], () => takenIn(FIRST, 'u-first') + ownTurn({ timestamp: new Date(Date.now() - 60_000).toISOString() })],
  ]) {
    const c = await waiting(FIRST, [SECOND]);
    c.child.say(...events);
    c.log = log();
    assert.deepEqual(await c.die(), [SECOND], name);
    c.chat.live.forget(c.log);
    assert.equal(bubble(c.chat, FIRST), undefined, `${name}: only the log shows it`);
  }
});

test('a turn of Claude Code\'s own that took the waiting message in and then ended before its replay leaves nothing to wait for', async () => {
  for (const end of [STOPPED, FAILED, RESULT]) {
    const c = await waiting(FIRST, [SECOND]);
    c.child.say(INIT, NOTE);
    c.log = ownTurn() + takenIn(FIRST, 'u-first');
    c.child.say(end);
    await tick();
    assert.deepEqual(c.child.users(), [FIRST, SECOND], 'the queued one goes at once');
    c.chat.live.forget(c.log);
    assert.deepEqual(users(c.chat).map((p) => p.text), [SECOND]);
    // A replay that comes after all names no other message, and the next one still waits for its own turn.
    c.child.say(replay(FIRST, 'u-first'), INIT, NOTE);
    assert.deepEqual(await c.die(), [SECOND]);
  }
});

test('a message whose own turn is in the log before the result of the turn ahead of it is read still runs next', async () => {
  for (const end of [STOPPED, RESULT]) {
    const c = await waiting(FIRST, [SECOND]);
    c.child.say(INIT, NOTE);
    c.log = ownTurn() + record(FIRST, 'u-first');
    c.child.say(end);
    await tick();
    assert.equal(c.chat.status.busy, true);
    assert.deepEqual(c.child.users(), [FIRST], 'nothing queued goes ahead of it');
    c.child.say(INIT, replay(FIRST, 'u-first'), RESULT);
    await tick();
    assert.deepEqual(c.child.users(), [FIRST, SECOND]);
    c.child.say(INIT, NOTE);
    assert.deepEqual(await c.die(), [SECOND]);
  }
});

test('one record of a taken-in message counts for one message, though another has the same text', async () => {
  // One waits and one was sent with Send now: the turn took in one of them, so one comes back.
  const c = await waiting(FIRST, [FIRST]);
  c.child.say(INIT, NOTE);
  c.chat.sendNow(users(c.chat)[1].id);
  c.log = ownTurn() + takenIn(FIRST, 'u-1');
  assert.deepEqual(await c.die(), [FIRST]);
  // The first was taken in, and the same text is sent again at once: that one waits behind another such turn.
  const d = await waiting(FIRST, [FIRST]);
  d.child.say(INIT, NOTE);
  d.log = ownTurn() + takenIn(FIRST, 'u-1');
  d.child.say(STOPPED);
  await tick();
  assert.deepEqual(d.child.users(), [FIRST, FIRST]);
  d.child.say(INIT, NOTE);
  assert.deepEqual(await d.die(), [FIRST]);
  // The first was taken in and replayed, and its bubble is still there: the second one's own record is not taken for its.
  const e = await waiting(FIRST, [FIRST]);
  e.child.say(INIT, NOTE, replay(FIRST, 'u-1'), RESULT);
  await tick();
  e.child.say(INIT);
  e.log = ownTurn() + takenIn(FIRST, 'u-1') + record(FIRST, 'u-2');
  assert.deepEqual(await e.die(), []);
  // Another message's record says nothing about this one.
  const f = await waiting();
  f.child.say(INIT, NOTE);
  f.log = ownTurn() + takenIn(SECOND, 'u-1');
  assert.deepEqual(await f.die(), [FIRST]);
});

test('a message whose replay named an older bubble with the same text is not given back', async () => {
  // The first process dies with no log to read, so its message counts as run and shows until the next read.
  const c = await waiting();
  c.log = undefined;
  c.child.say(INIT);
  assert.deepEqual(await c.die(), []);
  c.chat.send(FIRST);
  await tick();
  // The replay goes to the older bubble. A hand-back during that turn does not make it Claude Code's own.
  c.spawns[1].child.say(INIT, replay(FIRST, 'u-first'), NOTE);
  assert.equal(users(c.chat)[1].uuid, undefined);
  c.spawns[1].child.emit('exit', 1, null);
  await tick();
  assert.deepEqual(c.unsent, []);
});

test('a message whose own turn was running is not given back, whatever kind it is', async () => {
  const image = { mediaType: 'image/png', data: 'AA==' };
  const imageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  const ctx = { blocks: ['<ide_opened_file>The user opened the file /work/demo/a.ts in the IDE. This may or may not be related to the current task.</ide_opened_file>'], label: 'a.ts' };
  for (const [name, message, content] of [
    ['text', FIRST, FIRST],
    ['several lines', 'One.\n\n  Two.\n', 'One.\n\n  Two.\n'],
    ['an image alone', ['', [image]], [imageBlock]],
    ['an image with text', [FIRST, [image]], [{ type: 'text', text: FIRST }, imageBlock]],
    ['with editor context', [FIRST, [], ctx], [{ type: 'text', text: `${FIRST}\n` }, { type: 'text', text: ctx.blocks[0] }]],
    ['a skill', '/tidy the notes', tags('tidy', 'the notes')],
    ['/context', '/context', CONTEXT],
  ]) {
    // Before its replay: only the log has it. Nor when that turn took in a hand-back.
    let c = await waiting(message);
    c.child.say(INIT);
    c.log = record(content, 'u-own');
    assert.deepEqual(await c.die(), [], `${name}, before its replay`);
    // After it, with no log to read.
    c = await waiting(message);
    c.log = undefined;
    c.child.say(INIT, replay(content, 'u-own'), NOTE);
    assert.deepEqual(await c.die(), [], `${name}, after its replay`);
    // It ran right after a turn of Claude Code's own, and dies before its replay.
    c = await waiting(message);
    c.log = ownTurn();
    c.child.say(INIT, NOTE, STOPPED, INIT);
    c.log += record(content, 'u-own');
    assert.deepEqual(await c.die(), [], `${name}, after a turn of Claude Code's own`);
  }
});

test('"no record" says a message never ran only when its record could be found', async () => {
  const image = { mediaType: 'image/png', data: 'AA==' };
  const cases = async (message, events, log) => {
    const c = await waiting(message);
    c.log = log;
    c.child.say(...events);
    return (await c.die()).length;
  };
  // An image alone has no text to find its record by: only what Claude Code replayed, or a turn just ended, tells.
  assert.equal(await cases(['', [image]], [INIT], ''), 0);
  assert.equal(await cases(['', [image]], [INIT, NOTE], ''), 1);
  assert.equal(await cases(['', [image]], [INIT, NOTE, RESULT], ''), 1);
  // A command may leave no record: the log must show Claude Code's own turn too.
  assert.equal(await cases('/context', [INIT], ''), 0);
  assert.equal(await cases('/context', [INIT], ownTurn()), 1);
  assert.equal(await cases('/context', [INIT], ownTurn({ timestamp: new Date(Date.now() - 60_000).toISOString() })), 0, 'one from before is not this turn');
  assert.equal(await cases('/context', [INIT], record('Something else.', 'u-x') + '{"type":"user", torn\n'), 0);
  // The log cannot be read, or does not reach back far enough: as if it had run.
  assert.equal(await cases(FIRST, [INIT], undefined), 0);
  // How far back it must reach.
  let since;
  const sent = Date.now();
  const c = await waiting(FIRST, [], { readLog: (s) => void (since = s) });
  c.child.say(INIT);
  await c.die();
  assert.ok(since <= sent && since > sent - 5000);
  // A log longer than an ordinary read looks through (CLAIM_MAX_LINES) is read whole.
  assert.equal(await cases(FIRST, [INIT], record(FIRST, 'u-own') + record('More.', 'u-x').repeat(2100)), 0);
});

test('a turn with no replay is the chat\'s own unless the log has the prompt of Claude Code\'s own turn and not the message', async () => {
  const image = { mediaType: 'image/png', data: 'AA==' };
  for (const [name, message, log] of [
    // A quick turn's record is written after its result: neither is there yet.
    ['nothing logged yet', FIRST, ''],
    ['/context, nothing logged yet', '/context', ''],
    ['no log', FIRST, undefined],
    ['the message is logged', FIRST, ownTurn() + record(FIRST, 'u-first')],
    ['an image alone', ['', [image]], ownTurn()],
  ]) {
    const c = await waiting(message, [SECOND]);
    c.log = log;
    c.child.say(INIT, RESULT);
    await tick();
    assert.equal(c.child.users().length, 2, `${name}: the queued one goes`);
  }
  // Claude Code's own turn ended before; what follows is /context's, whose record is still to come.
  const c = await waiting('/context', [SECOND]);
  c.log = ownTurn();
  await new Promise((r) => setTimeout(r, 20));
  c.child.say(INIT, RESULT);
  await tick();
  assert.equal(c.chat.status.busy, true, 'that turn was not its own');
  c.child.say(INIT, RESULT);
  await tick();
  assert.deepEqual(c.child.users(), ['/context', SECOND], 'this one was');
  // The log is not read when the replay tells.
  const d = await waiting(FIRST, [], { readLog: () => assert.fail('read') });
  d.child.say(INIT, replay(FIRST, 'u-first'), RESULT);
  await tick();
  assert.equal(d.chat.status.busy, false);
});

test('ending the chat gives back a message that waited behind a turn of Claude Code\'s own and never ran', async () => {
  // End chat now: that turn is stopped and stdin closes; the process exits without running the message.
  for (const events of [[], [STOPPED]]) {
    const c = await waiting(FIRST, [SECOND]);
    c.child.say(INIT, NOTE);
    const done = c.chat.stopNow();
    assert.deepEqual(c.unsent, [SECOND]);
    c.child.say(...events);
    await done;
    assert.deepEqual(c.unsent, [SECOND, FIRST]);
    assert.equal(bubble(c.chat, FIRST), undefined);
    assert.equal(c.chat.status.busy, false);
  }
  // Claude Code runs it before it exits.
  let c = await waiting();
  c.child.say(INIT, NOTE);
  let done = c.chat.stopNow();
  c.child.say(STOPPED, INIT, replay(FIRST, 'u-first'));
  await done;
  assert.deepEqual(c.unsent, []);
  // End chat, letting the reply finish: the message runs as well, and stdin closes only then.
  c = await waiting();
  let closed = false;
  c.child.stdin.end = () => {
    closed = true;
    c.child.emit('exit', 0, null);
  };
  c.child.say(INIT, NOTE);
  done = c.chat.end();
  c.child.say(RESULT);
  await tick();
  assert.equal(closed, false);
  c.child.say(INIT, replay(FIRST, 'u-first'), RESULT);
  await done;
  assert.equal(closed, true);
  assert.deepEqual(c.unsent, []);
});

test('a process let go of without its exit: the ended chat gives the message back once; a restart neither gives back nor sends it again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hang = (child) => {
    child.stdin.end = () => {};
    child.kill = () => {};
  };
  const outwait = async () => {
    for (const ms of [3000, 1000]) {
      t.mock.timers.tick(ms);
      await tick();
      await tick();
    }
  };
  const c = await waiting();
  hang(c.child);
  c.child.say(INIT, NOTE);
  const done = c.chat.stopNow();
  await outwait();
  await done;
  assert.deepEqual(c.unsent, [FIRST]);
  // Its late output and exit change nothing.
  c.child.say(STOPPED, INIT, replay(FIRST, 'u-first'), RESULT);
  c.child.emit('exit', 0, null);
  await tick();
  assert.deepEqual(c.unsent, [FIRST]);

  // A mode picked meanwhile restarts the process once the message has run.
  const d = await waiting(FIRST, [SECOND]);
  hang(d.child);
  d.child.say(INIT, NOTE);
  d.chat.setMode('plan');
  d.child.say(STOPPED);
  await tick();
  assert.equal(d.spawns.length, 1, 'not while it waits');
  d.child.say(INIT, replay(FIRST, 'u-first'), RESULT);
  await tick();
  await outwait();
  assert.equal(d.spawns.length, 2);
  assert.deepEqual(d.child.users(), [FIRST]);
  assert.deepEqual(d.spawns[1].child.users(), [SECOND]);
  d.child.emit('exit', 0, null);
  await tick();
  assert.deepEqual(d.unsent, []);
});

test('a message for a subagent that waited behind a turn of Claude Code\'s own goes back to its run, never to the box', async () => {
  for (const [end, why] of [[(c) => c.die(), 'exit'], [(c) => c.chat.stopNow(), 'end']]) {
    const relays = [];
    const c = makeChat({ onRelayUnsent: (r) => relays.push(...r) });
    c.chat.sendToSubagent('a0123456789abcdef', 'Subagent', 'Check the docs too.');
    await tick();
    c.child = c.spawns[0].child;
    c.die = async () => c.child.emit('exit', 1, null);
    c.child.say(INIT, NOTE);
    await end(c);
    await tick();
    assert.deepEqual(relays, [{ agentId: 'a0123456789abcdef', text: 'Check the docs too.', why }]);
    assert.deepEqual(c.unsent, []);
    assert.deepEqual(users(c.chat), []);
  }
});

test('a Claude Code that refuses the hook events flag gets the message again, and it is not given back as well', async () => {
  resetHookEventsSupport();
  const c = await waiting();
  c.child.stderr.emit('data', "error: unknown option '--include-hook-events'\n");
  assert.deepEqual(await c.die(), []);
  assert.equal(c.spawns.length, 2);
  assert.deepEqual(c.spawns[1].child.users(), [FIRST]);
  // The new process runs its own turn first, and dies in it: back once, as from any other.
  c.spawns[1].child.say(INIT, NOTE);
  c.spawns[1].child.emit('exit', 1, null);
  await tick();
  assert.deepEqual(c.unsent, [FIRST]);
  resetHookEventsSupport();
});

test('a Claude Code that refuses the hook events flag as its chat is ended gives the message back, and nothing starts again', async () => {
  resetHookEventsSupport();
  const c = await waiting();
  const done = c.chat.stopNow();
  c.child.stderr.emit('data', "error: unknown option '--include-hook-events'\n");
  await c.die();
  await done;
  assert.deepEqual([c.unsent, c.spawns.length], [[FIRST], 1]);
  resetHookEventsSupport();
});

test('a Send now message whose own turn had begun is not given back when the log has it, though its replay never came', async () => {
  for (const [name, log, back] of [
    ['in the log', () => record(SECOND, 'u-second'), []],
    ['not in the log', () => record(FIRST, 'u-first'), [SECOND]],
    ['no log to read', undefined, [SECOND]],
  ]) {
    for (const [how, end] of [['it dies', (c) => c.child.emit('exit', 1, null)], ['the chat is ended', (c) => c.chat.stopNow()]]) {
      const c = await running({ readLog: log }, [SECOND]);
      c.child.say(INIT, replay(FIRST, 'u-first'));
      c.chat.sendNow(bubble(c.chat, SECOND).id);
      c.child.say(RESULT, INIT);
      await end(c);
      await tick();
      assert.deepEqual(c.unsent, back, `${name}; ${how}`);
      assert.equal(!!bubble(c.chat, SECOND), !back.length, `${name}; ${how}: in the box or in the chat, never both`);
    }
  }
});

test('a log read between a taken-in message\'s record and its replay leaves the one that waits to run next', async () => {
  const c = await waiting(FIRST, [SECOND, THIRD]);
  c.child.say(INIT, NOTE);
  c.chat.sendNow(bubble(c.chat, SECOND).id);
  c.chat.live.forget(ownTurn() + takenIn(SECOND, 'u-second'));
  assert.deepEqual(users(c.chat).map((p) => p.text), [FIRST, THIRD]);
  c.child.say(replay(SECOND, 'u-second'), RESULT);
  await tick();
  assert.equal(c.chat.status.busy, true);
  assert.deepEqual(c.child.users(), [FIRST, SECOND], 'THIRD does not go ahead of FIRST');
  c.chat.live.forget('');
  assert.ok(bubble(c.chat, FIRST));
  assert.deepEqual(await c.die(), [FIRST, THIRD]);
});

test('a log read finds the record of a message that ran together with one taken as answered', () => {
  const l = sentLive([SECOND]);
  l.settleEarly();
  l.addUser(THIRD, true);
  l.sendEarly(l.pieces[0].id, 1);
  l.forget(record(`${SECOND}\n${THIRD}`, 'u-1'));
  assert.deepEqual(texts(l), []);
  assert.deepEqual(l.pendingEarly(), []);
});

// ---------- an ordinary message that a turn of Claude Code's own took in at a tool result (SA-534) ----------
// The log has it only as a queued command, whose `source_uuid` is its replay's uuid (docs/dev/claude-stream-json.md sections 1 and 1a).

const TOOL_CALL = { type: 'assistant', uuid: 'a-1', message: { id: 'm-1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 1' } }] } };
const TOOL_RESULT = { type: 'user', uuid: 't-1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '' }] } };
const shown = (c) => users(c.chat).map((p) => p.text);

/** FIRST, taken in at the tool result of a turn of Claude Code's own that still runs: replayed, and logged as `u-1`. */
async function takenInByOwnTurn() {
  const c = await waiting();
  c.child.say(INIT, NOTE, TOOL_CALL, TOOL_RESULT, replay(FIRST, 'u-1'));
  c.log = ownTurn() + takenIn(FIRST, 'u-1');
  return c;
}

test('a message a turn of Claude Code\'s own took in at a tool result leaves at the log read that has it', async () => {
  // While that turn runs, and after it ended, was stopped or failed.
  for (const end of [undefined, RESULT, STOPPED, FAILED]) {
    const c = await takenInByOwnTurn();
    if (end) {
      c.child.say(end);
      await tick();
      assert.equal(c.chat.status.busy, false, 'it has no turn of its own to wait for');
    }
    c.chat.live.forget(ownTurn());
    assert.deepEqual(shown(c), [FIRST], 'the log does not have it yet');
    c.chat.live.forget(c.log);
    assert.deepEqual(shown(c), []);
  }
});

test('a log read between a taken-in message\'s record and its replay leaves it to the next read', async () => {
  const c = await waiting();
  c.child.say(INIT, NOTE);
  const log = ownTurn() + takenIn(FIRST, 'u-1');
  c.chat.live.forget(log);
  assert.deepEqual(shown(c), [FIRST], 'only its replay tells that the record is its own');
  c.child.say(replay(FIRST, 'u-1'));
  c.chat.live.forget(log);
  assert.deepEqual(shown(c), []);
});

test('a queued command of the same text that belongs to another message drops no ordinary bubble', async () => {
  const c = await waiting();
  c.child.say(INIT, NOTE);
  const other = ownTurn() + takenIn(FIRST, 'u-other');
  c.chat.live.forget(other);
  assert.deepEqual(shown(c), [FIRST], 'before its replay');
  c.child.say(RESULT, INIT, replay(FIRST, 'u-1'));
  c.chat.live.forget(other);
  assert.deepEqual(shown(c), [FIRST], 'after its replay');
  assert.equal(users(c.chat)[0].uuid, 'u-1');
  c.chat.live.forget(other + record(FIRST, 'u-1'));
  assert.deepEqual(shown(c), []);
});

test('the same text sent the ordinary way and with Send now: each record of it drops one bubble', async () => {
  const c = await waiting(FIRST, [FIRST]);
  c.child.say(INIT, NOTE);
  c.chat.sendNow(users(c.chat)[1].id);
  c.child.say(replay(FIRST, 'u-1'));
  const log = ownTurn() + takenIn(FIRST, 'u-1');
  c.chat.live.forget(log);
  assert.deepEqual(shown(c), [FIRST]);
  c.child.say(replay(FIRST, 'u-2'));
  c.chat.live.forget(log + takenIn(FIRST, 'u-2'));
  assert.deepEqual(shown(c), []);
});

test('the same text sent again after one was taken in is not given back once its own turn has begun', async () => {
  // With a log read before it is sent again, and with none until its own record is there.
  for (const readBetween of [true, false]) {
    for (const how of ['the process dies', 'the chat is ended']) {
      const name = `${how}, ${readBetween ? 'a' : 'no'} read between`;
      const c = await takenInByOwnTurn();
      c.child.say(RESULT);
      await tick();
      if (readBetween) {
        c.chat.live.forget(c.log);
      }
      c.chat.send(FIRST);
      await tick();
      assert.deepEqual(c.child.users(), [FIRST, FIRST], name);
      c.child.say(INIT);
      c.log += record(FIRST, 'u-2');
      c.chat.live.forget(c.log);
      assert.deepEqual(shown(c), [], `${name}: the log shows both`);
      if (how === 'the process dies') {
        await c.die();
      } else {
        await c.chat.stopNow();
      }
      assert.deepEqual(c.unsent, [], name);
    }
  }
});

test('nothing is said of a replay\'s uuid that the log has as a queued command\'s source', () => {
  const l = new LiveChat();
  const notes = [];
  l.log = (x) => notes.push(x);
  l.addUser(FIRST, false);
  l.apply(replay(FIRST, 'u-1'));
  // The read comes before its record, and another message's record of the same text stands in for it.
  const other = record(FIRST, 'u-other');
  l.forget(other);
  assert.deepEqual(texts(l), []);
  l.apply(RESULT);
  l.forget(other + takenIn(FIRST, 'u-1'));
  assert.deepEqual(notes, []);
});

/** FIRST waits while a turn of Claude Code's own takes in a message from elsewhere: its replay, `u-r`, names FIRST's bubble. */
async function namedByAnother() {
  const c = await waiting();
  c.child.say(INIT, NOTE, TOOL_CALL, TOOL_RESULT, replay('Another text', 'u-r'));
  c.log = ownTurn() + takenIn('Another text', 'u-r');
  assert.equal(users(c.chat)[0].uuid, 'u-r');
  return c;
}

test('a waiting message named by another text\'s replay stays when the log has that text as a queued command', async () => {
  const c = await namedByAnother();
  c.chat.live.forget(c.log);
  assert.deepEqual(shown(c), [FIRST]);
  // The process dies before it runs: its text must still be somewhere.
  await c.die();
  c.chat.live.forget(c.log);
  assert.deepEqual([...shown(c), ...c.unsent], [FIRST]);
});

test('a message named by another text\'s replay leaves with its own record, and its uuid is then no guess', async () => {
  const c = await namedByAnother();
  c.chat.live.forget(c.log);
  c.child.say(RESULT, INIT);
  c.log += record(FIRST, 'u-1');
  const [p] = users(c.chat);
  assert.equal(p.guessed, true);
  c.chat.live.claimLogged(c.log);
  assert.equal(p.uuid, 'u-1');
  assert.equal(p.guessed, undefined);
  c.chat.live.forget(c.log);
  assert.deepEqual(shown(c), []);
  c.child.say(replay(FIRST, 'u-1'), RESULT);
  await tick();
  assert.equal(c.chat.status.busy, false);
});

test('a message named by another text\'s replay does not take the record of the same text sent again when the process dies', async () => {
  const c = await namedByAnother();
  // That turn took FIRST in as well.
  c.child.say(replay(FIRST, 'u-1'), RESULT);
  c.log += takenIn(FIRST, 'u-1');
  await tick();
  // All that was a minute ago, so the message sent now can't be the one taken in then.
  users(c.chat)[0].sentAt -= 60_000;
  c.log = c.log.replace(/"timestamp":"[^"]+"/g, `"timestamp":"${new Date(Date.now() - 55_000).toISOString()}"`);
  c.chat.send(FIRST);
  await tick();
  assert.deepEqual(c.child.users(), [FIRST, FIRST]);
  c.child.say(INIT);
  c.log += record(FIRST, 'u-2');
  assert.deepEqual(await c.die(), []);
});
