// Stopping a running background shell from the Live notice (SA-294): what the main log records for a stopped shell,
// when the notice offers Stop, its markup and its confirm. The stop_task line with a shell id is in claudeChat.test.js.
// The same queue enqueue also ends a background agent that finishes mid-turn (SA-300).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const live = require('../out/liveSessions');
const { renderLiveNotice } = live;
const { shellStopButtonHtml, shellStopConfirm, shellNotRunningNote, SHELL_STOP_TITLE, SHELL_STOPPING_TITLE } = require('../out/runMessage');
/** Who has the session open, for renderLiveNotice: the other processes, else this window's chat, and every holder. */
const at = (elsewhere, own) => ({ elsewhere, own, holders: own ? [...elsewhere, own] : elsewhere });

const fixtures = path.join(__dirname, 'fixtures', 'claude-code');
const log = fs.readFileSync(path.join(fixtures, 'background-shell-stopped.jsonl'), 'utf8');
const lines = log.split('\n').filter(Boolean);
/** The log up to and including its first line that has `text`. */
const upTo = (text) => lines.slice(0, lines.findIndex((l) => l.includes(text)) + 1).join('\n');
const ids = (tasks) => tasks.map((t) => t.id);

test('a shell stopped while the session is idle ends at the queue\'s enqueue, the only word the log has of it', () => {
  assert.deepEqual(ids(live.runningTasks(log)), ['b3stop0003'], 'the one not stopped still runs');
  // Before its enqueue, the idle-stopped shell was running.
  const before = lines.slice(0, -1).join('\n');
  assert.deepEqual(ids(live.runningTasks(before)), ['b2stop0002', 'b3stop0003']);
});

test('a shell stopped mid-turn ends at the enqueue, and its later queued_command and remove do not end it again', () => {
  // The enqueue alone: written the moment it was stopped, while a tool call still ran.
  assert.deepEqual(ids(live.runningTasks(upTo('"operation":"enqueue","timestamp":"2026-12-04T10:00:06'))), ['b2stop0002', 'b3stop0003']);
  const tracker = live.trackTasks();
  for (const l of upTo('"operation":"remove"').split('\n')) tracker.add(JSON.parse(l));
  assert.deepEqual(ids(tracker.tasks()), ['b2stop0002', 'b3stop0003']);
  assert.equal(tracker.ended(), 1, 'counted once');
});

test('a queued plain prompt, a dequeue or a remove ends nothing', () => {
  const launched = upTo('"tool_use_id":"toolu_SHC"');
  const extra = [
    { type: 'queue-operation', operation: 'enqueue', content: 'Is b3stop0003 still running? <task-id>b3stop0003</task-id>' },
    { type: 'queue-operation', operation: 'dequeue' },
    { type: 'queue-operation', operation: 'remove', content: '<task-notification>\n<task-id>b3stop0003</task-id>\n<status>killed</status>\n</task-notification>' },
    { type: 'queue-operation', operation: 'enqueue' },
    { type: 'queue-operation', operation: 'enqueue', content: 42 },
  ];
  const tasks = live.runningTasks(`${launched}\n${extra.map((r) => JSON.stringify(r)).join('\n')}\n`);
  assert.deepEqual(ids(tasks), ['b1stop0001', 'b2stop0002', 'b3stop0003']);
});

test('a shell keeps its command for the confirm; the name is still its description or the first line', () => {
  const tasks = live.runningTasks(upTo('"tool_use_id":"toolu_SHC"'));
  assert.deepEqual(
    tasks.map((t) => [t.id, t.description, t.command]),
    [
      ['b1stop0001', 'Watch the build', 'npm run build -- --watch'],
      ['b2stop0002', 'Serve the docs', 'npx serve docs\n# keeps running'],
      ['b3stop0003', 'tail -f app.log', 'tail -f app.log'],
    ],
  );
});

/** The tracker's whole output after reading `records`: the tasks with every field, and how many it saw end. */
const track = (records) => {
  const tracker = live.trackTasks();
  for (const r of records) tracker.add(r);
  return { tasks: tracker.tasks(), ended: tracker.ended() };
};
const parse = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return undefined;
      }
    });

const agentLog = fs.readFileSync(path.join(fixtures, 'background-agent-finished-mid-turn.jsonl'), 'utf8');
const agentRecords = parse(agentLog);
const STILL_RUNNING = {
  kind: 'agent',
  id: 'a6000000000000006',
  name: 'writer',
  description: 'Draft the changelog',
  since: Date.parse('2026-12-05T09:00:01.300Z'),
};

