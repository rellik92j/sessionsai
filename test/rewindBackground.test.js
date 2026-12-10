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

test('the existing fixtures list the same tasks: only an agent launched in a cut turn is dropped', () => {
  for (const name of fs.readdirSync(fixtures).filter((n) => n.endsWith('.jsonl') && n !== 'rewound-background-agent.jsonl')) {
    const text = fs.readFileSync(path.join(fixtures, name), 'utf8');
    const unmarked = text.split('\n').filter((l) => !l.includes('"rewound":true')).join('\n');
    assert.deepEqual(live.runningTasks(text), live.runningTasks(unmarked), name);
  }
});
