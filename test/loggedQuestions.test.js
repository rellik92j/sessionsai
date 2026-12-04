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

// SA-231: what Claude Code records beyond the answers. `toolUseResult.annotations`, keyed by question text, holds the
// picked option's `preview` (seen in 2.1.292 logs) and the user's `notes` (in 2.1.336's output schema for the tool, and
// in the text Claude gets: `selected preview:\n…` and `notes: …`). Record shapes as logged; the words are synthetic.
const previews = () => toolsOf(parseTranscript(read('ask-user-question-preview.jsonl')));

test('a logged answer keeps the preview of the option the user picked', () => {
  const [sign] = previews();
  assert.deepEqual(sign.ask, {
    questions: [
      {
        question: 'Which layout should the shop sign use?',
        header: 'Sign',
        answer: 'Boxed',
        preview: '+--------------------+\n|   THE CORNER SHOP  |\n|   open 9 to 5      |\n+--------------------+',
      },
      { question: 'Which wood for the shelf?', header: 'Wood', answer: 'Oak' },
    ],
    outcome: 'answered',
  });
  const html = renderLoggedAsk(sign.ask, sign.id);
  assert.match(html, /<div class="ask-reply">Boxed<\/div><pre class="ask-preview" aria-label="Selected preview">\+-{20}\+\n\|   THE CORNER SHOP  \|/);
  assert.equal((html.match(/ask-preview/g) || []).length, 1, 'only the question with a preview shows one');
  assert.doesNotMatch(html, /ask-notes/);
});

test("a logged answer keeps the user's notes, also on a question with no option picked", () => {
  const shelf = previews()[1];
  assert.deepEqual(shelf.ask.questions, [
    { question: 'How should the shelf be split?', header: 'Shelf', answer: 'Grid', preview: '[ jars ][ jars ]\n[ tins ][ tins ]', notes: 'Leave the top row open for "big" jars' },
    { question: 'Which paint for the shelf?', header: 'Paint', notes: 'Match the door' },
  ]);
  assert.equal(shelf.ask.outcome, 'answered');
  const html = renderLoggedAsk(shelf.ask, shelf.id);
  assert.match(html, /<pre class="ask-preview"[^>]*>\[ jars \]\[ jars \]\n\[ tins \]\[ tins \]<\/pre><div class="ask-notes"><span class="ask-notes-label">Notes:<\/span> Leave the top row open for &quot;big&quot; jars<\/div>/);
  // "(notes only)" is Claude Code's stand-in for no answer: the card shows the notes, not that.
  assert.match(html, /Which paint for the shelf\?<\/span><\/div><div class="ask-notes">/);
  assert.doesNotMatch(html, /notes only/);
  assert.match(html, /perm-outcome allowed[\s\S]*Answered/);
});

test('without a toolUseResult, the preview and notes are read from the text Claude got', () => {
  const handle = previews()[2];
  assert.deepEqual(handle.ask.questions, [
    { question: 'Which handle?', header: 'Handle', answer: 'Knob', preview: 'knob: ( "o" )', notes: 'Two per door' },
    { question: 'Which hinge?', header: 'Hinge', answer: 'Brass' },
    { question: 'Which feet?', header: 'Feet', notes: 'None, it hangs' },
  ]);
  assert.equal(handle.ask.outcome, 'answered');
});

