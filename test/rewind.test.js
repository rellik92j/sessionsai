const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript, parseSession } = require('../out/sessionParser');
const { collectHandoffFacts, buildHandoff } = require('../out/handoff');
const { isEmptySession } = require('../out/sources');

// A conversation rewind never deletes from the log: the cut turns stay, and the next prompt is parented on the entry
// kept before them. Claude Code follows the new branch only, so the transcript leaves the cut out, with one line where
// it was. Fixtures: record shapes from Claude Code 2.1.337, text, ids and paths made up.
const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', name), 'utf8');
// Turns 1 and 2 (apple, banana), a rewind_conversation to turn 2's prompt (a `last-prompt` with `rewound: true`), then
// a new question parented on turn 1's reply.
const IN_PLACE = fixture('rewound-in-place.jsonl');
// Three turns, then `--resume <id> --resume-session-at <turn 1's reply>` on the next start: no marker, only the branch.
const RESUMED_AT = fixture('rewound-resume-session-at.jsonl');
// Turns 1 and 2 (apple, banana), a `/compact` (a compact boundary with no `parentUuid`, tied back by
// `logicalParentUuid`), turn 3 (cherry), then a rewind_conversation to turn 2's prompt, from before the compact.
const PAST_COMPACT = fixture('rewound-past-compact.jsonl');

const textOf = (e) => e.parts.map((p) => (p.kind === 'tool_use' ? p.name : p.text)).join(' | ');
const shape = (entries) => entries.map((e) => [e.role, textOf(e)]);
const jsonl = (...recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const user = (uuid, parentUuid, content) => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content } });
const reply = (uuid, parentUuid, text, output = 10) => ({
  type: 'assistant',
  uuid,
  parentUuid,
  message: { id: `m-${uuid}`, model: 'claude-haiku-4-5', role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: output } },
});

test('a conversation rewound in place shows the live branch only, with one line where the cut was', () => {
  assert.deepEqual(shape(parseTranscript(IN_PLACE)), [
    ['user', 'Remember the word apple. List the folder, then reply ok.'],
    ['assistant', 'Bash | ok'],
    ['system', 'Rewound: 1 later prompt left out of the conversation'],
    ['user', 'Without tools: which words did I ask you to remember?'],
    ['assistant', 'Just apple.'],
  ]);
});

test('with `until`, what comes before that record shows, as in a fork from there, and a rewind before it still counts (SA-737)', () => {
  const uuidOf = (text) => IN_PLACE.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'user' && JSON.stringify(r.message).includes(text)).uuid;
  const seen = [];
  const all = parseTranscript(IN_PLACE);
  const before = parseTranscript(IN_PLACE, { until: uuidOf('which words did I ask'), onRecord: (r) => seen.push(r) });
  assert.deepEqual(shape(before), shape(all).slice(0, 3));
  assert.equal(seen.length, IN_PLACE.split('\n').filter(Boolean).length, 'the caller still gets the whole log');
  assert.deepEqual(parseTranscript(IN_PLACE, { until: uuidOf('Remember the word apple') }), []);
  assert.deepEqual(shape(parseTranscript(IN_PLACE, { until: 'not there' })), shape(all));
});

test('a conversation resumed at an earlier entry leaves out the turns after it, with no marker in the log', () => {
  assert.doesNotMatch(RESUMED_AT, /"rewound"/);
  assert.deepEqual(shape(parseTranscript(RESUMED_AT)), [
    ['user', 'Write one to notes.txt.'],
    ['assistant', 'Bash | Done: notes.txt says one.'],
    ['system', 'Rewound: 2 later prompts left out of the conversation'],
    ['user', 'What does notes.txt say, as far as you know?'],
    ['assistant', 'It says one.'],
    ['user', 'Thanks.'],
    ['assistant', 'You are welcome.'],
  ]);
});

