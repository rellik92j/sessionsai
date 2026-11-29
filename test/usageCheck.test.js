// "Check now" (src/usageCheck.ts): one short claude process with no session, asked get_usage, against a fake child.
// The replies are the fixture's get_usage lines (real shapes, made-up figures), with the check's own request id.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { UsageChecker, USAGE_CHECK_ARGS } = require('../out/usageCheck');

const fixture = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'rate-limits.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
/** The fixture's get_usage replies: with figures, with none for this login, and an older CLI's refusal. */
const [REPLY, NO_LIMITS, REFUSED] = fixture.filter((l) => l.type === 'control_response');

function fakeSpawner({ exitOnEnd = true } = {}) {
  const spawns = [];
  const spawn = (exe, args, cwd) => {
    const child = new EventEmitter();
    child.written = [];
    child.ended = false;
    child.killed = false;
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => child.written.push(s),
      end: () => {
        child.ended = true;
        if (exitOnEnd) setImmediate(() => child.emit('exit', 0, null));
      },
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    };
    /** The request id the check wrote. */
    child.requestId = () => JSON.parse(child.written[0]).request_id;
    /** Writes lines to stdout, split across chunks the way a pipe may. */
    child.say = (...lines) => {
      const text = lines.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
      const mid = Math.floor(text.length / 2);
      child.stdout.emit('data', Buffer.from(text.slice(0, mid)));
      child.stdout.emit('data', Buffer.from(text.slice(mid)));
    };
    /** A fixture reply, answering the check's own request. */
    child.answer = (reply) => child.say({ ...reply, response: { ...reply.response, request_id: child.requestId() } });
    spawns.push({ exe, args, cwd, child });
    return child;
  };
  return { spawns, spawn };
}

function makeChecker(overrides = {}, spawner = fakeSpawner()) {
  const logs = [];
  const checker = new UsageChecker({ launch: () => ({ exe: '/bin/claude', cwd: '/tmp' }), spawn: spawner.spawn, log: (l) => logs.push(l), ...overrides });
  return { checker, spawns: spawner.spawns, logs };
}

const tick = () => new Promise((r) => setImmediate(r));

test('a check starts claude with no session in the folder it is given, asks get_usage, and reads the reply', async () => {
  const { checker, spawns } = makeChecker();
  const done = checker.check();
  assert.equal(checker.busy, true);
  assert.equal(spawns.length, 1);
  const { exe, args, cwd, child } = spawns[0];
  assert.equal(exe, '/bin/claude');
  assert.equal(cwd, '/tmp');
  assert.deepEqual(args, [...USAGE_CHECK_ARGS]);
  assert.ok(!args.some((a) => a.startsWith('--resume')), 'no session is resumed');
  for (const flag of ['--no-session-persistence', '--strict-mcp-config']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'project');
  assert.deepEqual(JSON.parse(child.written[0]), { type: 'control_request', request_id: child.requestId(), request: { subtype: 'get_usage', skip_behaviors: true } });
  // Other lines, one not JSON and a reply to some other request come first: all skipped.
  child.say('not json', { type: 'system', subtype: 'unknown_thing' }, { ...REPLY, response: { ...REPLY.response, request_id: 'someone-else' } });
  await tick();
  assert.equal(checker.busy, true);
  child.answer(REPLY);
  const r = await done;
  assert.equal(r.ok, true);
  assert.deepEqual(r.limits.windows.map((w) => [w.id, w.usedPct]), [['five_hour', 61], ['seven_day', 9]]);
  assert.ok(r.limits.at > Date.now() - 5000, 'read now');
  // Then stdin closes and the process exits by itself, so the next click starts a new check.
  assert.equal(child.ended, true);
  assert.equal(child.killed, false);
  assert.equal(checker.busy, false);
});

test('a click while a check runs is ignored: no second process', async () => {
  const { checker, spawns } = makeChecker();
  const first = checker.check();
  assert.equal(checker.check(), undefined);
  assert.equal(checker.check(), undefined);
  assert.equal(spawns.length, 1);
  spawns[0].child.answer(REPLY);
  assert.equal((await first).ok, true);
  // Once it has answered, a new click checks again.
  const second = checker.check();
  assert.ok(second);
  assert.equal(spawns.length, 2);
  spawns[1].child.answer(REPLY);
  await second;
});

test('a check fails with the reason: no CLI, refused, no limits, early exit, and timeout', async () => {
  // The executable could not be found: nothing is spawned.
  let c = makeChecker({ launch: () => ({ error: 'Claude Code CLI not found.' }) });
  assert.deepEqual(await c.checker.check(), { ok: false, error: 'Claude Code CLI not found.' });
  assert.equal(c.spawns.length, 0);
  assert.equal(c.checker.busy, false);

  // spawn() throws (a .cmd shim with no shell), and the error event (ENOENT) after it returned.
  c = makeChecker({
    spawn: () => {
      throw new Error('spawn EINVAL');
    },
  });
  assert.deepEqual(await c.checker.check(), { ok: false, error: 'Could not start Claude Code: spawn EINVAL' });
  c = makeChecker();
  let done = c.checker.check();
  c.spawns[0].child.emit('error', new Error('spawn claude ENOENT'));
  assert.deepEqual(await done, { ok: false, error: 'Could not start Claude Code: spawn claude ENOENT' });

  // An older CLI refuses get_usage.
  c = makeChecker();
  done = c.checker.check();
  c.spawns[0].child.answer(REFUSED);
  assert.deepEqual(await done, { ok: false, error: 'Claude Code could not report usage: Unsupported request: get_usage' });

  // An API-key login has no plan limits.
  c = makeChecker();
  done = c.checker.check();
  c.spawns[0].child.answer(NO_LIMITS);
  assert.deepEqual(await done, { ok: false, error: 'This login has no plan usage limits to show.' });

  // The process exits before it answers: the last stderr line says why.
  c = makeChecker();
  done = c.checker.check();
  c.spawns[0].child.stderr.emit('data', 'Error: not logged in\n');
  c.spawns[0].child.emit('exit', 1, null);
  assert.deepEqual(await done, { ok: false, error: 'Claude Code exited with code 1 before it answered: Error: not logged in' });

  // No answer in time: the process is killed.
  c = makeChecker({ timeoutMs: 20 });
  done = c.checker.check();
  assert.deepEqual(await done, { ok: false, error: 'Claude Code did not answer within 1s.' });
  assert.equal(c.spawns[0].child.killed, true);
  assert.equal(c.checker.busy, false);
});

test('a process that does not exit after answering is killed; dispose() kills a running check', async () => {
  const spawner = fakeSpawner({ exitOnEnd: false });
  let c = makeChecker({ exitMs: 20 }, spawner);
  const done = c.checker.check();
  c.spawns[0].child.answer(REPLY);
  assert.equal((await done).ok, true);
  assert.equal(c.spawns[0].child.ended, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(c.spawns[0].child.killed, true);

  // The window closes mid-check.
  c = makeChecker();
  const running = c.checker.check();
  c.checker.dispose();
  assert.deepEqual(await running, { ok: false, error: 'The check was stopped.' });
  assert.equal(c.spawns[0].child.killed, true);
  assert.equal(c.checker.check(), undefined, 'no check after dispose');
});