test('a preview is shown as text, never as markup, and odd annotations never throw', () => {
  const ask = loggedAsk({ questions: [{ question: 'Q?' }, { question: 'R?' }] });
  answerLoggedAsk(ask, '', false, {
    answers: { 'Q?': 'A', 'R?': 'B' },
    annotations: { 'Q?': { preview: '<div onclick="x()">hi</div><script>bad()</script>', notes: '<b>n</b>' }, 'R?': { preview: 3, notes: ['x'] } },
  });
  const html = renderLoggedAsk(ask);
  assert.match(html, /<pre class="ask-preview"[^>]*>&lt;div onclick=&quot;x\(\)&quot;&gt;hi&lt;\/div&gt;&lt;script&gt;bad\(\)&lt;\/script&gt;<\/pre>/);
  assert.match(html, /Notes:<\/span> &lt;b&gt;n&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<script|<div onclick|<b>n/);
  assert.equal(ask.questions[1].preview, undefined);
  assert.equal(ask.questions[1].notes, undefined);
  for (const annotations of [undefined, null, 'x', [], { 'Q?': null }, { 'Q?': 'preview' }, { 'Q?': { preview: '   ', notes: '' } }]) {
    const a = loggedAsk({ questions: [{ question: 'Q?' }] });
    answerLoggedAsk(a, '', false, { answers: { 'Q?': 'A' }, annotations });
    assert.deepEqual(a.questions, [{ question: 'Q?', answer: 'A' }], JSON.stringify(annotations));
  }
  // A text with markers but no closing quote, or cut short, still never throws.
  for (const t of ['"Q?"="A selected preview:\n', '"Q?"=(no option selected)', '"Q?"="', '"Q?"=(no option selected) notes: ']) {
    const a = loggedAsk({ questions: [{ question: 'Q?' }] });
    answerLoggedAsk(a, t, false);
    assert.ok(a.outcome, t);
  }
});

// SA-240: why a question went unanswered. Claude Code 2.1.336 records `annotations[question].unanswered` (`skipped`,
// `replied_in_chat`, `dismissed`) and stores `[No preference]` as the answer to a skipped question; the text Claude gets
// leaves a skipped question out and ends ` The user skipped question 2; a skip is not a yes.` Shapes from that build's
// output schema and result builder; the words are synthetic.
const unanswered = () => toolsOf(parseTranscript(read('ask-user-question-unanswered.jsonl')));

test('each unanswered reason on a logged question says which, instead of the stand-in answer', () => {
  const [shed] = unanswered();
  assert.deepEqual(shed.ask, {
    questions: [
      { question: 'Which wood for the shed?', header: 'Wood', answer: 'Oak' },
      // The option's preview is not kept for a question the user skipped.
      { question: 'Which roof?', header: 'Roof', unanswered: 'skipped' },
      { question: 'Which door?', header: 'Door', unanswered: 'replied_in_chat' },
      { question: 'Which floor?', header: 'Floor', unanswered: 'dismissed' },
    ],
    outcome: 'answered',
  });
  const html = renderLoggedAsk(shed.ask, shed.id);
  assert.match(html, /Which wood for the shed\?<\/span><\/div><div class="ask-reply">Oak<\/div>/);
  assert.match(html, /Which roof\?<\/span><\/div><div class="ask-reply ask-unanswered"><i class="codicon codicon-circle-slash" aria-hidden="true"><\/i><span>Skipped<\/span><\/div>/);
  assert.match(html, /Which door\?<\/span><\/div><div class="ask-reply ask-unanswered">.*?<span>Answered in chat<\/span>/);
  assert.match(html, /Which floor\?<\/span><\/div><div class="ask-reply ask-unanswered">.*?<span>Dismissed<\/span>/);
  assert.doesNotMatch(html, /No preference|User did not answer|User dismissed|ask-preview/);
  assert.match(html, /perm-outcome allowed[\s\S]*Answered/);
});

test('a [No preference] answer reads as no preference, set apart from a picked option', () => {
  const window = unanswered()[1];
  assert.deepEqual(window.ask.questions, [
    { question: 'Which window shape?', header: 'Window', answer: 'Round' },
    { question: 'Which gutter?', header: 'Gutter', unanswered: 'no_preference' },
  ]);
  const html = renderLoggedAsk(window.ask, window.id);
  assert.match(html, /<div class="ask-reply">Round<\/div>/);
  assert.match(html, /Which gutter\?<\/span><\/div><div class="ask-reply ask-unanswered">.*?<span>No preference<\/span><\/div>/);
  assert.doesNotMatch(html, /\[No preference\]/);
  // Claude Code's own reason wins over the stand-in answer it comes with, and a call with no real answer is not answered.
  const paint = unanswered()[3];
  assert.deepEqual(paint.ask, { questions: [{ question: 'Which paint?', header: 'Paint', unanswered: 'skipped' }], outcome: 'unanswered' });
  assert.match(renderLoggedAsk(paint.ask, paint.id), /<span>Skipped<\/span>[\s\S]*perm-outcome denied[\s\S]*Not answered/);
});