test('a rewind to before a compact leaves out the compact and the turns after it', () => {
  assert.match(PAST_COMPACT, /"subtype":"compact_boundary"/);
  const entries = parseTranscript(PAST_COMPACT);
  assert.deepEqual(shape(entries), [
    ['user', 'Remember the word apple. Reply ok.'],
    ['assistant', 'ok'],
    ['system', 'Rewound: 3 later prompts left out of the conversation'],
    ['user', 'Without tools: which words did I ask you to remember?'],
    ['assistant', 'Just apple.'],
  ]);
  // The cut turn after the compact cost its own request, not the shown prompt's.
  assert.deepEqual(entries.filter((e) => e.role === 'user').map((e) => e.turn.requests), [1, 1]);
  assert.equal(parseSession(PAST_COMPACT, 'f', 'p', '7e000000-0000-4000-8000-000000000003').usage.requests, 4);
  // Before the rewind, the compact shows where it happened.
  const lines = PAST_COMPACT.trimEnd().split('\n');
  const marker = lines.findIndex((l) => /"rewound":true/.test(l));
  const before = shape(parseTranscript(lines.slice(0, marker).join('\n') + '\n'));
  assert.ok(before.some(([role, t]) => role === 'system' && t === 'Conversation compacted'));
  assert.ok(before.some(([, t]) => t === 'ok, cherry'));
  for (let n = 1; n <= lines.length; n++) {
    parseTranscript(lines.slice(0, n).join('\n') + '\n');
  }
});

test('a compact on the kept branch is still shown, before and after a later rewind', () => {
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'c1', parentUuid: null, logicalParentUuid: 'a1', content: 'Conversation compacted' };
  const summary = { ...user('s1', 'c1', 'This session is being continued from a previous conversation.'), isCompactSummary: true, isVisibleInTranscriptOnly: true };
  const kept = [user('u1', null, 'one'), reply('a1', 'u1', 'a'), boundary, summary, user('u2', 's1', 'two'), reply('a2', 'u2', 'b')];
  assert.deepEqual(shape(parseTranscript(jsonl(...kept))), [
    ['user', 'one'],
    ['assistant', 'a'],
    ['system', 'Conversation compacted'],
    ['user', 'two'],
    ['assistant', 'b'],
  ]);
  // Rewound to a prompt after the compact: only that prompt's turn goes.
  const rewound = jsonl(
    ...kept,
    user('u3', 'a2', 'three'),
    reply('a3', 'u3', 'c'),
    { type: 'last-prompt', rewound: true, cutUuid: 'u3', leafUuid: 'a2' },
    user('u4', 'a2', 'four'),
    reply('a4', 'u4', 'd'),
  );
  assert.deepEqual(shape(parseTranscript(rewound)), [
    ['user', 'one'],
    ['assistant', 'a'],
    ['system', 'Conversation compacted'],
    ['user', 'two'],
    ['assistant', 'b'],
    ['system', 'Rewound: 1 later prompt left out of the conversation'],
    ['user', 'four'],
    ['assistant', 'd'],
  ]);
  // A boundary whose logicalParentUuid is missing, unknown or malformed cuts nothing.
  for (const logicalParentUuid of [undefined, 'no-such-record', 42, '']) {
    const odd = jsonl(user('u1', null, 'one'), reply('a1', 'u1', 'a'), { ...boundary, logicalParentUuid }, user('u2', 'c1', 'two'));
    assert.deepEqual(shape(parseTranscript(odd)).map(([role]) => role), ['user', 'assistant', 'system', 'user'], String(logicalParentUuid));
  }
});

test('the cut turns were paid for: the session usage counts them, the shown prompts keep their own cost', () => {
  const info = parseSession(RESUMED_AT, 'f', 'p', '7e000000-0000-4000-8000-000000000002');
  // Eight requests in the log, four of them on the cut branch.
  assert.equal(info.usage.requests, 8);
  const prompts = parseTranscript(RESUMED_AT).filter((e) => e.role === 'user');
  assert.deepEqual(prompts.map((e) => e.turn.requests), [2, 1, 1]);
  assert.equal(parseSession(IN_PLACE, 'f', 'p', '7e000000-0000-4000-8000-000000000001').usage.requests, 4);
});

