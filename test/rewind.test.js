const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript, parseSession } = require('../out/sessionParser');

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
