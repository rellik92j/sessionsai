// SA-421: background tasks and a conversation rewind. Claude Code 2.1.340 stops the background agents launched in the
// turns a rewind cuts and writes nothing of it in the main log; background shells launched there, and anything launched
// before the prompt, run on (docs/dev/rewind-and-checkpoints.md). The fixture has the probe's record shapes; its text,
// ids and paths are made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const live = require('../out/liveSessions');

const fixtures = path.join(__dirname, 'fixtures', 'claude-code');
const log = fs.readFileSync(path.join(fixtures, 'rewound-background-agent.jsonl'), 'utf8');
const lines = log.split('\n').filter(Boolean);
/** The log as it was before the rewind: its last line is the rewind's marker. */
const beforeRewind = lines.slice(0, -1).join('\n');
const u = (n) => `5a421000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ids = (tasks) => tasks.map((t) => t.id);

test('an agent whose launch a rewind cut has ended; a shell launched there and an agent from a kept turn run on', () => {
  assert.deepEqual(ids(live.runningTasks(beforeRewind)), ['a421kept00000001', 'a421cut000000001', 'b421wait01']);
  assert.deepEqual(ids(live.runningTasks(log)), ['a421kept00000001', 'b421wait01']);
  const tracker = live.trackTasks();
  for (const l of lines) tracker.add(JSON.parse(l));
  assert.equal(tracker.ended(), 1, 'the cut agent counts as ended');
});

test('the tasks a rewind to a prompt would cut: those launched from that prompt on, along its branch', () => {
  assert.deepEqual([...live.tasksLaunchedFrom(beforeRewind, u(5))].sort(), ['a421cut000000001', 'b421wait01']);
  assert.deepEqual([...live.tasksLaunchedFrom(beforeRewind, u(1))].sort(), ['a421cut000000001', 'a421kept00000001', 'b421wait01']);
  // After the rewind the cut agent is no longer listed; the shell still is.
  assert.deepEqual([...live.tasksLaunchedFrom(log, u(5))], ['b421wait01']);
  assert.equal(live.tasksLaunchedFrom(log, 'not-in-this-log').size, 0);
  assert.equal(live.tasksLaunchedFrom('', u(5)).size, 0);
});

test('a prompt taken into a running turn is found by its source_uuid, cut at its attachment', () => {
  const rec = (n, parent, extra) => JSON.stringify({ parentUuid: parent && u(parent), isSidechain: false, uuid: u(n), timestamp: `2026-12-09T11:00:${String(n).padStart(2, '0')}.000Z`, ...extra });
  const SOURCE = '5a421000-9999-4000-8000-000000000001';
  const midTurn = [
    rec(20, null, { type: 'user', message: { role: 'user', content: 'Run a long tool call.' } }),
    rec(21, 20, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_SH', name: 'Bash', input: { command: 'serve', run_in_background: true } }] } }),
    rec(22, 21, { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_SH', type: 'tool_result', content: 'Command running in background with ID: b421early.' }] }, toolUseResult: { backgroundTaskId: 'b421early' } }),
    rec(23, 22, { type: 'attachment', attachment: { type: 'queued_command', prompt: 'Also start the checker.', source_uuid: SOURCE } }),
    rec(24, 23, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_AG', name: 'Agent', input: { description: 'Check', run_in_background: true } }] } }),
    rec(25, 24, { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_AG', type: 'tool_result', content: 'Async agent launched successfully.\nagentId: a421late00000001' }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a421late00000001' } }),
  ];
  assert.deepEqual([...live.tasksLaunchedFrom(midTurn.join('\n'), SOURCE)], ['a421late00000001']);
  const marker = JSON.stringify({ type: 'last-prompt', leafUuid: u(22), explicit: true, rewound: true, cutUuid: u(23), sessionId: 's' });
  assert.deepEqual(ids(live.runningTasks([...midTurn, marker].join('\n'))), ['b421early']);
});

test('a rewind marker naming nothing listed, or malformed, ends nothing', () => {
  for (const extra of [
    { type: 'last-prompt', rewound: true, cutUuid: 'nowhere' },
    { type: 'last-prompt', rewound: true },
    { type: 'last-prompt', rewound: 'yes', cutUuid: u(5) },
    { type: 'last-prompt', cutUuid: u(5) },
  ]) {
    assert.deepEqual(ids(live.runningTasks(`${beforeRewind}\n${JSON.stringify(extra)}\n`)), ['a421kept00000001', 'a421cut000000001', 'b421wait01'], JSON.stringify(extra));
  }
});

test('SA-439: the agents a rewind ended are kept by id, and one resumed since is taken out', () => {
  const cut = (text) => {
    const tracker = live.trackTasks();
    for (const l of text.split('\n').filter(Boolean)) tracker.add(JSON.parse(l));
    return [...tracker.cutByRewind()];
  };
  assert.deepEqual(cut(beforeRewind), [], 'nothing before the rewind');
  assert.deepEqual(cut(log), ['a421cut000000001'], 'not the shell from the cut turn, nor the agent from the kept one');
  // Resumed from its transcript view after the rewind: listed again, so no longer one the rewind ended.
  const resumed = JSON.stringify({
    parentUuid: u(4),
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: '<task-notification>\n<task-id>a421cut000000001</task-id>\n<summary>Agent "Sleep, then write" was resumed by the user</summary>\n</task-notification>' },
    uuid: u(30),
    timestamp: '2026-12-09T10:05:00.000Z',
  });
  assert.deepEqual(cut(`${log}\n${resumed}`), []);
  assert.ok(ids(live.runningTasks(`${log}\n${resumed}`)).includes('a421cut000000001'));
  // The transcript's one parse gives the same set.
  const { parseTranscriptAndTasks } = require('../out/transcripts');
  assert.deepEqual([...parseTranscriptAndTasks({ id: '5a421000-1111-4222-8333-944455556666', filePath: 'x.jsonl', source: 'claude' }, log).cutByRewind], ['a421cut000000001']);
});

test("SA-439: a cut agent's run box is off though its own log has no interrupt row", async () => {
  const { SubagentProgressReader } = require('../out/subagentProgress');
  const { runEnded, runMessageBlock, RUN_FINISHED_REASON, RUN_REWINDING_REASON } = require('../out/runMessage');
  const own = await new SubagentProgressReader().read(path.join(fixtures, 'rewound-agent-no-interrupt', 'agent-a421cut000000001.jsonl'));
  assert.equal(own.finished, false, 'its own log, with the row removed, says nothing of an end');
  const tracker = live.trackTasks();
  for (const l of lines) tracker.add(JSON.parse(l));
  const tasks = tracker.tasks();
  // After the re-read the transcript no longer lists it as a subagent, so nothing says it ran in the background.
  const state = (cutByRewind) => ({ ownFinished: own.finished, listedBackground: false, running: tasks.some((t) => t.id === 'a421cut000000001'), cutByRewind });
  assert.equal(runEnded(state(tracker.cutByRewind().has('a421cut000000001'))), true);
  assert.equal(runMessageBlock({ finished: true, elsewhere: false, chat: true, background: true }), RUN_FINISHED_REASON);
  // Without the rewind's word, as before SA-439: the box stayed on.
  assert.equal(runEnded(state(false)), false);
  // The other ways a run ends are as they were.
  assert.equal(runEnded({ ownFinished: true, listedBackground: false, running: undefined, cutByRewind: false }), true);
  assert.equal(runEnded({ ownFinished: false, listedBackground: true, running: false, cutByRewind: false }), true);
  assert.equal(runEnded({ ownFinished: false, listedBackground: true, running: true, cutByRewind: false }), false);
  assert.equal(runEnded({ ownFinished: false, listedBackground: true, running: undefined, cutByRewind: false }), false, 'the main log not read yet');
  assert.equal(runMessageBlock({ finished: false, rewinding: true, elsewhere: false, chat: true, background: true }), RUN_REWINDING_REASON);
});

test('the existing fixtures list the same tasks: only an agent launched in a cut turn is dropped', () => {
  for (const name of fs.readdirSync(fixtures).filter((n) => n.endsWith('.jsonl') && n !== 'rewound-background-agent.jsonl')) {
    const text = fs.readFileSync(path.join(fixtures, name), 'utf8');
    const unmarked = text.split('\n').filter((l) => !l.includes('"rewound":true')).join('\n');
    assert.deepEqual(live.runningTasks(text), live.runningTasks(unmarked), name);
    const tracker = live.trackTasks();
    for (const l of text.split('\n')) {
      try {
        tracker.add(JSON.parse(l));
      } catch {
        // Not a record.
      }
    }
    assert.equal(tracker.cutByRewind().size, 0, `${name}: no agent a rewind ended`);
  }
});