test('a cut inside a shown prompt\'s turn keeps that turn\'s cost with it', () => {
  // Resumed at the first of two replies to one prompt: the second reply is cut, but it answered the prompt still shown.
  const entries = parseTranscript(
    jsonl(
      user('u1', null, 'one'),
      reply('a1', 'u1', 'first part', 5),
      reply('a2', 'a1', 'second part', 7),
      user('u2', 'a1', 'two'),
      reply('a3', 'u2', 'b', 3),
    ),
  );
  assert.deepEqual(shape(entries), [
    ['user', 'one'],
    ['assistant', 'first part'],
    ['system', 'Rewound: the rest of a reply left out of the conversation'],
    ['user', 'two'],
    ['assistant', 'b'],
  ]);
  assert.equal(entries[0].turn.requests, 2);
  assert.equal(entries[0].turn.outputTokens, 12);
});

test('the rewind marker alone is enough, before the next prompt is written', () => {
  // The live transcript re-reads the log as it grows: right after the rewind, before the new question.
  const lines = IN_PLACE.trimEnd().split('\n');
  const marker = lines.findIndex((l) => /"rewound":true/.test(l));
  assert.ok(marker > 0);
  assert.deepEqual(shape(parseTranscript(lines.slice(0, marker + 1).join('\n') + '\n')), [
    ['user', 'Remember the word apple. List the folder, then reply ok.'],
    ['assistant', 'Bash | ok'],
    ['system', 'Rewound: 1 later prompt left out of the conversation'],
  ]);
  // And before the marker, nothing was rewound yet.
  const before = shape(parseTranscript(lines.slice(0, marker).join('\n') + '\n'));
  assert.ok(before.some(([, t]) => t === 'ok, banana'));
  assert.ok(!before.some(([role]) => role === 'system'));
  // Every prefix reads without throwing.
  for (let n = 1; n <= lines.length; n++) {
    parseTranscript(lines.slice(0, n).join('\n') + '\n');
  }
});

test('two writers prompting from the same entry, both going on, keep both branches', () => {
  // Not a rewind: the earlier branch still gets records after the later prompt.
  assert.deepEqual(
    shape(
      parseTranscript(
        jsonl(
          user('u1', null, 'one'),
          reply('a1', 'u1', 'a'),
          user('u2', 'a1', 'from writer A'),
          user('u3', 'a1', 'from writer B'),
          reply('a2', 'u2', 'answer to A'),
          reply('a3', 'u3', 'answer to B'),
        ),
      ),
    ).filter(([role]) => role === 'user'),
    [
      ['user', 'one'],
      ['user', 'from writer A'],
      ['user', 'from writer B'],
    ],
  );
});

test('a dead branch that shows nothing is not marked', () => {
  // An informational system record the prompt was not parented on: nothing on screen changes, so no line either.
  const entries = parseTranscript(
    jsonl(
      user('u1', null, 'one'),
      reply('a1', 'u1', 'a'),
      { type: 'system', subtype: 'informational', uuid: 's1', parentUuid: 'a1', content: 'note' },
      user('u2', 'a1', 'two'),
      reply('a2', 'u2', 'b'),
    ),
  );
  assert.deepEqual(shape(entries), [
    ['user', 'one'],
    ['assistant', 'a'],
    ['user', 'two'],
    ['assistant', 'b'],
  ]);
});

test('an unknown or malformed last-prompt record never throws and cuts nothing', () => {
  const base = [user('u1', null, 'one'), reply('a1', 'u1', 'a'), user('u2', 'a1', 'two'), reply('a2', 'u2', 'b')];
  const odd = [
    { type: 'last-prompt' },
    { type: 'last-prompt', rewound: true },
    { type: 'last-prompt', rewound: true, cutUuid: 'no-such-record' },
    { type: 'last-prompt', rewound: true, cutUuid: 42 },
    { type: 'last-prompt', rewound: true, cutUuid: '' },
    { type: 'last-prompt', rewound: 'true', cutUuid: 'u2' },
    { type: 'last-prompt', rewound: true, cutUuid: { uuid: 'u2' } },
    { type: 'last-prompt', rewound: null, cutUuid: null, leafUuid: null },
  ];
  for (const rec of odd) {
    assert.deepEqual(shape(parseTranscript(jsonl(...base, rec))), [
      ['user', 'one'],
      ['assistant', 'a'],
      ['user', 'two'],
      ['assistant', 'b'],
    ], JSON.stringify(rec));
  }
  // A uuid loop or a record parented on itself never hangs.
  parseTranscript(jsonl(user('x', 'y', 'p'), user('y', 'x', 'q'), { type: 'last-prompt', rewound: true, cutUuid: 'x' }));
  parseTranscript(jsonl(user('z', 'z', 'p'), user('w', 'z', 'q')));
});

