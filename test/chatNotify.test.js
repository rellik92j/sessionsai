// What a Chat here notification is about (src/chatNotify.ts): each finished turn and each waiting card once.
const test = require('node:test');
const assert = require('node:assert/strict');
const { attentionMessage, chatAttention } = require('../out/chatNotify');

const card = (requestId, toolName = 'Bash', state = 'pending') => ({ kind: 'permission', id: 1, requestId, toolName, input: {}, state });
const status = (lastTurn) => ({ running: true, busy: !lastTurn, queued: 0, mode: 'ask', lastTurn });

test('a waiting card is news once, by its request id; several at once are one event', () => {
  const chat = {};
  let r = chatAttention(undefined, chat, status(), [card('q1'), card('q2')]);
  assert.deepEqual(r.events, [{ kind: 'card', tool: 'Bash', count: 2 }]);
  r = chatAttention(r.seen, chat, status(), [card('q1'), card('q2')]);
  assert.deepEqual(r.events, [], 'the same cards again');
  r = chatAttention(r.seen, chat, status(), [card('q1', 'Bash', 'allowed'), card('q2'), card('q3', 'ExitPlanMode')]);
  assert.deepEqual(r.events, [{ kind: 'card', tool: 'ExitPlanMode', count: 1 }]);
  r = chatAttention(r.seen, chat, status(), [card('q9', 'Bash', 'denied')]);
  assert.deepEqual(r.events, [], 'an answered card is no news');
});

test('a finished turn is news once; a stopped one never; a new chat starts afresh', () => {
  const chat = {};
  const t1 = { durationMs: 5 };
  let r = chatAttention(undefined, chat, status(), []);
  assert.deepEqual(r.events, []);
  r = chatAttention(r.seen, chat, status(t1), []);
  assert.deepEqual(r.events, [{ kind: 'turn', error: false }]);
  r = chatAttention(r.seen, chat, status(t1), []);
  assert.deepEqual(r.events, [], 'the same turn again');
  r = chatAttention(r.seen, chat, status({ error: true }), []);
  assert.deepEqual(r.events, [{ kind: 'turn', error: true }]);
  r = chatAttention(r.seen, chat, status({ interrupted: true }), []);
  assert.deepEqual(r.events, [], 'Stop');
  const seenCards = chatAttention(r.seen, chat, status(), [card('q1')]).seen;
  r = chatAttention(seenCards, {}, status(), [card('q1')]);
  assert.deepEqual(r.events, [{ kind: 'card', tool: 'Bash', count: 1 }], 'a new process reuses request ids');
});

test('the message names the speaker, what happened and the session', () => {
  assert.equal(attentionMessage({ kind: 'turn', error: false }, 'Claude', 'Fix the build'), 'Claude finished replying in "Fix the build".');
  assert.equal(attentionMessage({ kind: 'turn', error: true }, 'Copilot', 'Fix the build'), `Copilot's reply in "Fix the build" ended with an error.`);
  assert.equal(attentionMessage({ kind: 'card', tool: 'Bash', count: 3 }, 'Claude', 'T'), 'Claude wants to use Bash in "T" (and 2 more requests).');
  assert.equal(attentionMessage({ kind: 'card', tool: 'ExitPlanMode', count: 1 }, 'Claude', 'T'), 'Claude has a plan for you to approve in "T".');
  assert.equal(attentionMessage({ kind: 'card', tool: 'AskUserQuestion', count: 2 }, 'Claude', 'T'), 'Claude has a question for you in "T" (and 1 more request).');
  assert.match(attentionMessage({ kind: 'turn', error: false }, 'Claude', 'x'.repeat(100)), /in "x{59}…"/);
});
