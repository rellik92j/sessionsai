// Assisted in a Copilot CLI chat (SA-880): Copilot CLI's judge looks at each permission request, and the chat approves one
// only when Copilot CLI says that the judge's yes may be used. The requests are the shapes 1.0.129 sent, with synthetic
// text (docs/dev/copilot-chat.md, "Assisted"). A fake runtime keeps the session's permission mode as the real one does.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { EventEmitter } = require('events');
const { FrameReader, frame, judgeAllows, permissionAnswer, preCheckAnswer } = require('../out/copilotRuntime');
const { CopilotChat, MODE_WAIT_MS, TASKS_STOP_MS } = require('../out/copilotChat');
const { judgeText } = require('../out/copilotCard');
const { chatModes, renderLive, COPILOT_SPEAKER } = require('../out/chatView');
const { COPILOT_DENY_FEEDBACK } = require('../out/denyMessages');

const P = 'session.permissions.';
const [GET, SET, CLEAR, CONFIGURE, ANSWER] = ['getMode', 'setMode', 'clearResumeEscalation', 'configure', 'handlePendingPermissionRequest'].map((m) => P + m);
const BY_THE_USER = { source: 'human_response', outcome: 'prompted_user', surface: 'sdk', responseCapability: 'interactive' };
const BY_THE_JUDGE = { source: 'assisted_approval', outcome: 'auto_approved', surface: 'sdk' };
const YES = { kind: 'approve-once' };
const CLICKED = { kind: 'approve-once', approvedInteractively: true };

// ---------- what the judge said ----------

const policy = (canAcceptAssistedApproval) => ({ hostAutoApprovalAllowed: true, canAcceptAssistedApproval });
const failed = (reason, message) => ({ status: 'failed', reason, ...(message ? { message } : {}) });
/** Every case the runtime was seen to send, and whether the yes may be used. */
const VERDICTS = {
  yes: [{ status: 'completed', recommendation: 'approve', rationale: 'Only prints a line.' }, policy(true)],
  no: [{ status: 'completed', recommendation: 'requireApproval', rationale: 'It deletes files.' }, policy(false)],
  unclear: [failed('parse_error'), policy(false)],
  empty: [failed('empty_response'), policy(false)],
  slow: [failed('timeout'), policy(false)],
  'model error': [failed('model_error', 'HTTP 500'), policy(false)],
  sandbox: [{ status: 'excluded', reason: 'sandbox-bypass' }, { hostAutoApprovalAllowed: false, canAcceptAssistedApproval: false }],
  managed: [{ status: 'excluded', reason: 'managed-approval-required' }, { hostAutoApprovalAllowed: false, canAcceptAssistedApproval: false }],
  'before it was on': [{ status: 'not-run', reason: 'inactive' }, policy(false)],
};
const requested = (permissionRequest, [assistedApprovalAssessment, approvalPolicy] = VERDICTS.yes) => ({ permissionRequest, assistedApprovalAssessment, approvalPolicy });

