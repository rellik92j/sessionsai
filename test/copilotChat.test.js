// "Chat here" for GitHub Copilot CLI sessions: the command line, the JSON output handling, and one process per turn.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { cutInside, emitCut, halves } = require('./helpers/splitOutput');
const {
  COPILOT_EXECUTABLE,
  DEFAULT_COPILOT_MODE,
  CopilotChat,
  CopilotLive,
  HAND_BACK_WAIT_MS,
  KILL_WAIT_MS,
  STDIO_DRAIN_MS,
  copilotChatArgs,
  copilotModeArgs,
  copilotModelInputError,
  isCopilotMode,
  unsafeCopilotSessionId,
} = require('../out/copilotChat');
const { resolveExecutable } = require('../out/claudeChat');
const { GROUP_KILL_GRACE_MS } = require('../out/copilotProcess');
const { parseCopilotTranscript } = require('../out/copilotCliParser');
const { tookLivePlace } = require('../out/transcriptUpdate');
const { chatModes, chatStateMessage, renderLive, COPILOT_SPEAKER } = require('../out/chatView');

const fixture = (name) =>
  fs
    .readFileSync(path.join(__dirname, 'fixtures', 'copilot-stream', name), 'utf8')
    .split('\n')
    .filter((l) => l.trim());
const parsed = (name) =>
  fixture(name).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });

// ---------- the command line ----------

test('each turn resumes the session by id, in JSON with streaming; the message goes on stdin, not in the arguments', () => {
  const id = 'c0c0c0c0-0000-4000-8000-000000000001';
  assert.deepEqual(copilotChatArgs(id, 'read'), [`--resume=${id}`, '--output-format', 'json', '--stream', 'on']);
  assert.deepEqual(copilotChatArgs(id, 'edits').slice(-1), ['--allow-tool=write']);
  assert.deepEqual(copilotChatArgs(id, 'all').slice(-1), ['--allow-all-tools']);
  assert.deepEqual(copilotModeArgs('read'), []);
  assert.deepEqual(copilotModeArgs('ask'), [], 'Ask me grants nothing up front');
  assert.deepEqual(copilotModeArgs('assisted'), [], 'nor does Assisted');
  assert.ok(isCopilotMode('ask') && isCopilotMode('assisted') && isCopilotMode('read') && isCopilotMode('edits') && isCopilotMode('all'));
  assert.ok(!isCopilotMode('plan') && !isCopilotMode('auto') && !isCopilotMode(undefined));
  // The picker offers the five, Ask me first, and starts on it (SA-390).
  assert.deepEqual(chatModes('copilot-cli').map((m) => m.id), ['ask', 'assisted', 'read', 'edits', 'all']);
  assert.equal(DEFAULT_COPILOT_MODE, 'ask');
  assert.ok(chatModes('copilot-cli').every((m) => m.label && m.title && m.note));
  assert.deepEqual(chatModes().map((m) => m.id), ['ask', 'acceptEdits', 'plan', 'auto', 'deny']);
});

test('a typed model id (SA-355): the box takes what isCopilotModel takes, trimmed; empty cancels; anything else says why', () => {
  for (const ok of ['gpt-6.3', 'claude-sonnet-5.5', 'auto', '  gpt-6.3  ', 'A_b.c-9', '9x', 'x'.repeat(100)]) {
    assert.equal(copilotModelInputError(ok), undefined, ok);
  }
  assert.equal(copilotModelInputError(''), undefined, 'empty cancels');
  assert.equal(copilotModelInputError('   '), undefined, 'blank cancels');
  for (const bad of ['x&calc', 'a b', '"x"', '%x%', '-x', '.x', '_x', 'x^y', 'x|y', 'gpt/6']) {
    assert.match(copilotModelInputError(bad), /only have letters, digits/, bad);
  }
  assert.match(copilotModelInputError('x'.repeat(101)), /at most 100 characters/);
});

test('finding copilot: an executable without a shell, an npm .cmd shim through cmd.exe', () => {
  const files = new Set();
  const env = (platform, pathEnv) => ({ platform, pathEnv, home: 'C:\\Users\\u', isFile: (p) => files.has(p) });
  files.add(path.join('C:\\winget', 'copilot.exe'));
  assert.deepEqual(resolveExecutable('copilot', env('win32', 'C:\\npm;C:\\winget'), COPILOT_EXECUTABLE), { exe: path.join('C:\\winget', 'copilot.exe') });
  files.clear();
  files.add(path.join('C:\\npm', 'copilot.cmd'));
  assert.deepEqual(resolveExecutable('copilot', env('win32', 'C:\\npm'), COPILOT_EXECUTABLE), { exe: path.join('C:\\npm', 'copilot.cmd'), shell: true });
  files.add('D:\\tools\\copilot.cmd');
  assert.deepEqual(resolveExecutable('D:\\tools\\copilot.cmd', env('win32', ''), COPILOT_EXECUTABLE), { exe: 'D:\\tools\\copilot.cmd', shell: true });
  // A PowerShell shim cannot run through cmd.exe.
  files.add('D:\\tools\\copilot.ps1');
  assert.match(resolveExecutable('D:\\tools\\copilot.ps1', env('win32', ''), COPILOT_EXECUTABLE).error, /script shim.*claudeSessions\.copilotCommand/);
  assert.match(resolveExecutable('npx copilot', env('win32', ''), COPILOT_EXECUTABLE).error, /needs the GitHub Copilot CLI executable/);
  assert.match(resolveExecutable('copilot', env('win32', 'C:\\empty'), COPILOT_EXECUTABLE).error, /GitHub Copilot CLI was not found: no copilot\.exe on the PATH\./);
  files.add(path.join('/usr/local/bin', 'copilot'));
  assert.deepEqual(resolveExecutable('copilot', env('linux', '/usr/bin:/usr/local/bin'), COPILOT_EXECUTABLE), { exe: path.join('/usr/local/bin', 'copilot') });
});

// ---------- the JSON output ----------

test('a turn streams in: reasoning, a tool call as its input arrives, then the reply text delta by delta', () => {
  const live = new CopilotLive();
  live.addUser('Read notes.txt and tell me what it says.', false);
  const events = parsed('turn.jsonl');
  const at = (pred) => events.findIndex(pred);
  const upTo = (i) => events.slice(0, i + 1).forEach((e) => live.applyCopilot(e));

  // The user's message is taken: its piece gets the record's id, which the log gives it too.
  upTo(at((e) => e.type === 'user.message'));
  assert.equal(live.pieces[0].uuid, 'ev-0004');
  // Thinking shows while it streams; the tool call's input builds up.
  upTo(at((e) => e.id === 'ev-0010'));
  assert.ok(live.pieces.some((p) => p.kind === 'thinking' && p.streaming));
  const tool = live.pieces.find((p) => p.kind === 'tool');
  assert.equal(tool.name, 'view');
  assert.equal(tool.input, '{"path":"notes.txt"}');
  assert.equal(tool.status, 'running');
  // The finished message names the call and its hint; the result marks it done.
  upTo(at((e) => e.type === 'tool.execution_complete'));
  assert.equal(tool.hint, 'notes.txt');
  assert.equal(tool.uuid, 'ev-0012');
  assert.equal(tool.status, 'ok');
  assert.ok(live.pieces.every((p) => p.kind !== 'thinking' || !p.streaming));
  // The reply, part way.
  upTo(at((e) => e.id === 'ev-0020'));
  let text = live.pieces.find((p) => p.kind === 'text');
  assert.equal(text.text, 'It says: remember');
  assert.ok(text.streaming);
  const html = renderLive(live.pieces, true, [], COPILOT_SPEAKER);
  assert.match(html, /<strong>Copilot<\/strong>/);
  assert.match(html, /codicon-copilot/);
  assert.match(html, /It says: remember/);
  assert.doesNotMatch(html, /Claude/);
  // Finished, under the record's id; unknown records and the rest change nothing.
  upTo(events.length - 1);
  text = live.pieces.find((p) => p.kind === 'text');
  assert.equal(text.text, 'It says: remember the milk.');
  assert.equal(text.uuid, 'ev-0022');
  assert.ok(!text.streaming);
  assert.equal(live.pieces.filter((p) => p.kind === 'text').length, 1);
  assert.ok(!live.pieces.some((p) => p.kind === 'notice'));
});

