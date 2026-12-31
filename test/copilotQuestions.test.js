// Copilot CLI's questions to the user (`ask_user`, SA-746): a form as the card's questions, the page's picks as the form's
// content, how a waiting question ends, and the question and its answer read back from the log. The shapes are those of
// Copilot CLI 1.0.129 (test/fixtures/copilot-runtime/question.json, test/fixtures/copilot-cli-questions); texts are synthetic.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { FrameReader, frame } = require('../out/copilotRuntime');
const { CopilotChat } = require('../out/copilotChat');
const { copilotForm, formReply, loggedCopilotAsk, answerCopilotAsk } = require('../out/copilotQuestions');
const { parseCopilotTranscript: parseTranscript } = require('../out/copilotCliParser');
const { renderLoggedAsk } = require('../out/loggedQuestions');
const { renderLive, COPILOT_SPEAKER } = require('../out/chatView');
const { attentionMessage } = require('../out/chatNotify');

const fixture = (...p) => fs.readFileSync(path.join(__dirname, 'fixtures', ...p), 'utf8');
const { turn } = JSON.parse(fixture('copilot-runtime', 'question.json'));
const asked = turn.find((e) => e.type === 'elicitation.requested');
const formOf = (properties, message = 'M') => ({ requestId: 'r', message, requestedSchema: { type: 'object', properties } });

// ---------- the form ----------

test("a form's fields are the card's questions: choice, check boxes, yes or no, number and text, each with its default", () => {
  assert.deepEqual(copilotForm(asked.data), {
    message: 'A few things about the notes tool',
    questions: [
      { id: 'q0', question: 'Storage', options: [{ label: 'JSON file' }, { label: 'SQLite' }], multiSelect: false, help: 'Where the notes are kept', preset: { options: [1] } },
      { id: 'q1', question: 'Features', options: [{ label: 'Tags' }, { label: 'Search' }], multiSelect: true, preset: { options: [0] } },
      { id: 'q2', question: 'Use git?', options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false, text: 'none', preset: { options: [0] } },
      { id: 'q3', question: 'How many', options: [], multiSelect: false, text: 'only' },
      { id: 'q4', question: 'Name', options: [], multiSelect: false, text: 'only', preset: { options: [], other: 'notes' } },
    ],
  });
});

test('plain enums, missing titles, defaults outside the choices and shapes not known: a question all the same, never an error', () => {
  const q = (f) => copilotForm(formOf({ f })).questions[0];
  assert.deepEqual(q({ type: 'string', enum: ['a', 'b'], enumNames: ['Letter A'] }).options, [{ label: 'Letter A' }, { label: 'b' }]);
  assert.deepEqual(q({ type: 'array', items: { type: 'string', enum: ['x'] } }), { id: 'q0', question: 'f', options: [{ label: 'x' }], multiSelect: true });
  assert.deepEqual(q({ type: 'string', enum: ['a'], default: 'mine' }).preset, { options: [], other: 'mine' });
  assert.deepEqual(q({ type: 'boolean', default: false }).preset, { options: [1] });
  assert.deepEqual(q({ type: 'number', default: 3 }).preset, { options: [], other: '3' });
  assert.equal(q({ type: 'string', default: 'x'.repeat(2001) }).preset, undefined, 'one longer than an answer may be would keep the card from being sent');
  for (const odd of [undefined, null, 'x', [], {}, { type: 'object' }, { type: 'string', enum: [] }, { type: 'string', oneOf: [null, {}, { title: 'no value' }] }, { type: 'array' }]) {
    assert.equal(q(odd).text, 'only', JSON.stringify(odd));
    assert.deepEqual(q(odd).options, []);
  }
  for (const none of [undefined, null, {}, { requestedSchema: {} }, { requestedSchema: { properties: [] } }, { message: '  ' }]) {
    assert.deepEqual(copilotForm(none), { questions: [] });
  }
});

