// How a fork of a Claude Code session starts (src/forkStart.ts, SA-737): what it takes of the original, whether it is on
// disk already, and what its tab says. Then the chat with the end-to-end tests' stand-in for claude, which forks as
// Claude Code does. Record shapes as Claude Code 2.1.357 writes them (docs/dev/claude-fork.md); all text is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fork = require('../out/forkStart');
const { ClaudeChat } = require('../out/claudeChat');
const { removeTempFolder, waitFor } = require('./helpers/activation');

/** A log whose records each follow the one before, unless they name a parent. */
function log(...recs) {
  let last = null;
  return recs
    .map((r, i) => {
      const full = r.bare ? { ...r, bare: undefined } : { parentUuid: last, isSidechain: false, uuid: `r${i}`, timestamp: '2026-12-01T09:00:00.000Z', ...r };
      last = r.bare ? last : full.uuid;
      return JSON.stringify(full);
    })
    .join('\n');
}
const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const said = (content, stop_reason = 'end_turn', extra = {}) => ({ type: 'assistant', message: { role: 'assistant', content, stop_reason }, ...extra });
const text = (t) => [{ type: 'text', text: t }];
const call = (name, input = {}, id = 'toolu_1') => said([{ type: 'tool_use', id, name, input }], 'tool_use');
const result = (id = 'toolu_1', extra = {}) => user([{ type: 'tool_result', tool_use_id: id, content: 'ok' }], extra);
const attachment = (a, extra = {}) => ({ type: 'attachment', attachment: a, ...extra });
const system = (subtype, extra = {}) => ({ type: 'system', subtype, ...extra });
const command = (name, args = '') => user(`<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`);
const skill = (name) => user(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`);
const FIRST = [user('first', { uuid: 'p1' }), said(text('done'), 'end_turn', { uuid: 'a1' })];
const open = (...recs) => fork.readOriginal(log(...recs)).open;

test('a turn with no ending in the log is left out from the record that started it', () => {
  const p2 = user('second', { uuid: 'p2' });
  const left = { before: 'p2', at: 'a1' };
  assert.deepEqual(open(...FIRST, p2), left, 'nothing of the reply yet');
  assert.deepEqual(open(...FIRST, p2, attachment({ type: 'total_tokens_reminder' })), left);
  assert.deepEqual(open(...FIRST, p2, call('Bash')), left, 'a tool runs, or waits for permission');
  assert.deepEqual(open(...FIRST, p2, call('Bash'), result()), left, 'its reply is still to come');
  assert.deepEqual(open(...FIRST, p2, call('Bash'), result(), attachment({ type: 'queued_command', prompt: 'also', commandMode: 'prompt' })), left, 'with a line taken in');
  assert.deepEqual(open(...FIRST, p2, said([{ type: 'thinking', thinking: 'hm' }], null)), left);
  assert.deepEqual(open(...FIRST, p2, said(text('First I look'), null), call('Bash')), left, 'a text on the way to a tool is no end');
  // A turn that a skill, a notification or a schedule started.
  assert.deepEqual(open(...FIRST, { ...skill('review'), uuid: 'p2' }, user(text('Skill text'), { isMeta: true, turnCompanion: true })), left);
  assert.deepEqual(open(...FIRST, user('<task-notification>\n<task-id>b1</task-id>\n</task-notification>', { uuid: 'p2', origin: { kind: 'task-notification' } }), call('Read')), left);
  assert.deepEqual(open(...FIRST, user('TICK', { uuid: 'p2', isMeta: true, promptSource: 'system' }), call('Read')), left);
  // What comes before the turn can be any record: the point is the one it follows on from.
  assert.deepEqual(open(...FIRST, system('turn_duration', { uuid: 's1' }), p2, call('Bash')), { before: 'p2', at: 's1' });
});

test('a turn that is over, or not clearly running, is not left out', () => {
  const p2 = user('second', { uuid: 'p2' });
  for (const [name, ...recs] of [
    ['a reply', p2, said(text('ok'))],
    ['a stop sequence', p2, said(text('ok'), 'stop_sequence')],
    ['a text with no stop reason, as older versions logged one', p2, said(text('ok'), null)],
    ['what follows a reply', p2, said(text('ok')), system('stop_hook_summary')],
    ['an attachment after it', p2, said(text('ok')), attachment({ type: 'hook_success' })],
    ['a hook that stopped it after a tool', p2, call('Bash'), result(), attachment({ type: 'hook_stopped_continuation', hookEvent: 'PostToolUse', message: 'enough' }), attachment({ type: 'prompt_snapshot' })],
    ['the most turns allowed', p2, call('Bash'), result(), attachment({ type: 'max_turns_reached', maxTurns: 1, turnCount: 2 })],
    ['a late attachment that follows on from a tool result before the reply', p2, call('Bash'), { ...result(), uuid: 't1' }, said(text('ok')), attachment({ type: 'hook_success' }, { parentUuid: 't1' })],
    ['a late tool result', p2, { ...call('Bash'), uuid: 'c1' }, said(text('ok')), { ...result(), parentUuid: 'c1' }],
    ['stopped by the user', p2, call('Bash'), user(text('[Request interrupted by user for tool use]'))],
    ['a command Claude Code answers itself', command('context'), system('local_command')],
    ['the same, its answer still to come', command('context')],
    ['a compaction', system('compact_boundary', { parentUuid: null, logicalParentUuid: 'a1' }), user('Summary', { isCompactSummary: true })],
    ["a command's output", command('compact'), user('<local-command-stdout>Compacted </local-command-stdout>')],
  ]) {
    assert.equal(open(...FIRST, ...recs), undefined, name);
  }
});

test('the point is found across a compaction and after a rewind; the first turn has none', () => {
  assert.deepEqual(open(user('first', { uuid: 'p1' }), call('Bash')), { before: 'p1' }, 'nothing comes before it');
  assert.deepEqual(open(attachment({ type: 'goal_status', met: false }), user('first', { uuid: 'p1' })), { before: 'p1' }, 'a parent is no earlier turn');
  // Compacted by itself in the middle of the running turn.
  const compacted = [system('compact_boundary', { uuid: 'c1', parentUuid: null, logicalParentUuid: 't1' }), user('Summary', { isCompactSummary: true })];
  assert.deepEqual(open(...FIRST, user('second', { uuid: 'p2' }), call('Bash'), { ...result(), uuid: 't1' }, ...compacted, call('Read')), { before: 'p2', at: 'a1' });
  // Compacted before it: the turn follows on from what the compaction left.
  assert.deepEqual(open(...FIRST, { ...compacted[0], logicalParentUuid: 'a1' }, { ...compacted[1], uuid: 'c2' }, user('third', { uuid: 'p3' }), call('Read')), { before: 'p3', at: 'c2' });
  // Rewound to before `second`: the turn that runs now follows on from the first.
  const rewound = [...FIRST, user('second', { uuid: 'p2' }), said(text('cut')), { bare: true, type: 'last-prompt', rewound: true, cutUuid: 'p2', leafUuid: 'a1' }];
  assert.deepEqual(open(...rewound, user('third', { uuid: 'p3', parentUuid: 'a1' }), call('Bash')), { before: 'p3', at: 'a1' });
  assert.equal(open(...FIRST, user('second', { uuid: 'p2' }), call('Bash'), { bare: true, type: 'last-prompt', rewound: true, cutUuid: 'p2', leafUuid: 'a1' }), undefined, 'the unfinished turn was cut');
  // The chain leads out of the log: what comes before is not known.
  assert.equal(open(user('second', { uuid: 'p2', parentUuid: 'gone' }), call('Bash')), undefined);
});

test('odd lines, records of a subagent and unknown types do not hide the turn', () => {
  const lines = [log(...FIRST, user('second', { uuid: 'p2' }), call('Bash'), { type: 'new-kind', uuid: 'n1' }, { ...said(text('run')), isSidechain: true }), 'null', '"text"', '{"type":"user","uuid":"t', ''].join('\n');
  assert.deepEqual(fork.readOriginal(lines), { messages: true, open: { before: 'p2', at: 'a1' }, loop: false, goal: false });
  assert.deepEqual(fork.readOriginal(''), { messages: false, loop: false, goal: false });
  assert.equal(fork.readOriginal(log(attachment({ type: 'environment' }), { bare: true, type: 'mode', mode: 'default' })).messages, false);
});

test('a /loop schedule and a /goal count until they are deleted, cleared or met', () => {
  const made = [call('CronCreate', { cron: '*/5 * * * *', prompt: 'TICK', recurring: true }), result('toolu_1', { toolUseResult: { id: '3b790799', recurring: true } })];
  const loop = (...recs) => fork.readOriginal(log(...FIRST, ...recs)).loop;
  assert.equal(loop(...made), true);
  assert.equal(loop(...made, call('CronDelete', { id: '3b790799' }, 'toolu_2'), result('toolu_2')), false);
  assert.equal(loop(...made, call('CronDelete', { id: 'another' }, 'toolu_2'), result('toolu_2')), true);
  assert.equal(loop(...made, call('CronDelete', { id: '3b790799' }, 'toolu_2'), user([{ type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: 'no' }])), true);
  assert.equal(loop(made[0]), false, 'not allowed yet');
  assert.equal(loop(made[0], user([{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'no' }])), false);
  assert.equal(loop(call('CronCreate', { cron: '7 3 1 1 *', prompt: 'once', recurring: false }), made[1]), false, 'one that runs once');
  const goal = (...recs) => fork.readOriginal(log(...FIRST, ...recs)).goal;
  const status = (met) => attachment({ type: 'goal_status', met, condition: 'the file is there' });
  assert.equal(goal(status(false), command('goal', 'the file is there')), true);
  assert.equal(goal(status(false), said(text('ok')), status(false)), true);
  assert.equal(goal(status(false), said(text('ok')), status(true)), false);
});

test('a fork takes what is there but a turn that is running, or all before the point picked; or it is refused', () => {
  const draft = { original: 'o', id: 'f' };
  const running = log(...FIRST, user('second', { uuid: 'p2' }), call('Bash'));
  const extent = (text_, working, point) => {
    const { state, ...rest } = fork.forkExtent({ ...draft, ...(point ? { point } : {}) }, { text: text_, working });
    return rest;
  };
  assert.deepEqual(extent(running, true), { point: { before: 'p2', at: 'a1' }, leavesOut: true });
  assert.deepEqual(extent(running, false), {}, 'nothing works on it, so the turn was cut short: a resume takes it too');
  assert.deepEqual(extent(log(...FIRST), true), {}, 'a process can say that it is busy after its turn is logged');
  assert.deepEqual(extent(running, true, { before: 'p2', at: 'a1' }), { point: { before: 'p2', at: 'a1' } }, 'picked, whatever runs');
  assert.deepEqual(extent(log(user('first')), true), { refused: fork.FORK_FIRST_TURN });
  assert.deepEqual(extent(log(user('first')), false), {});
  assert.deepEqual(extent('', false), { refused: fork.FORK_NO_MESSAGES });
  assert.deepEqual(extent(undefined, false, { before: 'x', at: 'y' }), { refused: fork.FORK_ORIGINAL_GONE });
});

// SA-739: a fork of the whole session, started because a picked point was lost on the way, is the one thing that must not be.
const PICKED = [...FIRST, user('second', { uuid: 'p2' }), said(text('two'), 'end_turn', { uuid: 'a2' }), user('third', { uuid: 'p3' }), said(text('three'), 'end_turn', { uuid: 'a3' })];
const marker = (cutUuid, leafUuid) => ({ bare: true, type: 'last-prompt', rewound: true, cutUuid, leafUuid });
/** A compaction as Claude Code 2.1.357 logs one that keeps the records `uuids`. */
const compaction = (last, uuids, trigger = 'auto') => [
  system('compact_boundary', { uuid: 'c1', parentUuid: null, logicalParentUuid: last, compactMetadata: { trigger, preservedMessages: { anchorUuid: 'c2', uuids, allUuids: uuids } } }),
  user('Summary', { uuid: 'c2', isCompactSummary: true }),
];

test('a point that was picked starts a fork at that point or no process at all', async () => {
  const lost = {
    'rewound to before it': [{ before: 'p3', at: 'a2' }, log(...PICKED, marker('p2', 'a1')), fork.FORK_POINT_GONE],
    'rewound, with a turn since': [{ before: 'p3', at: 'a2' }, log(...PICKED, marker('p2', 'a1'), user('other', { uuid: 'p4', parentUuid: 'a1' }), said(text('4'))), fork.FORK_POINT_GONE],
    'no such records': [{ before: 'x', at: 'y' }, log(...PICKED), fork.FORK_POINT_GONE],
    'the message is there, what came before is not': [{ before: 'p2', at: 'gone' }, log(user('second', { uuid: 'p2', parentUuid: 'gone' }), said(text('two'))), fork.FORK_POINT_GONE],
    'a message with nothing before it': [{ before: 'p1', at: '' }, log(...PICKED), fork.FORK_POINT_GONE],
    'a point with no record to stop at': [{ before: 'p1' }, log(...PICKED), fork.FORK_POINT_GONE],
    'a point that belongs to another message': [{ before: 'p3', at: 'a1' }, log(...PICKED), fork.FORK_POINT_GONE],
    'kept by a compaction since': [{ before: 'p3', at: 'a2' }, log(...PICKED.slice(0, 5), ...compaction('p3', ['a2', 'p3'])), fork.FORK_POINT_COMPACTED],
    'the original gone': [{ before: 'p3', at: 'a2' }, undefined, fork.FORK_ORIGINAL_GONE],
    'the original empty': [{ before: 'p3', at: 'a2' }, '', fork.FORK_POINT_GONE],
  };
  for (const working of [false, true]) {
    for (const [name, [point, original, error]] of Object.entries(lost)) {
      const draft = fork.newFork('o', point);
      const started = [];
      const unsent = [];
      const chat = new ClaudeChat({
        mode: 'ask',
        launch: () => ({ exe: 'claude', cwd: '.' }),
        spawn: (_exe, args) => {
          started.push(args);
          throw new Error('started');
        },
        onChange: () => undefined,
        onUnsent: (texts) => unsent.push(...texts),
        log: () => undefined,
        fork: fork.forkSource(draft, () => undefined, () => ({ text: original, working })),
      });
      for (const message of ['hello', 'hello again']) {
        chat.send(message);
        await waitFor(() => unsent.includes(message));
        assert.deepEqual(started, [], `${name}: no process`);
        assert.ok(chat.live.pieces.some((p) => p.kind === 'notice' && p.text.startsWith(error) && p.text.endsWith(fork.BACK_IN_BOX)), `${name}: ${JSON.stringify(chat.live.pieces)}`);
      }
      await chat.end();
    }
  }
});

test('a point that was picked still stands after what leaves the conversation before it alone', () => {
  const point = { before: 'p3', at: 'a2' };
  const stands = (original, is = {}, p = point) => {
    const { state, ...rest } = fork.forkExtent(fork.newFork('o', p), { text: original, working: true });
    assert.deepEqual(rest, { point: p });
    assert.deepEqual([!!state.point.compacted, !!state.point.half], [!!is.compacted, !!is.half]);
    return state;
  };
  stands(log(...PICKED));
  stands(log(...PICKED, user('fourth', { uuid: 'p4' }), call('Bash')));
  stands(log(...PICKED, marker('p3', 'a2')), {}, point);
  stands(log(...PICKED, marker('p3', 'a2'), user('other', { uuid: 'p4', parentUuid: 'a2' }), said(text('4'))));
  stands(log(...PICKED.slice(0, 5)), {}, point);
  // Compacted since: the fork has what came before in full, unless the compaction kept the point.
  stands(log(...PICKED, ...compaction('a3', ['a3'], 'manual')), { compacted: true });
  assert.ok(!fork.readOriginal(log(...PICKED, ...compaction('a3', ['a3']), marker('p3', 'a2')), point).point.compacted, 'the compaction was cut by a rewind');
  // Compacted before the message, with the point among what it kept: as in the log of a fork of a compacted session.
  const after = [...compaction('a2', ['a2']), said(text('two'), 'end_turn', { uuid: 'a2' }), user('third', { uuid: 'p3' })];
  stands(log(...after));
  // Sent into a turn: the fork holds that turn up to there. With the turn over by then, it is whole.
  const line = attachment({ type: 'queued_command', prompt: 'also', commandMode: 'prompt', source_uuid: 's1' }, { uuid: 'q1' });
  stands(log(...FIRST, user('second', { uuid: 'p2' }), call('Bash'), { ...result(), uuid: 't1' }, line, said(text('done'))), { half: true }, { before: 'q1', at: 't1' });
  stands(log(user('first', { uuid: 'p1' }), call('Bash'), { ...result(), uuid: 't1' }, line, said(text('done'))), { half: true }, { before: 'q1', at: 't1' });
  stands(log(...FIRST, line, user('also', { uuid: 'p2' })), {}, { before: 'q1', at: 'a1' });
  // A schedule or a goal made after the point is not in the fork.
  const made = [call('CronCreate', { cron: '*/5 * * * *', prompt: 'TICK', recurring: true }), result('toolu_1', { toolUseResult: { id: 'j' } }), attachment({ type: 'goal_status', met: false }), said(text('set'), 'end_turn', { uuid: 'a9' })];
  const early = stands(log(...FIRST, user('set them', { uuid: 'p2' }), ...made, user('third', { uuid: 'p3' })), {}, { before: 'p3', at: 'a9' });
  const late = stands(log(...FIRST, user('second', { uuid: 'p2' }), ...made), {}, { before: 'p2', at: 'a1' });
  assert.deepEqual([early.loop, early.goal, late.loop, late.goal], [true, true, false, false]);
});

test('the fork is found by its id in any project folder, and one with no message yet does not count', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-fork-'));
  try {
    const original = path.join(root, 'C--repo', 'o.jsonl');
    const write = (folder, id, body) => {
      fs.mkdirSync(path.join(root, folder), { recursive: true });
      fs.writeFileSync(path.join(root, folder, `${id}.jsonl`), body);
      return path.join(root, folder, `${id}.jsonl`);
    };
    const now = () => ({ text: log(...FIRST), working: false });
    const find = (id) => fork.findForkLog(id, original);
    write('C--repo', 'o', log(...FIRST));
    const draft = fork.newFork('o');
    const first = draft.id;
    assert.match(first, /^[0-9a-f-]{36}$/);
    assert.equal(find(first), undefined);
    assert.equal(fork.readForkTail(draft, original, 0), '', 'nothing is logged, rather than unreadable');
    assert.deepEqual(fork.forkStart(draft, find, now), { kind: 'fork', original: 'o', id: first });
    // Killed as it began the log: neither to resume nor to make again under that id.
    const begun = write('C--repo', first, `${JSON.stringify({ type: 'mode' })}\n${JSON.stringify({ type: 'user', uuid: 's', isSidechain: true })}\n{"type":"user","uu`);
    assert.deepEqual(find(first), { file: begun, holds: 'none' });
    const again = fork.forkStart(draft, find, now);
    assert.equal(again.kind, 'fork');
    assert.notEqual(again.id, first);
    assert.equal(draft.id, again.id, 'the tab keeps the new one');
    // There, in another folder, after a long first line.
    const there = write('C--elsewhere', draft.id, `${JSON.stringify({ type: 'attachment', uuid: 'x', pad: 'é'.repeat(1_200_000) })}\n${log(...FIRST)}`);
    assert.deepEqual(find(draft.id), { file: there, holds: 'message' });
    assert.deepEqual(fork.forkStart(draft, find, () => assert.fail('the original is not asked')), { kind: 'resume', id: draft.id, found: true });
    assert.match(fork.readForkTail(draft, original, 0), /"first"/);
    // One that can't be read, as when another program has it open for itself: here a folder of that name.
    for (const folder of ['C--repo', 'C--elsewhere']) {
      const held = fork.newFork('o');
      const { id } = held;
      fs.mkdirSync(path.join(root, folder, `${id}.jsonl`), { recursive: true });
      assert.equal(find(id).holds, 'unreadable', folder);
      assert.equal(fork.readForkTail(held, original, 0), undefined);
      for (const known of [undefined, id]) {
        held.known = known;
        assert.deepEqual(fork.forkStart(held, find, () => assert.fail('the original is not asked')), { kind: 'refused', error: fork.FORK_LOG_UNREADABLE });
      }
      assert.equal(held.id, id, 'it keeps its id');
    }
    // Claude Code said that it is there: found or not, it is not made again.
    const known = fork.newFork('o');
    known.known = known.id;
    assert.deepEqual(fork.forkStart(known, find, () => assert.fail('the original is not asked')), { kind: 'resume', id: known.id, found: false });
    // The original decides only while there is no fork.
    assert.deepEqual(fork.forkStart(fork.newFork('o'), find, () => ({ text: undefined, working: false })), { kind: 'refused', error: fork.FORK_ORIGINAL_GONE });
    const held = path.join(root, 'C--repo', 'held.jsonl');
    fs.mkdirSync(held);
    assert.deepEqual(fork.forkExtent(fork.newFork('held'), fork.originalNow(held, false)), { refused: fork.FORK_ORIGINAL_UNREADABLE }, 'there, but it cannot be read');
    assert.deepEqual(fork.forkExtent(fork.newFork('x'), fork.originalNow(path.join(root, 'x.jsonl'), false)), { refused: fork.FORK_ORIGINAL_GONE });
    const picked = fork.newFork('o', { before: 'p2', at: 'a1' });
    const two = () => ({ text: log(...FIRST, user('second', { uuid: 'p2' })), working: false });
    assert.deepEqual(fork.forkStart(picked, find, two), { kind: 'fork', original: 'o', id: picked.id, at: 'a1' });
    assert.equal(fork.findForkLog('f', path.join(root, 'none', 'C--gone', 'o.jsonl')), undefined);
  } finally {
    removeTempFolder(root);
  }
});