test('pieces leave once the session log has their records (by id), and the rest at the next read after the turn', () => {
  const live = new CopilotLive();
  live.addUser('Read notes.txt and tell me what it says.', false);
  for (const e of parsed('turn.jsonl')) live.applyCopilot(e);
  live.endTurn();
  // The log holds the records under "id", as the stdout does.
  const log = fixture('turn.jsonl').filter((l) => /"id":"ev-00(04|12|13)"/.test(l)).join('\n');
  assert.ok(live.forget(log));
  // The reply is not in the log read yet; it was finished, so it stays until the log has it.
  assert.deepEqual(live.pieces.map((p) => p.kind), ['text']);
  assert.ok(live.forget(fixture('turn.jsonl').join('\n')));
  assert.deepEqual(live.pieces, []);
});

test("a turn's logged prompt and reply are told as the ones that were on screen live, in one log read or two (SA-422)", () => {
  const lines = fixture('turn.jsonl');
  const events = parsed('turn.jsonl');
  const whole = lines.join('\n');
  // What the tab does with a read of the log: which entries past the shown ones take a pending piece's place.
  const read = (live, log, shown) => {
    const before = live.pieces;
    live.forget(log);
    const entries = parseCopilotTranscript(log);
    return { roles: entries.map((e) => e.role), fromLive: tookLivePlace(entries, shown, before, live.pieces) };
  };
  const start = () => {
    const live = new CopilotLive();
    live.addUser('Read notes.txt and tell me what it says.', false);
    live.markSent();
    return live;
  };

  // The whole turn in one read.
  const live = start();
  events.forEach((e) => live.applyCopilot(e));
  live.endTurn();
  assert.deepEqual(read(live, whole, 0), { roles: ['user', 'assistant'], fromLive: [0, 1] });
  assert.deepEqual(live.pieces, []);

  // The prompt logged first, then the reply by the read after the turn.
  const split = start();
  const taken = events.findIndex((e) => e.type === 'user.message') + 1;
  events.slice(0, taken).forEach((e) => split.applyCopilot(e));
  const prompt = lines.slice(0, lines.findIndex((l) => l.includes('"type":"user.message"')) + 1).join('\n');
  assert.deepEqual(read(split, prompt, 0), { roles: ['user'], fromLive: [0] });
  events.slice(taken).forEach((e) => split.applyCopilot(e));
  split.endTurn();
  assert.deepEqual(read(split, whole, 1), { roles: ['user', 'assistant'], fromLive: [1] });

  // The same turn run in a terminal: the chat had nothing pending.
  assert.deepEqual(read(new CopilotLive(), whole, 0), { roles: ['user', 'assistant'], fromLive: [] });
});

test('a call declined for want of approval is marked declined and says which mode lets it run; other failures are failures', () => {
  const live = new CopilotLive();
  live.mode = 'read';
  live.addUser('Create made.txt, then run echo done.', false);
  for (const e of parsed('denied.jsonl')) live.applyCopilot(e);
  const tools = live.pieces.filter((p) => p.kind === 'tool');
  assert.deepEqual(tools.map((t) => [t.name, t.status]), [['apply_patch', 'denied'], ['powershell', 'denied']]);
  assert.equal(tools[0].hint, '*** Add File: made.txt');
  assert.equal(tools[1].hint, 'Print done');
  // One note for the turn, naming each declined tool, which stays past the log read until the next message.
  let notes = live.pieces.filter((p) => p.kind === 'notice');
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^Declined apply_patch and powershell: Copilot CLI cannot ask for approval here.*"Allow edits"/);
  assert.ok(notes[0].tone === 'info' && !notes[0].expire);
  const html = renderLive(live.pieces, false, [], COPILOT_SPEAKER);
  assert.match(html, /chat-tool denied/);
  assert.match(html, /I could not create the file/);
  live.endTurn();
  live.forget(fixture('denied.jsonl').join('\n'));
  assert.deepEqual(live.pieces.map((p) => p.kind), ['notice']);
  // The next message clears it; that turn's own denials get a new note, worded for its mode.
  live.addUser('Try again.', false);
  assert.ok(!live.pieces.some((p) => p.kind === 'notice'));
  live.mode = 'edits';
  live.markSent();
  live.applyCopilot({ type: 'tool.execution_start', data: { toolCallId: 'call_shell_2', toolName: 'powershell', arguments: { command: 'echo again' } }, id: 'y' });
  live.applyCopilot({ type: 'tool.execution_complete', data: { toolCallId: 'call_shell_2', success: false, error: { code: 'denied' } }, id: 'z' });
  notes = live.pieces.filter((p) => p.kind === 'notice');
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^Declined powershell: .*"Allow all tools" lets it run/);
});

test('a /clear turn (SA-129): sent as a message, it stays in the same session; the context rollover reads without trouble', () => {
  // Copilot CLI does not run /clear in this mode: the model got it as text and called its own new_context tool, which
  // clears the context window inside the same session (docs/dev/copilot-chat.md). The rollover's user.message has no
  // content and the session.context_cleared record is one the chat does not use.
  const live = new CopilotLive();
  live.addUser('/clear', false);
  live.markSent();
  for (const e of parsed('clear.jsonl')) live.applyCopilot(e);
  const user = live.pieces.filter((p) => p.kind === 'user');
  assert.equal(user.length, 1);
  assert.equal(user[0].uuid, 'ev-0103');
  const tools = live.pieces.filter((p) => p.kind === 'tool');
  assert.deepEqual(tools.map((t) => [t.name, t.status]), [['new_context', 'failed'], ['session_artifacts', 'ok'], ['new_context', 'ok']]);
  const text = live.pieces.filter((p) => p.kind === 'text');
  assert.deepEqual(text.map((t) => [t.text, t.uuid]), [['apple', 'ev-0124']]);
  assert.ok(!live.pieces.some((p) => p.kind === 'notice'));
  // The log holds the same records; once read, nothing is left over.
  live.endTurn();
  live.forget(fixture('clear.jsonl').join('\n'));
  assert.deepEqual(live.pieces, []);
});