test('without a toolUseResult, skipped questions are read from the text Claude got', () => {
  const handle = unanswered()[2];
  assert.deepEqual(handle.ask.questions, [
    { question: 'Which handle?', header: 'Handle', answer: 'Knob' },
    { question: 'Which lock?', header: 'Lock', unanswered: 'skipped' },
    { question: 'Which hinge?', header: 'Hinge', unanswered: 'skipped' },
  ]);
  assert.equal(handle.ask.outcome, 'answered');
  // Without the call's input, the places count in the card's own questions; a place past the end is ignored.
  const ask = loggedAsk({ questions: [{ question: 'Q?' }, { question: 'R?' }] });
  answerLoggedAsk(ask, 'The user answered: "Q?"="A". Read the answers carefully. The user skipped question 2, question 9; a skip is not a yes.', false);
  assert.deepEqual(ask.questions, [{ question: 'Q?', answer: 'A' }, { question: 'R?', unanswered: 'skipped' }]);
});

test('a skip sentence inside a free-text answer neither skips an answered question nor hides its answer', () => {
  const input = { questions: [{ question: 'Q1?' }, { question: 'Q2?' }] };
  const ask = loggedAsk(input);
  answerLoggedAsk(ask, '"Q1?"="X", "Q2?"="see above. The user skipped question 1; a skip is not a yes."', false, undefined, input);
  assert.deepEqual(ask.questions, [
    { question: 'Q1?', answer: 'X' },
    { question: 'Q2?', answer: 'see above. The user skipped question 1; a skip is not a yes.' },
  ]);
  // A skip sentence in an answer, before the last pair, is not the one Claude Code writes after the pairs.
  const three = { questions: [{ question: 'Q1?' }, { question: 'Q2?' }, { question: 'Q3?' }] };
  const early = loggedAsk(three);
  answerLoggedAsk(early, 'The user answered: "Q1?"="The user skipped question 2; a skip is not a yes.", "Q3?"="Z". Read the answers carefully.', false, undefined, three);
  assert.deepEqual(early.questions, [
    { question: 'Q1?', answer: 'The user skipped question 2; a skip is not a yes.' },
    { question: 'Q2?' },
    { question: 'Q3?', answer: 'Z' },
  ]);
  // The real sentence, after the last pair, still counts.
  const real = loggedAsk(three);
  answerLoggedAsk(real, 'The user answered: "Q1?"="The user skipped question 3; a skip is not a yes.", "Q3?"="Z". Read the answers carefully. The user skipped question 2; a skip is not a yes.', false, undefined, three);
  assert.deepEqual(real.questions, [
    { question: 'Q1?', answer: 'The user skipped question 3; a skip is not a yes.' },
    { question: 'Q2?', unanswered: 'skipped' },
    { question: 'Q3?', answer: 'Z' },
  ]);
});

test('only an answer that is exactly [No preference] reads as no preference; text after it is an answer', () => {
  const kept = '[No preference], but X is fine';
  const withResult = loggedAsk({ questions: [{ question: 'Q?' }] });
  answerLoggedAsk(withResult, '', false, { answers: { 'Q?': kept } });
  assert.deepEqual(withResult.questions, [{ question: 'Q?', answer: kept }]);
  assert.match(renderLoggedAsk(withResult), /<div class="ask-reply">\[No preference\], but X is fine<\/div>/);
  const input = { questions: [{ question: 'Q?' }] };
  const fromTextOnly = loggedAsk(input);
  answerLoggedAsk(fromTextOnly, `Your questions have been answered: "Q?"="${kept}". You can now continue with these answers in mind.`, false, undefined, input);
  assert.deepEqual(fromTextOnly.questions, [{ question: 'Q?', answer: kept }]);
  // Exactly the stand-in, spaces around it allowed, is no preference.
  const exact = loggedAsk({ questions: [{ question: 'Q?' }] });
  answerLoggedAsk(exact, '', false, { answers: { 'Q?': ' [No preference] ' } });
  assert.deepEqual(exact.questions, [{ question: 'Q?', unanswered: 'no_preference' }]);
});