test('the caller\'s record hook sees each record of a rewound log once', () => {
  const seen = [];
  parseTranscript(IN_PLACE, { onRecord: (r) => seen.push(r) });
  assert.equal(seen.length, IN_PLACE.trimEnd().split('\n').length);
});

const SESSION = { id: 's', filePath: '/logs/s.jsonl', title: 'Words', gitBranch: 'main' };
const upToMarker = (log) => {
  const lines = log.trimEnd().split('\n');
  return lines.slice(0, lines.findIndex((l) => /"rewound":true/.test(l)) + 1).join('\n') + '\n';
};

test('a handoff after a rewind quotes only the prompts and reply still in the conversation', () => {
  const cases = [
    [IN_PLACE, 'Without tools: which words did I ask you to remember?', 'Remember the word apple. List the folder, then reply ok.', 'Just apple.'],
    [RESUMED_AT, 'Thanks.', 'What does notes.txt say, as far as you know?', 'You are welcome.'],
    [PAST_COMPACT, 'Without tools: which words did I ask you to remember?', 'Remember the word apple. Reply ok.', 'Just apple.'],
  ];
  for (const [log, last, previous, reply] of cases) {
    const facts = collectHandoffFacts(log);
    assert.equal(facts.lastPrompt, last);
    assert.equal(facts.previousPrompt, previous);
    assert.equal(facts.lastReply, reply);
    assert.doesNotMatch(buildHandoff(SESSION, facts, '/w'), /banana|cherry|Change it to two|Say done/);
  }
  // Rewound and not prompted again: the turn before the cut is the last one.
  const facts = collectHandoffFacts(upToMarker(IN_PLACE));
  assert.equal(facts.lastPrompt, 'Remember the word apple. List the folder, then reply ok.');
  assert.equal(facts.previousPrompt, undefined);
  assert.equal(facts.lastReply, 'ok');
});

test('a file changed in a cut turn stays in the handoff; what the cut turn read, its to-dos and skills do not', () => {
  const edit = (uuid, parentUuid, name, input) => ({
    type: 'assistant',
    uuid,
    parentUuid,
    message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'tool_use', id: `t-${uuid}`, name, input }] },
  });
  const facts = collectHandoffFacts(
    jsonl(
      user('u1', null, 'one'),
      reply('a1', 'u1', 'a'),
      user('u2', 'a1', 'two'),
      edit('a2', 'u2', 'Edit', { file_path: '/w/cut.txt' }),
      edit('a3', 'a2', 'Read', { file_path: '/w/read-in-cut.txt' }),
      edit('a4', 'a3', 'TodoWrite', { todos: [{ content: 'cut to-do', status: 'pending' }] }),
      { type: 'last-prompt', lastPrompt: 'two', rewound: true, cutUuid: 'u2', leafUuid: 'a1' },
      user('u3', 'a1', 'three'),
      reply('a5', 'u3', 'c'),
    ),
  );
  assert.equal(facts.lastPrompt, 'three');
  assert.equal(facts.previousPrompt, 'one');
  assert.equal(facts.lastReply, 'c');
  assert.deepEqual(facts.modified, ['/w/cut.txt']);
  assert.deepEqual(facts.read, []);
  assert.deepEqual(facts.todos, []);
});