test("the page's picks go back as the form's values, and a skipped question's field is left out", () => {
  const picks = [{ options: [0] }, { options: [1, 0], other: ' my own ' }, { options: [1] }, { options: [], other: '3' }, { options: [], skipped: true }];
  assert.deepEqual(formReply(asked.data, picks), {
    content: { storage: 'json', features: ['tags', 'search', 'my own'], git: false, count: 3 },
    answers: { q0: 'JSON file', q1: 'Tags, Search, my own', q2: 'No', q3: '3' },
    skipped: ['q4'],
  });
  const typed = (other) => formReply(formOf({ n: { type: 'number' } }), [{ options: [], other }]).content.n;
  assert.deepEqual(['1.5', '-2', '.5', 'about 3', '0x10', '1e3', '12345678901234567890'].map(typed), [1.5, -2, 0.5, 'about 3', '0x10', '1e3', '12345678901234567890']);
  assert.deepEqual(formReply(formOf({ s: { type: 'string', enum: ['a'] } }), [{ options: [], other: 'b' }]).content, { s: 'b' }, 'text typed in place of a choice');
});

test('two fields with one title keep their own answers, and a field may have any name', () => {
  const data = formOf(JSON.parse('{"a":{"type":"string","title":"Name"},"__proto__":{"type":"string","title":"Name"}}'));
  const reply = formReply(data, [{ options: [], other: 'one' }, { options: [], other: 'two' }]);
  assert.deepEqual(reply.answers, { q0: 'one', q1: 'two' });
  assert.equal(JSON.stringify(reply.content), '{"a":"one","__proto__":"two"}');
});

test('picks that do not fit the form are refused, and so is a form with every question skipped', () => {
  const form = formOf({ c: { type: 'string', enum: ['a', 'b'] }, yes: { type: 'boolean' }, t: { type: 'string' } });
  const good = [{ options: [0] }, { options: [0] }, { options: [], other: 'x' }];
  assert.ok(formReply(form, good));
  const skip = { options: [], skipped: true };
  for (const [why, picks] of [
    ['no list', undefined],
    ['too few', good.slice(1)],
    ['unanswered', [{ options: [] }, good[1], good[2]]],
    ['two for one choice', [{ options: [0, 1] }, good[1], good[2]]],
    ['no such option', [{ options: [2] }, good[1], good[2]]],
    ['text for a yes or no', [good[0], { options: [], other: 'maybe' }, good[2]]],
    ['an option of a text box', [good[0], good[1], { options: [0] }]],
    ['too long', [good[0], good[1], { options: [], other: 'x'.repeat(2001) }]],
    ['skipped and answered', [{ options: [0], skipped: true }, good[1], good[2]]],
    ['all skipped', [skip, skip, skip]],
  ]) {
    assert.equal(formReply(form, picks), undefined, why);
  }
});

// ---------- the chat ----------

const ANSWER = 'session.ui.handlePendingElicitation';
const IDLE = { type: 'assistant.idle', data: {}, id: 'idle', ephemeral: true };

/** A runtime child that answers every request; `replies` by method, an Error for an error. */
function fakeRuntime(replies = {}) {
  let mode = 'manual';
  replies = {
    connect: { ok: true, protocolVersion: 4 },
    'user.settings.get': { settings: { sandbox: { value: { enabled: false }, default: { enabled: false }, isDefault: false } } },
    'session.sandbox.getState': { config: { enabled: false } },
    'session.permissions.getMode': () => ({ mode }),
    'session.permissions.setMode': (p) => ((mode = p.mode), { success: true, mode }),
    'session.permissions.folderTrust.isTrusted': { trusted: false },
    'session.create': (p) => ({ sessionId: p.sessionId }),
    'session.resume': {},
    'session.send': { messageId: 'm' },
    [ANSWER]: { success: true },
    ...replies,
  };
  const child = Object.assign(new EventEmitter(), { requests: [], pid: 777, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const reader = new FrameReader();
  child.stdin = {
    on() {},
    end() {},
    write(s) {
      for (const msg of reader.push(s)) {
        child.requests.push(msg);
        let r = replies[msg.method];
        if (typeof r === 'function') r = r(msg.params);
        const out = r instanceof Error ? { error: { code: r.code, message: r.message } } : { result: r ?? null };
        setImmediate(() => child.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id: msg.id, ...out }))));
      }
      return true;
    },
  };
  child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
  child.event = (event) => child.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', method: 'session.event', params: { event } })));
  child.of = (method) => child.requests.filter((m) => m.method === method).map((m) => m.params);
  /** With the label of who answered, when there is one. */
  child.answers = () => child.of(ANSWER).map((p) => [p.requestId, p.result, ...(p.decisionContext ? [p.decisionContext] : [])]);
  return child;
}

async function settle(n = 30) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

