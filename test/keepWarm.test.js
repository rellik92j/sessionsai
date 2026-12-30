// The keep-warm scheduler (src/keepWarm.ts), against a fake clock, a fake globalState and a fake claude process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const {
  KeepWarm,
  sharedKey,
  releasedKey,
  SHARED_PREFIX,
  PING_TIMEOUT_MS,
  RETRY_JITTER_MS,
  RETRY_MS,
  COORD_MS,
  MIN_LEFT_MS,
  PING_WRITE_TOKENS,
  marginFor,
  nextPingAt,
  cacheExpiry,
  pingText,
  estimateKeepWarm,
  sessionCacheState,
} = require('../out/keepWarm');
const { ONE_SHOT_ARGS, chatArgs } = require('../out/claudeChat');
const { UsageCollector, TTL_1H, TTL_5M } = require('../out/usage');

const MIN = 60_000;
const T0 = Date.parse('2026-11-25T10:00:00.000Z');
/** A ping starts this long after it is due: the claim's two settle waits (KeepWarm.claim). */
const C = COORD_MS;

const pingEvents = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'ping.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** Timers that fire only when the test moves the clock. */
function fakeClock(start = T0) {
  let now = start;
  let ids = 0;
  const timers = new Map();
  const next = () => [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
  return {
    now: () => now,
    setTimer: (f, ms) => {
      timers.set(++ids, { at: now + ms, f });
      return ids;
    },
    clearTimer: (h) => timers.delete(h),
    pending: () => timers.size,
    /** Moves the clock to `t`, firing every timer due on the way. */
    async to(t) {
      for (let n = next(); n && n[1].at <= t; n = next()) {
        timers.delete(n[0]);
        now = Math.max(now, n[1].at);
        n[1].f();
        await settle();
      }
      now = Math.max(now, t);
      await settle();
    },
    /** The computer sleeps: the clock jumps, then the one pending timer fires late, as on waking. */
    async sleep(ms) {
      now += ms;
      const n = next();
      if (n) {
        timers.delete(n[0]);
        n[1].f();
      }
      await settle();
    },
  };
}

/**
 * Spawns fake claude processes that answer the ping with the fixture, unless `plan` says otherwise for that spawn:
 * `events` to answer with, `reply: false` for no answer, `after` ms on `clock` before the answer comes.
 */
function fakeSpawner(plan = () => ({}), clock) {
  const spawns = [];
  const spawn = (exe, args, cwd, ...rest) => {
    // Only the chat process gets an env to add (file checkpoints, SA-322): this spawn inherits the environment unchanged.
    assert.deepEqual(rest, [], 'spawned with no env argument');
    const how = plan(spawns.length) ?? {};
    const child = new EventEmitter();
    child.written = [];
    child.ended = false;
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => {
        child.written.push(s);
        const m = JSON.parse(s);
        if (m.type === 'user' && how.reply !== false) {
          const answer = () => child.say(...(how.events ?? pingEvents));
          if (how.after) clock.setTimer(answer, how.after);
          else setImmediate(answer);
        }
      },
      end: () => {
        child.ended = true;
        if (how.exitOnEnd !== false) setImmediate(() => child.emit('exit', 0, null));
      },
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    child.say = (...events) => child.stdout.emit('data', Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
    child.users = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type === 'user').map((m) => m.message.content);
    child.controls = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type !== 'user');
    if (how.asyncError) setImmediate(() => child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })));
    spawns.push({ exe, args, cwd, child });
    return child;
  };
  return { spawns, spawn };
}

const withModel = (model) => pingEvents.map((e) => (e.type === 'system' && e.subtype === 'init' ? { ...e, model } : e));
const failedResult = pingEvents.map((e) =>
  e.type === 'result' ? { ...e, subtype: 'error_during_execution', is_error: true, errors: ['API Error: 529 overloaded'], model_usage_since_last_result: { m: { costUSD: 0.001 } } } : e,
);

/** A copy of a globalState value as VS Code stores it: JSON, and undefined removes the key. */
const put = (map, k, v) => (v === undefined ? map.delete(k) : map.set(k, JSON.parse(JSON.stringify(v))));

function fakeShared() {
  const data = new Map();
  return { get: (k) => data.get(k), update: (k, v) => void put(data, k, v), keys: () => [...data.keys()], data };
}

/**
 * A globalState whose writes reach the other windows `delay` ms late, as VS Code's do. Each window gets its own view.
 * - 'crossing': a write reaches the other views as written, so two writes that cross leave each window holding the
 *   other's (the PR #111 review's repro).
 * - 'lastWins': writes reach one store in order, and every view, the writer's too, then holds the store's value, so the
 *   window that wrote first loses its write everywhere.
 */
function delayedShared(clock, delay, mode) {
  const store = new Map();
  const views = [];
  return {
    store,
    view() {
      const local = new Map();
      views.push(local);
      return {
        get: (k) => local.get(k),
        keys: () => [...local.keys()],
        update: (k, v) => {
          put(local, k, v);
          clock.setTimer(() => {
            put(store, k, v);
            for (const o of views) if (mode === 'lastWins' || o !== local) put(o, k, store.get(k));
          }, delay);
        },
      };
    },
  };
}

/** A kept-warm setup: the session's state is `st`, which a test changes as the log would. */
function setup(o = {}) {
  const clock = o.clock ?? fakeClock();
  const st = o.st ?? { lastRequest: T0 - 5 * MIN, ttlMs: TTL_1H, model: 'claude-haiku-test', contextTokens: 52_440, cacheRead: 52_000 };
  const sp = o.sp ?? fakeSpawner(o.plan, clock);
  const shared = o.shared ?? fakeShared();
  const logs = [];
  const changes = [];
  const kw = new KeepWarm({
    windowId: o.windowId ?? 'win-A',
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    state: () => (o.gone?.() ? undefined : st),
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    ...(o.startArgs ? { startArgs: o.startArgs } : {}),
    ...(o.prepare ? { prepare: o.prepare } : {}),
    spawn: sp.spawn,
    shared,
    log: (l) => logs.push(l),
    // No back-off jitter unless a test asks for it, so the times below are exact.
    random: o.random ?? (() => 0),
    onChange: (id) => changes.push(id),
  });
  return { kw, clock, st, ...sp, shared, logs, changes };
}

// ---------- pure parts ----------

test('schedule: next ping at max(last request, last ping) + TTL - margin; expiry at the same base + TTL', () => {
  assert.equal(marginFor(TTL_1H), 10 * MIN);
  assert.equal(marginFor(TTL_5M), 2 * MIN);
  assert.ok(marginFor(TTL_5M) > MIN_LEFT_MS + C, 'a 5-minute ping is not refused as too close to the expiry');
  assert.ok(marginFor(TTL_5M) > C + RETRY_MS + RETRY_JITTER_MS + C + MIN_LEFT_MS, 'and a retry after it still fits');
  assert.equal(MIN_LEFT_MS, MIN);
  assert.equal(nextPingAt(T0, undefined, TTL_1H), T0 + 50 * MIN);
  assert.equal(nextPingAt(T0, T0 + 20 * MIN, TTL_1H), T0 + 70 * MIN);
  assert.equal(nextPingAt(T0 + 30 * MIN, T0 + 20 * MIN, TTL_1H), T0 + 80 * MIN, 'a later real turn pushes the ping back');
  assert.equal(nextPingAt(T0, undefined, TTL_5M), T0 + 3 * MIN);
  assert.equal(cacheExpiry(T0, T0 + 20 * MIN, TTL_1H), T0 + 80 * MIN);
  assert.equal(cacheExpiry(undefined, undefined, TTL_1H), undefined);
});