test('a background agent finishing mid-turn ends at the enqueue, once, and its queued_command and remove do not list or end it again', () => {
  const at = (pred) => agentRecords.findIndex(pred) + 1;
  const enqueued = at((r) => r.type === 'queue-operation' && r.operation === 'enqueue' && String(r.content).includes('a5000000000000005'));
  const launched = at((r) => r.toolUseResult?.agentId === 'a6000000000000006');
  // Both launched and running while the foreground call runs.
  assert.deepEqual(track(agentRecords.slice(0, launched)), {
    tasks: [
      {
        kind: 'agent',
        id: 'a5000000000000005',
        name: undefined,
        description: 'Survey the parsers',
        since: Date.parse('2026-12-05T09:00:01.100Z'),
      },
      STILL_RUNNING,
    ],
    ended: 0,
  });
  // From its enqueue on, through the tool result, the queued_command, the remove and the reply: the finished agent
  // is never listed again, it ends exactly once, and the other one stays, not waiting.
  for (let n = enqueued; n <= agentRecords.length; n++) {
    assert.deepEqual(track(agentRecords.slice(0, n)), { tasks: [STILL_RUNNING], ended: 1 }, `after record ${n}`);
  }
  // Before its enqueue it still ran.
  assert.deepEqual(
    ids(track(agentRecords.slice(0, enqueued - 1)).tasks),
    ['a5000000000000005', 'a6000000000000006'],
  );
});

const waitLog = fs.readFileSync(path.join(fixtures, 'waiting-agent-notice-queued-mid-turn.jsonl'), 'utf8');
const waitRecords = parse(waitLog);
const WAITING = {
  kind: 'agent',
  id: 'a7000000000000007',
  name: undefined,
  description: 'Watch the release checks',
  since: Date.parse('2026-12-05T10:00:01.100Z'),
  waiting: true,
  waitingSince: Date.parse('2026-12-05T10:00:08.000Z'),
};
const waitingNotice = waitRecords.find((r) => r.type === 'queue-operation' && r.operation === 'enqueue' && String(r.content).includes('is waiting on')).content;

test("a waiting agent's notice queued mid-turn: waitingSince stays at the enqueue through its queued_command and remove", () => {
  const enqueued = waitRecords.findIndex((r) => r.type === 'queue-operation' && r.content === waitingNotice) + 1;
  assert.deepEqual(track(waitRecords.slice(0, enqueued - 1)).tasks.map((t) => t.waiting), [undefined], 'not waiting before it');
  for (let n = enqueued; n <= waitRecords.length; n++) {
    assert.deepEqual(track(waitRecords.slice(0, n)), { tasks: [WAITING], ended: 0 }, `after record ${n}`);
  }
  // Without the enqueue, the queued_command is the first word of the wait, and its time is when it started.
  const delivered = waitRecords.find((r) => r.attachment?.type === 'queued_command');
  assert.deepEqual(track(waitRecords.filter((r) => r.type !== 'queue-operation')), {
    tasks: [{ ...WAITING, waitingSince: Date.parse(delivered.timestamp) }],
    ended: 0,
  });
});

test('a later notice with other text is a new wait and moves waitingSince; the same text again, as a user record, does not', () => {
  const resumed = waitingNotice.replace('The release checks are running.', 'Half the release checks have passed.');
  const later = (ts, content) => ({ type: 'user', isSidechain: false, message: { role: 'user', content }, origin: { kind: 'task-notification', producer: 'session-task' }, timestamp: ts });
  const same = track([...waitRecords, later('2026-12-05T10:05:00.000Z', waitingNotice)]);
  assert.deepEqual(same, { tasks: [WAITING], ended: 0 });
  const next = track([...waitRecords, later('2026-12-05T10:05:00.000Z', resumed), later('2026-12-05T10:05:01.000Z', resumed)]);
  assert.deepEqual(next, { tasks: [{ ...WAITING, waitingSince: Date.parse('2026-12-05T10:05:00.000Z') }], ended: 0 });
  // Its final notice still ends it.
  const done = resumed.replace('is waiting on its own background work', 'completed');
  assert.deepEqual(track([...waitRecords, later('2026-12-05T10:06:00.000Z', done)]), { tasks: [], ended: 1 });
});