test('what a fork is called and what its tab says', () => {
  assert.equal(fork.forkName('Plan the release'), 'Fork: Plan the release');
  assert.equal(fork.forkName('Fork: Fork:  Plan\nthe release '), 'Fork: Plan the release');
  assert.equal(fork.forkFailed('No conversation found', true), 'The fork was not started: No conversation found. Your message is back in the box.');
  assert.equal(fork.forkFailed('It broke!', false), 'The fork was not started: It broke!');
  const always = fork.forkNotice({});
  assert.match(always, /^This fork has not started\. .* Both sessions work on the same files\.$/);
  const all = fork.forkNotice({ leavesOut: true, background: true, loop: true, goal: true });
  assert.ok(all.startsWith(`${always} `));
  for (const part of [/That turn is not part of the fork\./, /background work stays/, /\/loop schedule/, /\/goal, which/]) {
    assert.match(all, part);
    assert.doesNotMatch(always, part);
  }
  // Before a message that was picked (SA-739).
  const picked = fork.forkNotice({ picked: true });
  assert.match(picked, /^This fork has not started\. .* which is in the box to edit and send\. The original does not change\. Files stay as they are now, not as they were at that message, and both sessions work on them\.$/);
  const parts = fork.forkNotice({ picked: true, half: true, compacted: 'full', missing: 2 });
  assert.ok(parts.startsWith(`${picked} `));
  for (const part of [/had not finished/, /not the summary/, /2 of its images could not be put back\./]) {
    assert.match(parts, part);
    assert.doesNotMatch(picked, part);
  }
  assert.match(fork.forkNotice({ picked: true, missing: 1 }), / 1 of its images could not be put back\.$/);
  const refusal = fork.forkFailed('No message found with message.uuid of: 0b1c', true);
  assert.equal(refusal, "The fork was not started: No message found with message.uuid of: 0b1c. The original's conversation no longer has the point to fork at. Your message is back in the box.");
  assert.equal(fork.sessionIdInUse(['Error: Session ID 0b1c is already in use.']), true);
  assert.equal(fork.sessionIdInUse(['Error: Port 80 is already in use.', 'No conversation found with session ID: 0b1c']), false);
});