/** A chat in `mode` with a message taken, so that its turn runs. */
async function chatting(mode = 'ask', replies = {}, opts = {}) {
  const child = fakeRuntime(replies);
  const log = [];
  const chat = new CopilotChat({
    sessionId: 'sess-1',
    mode,
    runtime: true,
    launch: () => ({ exe: 'copilot', cwd: path.resolve('/w/proj') }),
    spawn: () => child,
    onChange: () => undefined,
    onUnsent: () => undefined,
    isRunning: () => true,
    log: (l) => log.push(l),
    env: { COPILOT_HOME: path.resolve('/copilot-home') },
    clock: { setTimeout: () => ({}), clearTimeout: () => undefined },
    ...opts,
  });
  chat.send('Set up the notes tool');
  await settle();
  child.event({ type: 'user.message', id: 'rec-u', data: { content: 'Set up the notes tool' } });
  await settle();
  const card = () => chat.live.pieces.find((p) => p.kind === 'permission');
  return { chat, child, log, card };
}
/** The same with the fixture's question waiting on a card. */
async function asking(mode, opts) {
  const made = await chatting(mode, {}, opts);
  turn.slice(0, turn.indexOf(asked) + 1).forEach((e) => made.child.event(e));
  await settle();
  return made;
}
/** What only an answer the user sent on the card is labelled with, as Copilot CLI's judge counts it as their word. */
const BY_THE_USER = { source: 'human_response', outcome: 'prompted_user', surface: 'sdk', responseCapability: 'interactive' };
const PICKS = [{ options: [0] }, { options: [0], other: 'my own' }, { options: [1] }, { options: [], other: '3' }, { options: [], skipped: true }];
const another = (requestId, extra = {}) => ({ type: 'elicitation.requested', id: `ev-${requestId}`, ephemeral: true, data: { ...formOf({ t: { type: 'string', title: 'T' } }), requestId, ...extra } });

test('a session is opened with the form version of ask_user, new or resumed', async () => {
  for (const [sessionId, method] of [['sess-1', 'session.resume'], [undefined, 'session.create']]) {
    const { child } = await chatting('ask', {}, { sessionId });
    const [params, ...more] = child.of(method);
    assert.equal(more.length, 0, method);
    assert.equal(params.requestElicitation, true);
    assert.equal(params.askUserVariant, 'elicitation');
  }
});

test('a Copilot CLI that refuses those options opens the session without them: the message goes, and only the log says so', async () => {
  const refuse = (p) => ('askUserVariant' in p ? Object.assign(new Error('askUserVariant is not known'), { code: -32602 }) : { sessionId: p.sessionId });
  for (const [sessionId, method] of [['sess-1', 'session.resume'], [undefined, 'session.create']]) {
    const { chat, child, log } = await chatting('ask', { [method]: refuse }, { sessionId });
    const [first, second, ...more] = child.of(method);
    assert.equal(more.length, 0, method);
    const { requestElicitation, askUserVariant, sessionId: tried, ...rest } = first;
    assert.deepEqual([requestElicitation, askUserVariant], [true, 'elicitation']);
    const { sessionId: opened, ...plain } = second;
    assert.deepEqual(plain, rest, 'all else is as it was asked for first');
    assert.equal(tried === opened, sessionId !== undefined, 'a new session gets a new id, as the first may be taken');
    assert.equal(child.of('session.send')[0].sessionId, opened);
    assert.deepEqual(chat.live.pieces.filter((p) => p.kind === 'notice'), [], 'no word of it in the tab');
    assert.ok(log.some((l) => /askUserVariant is not known\. Trying without them/.test(l)), log.join('\n'));
  }
});

test('a session that cannot be opened either way fails with its own error', async () => {
  const { chat, child } = await chatting('ask', { 'session.resume': () => new Error('Session not found') });
  assert.equal(child.of('session.resume').length, 2);
  assert.equal(child.of('session.send').length, 0);
  assert.deepEqual(chat.live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text), ['GitHub Copilot CLI: Session not found']);
});