const root = path.resolve('/w/proj');
const outside = path.resolve('/elsewhere/x.txt');
const inFolder = (p) => {
  const rel = path.relative(root, path.resolve(root, p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const shell = (toolCallId = 'c1', extra = {}) => ({ kind: 'shell', toolCallId, fullCommandText: 'node -e "1"', commands: [{ identifier: 'node' }], possiblePaths: [], possibleUrls: [], canOfferSessionApproval: true, ...extra });
const write = (fileName) => ({ kind: 'write', toolCallId: 'c2', fileName, diff: '+hi', canOfferSessionApproval: true, fileEdits: [{ after: { path: fileName, content: 'hi' } }] });
const REQUESTS = {
  write: write('a.txt'),
  'write outside': write(outside),
  shell: shell(),
  'shell outside': shell('c1', { possiblePaths: [outside] }),
  'read outside': { kind: 'read', path: outside },
  url: { kind: 'url', url: 'https://example.com' },
  mcp: { kind: 'mcp', serverName: 's', toolName: 't' },
  'a new kind': { kind: 'something-new' },
};

for (const [what, ask] of Object.entries(REQUESTS)) {
  test(`${what}: the mode leaves it to the judge or a card, and only the judge's usable yes counts`, () => {
    assert.equal(permissionAnswer('assisted', ask, inFolder), 'ask');
    for (const [verdict, said] of Object.entries(VERDICTS)) {
      assert.equal(judgeAllows(requested(ask, said)), verdict === 'yes', verdict);
    }
  });
}

test("a hook's question is never the judge's to answer, whatever it says and may do", () => {
  const ask = { kind: 'hook', toolName: 'powershell', toolArgs: { command: 'gh pr merge 1' }, hookMessage: 'A merge is asked about.' };
  assert.equal(permissionAnswer('assisted', ask, inFolder), 'ask');
  for (const [verdict, said] of Object.entries(VERDICTS)) {
    assert.equal(judgeAllows(requested(ask, said)), false, verdict);
  }
});

test('a yes is used only when canAcceptAssistedApproval is exactly true, whatever else says it may run', () => {
  const [assessment] = VERDICTS.yes;
  for (const can of [false, undefined, null, 'true', 1, {}, [true]]) {
    assert.equal(judgeAllows(requested(shell(), [assessment, policy(can)])), false, String(can));
  }
  for (const none of [undefined, null, true, 'yes', [{ canAcceptAssistedApproval: true }]]) {
    assert.equal(judgeAllows(requested(shell(), [assessment, none])), false, String(none));
  }
  assert.equal(judgeAllows({ ...requested(shell(), [assessment, undefined]), canAcceptAssistedApproval: true }), false);
  for (const by of [{ managedApprovalRequired: true }, { requestSandboxBypass: true }, { requestSandboxPermissive: true }]) {
    assert.equal(judgeAllows(requested(shell('c1', by))), false, JSON.stringify(by));
  }
  for (const nothing of [undefined, null, {}, { approvalPolicy: policy(true) }]) {
    assert.equal(judgeAllows(nothing), false);
  }
});

test('in Assisted a read in the folder runs with no review, as in Ask me, and a request with no kind is declined', () => {
  assert.deepEqual(permissionAnswer('assisted', { kind: 'read', path: 'a.txt' }, inFolder), YES);
  assert.deepEqual(permissionAnswer('assisted', {}, inFolder), { kind: 'user-not-available' });
});

test('the check before the judge says yes to a read in the folder and to nothing else', () => {
  const answer = (permissionRequest, extra = {}) => preCheckAnswer({ sessionId: 's', requestId: 'r', policyRevision: 1, permissionRequest, promptRequest: {}, ...extra }, inFolder);
  const read = { kind: 'read', path: path.join(root, 'a.txt') };
  assert.deepEqual(answer(read), { decision: 'approve', policyRevision: 1 });
  for (const ask of [...Object.values(REQUESTS), { kind: 'read' }, {}, null, 'read', { ...read, managedApprovalRequired: true }, { ...read, requestSandboxBypass: true }]) {
    assert.equal(answer(ask).decision, 'defer', JSON.stringify(ask));
  }
  assert.equal(answer(read, { policyRevision: 2 }).decision, 'defer', 'a rule of another revision');
  assert.equal(preCheckAnswer(undefined, inFolder).decision, 'defer');
});

test('the card says why the judge did not settle it, with its words cut and escaped', () => {
  const says = Object.fromEntries(Object.entries(VERDICTS).map(([k, [a]]) => [k, judgeText(a)]));
  assert.deepEqual(says, {
    yes: "Copilot's check approved this, but Copilot CLI doesn't let that count here.",
    no: "Copilot's check didn't approve this: It deletes files.",
    unclear: "Copilot's check couldn't run (its answer was unclear).",
    empty: "Copilot's check couldn't run (it gave no answer).",
    slow: "Copilot's check couldn't run (it took too long).",
    'model error': "Copilot's check couldn't run (its model gave an error): HTTP 500",
    sandbox: "Copilot's check didn't look at this (it never does for a request to leave the sandbox).",
    managed: "Copilot's check didn't look at this (your organization's policy wants a person to answer).",
    'before it was on': "Copilot's check didn't look at this.",
  });
  assert.equal(judgeText({ status: 'completed', recommendation: 'requireApproval' }), "Copilot's check didn't approve this.");
  assert.equal(judgeText(failed('constructor')), "Copilot's check couldn't run (constructor).", 'a reason not known here is named');
  for (const odd of [undefined, null, 'yes', { status: 'something-new' }, {}]) {
    assert.equal(judgeText(odd), "Copilot's check didn't approve this.");
  }
  const long = judgeText({ status: 'completed', recommendation: 'requireApproval', rationale: `${'x\n'.repeat(3000)}` });
  assert.ok(long.length < 500 && long.endsWith('…') && !long.includes('\n'));
  const piece = { kind: 'permission', id: 1, requestId: 'r', toolName: 't', input: shell(), state: 'pending', copilot: { kind: 'shell', judge: 'No: <img src=x>' } };
  assert.match(renderLive([piece], true, [], COPILOT_SPEAKER), /No: &lt;img src=x&gt;/);
});

test('the button says that a model decides, that it reaches outside the folder, and that it is no security boundary', () => {
  const { label, title } = chatModes('copilot-cli').find((m) => m.id === 'assisted');
  assert.equal(label, 'Assisted');
  for (const words of ['A model checks each request', 'also outside the session folder', 'not a security boundary', 'AI credits']) {
    assert.ok(title.includes(words), words);
  }
});

// ---------- the chat ----------

/**
 * A runtime whose log has the session in `own`. A resume brings that back, `setMode` changes both but writes nothing when
 * the session is in that mode already, and the clearing call changes only the session as it is open (seen with 1.0.129).
 */
function fakeRuntime(own = 'manual', replies = {}, state = { log: own }) {
  state.mode = 'manual';
  const child = Object.assign(new EventEmitter(), { requests: [], sent: [], state, replies, pid: 777, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const plain = {
    connect: { ok: true, protocolVersion: 4 },
    'user.settings.get': { settings: { sandbox: { value: { enabled: false }, default: { enabled: false }, isDefault: false } } },
    'session.sandbox.getState': { config: { enabled: false } },
    [P + 'folderTrust.isTrusted']: { trusted: true },
    'session.options.update': { success: true },
    'session.create': (p) => ({ sessionId: p.sessionId }),
    'session.resume': () => ((state.mode = state.log), {}),
    'session.send': { messageId: 'm' },
    [GET]: () => ({ mode: state.mode }),
    [SET]: (p) => {
      if (state.mode !== p.mode) state.log = p.mode;
      state.mode = p.mode;
      return { success: true, mode: p.mode };
    },
    [CLEAR]: () => ((state.mode = 'manual'), { success: true }),
    [CONFIGURE]: { success: true },
    [ANSWER]: { success: true },
  };
  const reader = new FrameReader();
  child.stdin = {
    on() {},
    end() {},
    write(s) {
      for (const msg of reader.push(s)) {
        if (!msg.method) {
          child.sent.push(msg);
          continue;
        }
        child.requests.push(msg);
        const by = msg.method in child.replies ? child.replies : plain;
        let r = by[msg.method];
        if (typeof r === 'function') r = r(msg.params);
        if (r === 'hang') continue;
        const out = r instanceof Error ? { error: { code: -32603, message: r.message } } : { result: r ?? null };
        setImmediate(() => child.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id: msg.id, ...out }))));
      }
      return true;
    },
  };
  child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
  child.say = (msg) => child.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', ...msg })));
  child.event = (event) => child.say({ method: 'session.event', params: { event } });
  child.asks = (requestId, ask, said) => child.event({ type: 'permission.requested', id: `ev-${requestId}`, data: { requestId, ...requested(ask, said) } });
  child.answers = () => child.requests.filter((m) => m.method === ANSWER).map((m) => [m.params.requestId, m.params.result, ...(m.params.decisionContext ? [m.params.decisionContext] : [])]);
  /** The requests about the mode, with the mode one sets, and the message. */
  child.modes = () => child.requests.filter((m) => [GET, SET, CLEAR, CONFIGURE, 'session.send', 'session.detach'].includes(m.method)).map((m) => m.method.split('.').at(-1) + (m.params.mode ? ` ${m.params.mode}` : ''));
  return child;
}
const ON = ['getMode', 'configure', 'setMode assisted', 'getMode'];

async function settle(n = 40) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

function open(child, opts = {}) {
  const timers = [];
  const calls = { none: 0, unsent: [], log: [] };
  const chat = new CopilotChat({
    sessionId: 'sess-1',
    mode: 'assisted',
    runtime: true,
    launch: () => ({ exe: 'copilot', cwd: root }),
    spawn: () => (typeof child === 'function' ? child() : child),
    onChange: () => undefined,
    onNoAssisted: () => calls.none++,
    onUnsent: (t) => calls.unsent.push(...t),
    isRunning: () => true,
    log: (l) => calls.log.push(l),
    env: { COPILOT_HOME: path.resolve('/copilot-home') },
    clock: { setTimeout: (f, ms) => (timers.push({ f, ms }), timers.at(-1)), clearTimeout: (t) => t && (t.done = true) },
    ...opts,
  });
  const fire = (ms) => timers.filter((t) => t.ms === ms && !t.done).forEach((t) => ((t.done = true), t.f()));
  return { chat, calls, fire };
}
const notices = (chat) => chat.live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text);
const waiting = (chat) => chat.live.pendingPermissions();