test("ping text differs on every ping, so each one diverges right after the conversation", () => {
  const a = pingText(1, T0);
  const b = pingText(2, T0 + 50 * MIN);
  const c = pingText(2, T0 + 51 * MIN);
  assert.notEqual(a, b);
  assert.notEqual(b, c, 'the time alone makes it differ');
  assert.match(a, /^Keep-alive ping 1 at 2026-11-25T10:00:00\.000Z\. Reply with only: ok$/);
});

test('estimates from prices.json: a ping, a warm and a cold resume, break-even, and pings over a duration', () => {
  // Opus 5.5, 200k, 1-hour TTL: read $0.20/M, 1h write $8/M, output $20/M.
  const e = estimateKeepWarm({ model: 'claude-opus-5-5', contextTokens: 200_000, ttlMs: TTL_1H, durationMs: 4 * 60 * MIN });
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  close(e.perPing, (200_000 * 0.2 + PING_WRITE_TOKENS * 8 + 5 * 20) / 1e6);
  close(e.warmResume, 0.04);
  close(e.coldResume, 1.6);
  close(e.coldResumeExtra, 1.56);
  close(e.breakEvenPings, 1.56 / e.perPing);
  assert.equal(e.intervalMs, 50 * MIN);
  assert.equal(e.pings, 4, 'at 50, 100, 150 and 200 minutes');
  close(e.total, 4 * e.perPing);
  // The cache was last refreshed 40 minutes ago: the first ping is 10 minutes away.
  assert.equal(estimateKeepWarm({ model: 'claude-opus-5-5', contextTokens: 200_000, ttlMs: TTL_1H, durationMs: 30 * MIN, sinceLastMs: 40 * MIN }).pings, 1);
  assert.equal(estimateKeepWarm({ model: 'claude-opus-5-5', contextTokens: 200_000, ttlMs: TTL_1H, durationMs: 30 * MIN }).pings, 0);
  // 5-minute TTL: a ping every 3 minutes, at the 5-minute write price.
  const short = estimateKeepWarm({ model: 'claude-opus-5-5', contextTokens: 200_000, ttlMs: TTL_5M, durationMs: 60 * MIN });
  assert.equal(short.intervalMs, 3 * MIN);
  assert.equal(short.pings, 20);
  close(short.coldResume, 1.0);
  // Haiku over 100k: the long-context rates (read $0.05/M, 1h write $1/M), as the SA-33 check's ping 2 measured.
  const haiku = estimateKeepWarm({ model: 'claude-haiku-5-5', contextTokens: 100_685, ttlMs: TTL_1H });
  close(haiku.perPing, (100_685 * 0.05 + PING_WRITE_TOKENS * 1 + 5 * 2.5) / 1e6);
  assert.ok(haiku.perPing > 0.0068 && haiku.perPing < 0.0071);
  assert.equal(haiku.pings, undefined);
  assert.equal(estimateKeepWarm({ model: 'claude-unknown-9', contextTokens: 1000, ttlMs: TTL_1H }), undefined);
});

test('sessionCacheState reads the parsed usage: last request, TTL, model, context and cache read', () => {
  const u = new UsageCollector();
  u.add(
    {
      timestamp: '2026-11-25T10:00:00.000Z',
      message: { id: 'm1', model: 'claude-haiku-5-5', usage: { input_tokens: 3, cache_read_input_tokens: 900, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 } } },
    },
    false,
  );
  // A subagent's later request on another model is not the main thread's cache.
  u.add({ timestamp: '2026-11-25T10:01:00.000Z', message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 9, output_tokens: 1 } } }, true);
  assert.deepEqual(sessionCacheState({ model: 'claude-opus-5-5', usage: u.summary() }), {
    lastRequest: T0,
    ttlMs: TTL_1H,
    model: 'claude-haiku-5-5',
    contextTokens: 1003,
    cacheRead: 900,
  });
  assert.deepEqual(sessionCacheState({}), { lastRequest: undefined, ttlMs: undefined, model: undefined, contextTokens: undefined, cacheRead: undefined });
});

// ---------- the scheduler ----------

test('pings on schedule through runOneShot: no-persist arguments, no --model, its own folder, varying text', async () => {
  const { kw, clock, spawns, shared, logs } = setup();
  assert.deepEqual(kw.start('sess-0001', { durationMs: 3 * 60 * MIN }), { ok: true });
  await settle();
  assert.equal(spawns.length, 0, 'not due yet');
  assert.ok(clock.pending() === 1);
  assert.equal(kw.get('sess-0001').nextPingAt, T0 + 45 * MIN);
  assert.equal(kw.get('sess-0001').expiresAt, T0 + 55 * MIN);

  await clock.to(T0 + 45 * MIN - 1);
  assert.equal(spawns.length, 0);
  await clock.to(T0 + 45 * MIN);
  assert.equal(spawns.length, 0, 'due, and claimed');
  assert.deepEqual(shared.data.get(sharedKey('sess-0001')), { claims: { 'win-A': T0 + 45 * MIN } });
  await clock.to(T0 + 45 * MIN + C - 1);
  assert.equal(spawns.length, 0, 'still waiting to see whether another window claimed it');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(spawns.length, 1);
  const P1 = T0 + 45 * MIN + C;
  const { args, cwd, child } = spawns[0];
  assert.equal(cwd, '/work/demo');
  assert.deepEqual(args, [...chatArgs('sess-0001', 'deny'), ...ONE_SHOT_ARGS]);
  assert.ok(!args.includes('--model'));
  assert.deepEqual(child.users(), [pingText(1, P1)]);
  assert.equal(child.ended, true);

  const k = kw.get('sess-0001');
  assert.equal(k.pings.length, 1);
  assert.deepEqual(k.pings[0], {
    n: 1,
    at: P1,
    ok: true,
    cost: 0.0058,
    cacheRead: 51_969,
    cacheWrite: 469,
    model: 'claude-haiku-test',
    permissionMode: 'dontAsk',
  });
  assert.ok(Math.abs(k.spent - 0.0058) < 1e-12);
  assert.equal(k.lastPing, P1);
  assert.equal(k.expiresAt, P1 + 60 * MIN, 'the timer shows the last ping + TTL, not the log');
  assert.equal(k.nextPingAt, P1 + 50 * MIN);
  assert.deepEqual(shared.data.get(sharedKey('sess-0001')), { window: 'win-A', at: P1 }, 'the claim gives way to the ping record');
  assert.ok(logs.some((l) => /ping 1 init: model claude-haiku-test, permissionMode dontAsk/.test(l)), 'init.permissionMode is logged');

  await clock.to(P1 + 50 * MIN + C);
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[1].child.users(), [pingText(2, P1 + 50 * MIN + C)]);
  assert.notEqual(spawns[1].child.users()[0], spawns[0].child.users()[0]);
});

test("a ping starts with the session's agent vault server first on its line while the chats get one (SA-430)", async () => {
  const lead = ['--mcp-config', '{"mcpServers":{"agent-vault":{}}}'];
  const asked = [];
  const { kw, clock, spawns } = setup({ startArgs: (id) => (asked.push(id), lead) });
  kw.start('sess-0001', { durationMs: 3 * 60 * MIN });
  await settle();
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].args, [...lead, ...chatArgs('sess-0001', 'deny'), ...ONE_SHOT_ARGS]);
  assert.deepEqual(asked, ['sess-0001']);
});

