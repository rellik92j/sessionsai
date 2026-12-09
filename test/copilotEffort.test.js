// The reasoning effort in a Copilot CLI Chat here tab (SA-338): `--reasoning-effort` on each turn's command line, never
// with Auto, and back to Default when Copilot CLI refuses the level.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { COPILOT_EFFORTS, CopilotChat, copilotChatArgs, copilotEffortArgs, copilotTerminalArgs, isCopilotEffort, refusesEffort } = require('../out/copilotChat');
const { chatStateMessage } = require('../out/chatView');

const ID = 'c0c0c0c0-0000-4000-8000-000000000001';
const effortArg = (args) => args.find((a) => a.startsWith('--reasoning-effort'));

test('Copilot CLI effort levels: the seven it takes, and nothing else', () => {
  assert.deepEqual([...COPILOT_EFFORTS], ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  for (const e of COPILOT_EFFORTS) assert.ok(isCopilotEffort(e), e);
  for (const e of ['', 'High', 'ultra', 'low&calc', ' low', undefined, null, 3]) assert.ok(!isCopilotEffort(e), String(e));
});

test('--reasoning-effort=<level> goes last; Default, an unknown level and Auto pass none', () => {
  assert.deepEqual(copilotChatArgs(ID, 'read', undefined, 'high'), [`--resume=${ID}`, '--output-format', 'json', '--stream', 'on', '--reasoning-effort=high']);
  assert.deepEqual(copilotChatArgs(ID, 'edits', 'gpt-example-6', 'none').slice(-2), ['--model=gpt-example-6', '--reasoning-effort=none']);
  assert.equal(effortArg(copilotChatArgs(ID, 'read', 'gpt-example-6')), undefined);
  assert.equal(effortArg(copilotChatArgs(ID, 'read', 'gpt-example-6', '')), undefined);
  assert.equal(effortArg(copilotChatArgs(ID, 'read', 'gpt-example-6', 'ultra')), undefined);
  assert.equal(effortArg(copilotChatArgs(ID, 'read', 'gpt-example-6', 'low & calc')), undefined);
  // Auto refuses every level, so none is passed with it, whatever its letter case.
  assert.equal(effortArg(copilotChatArgs(ID, 'read', 'auto', 'low')), undefined);
  assert.equal(effortArg(copilotChatArgs(ID, 'read', 'AUTO', 'low')), undefined);
  // A new session's turn (no --resume) passes it too.
  assert.equal(effortArg(copilotChatArgs(undefined, 'read', undefined, 'max')), '--reasoning-effort=max');
});

test('Continue in terminal does not pass an effort', () => {
  assert.deepEqual(copilotTerminalArgs(ID, 'gpt-example-6'), ['--resume', ID, '--model', 'gpt-example-6']);
});

test('copilotEffortArgs (Send with a model and effort, Continue in New Session): never with Auto or an unknown level', () => {
  assert.deepEqual(copilotEffortArgs('gpt-example-6', 'high'), ['--reasoning-effort', 'high']);
  // Default model: the level is still passed; whether Copilot CLI's own model takes it is up to Copilot CLI.
  assert.deepEqual(copilotEffortArgs(undefined, 'low'), ['--reasoning-effort', 'low']);
  assert.deepEqual(copilotEffortArgs('gpt-example-6', 'none'), ['--reasoning-effort', 'none']);
  assert.deepEqual(copilotEffortArgs('gpt-example-6', 'minimal'), ['--reasoning-effort', 'minimal']);
  // Auto refuses every level (SA-388), whatever its letter case or spacing.
  for (const auto of ['auto', 'Auto', ' AUTO ']) assert.deepEqual(copilotEffortArgs(auto, 'low'), [], auto);
  // Default effort, or a level Copilot CLI does not take (it would be typed into a shell), passes none.
  for (const effort of [undefined, '', 'ultra', 'High', 'low & calc']) assert.deepEqual(copilotEffortArgs('gpt-example-6', effort), [], String(effort));
});

test('refusesEffort: Copilot CLI saying the model takes no reasoning effort, coloured or not; other errors are not it', () => {
  assert.ok(refusesEffort('Error: Model "auto" does not support reasoning effort configuration (requested: "low").'));
  assert.ok(refusesEffort('\x1b[31mError: Model "auto" does not \x1b[1msupport reasoning effort\x1b[0m configuration'));
  assert.ok(!refusesEffort('Execution failed: Model "gpt-example-9" is not available.'));
  assert.ok(!refusesEffort('Error: invalid value \'x\' for \'--reasoning-effort <level>\''));
});

// ---------- the chat, against a fake child process ----------

function makeChat(overrides = {}) {
  const spawns = [];
  const unsent = [];
  const refusedEfforts = [];
  const spawn = (exe, args, cwd, shell) => {
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: (s) => (child.stdinText = s), end: () => undefined });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.end(null, 'SIGTERM'));
    child.say = (...ls) => child.stdout.emit('data', Buffer.from(ls.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'));
    child.end = (code, signal) => {
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    };
    spawns.push({ exe, args, cwd, shell, child });
    return child;
  };
  const chat = new CopilotChat({
    sessionId: ID,
    mode: 'read',
    launch: () => ({ exe: 'C:\\npm\\copilot.cmd', cwd: 'C:\\work\\demo', shell: true }),
    spawn,
    onChange: () => undefined,
    onUnsent: (t) => unsent.push(...t),
    onEffortRefused: (level, model) => refusedEfforts.push([level, model]),
    log: () => undefined,
    ...overrides,
  });
  return { chat, spawns, unsent, refusedEfforts };
}
const ok = (child, id = 'u-1') => {
  child.say({ type: 'user.message', data: { content: 'x' }, id });
  child.end(0, null);
};

