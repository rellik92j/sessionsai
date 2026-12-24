// The main session can resume a background subagent that ended, with SendMessage (SA-581). The log then has no "was
// resumed" notice: the only word of it is that call's result, and the resumed run's end notice carries that call's id.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const live = require('../out/liveSessions');

const fixtures = path.join(__dirname, 'fixtures', 'claude-code');
const parse = (name) =>
  fs
    .readFileSync(path.join(fixtures, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const track = (records, options) => {
  const tracker = live.trackTasks(options);
  for (const r of records) tracker.add(r);
  return { tasks: tracker.tasks(), ended: tracker.ended() };
};
const ts = (time) => Date.parse(`2026-12-20T${time}Z`);
const blocks = (r) => (Array.isArray(r.message?.content) ? r.message.content : []);
/** The index just past the result of the call `id`. */
const past = (records, id) => records.findIndex((r) => r.type === 'user' && blocks(r).some((p) => p.tool_use_id === id)) + 1;
/** The index just past the `queue-operation` queued at `time`. */
const queued = (records, time) => records.findIndex((r) => r.type === 'queue-operation' && Date.parse(r.timestamp) === ts(time)) + 1;

const log = parse('subagent-resumed-by-session.jsonl');
const DOCS = { kind: 'agent', id: 'a5810000000000001', name: 'docs-checker', description: 'Check the docs' };

test('an agent the session resumes with SendMessage is listed from each resume until that run ends', () => {
  const handedBack = log.findIndex((r) => r.type === 'user' && r.isMeta) + 1;
  // [from this many records on, what is listed since]: three resumes, ended by a hand-back or notice, a notice, a stop.
  const steps = [
    [0, undefined],
    [past(log, 'toolu_RS1'), ts('10:00:01.500')],
    [handedBack, undefined],
    [past(log, 'toolu_RS2'), ts('10:02:10.500')],
    [queued(log, '10:05:00.100'), undefined],
    [past(log, 'toolu_RS3'), ts('10:06:00.500')],
    [queued(log, '10:08:00.000'), undefined],
    [past(log, 'toolu_RS4'), ts('10:09:00.500')],
    [past(log, 'toolu_RS5'), undefined],
  ];
  steps.forEach(([n], i) => assert.ok(i === 0 || n > steps[i - 1][0], `step ${i} is in order`));
  for (let n = 0; n <= log.length; n++) {
    const since = steps.filter(([from]) => from <= n).at(-1)[1];
    assert.deepEqual(track(log.slice(0, n)).tasks, since ? [{ ...DOCS, since }] : [], `after ${n} records`);
  }
  assert.equal(track(log).ended, 1, 'one launch, so one end');
});

test("the last run's own notice, written after the resume with a later time, does not end the resumed run", () => {
  const upTo = log.slice(0, past(log, 'toolu_RS2'));
  const late = log[queued(log, '10:02:12.000') - 1];
  assert.match(late.content, /<tool-use-id>toolu_RS1</);
  assert.equal(track([...upTo, late]).tasks.length, 1);
  // Nor after a second resume, from the run before last.
  const second = log.slice(0, past(log, 'toolu_RS3'));
  assert.equal(track([...second, { ...late, timestamp: '2026-12-20T10:06:03.000Z' }]).tasks.length, 1);
});

test("the last run's end written just before the SendMessage result, with a later time, does not hide the resume", () => {
  const n = past(log, 'toolu_RS2');
  const result = log[n - 1];
  const running = [{ ...DOCS, since: ts('10:02:10.500') }];
  const note = { ...log[queued(log, '10:02:12.000') - 1], timestamp: '2026-12-20T10:02:10.540Z' };
  const copy = { ...log.find((r) => r.uuid === 'rs-8'), timestamp: note.timestamp };
  assert.deepEqual(track([...log.slice(0, n - 1), note, result]).tasks, running, 'the notice first');
  assert.deepEqual(track([...log.slice(0, n - 1), result, note]).tasks, running, 'the result first');
  const swapped = [...log.slice(0, n - 1), note, result, copy];
  assert.deepEqual(track(swapped).tasks, running, 'and its delivered copy after both');
  // The resumed run then ends as any other.
  assert.deepEqual(track([...swapped, log[queued(log, '10:05:00.100') - 1]]).tasks, []);
  // The same with its hand-back: queued just before the result with a later time, delivered after it.
  const handed = log.find((r) => r.type === 'user' && r.isMeta);
  const back = log[queued(log, '10:02:00.000') - 1];
  const before = log.slice(0, n - 1).filter((r) => r !== handed && r !== back);
  const late = [{ ...back, timestamp: note.timestamp }, result, { ...handed, timestamp: '2026-12-20T10:02:20.000Z' }];
  assert.deepEqual(track([...before, ...late]).tasks, running);
});

test("the resumed run's own end notice written before the SendMessage result keeps it off the list", () => {
  const n = past(log, 'toolu_RS2');
  const result = log[n - 1];
  const own = log[queued(log, '10:05:00.100') - 1];
  assert.match(own.content, /<tool-use-id>toolu_RS2</);
  // Its time can be before the result's or after it, in either order of the two records.
  for (const timestamp of ['2026-12-20T10:02:10.490Z', '2026-12-20T10:02:10.540Z']) {
    assert.deepEqual(track([...log.slice(0, n - 1), { ...own, timestamp }, result]).tasks, [], `the notice first, ${timestamp}`);
    assert.deepEqual(track([...log.slice(0, n - 1), result, { ...own, timestamp }]).tasks, [], `the result first, ${timestamp}`);
  }
});

test('a SendMessage result logged twice resumes the agent once', () => {
  const n = past(log, 'toolu_RS2');
  const running = track(log.slice(0, n)).tasks;
  assert.deepEqual(track([...log.slice(0, n), log[n - 1]]).tasks, running);
  const ended = log.slice(0, queued(log, '10:05:00.100'));
  assert.deepEqual(track([...ended, { ...log[n - 1], timestamp: '2026-12-20T10:05:30.000Z' }]).tasks, []);
});

test('a hand-back queued before the resume and delivered after it does not end the resumed run; the next one does', () => {
  // The resume comes before the delivery: the agent is still listed then, and runs from the resume.
  const handed = log.find((r) => r.type === 'user' && r.isMeta);
  const resumed = [...log.slice(0, past(log, 'toolu_RS2')).filter((r) => r !== handed)];
  const running = [{ ...DOCS, since: ts('10:02:10.500') }];
  // Delivered as a turn of its own, it has the delivery's time; mid-turn, the time it was queued at.
  assert.deepEqual(track([...resumed, { ...handed, timestamp: '2026-12-20T10:02:20.000Z' }]).tasks, running);
  const content = handed.message.content.replace(/^Another Claude session sent a message:\n/, '');
  const midTurn = { type: 'attachment', attachment: { type: 'queued_command', prompt: content, commandMode: 'prompt', origin: handed.origin }, uuid: 'rs-mid', timestamp: '2026-12-20T10:02:00.000Z' };
  assert.deepEqual(track([...resumed, midTurn]).tasks, running);
  const next = log.filter((r) => r.type === 'user' && r.isMeta)[1];
  const nextQueued = log[queued(log, '10:05:00.000') - 1];
  assert.deepEqual(track([...resumed, { ...handed, timestamp: '2026-12-20T10:02:20.000Z' }, nextQueued, next]).tasks, []);
});

test('a resumed run that stops to wait on its own background work is listed as waiting', () => {
  const end = log[queued(log, '10:05:00.100') - 1];
  const wait = { ...end, content: end.content.replace('finished', 'is waiting on its own background work') };
  assert.deepEqual(track([...log.slice(0, past(log, 'toolu_RS2')), wait]).tasks, [
    { ...DOCS, since: ts('10:02:10.500'), waiting: true, waitingSince: ts('10:05:00.100') },
  ]);
});

const queuedLog = parse('subagent-message-queued.jsonl');
const REVIEW = { kind: 'agent', id: 'a5810000000000002', name: undefined, description: 'Review the change' };

test('a message queued for an agent still running changes nothing', () => {
  const n = past(queuedLog, 'toolu_RQ2');
  const running = { tasks: [{ ...REVIEW, since: ts('11:00:01.500') }], ended: 0 };
  assert.deepEqual(track(queuedLog.slice(0, n - 1)), running);
  assert.deepEqual(track(queuedLog.slice(0, n)), running);
  assert.deepEqual(track(queuedLog.slice(0, past(queuedLog, 'toolu_RQ3') - 1)), { tasks: [], ended: 1 }, 'it ends as before');
});

test('a message queued for an agent the log has the end of says it runs again, until a notice with no call id', () => {
  const n = past(queuedLog, 'toolu_RQ3');
  assert.deepEqual(track(queuedLog.slice(0, n)).tasks, [{ ...REVIEW, since: ts('11:10:00.500') }]);
  assert.deepEqual(track(queuedLog.slice(0, queued(queuedLog, '11:15:00.020'))).tasks, []);
  assert.deepEqual(track(queuedLog), { tasks: [], ended: 1 });
  // Claude Code 2.1.332 wrote no `queuedForAgent`.
  const { queuedForAgent: _, ...older } = queuedLog[n - 1].toolUseResult;
  assert.equal(track([...queuedLog.slice(0, n - 1), { ...queuedLog[n - 1], toolUseResult: older }]).tasks.length, 1);
});

const foreground = parse('subagent-foreground-resumed.jsonl');

test('an agent that ran in the foreground is listed once it is resumed; a SendMessage that failed lists nothing', () => {
  assert.deepEqual(track(foreground.slice(0, past(foreground, 'toolu_RF1'))), { tasks: [], ended: 0 });
  assert.deepEqual(track(foreground.slice(0, past(foreground, 'toolu_RF2'))).tasks, [
    { kind: 'agent', id: 'a5810000000000003', name: 'Explore', description: 'Count the files', since: ts('12:01:00.500') },
  ]);
  assert.deepEqual(track(foreground.slice(0, past(foreground, 'toolu_RF3') - 1)).tasks, []);
  assert.deepEqual(track(foreground).tasks, [], 'the failed one');
  // An error result has a text in place of the object.
  const n = past(foreground, 'toolu_RF3');
  const error = structuredClone(foreground[n - 1]);
  error.toolUseResult = 'Error: Permission for this action was denied.';
  error.message.content[0].is_error = true;
  assert.deepEqual(track([...foreground.slice(0, n - 1), error]).tasks, []);
});

test('a resume of an agent this log never launched, or in a shape not known, lists nothing', () => {
  const n = past(log, 'toolu_RS2');
  assert.deepEqual(track(log.slice(n - 2, n)).tasks, []);
  const result = log[n - 1];
  for (const toolUseResult of [undefined, null, 'text', {}, { success: true, resumedAgentId: 7 }, { success: true, message: 5 }, { success: true, message: 'Sent.' }]) {
    assert.deepEqual(track([...log.slice(0, n - 1), { ...result, toolUseResult }]).tasks, [], JSON.stringify(toolUseResult));
  }
});

test('an agent marked unfinished by a resuming process loses the mark once SendMessage resumes it there', () => {
  const launched = log.slice(0, past(log, 'toolu_RS1'));
  const unfinished = {
    type: 'queue-operation',
    operation: 'enqueue',
    timestamp: '2026-12-20T10:01:30.000Z',
    content: `<task-notification>\n<task-id>${DOCS.id}</task-id>\n<status>stopped</status>\n<summary>Background agent "Check the docs" didn't finish before the previous session ended</summary>\n</task-notification>`,
  };
  assert.equal(track([...launched, unfinished]).tasks[0].orphaned, true);
  const send = log.slice(past(log, 'toolu_RS2') - 2, past(log, 'toolu_RS2'));
  assert.deepEqual(track([...launched, unfinished, ...send]).tasks, [{ ...DOCS, since: ts('10:02:10.500') }]);
});

test("in a subagent's own log, an agent it resumed is still running", () => {
  const own = log.slice(0, past(log, 'toolu_RS2')).map((r) => (r.uuid ? { ...r, isSidechain: true } : r));
  assert.equal(track(own, { sidechain: true }).tasks.length, 1);
  assert.deepEqual(track(own).tasks, []);
});

test('the Live notice and the warning count the resumed agent only for a process up at the resume', () => {
  const tasks = track(log.slice(0, past(log, 'toolu_RS2'))).tasks;
  const terminal = (startedAt) => ({ pid: 1, sessionId: 's', entrypoint: 'cli', status: 'idle', startedAt });
  const notice = (p) => live.renderLiveNotice({ elsewhere: [p], own: undefined, holders: [p] }, tasks, undefined, ts('10:03:00.000'));
  const warning = (p) => live.liveWarning('Docs', p, live.tasksOf(tasks, p), 'Resuming it');
  // Started after the launch and before the resume.
  const before = terminal(ts('10:01:00.000'));
  assert.match(notice(before), /<li class="live-task">.*Check the docs/);
  assert.match(warning(before), /Check the docs/);
  const after = terminal(ts('10:02:30.000'));
  assert.doesNotMatch(notice(after), /live-task"/);
  assert.doesNotMatch(warning(after), /Check the docs/);
});