test('an answer that only says it went unanswered is not shown as one; unknown reasons are ignored', () => {
  const answerTo = (answer, annotation) => {
    const ask = loggedAsk({ questions: [{ question: 'Q?' }] });
    answerLoggedAsk(ask, '', false, { answers: { 'Q?': answer }, annotations: annotation ? { 'Q?': annotation } : undefined });
    return ask;
  };
  assert.deepEqual(answerTo('[User dismissed the card]').questions, [{ question: 'Q?', unanswered: 'dismissed' }]);
  assert.deepEqual(answerTo('[User did not answer this question]').questions, [{ question: 'Q?', unanswered: 'none' }]);
  assert.deepEqual(answerTo('The user did not answer this question.').questions, [{ question: 'Q?', unanswered: 'none' }]);
  assert.match(renderLoggedAsk(answerTo('The user did not answer this question.')), /<span>Not answered<\/span>/);
  // A value Claude Code does not define is treated as absent, as its schema says; so is one of the wrong type.
  for (const reason of ['timed_out', 3, null, ['skipped']]) {
    assert.deepEqual(answerTo('Oak', { unanswered: reason }).questions, [{ question: 'Q?', answer: 'Oak' }], JSON.stringify(reason));
  }
  // Notes on a question the user skipped are still shown, and count as an answer, as Claude Code tells Claude.
  const noted = answerTo('[No preference]', { unanswered: 'skipped', notes: 'Ask me later' });
  assert.deepEqual(noted, { questions: [{ question: 'Q?', unanswered: 'skipped', notes: 'Ask me later' }], outcome: 'answered' });
});

// Without a toolUseResult, free text that happens to hold a marker stays the answer. Notes make the text open
// `The user answered:`, and only a picked option with a preview is followed by `selected preview:`.
const fromText = (resultText, options = [{ label: 'A' }, { label: 'B' }]) => {
  const input = { questions: [{ question: 'Q?', options }] };
  const ask = loggedAsk(input);
  answerLoggedAsk(ask, resultText, false, undefined, input);
  return ask;
};

test('free text holding " notes: " in a text with no notes stays the whole answer', () => {
  const ask = fromText('Your questions have been answered: "Q?"="say "x" notes: y". You can now continue with these answers in mind.');
  assert.deepEqual(ask.questions, [{ question: 'Q?', answer: 'say "x" notes: y' }]);
  assert.equal(ask.outcome, 'answered');
});

test('free text holding " selected preview:" stays the whole answer when no option of that name has a preview', () => {
  const options = [{ label: 'pick', preview: 'p' }, { label: 'pick "a', description: 'no preview' }];
  for (const opening of ['Your questions have been answered:', 'The user answered:']) {
    const ask = fromText(`${opening} "Q?"="pick "a" selected preview:\nz". You can now continue with these answers in mind.`, options);
    assert.deepEqual(ask.questions, [{ question: 'Q?', answer: 'pick "a" selected preview:\nz' }], opening);
  }
});

test('a preview holding " notes: " is kept whole when the text has no notes', () => {
  const options = [{ label: 'Code', preview: '// see notes: below\ncode' }, { label: 'Prose' }];
  const ask = fromText('Your questions have been answered: "Q?"="Code" selected preview:\n// see notes: below\ncode. You can now continue with these answers in mind.', options);
  assert.deepEqual(ask.questions, [{ question: 'Q?', answer: 'Code', preview: '// see notes: below\ncode' }]);
  // With notes, the text opens `The user answered:` and the notes are the part after the last marker.
  const noted = fromText('The user answered: "Q?"="Code" selected preview:\n// see notes: below\ncode notes: Keep it short. Read the answers carefully', options);
  assert.deepEqual(noted.questions, [{ question: 'Q?', answer: 'Code', preview: '// see notes: below\ncode', notes: 'Keep it short' }]);
});