/** Sends `text`, which the session takes, so that its turn runs. */
async function turn(chat, child, text = 'one') {
  chat.send(text);
  await settle();
  child.event({ type: 'user.message', id: `rec-${text}`, data: { content: text } });
  await settle();
}
async function endTurn(child) {
  child.event({ type: 'assistant.idle', data: {} });
  await settle();
}
async function chatting(child = fakeRuntime(), opts = {}) {
  const made = open(child, opts);
  await turn(made.chat, child);
  return { child, ...made };
}

test('the session is put in Assisted as the last step before the message, once, and stays so for the next one', async () => {
  const { chat, child } = await chatting();
  assert.deepEqual(child.modes(), [...ON, 'send']);
  assert.deepEqual(child.requests.find((m) => m.method === CONFIGURE).params, { sessionId: 'sess-1', hostPolicyPreCheck: { enabled: true, policyRevision: 1 } });
  const order = child.requests.map((m) => m.method);
  assert.ok(order.indexOf(P + 'folderTrust.isTrusted') < order.indexOf(SET), 'after the folder and its trust');
  await endTurn(child);
  await turn(chat, child, 'two');
  assert.deepEqual(child.modes().slice(5), ['getMode', 'send']);
  assert.deepEqual([chat.mode, notices(chat)], ['assisted', []]);
});