/** The fixture's JSON lines go to stdout and its plain text to stderr, as Copilot CLI 1.0.123 prints them. */
function refuseEffort(child) {
  const all = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-stream', 'effort-refused.jsonl'), 'utf8').split('\n').filter((l) => l.trim());
  const json = all.filter((l) => l.startsWith('{'));
  const text = all.filter((l) => !l.startsWith('{'));
  child.say(...json);
  child.stderr.emit('data', Buffer.from(text.join('\n') + '\n'));
  child.end(1, null);
}

test('the effort the chat starts on is passed, a change applies from the next turn, and Default passes none', () => {
  const { chat, spawns } = makeChat({ effort: 'high' });
  chat.send('first');
  chat.send('second');
  assert.equal(effortArg(spawns[0].args), '--reasoning-effort=high');
  chat.setEffort('minimal');
  assert.equal(spawns.length, 1, 'the running turn carries on');
  ok(spawns[0].child);
  assert.equal(effortArg(spawns[1].args), '--reasoning-effort=minimal');
  chat.setEffort('');
  assert.equal(chat.effort, undefined);
  chat.send('third');
  ok(spawns[1].child, 'u-2');
  assert.equal(effortArg(spawns[2].args), undefined);
  // A level Copilot CLI does not take is ignored.
  chat.setEffort('ultra');
  assert.equal(chat.effort, undefined);
  assert.equal(makeChat({ effort: 'ultra' }).chat.effort, undefined);
});

test('a turn on Auto passes no effort; the level picked comes back once another model is', () => {
  const { chat, spawns } = makeChat({ model: 'auto', effort: 'low' });
  chat.send('one');
  assert.equal(effortArg(spawns[0].args), undefined);
  ok(spawns[0].child);
  chat.setModel('gpt-example-6');
  chat.send('two');
  assert.equal(effortArg(spawns[1].args), '--reasoning-effort=low');
});

