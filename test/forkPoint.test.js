// Where a fork can leave a Claude Code session just before one of the user's messages (Fork from here, SA-739): the point
// the parser gives each message, and what goes in the fork's message box. Which points Claude Code takes was found with
// scripts/trial-claude-fork.mjs (docs/dev/claude-fork.md section 3). Record shapes are real; all text is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { FORK_POINT_COMPACTED, FORK_POINT_GONE, forkExtent, forkNotice, forkPick, newFork, readOriginal } = require('../out/forkStart');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', name), 'utf8');
const jsonl = (...recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const user = (uuid, parentUuid, content, extra = {}) => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content }, ...extra });
const reply = (uuid, parentUuid, text) => ({ type: 'assistant', uuid, parentUuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const call = (uuid, parentUuid, id, name = 'Bash', input = {}) => ({ type: 'assistant', uuid, parentUuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' } });
const result = (uuid, parentUuid, id, extra = {}) => user(uuid, parentUuid, [{ type: 'tool_result', tool_use_id: id, content: 'ok' }], extra);
const queued = (uuid, parentUuid, prompt, source_uuid = `s-${uuid}`) => ({ type: 'attachment', uuid, parentUuid, attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'human' }, source_uuid } });
const command = (uuid, parentUuid, name) => user(uuid, parentUuid, `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args></command-args>`);
const FIRST = [user('p1', null, 'one'), reply('a1', 'p1', 'ok')];

/** Each of the user's messages that has a Rewind button, by its text, with the point of its fork. */
const points = (log, options) =>
  parseTranscript(log, options)
    .filter((e) => e.role === 'user' && e.uuid)
    .map((e) => [e.parts[0].text, e.forkAt && [e.forkAt.before, e.forkAt.at, ...(e.forkAt.compacted ? ['compacted'] : [])]]);

test('a message is forked before at the record it follows on from; the first one has nothing before it', () => {
  assert.deepEqual(points(jsonl(...FIRST, { type: 'system', subtype: 'turn_duration', uuid: 'd1', parentUuid: 'a1' }, user('p2', 'd1', 'two'), reply('a2', 'p2', 'ok'), user('p3', 'a2', 'three'))), [
    ['one', undefined],
    ['two', ['p2', 'd1']],
    ['three', ['p3', 'a2']],
  ]);
});

test('nothing said before a message: no fork there', () => {
  // A first prompt can follow on from records that say nothing: a goal's, a hook's, or a command Claude Code answers itself.
  const start = [{ type: 'attachment', uuid: 'g1', parentUuid: null, attachment: { type: 'goal_status', met: false } }, user('p1', 'g1', 'one')];
  assert.deepEqual(points(jsonl(...start)), [['one', undefined]]);
  const caveat = user('m1', null, '<local-command-caveat>Caveat: …</local-command-caveat>', { isMeta: true });
  const model = [caveat, command('c1', 'm1', 'model'), user('o1', 'c1', '<local-command-stdout>Set model</local-command-stdout>')];
  assert.deepEqual(points(jsonl(...model, user('p1', 'o1', 'one'), reply('a1', 'p1', 'ok'), user('p2', 'a1', 'two'))), [['one', undefined], ['two', ['p2', 'a1']]]);
  // The reply to a command says something, and so does a prompt that got none, or a turn that Claude Code started.
  assert.deepEqual(points(jsonl(command('c1', null, 'init'), reply('a1', 'c1', 'done'), user('p1', 'a1', 'one'))), [['one', ['p1', 'a1']]]);
  assert.deepEqual(points(jsonl(user('p1', null, 'one'), user('i1', 'p1', '[Request interrupted by user]'), user('p2', 'i1', 'two')))[1], ['two', ['p2', 'i1']]);
  assert.deepEqual(points(jsonl(user('n1', null, 'TICK', { isMeta: true, promptSource: 'system' }), user('p1', 'n1', 'one'))), [['one', ['p1', 'n1']]]);
  // What it follows on from is not in the log: nothing to name.
  assert.deepEqual(points(jsonl(user('p1', 'gone', 'one'), reply('a1', 'p1', 'ok'), user('p2', 'a1', 'two'))), [['one', undefined], ['two', ['p2', 'a1']]]);
  // The summary at the start of a fork of a compacted session is something.
  assert.deepEqual(points(jsonl({ type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, logicalParentUuid: 'later' }, user('u1', 'b1', 'Summary', { isCompactSummary: true }), user('p1', 'u1', 'one'))), [['one', ['p1', 'u1']]]);
});

test('a message taken into a running turn: the point is its own record, not the id Rewind names', () => {
  const log = jsonl(...FIRST, user('p2', 'a1', 'two'), call('t1', 'p2', 'toolu_1'), result('r1', 't1', 'toolu_1'), queued('q1', 'r1', 'also'), queued('q2', 'q1', 'and'), reply('a2', 'q2', 'done'), user('p3', 'a2', 'three'));
  assert.deepEqual(points(log), [
    ['one', undefined],
    ['two', ['p2', 'a1']],
    ['also', ['q1', 'r1']],
    ['and', ['q2', 'q1']],
    ['three', ['p3', 'a2']],
  ]);
  assert.equal(parseTranscript(log).find((e) => e.midTurn).uuid, 's-q1');
  // In the turn of the first message there is that message before it.
  assert.deepEqual(points(jsonl(user('p1', null, 'one'), call('t1', 'p1', 'toolu_1'), result('r1', 't1', 'toolu_1'), queued('q1', 'r1', 'also')))[1], ['also', ['q1', 'r1']]);
});

test('a message queued mid-turn and then given a turn of its own is forked before where it was first taken in', () => {
  // Its first record is on the way to its second, so a fork before the second would have the message in it already.
  const log = fixture('queued-then-own-turn.jsonl');
  const at = (n) => `5a332200-0000-4000-8000-00000000000${n}`;
  const entry = parseTranscript(log).find((e) => e.queued);
  assert.equal(entry.uuid, at(6));
  assert.deepEqual(entry.forkAt, { before: at(3), at: at(2) });
});

test('after a rewind only what is left has a point; across a compaction every message has', () => {
  const rewound = jsonl(...FIRST, user('p2', 'a1', 'two'), reply('a2', 'p2', 'ok'), { type: 'last-prompt', rewound: true, cutUuid: 'p2', leafUuid: 'a1' }, user('p3', 'a1', 'three'));
  assert.deepEqual(points(rewound), [['one', undefined], ['three', ['p3', 'a1']]]);
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, logicalParentUuid: 'a2', compactMetadata: { trigger: 'manual', preservedMessages: { anchorUuid: 'u1', uuids: ['a2'], allUuids: ['a2'] } } };
  const compacted = jsonl(...FIRST, user('p2', 'a1', 'two'), reply('a2', 'p2', 'ok'), boundary, user('u1', 'b1', 'Summary', { isCompactSummary: true }), user('p3', 'u1', 'three'));
  assert.deepEqual(points(compacted), [['one', undefined], ['two', ['p2', 'a1']], ['three', ['p3', 'u1']]]);
  // Odd metadata marks nothing and hides nothing.
  for (const compactMetadata of [undefined, null, 'x', { preservedMessages: null }, { preservedMessages: { uuids: 'a1' } }, { preservedMessages: { uuids: [1, null], allUuids: {} } }]) {
    assert.deepEqual(points(compacted.replace(JSON.stringify(boundary), JSON.stringify({ ...boundary, compactMetadata }))).length, 3);
  }
});

test('the message right before an automatic compaction says that its point was kept by it', () => {
  const log = fixture('compacted-right-after-prompt.jsonl');
  const at = (n) => `5a739000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  assert.deepEqual(points(log), [
    ['Remember the word apple.', undefined],
    ['Remember the word banana.', [at(3), at(2)]],
    ['Remember the word cherry.', [at(5), at(4), 'compacted']],
    ['Remember the word damson.', [at(12), at(11)]],
  ]);
  assert.deepEqual(forkPick(parseTranscript(log), at(5)), { refused: FORK_POINT_COMPACTED });
  assert.equal(readOriginal(log, { before: at(5), at: at(4) }).point.compacted, 'kept');
  assert.equal(readOriginal(log, { before: at(3), at: at(2) }).point.compacted, 'full');
});

/** What the check before a start says of the point of the message `id`. */
const checked = (log, point) => forkExtent(newFork('original', point), { text: log, working: false });

test('a compaction that names only the first and the last record it kept: those between them count as kept too', () => {
  const log = fixture('compacted-segment-only.jsonl');
  const at = (n) => `5a739100-0000-4000-8000-${String(n).padStart(12, '0')}`;
  assert.deepEqual(points(log).map(([, point]) => point), [undefined, [at(3), at(2)], [at(5), at(4), 'compacted'], [at(12), at(11)]]);
  assert.deepEqual(forkPick(parseTranscript(log), at(5)), { refused: FORK_POINT_COMPACTED });
  // Also when it was compacted between the press and the first message.
  assert.deepEqual(checked(log, { before: at(5), at: at(4) }), { refused: FORK_POINT_COMPACTED });
  assert.equal(checked(log, { before: at(3), at: at(2) }).state.point.compacted, 'full');
  // The way from the last to the first is not in the log: any of them may have been kept, so none before it is forked at.
  for (const [end, gone] of [['headUuid', at(99)], ['tailUuid', at(99)], ['headUuid', undefined], ['tailUuid', null]]) {
    const broken = jsonl(...log.trim().split('\n').map((l) => JSON.parse(l)).map((r) => (r.subtype === 'compact_boundary' ? { ...r, compactMetadata: { ...r.compactMetadata, preservedSegment: { ...r.compactMetadata.preservedSegment, [end]: gone } } } : r)));
    assert.deepEqual(points(broken).map(([, point]) => point?.[2]), [undefined, 'compacted', 'compacted', undefined], `${end} ${gone}`);
    assert.deepEqual(checked(broken, { before: at(3), at: at(2) }), { refused: FORK_POINT_COMPACTED });
  }
});

test('a message that follows on from progress records is forked before at what those follow on from', () => {
  const log = fixture('prompt-after-progress.jsonl');
  const at = (n) => `5a739200-0000-4000-8000-${String(n).padStart(12, '0')}`;
  assert.deepEqual(points(log), [
    ['Remember the word apple.', undefined],
    ['Remember the word banana.', [at(4), at(2)]],
    ['Remember the word cherry.', [at(8), at(5)]],
  ]);
  for (const id of [at(4), at(8)]) {
    const { point } = forkPick(parseTranscript(log), id);
    assert.deepEqual(checked(log, point).point, point, 'the check before the start agrees');
  }
  const progress = (uuid, parentUuid) => ({ type: 'progress', uuid, parentUuid, data: { type: 'hook_progress' } });
  // Nothing but progress before it, progress in a circle, or a record of a kind Claude Code doesn't know: no button.
  assert.deepEqual(points(jsonl(progress('x1', null), user('p1', 'x1', 'one'))), [['one', undefined]]);
  assert.deepEqual(points(jsonl(...FIRST, progress('x1', 'x2'), progress('x2', 'x1'), user('p2', 'x2', 'two')))[1], ['two', undefined]);
  assert.deepEqual(points(jsonl(...FIRST, { type: 'new-kind', uuid: 'n1', parentUuid: 'a1' }, user('p2', 'n1', 'two')))[1], ['two', undefined]);
  // A running turn that started after one is left out of a fork of the whole session at a record that is there.
  const running = jsonl(...FIRST, progress('x1', 'a1'), user('p2', 'x1', 'two'), call('t1', 'p2', 'toolu_1'), progress('x2', 't1'), result('r1', 'x2', 'toolu_1'));
  assert.deepEqual(forkExtent(newFork('original'), { text: running, working: true }).point, { before: 'p2', at: 'a1' });
  assert.equal(readOriginal(jsonl(...running.trim().split('\n').map((l) => JSON.parse(l)), queued('q1', 'r1', 'also')), { before: 'q1', at: 'r1' }).point.half, true);
});

test('between two compactions the fork has the first one\'s summary, and the tab does not promise the full conversation', () => {
  const compaction = (n, last) => [{ type: 'system', subtype: 'compact_boundary', uuid: `b${n}`, parentUuid: null, logicalParentUuid: last }, user(`u${n}`, `b${n}`, 'Summary', { isCompactSummary: true })];
  const log = jsonl(...FIRST, user('p2', 'a1', 'two'), reply('a2', 'p2', 'ok'), ...compaction(1, 'a2'), user('p3', 'u1', 'three'), reply('a3', 'p3', 'ok'), user('p4', 'a3', 'four'), reply('a4', 'p4', 'ok'), ...compaction(2, 'a4'), user('p5', 'u2', 'five'));
  const compacted = (before, at) => checked(log, { before, at }).state.point.compacted;
  assert.deepEqual([compacted('p2', 'a1'), compacted('p3', 'u1'), compacted('p4', 'a3'), compacted('p5', 'u2')], ['full', 'since', 'since', undefined]);
  assert.match(forkNotice({ picked: true, compacted: 'full' }), /the full conversation from before the original was compacted, not the summary/);
  assert.match(forkNotice({ picked: true, compacted: 'since' }), /the summary of the compaction before the message, and all that came after it/);
  assert.doesNotMatch(forkNotice({ picked: true, compacted: 'since' }), /full conversation/);
});

test("a subagent's own log has no points", () => {
  const side = [user('p1', null, 'one'), reply('a1', 'p1', 'ok'), user('p2', 'a1', 'two')].map((r) => ({ ...r, isSidechain: true, agentId: 'x' }));
  assert.ok(parseTranscript(jsonl(...side), { sidechain: true }).every((e) => !('forkAt' in e)));
});

test('what goes in the box is what was typed, with its images', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const file = { type: 'text', text: '<ide_opened_file>The user opened the file c:\\repo\\a.ts in the IDE. This may or may not be related to the current task.</ide_opened_file>' };
  const pick = (content) => {
    const { text, images, point } = forkPick(parseTranscript(jsonl(...FIRST, user('p2', 'a1', content))), 'p2');
    assert.deepEqual(point, { before: 'p2', at: 'a1' });
    return [text, images.length];
  };
  assert.deepEqual(pick('  two\n\nlines '), ['two\n\nlines', 0]);
  assert.deepEqual(pick([{ type: 'text', text: 'look' }, image, image]), ['look', 2]);
  assert.deepEqual(pick([image]), ['', 1]);
  assert.deepEqual(pick([image, image]), ['', 2]);
  assert.deepEqual(pick('[image]'), ['[image]', 0], 'typed so');
  assert.deepEqual(pick([file, { type: 'text', text: 'why?' }]), ['why?', 0]);
  assert.deepEqual(pick([file]), ['', 0]);
  const entries = parseTranscript(jsonl(...FIRST, queued('q1', 'a1', [{ type: 'text', text: 'also' }, image])));
  assert.deepEqual([forkPick(entries, 's-q1').text, forkPick(entries, 's-q1').images.length, forkPick(entries, 's-q1').point], ['also', 1, { before: 'q1', at: 'a1' }]);
  assert.deepEqual(forkPick(entries, 'p1'), { refused: FORK_POINT_GONE }, 'the first message');
  assert.deepEqual(forkPick(entries, 'nowhere'), { refused: FORK_POINT_GONE });
});

test('a background subagent that finished after the fork leaves the session shows no reply in it', () => {
  const launch = call('t1', 'p1', 'toolu_1', 'Agent', { description: 'Look', prompt: 'Look around', subagent_type: 'general-purpose' });
  const launched = result('r1', 't1', 'toolu_1', { toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'ab1' } });
  const log = jsonl(user('p1', null, 'one'), launch, launched, reply('a1', 'r1', 'started'), user('p2', 'a1', 'two'), reply('a2', 'p2', 'ok'));
  const subagents = [{ agentId: 'ab1', toolUseId: 'toolu_1', prompt: 'Look around', reply: 'Found it.' }];
  const shown = (until) => JSON.stringify(parseTranscript(log, { subagents, until }).find((e) => e.role === 'subagent').parts);
  assert.match(shown(), /Found it\./);
  assert.doesNotMatch(shown('p2'), /Found it\./);
});