test('a message queued behind a turn that rolls its context over stays queued until its own turn takes it (SA-134)', () => {
  // The rollover's user.message (empty content, a `source`) used to hand its id to the queued bubble: it lost its
  // "waits" pill and the next log read removed it while the message was still waiting.
  const live = new CopilotLive();
  live.addUser('/clear', false);
  live.markSent();
  const events = parsed('clear.jsonl');
  const rollover = events.findIndex((e) => e.type === 'user.message' && e.data.source);
  assert.ok(rollover > 0, 'the fixture has the rollover record');
  events.slice(0, rollover).forEach((e) => live.applyCopilot(e));
  live.addUser('next message', true);
  events.slice(rollover).forEach((e) => live.applyCopilot(e));
  const queued = live.pieces.find((p) => p.kind === 'user' && p.text === 'next message');
  assert.ok(queued.queued && !queued.uuid);
  assert.match(renderLive(live.pieces, true, [], COPILOT_SPEAKER), /next message/);
  // The log read after the turn takes the turn's records, the rollover's included, and leaves the waiting message.
  live.endTurn();
  live.forget(fixture('clear.jsonl').join('\n'));
  assert.deepEqual(live.pieces.map((p) => [p.kind, p.text, !!p.queued]), [['user', 'next message', true]]);
  // Its own turn: sent, then its own user.message, then the log has it.
  live.markSent();
  assert.ok(!queued.queued);
  live.applyCopilot({ type: 'user.message', data: { content: 'next message' }, id: 'ev-0200' });
  assert.equal(queued.uuid, 'ev-0200');
  live.forget(JSON.stringify({ type: 'user.message', data: { content: 'next message' }, id: 'ev-0200' }));
  assert.deepEqual(live.pieces, []);
});

test('a hidden skill injection never takes the running bubble, whatever order it comes in (SA-363)', () => {
  // From the 1.0.122 schema only: a user.message with `source: "skill-<name>"` carries the skill's text.
  const live = new CopilotLive();
  live.addUser('/plant-guide the back bed', false);
  live.markSent();
  const bubble = live.pieces.find((p) => p.kind === 'user');
  const injection = { type: 'user.message', data: { content: '<skill-context name="plant-guide">\nName each plant.\n</skill-context>', source: 'skill-plant-guide' }, id: 'ev-h1' };
  assert.equal(live.applyCopilot(injection), false);
  assert.equal(bubble.uuid, undefined);
  assert.equal(live.applyCopilot({ type: 'user.message', data: { content: '/plant-guide the back bed' }, id: 'ev-u1' }), true);
  assert.equal(bubble.uuid, 'ev-u1');
});

test("another agent's message never takes the running bubble: the transcript shows it as its own row (SA-386)", () => {
  // From the 1.0.122 schema only: a user.message with `source: "agent-<id>"` and no `agentId`.
  const live = new CopilotLive();
  live.addUser('Count the trees', false);
  live.markSent();
  const bubble = live.pieces.find((p) => p.kind === 'user');
  const relay = { type: 'user.message', data: { content: 'Scout here: row two is fenced off.', source: 'agent-c0000001' }, id: 'ev-a1' };
  assert.equal(live.applyCopilot(relay), false);
  assert.equal(bubble.uuid, undefined);
  assert.equal(live.applyCopilot({ type: 'user.message', data: { content: 'Count the trees' }, id: 'ev-u1' }), true);
  assert.equal(bubble.uuid, 'ev-u1');
});

test('unknown records, missing fields and garbage are skipped without throwing', () => {
  const live = new CopilotLive();
  for (const v of [null, 1, 'x', [], {}, { type: 'assistant.message' }, { type: 'assistant.message', data: { toolRequests: [null, 1, {}] } }, { type: 'tool.execution_complete', data: {} }, { type: 'x.y', data: { a: 1 } }]) {
    assert.equal(live.applyCopilot(v), false);
  }
  assert.deepEqual(live.pieces, []);
});

// ---------- one process per turn, against a fake child process ----------

function fakeSpawner() {
  const spawns = [];
  const spawn = (exe, args, cwd, shell) => {
    const child = new EventEmitter();
    child.stdinText = '';
    child.stdinEnded = false;
    child.killed = false;
    child.pid = 4000 + spawns.length;
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => (child.stdinText += s),
      end: () => (child.stdinEnded = true),
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.end(null, 'SIGTERM'));
    };
    child.say = (...lines) => {
      const text = lines.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
      halves(text).forEach((chunk) => child.stdout.emit('data', chunk));
    };
    // As Node reports a process that is done: its exit, then 'close' once its pipes have closed.
    child.end = (code, signal) => {
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    };
    child.exit = (code = 0) => child.end(code, null);
    spawns.push({ exe, args, cwd, shell, child });
    return child;
  };
  return { spawns, spawn };
}

function makeChat(overrides = {}) {
  const { spawns, spawn } = fakeSpawner();
  const unsent = [];
  const logs = [];
  const chat = new CopilotChat({
    sessionId: 'c0c0c0c0-0000-4000-8000-000000000001',
    mode: 'read',
    launch: () => ({ exe: 'C:\\bin\\copilot.exe', cwd: 'C:\\work\\demo' }),
    spawn,
    onChange: () => undefined,
    onUnsent: (t) => unsent.push(...t),
    log: (l) => logs.push(l),
    ...overrides,
  });
  return { chat, spawns, unsent, logs };
}

const tick = () => new Promise((r) => setImmediate(r));
const userRecord = (id) => ({ type: 'user.message', data: { content: 'x' }, id });

test('a message is one process: the text goes on stdin intact, quotes, newlines, %, $ and backticks included', async () => {
  const { chat, spawns } = makeChat();
  const text = 'He said "hi" & \'yo\'\nline 2: %PATH% $HOME `tick` ^caret | pipe';
  chat.send(text);
  assert.equal(spawns.length, 1);
  const { exe, args, cwd, shell, child } = spawns[0];
  assert.equal(exe, 'C:\\bin\\copilot.exe');
  assert.equal(cwd, 'C:\\work\\demo');
  assert.equal(shell, false);
  assert.ok(!args.includes(text) && !args.some((a) => a.includes('PATH')), 'the message is not on the command line');
  assert.equal(child.stdinText, text);
  assert.ok(child.stdinEnded, 'stdin closes after the message, so copilot takes it as the prompt');
  assert.ok(chat.status.busy && chat.status.running && chat.replying && chat.active);
  assert.equal(chat.pid, 4000);
  child.say(userRecord('u-1'), { type: 'assistant.message_delta', data: { messageId: 'm', deltaContent: 'Hello' }, id: 'd' });
  assert.equal(chat.live.pieces.find((p) => p.kind === 'text').text, 'Hello');
  child.exit(0);
  assert.ok(!chat.status.busy && !chat.status.running && !chat.active, 'between turns no process holds the session');
  assert.ok(chat.status.lastTurn && !chat.status.lastTurn.error && !chat.status.lastTurn.interrupted);
  assert.equal(chatStateMessage(chat.status, chat.mode).running, false);
});