test('the existing fixtures read the same: the whole tracker output in each is unchanged by the enqueue', () => {
  // Each fixture as it ends, and with its queue-operation records left out: the enqueue only ever says sooner what a
  // later record of the same log says too, so the tasks (with every field, waiting ones included) and the count of
  // those ended are the same either way. The exceptions, by design: in the waiting-notice fixture the enqueue is when
  // the wait started, so its waitingSince is earlier (checked above), and in the two stopped ones only an enqueue says
  // that the user stopped the task.
  const skip = new Set(['background-shell-stopped.jsonl', 'resume-stopped-notice.jsonl', 'waiting-agent-notice-queued-mid-turn.jsonl']);
  for (const name of fs.readdirSync(fixtures).filter((n) => n.endsWith('.jsonl') && !skip.has(n))) {
    const records = parse(fs.readFileSync(path.join(fixtures, name), 'utf8'));
    const without = records.filter((r) => r?.type !== 'queue-operation');
    assert.deepEqual(track(records), track(without), name);
  }
  assert.deepEqual(track(agentRecords), { tasks: [STILL_RUNNING], ended: 1 }, 'the agent fixture is among them');
  const bt = live.runningTasks(fs.readFileSync(path.join(fixtures, 'background-tasks.jsonl'), 'utf8'));
  assert.deepEqual(ids(bt), ['a1000000000000001', 'a3000000000000003', 'b1shell01']);
});

const OWN = { pid: 1, sessionId: 'd9000000-1111-4222-8333-944455556666' };
const SHELLS = [
  { kind: 'shell', id: 'b2stop0002', description: 'Serve the docs', command: 'npx serve docs', since: 0 },
  { kind: 'shell', id: 'b3stop0003', description: 'tail -f app.log', since: 0 },
];
const rows = (html) => [...html.matchAll(/<li class="live-task">([\s\S]*?)<\/li>/g)].map((m) => m[1]);

test("a shell's Stop is at its row's end, only when this window's chat can stop it", () => {
  const can = renderLiveNotice(at([], OWN), SHELLS, new Map([['b2stop0002', { stop: 'can' }]]), 1000);
  const [first, second] = rows(can);
  assert.match(first, /<button class="icon-btn live-stop" data-cmd="stopShell" data-arg="b2stop0002"/);
  assert.ok(first.endsWith('</button>'), 'the last thing on the row');
  assert.ok(first.indexOf('live-meta') < first.indexOf('live-stop'));
  assert.match(first, /aria-label="Stop background shell &quot;Serve the docs&quot;"/);
  assert.ok(first.includes(`title="${SHELL_STOP_TITLE}"`));
  assert.doesNotMatch(second, /<button/, 'a shell with no stop state has none');
  assert.doesNotMatch(can, /stopSubagent/);
  // Stopping: disabled, and says so.
  const stopping = rows(renderLiveNotice(at([], OWN), SHELLS, new Map([['b2stop0002', { stop: 'stopping' }]]), 1000))[0];
  assert.match(stopping, /class="icon-btn live-stop stopping"[^>]* disabled>/);
  assert.ok(stopping.includes(`title="${SHELL_STOPPING_TITLE}"`));
  assert.match(stopping, /codicon-loading/);
  // The notice for another process (a terminal) never has a Stop, whatever it is given.
  const elsewhere = renderLiveNotice(at([{ ...OWN, pid: 2, entrypoint: 'cli' }]), SHELLS, new Map([['b2stop0002', { stop: 'can' }]]), 1000);
  assert.match(elsewhere, /Another Claude Code process has this session open/);
  assert.doesNotMatch(elsewhere, /live-stop/);
  // A step or tokens keyed by a shell's id are still not shown.
  assert.doesNotMatch(renderLiveNotice(at([], OWN), SHELLS, new Map([['b2stop0002', { step: 'nope', tokens: 5, stop: 'can' }]]), 1000), /nope|↓/);
});

test('the shell Stop button escapes what comes from the log', () => {
  const html = shellStopButtonHtml('x"><b>', 'background shell "a <name>"');
  assert.match(html, /data-arg="x&quot;&gt;&lt;b&gt;"/);
  assert.match(html, /aria-label="Stop background shell &quot;a &lt;name&gt;&quot;"/);
});

test('the confirm names the shell and its command, and its button is the only way on', () => {
  const c = shellStopConfirm('Serve the docs', 'npx serve docs');
  assert.equal(c.message, 'Stop the background shell "Serve the docs"?');
  assert.match(c.detail, /^Command: npx serve docs\n\n/);
  assert.match(c.detail, /main session carries on/);
  assert.match(c.detail, /cannot be undone/);
  assert.equal(c.button, 'Stop Shell');
  assert.equal(c.keep, 'Keep It Running');
  assert.doesNotMatch(shellStopConfirm('tail', undefined).detail, /Command:/);
  const long = shellStopConfirm('x', 'y'.repeat(1000)).detail.split('\n')[0];
  assert.ok(long.length < 320 && long.endsWith('…'), 'a long command is cut');
  assert.equal(shellNotRunningNote('Serve the docs'), 'The background shell "Serve the docs" had already finished, so there was nothing to stop.');
});
