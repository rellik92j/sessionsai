// The user can resume a background subagent from its transcript view in Claude Code. The main log then gets a notice
// with no <status>, "Agent "x" was resumed by the user" (SA-307). It ends nothing: the agent is listed as running again
// from the notice's time, whether it had ended or was still listed, and the run's own log reads as working until the
// resumed turn ends.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const live = require('../out/liveSessions');
const { subagentProgress } = require('../out/subagentProgress');
/** Who has the session open, for renderLiveNotice: the other processes, else this window's chat, and every holder. */
const heldBy = (elsewhere, own) => ({ elsewhere, own, holders: own ? [...elsewhere, own] : elsewhere });

const fixtures = path.join(__dirname, 'fixtures', 'claude-code');
const read = (name) => fs.readFileSync(path.join(fixtures, name), 'utf8');
const parse = (name) =>
  read(name)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const track = (records) => {
  const tracker = live.trackTasks();
  for (const r of records) tracker.add(r);
  return { tasks: tracker.tasks(), ended: tracker.ended() };
};
const at = (records, uuidOrTs) => records.findIndex((r) => r.uuid === uuidOrTs || (r.type === 'queue-operation' && r.timestamp === uuidOrTs));
const summaryOf = (r) => /<summary>([^<]*)<\/summary>/.exec(r.content ?? r.attachment?.prompt ?? r.message?.content ?? '')?.[1] ?? '';

const afterHandback = parse('subagent-resumed-by-user.jsonl');
const NOTES = { kind: 'agent', id: 'a3070000000000001', name: undefined, description: 'Check the release notes' };
const RESUMED_AT = Date.parse('2026-12-05T13:10:00.000Z');

test('an agent resumed after its hand-back is listed from the resume until its next notice; the late copy changes nothing', () => {
  const resume = afterHandback.findIndex((r) => r.type === 'queue-operation' && r.operation === 'enqueue' && /was resumed/.test(summaryOf(r)));
  const nextWait = afterHandback.findIndex((r, i) => i > resume && r.type === 'queue-operation' && r.operation === 'enqueue');
  assert.ok(resume > 0 && nextWait > resume);
  for (let n = 1; n <= afterHandback.length; n++) {
    const got = track(afterHandback.slice(0, n));
    if (n < at(afterHandback, 'rb-u2') + 1) {
      assert.deepEqual(got, { tasks: [], ended: 0 }, `before the launch (record ${n})`);
    } else if (n < at(afterHandback, 'rb-u3') + 1) {
      assert.deepEqual(got, { tasks: [{ ...NOTES, since: Date.parse('2026-12-05T13:00:01.500Z') }], ended: 0 }, `launched (record ${n})`);
    } else if (n <= resume) {
      // The hand-back ends it, and the waiting notice after it does not list it again.
      assert.deepEqual(got, { tasks: [], ended: 1 }, `handed back (record ${n})`);
    } else if (n <= nextWait) {
      assert.deepEqual(got, { tasks: [{ ...NOTES, since: RESUMED_AT }], ended: 1 }, `resumed (record ${n})`);
    } else {
      // Its next notice ends it again, "is waiting on" though it says: it had handed back. The resume's own delivery,
      // written after that with the enqueue's time, is a late copy. One launch, so one end.
      assert.deepEqual(got, { tasks: [], ended: 1 }, `after its next notice (record ${n})`);
    }
  }
});

test('the resume and the late copy read the same without the queue records, and alone the copy is applied', () => {
  assert.deepEqual(track(afterHandback.filter((r) => r.type !== 'queue-operation')), track(afterHandback));
  const copy = afterHandback.find((r) => r.type === 'attachment' && /was resumed/.test(summaryOf(r)));
  const upToHandback = afterHandback.slice(0, at(afterHandback, 'rb-u3') + 1);
  assert.deepEqual(track([...upToHandback, copy]), { tasks: [{ ...NOTES, since: RESUMED_AT }], ended: 1 });
  assert.deepEqual(track([...upToHandback, copy, copy]), { tasks: [{ ...NOTES, since: RESUMED_AT }], ended: 1 }, 'twice is once');
});