test('the sidebar\'s prompt details leave the cut prompts out; usage still counts them', () => {
  const cases = [
    [IN_PLACE, '7e000000-0000-4000-8000-000000000001', 2, 'Without tools: which words did I ask you to remember?', /banana/],
    [RESUMED_AT, '7e000000-0000-4000-8000-000000000002', 3, 'Thanks.', /Change it to two|Say done|Changed to two/],
    [PAST_COMPACT, '7e000000-0000-4000-8000-000000000003', 2, 'Without tools: which words did I ask you to remember?', /banana|cherry/],
  ];
  for (const [log, id, count, last, cut] of cases) {
    const info = parseSession(log, 'f', 'p', id);
    assert.equal(info.promptCount, count, id);
    assert.equal(info.lastPrompt, last, id);
    assert.doesNotMatch(info.searchText, cut, id);
    assert.ok(info.searchText.includes(last), id);
    // Every request in the log is counted, cut or not.
    const outputs = new Map();
    for (const line of log.trimEnd().split('\n')) {
      const r = JSON.parse(line);
      if (r.type === 'assistant') {
        outputs.set(r.message.id, r.message.usage.output_tokens);
      }
    }
    assert.equal(info.usage.requests, outputs.size, id);
    assert.equal(info.usage.tokens.output, [...outputs.values()].reduce((a, b) => a + b, 0), id);
  }
});

test('a session rewound and not prompted again does not show the cut prompt as its last', () => {
  const info = parseSession(upToMarker(IN_PLACE), 'f', 'p', '7e000000-0000-4000-8000-000000000001');
  assert.equal(info.promptCount, 1);
  assert.equal(info.lastPrompt, 'Remember the word apple. List the folder, then reply ok.');
  assert.doesNotMatch(info.searchText, /banana/);
  assert.equal(info.usage.requests, 3);
  // Rewound to the very first prompt: no prompt is left, and the rewind's last-prompt record (the cut prompt's text) is
  // not shown in its place, nor an earlier one written at a cut entry.
  const first = parseSession(
    jsonl(
      user('u1', null, 'one'),
      reply('a1', 'u1', 'a'),
      { type: 'last-prompt', lastPrompt: 'one', leafUuid: 'a1' },
      { type: 'last-prompt', lastPrompt: 'one', rewound: true, cutUuid: 'u1' },
    ),
    'f',
    'p',
    's',
  );
  assert.equal(first.promptCount, 0);
  assert.equal(first.lastPrompt, undefined);
  assert.equal(first.firstPrompt, undefined);
  assert.equal(first.usage.requests, 1);
  // It keeps the title the first prompt gave it, and stays in the sidebar.
  assert.equal(first.title, 'one');
  assert.equal(first.titleSource, 'prompt');
  assert.equal(isEmptySession(first), false);
  // Taken back before any reply: nothing typed or answered is left, but the session still shows, under its prompt.
  const unanswered = parseSession(
    jsonl(user('u1', null, 'fix the login bug'), { type: 'last-prompt', lastPrompt: 'fix the login bug', rewound: true, cutUuid: 'u1' }),
    'f',
    'p',
    's',
  );
  assert.equal(unanswered.promptCount, 0);
  assert.equal(unanswered.assistantCount, 0);
  assert.equal(unanswered.title, 'fix the login bug');
  assert.equal(unanswered.titleSource, 'prompt');
  assert.equal(isEmptySession(unanswered), false);
  // A session with nothing in it is still empty.
  assert.equal(isEmptySession(parseSession('', 'f', 'p', 's')), true);
  // A last-prompt record at a live entry is still the fallback when no prompt is read.
  const fallback = parseSession(jsonl(reply('a1', null, 'a'), { type: 'last-prompt', lastPrompt: 'typed elsewhere', leafUuid: 'a1' }), 'f', 'p', 's');
  assert.equal(fallback.lastPrompt, 'typed elsewhere');
});