test('a question waits on a card in every permission mode, and its answers go to the session', async () => {
  for (const mode of ['ask', 'assisted', 'read', 'edits', 'all']) {
    const { chat, child, card } = await asking(mode);
    assert.equal(chat.status.awaiting, 1, mode);
    assert.deepEqual(child.answers(), []);
    assert.equal(chat.answer('form-1', true), false, 'it cannot be allowed with no answers');
    assert.equal(chat.denyWithNote('form-1', 'no'), false);
    assert.equal(chat.answerQuestions('other', PICKS), false);
    assert.equal(chat.answerQuestions('form-1', PICKS.slice(1)), false);
    assert.equal(chat.status.awaiting, 1);
    assert.equal(chat.answerQuestions('form-1', PICKS), true);
    assert.equal(chat.answerQuestions('form-1', PICKS), false, 'once');
    await settle();
    assert.deepEqual(child.of(ANSWER), [
      { sessionId: 'sess-1', requestId: 'form-1', result: { action: 'accept', content: { storage: 'json', features: ['tags', 'my own'], git: false, count: 3 } }, decisionContext: BY_THE_USER },
    ]);
    assert.equal(card().state, 'allowed');
    assert.deepEqual(card().skipped, ['q4']);
    assert.equal(chat.status.awaiting, undefined);
  }
});

test('the answered card leaves once the log has the result of its call', async () => {
  const { chat, child, card } = await asking();
  chat.answerQuestions('form-1', PICKS);
  turn.slice(turn.indexOf(asked) + 1).forEach((e) => child.event(e));
  await settle();
  assert.equal(card().state, 'allowed', "the runtime's own word that it is over changes nothing");
  const lines = (events) => events.filter((e) => !e.ephemeral).map((e) => JSON.stringify(e)).join('\n') + '\n';
  chat.live.forget(lines(turn.slice(0, 2)));
  assert.ok(card());
  chat.live.forget(lines(turn));
  assert.equal(card(), undefined);
});

test('Skip cancels the form', async () => {
  const { chat, child, card } = await asking();
  assert.equal(chat.answer('form-1', false), true);
  await settle();
  assert.deepEqual(child.answers(), [['form-1', { action: 'cancel' }]]);
  assert.equal(card().state, 'denied');
  assert.equal(card().why, undefined);
});

test('another permission mode picked while a question waits leaves it waiting, and answers the permission card beside it', async () => {
  const { chat, child } = await asking('ask');
  child.event({ type: 'permission.requested', id: 'p', data: { requestId: 'perm', permissionRequest: { kind: 'shell', toolCallId: 'c', fullCommandText: 'echo', possiblePaths: [] } } });
  await settle();
  assert.equal(chat.status.awaiting, 2);
  for (const mode of ['read', 'all', 'assisted', 'ask', 'edits']) chat.setMode(mode);
  await settle();
  assert.deepEqual(chat.live.pendingPermissions().map((c) => c.requestId), ['form-1']);
  assert.deepEqual(child.answers(), []);
  assert.equal(chat.answerQuestions('form-1', PICKS), true);
});

test('two questions at once wait in order, each with its own answer', async () => {
  const { chat, child } = await asking();
  child.event(another('form-2'));
  await settle();
  assert.equal(chat.status.awaiting, 2);
  assert.equal(chat.answerQuestions('form-2', [{ options: [], other: 'x' }]), false, 'the older one first');
  chat.answer('form-1', false);
  assert.equal(chat.answerQuestions('form-2', [{ options: [], other: 'x' }]), true);
  await settle();
  assert.deepEqual(child.answers(), [['form-1', { action: 'cancel' }], ['form-2', { action: 'accept', content: { t: 'x' } }, BY_THE_USER]]);
});

test('Stop sends no answer, as the abort closes the question, and one that comes meanwhile gets no card', async () => {
  const { chat, child, card } = await asking();
  chat.interrupt();
  child.event(another('late'));
  await settle();
  assert.equal(child.of('session.abort').length, 1);
  assert.deepEqual(child.answers(), []);
  assert.deepEqual([card().state, card().why], ['denied', 'You stopped the turn']);
  assert.equal(chat.status.awaiting, undefined);
});

test('End chat during a turn says that nobody is there, for the waiting question and one that comes later', async () => {
  const { chat, child, card } = await asking();
  void chat.end();
  await settle();
  assert.deepEqual(child.answers(), [['form-1', { action: 'decline' }]]);
  assert.deepEqual([card().state, card().why], ['denied', 'The chat was ended before it was answered.']);
  assert.ok(chat.status.finishing, 'the turn goes on by itself');
  child.event(another('late'));
  await settle();
  assert.deepEqual(child.answers().at(-1), ['late', { action: 'decline' }]);
  assert.equal(chat.status.awaiting, undefined);
});