test("the judge's yes runs the call once, labelled as the judge's; anything else is a card that says why", async () => {
  const { chat, child } = await chatting();
  child.asks('yes', shell(), VERDICTS.yes);
  child.asks('out', write(outside), VERDICTS.yes);
  child.asks('read', { kind: 'read', path: 'a.txt' }, VERDICTS.no);
  await settle();
  assert.deepEqual(child.answers(), [['yes', YES, BY_THE_JUDGE], ['out', YES, BY_THE_JUDGE], ['read', YES]]);
  const rest = Object.keys(VERDICTS).filter((v) => v !== 'yes');
  rest.forEach((v) => child.asks(v, shell(`c-${v}`), VERDICTS[v]));
  await settle();
  assert.deepEqual(waiting(chat).map((c) => [c.requestId, c.copilot.judge]), rest.map((v) => [v, judgeText(VERDICTS[v][0])]));
  assert.equal(child.answers().length, 3, 'none of them is answered for the user');
});

test("a hook's question, leaving the sandbox and what policy wants a person for are cards, even with a usable yes", async () => {
  const { chat, child } = await chatting();
  child.asks('leaves', shell('c1', { requestSandboxBypass: true }));
  child.asks('managed', shell('c2', { managedApprovalRequired: true }));
  child.asks('hook', { kind: 'hook', toolCallId: 'c3', toolName: 'powershell', toolArgs: { command: 'gh pr merge 1' }, hookMessage: 'A merge is asked about.' });
  await settle();
  assert.deepEqual(waiting(chat).map((c) => c.requestId), ['leaves', 'managed', 'hook']);
  assert.equal(waiting(chat)[2].copilot.judge, "Copilot's check approved this, but a hook's question is always yours to answer.");
  assert.deepEqual(child.answers(), []);
});

test("only the user's no is labelled as theirs: Copilot CLI would run an edit again unasked on a labelled Allow", async () => {
  for (const mode of ['assisted', 'ask']) {
    const { chat, child } = await chatting(fakeRuntime(), { mode });
    for (const id of ['allow', 'deny', 'note']) child.asks(id, shell(id), VERDICTS.no);
    await settle();
    chat.answer('allow', true);
    chat.answer('deny', false);
    chat.denyWithNote('note', 'Use npm.');
    await settle();
    assert.deepEqual(child.answers(), [
      ['allow', CLICKED],
      ['deny', { kind: 'reject', feedback: COPILOT_DENY_FEEDBACK }, BY_THE_USER],
      ['note', { kind: 'reject', feedback: 'Use npm.' }, BY_THE_USER],
    ], mode);
  }
});

test("Allow for this session wins over the judge's no, and what it answers by itself is not labelled as the user's", async () => {
  const { chat, child } = await chatting();
  child.asks('first', shell('c1'), VERDICTS.no);
  child.asks('beside', shell('c2'), VERDICTS.no);
  await settle();
  chat.answer('first', true, 'session');
  child.asks('later', shell('c3'), VERDICTS.no);
  child.asks('agreed', shell('c4'), VERDICTS.yes);
  await settle();
  assert.deepEqual(child.answers(), [['first', CLICKED], ['beside', YES], ['later', YES], ['agreed', YES]]);
  chat.setMode('ask');
  child.asks('after', shell('c5'), VERDICTS.yes);
  await settle();
  assert.deepEqual(waiting(chat).map((c) => c.requestId), ['after'], 'another mode ends it');
});

