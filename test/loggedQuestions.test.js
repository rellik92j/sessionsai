// Claude's questions (AskUserQuestion) in the logged transcript (SA-227): the call's questions with the answers its
// tool result carries, drawn as the chat's answered card, so nothing of an answer is lost once the chat's own card
// has gone. Record shapes from Claude Code 2.1.332 (docs/dev/claude-stream-json.md section 14); the words, ids and
// paths are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { renderLoggedAsk, loggedAsk, answerLoggedAsk } = require('../out/loggedQuestions');

const read = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', name), 'utf8');
const toolsOf = (entries) => entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
const asks = () => toolsOf(parseTranscript(read('ask-user-question.jsonl')));

test('a logged AskUserQuestion keeps its questions and the answers from its toolUseResult', () => {
  const [first] = asks();
  assert.equal(first.name, 'AskUserQuestion');
  assert.deepEqual(first.ask, {
    questions: [
      { question: 'Which colour should the label be?', header: 'Colour', answer: 'Blue' },
      { question: 'Which fruits go in the bowl?', header: 'Fruit', answer: 'Apple, Plums' },
    ],
    outcome: 'answered',
  });
  // The tool result is kept as for any call.
  assert.match(first.result.text, /^Your questions have been answered/);
});

test('a skipped AskUserQuestion (an error result) is not answered, and says what Claude was told', () => {
  const skipped = asks()[1];
  assert.equal(skipped.ask.outcome, 'skipped');
  assert.equal(skipped.ask.questions[0].answer, undefined);
  assert.equal(skipped.ask.told, 'The user chose not to answer these questions. Carry on without the answers, or ask again in plain text if you need them.');
  const html = renderLoggedAsk(skipped.ask, skipped.id);
  assert.match(html, /class="chat-permission chat-ask logged-ask denied"/);
  assert.match(html, /<span class="ask-header">Place<\/span><span class="ask-question">Where should the bowl go\?<\/span>/);
  assert.match(html, /Not answered/);
  assert.match(html, /Claude was told: The user chose not to answer these questions\./);
  assert.doesNotMatch(html, /ask-reply/);
  assert.doesNotMatch(html, /data-ask-call/, 'only a call with no result yet is marked for the page to hide');
});

test('without a toolUseResult the answers are read from the text Claude got, quotes and all', () => {
  const older = asks()[2];
  assert.deepEqual(
    older.ask.questions.map((q) => [q.question, q.answer]),
    [
      ['Which size?', 'Large, with "handles"'],
      ['Which shape?', 'Round'],
    ],
  );
  assert.equal(older.ask.outcome, 'answered');
});

test('a call allowed with no answers, one with no question to show, and one with no result yet', () => {
  const [, , , none, odd, open] = asks();
  assert.equal(none.ask.outcome, 'unanswered');
  assert.match(renderLoggedAsk(none.ask, none.id), /Not answered/);
  // An input with no question the card can show stays an ordinary tool call.
  assert.equal(odd.ask, undefined);
  assert.equal(odd.result.isError, true);
  // The log ends before the last call's result: its questions, and no outcome yet.
  assert.deepEqual(open.ask, { questions: [{ question: 'Which day?', header: 'Day' }] });
  const html = renderLoggedAsk(open.ask, open.id);
  assert.match(html, /logged-ask pending" data-ask-call="toolu_01AskFixture00000000006"/);
  assert.match(html, /No answer recorded/);
});

test('the logged card shows each question with its answer, as the chat card does once answered', () => {
  const [first] = asks();
  const html = renderLoggedAsk(first.ask, first.id);
  assert.match(html, /Claude asked 2 questions/);
  assert.match(html, /<span class="ask-question">Which colour should the label be\?<\/span><\/div><div class="ask-reply">Blue<\/div>/);
  assert.match(html, /<div class="ask-reply">Apple, Plums<\/div>/);
  assert.match(html, /perm-outcome allowed[\s\S]*Answered/);
  assert.doesNotMatch(html, /<input|<button/, 'nothing to answer in the transcript');
  assert.doesNotMatch(html, /&quot;questions&quot;/, 'no raw JSON');
});

test('text in questions and answers is escaped; odd shapes never throw', () => {
  const ask = loggedAsk({ questions: [{ question: '<b>Bold?</b>', header: ' ' }, { question: '' }, null, 'x'] });
  assert.deepEqual(ask, { questions: [{ question: '<b>Bold?</b>' }] });
  answerLoggedAsk(ask, '', false, { answers: { '<b>Bold?</b>': ['<i>yes</i>', 'no', 3] } });
  assert.equal(ask.questions[0].answer, '<i>yes</i>, no');
  const html = renderLoggedAsk(ask);
  assert.match(html, /&lt;b&gt;Bold\?&lt;\/b&gt;/);
  assert.match(html, /&lt;i&gt;yes&lt;\/i&gt;, no/);
  assert.equal(loggedAsk(undefined), undefined);
  assert.equal(loggedAsk({ questions: 'none' }), undefined);
  for (const useResult of [undefined, null, 'Error: x', [], { answers: 'x' }, { answers: null }]) {
    const a = loggedAsk({ questions: [{ question: 'Q?' }] });
    answerLoggedAsk(a, 'no answers here', false, useResult);
    assert.equal(a.outcome, 'unanswered', JSON.stringify(useResult));
  }
});