test('an agent resumed a second time after its hand-back ends again on that run\'s next notice', () => {
  const resume = afterHandback.find((r) => r.type === 'queue-operation' && r.operation === 'enqueue' && /was resumed/.test(summaryOf(r)));
  const wait = afterHandback.find((r) => r.type === 'queue-operation' && r.operation === 'enqueue' && r.timestamp === '2026-12-05T13:10:13.000Z');
  const second = { ...resume, timestamp: '2026-12-05T13:20:00.000Z' };
  const secondWait = { ...wait, timestamp: '2026-12-05T13:20:13.000Z' };
  assert.deepEqual(track([...afterHandback, second]), { tasks: [{ ...NOTES, since: Date.parse('2026-12-05T13:20:00.000Z') }], ended: 1 });
  assert.deepEqual(track([...afterHandback, second, secondWait]), { tasks: [], ended: 1 }, 'not listed as waiting');
  // A third time is the same.
  const third = { ...resume, timestamp: '2026-12-05T13:30:00.000Z' };
  const thirdWait = { ...wait, timestamp: '2026-12-05T13:30:13.000Z' };
  assert.deepEqual(track([...afterHandback, second, secondWait, third, thirdWait]), { tasks: [], ended: 1 });
});

test('a copy of a notice from before the resume, delivered after it, does not end the resumed run', () => {
  const upToResume = afterHandback.slice(0, at(afterHandback, '2026-12-05T13:10:00.000Z') + 1);
  const oldWait = afterHandback.find((r) => r.type === 'queue-operation' && r.timestamp === '2026-12-05T13:02:10.000Z');
  assert.deepEqual(track([...upToResume, oldWait]), { tasks: [{ ...NOTES, since: RESUMED_AT }], ended: 1 });
});

const whileWaiting = parse('subagent-resumed-while-waiting.jsonl');
const WATCHER = { kind: 'agent', id: 'a3070000000000002', name: 'watcher', description: 'Watch the build' };

test('a waiting agent that is resumed runs again from the resume, not waiting, until it completes', () => {
  const waitAt = Date.parse('2026-12-05T14:01:00.000Z');
  const resumedAt = Date.parse('2026-12-05T14:03:00.000Z');
  const upTo = (ts) => whileWaiting.slice(0, at(whileWaiting, ts) + 1);
  assert.deepEqual(track(upTo('2026-12-05T14:01:00.000Z')), {
    tasks: [{ ...WATCHER, since: Date.parse('2026-12-05T14:00:01.500Z'), waiting: true, waitingSince: waitAt }],
    ended: 0,
  });
  assert.deepEqual(track(upTo('2026-12-05T14:03:00.000Z')), { tasks: [{ ...WATCHER, since: resumedAt }], ended: 0 });
  assert.deepEqual(track(whileWaiting.slice(0, at(whileWaiting, 'rw-a3') + 1)), { tasks: [{ ...WATCHER, since: resumedAt }], ended: 0 }, 'its delivery too');
  assert.deepEqual(track(whileWaiting), { tasks: [], ended: 1 });
  assert.deepEqual(track(whileWaiting.filter((r) => r.type !== 'queue-operation')), track(whileWaiting));
  // Waiting again after the resume is a wait like any other: not after a hand-back, so it lists the agent as waiting.
  const wait = whileWaiting[at(whileWaiting, '2026-12-05T14:01:00.000Z')];
  const again = { ...wait, timestamp: '2026-12-05T14:04:00.000Z', content: wait.content.replace('The build is running.', 'The build is still running.') };
  assert.deepEqual(track([...whileWaiting.slice(0, at(whileWaiting, 'rw-a3') + 1), again]), {
    tasks: [{ ...WATCHER, since: resumedAt, waiting: true, waitingSince: Date.parse('2026-12-05T14:04:00.000Z') }],
    ended: 0,
  });
});

test("a waiting agent's own waiting notice, delivered after the resume, does not mark it waiting again", () => {
  const resumedAt = Date.parse('2026-12-05T14:03:00.000Z');
  const upToResume = whileWaiting.slice(0, at(whileWaiting, '2026-12-05T14:03:00.000Z') + 1);
  // Its user record, and a queued_command with the enqueue's time: both written before the resume.
  const userCopy = whileWaiting.find((r) => r.uuid === 'rw-u3');
  const enqueue = whileWaiting[at(whileWaiting, '2026-12-05T14:01:00.000Z')];
  const queuedCopy = {
    parentUuid: 'rw-a2',
    isSidechain: false,
    attachment: { type: 'queued_command', prompt: enqueue.content, commandMode: 'task-notification', origin: { kind: 'task-notification', producer: 'session-task' }, timestamp: enqueue.timestamp },
    type: 'attachment',
    uuid: 'rw-t0',
    timestamp: enqueue.timestamp,
    sessionId: enqueue.sessionId,
  };
  const running = { tasks: [{ ...WATCHER, since: resumedAt }], ended: 0 };
  assert.deepEqual(track([...upToResume, userCopy]), running);
  assert.deepEqual(track([...upToResume, queuedCopy]), running);
  assert.deepEqual(track([...upToResume, userCopy, queuedCopy]), running);
  // A completion logged after the resume still ends it.
  assert.deepEqual(track([...whileWaiting.slice(0, at(whileWaiting, 'rw-a3') + 1), userCopy, ...whileWaiting.slice(at(whileWaiting, 'rw-a3') + 1)]), { tasks: [], ended: 1 });
});