test("what a mode, Stop, End chat or the turn's end answers has no label", async () => {
  for (const [how, end] of [
    ['a mode', ({ chat }) => chat.setMode('edits')],
    ['Stop', ({ chat }) => chat.interrupt()],
    ['End chat', ({ chat }) => void chat.end()],
    ["the turn's end", ({ child }) => endTurn(child)],
  ]) {
    const made = await chatting();
    made.child.asks('w', write('a.txt'), VERDICTS.no);
    await settle();
    await end(made);
    await settle();
    const [[id, , ...label], ...more] = made.child.answers();
    assert.deepEqual([id, label, more], ['w', [], []], how);
  }
});

test('the mode counts as a request arrives: Ask me picked while the judge looks gives a card, and a waiting card stays for Assisted', async () => {
  const { chat, child } = await chatting();
  chat.setMode('ask');
  child.asks('judged', shell('c1'), VERDICTS.yes);
  await settle();
  assert.deepEqual(waiting(chat).map((c) => [c.requestId, c.copilot.judge]), [['judged', undefined]]);
  assert.deepEqual([child.state.mode, child.state.log], ['manual', 'manual'], 'the pick went to the session during the turn');
  chat.setMode('assisted');
  await settle();
  assert.deepEqual([child.state.mode, child.answers()], ['assisted', []]);
  child.asks('next', shell('c2'), VERDICTS.yes);
  await settle();
  assert.deepEqual(child.answers(), [['next', YES, BY_THE_JUDGE]]);
  assert.deepEqual(waiting(chat).map((c) => c.requestId), ['judged']);
});

test('nothing is approved for a turn that is being stopped or a chat that has ended', async () => {
  const stopped = await chatting();
  stopped.chat.interrupt();
  stopped.child.asks('late', shell(), VERDICTS.yes);
  await settle();
  assert.deepEqual(stopped.child.answers(), [['late', { kind: 'reject' }]]);
  const ended = await chatting();
  void ended.chat.end();
  ended.child.asks('late', shell(), VERDICTS.yes);
  await settle();
  assert.deepEqual(ended.child.answers(), [['late', { kind: 'user-not-available' }]]);
});

// ---------- where it can't be had ----------

for (const [what, replies] of [
  ['refused by policy', { [SET]: { success: false, mode: 'manual' } }],
  ['a runtime without the call', { [SET]: new Error('Unhandled method') }],
  ['no answer', { [SET]: 'hang' }],
  ['a session that is not in Assisted afterwards', { [SET]: { success: true, mode: 'assisted' } }],
]) {
  test(`${what}: the chat goes to Ask me and says why, the message is sent, and nothing runs unasked`, async () => {
    const child = fakeRuntime('manual', replies);
    const { chat, calls, fire } = open(child);
    chat.send('one');
    await settle();
    for (let i = 0; i < 3; i++) {
      fire(MODE_WAIT_MS);
      await settle();
    }
    assert.equal(chat.mode, 'ask');
    assert.equal(chat.status.mode, 'ask', 'the button shows it');
    assert.deepEqual([notices(chat).length, calls.none, calls.unsent], [1, 1, []]);
    assert.match(notices(chat)[0], /^Copilot CLI didn't turn on Assisted permissions.*policy.*This chat is in Ask me instead\.$/);
    assert.equal(child.modes().at(-1), 'send');
    child.asks('r', shell(), VERDICTS.yes);
    await settle();
    assert.deepEqual(waiting(chat).map((c) => c.requestId), ['r']);
    assert.deepEqual(child.answers(), []);
  });
}

test('a Copilot CLI that does not say whether the yes may be used: the first request is a card, in Ask me, and the tab says what it needs', async () => {
  const { chat, child, calls } = await chatting();
  child.asks('r', shell(), [VERDICTS.yes[0], undefined]);
  child.asks('r2', shell('c2'), [VERDICTS.yes[0], undefined]);
  await settle();
  assert.deepEqual([chat.mode, calls.none, child.answers()], ['ask', 1, []]);
  assert.deepEqual(notices(chat), ['Assisted needs Copilot CLI 1.0.129 or later. This chat is in Ask me instead.']);
  assert.deepEqual(waiting(chat).map((c) => c.requestId), ['r', 'r2']);
  assert.equal(child.state.log, 'manual', 'the terminal gets Manual back');
});

test('a runtime that has no check before the judge still has Assisted', async () => {
  const { chat, child } = await chatting(fakeRuntime('manual', { [CONFIGURE]: new Error('Unhandled method') }));
  assert.deepEqual([chat.mode, child.state.mode], ['assisted', 'assisted']);
});

test('with a process per message, Assisted goes to Read only and says so', async () => {
  const runtime = fakeRuntime('manual', { connect: { ok: true, protocolVersion: 5 } });
  const per = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write: () => true, end() {}, on() {} }, kill() {} });
  const { chat } = open(() => (runtime.requests.length ? per : runtime));
  chat.send('one');
  await settle();
  assert.equal(chat.mode, 'read');
  assert.match(notices(chat)[0], /Assisted is not available, and this chat is in Read only\.$/);
  chat.setMode('assisted');
  assert.equal(chat.mode, 'read');
  assert.match(notices(chat)[1], /Assisted is not available/);
});