test('a subagent run in a cut turn leaves the search text; one in a live turn stays', () => {
  const call = (uuid, parentUuid, id) => ({
    type: 'assistant',
    uuid,
    parentUuid,
    message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { prompt: 'look' } }] },
  });
  const result = (uuid, parentUuid, id, agentId) => ({
    ...user(uuid, parentUuid, [{ type: 'tool_result', tool_use_id: id, content: 'done' }]),
    toolUseResult: { agentId },
  });
  const run = (agentId, text) =>
    jsonl(
      { ...user(`${agentId}-1`, null, 'look'), isSidechain: true, agentId, sessionId: 's' },
      { ...reply(`${agentId}-2`, `${agentId}-1`, text), isSidechain: true, agentId, sessionId: 's' },
    );
  const info = parseSession(
    jsonl(
      user('u1', null, 'one'),
      call('a1', 'u1', 't1'),
      result('r1', 'a1', 't1', 'live1'),
      reply('a2', 'r1', 'a'),
      user('u2', 'a2', 'two'),
      call('a3', 'u2', 't2'),
      result('r2', 'a3', 't2', 'cut1'),
      { type: 'last-prompt', lastPrompt: 'two', rewound: true, cutUuid: 'u2', leafUuid: 'a2' },
      user('u3', 'a2', 'three'),
    ),
    'f',
    'p',
    's',
    [run('live1', 'kiwi found'), run('cut1', 'mango found')],
  );
  assert.match(info.searchText, /kiwi found/);
  assert.doesNotMatch(info.searchText, /mango found/);
  // Both runs still count toward usage (the live turn's reply, and each run's reply; the calls carry none).
  assert.equal(info.usage.requests, 3);
});

test('a subagent\'s own log is read in file order, as before', () => {
  const log = jsonl(
    { ...user('u1', null, 'task'), isSidechain: true },
    { ...reply('a1', 'u1', 'a'), isSidechain: true },
    { ...user('u2', 'a1', 'more'), isSidechain: true },
    { ...reply('a2', 'u2', 'b'), isSidechain: true },
    { ...user('u3', 'a1', 'other'), isSidechain: true },
  );
  assert.ok(!parseTranscript(log, { sidechain: true }).some((e) => e.role === 'system'));
});

// SA-408: a rewind to a prompt taken into a running turn. Claude Code 2.1.340 takes the queued_command's source_uuid
// as the target and writes the marker's cutUuid as the attachment record's own uuid; the next prompt is parented on
// the tool result before it. Record shapes from a probe of 2.1.340; text, ids and paths made up.
const MID_TURN = fixture('rewound-queued-prompt.jsonl');

test('SA-408: a rewind to a prompt taken mid-turn leaves it and the rest of that turn out, keeping what came before', () => {
  const entries = parseTranscript(MID_TURN);
  assert.deepEqual(shape(entries), [
    ['user', 'Remember the word apple. Reply ok.'],
    ['assistant', 'ok'],
    ['user', 'Write notes.txt with the word one, then run `sleep 12`, then reply ok.'],
    ['assistant', 'Write | Bash'],
    ['system', 'Rewound: 1 later prompt left out of the conversation'],
    ['user', 'Which words do you remember? Reply in one line.'],
    ['assistant', 'apple, and notes.txt was created with one.'],
  ]);
  // The turn the line was taken into keeps the requests made after it: they were made for that prompt.
  const typed = entries.filter((e) => e.role === 'user')[1];
  assert.equal(typed.turn.requests, 4);
  assert.ok(!entries.some((e) => e.queued), 'the queued line is still shown');
});

test('SA-408: the marker alone cuts the mid-turn prompt, before the next prompt is written', () => {
  const lines = MID_TURN.trimEnd().split('\n');
  const marker = lines.findIndex((l) => /"rewound":true/.test(l));
  const upTo = shape(parseTranscript(lines.slice(0, marker + 1).join('\n') + '\n'));
  assert.deepEqual(upTo.slice(-2), [
    ['assistant', 'Write | Bash'],
    ['system', 'Rewound: 1 later prompt left out of the conversation'],
  ]);
  // Before the marker the line shows, with its Rewind target.
  const before = parseTranscript(lines.slice(0, marker).join('\n') + '\n').find((e) => e.queued);
  assert.equal(before.uuid, '5a408000-0000-4000-8000-0000000000cc');
  assert.equal(before.midTurn, true);
});