test('consecutive messages continue the same session, one turn at a time; a mode change applies from the next turn', async () => {
  const { chat, spawns } = makeChat();
  chat.send('first');
  chat.send('second');
  assert.equal(spawns.length, 1, 'the second waits for the first turn');
  assert.equal(chat.status.queued, 1);
  assert.ok(chat.live.pieces.find((p) => p.kind === 'user' && p.text === 'second').queued);
  chat.setMode('all');
  assert.equal(chat.mode, 'all');
  chat.setMode('plan');
  assert.equal(chat.mode, 'all', 'a Claude Code mode is not a Copilot one');
  spawns[0].child.say(userRecord('u-1'));
  spawns[0].child.exit(0);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].child.stdinText, 'second');
  assert.deepEqual(spawns.map((s) => s.args[0]), ['--resume=c0c0c0c0-0000-4000-8000-000000000001', '--resume=c0c0c0c0-0000-4000-8000-000000000001']);
  assert.ok(!spawns[0].args.includes('--allow-all-tools'));
  assert.ok(spawns[1].args.includes('--allow-all-tools'));
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'user' && p.queued));
});

test('one queued message is taken out while the turn runs on; the next turn is the one after it (SA-117)', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('running');
  chat.send('drop me');
  chat.send('keep me');
  const id = (text) => chat.live.pieces.find((p) => p.kind === 'user' && p.text === text).id;
  assert.deepEqual(chat.takeQueued(id('drop me')), { text: 'drop me' });
  assert.equal(chat.takeQueued(id('running')), undefined, 'the running one is not queued');
  assert.equal(chat.status.queued, 1);
  assert.ok(!spawns[0].child.killed, 'the running turn is not stopped');
  assert.ok(chat.status.busy);
  assert.deepEqual(unsent, []);
  assert.deepEqual(chat.live.pieces.filter((p) => p.kind === 'user').map((p) => p.text), ['running', 'keep me']);
  spawns[0].child.say(userRecord('u-1'));
  spawns[0].child.exit(0);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].child.stdinText, 'keep me');
  assert.equal(chat.takeQueued(id('keep me')), undefined, 'sent since');
});

test('after a context rollover, Edit and Remove on the queued messages still take the right one (SA-134)', async () => {
  const { chat, spawns, logs } = makeChat();
  chat.send('/clear');
  chat.send('one');
  chat.send('two');
  chat.send('three');
  spawns[0].child.say(...fixture('clear.jsonl'));
  const id = (text) => chat.live.pieces.find((p) => p.kind === 'user' && p.text === text).id;
  assert.deepEqual(chat.live.pieces.filter((p) => p.kind === 'user' && p.queued).map((p) => p.text), ['one', 'two', 'three']);
  assert.deepEqual(chat.takeQueued(id('two')), { text: 'two' });
  assert.deepEqual(chat.takeQueued(id('one')), { text: 'one' });
  assert.equal(chat.status.queued, 1);
  assert.ok(!logs.some((l) => /took nothing/.test(l)));
  spawns[0].child.exit(0);
  assert.equal(spawns[1].child.stdinText, 'three');
});

test('when the queued bubbles and the queue disagree, Edit/Remove takes nothing and says so in the log (SA-134)', async () => {
  const { chat, logs } = makeChat();
  chat.send('running');
  chat.send('one');
  chat.send('two');
  const one = chat.live.pieces.find((p) => p.kind === 'user' && p.text === 'one');
  one.queued = undefined; // as the rollover record used to leave it
  assert.equal(chat.takeQueued(chat.live.pieces.find((p) => p.text === 'two').id), undefined);
  assert.equal(chat.status.queued, 2);
  assert.ok(logs.some((l) => /^Edit\/Remove on a queued message took nothing: 1 queued in the tab, 2 in the queue\.$/.test(l)), logs.join('\n'));
});

test('Stop kills the running turn, marks it stopped, and gives back what was waiting', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('long one');
  chat.send('later');
  spawns[0].child.say(userRecord('u-1'), { type: 'assistant.tool_call_delta', data: { toolCallId: 'c1', toolName: 'view', inputDelta: '{' }, id: 't' });
  chat.interrupt();
  assert.ok(spawns[0].child.killed);
  assert.deepEqual(unsent, ['later']);
  await tick();
  assert.equal(spawns.length, 1, 'nothing more starts');
  assert.ok(!chat.status.busy);
  assert.ok(chat.status.lastTurn.interrupted && !chat.status.lastTurn.error);
  assert.equal(chatStateMessage(chat.status, chat.mode).last, 'Last turn stopped');
  assert.equal(chat.live.pieces.find((p) => p.kind === 'tool').status, 'failed', 'a call cut off is no longer shown running');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'), 'a stop is no error');
});

test('Stop before copilot took the message puts it back in the box, ahead of what was waiting, and starts no turn', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('not read yet');
  chat.send('waiting');
  chat.interrupt();
  assert.deepEqual(unsent, ['waiting'], 'what was waiting goes back at once');
  await tick();
  // The box prepends each restore, so the message that was running ends up first, as it was typed.
  assert.deepEqual(unsent, ['waiting', 'not read yet']);
  assert.equal(spawns.length, 1, 'no new turn starts');
  assert.ok(!chat.status.busy && !chat.active);
  assert.ok(chat.status.lastTurn.interrupted && !chat.status.lastTurn.error);
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'user'), 'no bubble for a message that was never sent');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'), 'a stop is no error');

  // A message sent after Stop, while the kill is pending, still runs; only the unread one comes back.
  const b = makeChat();
  b.chat.send('unread');
  b.chat.interrupt();
  b.chat.send('after stop');
  await tick();
  assert.deepEqual(b.unsent, ['unread']);
  assert.equal(b.spawns.length, 2);
  assert.equal(b.spawns[1].child.stdinText, 'after stop');
  assert.deepEqual(b.chat.live.pieces.filter((p) => p.kind === 'user').map((p) => p.text), ['after stop']);

  // Once copilot has taken it, Stop keeps it: the session has it.
  const c = makeChat();
  c.chat.send('taken');
  c.spawns[0].child.say(userRecord('u-1'));
  c.chat.interrupt();
  await tick();
  assert.deepEqual(c.unsent, []);
});

test('a turn that fails before the session took the message gives it back, with what copilot printed', () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('hello');
  chat.send('again');
  spawns[0].child.say("Error: No session, task, or name matched 'c0c0c0c0'.");
  spawns[0].child.exit(1);
  assert.deepEqual(unsent, ['hello', 'again']);
  assert.equal(spawns.length, 1);
  const note = chat.live.pieces.find((p) => p.kind === 'notice');
  assert.match(note.text, /GitHub Copilot CLI exited with code 1\. Error: No session/);
  assert.ok(chat.status.lastTurn.error);
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'user'));
});

test('a turn that fails after the session took the message keeps it, and the next message still goes', () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('hello');
  chat.send('again');
  spawns[0].child.say(userRecord('u-1'));
  spawns[0].child.stderr.emit('data', 'rate limited\n');
  spawns[0].child.exit(2);
  assert.deepEqual(unsent, []);
  assert.match(chat.live.pieces.find((p) => p.kind === 'notice').text, /code 2\. rate limited/);
  assert.equal(spawns.length, 2);
});