// ---------- what the terminal gets ----------

const LOST = /^In the terminal, this session runs with Allow All permissions\. Using Assisted here changes that/;
const KEPT = /^In the terminal, this session runs with (Allow All|Assisted) permissions\. Here, .* The terminal keeps its setting\.$/;

for (const [own, log, note] of [['manual', 'manual'], ['assisted', 'assisted', KEPT], ['allow-all', 'manual', LOST]]) {
  test(`a session in ${own} in the terminal comes back there in ${log}, after another mode was picked here or the chat ended`, async () => {
    for (const how of ['another mode', 'End chat', 'End chat during the turn']) {
      const child = fakeRuntime(own);
      const { chat } = await chatting(child);
      assert.deepEqual([child.state.mode, child.state.log], ['assisted', 'assisted']);
      // One the terminal has in Assisted is left as it is: setting it would add a record to its log.
      assert.deepEqual(child.modes(), own === 'assisted' ? ['getMode', 'configure', 'send'] : own === 'manual' ? [...ON, 'send'] : ['getMode', 'clearResumeEscalation', ...ON, 'send']);
      const before = notices(chat);
      assert.equal(before.length, own === 'allow-all' ? 1 : 0, before.join());
      if (how !== 'End chat during the turn') await endTurn(child);
      if (how === 'another mode') {
        chat.setMode('ask');
      } else {
        void chat.end();
      }
      await settle();
      assert.deepEqual([child.state.mode, child.state.log], ['manual', log], how);
      if (how === 'another mode') {
        assert.match(notices(chat).join() || 'none', note ?? /^none$/);
        await turn(chat, child, 'two');
        assert.deepEqual(child.modes().slice(-2), ['getMode', 'send']);
      } else if (how === 'End chat') {
        assert.equal(child.modes().at(-1), 'detach', 'the mode is put back before the session is let go');
      }
    }
  });
}

test('a session in Allow All used in Ask me first, then in Assisted: the tab says each once', async () => {
  const child = fakeRuntime('allow-all');
  const { chat } = await chatting(child, { mode: 'ask' });
  assert.equal(child.state.log, 'allow-all');
  assert.match(notices(chat)[0], KEPT);
  chat.setMode('assisted');
  await settle();
  assert.match(notices(chat)[1], LOST);
  chat.setMode('ask');
  chat.setMode('assisted');
  chat.setMode('read');
  await settle();
  assert.deepEqual([notices(chat).length, child.state.mode, child.state.log], [2, 'manual', 'manual']);
});

test('a Copilot CLI that exited in Assisted: the next one puts Manual back, or stays in Assisted as picked', async () => {
  for (const mode of ['ask', 'assisted']) {
    const state = { log: 'manual' };
    const procs = [];
    const { chat } = open(() => (procs.push(fakeRuntime('manual', {}, state)), procs.at(-1)));
    await turn(chat, { event: (e) => procs[0].event(e) });
    procs[0].emit('exit', 1, null);
    await settle();
    chat.setMode(mode);
    chat.send('two');
    await settle();
    assert.equal(procs[1].modes().at(-1), 'send', mode);
    assert.deepEqual([state.mode, state.log], mode === 'ask' ? ['manual', 'manual'] : ['assisted', 'assisted']);
    assert.ok(!notices(chat).some((n) => n.startsWith('In the terminal')), 'it was not the mode the terminal gave it');
    void chat.end();
    procs[1].event({ type: 'user.message', id: 'rec-two', data: { content: 'two' } });
    await endTurn(procs[1]);
    assert.equal(state.log, 'manual', mode);
  }
});