test('SA-408: the sidebar, search and handoff leave the cut mid-turn prompt out', () => {
  const info = parseSession(MID_TURN, 'f', 'p', '5a408000-aaaa-4000-8000-000000000001');
  assert.equal(info.promptCount, 3);
  assert.equal(info.lastPrompt, 'Which words do you remember? Reply in one line.');
  assert.doesNotMatch(info.searchText, /cherry/);
  const facts = collectHandoffFacts(MID_TURN);
  assert.equal(facts.lastPrompt, 'Which words do you remember? Reply in one line.');
  assert.doesNotMatch(buildHandoff(SESSION, facts, '/w'), /cherry|now says two/);
});

// The 2.1.292 shape: a prompt queued mid-turn, then repeated by a user record that starts its own turn. buildTranscript
// shows it once, so a cut holding both counts it once (review of SA-408). A typed prompt and reply are put before it,
// then a rewind to its first prompt and a new prompt on that reply.
const REPEATED_QUEUED = (() => {
  const lines = fixture('queued-then-own-turn.jsonl')
    .trimEnd()
    .split('\n')
    .map((l) => JSON.parse(l));
  lines[0].parentUuid = 'r1';
  return jsonl(
    user('u1', null, 'Remember the word apple. Reply ok.'),
    reply('r1', 'u1', 'ok'),
    ...lines,
    { type: 'last-prompt', lastPrompt: 'Run the shell command `sleep 10`, then reply ok.', leafUuid: 'r1', rewound: true, cutUuid: lines[0].uuid },
    user('u9', 'r1', 'Which word do you remember?'),
    reply('r9', 'u9', 'apple'),
  );
})();

test('SA-408 review: a queued prompt its own user record repeats counts once on the Rewound line', () => {
  assert.deepEqual(shape(parseTranscript(REPEATED_QUEUED)), [
    ['user', 'Remember the word apple. Reply ok.'],
    ['assistant', 'ok'],
    ['system', 'Rewound: 2 later prompts left out of the conversation'],
    ['user', 'Which word do you remember?'],
    ['assistant', 'apple'],
  ]);
});

test('SA-408 review: a queued prompt no record repeats still counts beside the typed prompts in its cut', () => {
  // The same log with the later prompt's words changed: three prompts were sent, and all three are counted.
  const log = REPEATED_QUEUED.replace('"content":"Then list the files here."', '"content":"And show the sizes."');
  assert.notEqual(log, REPEATED_QUEUED);
  assert.equal(shape(parseTranscript(log)).find(([role]) => role === 'system')[1], 'Rewound: 3 later prompts left out of the conversation');
});

// SA-418: Code Only on a message taken into a running turn restores the checkpoint of the prompt that started the turn.
// Record shapes from Claude Code 2.1.354 logs (the wakeup's from 2.1.341, the idle notice's from 2.1.288); text, ids and
// paths made up. Nine messages, each in the turn its text names. Every turn that no prompt started comes straight after
// a prompt's or a command's turn, so a starter the parser misses gives that earlier prompt and fails the test.
const STARTERS = fixture('mid-turn-turn-starters.jsonl');
const starts = (log, options) => parseTranscript(log, options).filter((e) => e.midTurn).map((e) => [textOf(e).split(':')[0], e.turnPrompt]);

test('SA-418: a mid-turn message names the prompt or command that started its turn, and none when something else did', () => {
  const checkpoints = STARTERS.split('\n').filter((l) => l.includes('file-history-snapshot')).map((l) => JSON.parse(l).messageId);
  assert.equal(checkpoints.length, 6);
  const [typed, command, compacted] = checkpoints;
  assert.deepEqual(starts(STARTERS), [
    ['Mid-turn one', typed],
    ['Mid-turn two', typed],
    ['Mid-turn three', command],
    ['Mid-turn four', undefined],
    ['Mid-turn five', compacted],
    ['Mid-turn six', undefined],
    ['Mid-turn seven', undefined],
    ['Mid-turn eight', undefined],
    ['Mid-turn nine', undefined],
  ]);
  // Only a mid-turn message carries it, and never in a subagent's own log.
  assert.ok(parseTranscript(STARTERS).every((e) => e.midTurn || e.turnPrompt === undefined));
  assert.ok(parseTranscript(STARTERS, { sidechain: true }).every((e) => e.turnPrompt === undefined));
});