test('with the stand-in for claude: a fork, a crash after its init, and a second process that goes on in it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-fork-chat-'));
  const cwd = path.join(root, 'repo');
  const original = path.join(root, 'projects', 'C--repo', '0a0a0a0a-1111-4222-8333-000000000001.jsonl');
  const events = path.join(root, 'events.jsonl');
  const children = new Set();
  try {
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.dirname(original), { recursive: true });
    fs.writeFileSync(original, `${log(...FIRST, user('second', { uuid: 'p2' }), call('Bash'))}\n`);
    const before = fs.readFileSync(original);
    const noted = (event) => (fs.existsSync(events) ? fs.readFileSync(events, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === event);
    const starts = [];
    const makeChat = (draft, working, seen) => {
      const unsent = [];
      const find = (id) => fork.findForkLog(id, original);
      const chat = new ClaudeChat({
        sessionId: undefined,
        mode: 'ask',
        name: 'Fork: Plan',
        launch: () => ({ exe: 'claude', cwd }),
        spawn: (_exe, args) => {
          starts.push(args);
          const child = spawn(process.execPath, [path.join(__dirname, 'e2e', 'stand-in-claude.mjs'), ...args], { cwd, windowsHide: true, env: { ...process.env, CLAUDE_CONFIG_DIR: root, SESSIONSAI_E2E_EVENTS: events } });
          children.add(child);
          child.on('exit', () => children.delete(child));
          return child;
        },
        onChange: () => undefined,
        onUnsent: (texts) => unsent.push(...texts),
        log: () => undefined,
        readLog: (since) => fork.readForkTail(draft, original, since),
        fork: fork.forkSource(draft, find, () => ({ text: seen ?? fs.readFileSync(original, 'utf8'), working })),
      });
      return { chat, unsent };
    };

    const draft = fork.newFork(path.basename(original, '.jsonl'));
    const { chat, unsent } = makeChat(draft, true);
    chat.send('hello fork');
    await waitFor(() => fork.findForkLog(draft.id, original)?.holds === 'message' && fork.readForkTail(draft, original, 0).includes('hello fork'));
    [...children].forEach((c) => c.kill());
    await waitFor(() => !chat.active);
    assert.deepEqual(unsent, [], 'the fork has it');
    assert.deepEqual(noted('forked').map(({ original: o, at, records }) => ({ o, at, records })), [{ o: draft.original, at: 'a1', records: 2 }], 'the running turn stays out');
    chat.send('go on');
    await waitFor(() => fork.readForkTail(draft, original, 0).includes('go on'));
    chat.interrupt();
    await chat.end();
    assert.equal(noted('forked').length, 1);
    assert.deepEqual(fs.readdirSync(path.join(root, 'projects')).flatMap((d) => fs.readdirSync(path.join(root, 'projects', d))).sort(), [path.basename(original), `${draft.id}.jsonl`].sort(), 'one fork');
    const prompts = fork.readForkTail(draft, original, 0).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.type === 'user' && typeof r.message.content === 'string').map((r) => r.message.content);
    assert.deepEqual(prompts, ['first', 'hello fork', 'go on'], 'each message once');

    // The stand-in, as Claude Code, finds no such point though the log was judged to have it: refused, with no log, and the
    // message comes back. Sent again, it is asked for the same point, and never for the whole session.
    const wrong = fork.newFork(draft.original, { before: 'p2', at: 'nowhere' });
    const refused = makeChat(wrong, false, `${log(user('first', { uuid: 'nowhere' }), user('second', { uuid: 'p2' }))}\n`);
    refused.chat.send('hello');
    await waitFor(() => refused.unsent.length);
    assert.match(refused.chat.live.pieces.find((p) => p.kind === 'notice').text, /^The fork was not started: No message found with message\.uuid of: nowhere\. The original's .* Your message is back in the box\.$/);
    await waitFor(() => !refused.chat.active);
    refused.chat.send('hello again');
    await waitFor(() => refused.unsent.length === 2);
    await waitFor(() => !refused.chat.active);
    assert.deepEqual(refused.unsent, ['hello', 'hello again']);
    assert.deepEqual(starts.slice(-2).map((a) => [a.includes('--fork-session'), a[a.indexOf('--resume-session-at') + 1]]), [[true, 'nowhere'], [true, 'nowhere']]);
    // The point never goes to the original without --fork-session: that would cut it there.
    assert.ok(starts.every((a) => !a.includes('--resume-session-at') || a.includes('--fork-session')));
    assert.equal(fork.findForkLog(wrong.id, original), undefined);
    assert.ok(fs.readFileSync(original).equals(before), "the original's log is as it was");
  } finally {
    [...children].forEach((c) => c.kill());
    removeTempFolder(root);
  }
});