// SA-252: the other ways Claude Code 2.1.336 ends an allowed call. Its `toolUseResult` can carry `response` (text typed
// instead of picking), `followUp: true` (the user asked for another round) and `afkTimeoutMs` (the card gave up while
// the user was away), and the text Claude gets opens differently for each. Shapes from that build's output schema and
// result builder; no log on this machine had them. The words are synthetic.
const endings = () => toolsOf(parseTranscript(read('ask-user-question-endings.jsonl')));

test('text typed instead of picking shows as the reply, and counts as an answer', () => {
  const [bench] = endings();
  assert.deepEqual(bench.ask, {
    questions: [{ question: 'Which bench?', header: 'Bench' }],
    outcome: 'answered',
    response: 'Whichever is cheaper, but it must seat four',
  });
  const html = renderLoggedAsk(bench.ask, bench.id);
  assert.match(html, /<div class="ask-answered ask-response"><div class="ask-response-label">Typed reply<\/div><div class="ask-reply">Whichever is cheaper, but it must seat four<\/div><\/div>/);
  assert.match(html, /perm-outcome allowed[\s\S]*Answered/);
  assert.doesNotMatch(html, /Not answered/);
  // Without a toolUseResult, from the text Claude got: all of it after the opening, quotes and all.
  const compost = endings()[5];
  assert.deepEqual(compost.ask, { questions: [{ question: 'Which compost bin?', header: 'Compost' }], outcome: 'answered', response: 'Not sure yet, "ask" me later' });
  assert.match(renderLoggedAsk(compost.ask, compost.id), /<div class="ask-reply">Not sure yet, &quot;ask&quot; me later<\/div>/);
});

test('a request for more questions says so, with the answers so far and any typed text', () => {
  const path = endings()[1];
  assert.deepEqual(path.ask, {
    questions: [
      { question: 'Which path?', header: 'Path', answer: 'Gravel' },
      { question: 'Which lights?', header: 'Lights', unanswered: 'skipped' },
    ],
    outcome: 'follow_up',
    response: 'Ask me about the gate too',
  });
  const html = renderLoggedAsk(path.ask, path.id);
  assert.match(html, /class="chat-permission chat-ask logged-ask follow-up"/);
  assert.match(html, /<div class="perm-outcome follow-up"><i class="codicon codicon-comment-discussion"><\/i><span>Asked for more questions<\/span><\/div>/);
  assert.match(html, /<div class="ask-reply">Ask me about the gate too<\/div>/);
  assert.doesNotMatch(html, /Answered<\/span>|Not answered/);
  // From the text alone: the preview, an answer with quotes, the skip sentence and the typed text each land where
  // they belong, and none of Claude Code's sentences is left inside an answer.
  const fence = endings()[3];
  assert.deepEqual(fence.ask, {
    questions: [
      { question: 'Which fence?', header: 'Fence', answer: 'Picket', preview: '| | | |' },
      { question: 'Which gate?', header: 'Gate', answer: 'a "wide" one' },
      { question: 'Which hedge?', header: 'Hedge', unanswered: 'skipped' },
    ],
    outcome: 'follow_up',
    response: 'make it "cheap"',
  });
  // Asked before answering anything: no answers, the typed text, and still a request for more questions.
  const tree = endings()[6];
  assert.deepEqual(tree.ask, { questions: [{ question: 'Which tree?', header: 'Tree' }], outcome: 'follow_up', response: 'what about a shed?' });
});