const without = (...fields) =>
  jsonl(...STARTERS.trimEnd().split('\n').map((l) => Object.fromEntries(Object.entries(JSON.parse(l)).filter(([k]) => !fields.includes(k)))));

test('SA-418: logs with no turnOrigin or turnPosition give the same starting prompts, wakeups and idle notices included', () => {
  assert.deepEqual(starts(without('turnOrigin', 'turnPosition')), starts(STARTERS));
});

test('SA-418: with no field that says so, the text of a notification, a report or a peer message still does', () => {
  // A wakeup's and an idle notice's text could be anything, so the last two messages have nothing to go by here.
  const bare = without('turnOrigin', 'turnPosition', 'origin', 'promptSource', 'wakeupSource');
  assert.deepEqual(starts(bare).slice(0, 7), starts(STARTERS).slice(0, 7));
});

test('SA-418: any one mark is enough to say a record starts a turn with no prompt, straight after a prompt\'s turn', () => {
  const record = (content, extra) => ({ ...user('s1', 'r1', content), ...extra });
  const marks = {
    turnOrigin: record('Check again.', { isMeta: true, turnOrigin: 'scheduled' }),
    turnPosition: record('Check again.', { isMeta: true, turnPosition: { promptIndex: 0, turnIndex: 2 } }),
    promptSource: record('Check again.', { isMeta: true, promptSource: 'system' }),
    wakeupSource: record('Check again.', { isMeta: true, wakeupSource: 'schedule_wakeup' }),
    origin: record('Check again.', { isMeta: true, origin: { kind: 'peer' } }),
    'peer text': record('Another Claude session sent a message:\n<cross-session-message from="uds:sample" name="Helper">\nPlease check.\n</cross-session-message>', { isMeta: true }),
    'report text': record('Another Claude session sent a message:\n<agent-message from="asample0000000001">\nDone.\n</agent-message>', { isMeta: true }),
    'notification text': record('<task-notification>\n<task-id>bsample1</task-id>\n<status>completed</status>\n</task-notification>', {}),
    'terminal command text': record('<bash-input>ls</bash-input>', {}),
  };
  const queued = { type: 'attachment', uuid: 'q1', parentUuid: 'r2', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'message', source_uuid: 'source-q1' } };
  const log = (starter) => jsonl(user('u1', null, 'Start.'), reply('r1', 'u1', 'ok'), starter, reply('r2', 's1', 'working'), queued);
  for (const [mark, starter] of Object.entries(marks)) {
    assert.deepEqual(starts(log(starter)), [['message', undefined]], mark);
  }
  // The same record with no mark goes on with the prompt's turn, so each case above rests on its own mark.
  assert.deepEqual(starts(log(record('Check again.', { isMeta: true }))), [['message', 'u1']]);
});

test('SA-418: a skill load or a hook feedback inside a turn does not start one; a record whose parent is unknown has none', () => {
  const meta = (uuid, parentUuid, content, extra = {}) => ({ ...user(uuid, parentUuid, content), isMeta: true, ...extra });
  const queued = (uuid, parentUuid) => ({ type: 'attachment', uuid, parentUuid, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: `message ${uuid}`, source_uuid: `source-${uuid}` } });
  const log = jsonl(
    user('u1', null, 'Start.'),
    reply('r1', 'u1', 'working'),
    meta('m1', 'r1', 'Base directory for this skill: /x', { sourceToolUseID: 'toolu_1' }),
    meta('m2', 'm1', 'Stop hook feedback: run the tests'),
    queued('q1', 'm2'),
    queued('q2', 'not-in-the-log'),
  );
  assert.deepEqual(starts(log), [['message q1', 'u1'], ['message q2', undefined]]);
});