test('pingNow refreshes at once, then at 50 and 100 minutes from that ping (the SA-72 check), and still yields to a writer', async () => {
  const { kw, clock, spawns } = setup();
  kw.start('s', { pingNow: true, durationMs: 105 * MIN });
  await settle();
  await clock.to(T0 + C);
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].child.users(), [pingText(1, T0 + C)]);
  await clock.to(T0 + 50 * MIN + 2 * C);
  assert.equal(spawns.length, 2);
  await clock.to(T0 + 100 * MIN + 3 * C);
  assert.equal(spawns.length, 3);
  await clock.to(T0 + 106 * MIN);
  assert.equal(kw.get('s').stopped.reason, 'duration');
  assert.deepEqual(
    kw.get('s').pings.map((p) => p.at),
    [T0 + C, T0 + 50 * MIN + 2 * C, T0 + 100 * MIN + 3 * C],
  );

  const busy = setup();
  busy.st.busy = 'it is open in a terminal';
  busy.kw.start('s', { pingNow: true });
  await settle();
  assert.equal(busy.spawns.length, 0);
  assert.equal(busy.kw.get('s').lastSkip.why, 'it is open in a terminal');
  busy.st.busy = undefined;
  await busy.clock.to(T0 + RETRY_MS + C);
  assert.equal(busy.spawns.length, 1, 'the asked-for refresh goes once the writer is gone');

  // A writer that turns up during the claim's wait: no ping, and the refresh is tried again later.
  const late = setup();
  late.kw.start('s', { pingNow: true });
  await settle();
  await late.clock.to(T0 + C - 1);
  late.st.busy = 'the in-view chat is replying';
  await late.clock.to(T0 + C);
  assert.equal(late.spawns.length, 0);
  assert.equal(late.kw.get('s').lastSkip.why, 'the in-view chat is replying');
  assert.equal(late.shared.data.get(sharedKey('s')), undefined, 'the claim is taken back');
  late.st.busy = undefined;
  await late.clock.to(T0 + C + RETRY_MS + C);
  assert.equal(late.spawns.length, 1);
});

test('a real turn elsewhere pushes the next ping back; the 5-minute TTL pings 2 minutes before expiry', async () => {
  const { kw, clock, spawns, st } = setup();
  kw.start('s');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(spawns.length, 1);
  st.lastRequest = T0 + 60 * MIN; // the user typed a turn in a terminal
  await clock.to(T0 + 100 * MIN);
  assert.equal(spawns.length, 1, 'not at 95: the real turn refreshed the cache');
  await clock.to(T0 + 110 * MIN + C);
  assert.equal(spawns.length, 2);

  // A real turn during the claim's wait: no ping, the schedule moves from that turn.
  const mid = setup();
  mid.kw.start('s');
  await mid.clock.to(T0 + 45 * MIN + 1000);
  mid.st.lastRequest = T0 + 45 * MIN + 1000;
  await mid.clock.to(T0 + 45 * MIN + C);
  assert.equal(mid.spawns.length, 0);
  assert.equal(mid.kw.get('s').active, true);
  assert.equal(mid.kw.get('s').nextPingAt, T0 + 95 * MIN + 1000);

  const five = setup({ st: { lastRequest: T0, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 1000 } });
  five.kw.start('s');
  await five.clock.to(T0 + 3 * MIN + C - 1);
  assert.equal(five.spawns.length, 0);
  await five.clock.to(T0 + 3 * MIN + C);
  assert.equal(five.spawns.length, 1);
  await five.clock.to(T0 + 6 * MIN + 2 * C);
  assert.equal(five.spawns.length, 2);
  assert.equal(five.kw.get('s').active, true);
});

test('skips a ping while another writer has the session, then pings once it is free', async () => {
  const { kw, clock, spawns, st, logs } = setup();
  kw.start('s');
  st.busy = 'it is open in a terminal';
  await clock.to(T0 + 45 * MIN);
  assert.equal(spawns.length, 0);
  assert.deepEqual(kw.get('s').lastSkip, { at: T0 + 45 * MIN, why: 'it is open in a terminal' });
  assert.ok(logs.some((l) => /skipped a refresh: it is open in a terminal/.test(l)));
  st.busy = undefined;
  st.logWrittenAt = T0 + 45 * MIN + 25_000; // a record lands just before the re-check
  await clock.to(T0 + 45 * MIN + RETRY_MS);
  assert.equal(spawns.length, 0, 'the log was written 5s ago');
  assert.match(kw.get('s').lastSkip.why, /its log was written 5s ago/);
  await clock.to(T0 + 45 * MIN + 2 * RETRY_MS + C);
  assert.equal(spawns.length, 1);

  // A writer that never lets go: the cache expires, and keep-warm says why.
  const b = setup();
  b.kw.start('s');
  b.st.busy = 'the in-view chat is replying';
  await b.clock.to(T0 + 56 * MIN);
  assert.equal(b.spawns.length, 0);
  const k = b.kw.get('s');
  assert.equal(k.active, false);
  assert.equal(k.stopped.reason, 'expired');
  assert.match(k.stopped.message, /skipped because the in-view chat is replying/);

  // The busy writer's own turn lands: the schedule moves from the new last request, nothing stops.
  const c = setup();
  c.kw.start('s');
  c.st.busy = 'it is open in a terminal';
  await c.clock.to(T0 + 46 * MIN);
  c.st.lastRequest = T0 + 46 * MIN;
  c.st.busy = undefined;
  await c.clock.to(T0 + 95 * MIN);
  assert.equal(c.spawns.length, 0);
  assert.equal(c.kw.get('s').active, true);
  await c.clock.to(T0 + 96 * MIN + C);
  assert.equal(c.spawns.length, 1);
});

test("a ping that Claude Code refuses to start stops with its reason, not the chat's words about a message box (SA-809)", async () => {
  const gone = 'No conversation found with session ID: s';
  const refused = [{ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, stop_reason: null, errors: [gone], startup_failure_reason: 'resume_target_not_found' }];
  const { kw, clock, spawns } = setup({ plan: () => ({ events: refused }) });
  kw.start('s');
  await clock.to(T0 - 5 * MIN + TTL_1H - MIN_LEFT_MS - C);
  assert.equal(spawns.length, 2);
  assert.equal(kw.get('s').stopped.message, `Stopped keeping the cache warm: the refresh failed twice (${gone}).`);
});