test('a copilot that cannot start gives every message back', () => {
  const { chat, spawns, unsent } = makeChat({ launch: () => ({ error: 'GitHub Copilot CLI was not found.' }) });
  chat.send('hello');
  assert.equal(spawns.length, 0);
  assert.deepEqual(unsent, ['hello']);
  assert.match(chat.live.pieces.find((p) => p.kind === 'notice').text, /not found/);
  const thrown = makeChat({
    spawn: () => {
      throw new Error('spawn EINVAL');
    },
  });
  thrown.chat.send('hi');
  assert.deepEqual(thrown.unsent, ['hi']);
  assert.match(thrown.chat.live.pieces.find((p) => p.kind === 'notice').text, /Could not start GitHub Copilot CLI: spawn EINVAL/);
});

test('a session id a shell could act on is refused: nothing starts, the message goes back, and the tab says why', () => {
  for (const id of ['c0c0c0c0-0000-4000-8000-000000000001', 'abc_DEF.9-x', '1.0']) {
    assert.equal(unsafeCopilotSessionId(id), undefined, `${id} is accepted`);
  }
  for (const id of ['a&calc', 'a|more', 'a"b', 'a b', '%PATH%', 'a^b', 'a<b', 'a>b', 'a;b', 'a$(b)', 'a`b`', "a'b", 'a\nb', '', 'é']) {
    assert.match(unsafeCopilotSessionId(id), /characters a shell could run as a command/, `${JSON.stringify(id)} is refused`);
  }
  let launched = 0;
  const { chat, spawns, unsent } = makeChat({
    sessionId: 'e2e&calc',
    launch: () => {
      launched++;
      return { exe: 'C:\\npm\\copilot.cmd', shell: true };
    },
  });
  chat.send('hello');
  assert.equal(spawns.length, 0, 'no process starts');
  assert.equal(launched, 0, 'it is refused before copilot is even looked for');
  assert.deepEqual(unsent, ['hello']);
  const note = chat.live.pieces.find((p) => p.kind === 'notice');
  assert.equal(note.tone, 'error');
  assert.match(note.text, /^This GitHub Copilot CLI session's id, "e2e&calc", has characters a shell could run as a command/);
  assert.ok(!chat.status.busy && !chat.active);
});

test('a session id that starts with a dash is refused, in Chat here too (SA-587)', () => {
  const refused = /^This GitHub Copilot CLI session's id, "-.*", starts with "-", which Copilot CLI would read as an option, so it is not put on a command line and Copilot CLI is not started\. An id cannot start with "-"\. .* session-state folder/;
  for (const id of ['-', '-p', '--version', '--sa587-as-id', '-c0c0c0c0-0000-4000-8000-000000000001']) {
    assert.match(unsafeCopilotSessionId(id), refused, `${id} is refused`);
  }
  assert.match(unsafeCopilotSessionId('--x&calc'), /has characters a shell could run as a command/);
  const { chat, spawns, unsent } = makeChat({ sessionId: '--sa587-as-id' });
  chat.send('hello');
  assert.equal(spawns.length, 0, 'no process starts');
  assert.deepEqual(unsent, ['hello']);
  assert.match(chat.live.pieces.find((p) => p.kind === 'notice').text, refused);
  assert.ok(!chat.status.busy && !chat.active);
});

// ---------- a new session (SA-336) ----------

const NEW_ID = 'c0c0c0c0-0000-4000-8000-0000000000a1';

test('a new session (SA-336): no --resume on the first turn; the session it started is resumed from then on', () => {
  assert.deepEqual(copilotChatArgs(undefined, 'read'), ['--output-format', 'json', '--stream', 'on']);
  assert.deepEqual(copilotChatArgs(undefined, 'edits', 'auto'), ['--output-format', 'json', '--stream', 'on', '--allow-tool=write', '--model=auto']);
  const named = [];
  const { chat, spawns, unsent } = makeChat({ sessionId: undefined, mode: 'all', model: 'gpt-example-1', onSessionId: (id) => named.push(id) });
  chat.send('Reply with only the word apple.');
  chat.send('And again.');
  assert.equal(spawns.length, 1);
  // The permission mode and model picked before the first message apply to it.
  assert.deepEqual(spawns[0].args, ['--output-format', 'json', '--stream', 'on', '--allow-all-tools', '--model=gpt-example-1']);
  const lines = fixture('new-session.jsonl');
  // session.start names the session before the message is taken: nothing is bound yet.
  spawns[0].child.say(lines[0]);
  assert.deepEqual(named, []);
  spawns[0].child.say(...lines.slice(1));
  assert.deepEqual(named, [NEW_ID], 'bound once, when the session took the message; the result line does not bind it again');
  assert.equal(chat.live.pieces.find((p) => p.kind === 'text').text, 'apple');
  spawns[0].child.exit(0);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].args[0], `--resume=${NEW_ID}`);
  assert.equal(spawns[1].child.stdinText, 'And again.');
  spawns[1].child.say(userRecord('u-2'), { type: 'result', sessionId: NEW_ID, exitCode: 0 });
  spawns[1].child.exit(0);
  assert.deepEqual(named, [NEW_ID]);
  assert.deepEqual(unsent, []);
});

test('a new session with no session.start on stdout takes its id from the result line', () => {
  const named = [];
  const { chat, spawns } = makeChat({ sessionId: undefined, onSessionId: (id) => named.push(id) });
  chat.send('hi');
  spawns[0].child.say(userRecord('u-1'), { type: 'assistant.message', data: { messageId: 'm', content: 'hello' }, id: 'a-1' });
  assert.deepEqual(named, []);
  spawns[0].child.say({ type: 'result', sessionId: NEW_ID, exitCode: 0 });
  assert.deepEqual(named, [NEW_ID]);
  spawns[0].child.exit(0);
  chat.send('again');
  assert.equal(spawns[1].args[0], `--resume=${NEW_ID}`);
});

test('a new session whose first turn is refused before the message is taken binds nothing; the next message starts afresh', () => {
  const named = [];
  const { chat, spawns, unsent } = makeChat({ sessionId: undefined, model: 'gpt-example-9', onSessionId: (id) => named.push(id) });
  chat.send('hello');
  spawns[0].child.say(
    { type: 'session.start', data: { sessionId: NEW_ID, selectedModel: 'gpt-example-9' }, id: 's-1' },
    { type: 'session.error', data: { errorType: 'query', message: 'Execution failed: Model "gpt-example-9" is not available.' }, id: 's-2' },
    { type: 'result', sessionId: NEW_ID, exitCode: 1 },
  );
  spawns[0].child.exit(1);
  assert.deepEqual(named, []);
  assert.deepEqual(unsent, ['hello']);
  assert.equal(chat.model, undefined, 'back on Default');
  chat.send('hello');
  assert.ok(!spawns[1].args.some((a) => a.startsWith('--resume')), 'the empty session the refused turn left is not resumed');
  // Stop before the message was taken: nothing bound either.
  const stopped = makeChat({ sessionId: undefined, onSessionId: (id) => named.push(id) });
  stopped.chat.send('x');
  stopped.spawns[0].child.say({ type: 'session.start', data: { sessionId: NEW_ID }, id: 's-1' });
  stopped.chat.interrupt();
  stopped.spawns[0].child.end(null, 'SIGTERM');
  stopped.chat.send('y');
  assert.ok(!stopped.spawns[1].args.some((a) => a.startsWith('--resume')));
  assert.deepEqual(named, []);
});