const STILL = /^Copilot CLI ended before it could take this session out of Assisted, so the session still runs with Assisted permissions in the terminal\./;
const HERE = /Your next message here changes that\. You can also type \/permissions manual there\.$/;
const THERE = /To change that, type \/permissions manual there\.$/;
/** A chat in Assisted, its turn over, whose process is then gone; `left` has what it says once it has ended. */
async function crashed(own = 'manual', opts = {}) {
  const state = { log: own };
  const procs = [];
  const left = [];
  const made = open(() => (procs.push(fakeRuntime(own, {}, state)), procs.at(-1)), { onLeft: (t) => left.push(t), ...opts });
  await turn(made.chat, { event: (e) => procs[0].event(e) });
  await endTurn(procs[0]);
  procs[0].emit('exit', null, 'SIGKILL');
  await settle();
  return { ...made, procs, state, left, still: () => notices(made.chat).filter((n) => STILL.test(n)) };
}

test('Copilot CLI gone in Assisted, then another mode picked: the tab says once that the terminal still has Assisted', async () => {
  const { chat, procs, state, left, still } = await crashed();
  assert.deepEqual([notices(chat), chat.leftInAssisted], [[], true], 'nothing while Assisted is picked');
  for (const mode of ['ask', 'assisted', 'read', 'all', 'ask']) chat.setMode(mode);
  assert.equal(still().length, 1);
  assert.match(still()[0], HERE);
  assert.deepEqual([procs.length, state.log, chat.leftInAssisted], [1, 'assisted', false], 'no process is started for it');
  chat.send('two');
  await settle();
  procs[1].event({ type: 'user.message', id: 'rec-two', data: { content: 'two' } });
  await endTurn(procs[1]);
  assert.deepEqual([state.log, notices(chat)], ['manual', []], 'the next message put it back');
  procs[1].emit('exit', 1, null);
  chat.setMode('edits');
  await chat.end();
  assert.deepEqual([notices(chat), left], [[], []]);
});

test('Copilot CLI gone in Assisted, then the chat ended: what the tab is told after the chat says so, once', async () => {
  const { chat, procs, left } = await crashed();
  await chat.end();
  await chat.end();
  assert.equal(left.length, 1);
  assert.match(left[0], STILL);
  assert.match(left[0], THERE);
  assert.deepEqual([procs.length, notices(chat)], [1, []]);

  const picked = await crashed();
  picked.chat.setMode('ask');
  await picked.chat.end();
  assert.deepEqual([picked.still().length, picked.left], [1, []], 'said already');
});

test('nothing is said of a session that was in Assisted in the terminal already, or of one that no message started', async () => {
  const { chat, left, still } = await crashed('assisted');
  chat.setMode('ask');
  await chat.end();
  assert.deepEqual([still(), left], [[], []]);

  const child = fakeRuntime();
  const made = open(child, { sessionId: undefined, onLeft: (t) => left.push(t) });
  made.chat.send('one');
  await settle();
  assert.equal(child.state.log, 'assisted');
  child.emit('exit', 1, null);
  await settle();
  made.chat.setMode('ask');
  await made.chat.end();
  assert.deepEqual([notices(made.chat).filter((n) => STILL.test(n)), left], [[], []]);
});

test('Copilot CLI goes while it is being taken out of Assisted, or once the chat has ended: that is said as it goes', async () => {
  for (const how of ['another mode', 'End chat', 'End chat during the turn']) {
    const left = [];
    const { chat, child } = await chatting(fakeRuntime(), { onLeft: (t) => left.push(t) });
    if (how !== 'End chat during the turn') await endTurn(child);
    child.replies[SET] = 'hang';
    if (how === 'another mode') chat.setMode('ask');
    else void chat.end();
    await settle();
    const said = () => [...notices(chat).filter((n) => STILL.test(n)), ...left];
    assert.deepEqual(said(), [], `${how}: its process is still there`);
    child.emit('exit', 1, null);
    await settle();
    assert.equal(said().length, 1, how);
    assert.match(said()[0], how === 'another mode' ? HERE : THERE);
    assert.equal(left.length, how === 'another mode' ? 0 : 1);
  }
});

test('Copilot CLI goes while Assisted is still being turned on: that is said, whether another mode is picked or the chat ends', async () => {
  for (const how of ['End chat', 'another mode', 'another mode, picked after it is gone']) {
    const left = [];
    const { chat, child } = await chatting(fakeRuntime(), { mode: 'ask', onLeft: (t) => left.push(t) });
    await endTurn(child);
    child.replies[SET] = 'hang';
    chat.setMode('assisted');
    await settle();
    assert.equal(child.modes().at(-1), 'setMode assisted', 'asked, and not answered');
    const later = how.endsWith('gone');
    if (how === 'End chat') void chat.end();
    else if (!later) chat.setMode('ask');
    await settle();
    assert.deepEqual([notices(chat), left], [[], []], `${how}: its process is still there`);
    child.emit('exit', 1, null);
    await settle();
    if (later) chat.setMode('ask');
    const said = [...notices(chat).filter((n) => STILL.test(n)), ...left];
    assert.equal(said.length, 1, how);
    assert.match(said[0], how === 'End chat' ? THERE : HERE);
    assert.equal(left.length, how === 'End chat' ? 1 : 0);
  }
});