test('a failed ping is retried once after 30s; a second failure stops it', async () => {
  const { kw, clock, spawns } = setup({ plan: (i) => (i === 0 ? { events: failedResult } : {}) });
  kw.start('s');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(spawns.length, 1);
  let k = kw.get('s');
  assert.equal(k.active, true);
  assert.equal(k.pings[0].ok, false);
  assert.equal(k.pings[0].error, 'API Error: 529 overloaded');
  assert.ok(Math.abs(k.spent - 0.001) < 1e-12, 'a failed ping still counts what it cost');
  const retry = T0 + 45 * MIN + C + RETRY_MS + C;
  await clock.to(retry - 1);
  assert.equal(spawns.length, 1);
  await clock.to(retry);
  assert.equal(spawns.length, 2);
  k = kw.get('s');
  assert.equal(k.pings[1].ok, true);
  assert.equal(k.lastPing, retry);

  // With no other window, a second failure stops it as failed: after watching for another window's refresh until its
  // last moment to start one (SA-97), with no third ping, and no timer left behind.
  const twice = setup({ plan: () => ({ events: failedResult }) });
  twice.kw.start('s');
  await twice.clock.to(T0 + 46 * MIN);
  assert.equal(twice.spawns.length, 2);
  assert.equal(twice.kw.get('s').active, true, 'watching for another window');
  assert.ok(twice.logs.some((l) => /the retry failed too; watching for another window's refresh/.test(l)));
  const lastStart = T0 - 5 * MIN + TTL_1H - MIN_LEFT_MS - C;
  await twice.clock.to(lastStart - 1);
  assert.equal(twice.kw.get('s').active, true);
  await twice.clock.to(lastStart);
  assert.equal(twice.spawns.length, 2, 'the watch added no ping');
  assert.equal(twice.kw.get('s').stopped.reason, 'failed');
  assert.equal(twice.kw.get('s').stopped.message, 'Stopped keeping the cache warm: the refresh failed twice (API Error: 529 overloaded).');
  assert.equal(twice.clock.pending(), 0);
});

test('a ping whose CLI fails after spawn (async error) counts as failed and is retried', async () => {
  const { kw, clock, spawns } = setup({ plan: (i) => (i === 0 ? { asyncError: true, reply: false } : {}) });
  kw.start('s');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(spawns.length, 1);
  const k = kw.get('s');
  assert.equal(k.pings[0].ok, false);
  assert.match(k.pings[0].error, /ENOENT|not found|could not/i);
  assert.equal(k.active, true);
  await clock.to(T0 + 45 * MIN + 2 * C + RETRY_MS);
  assert.equal(spawns.length, 2);
  assert.equal(kw.get('s').pings[1].ok, true);
});

test('a ping is recorded only once its process has exited (exitOnEnd: false)', async () => {
  const { kw, clock, spawns } = setup({ plan: () => ({ exitOnEnd: false }) });
  kw.start('s');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(spawns.length, 1);
  const { child } = spawns[0];
  assert.equal(child.ended, true, 'the result came and stdin was closed');
  assert.equal(kw.get('s').pings.length, 0, 'but the process has not exited yet');
  assert.equal(kw.get('s').lastPing, undefined);
  child.emit('exit', 0, null);
  await settle();
  assert.equal(kw.get('s').pings.length, 1);
  assert.equal(kw.get('s').pings[0].ok, true);
});

test('after a sleep past the expiry it stops instead of pinging; an expired cache is never pinged', async () => {
  const { kw, clock, spawns } = setup();
  kw.start('s');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(spawns.length, 1);
  await clock.sleep(3 * 60 * MIN);
  assert.equal(spawns.length, 1);
  const k = kw.get('s');
  assert.equal(k.stopped.reason, 'slept');
  assert.match(k.stopped.message, /expired while the computer was asleep/);
  assert.equal(k.expiresAt, T0 + 105 * MIN + C);
  assert.equal(clock.pending(), 0);

  // A start on a cache that has expired, or with no cache state at all, is refused.
  const cold = setup({ st: { lastRequest: T0 - 61 * MIN, ttlMs: TTL_1H, model: 'claude-haiku-test' } });
  assert.match(cold.kw.start('s').error, /already expired/);
  const none = setup({ st: { model: 'claude-haiku-test' } });
  assert.match(none.kw.start('s').error, /does not say when/);
  assert.equal(cold.spawns.length + none.spawns.length, 0);

  // Under a minute (MIN_LEFT_MS) left counts as expired: claude.exe's start-up might take the ping past the expiry.
  const close = setup({ st: { lastRequest: T0 - 60 * MIN + MIN_LEFT_MS - 1000, ttlMs: TTL_1H, model: 'claude-haiku-test' } });
  assert.match(close.kw.start('s').error, /already expired/);
  // The claim's COORD_MS counts too: with MIN_LEFT_MS + 1 s left, a start is refused rather than claimed and dropped.
  const coord = setup({ st: { lastRequest: T0 - 60 * MIN + MIN_LEFT_MS + 1000, ttlMs: TTL_1H, model: 'claude-haiku-test' } });
  assert.match(coord.kw.start('s').error, /already expired/);

  // On the 5-minute TTL, a skip at the due time (3:00) is tried again at 3:30, which still leaves room for a ping.
  const five = setup({ st: { lastRequest: T0, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 1000, busy: 'it is open in a terminal' } });
  five.kw.start('s');
  await five.clock.to(T0 + 3 * MIN);
  assert.equal(five.kw.get('s').lastSkip.why, 'it is open in a terminal');
  five.st.busy = undefined;
  await five.clock.to(T0 + 3 * MIN + RETRY_MS + C);
  assert.equal(five.spawns.length, 1);
  assert.equal(five.kw.get('s').active, true);
  // A second skip in a row (4:00) leaves too little: it stops as expired, no ping.
  const twice = setup({ st: { lastRequest: T0, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 1000, busy: 'it is open in a terminal' } });
  twice.kw.start('s');
  await twice.clock.to(T0 + 4 * MIN + C);
  assert.equal(twice.spawns.length, 0);
  assert.equal(twice.kw.get('s').stopped.reason, 'expired');
});

test('the 5-minute TTL has room for the retry of a failed ping', async () => {
  const { kw, clock, spawns } = setup({
    st: { lastRequest: T0, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 1000 },
    plan: (i) => (i === 0 ? { events: failedResult } : {}),
  });
  kw.start('s');
  await clock.to(T0 + 3 * MIN + C);
  assert.equal(spawns.length, 1);
  assert.equal(kw.get('s').pings[0].ok, false);
  assert.equal(kw.get('s').active, true, 'not stopped: the retry fits before the expiry');
  const retry = T0 + 3 * MIN + C + RETRY_MS + C;
  await clock.to(retry);
  assert.equal(spawns.length, 2);
  assert.equal(kw.get('s').pings[1].ok, true);
  assert.equal(kw.get('s').expiresAt, retry + 5 * MIN);
});

test('stops at the spend cap, at the chosen duration, on Stop, when the window closes, and when the session goes', async () => {
  // Each fixture ping costs $0.0058; with a $0.01 cap the second would pass it.
  const cap = setup();
  cap.kw.start('s', { spendCapUsd: 0.01 });
  await cap.clock.to(T0 + 45 * MIN + C);
  assert.equal(cap.spawns.length, 1);
  await cap.clock.to(T0 + 95 * MIN + 2 * C);
  assert.equal(cap.spawns.length, 1);
  assert.equal(cap.kw.get('s').stopped.reason, 'spendCap');
  assert.match(cap.kw.get('s').stopped.message, /would pass the \$0\.01 spend cap/);

  // The default cap is $1.00.
  const dflt = setup();
  dflt.kw.start('s');
  assert.equal(dflt.kw.get('s').spendCapUsd, 1);

  // A 30-minute run ends before the first ping is due.
  const dur = setup();
  dur.kw.start('s', { durationMs: 30 * MIN });
  await dur.clock.to(T0 + 31 * MIN);
  assert.equal(dur.spawns.length, 0);
  assert.equal(dur.kw.get('s').stopped.reason, 'duration');
  assert.equal(dur.kw.get('s').stopped.at, T0 + 30 * MIN);

  const user = setup();
  user.kw.start('s');
  user.kw.stop('s');
  assert.equal(user.kw.get('s').stopped.reason, 'user');
  assert.deepEqual(user.kw.active(), []);
  assert.equal(user.clock.pending(), 0);
  await user.clock.to(T0 + 120 * MIN);
  assert.equal(user.spawns.length, 0);

  const win = setup();
  win.kw.start('a');
  win.kw.start('b');
  assert.equal(win.kw.active().length, 2);
  win.kw.dispose();
  assert.deepEqual([win.kw.get('a').stopped.reason, win.kw.get('b').stopped.reason], ['window', 'window']);
  assert.equal(win.clock.pending(), 0);

  let gone = false;
  const g = setup({ gone: () => gone });
  g.kw.start('s');
  gone = true;
  await g.clock.to(T0 + 2 * MIN);
  assert.equal(g.kw.get('s').stopped.reason, 'gone');
});

test('Stop during a ping: the ping finishes and counts, nothing more is scheduled, the claim is taken back', async () => {
  const { kw, clock, spawns, shared } = setup({ plan: () => ({ reply: false }) });
  kw.start('s');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(spawns.length, 1);
  assert.deepEqual(shared.data.get(sharedKey('s')).claims, { 'win-A': T0 + 45 * MIN });
  kw.stop('s');
  await settle();
  assert.equal(shared.data.get(sharedKey('s')), undefined);
  spawns[0].child.say(...pingEvents);
  await settle();
  const k = kw.get('s');
  assert.equal(k.pings.length, 1);
  assert.equal(k.stopped.reason, 'user');
  assert.equal(clock.pending(), 0);
  // It did refresh the cache, so the expiry moves and other windows see the ping.
  assert.equal(k.expiresAt, T0 + 105 * MIN + C);
  assert.deepEqual(shared.data.get(sharedKey('s')), { window: 'win-A', at: T0 + 45 * MIN + C });

  // Stop during the claim's wait: no ping at all, and the claim is taken back.
  const early = setup();
  early.kw.start('s');
  await early.clock.to(T0 + 45 * MIN + 1000);
  assert.ok(early.shared.data.get(sharedKey('s')).claims['win-A']);
  early.kw.stop('s');
  await early.clock.to(T0 + 60 * MIN);
  assert.equal(early.spawns.length, 0);
  assert.equal(early.shared.data.get(sharedKey('s')), undefined);
  assert.equal(early.clock.pending(), 0);
});

test('a wait for what the options need that outlasts the claim: no ping after Stop, or after a turn meanwhile (SA-604)', async () => {
  for (const what of ['nothing', 'stop', 'turn']) {
    let ready;
    const r = setup({ prepare: () => new Promise((resolve) => (ready = resolve)) });
    r.kw.start('s');
    await r.clock.to(T0 + 45 * MIN + C + 5000);
    assert.equal(r.spawns.length, 0, `${what}: it waits`);
    assert.ok(r.shared.data.get(sharedKey('s')).claims['win-A'], what);
    if (what === 'stop') r.kw.stop('s');
    if (what === 'turn') r.st.lastRequest = r.clock.now();
    ready();
    await settle();
    assert.equal(r.spawns.length, what === 'nothing' ? 1 : 0, what);
    assert.equal(r.shared.data.get(sharedKey('s'))?.claims, undefined, `${what}: no claim is left`);
    assert.equal(r.clock.pending(), what === 'stop' ? 0 : 1, `${what}: the next refresh is due, unless stopped`);
  }
});

test("stops without retrying when init reports a model other than the log's", async () => {
  const { kw, clock, spawns } = setup({ plan: () => ({ events: withModel('claude-opus-test') }) });
  kw.start('s');
  await clock.to(T0 + 47 * MIN);
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].child.controls().map((c) => c.request?.subtype), ['interrupt']);
  const k = kw.get('s');
  assert.equal(k.stopped.reason, 'model');
  assert.match(k.stopped.message, /run on claude-opus-test, not the session's claude-haiku-test/);
  assert.equal(k.pings[0].model, 'claude-opus-test');
});

test('two windows share one session: only one pings, the other counts that ping as its own', async () => {
  const clock = fakeClock();
  const shared = fakeShared();
  const st = { lastRequest: T0 - 5 * MIN, ttlMs: TTL_1H, model: 'claude-haiku-test', contextTokens: 52_440 };
  const a = setup({ clock, shared, st, windowId: 'win-A' });
  const b = setup({ clock, shared, st, windowId: 'win-B' });
  a.kw.start('s');
  b.kw.start('s');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(a.spawns.length + b.spawns.length, 1);
  assert.equal(a.spawns.length, 1, 'the claims tie on time, so the lower window id goes first');
  assert.equal(b.kw.get('s').lastSkip.why, 'another window is refreshing it');
  await clock.to(T0 + 45 * MIN + C + RETRY_MS);
  assert.equal(b.kw.get('s').lastPing, T0 + 45 * MIN + C);
  assert.equal(b.kw.get('s').expiresAt, T0 + 105 * MIN + C);
  assert.equal(b.kw.get('s').spent, 0);
  await clock.to(T0 + 95 * MIN + 2 * C);
  assert.equal(a.spawns.length + b.spawns.length, 2);

  // A window that is mid-ping makes the other wait rather than ping as well.
  const clock2 = fakeClock();
  const shared2 = fakeShared();
  const c = setup({ clock: clock2, shared: shared2, st: { ...st }, windowId: 'win-C', plan: () => ({ reply: false }) });
  c.kw.start('s');
  await clock2.to(T0 + 45 * MIN + C);
  assert.equal(c.spawns.length, 1);
  const d = setup({ clock: clock2, shared: shared2, st: { ...st }, windowId: 'win-D' });
  d.kw.start('s');
  await settle();
  assert.equal(d.spawns.length, 0);
  assert.equal(d.kw.get('s').lastSkip.why, 'another window is refreshing it');
  // C's ping lands: D counts it as its own and does not ping.
  c.spawns[0].child.say(...pingEvents);
  await settle();
  await clock2.to(T0 + 45 * MIN + C + RETRY_MS + C);
  assert.equal(d.spawns.length, 0);
  assert.equal(d.kw.get('s').lastPing, T0 + 45 * MIN + C);
});

for (const mode of ['crossing', 'lastWins']) {
  test(`two windows due at the same moment, their shared views 100 ms late (${mode}): exactly one ping per refresh`, async () => {
    const clock = fakeClock();
    const net = delayedShared(clock, 100, mode);
    const st = { lastRequest: T0 - 5 * MIN, ttlMs: TTL_1H, model: 'claude-haiku-test', contextTokens: 52_440 };
    const a = setup({ clock, shared: net.view(), st, windowId: 'win-A' });
    const b = setup({ clock, shared: net.view(), st, windowId: 'win-B' });
    a.kw.start('s');
    b.kw.start('s');
    await clock.to(T0 + 46 * MIN);
    assert.equal(a.spawns.length + b.spawns.length, 1, 'one ping at the first refresh');
    const [pinger, other] = a.spawns.length ? [a, b] : [b, a];
    assert.equal(other.kw.get('s').lastPing, pinger.kw.get('s').lastPing, 'the other window counts that ping as its own');
    assert.equal(other.kw.get('s').active, true);
    await clock.to(T0 + 97 * MIN);
    assert.equal(a.spawns.length + b.spawns.length, 2, 'one ping at the second refresh');
    await clock.to(T0 + 148 * MIN);
    assert.equal(a.spawns.length + b.spawns.length, 3, 'and at the third');
    assert.equal(a.kw.get('s').active && b.kw.get('s').active, true);
  });
}

/** A repeatable stand-in for Math.random, one sequence per window. */
const seeded = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

/**
 * Two windows keep one session warm through a globalState that is `delay` ms late; B's log is `offB` ms behind A's,
 * so B is due that much later. Returns the pings at each of `refreshes` refreshes, and how each window stopped.
 */
async function twoWindows({ delay, mode, offB = 0, ttl = TTL_1H, refreshes = 3, third, plan }) {
  const clock = fakeClock();
  const net = delayedShared(clock, delay, mode);
  const base = ttl === TTL_1H ? T0 - 5 * MIN : T0 - 30_000;
  const stA = { lastRequest: base, ttlMs: ttl, model: 'claude-haiku-test', contextTokens: 52_440 };
  // `plan` is given the number of pings either window has spawned so far.
  let spawned = 0;
  const both = plan && (() => plan(spawned++));
  const a = setup({ clock, shared: net.view(), st: stA, windowId: 'win-A', random: seeded(1), plan: both });
  const b = setup({ clock, shared: net.view(), st: { ...stA, lastRequest: base + offB }, windowId: 'win-B', random: seeded(2), plan: both });
  a.kw.start('s');
  b.kw.start('s');
  const period = ttl - marginFor(ttl);
  third?.(clock, net.view(), base + period);
  const per = [];
  let before = 0;
  for (let i = 1; i <= refreshes; i++) {
    // Each refresh comes a little later than the last (the claim's wait, a back-off and its retry), so allow for it.
    await clock.to(base + i * period + (i - 1) * 40_000 + (ttl === TTL_1H ? 3 * MIN : 45_000));
    const n = a.spawns.length + b.spawns.length;
    per.push(n - before);
    before = n;
  }
  return { per, stopped: [a.kw.get('s').stopped?.reason, b.kw.get('s').stopped?.reason], a, b };
}

for (const mode of ['crossing', 'lastWins']) {
  for (const ttl of [TTL_1H, TTL_5M]) {
    const name = ttl === TTL_1H ? '1-hour' : '5-minute';
    test(`${name} TTL, ${mode}: views up to 1 s late give exactly one ping per refresh, even when the windows are not due together`, async () => {
      for (const delay of [100, 500, 999]) {
        for (const offB of [0, 50, 1000, 2100, 3999]) {
          const r = await twoWindows({ delay, mode, offB, ttl });
          assert.deepEqual(r.per, [1, 1, 1], `delay ${delay} ms, B ${offB} ms later`);
          assert.deepEqual(r.stopped, [undefined, undefined]);
        }
      }
    });

    test(`${name} TTL, ${mode}: views 2 s and 4 s late still give at least one ping per refresh, and the cache never expires`, async () => {
      // Before the claim gave up backing off on a missing claim of its own, a 1.5-2.5 s delay left both windows
      // backing off in step until the cache expired: no ping at all.
      for (const delay of [1500, 2000, 4000]) {
        for (const offB of [0, 150, 1000, 1999, 3000]) {
          const r = await twoWindows({ delay, mode, offB, ttl });
          assert.ok(
            r.per.every((n) => n >= 1),
            `delay ${delay} ms, B ${offB} ms later: pings per refresh ${r.per.join(', ')}`,
          );
          assert.ok(
            r.per.every((n) => n <= 2),
            `never more than one ping each: ${r.per.join(', ')}`,
          );
          assert.deepEqual(r.stopped, [undefined, undefined], `delay ${delay} ms, B ${offB} ms later`);
        }
      }
    });
  }
}

test('a window that backs off retries after 30 s plus its own random jitter', async () => {
  const clock = fakeClock();
  const shared = fakeShared();
  const st = { lastRequest: T0 - 5 * MIN, ttlMs: TTL_1H, model: 'claude-haiku-test', contextTokens: 52_440 };
  const a = setup({ clock, shared, st, windowId: 'win-A', plan: () => ({ events: failedResult }) });
  const b = setup({ clock, shared, st, windowId: 'win-B', random: () => 0.5 });
  a.kw.start('s');
  b.kw.start('s');
  await clock.to(T0 + 45 * MIN + C);
  assert.equal(a.spawns.length, 1);
  const backedOff = b.kw.get('s').lastSkip.at;
  assert.equal(backedOff, T0 + 45 * MIN, "B saw A's claim at its own due time and gave way");
  assert.equal(b.spawns.length, 0);
  // A's ping failed, and A retries 30 s after it. B comes back 30 s + 0.5 x RETRY_JITTER_MS after it gave way: not
  // in step with A, and here sooner, so B takes the refresh and A, seeing B's claim, gives way in turn.
  const bBack = backedOff + RETRY_MS + RETRY_JITTER_MS / 2;
  await clock.to(bBack + C - 1);
  assert.equal(b.spawns.length, 0);
  await clock.to(bBack + C);
  assert.equal(b.spawns.length, 1, "B's refresh goes");
  assert.equal(a.spawns.length, 1, 'A did not ping as well');
  assert.equal(a.kw.get('s').lastSkip.why, 'another window is refreshing it');
  await clock.to(T0 + 47 * MIN);
  assert.equal(a.spawns.length + b.spawns.length, 2);
  assert.equal(a.kw.get('s').lastPing, bBack + C, "A counts B's ping as its own");
});

test("5-minute TTL, the other window's ping takes 70 s: the window that gave way waits for it rather than stop as expired, then takes over", async () => {
  // The PR #111 re-review's first case. B gives way at its due time, and its retries come after its own last moment to
  // ping (expiry - MIN_LEFT_MS - COORD_MS) while A's ping is still running.
  const clock = fakeClock();
  const shared = fakeShared();
  const base = T0 - 30_000;
  const st = { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 52_440 };
  const a = setup({ clock, shared, st, windowId: 'win-A', plan: () => ({ reply: false }) });
  const b = setup({ clock, shared, st, windowId: 'win-B' });
  a.kw.start('s');
  b.kw.start('s');
  const due = base + 3 * MIN;
  await clock.to(due + C);
  assert.equal(a.spawns.length, 1);
  clock.setTimer(() => a.spawns[0].child.say(...pingEvents), 70_000);
  const lastMoment = base + TTL_5M - MIN_LEFT_MS - C;
  await clock.to(lastMoment + 10_000);
  assert.equal(b.kw.get('s').active, true, "B does not stop while A's claim is live");
  assert.equal(b.kw.get('s').stopped, undefined);
  assert.equal(b.spawns.length, 0, 'and does not ping either');
  await clock.to(due + C + 70_000 + 2_000);
  assert.equal(b.kw.get('s').lastPing, due + C, "B counts A's ping once it lands");
  assert.equal(b.kw.get('s').expiresAt, due + C + TTL_5M);
  assert.equal(b.logs.filter((l) => /waiting on another window/.test(l)).length, 1, 'the wait is logged once');
  // A's window closes: B keeps the session warm by itself.
  a.kw.dispose();
  await clock.to(due + C + 3 * MIN + C);
  assert.equal(b.spawns.length, 1, 'B takes the next refresh');
  assert.equal(b.kw.get('s').active, true);
  assert.equal(b.kw.get('s').lastPing, due + C + 3 * MIN + C);
});

test("a live claim that ends with no ping: the window waiting on it stops as expired once the claim is gone", async () => {
  const clock = fakeClock();
  const shared = fakeShared();
  const base = T0 - 30_000;
  const st = { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 52_440 };
  const a = setup({ clock, shared, st, windowId: 'win-A', plan: () => ({ reply: false }) });
  const b = setup({ clock, shared, st, windowId: 'win-B' });
  a.kw.start('s');
  b.kw.start('s');
  const lastMoment = base + TTL_5M - MIN_LEFT_MS - C;
  await clock.to(lastMoment + 10_000);
  assert.equal(b.kw.get('s').active, true);
  // A's window closes mid-ping, taking its claim back: nothing refreshed the cache, so B stops.
  a.kw.dispose();
  await clock.to(lastMoment + 10_000 + 2_000);
  assert.equal(b.kw.get('s').stopped?.reason, 'expired');
  assert.match(b.kw.get('s').stopped.message, /skipped because another window is refreshing it/);
  assert.equal(b.spawns.length, 0);
});

test("a window that gave way and then stopped does not hold the other window's retry off with the claim it left", async () => {
  // SA-95. B gives way to A and leaves its claim in the record to go stale. B is then stopped, A's ping fails, and
  // A's retry 30 s later found B's claim still live: it skipped, then waited on it to the end and stopped as expired,
  // with nobody refreshing the cache and time left to do it.
  // The views are 100 ms late, so both windows claim the same refresh and B gives way inside claim(). (With one
  // instant store, B would see A's claim before claiming and never leave one.)
  for (const mode of ['crossing', 'lastWins']) {
    for (const how of ['stop', 'dispose']) {
      const where = `${mode}, B ${how === 'stop' ? 'stopped' : 'closed'}`;
      const clock = fakeClock();
      const net = delayedShared(clock, 100, mode);
      const base = T0 - 30_000;
      const st = { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 52_440 };
      const a = setup({ clock, shared: net.view(), st, windowId: 'win-A', plan: (n) => (n === 0 ? { events: failedResult } : {}) });
      const b = setup({ clock, shared: net.view(), st, windowId: 'win-B' });
      a.kw.start('s');
      b.kw.start('s');
      const due = base + 3 * MIN;
      await clock.to(due + C);
      assert.equal(a.spawns.length, 1, where);
      assert.equal(a.kw.get('s').pings[0].ok, false, `${where}: A's ping failed`);
      assert.ok(b.logs.some((l) => /another window claimed it first/.test(l)), `${where}: B claimed, then gave way`);
      assert.equal(b.spawns.length, 0, where);
      if (how === 'stop') b.kw.stop('s');
      else b.kw.dispose();
      // A retries 30 s after its failed ping, and its claim takes COORD_MS.
      await clock.to(due + C + RETRY_MS + C);
      assert.equal(a.spawns.length, 2, `${where}: A retries`);
      assert.ok(!a.logs.some((l) => /skipped a refresh: another window/.test(l)), `${where}: A did not skip on B's claim`);
      await clock.to(due + C + RETRY_MS + C + 1000);
      const k = a.kw.get('s');
      assert.equal(k.active, true, `${where}: stopped ${k.stopped?.reason}`);
      assert.equal(k.lastPing, due + C + RETRY_MS + C, `${where}: the retry refreshed the cache`);
      assert.equal(b.spawns.length, 0, where);
    }
  }
});

test("5-minute TTL, the first ping fails and the views are 2 s late: the window that gave way steps in, and the session stays warm", async () => {
  // The PR #111 re-review's second case. The window that gave way came back after its last moment to ping, so when the
  // other window's ping failed, both stopped: one as failed, the other as expired, and nothing kept the session warm.
  // Now the window that gave way looks again every SETTLE_MS near the end and refreshes the cache itself.
  for (const mode of ['crossing', 'lastWins']) {
    for (const offB of [-2000, 0, 150, 1000, 1999, 3000]) {
      for (const after of [0, 20_000, 30_000, 40_000]) {
        const at = `${mode}, B ${offB} ms later, pings take ${after / 1000} s`;
        const r = await twoWindows({ delay: 2000, mode, offB, ttl: TTL_5M, plan: (n) => (n === 0 ? { events: failedResult, after } : { after }) });
        assert.ok(!r.stopped.includes('expired'), `${at}: stopped ${r.stopped.join(', ')}`);
        // The window whose ping failed may stop for want of time to retry it; the other carries on.
        assert.ok(r.stopped.includes(undefined), `${at}: one window still keeps the session warm`);
        assert.ok(r.stopped.every((s) => s === undefined || s === 'failed'), `${at}: stopped ${r.stopped.join(', ')}`);
        // Views 2 s late often give two pings a refresh (keep-alive doc section 6), and the first has the failed one too.
        assert.ok(r.per.every((n, i) => n >= 1 && n <= (i === 0 ? 3 : 2)), `${at}: pings per refresh ${r.per.join(', ')}`);
      }
    }
  }
});

test("5-minute TTL, a window's first ping fails with no time left to retry while the other window's ping lands: it keeps covering the session", async () => {
  // SA-96. A's ping takes 30 s and fails, leaving no room for a retry, so A stopped as failed straight away. B, which
  // gave way to A, then refreshed the cache itself; once B's window closed, nobody was left keeping the session warm.
  // Now A watches the shared record until its last moment to refresh, sees B's ping, and carries on.
  const models = [['instant', null], ['crossing', 100], ['lastWins', 100]];
  for (const [mode, delay] of models) {
    for (const how of ['stop', 'dispose']) {
      const where = `${mode}, B ${how === 'stop' ? 'stopped' : 'closed'}`;
      const clock = fakeClock();
      const net = delay === null ? null : delayedShared(clock, delay, mode);
      const shared = net ? null : fakeShared();
      const base = T0 - 30_000;
      const st = { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 52_440 };
      const a = setup({ clock, shared: net ? net.view() : shared, st, windowId: 'win-A', plan: (n) => (n === 0 ? { events: failedResult, after: 30_000 } : {}) });
      const b = setup({ clock, shared: net ? net.view() : shared, st, windowId: 'win-B' });
      a.kw.start('s');
      b.kw.start('s');
      const due = base + 3 * MIN;
      const lastStart = base + TTL_5M - MIN_LEFT_MS - C;
      await clock.to(due + C + 30_000 + 1000);
      assert.equal(a.spawns.length, 1, where);
      assert.equal(a.kw.get('s').pings[0].ok, false, `${where}: A's ping failed`);
      assert.ok(due + C + 30_000 + RETRY_MS >= lastStart, `${where}: no time left for A to retry`);
      assert.equal(a.kw.get('s').active, true, `${where}: A does not stop at once`);
      await clock.to(lastStart + 10_000);
      assert.equal(b.spawns.length, 1, `${where}: B refreshed the cache`);
      const bPing = b.kw.get('s').lastPing;
      assert.ok(bPing !== undefined, where);
      const k = a.kw.get('s');
      assert.equal(k.active, true, `${where}: A stopped ${k.stopped?.reason}`);
      assert.equal(k.lastPing, bPing, `${where}: A counts B's ping as its own`);
      assert.equal(a.spawns.length, 1, `${where}: the watch added no ping`);
      if (how === 'stop') b.kw.stop('s');
      else b.kw.dispose();
      // B has gone: A takes the next refresh, due 3 minutes after B's ping, and keeps the session warm.
      await clock.to(bPing + 3 * MIN + C + 1000);
      assert.equal(a.spawns.length, 2, `${where}: A takes the next refresh`);
      assert.equal(a.kw.get('s').pings[1].ok, true, where);
      assert.equal(a.kw.get('s').lastPing, bPing + 3 * MIN + C, where);
      assert.equal(a.kw.get('s').active, true, where);
      assert.equal(b.spawns.length, 1, where);
    }
  }
});

test('5-minute TTL, a ping fails with no time left to retry and no other window: it still stops as failed, with the same reason', async () => {
  const base = T0 - 30_000;
  const c = setup({ st: { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 52_440 }, plan: () => ({ events: failedResult, after: 30_000 }) });
  c.kw.start('s');
  const lastStart = base + TTL_5M - MIN_LEFT_MS - C;
  await c.clock.to(lastStart - 1);
  assert.equal(c.spawns.length, 1);
  assert.equal(c.kw.get('s').pings[0].ok, false);
  await c.clock.to(lastStart);
  const k = c.kw.get('s');
  assert.equal(k.active, false);
  assert.equal(k.stopped.reason, 'failed');
  assert.equal(k.stopped.message, 'Stopped keeping the cache warm: the refresh failed (API Error: 529 overloaded).');
  assert.equal(c.spawns.length, 1, 'no retry');
  assert.equal(c.clock.pending(), 0);
});

test('5-minute TTL, the computer sleeps while a lone window watches after its failed ping: it still stops as failed, with the same reason', async () => {
  // The watch's timer fires late on waking. That must not turn the stop into 'slept' and lose the failure's message.
  const base = T0 - 30_000;
  const c = setup({ st: { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 52_440 }, plan: () => ({ events: failedResult, after: 30_000 }) });
  c.kw.start('s');
  await c.clock.to(base + 3 * MIN + C + 30_000 + 1000);
  assert.equal(c.spawns.length, 1);
  assert.equal(c.kw.get('s').pings[0].ok, false);
  assert.equal(c.kw.get('s').active, true, 'watching for another window');
  await c.clock.sleep(10 * MIN);
  const k = c.kw.get('s');
  assert.equal(k.active, false);
  assert.equal(k.stopped.reason, 'failed');
  assert.equal(k.stopped.message, 'Stopped keeping the cache warm: the refresh failed (API Error: 529 overloaded).');
  assert.equal(c.spawns.length, 1, 'no retry');
  assert.equal(c.clock.pending(), 0);
});

test("a window's ping fails and so does its retry while the other window's ping lands: it keeps covering the session", async () => {
  // SA-97. The watch of SA-96 ran only when a first failure left no time to retry; a failed retry still stopped at
  // once. B, which gave way to A, then refreshed the cache itself, and once B's window closed nobody was left keeping
  // the session warm. Now a failed retry watches the shared record too, sees B's ping, and carries on.
  // B is either kept warm from the start, giving way to A's ping and to its retry (with one instant store only: in the
  // delayed views the claim B leaves when it gives way holds A's retry off, SA-95), or started once A's retry has failed.
  const models = [
    ['instant', null, 'early'],
    ['instant', null, 'late'],
    ['crossing', 100, 'late'],
    ['lastWins', 100, 'late'],
  ];
  for (const [mode, delay, bStarts] of models) {
    for (const how of ['stop', 'dispose']) {
      const where = `${mode}, B started ${bStarts}, B ${how === 'stop' ? 'stopped' : 'closed'}`;
      const clock = fakeClock();
      const net = delay === null ? null : delayedShared(clock, delay, mode);
      const shared = net ? null : fakeShared();
      const base = T0 - 5 * MIN;
      const st = { lastRequest: base, ttlMs: TTL_1H, model: 'claude-haiku-test', contextTokens: 52_440 };
      const a = setup({ clock, shared: net ? net.view() : shared, st, windowId: 'win-A', plan: (n) => (n < 2 ? { events: failedResult } : {}) });
      // B's back-off jitter is near its longest, so A's retry comes before B's own refresh.
      const b = setup({ clock, shared: net ? net.view() : shared, st, windowId: 'win-B', random: () => 0.99 });
      a.kw.start('s');
      if (bStarts === 'early') b.kw.start('s');
      const due = base + 50 * MIN;
      const lastStart = base + TTL_1H - MIN_LEFT_MS - C;
      // A's ping at due + C fails, and so does its retry 30 s later.
      await clock.to(due + C + RETRY_MS + C + 1000);
      assert.equal(a.spawns.length, 2, `${where}: A pinged and retried`);
      assert.deepEqual(a.kw.get('s').pings.map((p) => p.ok), [false, false], `${where}: both failed`);
      assert.equal(b.spawns.length, 0, `${where}: B has not pinged yet`);
      assert.equal(a.kw.get('s').active, true, `${where}: A does not stop at once`);
      if (bStarts === 'late') assert.deepEqual(b.kw.start('s'), { ok: true }, where);
      await clock.to(due + 3 * MIN);
      assert.equal(b.spawns.length, 1, `${where}: B refreshed the cache`);
      const bPing = b.kw.get('s').lastPing;
      assert.ok(bPing !== undefined && bPing < lastStart, where);
      await clock.to(lastStart + 10_000);
      const k = a.kw.get('s');
      assert.equal(k.active, true, `${where}: A stopped ${k.stopped?.reason}`);
      assert.equal(k.lastPing, bPing, `${where}: A counts B's ping as its own`);
      assert.equal(a.spawns.length, 2, `${where}: the watch added no ping`);
      if (how === 'stop') b.kw.stop('s');
      else b.kw.dispose();
      // B has gone: A takes the next refresh, due 50 minutes after B's ping, and keeps the session warm.
      await clock.to(bPing + 50 * MIN + C + 1000);
      assert.equal(a.spawns.length, 3, `${where}: A takes the next refresh`);
      assert.equal(a.kw.get('s').pings[2].ok, true, where);
      assert.equal(a.kw.get('s').lastPing, bPing + 50 * MIN + C, where);
      assert.equal(a.kw.get('s').active, true, where);
      assert.equal(b.spawns.length, 1, where);
    }
  }
});

test("one globalState key per session: another session's write, from a view that is behind, leaves this one alone", async () => {
  for (const mode of ['crossing', 'lastWins']) {
    for (const ttl of [TTL_1H, TTL_5M]) {
      // A third window keeps another session warm, through KeepWarm itself so that its writes go wherever the build
      // puts them, and is due `at` ms after the two windows, so its claim and ping record land inside theirs. Under one
      // key shared by every session, its write from a view 100 ms behind put back that key as it was, wiping the two
      // windows' claims, and both pinged.
      for (const at of [25, 50, 75, 100, 1000, 1950, 2050, 3000, 4050]) {
        let c;
        const r = await twoWindows({
          delay: 100,
          mode,
          ttl,
          third: (clock, view, due) => {
            const period = ttl - marginFor(ttl);
            c = setup({ clock, shared: view, windowId: 'win-C', st: { lastRequest: due - period + at, ttlMs: ttl, model: 'claude-haiku-test', contextTokens: 52_440 } });
            c.kw.start('sess-other');
          },
        });
        const where = `${mode}, ${ttl / MIN}-minute TTL, the other session due +${at} ms`;
        assert.deepEqual(r.per, [1, 1, 1], where);
        assert.deepEqual(r.stopped, [undefined, undefined], where);
        assert.equal(c.spawns.length, 3, `${where}: and the other session is kept warm as well`);
        assert.equal(c.kw.get('sess-other').active, true, where);
      }
    }
  }
});

test("starting drops other sessions' records that have nothing left in them, and nothing else", async () => {
  const { kw, shared } = setup();
  shared.update(sharedKey('old'), { window: 'win-Z', at: T0 - 3 * 60 * MIN });
  shared.update(sharedKey('stale-claim'), { claims: { 'win-Z': T0 - 10 * MIN } });
  shared.update(sharedKey('fresh'), { window: 'win-Z', at: T0 - 30 * MIN });
  shared.update('someOther.setting', { at: 1 });
  // A stopped window's note that its claims are void: kept while a claim it voids could still be live.
  shared.update(releasedKey('fresh', 'win-Z'), T0 - MIN);
  shared.update(releasedKey('old', 'win-Z'), T0 - PING_TIMEOUT_MS - COORD_MS);
  kw.start('s');
  await settle();
  assert.deepEqual(shared.keys().sort(), [sharedKey('fresh'), releasedKey('fresh', 'win-Z'), 'someOther.setting'].sort());
  assert.ok(sharedKey('s').startsWith(SHARED_PREFIX));
});

test("after a kept-warm session's next real turn, reports whether it read the context from the cache", async () => {
  const { kw, clock, st, changes } = setup();
  kw.start('s');
  await clock.to(T0 + 45 * MIN);
  st.lastRequest = T0 + 80 * MIN;
  st.cacheRead = 52_100;
  st.contextTokens = 53_000;
  kw.observe('s');
  assert.deepEqual(kw.get('s').nextTurn, { at: T0 + 80 * MIN, cacheRead: 52_100, expected: 52_440, warm: true });
  assert.ok(changes.length > 0);

  // After keep-warm has stopped, the user comes back to a cold cache.
  const late = setup();
  late.kw.start('s', { durationMs: 10 * MIN });
  await late.clock.to(T0 + 11 * MIN);
  assert.equal(late.kw.get('s').active, false);
  late.st.lastRequest = T0 + 120 * MIN;
  late.st.cacheRead = 16_000;
  late.kw.observe('s');
  assert.equal(late.kw.get('s').nextTurn.warm, false);
  assert.equal(late.kw.get('s').nextTurn.cacheRead, 16_000);
});
