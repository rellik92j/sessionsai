// What the transcript shows of keep-warm (src/keepWarmView.ts), the states KeepWarm exposes for it, and the abort
// that stops a running ping when the window closes. Against a fake clock and a fake claude process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { KeepWarm, COORD_MS, MIN_LEFT_MS, PING_TIMEOUT_MS, estimateKeepWarm } = require('../out/keepWarm');
const {
  cacheExpiresWith,
  keepWarmView,
  keepWarmChoices,
  canStartKeepWarm,
  usd,
  toDurationId,
  keptWarmStatus,
  keptWarmSummary,
  customKeepWarmPrompt,
  parseKeepWarmHours,
  checkKeepWarmHours,
} = require('../out/keepWarmView');
const { runOneShot, ONE_SHOT_ABORTED } = require('../out/claudeChat');
const { TTL_1H, TTL_5M } = require('../out/usage');

const MIN = 60_000;
const T0 = Date.parse('2026-11-25T10:00:00.000Z');

const pingEvents = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'ping.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const failedResult = pingEvents.map((e) =>
  e.type === 'result' ? { ...e, subtype: 'error_during_execution', is_error: true, errors: ['API Error: 529 overloaded'] } : e,
);

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

function fakeClock(start = T0) {
  let now = start;
  let ids = 0;
  const timers = new Map();
  const next = () => [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
  return {
    now: () => now,
    setTimer: (f, ms) => (timers.set(++ids, { at: now + ms, f }), ids),
    clearTimer: (h) => timers.delete(h),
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
  };
}

/** Fake claude processes: each answers the ping with `plan(n).events` (the fixture by default), or never (`reply: false`). */
function fakeSpawner(plan = () => ({}), clock) {
  const spawns = [];
  const spawn = () => {
    const how = plan(spawns.length) ?? {};
    const child = new EventEmitter();
    child.ended = false;
    child.killed = false;
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => {
        if (JSON.parse(s).type === 'user' && how.reply !== false) {
          const answer = () => child.stdout.emit('data', Buffer.from((how.events ?? pingEvents).map((e) => JSON.stringify(e)).join('\n') + '\n'));
          if (how.after) clock.setTimer(answer, how.after);
          else setImmediate(answer);
        }
      },
      end: () => {
        child.ended = true;
        setImmediate(() => child.emit('exit', 0, null));
      },
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => ((child.killed = true), setImmediate(() => child.emit('exit', null, 'SIGTERM')));
    spawns.push({ child });
    return child;
  };
  return { spawns, spawn };
}

function fakeShared() {
  const data = new Map();
  const put = (k, v) => (v === undefined ? data.delete(k) : data.set(k, JSON.parse(JSON.stringify(v))));
  return { get: (k) => data.get(k), update: (k, v) => void put(k, v), keys: () => [...data.keys()], data };
}

function setup(o) {
  const sp = fakeSpawner(o.plan, o.clock);
  const kw = new KeepWarm({
    windowId: o.windowId,
    now: o.clock.now,
    setTimer: o.clock.setTimer,
    clearTimer: o.clock.clearTimer,
    state: () => o.st,
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn: sp.spawn,
    shared: o.shared,
    log: () => {},
    random: () => 0,
  });
  return { kw, ...sp };
}

/** A KeptWarm snapshot with only what a test sets. */
const kept = (o = {}) => ({ sessionId: 's', active: true, startedAt: T0, spendCapUsd: 1, spent: 0, pings: [], ttlMs: TTL_1H, ...o });

test('the tile: kept warm until a time, what it cost this run, and never warm once the expiry has passed', () => {
  assert.equal(keepWarmView(undefined, T0), undefined, 'never started here');
  const v = keepWarmView(kept({ until: T0 + 60 * MIN, expiresAt: T0 + 55 * MIN, spent: 0.0123, pings: [{ ok: true }] }), T0);
  assert.equal(v.state, 'warm');
  assert.equal(v.until, T0 + 60 * MIN);
  assert.equal(v.expiresAt, T0 + 55 * MIN);
  assert.equal(v.spent, '$0.0123 of $1.00 this run');
  assert.equal(v.pings, 1);
  assert.equal(v.note, undefined);
  // Waiting on another window's claim, or watching after a failed refresh: said so while the cache still has time...
  assert.equal(keepWarmView(kept({ expiresAt: T0 + MIN, waitingOnClaim: true }), T0).state, 'waiting');
  assert.equal(keepWarmView(kept({ expiresAt: T0 + MIN, watchingAfterFailure: true }), T0).state, 'watching');
  // ...and expired from the expiry on, though the window is still active (SA-80 review).
  assert.equal(keepWarmView(kept({ expiresAt: T0 + MIN, waitingOnClaim: true }), T0 + MIN).state, 'expired');
  assert.equal(keepWarmView(kept({ expiresAt: T0 + MIN }), T0 + MIN + 1).state, 'expired');
  assert.equal(keepWarmView(kept({ expiresAt: undefined }), T0).state, 'expired');
});

test('the tile: why keep-warm stopped, and how the next real turn went', () => {
  const user = keepWarmView(kept({ active: false, spent: 0.02, pings: [{}, {}], stopped: { reason: 'user', message: 'Stopped keeping the cache warm.', at: T0 } }), T0);
  assert.equal(user.state, undefined);
  assert.deepEqual(user.note, { text: 'Stopped keeping the cache warm. $0.02 on 2 refreshes.', tone: 'info' });
  const cap = keepWarmView(kept({ active: false, stopped: { reason: 'spendCap', message: 'Stopped keeping the cache warm: it reached the $1.00 spend cap.', at: T0 } }), T0);
  assert.equal(cap.note.tone, 'warn');
  assert.equal(cap.note.text, 'Stopped keeping the cache warm: it reached the $1.00 spend cap.');
  const warm = keepWarmView(kept({ active: false, stopped: { reason: 'user', message: 'x', at: T0 }, nextTurn: { at: T0, cacheRead: 98_000, expected: 100_000, warm: true } }), T0);
  assert.deepEqual(warm.note, { text: 'Your next turn read its context from the cache (98%).', tone: 'ok' });
  const cold = keepWarmView(kept({ nextTurn: { at: T0, cacheRead: 0, expected: 100_000, warm: false } }), T0);
  assert.equal(cold.note.tone, 'warn');
  assert.match(cold.note.text, /did not read its context from the cache \(0%\)/);
});

test('the menu: Stop while kept warm, then each duration with refreshes, cost and the cold resume', () => {
  const o = { model: 'claude-opus-5-5', contextTokens: 200_000, ttlMs: TTL_1H, sinceLastMs: 0, spendCapUsd: 1, time: () => '14:30' };
  const choices = keepWarmChoices(o);
  assert.deepEqual(
    choices.map((c) => c.label),
    ['Keep warm for 30 min', 'Keep warm for 1 hour', 'Keep warm for 4 hours', 'Keep warm until I stop', 'Keep warm for a custom time…'],
  );
  assert.equal(choices[0].description, 'no refresh needed in that time');
  const e1h = estimateKeepWarm({ model: o.model, contextTokens: o.contextTokens, ttlMs: TTL_1H, durationMs: 60 * MIN, sinceLastMs: 0 });
  assert.equal(choices[1].description, `about 1 refresh, ${usd(e1h.total)}`);
  const e4h = estimateKeepWarm({ model: o.model, contextTokens: o.contextTokens, ttlMs: TTL_1H, durationMs: 240 * MIN, sinceLastMs: 0 });
  assert.equal(choices[2].description, `about ${e4h.pings} refreshes, ${usd(e4h.total)}`);
  assert.equal(choices[3].description, `${usd(e1h.perPing)} a refresh, every 50 min, up to the $1.00 cap`);
  assert.equal(choices[1].detail, `A cold resume would cost ${usd(e1h.coldResume)} to write the context again, against ${usd(e1h.warmResume)} warm.`);
  assert.deepEqual(choices[1].action, { start: true, durationMs: 60 * MIN });
  assert.deepEqual(choices[3].action, { start: true, durationMs: undefined });
  // A cap smaller than the run's estimate says where it stops.
  assert.match(keepWarmChoices({ ...o, spendCapUsd: 0.05 })[2].description, /, stops at the \$0\.05 cap$/);
  // While kept warm, Stop comes first, with the end time and the spend.
  const running = keepWarmChoices({ ...o, current: kept({ until: T0 + 60 * MIN, spent: 0.1 }) });
  assert.equal(running[0].label, '$(debug-stop) Stop keeping warm');
  assert.equal(running[0].description, 'kept warm until 14:30, $0.10 of $1.00 this run');
  assert.deepEqual(running[0].action, { stop: true });
  // An unpriced model: no figures, said plainly.
  assert.equal(keepWarmChoices({ ...o, model: 'claude-unknown-9' })[1].description, 'cost unknown: no price for claude-unknown-9');
  // The 5-minute TTL refreshes every 3 minutes.
  assert.match(keepWarmChoices({ ...o, ttlMs: TTL_5M })[3].description, /every 3 min/);
});

test('the menu ends with a custom number of hours: its estimate in the input box, as it is typed', () => {
  const o = { model: 'claude-opus-5-5', contextTokens: 200_000, ttlMs: TTL_1H, sinceLastMs: 0, spendCapUsd: 1, time: (at) => `t${at}` };
  const choices = keepWarmChoices(o);
  const custom = choices.at(-1);
  const e = estimateKeepWarm({ model: o.model, contextTokens: o.contextTokens, ttlMs: TTL_1H, sinceLastMs: 0 });
  assert.equal(custom.label, 'Keep warm for a custom time…');
  assert.equal(custom.description, 'enter a number of hours, up to 24');
  assert.equal(custom.detail, choices[1].detail, 'the same cold-resume line as the others');
  assert.deepEqual(custom.action, { start: true, custom: true });
  assert.equal(custom.isDefault, undefined, 'never the default');
  assert.equal(keepWarmChoices({ ...o, model: 'claude-unknown-9' }).at(-1).description, 'cost unknown: no price for claude-unknown-9');
  // The box's prompt: the hours it takes, and what a refresh costs and how often, against the cap.
  assert.equal(
    customKeepWarmPrompt(o),
    `Hours to keep the cache warm, from 0.02 (a minute) up to 24, such as 1.5. ${usd(e.perPing)} a refresh, every 50 min, up to the $1.00 cap.`,
  );
  assert.equal(customKeepWarmPrompt({ ...o, model: undefined }), 'Hours to keep the cache warm, from 0.02 (a minute) up to 24, such as 1.5. Up to $1.00 a run.');
  // What is typed, checked: the run's end and its estimate, worked out as the fixed durations' are.
  const e3h = estimateKeepWarm({ model: o.model, contextTokens: o.contextTokens, ttlMs: TTL_1H, durationMs: 3 * 60 * MIN, sinceLastMs: 0 });
  assert.deepEqual(checkKeepWarmHours(o, '3', T0), { ms: 3 * 60 * MIN, message: `Kept warm until t${T0 + 3 * 60 * MIN}: about ${e3h.pings} refreshes, ${usd(e3h.total)}` });
  assert.match(checkKeepWarmHours({ ...o, spendCapUsd: 0.05 }, '3', T0).message, /, stops at the \$0\.05 cap$/);
  assert.match(checkKeepWarmHours(o, '0.25', T0).message, /: no refresh needed in that time$/);
  assert.deepEqual(checkKeepWarmHours(o, '', T0), { error: 'Enter a number of hours, such as 2 or 1.5.' });
  assert.deepEqual(checkKeepWarmHours(o, '-1', T0), { error: 'Enter a number of hours above 0.' });
  assert.deepEqual(checkKeepWarmHours(o, '0.0001', T0), { error: 'Enter at least 1 minute, which is 0.02 hours.' });
});

test('custom hours: decimals and an "h" are read, anything not above 0 or over 24 is refused with the reason', () => {
  const H = 60 * MIN;
  assert.deepEqual(parseKeepWarmHours('2'), { ms: 2 * H });
  assert.deepEqual(parseKeepWarmHours(' 1.5 '), { ms: 1.5 * H });
  assert.deepEqual(parseKeepWarmHours('.5'), { ms: 0.5 * H });
  assert.deepEqual(parseKeepWarmHours('3h'), { ms: 3 * H });
  assert.deepEqual(parseKeepWarmHours('3 hours'), { ms: 3 * H });
  assert.deepEqual(parseKeepWarmHours('24'), { ms: 24 * H });
  assert.deepEqual(parseKeepWarmHours('0.02'), { ms: 72_000 }, 'just over the minimum');
  assert.deepEqual(parseKeepWarmHours('0.017'), { ms: 61_200 });
  // An empty box is refused with the hint, so Enter keeps it open rather than closing like Escape.
  for (const empty of ['', '   ']) {
    assert.deepEqual(parseKeepWarmHours(empty), { error: 'Enter a number of hours, such as 2 or 1.5.' }, JSON.stringify(empty));
  }
  // Under a minute names the minimum.
  for (const tiny of ['0.0001', '0.01', '0.016', '.001h']) {
    assert.deepEqual(parseKeepWarmHours(tiny), { error: 'Enter at least 1 minute, which is 0.02 hours.' }, tiny);
  }
  // Negative numbers get the "above 0" message, like 0.
  for (const neg of ['-1', '-0.5', '-.5', '-0', '-2h', '- 3']) {
    assert.deepEqual(parseKeepWarmHours(neg), { error: 'Enter a number of hours above 0.' }, neg);
  }
  for (const bad of ['0', '0.0', '00']) {
    assert.deepEqual(parseKeepWarmHours(bad), { error: 'Enter a number of hours above 0.' }, bad);
  }
  for (const bad of ['24.01', '100']) {
    assert.deepEqual(parseKeepWarmHours(bad), { error: 'Enter at most 24 hours. For longer, choose Keep warm until I stop.' }, bad);
  }
  for (const bad of ['two','1,5', '1e3', '1.2.3', 'h', 'Infinity', 'NaN', '0x10']) {
    assert.deepEqual(parseKeepWarmHours(bad), { error: 'Enter a number of hours, such as 2 or 1.5.' }, bad);
  }
});

test('the menu marks the default duration, and an unknown setting falls back to 1 hour', () => {
  const o = { model: 'claude-opus-5-5', contextTokens: 200_000, ttlMs: TTL_1H, sinceLastMs: 0, spendCapUsd: 1, time: () => '14:30' };
  assert.deepEqual(keepWarmChoices(o).filter((c) => c.isDefault), [], 'none marked without a default');
  const four = keepWarmChoices({ ...o, defaultId: '4h' });
  assert.deepEqual(four.map((c) => !!c.isDefault), [false, false, true, false, false]);
  assert.match(four[2].description, /^about \d+ refreshes, \$\d+\.\d+ · default$/);
  assert.doesNotMatch(four[1].description, /default/);
  assert.equal(keepWarmChoices({ ...o, defaultId: 'untilStopped' })[3].isDefault, true);
  // Stop, while kept warm, is never the default: the duration still is.
  const running = keepWarmChoices({ ...o, defaultId: '1h', current: kept({ until: T0 + 60 * MIN }) });
  assert.equal(running.findIndex((c) => c.isDefault), 2);
  assert.equal(toDurationId('30m'), '30m');
  assert.equal(toDurationId('untilStopped'), 'untilStopped');
  assert.equal(toDurationId('forever'), '1h');
  assert.equal(toDurationId(undefined), '1h');
});

test('the status bar: the count and the spend of the sessions kept warm, and each one\'s end and spend', () => {
  assert.equal(keptWarmStatus([]), undefined);
  assert.equal(keptWarmStatus([kept({ active: false, spent: 0.5 })]), undefined, 'a stopped run is not counted');
  assert.equal(keptWarmStatus([kept({ spent: 0.04 }), kept({ spent: 0.02 }), kept({ active: false, spent: 1 })]), '2 kept warm, $0.06');
  assert.equal(keptWarmSummary(kept({ until: T0 + 60 * MIN, spent: 0.02 }), () => '14:30'), 'until 14:30 · $0.02 of $1.00 this run');
  assert.equal(keptWarmSummary(kept({ spendCapUsd: 0.5 }), () => 'x'), 'until you stop · $0.00 of $0.50 this run');
});

test('keep-warm is offered until a minute and the claim before the expiry, as KeepWarm.start allows', () => {
  assert.equal(canStartKeepWarm(undefined, T0), false);
  assert.equal(canStartKeepWarm(T0 + MIN_LEFT_MS + COORD_MS + 1, T0), true);
  assert.equal(canStartKeepWarm(T0 + MIN_LEFT_MS + COORD_MS, T0), false);
});

test("the cache's expiry: the log's alone without keep-warm, keep-warm's when that is later", () => {
  const log = T0 + 5 * MIN;
  assert.equal(cacheExpiresWith(log, undefined), log, 'never kept warm here');
  assert.equal(cacheExpiresWith(log, null), log, 'the page has null for none');
  assert.equal(cacheExpiresWith(log, { expiresAt: undefined }), log);
  assert.equal(cacheExpiresWith(log, { expiresAt: T0 + 8 * MIN }), T0 + 8 * MIN, 'a refresh the log never saw moves it on');
  assert.equal(cacheExpiresWith(log, { expiresAt: T0 + 2 * MIN }), log, 'a real turn since the last refresh counts');
  assert.equal(cacheExpiresWith(undefined, { expiresAt: T0 }), T0);
  assert.equal(cacheExpiresWith(0, { expiresAt: T0 }), T0, '0 is the page\'s "unknown"');
  assert.equal(cacheExpiresWith(undefined, undefined), undefined);
});

test('a kept-warm cache stays warm past the log\'s expiry, and goes back to the last refresh once keep-warm stops', async () => {
  // 5-minute TTL: the log's last request expires at base + 5 min. The ping, due 2 minutes before that, refreshes the
  // cache with --no-session-persistence, so the log's expiry stays where it was.
  const clock = fakeClock();
  const base = T0 - 30_000;
  const st = { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 152_440 };
  const logExpires = base + TTL_5M;
  const c = setup({ clock, shared: fakeShared(), st, windowId: 'win-A' });
  c.kw.start('s');
  await clock.to(logExpires + 30_000);
  const k = c.kw.get('s');
  assert.equal(k.pings.length, 1);
  assert.equal(k.pings[0].ok, true);
  const view = keepWarmView(k, clock.now());
  assert.equal(view.state, 'warm');
  const warmUntil = cacheExpiresWith(logExpires, view);
  assert.equal(warmUntil, k.lastPing + TTL_5M, "the ping's own expiry");
  assert.ok(warmUntil > clock.now(), 'warm, though the log alone says it expired 30 s ago');
  // Stopped: the expiry stays at the last refresh, so the cache reads cold once that has passed.
  c.kw.stop('s');
  const stopped = keepWarmView(c.kw.get('s'), clock.now());
  assert.equal(stopped.active, false);
  assert.equal(cacheExpiresWith(logExpires, stopped), k.lastPing + TTL_5M);
  await clock.to(k.lastPing + TTL_5M);
  assert.ok(cacheExpiresWith(logExpires, keepWarmView(c.kw.get('s'), clock.now())) <= clock.now(), 'cold once the last refresh has lapsed');
  c.kw.dispose();
});

test('a refresh that failed leaves the cache to expire at the log\'s own time', async () => {
  const clock = fakeClock();
  const base = T0 - 30_000;
  const st = { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 152_440 };
  const logExpires = base + TTL_5M;
  const c = setup({ clock, shared: fakeShared(), st, windowId: 'win-A', plan: () => ({ events: failedResult }) });
  c.kw.start('s');
  await clock.to(logExpires);
  const k = c.kw.get('s');
  assert.ok(k.pings.length >= 1 && k.pings.every((p) => !p.ok), 'every refresh failed');
  assert.equal(k.active, false, 'stopped as failed');
  assert.equal(cacheExpiresWith(logExpires, keepWarmView(k, clock.now())), logExpires);
  c.kw.dispose();
});

test("KeepWarm's snapshot says when a window waits on another window's claim, past the expiry too", async () => {
  // 5-minute TTL: A claims and its ping never answers; B gives way and, near the end, waits on A's live claim.
  const clock = fakeClock();
  const shared = fakeShared();
  const base = T0 - 30_000;
  const st = { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 52_440 };
  const a = setup({ clock, shared, st, windowId: 'win-A', plan: () => ({ reply: false }) });
  const b = setup({ clock, shared, st, windowId: 'win-B' });
  a.kw.start('s');
  b.kw.start('s');
  const expiry = base + TTL_5M;
  await clock.to(expiry - MIN_LEFT_MS - COORD_MS + 10_000);
  const waiting = b.kw.get('s');
  assert.equal(waiting.active, true);
  assert.equal(waiting.waitingOnClaim, true);
  assert.equal(waiting.watchingAfterFailure, undefined);
  assert.equal(waiting.expiresAt, expiry);
  assert.equal(keepWarmView(waiting, clock.now()).state, 'waiting');
  // A's claim stays live past the expiry (it can run for PING_TIMEOUT_MS): B is still active, and still waiting, but
  // the tile says the cache has expired.
  assert.ok(base + 3 * MIN + COORD_MS + PING_TIMEOUT_MS > expiry + 2_000);
  await clock.to(expiry + 2_000);
  const past = b.kw.get('s');
  assert.equal(past.active, true);
  assert.equal(past.waitingOnClaim, true);
  assert.equal(keepWarmView(past, clock.now()).state, 'expired');
  a.kw.dispose();
  b.kw.dispose();
  assert.equal(b.kw.get('s').waitingOnClaim, undefined, 'not once stopped');
});

test("KeepWarm's snapshot says when a window watches for another's refresh after its own failed", async () => {
  const clock = fakeClock();
  const base = T0 - 30_000;
  const st = { lastRequest: base, ttlMs: TTL_5M, model: 'claude-haiku-test', contextTokens: 52_440 };
  const c = setup({ clock, shared: fakeShared(), st, windowId: 'win-A', plan: () => ({ events: failedResult, after: 30_000 }) });
  c.kw.start('s');
  const lastStart = base + TTL_5M - MIN_LEFT_MS - COORD_MS;
  await clock.to(lastStart - 1);
  const k = c.kw.get('s');
  assert.equal(k.pings[0].ok, false);
  assert.equal(k.active, true);
  assert.equal(k.watchingAfterFailure, true);
  assert.equal(keepWarmView(k, clock.now()).state, 'watching');
  await clock.to(lastStart);
  assert.equal(c.kw.get('s').active, false);
  assert.equal(c.kw.get('s').watchingAfterFailure, undefined);
});

test('window close stops a running ping: its process is told to go, and the ping counts as failed', async () => {
  const clock = fakeClock();
  const st = { lastRequest: T0 - 5 * MIN, ttlMs: TTL_1H, model: 'claude-haiku-test', contextTokens: 52_440 };
  const c = setup({ clock, shared: fakeShared(), st, windowId: 'win-A', plan: () => ({ reply: false }) });
  c.kw.start('s', { pingNow: true });
  await settle();
  await clock.to(T0 + COORD_MS);
  assert.equal(c.spawns.length, 1);
  const child = c.spawns[0].child;
  assert.equal(child.ended, false, 'the ping is running');
  c.kw.dispose();
  // The abort closes stdin at once rather than waiting PING_TIMEOUT_MS for the timeout.
  await settle();
  assert.equal(child.ended, true);
  await settle();
  const k = c.kw.get('s');
  assert.equal(k.stopped.reason, 'window');
  assert.equal(k.pings.length, 1);
  assert.equal(k.pings[0].ok, false);
  assert.equal(k.pings[0].error, ONE_SHOT_ABORTED);
});

test('runOneShot: an aborted signal stops the run and its process; one aborted before the start spawns nothing', async () => {
  const sp = fakeSpawner(() => ({ reply: false }));
  const ac = new AbortController();
  const done = runOneShot({ sessionId: 's', launch: () => ({ exe: '/bin/claude', cwd: '/w' }), spawn: sp.spawn, log: () => {}, text: 'hi', signal: ac.signal });
  await settle();
  assert.equal(sp.spawns.length, 1);
  ac.abort();
  const r = await done;
  assert.deepEqual([r.ok, r.error], [false, ONE_SHOT_ABORTED]);
  assert.equal(sp.spawns[0].child.ended, true);
  const r2 = await runOneShot({ sessionId: 's', launch: () => ({ exe: '/bin/claude' }), spawn: () => assert.fail('no spawn'), log: () => {}, text: 'hi', signal: ac.signal });
  assert.deepEqual([r2.ok, r2.error], [false, ONE_SHOT_ABORTED]);
});