test('a new session id from stdout that a shell could act on is not taken, and the tab says why', () => {
  const named = [];
  const { chat, spawns } = makeChat({ sessionId: undefined, onSessionId: (id) => named.push(id) });
  chat.send('hi');
  spawns[0].child.say({ type: 'session.start', data: { sessionId: 'x&calc' }, id: 's-1' }, userRecord('u-1'), { type: 'result', sessionId: 'x&calc', exitCode: 0 });
  spawns[0].child.exit(0);
  assert.deepEqual(named, []);
  const notes = chat.live.pieces.filter((p) => p.kind === 'notice');
  assert.equal(notes.length, 1, 'said once, not again for the result line');
  assert.match(notes[0].text, /"x&calc", has characters a shell could run as a command/);
  chat.send('again');
  assert.ok(!spawns[1].args.some((a) => a.startsWith('--resume')));
});

test('a new session with no copilot to start says so in the tab and gives the message back', () => {
  const { chat, spawns, unsent } = makeChat({ sessionId: undefined, launch: () => ({ error: 'GitHub Copilot CLI was not found: no copilot.exe on the PATH.' }) });
  chat.send('hello');
  assert.equal(spawns.length, 0);
  assert.deepEqual(unsent, ['hello']);
  assert.match(chat.live.pieces.find((p) => p.kind === 'notice').text, /GitHub Copilot CLI was not found/);
});

test('ending the chat lets the running turn finish and starts no more; stopNow and dispose kill it', async () => {
  const { chat, spawns, unsent } = makeChat();
  chat.send('one');
  chat.send('two');
  const ended = chat.end();
  assert.deepEqual(unsent, ['two']);
  assert.ok(chat.status.finishing);
  assert.ok(!spawns[0].child.killed);
  let done = false;
  void ended.then(() => (done = true));
  await tick();
  assert.ok(!done, 'waits for the turn');
  spawns[0].child.exit(0);
  await ended;
  assert.equal(spawns.length, 1);
  chat.send('ignored after the end');
  assert.equal(spawns.length, 1);

  const b = makeChat();
  b.chat.send('one');
  await b.chat.stopNow();
  assert.ok(b.spawns[0].child.killed);

  // The grace runs on a fake clock, so a slow machine cannot use it up between two checks.
  const grace = 1000;
  const clock = fakeClock();
  const c = makeChat({ clock });
  c.chat.send('one');
  const closing = c.chat.dispose(grace);
  await tick();
  clock.advance(grace - 1);
  await tick();
  assert.ok(!c.spawns[0].child.killed, 'a grace period first');
  clock.advance(1);
  assert.ok(c.spawns[0].child.killed, 'killed once the grace has passed');
  await closing;
  // Nothing running: resolves at once.
  await makeChat().chat.end();
});

/** setTimeout and clearTimeout on a clock that only moves when the test says so. */
function fakeClock() {
  let now = 0;
  let timers = [];
  return {
    setTimeout: (f, ms) => {
      const t = { at: now + ms, f };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => (timers = timers.filter((x) => x !== t)),
    /** Moves the clock on, running each timer that falls due, in order. */
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) {
          break;
        }
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.f();
      }
      now = until;
    },
    get pending() {
      return timers.length;
    },
  };
}

/** A chat on a fake clock whose first turn's kill is never followed by an exit until the test emits one. */
function makeSlowStopChat(overrides = {}) {
  const clock = fakeClock();
  const made = makeChat({ clock, ...overrides });
  const killHangs = () => {
    const child = made.spawns.at(-1).child;
    child.kill = () => (child.killed = true);
  };
  return { ...made, clock, killHangs };
}

test('a kill whose exit never comes does not hold up the end', async () => {
  const { chat, spawns, clock, killHangs } = makeSlowStopChat();
  chat.send('one');
  killHangs();
  const done = chat.stopNow();
  assert.ok(spawns[0].child.killed);
  clock.advance(KILL_WAIT_MS);
  await done;
  assert.ok(!chat.status.running);
});

test('a stopped turn whose exit is not heard gives its message back only once its process can no longer take it', async () => {
  // The hand-back waits past the SIGKILL macOS and Linux send GROUP_KILL_GRACE_MS after the SIGTERM.
  assert.ok(HAND_BACK_WAIT_MS > GROUP_KILL_GRACE_MS);

  const { chat, spawns, unsent, clock, killHangs } = makeSlowStopChat();
  chat.send('not read yet');
  killHangs();
  chat.interrupt();
  clock.advance(KILL_WAIT_MS);
  assert.ok(!chat.status.busy && !chat.status.running, 'the turn ends: nothing waits on it any more');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'user'), 'its bubble goes');
  assert.deepEqual(unsent, [], 'but the message is not back in the box while copilot could still take it');
  clock.advance(GROUP_KILL_GRACE_MS - 1);
  assert.deepEqual(unsent, [], 'not even just before the SIGKILL grace has run out');
  clock.advance(1);
  assert.deepEqual(unsent, ['not read yet'], 'it can no longer be taken, so it goes back');
  assert.equal(clock.pending, 0);
  spawns[0].child.exit(0);
  assert.deepEqual(unsent, ['not read yet'], 'a late exit does not give it back twice');

  // Its real exit, heard late, gives it back at once.
  const b = makeSlowStopChat();
  b.chat.send('unread');
  b.killHangs();
  b.chat.interrupt();
  b.clock.advance(KILL_WAIT_MS);
  assert.deepEqual(b.unsent, []);
  b.spawns[0].child.end(null, 'SIGKILL');
  assert.deepEqual(b.unsent, ['unread']);
  assert.equal(b.clock.pending, 0, 'nothing left waiting');

  // A copilot slow to stop that takes the message after all keeps it: it is sent, so it is not in the box too.
  const c = makeSlowStopChat();
  c.chat.send('taken late');
  c.killHangs();
  c.chat.interrupt();
  c.clock.advance(KILL_WAIT_MS);
  c.spawns[0].child.say(userRecord('u-late'));
  c.clock.advance(HAND_BACK_WAIT_MS);
  c.spawns[0].child.exit(0);
  assert.deepEqual(c.unsent, []);
});

test('output and exit from a stopped turn are ignored once the next turn runs', async () => {
  const { chat, spawns, unsent, clock, killHangs } = makeSlowStopChat();
  chat.send('first');
  killHangs();
  chat.interrupt();
  chat.send('second');
  clock.advance(KILL_WAIT_MS);
  assert.equal(spawns.length, 2, 'the next turn starts once the stopped one is given up on');
  const [old, current] = [spawns[0].child, spawns[1].child];

  // The stopped process prints late: its user.message is its own, not the running turn's, and nothing of it shows.
  old.say(userRecord('u-old'), { type: 'assistant.message_delta', data: { messageId: 'm-old', deltaContent: 'late' }, id: 'd-old' });
  old.stderr.emit('data', 'late stderr\n');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'text'), 'no text from the stopped turn');
  old.exit(1);
  assert.ok(chat.status.busy && chat.status.running, 'its exit does not end the running turn');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'), 'nor report an error');

  // So Stop on the running turn, which copilot has not taken, still gives its message back.
  chat.interrupt();
  await tick();
  assert.ok(current.killed);
  assert.deepEqual(unsent, ['second']);
  assert.ok(!chat.status.busy && !chat.status.running);
});