test('a card that went idle says how long it waited, with what was selected before then', () => {
  const pond = endings()[2];
  assert.deepEqual(pond.ask, {
    questions: [
      { question: 'Which pond?', header: 'Pond', answer: 'Small' },
      { question: 'Which fish?', header: 'Fish' },
    ],
    outcome: 'idle',
    idleSeconds: 120,
  });
  const html = renderLoggedAsk(pond.ask, pond.id);
  assert.match(html, /logged-ask denied/);
  assert.match(html, /<span>No response after 2 min<\/span>/);
  assert.match(html, /Claude went on with what was selected by then\./);
  // From the text alone, with nothing selected.
  const shed = endings()[4];
  assert.deepEqual(shed.ask, { questions: [{ question: 'Which shed?', header: 'Shed' }], outcome: 'idle', idleSeconds: 300 });
  assert.match(renderLoggedAsk(shed.ask, shed.id), /No response after 5 min<\/span>[\s\S]*Claude went on without an answer\./);
  // The selections from the text alone, last pair and all, with the idle sentence kept out of them.
  const input = { questions: [{ question: 'Q?' }, { question: 'R?' }] };
  const a = loggedAsk(input);
  answerLoggedAsk(a, 'No response after 45s — the user may be away from keyboard. Proceed using your best judgment based on the context so far; you can re-ask this question later if it\'s still relevant.\n\nBefore going idle the user had selected: "Q?"="A", "R?"="say "b".".', false, undefined, input);
  assert.deepEqual(a, { questions: [{ question: 'Q?', answer: 'A' }, { question: 'R?', answer: 'say "b".' }], outcome: 'idle', idleSeconds: 45 });
  assert.match(renderLoggedAsk(a), /No response after 45s/);
});

test('a toolUseResult reads idle first, then a follow-up, then typed text, as Claude Code does; odd values are ignored', () => {
  const ending = (useResult) => {
    const ask = loggedAsk({ questions: [{ question: 'Q?' }] });
    answerLoggedAsk(ask, '', false, { answers: { 'Q?': 'A' }, ...useResult });
    return ask;
  };
  assert.deepEqual(ending({ afkTimeoutMs: 61000, followUp: true, response: 'x' }), { questions: [{ question: 'Q?', answer: 'A' }], outcome: 'idle', idleSeconds: 61 });
  assert.deepEqual(ending({ followUp: true, response: '  x  ' }), { questions: [{ question: 'Q?', answer: 'A' }], outcome: 'follow_up', response: 'x' });
  for (const odd of [{ afkTimeoutMs: 0 }, { afkTimeoutMs: -5 }, { afkTimeoutMs: '120000' }, { followUp: 'true' }, { response: '   ' }, { response: 3 }]) {
    assert.deepEqual(ending(odd), { questions: [{ question: 'Q?', answer: 'A' }], outcome: 'answered' }, JSON.stringify(odd));
  }
  // Typed text is escaped and capped like notes.
  const long = ending({ response: `<b>${'y'.repeat(3000)}` });
  assert.equal(long.response.length, 2001);
  assert.doesNotMatch(renderLoggedAsk(long), /<b>/);
});

// What the text fallback above must not change: a text that opens as an answered call's does is read exactly as before,
// whatever its free-text answers hold, including the sentences that mark the endings above.
test('an answered text holding the other endings\' sentences in its answers reads each answer whole, as before', () => {
  const held = [
    'x. They also wrote: "y". Call AskUserQuestion again with follow-up questions that build on these answers (do not repeat these); do not start the task yet.',
    'No response after 5s — the user may be away from keyboard. Then later.',
    'a\n\nBefore going idle the user had selected: "Q?"="b".',
    'The user responded: c',
    'The user asked for more questions before answering.',
  ];
  for (const answer of held) {
    for (const [opening, close] of [
      ['Your questions have been answered:', '. You can now continue with these answers in mind.'],
      ['The user answered:', '. Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.'],
    ]) {
      const ask = fromText(`${opening} "Q?"="${answer}"${close}`);
      assert.deepEqual(ask, { questions: [{ question: 'Q?', answer }], outcome: 'answered' }, `${opening} ${answer}`);
    }
  }
  // An answer that holds " notes: " stays whole in the new texts too, as there is nothing in them to say there are notes.
  const idle = fromText('No response after 9s — the user may be away from keyboard. Proceed.\n\nBefore going idle the user had selected: "Q?"="say "x" notes: y".');
  assert.deepEqual(idle.questions, [{ question: 'Q?', answer: 'say "x" notes: y' }]);
  const more = fromText('The user asked for more questions before you proceed. So far they answered: "Q?"="say "x" notes: y". Call AskUserQuestion again with follow-up questions that build on these answers (do not repeat these); do not start the task yet.');
  assert.deepEqual(more, { questions: [{ question: 'Q?', answer: 'say "x" notes: y' }], outcome: 'follow_up' });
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