test('a level Copilot CLI refuses: Default effort again, the message back in the box, and the tab told', () => {
  // A turn with no --model on an account whose own Copilot setting is Auto: the session starts on Auto and is refused.
  const { chat, spawns, unsent, refusedEfforts } = makeChat({ sessionId: undefined, effort: 'low' });
  chat.send('hello');
  assert.equal(effortArg(spawns[0].args), '--reasoning-effort=low');
  refuseEffort(spawns[0].child);
  assert.deepEqual(unsent, ['hello']);
  assert.deepEqual(refusedEfforts, [['low', undefined]]);
  assert.equal(chat.effort, undefined);
  const notes = chat.live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text);
  assert.ok(
    notes.some((t) => /^Copilot CLI refused the reasoning effort low for the model it runs on by default \(Auto, say\), so the effort picker is on Default again\. Your message is back in the box\./.test(t)),
    notes.join('\n'),
  );
  // The refused turn took no message, so no session is bound; the next one starts afresh with no effort.
  chat.send('hello');
  assert.equal(effortArg(spawns[1].args), undefined);
  assert.ok(!spawns[1].args.some((a) => a.startsWith('--resume')));
});

test('a refusal names an explicit model; a level picked meanwhile is kept; other failures change nothing', () => {
  const a = makeChat({ model: 'gpt-example-6', effort: 'max' });
  a.chat.send('x');
  a.chat.setEffort('high');
  refuseEffort(a.spawns[0].child);
  assert.deepEqual(a.refusedEfforts, [['max', 'gpt-example-6']]);
  assert.equal(a.chat.effort, 'high');
  assert.match(a.chat.live.pieces.filter((p) => p.kind === 'notice').at(-1).text, /^Copilot CLI refused the reasoning effort max for the model gpt-example-6, so the effort picker is on high again\./);

  const b = makeChat({ effort: 'medium' });
  b.chat.send('x');
  b.spawns[0].child.stderr.emit('data', Buffer.from('Error: not signed in\n'));
  b.spawns[0].child.end(1, null);
  assert.deepEqual(b.refusedEfforts, []);
  assert.equal(b.chat.effort, 'medium');
});

test('the chat bar: a Copilot tab shows its picked effort, and marks the level the log last ran at', () => {
  const s = chatStateMessage(undefined, 'read', 0, false, 'gpt-example-6', { picked: 'xhigh', used: 'low' });
  assert.equal(s.effort, 'xhigh');
  assert.equal(s.usedEffort, 'low');
  assert.equal(chatStateMessage(undefined, 'read', 0, false, undefined, { picked: undefined, used: 'low' }).effort, '');
});

test("a Copilot CLI tab's chat starts on the tab's picked effort, never on the log's, and a refusal puts the tab on Default (tabChat)", () => {
  const Module = require('module');
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  let TranscriptPanels;
  try {
    ({ TranscriptPanels } = require(path.join(__dirname, '..', 'out', 'transcriptPanel.js')));
  } finally {
    Module._load = originalLoad;
  }
  const copilotChat = require('../out/copilotChat');
  const made = [];
  copilotChat.CopilotChat = class extends CopilotChat {
    constructor(opts) {
      super(opts);
      made.push(opts);
    }
  };
  try {
    const panels = Object.create(TranscriptPanels.prototype);
    panels.defaultsProber = { answer: () => undefined };
    // The log says the last request ran at low: not passed, as Auto would refuse it.
    const seeded = panels.tabChat({ session: { id: ID, source: 'copilot-cli', usage: { effort: 'low' } } });
    assert.equal(made[0].effort, undefined);
    assert.equal(seeded.effort, undefined);
    const tab = { session: { id: ID, source: 'copilot-cli' }, chatEffort: 'high' };
    const chat = panels.tabChat(tab);
    assert.equal(made[1].effort, 'high');
    assert.equal(chat.effort, 'high');
    made[1].onEffortRefused('high', undefined);
    assert.equal(tab.chatEffort, '');
    // A level picked after the refused turn started stays.
    const later = { session: { id: ID, source: 'copilot-cli' }, chatEffort: 'max' };
    panels.tabChat(later);
    made[2].onEffortRefused('high', undefined);
    assert.equal(later.chatEffort, 'max');
  } finally {
    copilotChat.CopilotChat = CopilotChat;
  }
});