test('the end of the turn, and Copilot CLI exiting, close a question nobody answered', async () => {
  const ended = await asking();
  ended.child.event(IDLE);
  await settle();
  assert.deepEqual(ended.child.answers(), [['form-1', { action: 'decline' }]]);
  assert.match(ended.card().why, /^The turn ended/);

  const died = await asking();
  died.child.emit('exit', 1, null);
  await settle();
  assert.deepEqual(died.child.answers(), []);
  assert.match(died.card().why, /exited/);
  assert.equal(died.chat.answerQuestions('form-1', PICKS), false);
});

test('a question that is over some other way than on its card closes the card', async () => {
  for (const [action, why] of [['cancel', /stopped first/], ['accept', /outside this chat/]]) {
    const { chat, child, card } = await asking();
    child.event({ type: 'elicitation.completed', id: 'c', ephemeral: true, data: { requestId: 'form-1', action } });
    await settle();
    assert.equal(card().state, 'cancelled');
    assert.match(card().why, why);
    assert.equal(chat.answerQuestions('form-1', PICKS), false);
    assert.deepEqual(child.answers(), []);
  }
});

test("an MCP server's question, one that opens a web page and a subagent's get no card and are declined; a form with no fields is cancelled", async () => {
  const { chat, child } = await chatting('all');
  child.event(another('mcp', { elicitationSource: 'some-server' }));
  child.event(another('url', { mode: 'url', url: 'https://example.com' }));
  child.event({ ...another('sub'), agentId: 'agent-1' });
  child.event({ ...another('empty'), data: { requestId: 'empty', message: 'Ready?' } });
  child.event({ type: 'elicitation.requested', id: 'odd', data: { message: 'no id' } });
  await settle();
  assert.deepEqual(child.answers(), [['mcp', { action: 'decline' }], ['url', { action: 'decline' }], ['sub', { action: 'decline' }], ['empty', { action: 'cancel' }]]);
  assert.equal(chat.status.awaiting, undefined);
});

// ---------- the card ----------

test("a waiting card names Copilot, shows the form's message, help and defaults, and says what Skip does", async () => {
  const { chat } = await asking();
  const html = renderLive(chat.live.pieces, true, [], COPILOT_SPEAKER);
  assert.match(html, /Copilot has 5 questions for you/);
  assert.match(html, /aria-label="Questions from Copilot"/);
  assert.match(html, /<div class="ask-message">A few things about the notes tool<\/div>/);
  assert.match(html, /ask-help">Where the notes are kept</);
  assert.match(html, /data-ask="skip"[^>]*title="Answer nothing: Copilot is told you cancelled the question, and may stop there"/);
  assert.match(html, /title="Send your answers to Copilot, once every question is answered or skipped\."/);
  assert.doesNotMatch(html, /Claude/);
  const q = html.split('<fieldset').slice(1);
  assert.match(q[0], /value="1" data-ask-option checked>/);
  assert.equal((q[0].match(/ checked/g) ?? []).length, 1);
  assert.match(q[1], /type="checkbox"[^>]*value="0" data-ask-option checked>/);
  assert.doesNotMatch(q[2], /data-ask-other|data-ask-text/, 'yes or no has no box of its own');
  assert.match(q[4], /data-ask-text maxlength="2000" value="notes"/);
  assert.doesNotMatch(q[4], /data-ask-other|data-ask-option/);

  chat.answerQuestions('form-1', PICKS);
  const done = renderLive(chat.live.pieces, true, [], COPILOT_SPEAKER);
  assert.match(done, /<div class="ask-reply">Tags, my own<\/div>/);
  assert.match(done, /<span>Skipped<\/span>/);
  assert.match(done, /Answers sent/);
});

test("what a form says is shown as text, never as markup, and a notification calls it a question", async () => {
  const { chat, child } = await chatting();
  const bad = '<img src=x onerror="1">';
  child.event({ ...another('x'), data: { requestId: 'x', ...formOf({ a: { type: 'string', title: bad, description: bad, enum: ['v'], enumNames: [bad], default: `${bad}2` } }, bad) } });
  await settle();
  assert.doesNotMatch(renderLive(chat.live.pieces, true, [], COPILOT_SPEAKER), /<img/);
  assert.equal(attentionMessage({ kind: 'card', tool: 'ask_user', count: 1 }, 'Copilot', 'Notes'), 'Copilot has a question for you in "Notes".');
});

// ---------- the log ----------

const loggedAsks = () => parseTranscript(fixture('copilot-cli-questions', 'events.jsonl')).flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));