const notice = (body, timestamp) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: `<task-notification>\n${body}</task-notification>` }, origin: { kind: 'task-notification', producer: 'session-task' }, timestamp });

test('a notice with no status ends nothing, whatever it says; a resume for a task this log never launched lists nothing', () => {
  const launched = whileWaiting.slice(0, at(whileWaiting, 'rw-a2') + 1);
  const listed = track(launched);
  assert.equal(listed.tasks.length, 1);
  assert.deepEqual(track([...launched, notice(`<task-id>${WATCHER.id}</task-id>\n<summary>Agent "Watch the build" was paused</summary>\n`, '2026-12-05T14:02:00.000Z')]), listed);
  assert.deepEqual(track([...launched, notice(`<task-id>${WATCHER.id}</task-id>\n`, '2026-12-05T14:02:00.000Z')]), listed);
  assert.deepEqual(
    track([...launched, notice('<task-id>a3070000000000099</task-id>\n<summary>Agent "Other" was resumed by the user</summary>\n', '2026-12-05T14:02:00.000Z')]),
    listed,
  );
  assert.deepEqual(track([notice(`<task-id>${WATCHER.id}</task-id>\n<summary>Agent "Watch the build" was resumed by the user</summary>\n`, '2026-12-05T14:02:00.000Z')]), { tasks: [], ended: 0 });
});

test('an orphaned agent that the user resumes loses the mark and runs from the resume', () => {
  const single = parse('resume-unfinished-notice.jsonl');
  const id = 'a3060000000000001';
  assert.equal(track(single).tasks[0].orphaned, true);
  const resumed = track([...single, notice(`<task-id>${id}</task-id>\n<summary>Agent "Sleep a while" was resumed by the user</summary>\n`, '2026-12-05T11:05:00.000Z')]);
  assert.deepEqual(resumed, {
    tasks: [{ kind: 'agent', id, name: 'sleeper', description: 'Sleep a while', since: Date.parse('2026-12-05T11:05:00.000Z') }],
    ended: 0,
  });
});

test('the Live notice lists the resumed agent under a process that started after its launch but before the resume', () => {
  const tasks = track(afterHandback.slice(0, at(afterHandback, '2026-12-05T13:10:00.000Z') + 1)).tasks;
  const terminal = { pid: 1, sessionId: 's', entrypoint: 'cli', status: 'idle', startedAt: Date.parse('2026-12-05T13:05:00.000Z') };
  const html = live.renderLiveNotice(heldBy([terminal]), tasks, undefined, RESUMED_AT + 30_000);
  assert.match(html, /Check the release notes/);
  assert.match(html, /<li class="live-task">/);
  assert.equal(live.renderLiveNotice(heldBy([terminal]), track(afterHandback).tasks, undefined, RESUMED_AT + 30_000).includes('live-task'), false, 'gone once it ends');
});

test("the run's own log reads as working from the user's message until the resumed turn ends", () => {
  const log = read('subagent-resumed-by-user-run.jsonl');
  const lines = log.split('\n').filter(Boolean);
  const upTo = (uuid) => subagentProgress(lines.slice(0, lines.findIndex((l) => JSON.parse(l).uuid === uuid) + 1).join('\n'));
  assert.equal(upTo('rr-04').finished, true, 'handed back');
  assert.equal(upTo('rr-05').finished, false, "the user's message starts a new turn");
  assert.equal(upTo('rr-06').finished, false);
  assert.equal(upTo('rr-06').step, 'Bash: git status');
  assert.equal(upTo('rr-07').finished, false);
  const done = subagentProgress(log);
  assert.equal(done.finished, true, 'its end_turn ends it again');
  assert.equal(done.stopped, undefined);
  assert.equal(done.toolUses, 2, 'the hand-back is not counted');
});
