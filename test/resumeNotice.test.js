// A process that resumes a session while another still runs one of its background subagents writes a "didn't finish
// before the previous session ended" stopped notice for it (SA-306). That is the resuming process's view: the agent is
// marked, not ended, and counts as running only while a process from before its launch holds the session.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const live = require('../out/liveSessions');
/** Who has the session open, for renderLiveNotice: the other processes, else this window's chat, and every holder. */
const at = (elsewhere, own) => ({ elsewhere, own, holders: own ? [...elsewhere, own] : elsewhere });

const fixtures = path.join(__dirname, 'fixtures', 'claude-code');
const parse = (name) =>
  fs
    .readFileSync(path.join(fixtures, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
/** The tracker's whole output after reading `records`. */
const track = (records) => {
  const tracker = live.trackTasks();
  for (const r of records) tracker.add(r);
  return { tasks: tracker.tasks(), ended: tracker.ended() };
};
const isNotice = (r) => (r.type === 'queue-operation' && r.operation === 'enqueue' && String(r.content).includes('<task-notification>')) || (r.type === 'user' && r.origin?.kind === 'task-notification');

const single = parse('resume-unfinished-notice.jsonl');
const SLEEPER = { kind: 'agent', id: 'a3060000000000001', name: 'sleeper', description: 'Sleep a while', since: Date.parse('2026-12-05T11:00:01.500Z') };

test('the resume notice marks the agent orphaned and does not end it; its enqueue and user record read the same', () => {
  const first = single.findIndex(isNotice) + 1;
  for (let n = 1; n < first; n++) {
    assert.equal(track(single.slice(0, n)).tasks.some((t) => t.orphaned), false, `not orphaned before the notice (record ${n})`);
  }
  assert.deepEqual(track(single.slice(0, first - 1)), { tasks: [SLEEPER], ended: 0 });
  for (let n = first; n <= single.length; n++) {
    assert.deepEqual(track(single.slice(0, n)), { tasks: [{ ...SLEEPER, orphaned: true }], ended: 0 }, `after record ${n}`);
  }
  // The user record alone, without its enqueue, says the same.
  assert.deepEqual(track(single.filter((r) => r.type !== 'queue-operation')), { tasks: [{ ...SLEEPER, orphaned: true }], ended: 0 });
});

const notice = (status, { toolUseId, ids = [SLEEPER.id], summary = 'Agent "Sleep a while" finished' } = {}) => ({
  type: 'user',
  isSidechain: false,
  message: {
    role: 'user',
    content: `<task-notification>\n${ids.map((i) => `<task-id>${i}</task-id>\n`).join('')}${toolUseId ? `<tool-use-id>${toolUseId}</tool-use-id>\n` : ''}<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`,
  },
  origin: { kind: 'task-notification', producer: 'session-task' },
  timestamp: '2026-12-05T11:01:00.000Z',
});

test("the launching process's own end still ends an orphaned agent, by id or by its call's id", () => {
  assert.deepEqual(track([...single, notice('completed', { toolUseId: 'toolu_RU1' })]), { tasks: [], ended: 1 });
  assert.deepEqual(track([...single, notice('killed', { toolUseId: 'toolu_RU1' })]), { tasks: [], ended: 1 });
  assert.deepEqual(track([...single, notice('completed', { toolUseId: 'toolu_other' })]), { tasks: [], ended: 1 }, 'by its id');
  assert.deepEqual(track([...single, notice('completed', { ids: [], toolUseId: 'toolu_RU1' })]), { tasks: [], ended: 1 }, "by its call's id");
});

test('a stopped notice with a tool-use-id is a real stop and still ends the task, as before', () => {
  const launched = single.slice(0, single.findIndex(isNotice));
  assert.deepEqual(track([...launched, notice('stopped', { toolUseId: 'toolu_RU1' })]), { tasks: [], ended: 1 });
  assert.deepEqual(track([...launched, notice('killed', { toolUseId: 'toolu_RU1' })]), { tasks: [], ended: 1 });
  // A completed notice with no tool-use-id (an older shape) still ends it too: only "stopped" without one is the resume's.
  assert.deepEqual(track([...launched, notice('completed')]), { tasks: [], ended: 1 });
});

test('a waiting agent orphaned keeps its wait and its waitingSince; a later wait notice keeps the mark', () => {
  const launched = single.slice(0, single.findIndex(isNotice));
  const wait = { ...notice('completed', { toolUseId: 'toolu_RU1', summary: 'Agent "Sleep a while" is waiting on its own background work' }), timestamp: '2026-12-05T11:00:03.000Z' };
  const waiting = { ...SLEEPER, waiting: true, waitingSince: Date.parse('2026-12-05T11:00:03.000Z') };
  assert.deepEqual(track([...launched, wait]), { tasks: [waiting], ended: 0 });
  const resume = single.slice(single.findIndex(isNotice));
  assert.deepEqual(track([...launched, wait, ...resume]), { tasks: [{ ...waiting, orphaned: true }], ended: 0 });
  const again = { ...wait, message: { ...wait.message, content: wait.message.content.replace('background work', 'background work again') }, timestamp: '2026-12-05T11:00:09.000Z' };
  assert.deepEqual(track([...launched, wait, ...resume, again]), {
    tasks: [{ ...waiting, waitingSince: Date.parse('2026-12-05T11:00:09.000Z'), orphaned: true }],
    ended: 0,
  });
});

test('a batched notice marks every task it names, ignores the ones not listed, and a later end still ends one', () => {
  const batched = parse('resume-unfinished-notice-batched.jsonl');
  const REVIEWER = { kind: 'agent', id: 'a3060000000000002', name: 'reviewer', description: 'Review the diff', since: Date.parse('2026-12-05T12:00:01.200Z') };
  const WRITER = { kind: 'agent', id: 'a3060000000000003', name: undefined, description: 'Draft the notes', since: Date.parse('2026-12-05T12:00:01.600Z') };
  const first = batched.findIndex(isNotice) + 1;
  assert.deepEqual(track(batched.slice(0, first - 1)), { tasks: [REVIEWER, WRITER], ended: 0 });
  assert.deepEqual(track(batched.slice(0, first)), { tasks: [{ ...REVIEWER, orphaned: true }, { ...WRITER, orphaned: true }], ended: 0 });
  const done = batched.findIndex((r, i) => i >= first && isNotice(r) && String(r.content ?? r.message?.content).includes('<status>completed'));
  assert.deepEqual(track(batched.slice(0, done)), { tasks: [{ ...REVIEWER, orphaned: true }, { ...WRITER, orphaned: true }], ended: 0 });
  assert.deepEqual(track(batched), { tasks: [{ ...WRITER, orphaned: true }], ended: 1 });
});

const proc = (startedAt) => ({ pid: 1, sessionId: 's', ...(startedAt === undefined ? {} : { startedAt: Date.parse(startedAt) }) });
const ORPHAN = { ...SLEEPER, orphaned: true };

test('tasksOf keeps an orphaned task only while a process from before its launch holds the session, with no slack', () => {
  const before = proc('2026-12-05T10:00:00.000Z');
  const after = proc('2026-12-05T11:00:02.500Z'); // the resuming process: 1 s after the launch, inside tasksOf's 2 s slack
  const unknown = proc(undefined);
  assert.deepEqual(live.tasksOf([ORPHAN], before), [ORPHAN]);
  assert.deepEqual(live.tasksOf([ORPHAN], after), [], "the slack does not keep it under the process that wrote the notice");
  assert.deepEqual(live.tasksOf([SLEEPER], after), [SLEEPER], 'an unmarked task still gets the slack');
  assert.deepEqual(live.tasksOf([ORPHAN], unknown), [], 'no start time: the notice wins');
  assert.deepEqual(live.tasksOf([SLEEPER], unknown), [SLEEPER]);
  // Every process holding the session counts, not only the one asked about.
  assert.deepEqual(live.tasksOf([ORPHAN], after, [after, before]), [ORPHAN]);
  assert.deepEqual(live.tasksOf([ORPHAN], after, [after, unknown]), []);
  assert.deepEqual(live.tasksOf([{ ...ORPHAN, since: undefined }], before), [], 'no launch time: the notice wins');
});

test('unorphaned drops only the orphaned tasks no holder can be running, and with no process all of them', () => {
  const shell = { kind: 'shell', id: 'b1', description: 'npm test', since: 0 };
  const tasks = [ORPHAN, SLEEPER, shell];
  assert.deepEqual(live.unorphaned(tasks, []), [SLEEPER, shell]);
  assert.deepEqual(live.unorphaned(tasks, [proc('2026-12-05T11:00:03.000Z')]), [SLEEPER, shell]);
  assert.deepEqual(live.unorphaned(tasks, [proc('2026-12-05T10:00:00.000Z')]), tasks);
});

test('the Live notice lists an orphaned agent under the terminal that launched it, not under a chat that started after', () => {
  const tasks = track(single).tasks;
  const terminal = { ...proc('2026-12-05T10:00:00.000Z'), entrypoint: 'cli', status: 'idle' };
  const chat = proc('2026-12-05T11:00:03.000Z');
  assert.match(live.renderLiveNotice(at([terminal]), tasks), /sleeper &quot;Sleep a while&quot;/);
  assert.equal(live.renderLiveNotice(at([], chat), tasks), '', 'only the chat that resumed it: nothing runs');
  const warning = live.liveWarning('T', terminal, live.tasksOf(tasks, terminal, [terminal, chat]), 'Chatting here as well');
  assert.match(warning, /with 1 subagent still running: sleeper "Sleep a while"/);
});

test("the Live notice and the Agents row agree on an agent this window's chat launched and a terminal's resume orphaned", () => {
  // This window's chat launched it, then a terminal resumed the session and wrote the "didn't finish" notice. The notice
  // shows the terminal (elsewhere) and no own chat, but checks the agent against every holder, as the row does (SA-308).
  // Both take who has the session open from sessionLive, and the row's tasks are liveTasks of it.
  const tasks = track(single).tasks;
  const chat = proc('2026-12-05T10:00:00.000Z');
  const terminal = { ...proc('2026-12-05T11:00:03.000Z'), pid: 2, entrypoint: 'cli', status: 'idle' };
  const other = { ...proc('2026-12-05T09:00:00.000Z'), pid: 3, sessionId: 'another session' };
  const held = live.sessionLive([chat, other, terminal], 's', [chat.pid]);
  assert.deepEqual(held, { elsewhere: [terminal], own: undefined, holders: [chat, terminal] }, "this window's chat is a holder, not elsewhere");
  assert.equal(live.liveProc(held), terminal);
  const row = live.liveTasks(held, tasks);
  assert.deepEqual(row.map((t) => t.id), [SLEEPER.id], 'the row lists it as running');
  const html = live.renderLiveNotice(held, tasks, undefined, Date.parse('2026-12-05T11:01:00.000Z'));
  assert.match(html, /sleeper &quot;Sleep a while&quot;/, 'and so does the notice');
  assert.equal([...html.matchAll(/class="live-task"/g)].length, row.length);
  // Only the terminal is not enough: it started after the launch.
  assert.deepEqual(live.tasksOf(tasks, terminal), []);
  // Once this window's chat is gone, neither lists it.
  const gone = live.sessionLive([terminal], 's', [chat.pid]);
  assert.deepEqual(live.liveTasks(gone, tasks), []);
  assert.doesNotMatch(live.renderLiveNotice(gone, tasks), /live-task/);
  // With only this window's chat, it is the notice's process and lists the agent it launched.
  const alone = live.sessionLive([chat], 's', [chat.pid]);
  assert.deepEqual(alone, { elsewhere: [], own: chat, holders: [chat] });
  assert.deepEqual(live.liveTasks(alone, tasks).map((t) => t.id), [SLEEPER.id]);
  assert.match(live.renderLiveNotice(alone, tasks), /Still running in this chat[\s\S]*sleeper &quot;Sleep a while&quot;/);
  // No process at all: the row keeps what is not orphaned, and the notice says nothing.
  const nobody = live.sessionLive([], 's', [chat.pid]);
  assert.deepEqual(live.liveTasks(nobody, tasks), []);
  assert.equal(live.renderLiveNotice(nobody, tasks), '');
});