test('the transcript has each logged question with its answer: a form answered, in part, with no values, cancelled, and with nobody there', () => {
  const [all, part, none, cancelled, away] = loggedAsks().map((c) => c.ask);
  assert.equal(all.message, 'A few things about the notes tool');
  assert.equal(all.outcome, 'answered');
  assert.deepEqual(all.questions, [
    { question: 'Storage', answer: 'JSON file' },
    { question: 'Features', answer: 'Tags, my own' },
    { question: 'Use git?', answer: 'No' },
    { question: 'How many', answer: '3' },
    { question: 'Name', answer: 'plum' },
  ]);
  assert.deepEqual(part.questions.map((q) => q.answer ?? q.unanswered), ['something else', 'skipped', 'skipped', 'skipped', 'skipped']);
  assert.equal(none.outcome, 'unanswered');
  assert.deepEqual(none.questions.map((q) => q.unanswered), Array(5).fill('skipped'));
  assert.deepEqual([cancelled.outcome, cancelled.told], ['skipped', 'User cancelled the request.']);
  assert.equal(away.outcome, 'skipped');
  const html = renderLoggedAsk(all, 'call_1');
  assert.match(html, /Copilot asked 5 questions/);
  assert.match(html, /<div class="ask-message">A few things about the notes tool<\/div>/);
  assert.match(renderLoggedAsk(cancelled), /Not answered.*Copilot was told: User cancelled the request\./);
  assert.doesNotMatch(html + renderLoggedAsk(away), /Claude/);
});

test('the simple version, as other clients log it: a choice, text with a line break, and a skipped one', () => {
  const [picked, typed, skipped] = loggedAsks().slice(5, 8).map((c) => c.ask);
  assert.deepEqual(picked.questions, [{ question: 'Which store?', answer: 'json' }]);
  assert.deepEqual(typed.questions, [{ question: 'Which store?', answer: 'my own\nsecond line' }]);
  assert.deepEqual([skipped.outcome, skipped.told], ['skipped', 'User skipped question']);
});

test('a question the turn was stopped on has no answer recorded, and its card is the one the page hides while a live one waits', () => {
  const stopped = loggedAsks().at(-1);
  assert.equal(stopped.ask.outcome, undefined);
  assert.match(renderLoggedAsk(stopped.ask, stopped.id), /data-ask-call="call_9".*No answer recorded/);
});

test('an answer with line breaks, titles that start alike, and results that cannot be taken apart', () => {
  const read = (properties, result, isError = false, errorText) => {
    const input = { message: 'M', requestedSchema: { properties } };
    const ask = loggedCopilotAsk(input);
    answerCopilotAsk(ask, input, result, isError, errorText);
    return ask;
  };
  const two = { a: { type: 'string', title: 'Name' }, b: { type: 'string', title: 'Name: short' }, c: { type: 'string', title: 'Name' } };
  const got = read(two, { content: 'x', detailedContent: 'User responded:\nName: one\nand more\nName: short: two\nName: three' });
  assert.deepEqual(got.questions.map((q) => q.answer), ['one\nand more', 'two', 'three']);
  const whole = read(two, { content: 'User responded: a=1, b=2' });
  assert.deepEqual([whole.outcome, whole.response, whole.questions[0].answer], ['answered', 'a=1, b=2', undefined]);
  assert.match(renderLoggedAsk(whole), /<div class="ask-response-label">Reply<\/div>/);
  assert.equal(read(two, 'Something new').response, 'Something new');
  const failed = read(two, undefined, true, 'The user was unable to respond due to an error');
  assert.deepEqual([failed.outcome, failed.told], ['skipped', 'The user was unable to respond due to an error']);
  for (const odd of [undefined, null, 'text', {}, { question: ' ' }, { requestedSchema: 'x' }]) assert.equal(loggedCopilotAsk(odd), undefined);
  assert.deepEqual(loggedCopilotAsk({ message: 'Ready?' }).questions, [{ question: 'Ready?' }]);
});