test('nothing is said where Copilot CLI went before Assisted was asked for, or refused it', async () => {
  for (const [how, method] of [['gone before', CONFIGURE], ['refused', SET]]) {
    const { chat, child } = await chatting(fakeRuntime(), { mode: 'ask' });
    await endTurn(child);
    child.replies[method] = how === 'refused' ? { success: false } : 'hang';
    chat.setMode('assisted');
    await settle();
    child.emit('exit', 1, null);
    await settle();
    chat.setMode('ask');
    chat.setMode('read');
    assert.deepEqual(notices(chat).filter((n) => STILL.test(n)), [], how);
  }
});

test('a command left running and a session left in Assisted are told in one go, as the tab has one notice', async () => {
  const left = [];
  const { chat, child, fire } = await chatting(fakeRuntime(), { onLeft: (t) => left.push(t), killTrees: () => new Promise(() => undefined) });
  child.replies['session.tasks.list'] = { tasks: [{ type: 'shell', id: '0', command: 'npm run build', status: 'running', attachmentMode: 'attached', executionMode: 'background', pid: 4000 }] };
  await endTurn(child);
  child.replies[SET] = 'hang';
  void chat.end();
  await settle();
  fire(TASKS_STOP_MS);
  await settle();
  child.emit('exit', 1, null);
  await settle();
  assert.equal(left.length, 1);
  assert.match(left[0], /^This may still be running, .*"npm run build"\. Copilot CLI ended before it could take this session out of Assisted, .*To change that, type \/permissions manual there\.$/);
});

test('a message that did not put the session back: the tab says it again, also where Stop or a failed start ended it', async () => {
  for (const [how, next, fail, says] of [
    ['Stop while it starts', () => fakeRuntime('manual', { connect: 'hang' }), ({ chat }) => chat.interrupt(), HERE],
    ['no copilot', () => { throw new Error('gone'); }, () => undefined, HERE],
    ['a process per message', () => fakeRuntime('manual', { connect: { ok: true, protocolVersion: 99 } }), () => undefined, THERE],
  ]) {
    const { chat, still } = await crashed();
    chat.setMode('ask');
    assert.equal(still().length, 1);
    chat.opts.spawn = next;
    chat.send('two');
    await settle();
    fail({ chat });
    await settle();
    assert.equal(still().length, 1, how);
    assert.match(still()[0], says, how);
  }
});

test('a session that stays in Assisted when it should not is not sent the next message', async () => {
  const child = fakeRuntime();
  const { chat, calls } = await chatting(child);
  await endTurn(child);
  child.replies[SET] = new Error('boom');
  chat.setMode('ask');
  await settle();
  chat.send('two');
  await settle();
  assert.deepEqual(calls.unsent, ['two']);
  assert.match(notices(chat).at(-1), /^Copilot CLI didn't switch this session to the permission button's setting/);
  delete child.replies[SET];
  chat.send('two');
  await settle();
  assert.deepEqual([child.modes().at(-1), child.state.log], ['send', 'manual']);
});

// ---------- the runtime's own request ----------

test('the runtime asks the chat before the judge: yes to a read in the folder of this session, and any other request is not offered', async () => {
  const { chat, child } = await chatting();
  const ask = async (id, permissionRequest, extra = {}, method = 'hostPolicy.preCheck') => {
    child.say({ id, method, params: { sessionId: 'sess-1', requestId: 'r', policyRevision: 1, permissionRequest, ...extra } });
    await settle(4);
    const reply = child.sent.find((m) => m.id === id);
    return reply.result?.decision ?? reply.error.message;
  };
  const read = { kind: 'read', path: path.join(root, 'a.txt') };
  assert.equal(await ask('a', read), 'approve');
  assert.equal(await ask('b', { kind: 'read', path: outside }), 'defer');
  assert.equal(await ask('c', shell()), 'defer');
  assert.equal(await ask('d', read, { sessionId: 'another' }), 'defer');
  assert.equal(await ask('e', read, {}, 'hostPolicy.other'), 'Unhandled method hostPolicy.other');
  chat.interrupt();
  assert.equal(await ask('f', read), 'defer', 'not while the turn is being stopped');
});