test('a user.message line the give-up cuts in two still counts: the stopped turn keeps its message', async () => {
  const line = JSON.stringify(userRecord('u-split')) + '\n';
  const cut = Math.floor(line.length / 2);

  const { chat, spawns, unsent, clock, killHangs } = makeSlowStopChat();
  chat.send('half printed');
  killHangs();
  chat.interrupt();
  spawns[0].child.stdout.emit('data', Buffer.from(line.slice(0, cut)));
  clock.advance(KILL_WAIT_MS);
  assert.ok(!chat.status.busy && !chat.status.running, 'given up on with half the line printed');
  spawns[0].child.stdout.emit('data', Buffer.from(line.slice(cut)));
  clock.advance(HAND_BACK_WAIT_MS);
  spawns[0].child.exit(0);
  assert.deepEqual(unsent, [], 'copilot took it, so it is not in the box');
  assert.equal(clock.pending, 0);

  // The rest of the line, with no line end, then the exit: it still counts.
  const b = makeSlowStopChat();
  b.chat.send('half printed');
  b.killHangs();
  b.chat.interrupt();
  b.spawns[0].child.stdout.emit('data', Buffer.from(line.slice(0, cut)));
  b.clock.advance(KILL_WAIT_MS);
  b.spawns[0].child.stdout.emit('data', Buffer.from(line.slice(cut).trimEnd()));
  b.spawns[0].child.exit(0);
  assert.deepEqual(b.unsent, []);

  // Half a line of anything else does not: the message goes back once the process can no longer take it.
  const c = makeSlowStopChat();
  c.chat.send('not taken');
  c.killHangs();
  c.chat.interrupt();
  const other = JSON.stringify({ type: 'session.info', data: {}, id: 'i' }) + '\n';
  c.spawns[0].child.stdout.emit('data', Buffer.from(other.slice(0, 10)));
  c.clock.advance(KILL_WAIT_MS);
  c.spawns[0].child.stdout.emit('data', Buffer.from(other.slice(10)));
  c.clock.advance(HAND_BACK_WAIT_MS);
  assert.deepEqual(c.unsent, ['not taken']);
});

test('a new session whose stopped first turn takes the message late still binds the tab; the next turn resumes it (SA-336)', async () => {
  const start = { type: 'session.start', data: { sessionId: NEW_ID }, id: 's-1' };
  const slowNew = () => {
    const named = [];
    const made = makeSlowStopChat({ sessionId: undefined, onSessionId: (id) => named.push(id) });
    return { ...made, named };
  };

  // Stop on the first turn, the kill's exit unheard past KILL_WAIT_MS, then session.start and user.message arrive.
  const { chat, spawns, unsent, clock, killHangs, named } = slowNew();
  chat.send('first');
  killHangs();
  chat.interrupt();
  clock.advance(KILL_WAIT_MS);
  assert.ok(!chat.status.busy && !chat.status.running, 'given up on');
  spawns[0].child.say(start, userRecord('u-late'));
  assert.deepEqual(named, [NEW_ID], 'the tab binds to the session the stopped turn started');
  clock.advance(HAND_BACK_WAIT_MS);
  spawns[0].child.exit(0);
  assert.deepEqual(unsent, [], 'the session has the message');
  assert.equal(clock.pending, 0);
  chat.send('second');
  assert.equal(spawns[1].args[0], `--resume=${NEW_ID}`, 'no second session');
  assert.deepEqual(named, [NEW_ID]);

  // session.start printed before the give-up, user.message after it: the same.
  const b = slowNew();
  b.chat.send('first');
  b.killHangs();
  b.spawns[0].child.say(start);
  b.chat.interrupt();
  b.clock.advance(KILL_WAIT_MS);
  b.spawns[0].child.say(userRecord('u-late'));
  assert.deepEqual(b.named, [NEW_ID]);
  b.chat.send('second');
  assert.equal(b.spawns[1].args[0], `--resume=${NEW_ID}`);

  // No session.start: the result line at its exit, printed with no line end, names the session.
  const c = slowNew();
  c.chat.send('first');
  c.killHangs();
  c.chat.interrupt();
  c.clock.advance(KILL_WAIT_MS);
  c.spawns[0].child.say(userRecord('u-late'));
  assert.deepEqual(c.named, [], 'not named yet');
  c.spawns[0].child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', sessionId: NEW_ID, exitCode: 0 })));
  c.spawns[0].child.exit(0);
  assert.deepEqual(c.named, [NEW_ID]);
  assert.deepEqual(c.unsent, []);
  c.chat.send('second');
  assert.equal(c.spawns[1].args[0], `--resume=${NEW_ID}`);

  // A later turn started meanwhile (with no --resume, so a session of its own): too late, the stopped one binds nothing.
  const d = slowNew();
  d.chat.send('first');
  d.killHangs();
  d.chat.interrupt();
  d.chat.send('second');
  d.clock.advance(KILL_WAIT_MS);
  assert.equal(d.spawns.length, 2);
  assert.ok(!d.spawns[1].args.some((a) => a.startsWith('--resume')));
  d.spawns[0].child.say(start, userRecord('u-late'));
  assert.deepEqual(d.named, [], 'the stopped turn does not take the tab');
  d.spawns[1].child.say({ type: 'session.start', data: { sessionId: 'c0c0c0c0-0000-4000-8000-0000000000b2' }, id: 's-2' }, userRecord('u-2'));
  assert.deepEqual(d.named, ['c0c0c0c0-0000-4000-8000-0000000000b2'], 'the running turn binds its own');

  // An id a shell could act on is not taken late either.
  const e = slowNew();
  e.chat.send('first');
  e.killHangs();
  e.chat.interrupt();
  e.clock.advance(KILL_WAIT_MS);
  e.spawns[0].child.say({ type: 'session.start', data: { sessionId: 'x&calc' }, id: 's-1' }, userRecord('u-late'));
  assert.deepEqual(e.named, []);
  e.chat.send('second');
  assert.ok(!e.spawns[1].args.some((a) => a.startsWith('--resume')));
});

test('a new session whose stopped first turn took the message in time but named it only on the result line still binds the tab (SA-336)', async () => {
  const result = { type: 'result', sessionId: NEW_ID, exitCode: 0 };
  const slowNew = () => {
    const named = [];
    const made = makeSlowStopChat({ sessionId: undefined, onSessionId: (id) => named.push(id) });
    return { ...made, named };
  };

  // user.message before Stop, no session.start; the kill's exit unheard past KILL_WAIT_MS, then the result line.
  const { chat, spawns, unsent, clock, killHangs, named } = slowNew();
  chat.send('first');
  killHangs();
  spawns[0].child.say(userRecord('u-1'));
  chat.interrupt();
  clock.advance(KILL_WAIT_MS);
  assert.ok(!chat.status.busy && !chat.status.running, 'given up on');
  assert.deepEqual(named, [], 'not named yet');
  spawns[0].child.say(result);
  assert.deepEqual(named, [NEW_ID], 'the result line binds the tab');
  clock.advance(HAND_BACK_WAIT_MS);
  spawns[0].child.exit(0);
  assert.deepEqual(unsent, [], 'the session has the message');
  assert.equal(clock.pending, 0);
  chat.send('second');
  assert.equal(spawns[1].args[0], `--resume=${NEW_ID}`, 'no second session');
  assert.deepEqual(named, [NEW_ID]);

  // The result line printed with no line end, read at the exit: the same.
  const b = slowNew();
  b.chat.send('first');
  b.killHangs();
  b.spawns[0].child.say(userRecord('u-1'));
  b.chat.interrupt();
  b.clock.advance(KILL_WAIT_MS);
  b.spawns[0].child.stdout.emit('data', Buffer.from(JSON.stringify(result)));
  assert.deepEqual(b.named, []);
  b.spawns[0].child.exit(0);
  assert.deepEqual(b.named, [NEW_ID]);
  b.chat.send('second');
  assert.equal(b.spawns[1].args[0], `--resume=${NEW_ID}`);

  // A later turn started meanwhile: the stopped one binds nothing.
  const c = slowNew();
  c.chat.send('first');
  c.killHangs();
  c.spawns[0].child.say(userRecord('u-1'));
  c.chat.interrupt();
  c.chat.send('second');
  c.clock.advance(KILL_WAIT_MS);
  assert.equal(c.spawns.length, 2);
  c.spawns[0].child.say(result);
  assert.deepEqual(c.named, [], 'the stopped turn does not take the tab');

  // An unsafe id on the result line is not taken.
  const d = slowNew();
  d.chat.send('first');
  d.killHangs();
  d.spawns[0].child.say(userRecord('u-1'));
  d.chat.interrupt();
  d.clock.advance(KILL_WAIT_MS);
  d.spawns[0].child.say({ ...result, sessionId: 'x&calc' });
  assert.deepEqual(d.named, []);
  d.chat.send('second');
  assert.ok(!d.spawns[1].args.some((a) => a.startsWith('--resume')));
});

test("output that comes after a process's exit still belongs to its turn", async () => {
  // A failed turn's error text, read after the exit, is in what the tab says, and its message goes back.
  const clock = fakeClock();
  const a = makeChat({ clock });
  a.chat.send('hello');
  a.spawns[0].child.emit('exit', 1, null);
  assert.ok(a.chat.status.busy, 'the turn is not over until its output is in');
  a.spawns[0].child.say("Error: No session, task, or name matched 'c0c0c0c0'.");
  a.spawns[0].child.emit('close', 1, null);
  assert.ok(!a.chat.status.busy);
  assert.deepEqual(a.unsent, ['hello']);
  assert.match(a.chat.live.pieces.find((p) => p.kind === 'notice').text, /exited with code 1\. Error: No session/);
  assert.equal(clock.pending, 0);

  // A user.message read after a failing exit means the session took it: it stays sent.
  const b = makeChat({ clock: fakeClock() });
  b.chat.send('taken');
  b.spawns[0].child.emit('exit', 2, null);
  b.spawns[0].child.say(userRecord('u-1'));
  b.spawns[0].child.emit('close', 2, null);
  assert.deepEqual(b.unsent, []);

  // A pipe something else holds open: the turn ends STDIO_DRAIN_MS after the exit all the same, and Stop in between
  // has nothing left to kill.
  const c = makeSlowStopChat();
  c.chat.send('one');
  c.spawns[0].child.say(userRecord('u-1'));
  c.spawns[0].child.emit('exit', 0, null);
  c.chat.interrupt();
  assert.ok(!c.spawns[0].child.killed, 'an exited process is not killed');
  c.clock.advance(STDIO_DRAIN_MS - 1);
  assert.ok(c.chat.status.busy);
  c.clock.advance(1);
  assert.ok(!c.chat.status.busy && !c.chat.status.running);
  assert.ok(!c.chat.status.lastTurn.interrupted && !c.chat.status.lastTurn.error, 'it ended by itself');
  c.spawns[0].child.say({ type: 'assistant.message_delta', data: { messageId: 'm', deltaContent: 'too late' }, id: 'd' });
  c.spawns[0].child.emit('close', 0, null);
  assert.ok(!c.chat.live.pieces.some((p) => p.kind === 'text' && p.text.includes('too late')));
  assert.equal(c.clock.pending, 0);
});

test('Stop works on the turn after a child error that followed a kill', async () => {
  const { chat, spawns, unsent, clock } = makeSlowStopChat();
  chat.send('one');
  const first = spawns[0].child;
  first.kill = () => {
    first.killed = true;
    setImmediate(() => first.emit('error', new Error('kill EPERM')));
  };
  chat.interrupt();
  await tick();
  assert.ok(first.killed && !chat.status.busy);
  assert.deepEqual(unsent, ['one']);
  clock.advance(KILL_WAIT_MS);

  chat.send('two');
  assert.equal(spawns.length, 2);
  chat.interrupt();
  assert.ok(spawns[1].child.killed, "the next turn's Stop kills its process");
  await tick();
  assert.ok(!chat.status.busy && chat.status.lastTurn.interrupted);
  assert.deepEqual(unsent, ['one', 'two']);
});

test('a process per message asks nothing, so there is no card to answer', () => {
  const { chat } = makeChat();
  assert.equal(chat.answer('req-1', true), false);
  assert.equal(chat.denyWithNote('req-1', 'no'), false);
  assert.equal(chat.status.awaiting, undefined);
});

// ---------- output cut inside a character (SA-750) ----------

test('a reply and an error are whole when a character was cut between chunks', () => {
  const { chat, spawns, logs } = makeChat();
  chat.send('hello');
  const { stdout, stderr } = spawns[0].child;
  emitCut(stdout, JSON.stringify(userRecord('u-1')) + '\n' + JSON.stringify({ type: 'assistant.message_delta', data: { messageId: 'm', deltaContent: 'Un café 🎨' }, id: 'd' }) + '\n', '🎨');
  assert.equal(chat.live.pieces.find((p) => p.kind === 'text').text, 'Un café 🎨');
  // Copilot CLI prints some errors as plain text on stdout.
  emitCut(stdout, 'Error: the folder Büro is gone\n', 'ü');
  emitCut(stderr, 'fatal: it broke\n日本 is gone\n', '日');
  spawns[0].child.exit(1);
  assert.match(chat.live.pieces.find((p) => p.kind === 'notice').text, /Error: the folder Büro is gone fatal: it broke 日本 is gone/);
  assert.ok(!logs.join('').includes('\uFFFD'), logs.join('\n'));
});

test('a line the give-up cuts inside a character is whole: the stopped turn keeps its message, and its session id is named as it came', () => {
  const { chat, spawns, unsent, logs, clock, killHangs } = makeSlowStopChat({ sessionId: undefined });
  chat.send('half printed');
  killHangs();
  chat.interrupt();
  // An id the chat refuses and names in the log: all that shows of a late line's text.
  const [first, second] = cutInside(`${JSON.stringify({ type: 'session.start', data: { sessionId: 'séance' }, id: 's-1' })}\n${JSON.stringify(userRecord('u-late'))}\n`, 'é');
  spawns[0].child.stdout.emit('data', first);
  clock.advance(KILL_WAIT_MS);
  assert.ok(!chat.status.busy && !chat.status.running, 'given up on with half the character printed');
  spawns[0].child.stdout.emit('data', second);
  clock.advance(HAND_BACK_WAIT_MS);
  spawns[0].child.exit(0);
  assert.deepEqual(unsent, []);
  assert.match(logs.find((l) => l.startsWith("The new session's id is not taken")) ?? '', /"séance"/);
});
