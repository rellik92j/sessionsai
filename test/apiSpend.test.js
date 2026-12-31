// This month's API spend for an API-billed login (src/apiSpend.ts, SA-160): summed from each Claude Code session's
// cost by UTC month, against the monthly limit setting. The month runs in UTC, as Anthropic bills it (SA-185).
// Synthetic sessions.
const test = require('node:test');
const assert = require('node:assert/strict');
const { monthSpend, spendLimit, spendView } = require('../out/apiSpend');
const { parseSession } = require('../out/sessionParser');

/** Mid-November 2026, in the middle of the month in every zone. */
const NOW = Date.parse('2026-11-15T12:00:00Z');
const NOVEMBER = { from: Date.UTC(2026, 10, 1), resetsAt: Date.UTC(2026, 11, 1) };
const session = (id, monthly, source = 'claude') => ({ id, key: `${source}:${id}`, source, usage: monthly && { daily: {}, monthly } });
const close = (a, b) => Math.abs(a - b) < 1e-9;

/**
 * Runs `fn` with the process in time zone `tz`, then puts the zone back. It is put back by assigning the zone it was in:
 * deleting TZ leaves Node's cached zone where it was.
 */
function inZone(tz, fn) {
  const before = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    process.env.TZ = before;
  }
}

test("the month's spend counts only this UTC month's cost of Claude Code sessions", () => {
  const sessions = [
    // Started last month: only November's part counts.
    session('a', { '2026-10': 4, '2026-11': 1.5 }),
    session('b', { '2026-11': 2 }),
    // Nothing this month: not counted as a session that spent.
    session('c', { '2025-11': 9, '2026-12': 9 }),
    // Another tool's session is not billed to the account.
    session('d', { '2026-11': 7 }, 'copilot-cli'),
    session('e', { '2026-11': 7 }, 'vscode-chat'),
    // No usage at all, figures that are not numbers, and a usage with no monthly figures.
    session('f', undefined),
    session('g', { '2026-11': 'lots' }),
    session('h', { '2026-11': NaN }),
    session('i', { '2026-11': -1 }),
    { id: 'j', key: 'claude:j', source: 'claude', usage: { daily: { '2026-11-02': { 'opus-5-5': 3 } } } },
  ];
  const m = monthSpend(sessions, NOW);
  assert.ok(close(m.usd, 3.5), `${m.usd}`);
  assert.equal(m.sessions, 2);
  assert.equal(m.from, NOVEMBER.from, '00:00 UTC on the 1st');
  assert.equal(m.resetsAt, NOVEMBER.resetsAt, 'the next UTC month starts it again');
});

test('December rolls over into January', () => {
  const m = monthSpend([session('a', { '2026-12': 1 })], Date.parse('2026-12-31T23:00:00Z'));
  assert.ok(close(m.usd, 1));
  assert.equal(m.resetsAt, Date.UTC(2027, 0, 1));
  assert.deepEqual(monthSpend([], NOW), { usd: 0, sessions: 0, ...NOVEMBER });
});

/** A Claude Code session with one request at each of `times` (ISO), each costing $4 (1M Opus 5.5 input tokens). */
function sessionAt(id, times) {
  const recs = times.map((t, i) => ({
    type: 'assistant',
    message: { id: `${id}-m${i}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1_000_000, output_tokens: 0 } },
    timestamp: t,
  }));
  return { ...parseSession(recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'f', 'p', id), source: 'claude' };
}

for (const [tz, offset, lastLocal] of [
  // MST: 00:00 UTC on Jan 1 is 5 PM on Dec 31.
  ['America/Phoenix', -7, '2026-12-31'],
  // AEST: it is 10 AM on Jan 1.
  ['Australia/Brisbane', 10, '2027-01-01'],
]) {
  test(`in UTC${offset > 0 ? '+' : ''}${offset} (${tz}) the month ends at 00:00 UTC on the 1st, and each request counts in its UTC month`, () => {
    inZone(tz, () => {
      // One request an hour before 00:00 UTC on Jan 1, one an hour after: the same local day in both zones.
      const s = sessionAt('a', ['2026-12-31T23:00:00Z', '2027-01-01T01:00:00Z']);
      assert.deepEqual(Object.keys(s.usage.daily), [lastLocal], 'both on one local day, which the boundary splits');
      assert.deepEqual(s.usage.monthly, { '2026-12': 4, '2027-01': 4 });
      // Just before the reset (5 PM on Dec 31 in MST, 10 AM on Jan 1 in AEST): December's request only, resetting then.
      const before = monthSpend([s], Date.parse('2026-12-31T23:59:00Z'));
      assert.deepEqual(before, { usd: 4, sessions: 1, from: Date.UTC(2026, 11, 1), resetsAt: Date.UTC(2027, 0, 1) });
      const reset = new Date(before.resetsAt);
      assert.deepEqual([reset.getDate(), reset.getHours()], offset < 0 ? [31, 17] : [1, 10], 'the reset in local time');
      // Just after it: January's request only, though it is still the same local day.
      const after = monthSpend([s], Date.parse('2027-01-01T00:01:00Z'));
      assert.deepEqual(after, { usd: 4, sessions: 1, from: Date.UTC(2027, 0, 1), resetsAt: Date.UTC(2027, 1, 1) });
      // The view the page gets carries the same instants.
      const v = spendView([s], 50, { billing: 'api', kind: 'API key', at: 0 }, Date.parse('2026-12-31T23:59:00Z'));
      assert.deepEqual([v.amount, v.from, v.resetsAt], [4, Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)]);
    });
  });
}

test('the limit setting: a positive number, anything else is none', () => {
  assert.equal(spendLimit(50), 50);
  assert.equal(spendLimit(0.5), 0.5);
  for (const none of [0, -5, undefined, null, '50', NaN, Infinity]) assert.equal(spendLimit(none), undefined, String(none));
  const sessions = [session('a', { '2026-11': 12.5 })];
  // Nothing learned yet (a limit set before any check): the local sum, with no kind.
  assert.deepEqual(spendView(sessions, 50, undefined, NOW), { source: 'local', amount: 12.5, currency: 'USD', limit: 50, limitFrom: 'setting', sessions: 1, ...NOVEMBER });
  assert.equal('limit' in spendView(sessions, 0, undefined, NOW), false, 'no limit set');
  // An API key: the local sum, named.
  assert.deepEqual(spendView(sessions, 0, { billing: 'api', kind: 'API key', at: NOW }, NOW), { source: 'local', amount: 12.5, currency: 'USD', sessions: 1, ...NOVEMBER, billing: 'api', kind: 'API key' });
});

test("a seat billed by usage: Claude Code's own figure and limit when it reports them, never the setting's; else the local sum (SA-160)", () => {
  const sessions = [session('a', { '2026-11': 12.5 })];
  const kind = 'Claude Enterprise, billed by usage';
  const usage = (reported) => ({ billing: 'usage', kind, at: NOW, ...(reported ? { reported } : {}) });
  // Its own limit wins over the setting's.
  assert.deepEqual(spendView(sessions, 50, usage({ used: 125.5, currency: 'USD', limit: 500, pct: 25.1 }), NOW), {
    source: 'claude',
    amount: 125.5,
    currency: 'USD',
    limit: 500,
    limitFrom: 'claude',
    pct: 25.1,
    ...NOVEMBER,
    billing: 'usage',
    kind,
  });
  // No limit reported: the amount alone, whatever the setting says; and Claude Code's note goes along.
  assert.deepEqual(spendView(sessions, 50, usage({ used: 42, currency: 'USD', note: 'A note.' }), NOW), { source: 'claude', amount: 42, currency: 'USD', ...NOVEMBER, billing: 'usage', kind, note: 'A note.' });
  assert.deepEqual(spendView(sessions, 50, usage({ used: 42, currency: 'EUR' }), NOW), { source: 'claude', amount: 42, currency: 'EUR', ...NOVEMBER, billing: 'usage', kind });
  // No figure reported: this computer's sessions.
  assert.deepEqual(spendView(sessions, 0, usage(), NOW), { source: 'local', amount: 12.5, currency: 'USD', sessions: 1, ...NOVEMBER, billing: 'usage', kind });
});

test("Claude Code's figure resets when a rate_limit_event said the overage does; the local sum keeps the UTC month (SA-185)", () => {
  const sessions = [session('a', { '2026-11': 12.5 })];
  const seat = (reported) => ({ billing: 'usage', kind: 'Claude Enterprise, billed by usage', at: NOW, ...(reported ? { reported } : {}) });
  const figure = seat({ used: 42, currency: 'USD' });
  const reported = Date.parse('2026-11-30T08:00:00Z');
  assert.equal(spendView(sessions, 0, figure, NOW, reported).resetsAt, reported, 'the reported reset, within the month');
  assert.equal(spendView(sessions, 0, figure, NOW, reported).from, NOVEMBER.from);
  // Passed, or too far off to be this month's: the UTC boundary instead.
  assert.equal(spendView(sessions, 0, figure, NOW, NOW - 1000).resetsAt, NOVEMBER.resetsAt, 'already passed');
  assert.equal(spendView(sessions, 0, figure, NOW, NOW + 40 * 86_400_000).resetsAt, NOVEMBER.resetsAt, 'more than a month off');
  assert.equal(spendView(sessions, 0, figure, NOW, NaN).resetsAt, NOVEMBER.resetsAt);
  // The local sum is split at 00:00 UTC, so it resets there whatever was reported.
  assert.equal(spendView(sessions, 0, seat(), NOW, reported).resetsAt, NOVEMBER.resetsAt);
});

test("Claude Code's figure from last month is last month's: its reset has passed until it is read again (SA-775)", () => {
  const read = Date.parse('2026-12-31T23:50:00Z');
  const january = Date.UTC(2027, 0, 1);
  const now = january + 5 * 60_000;
  const seat = (at) => ({ billing: 'usage', kind: 'Claude Enterprise, billed by usage', at, reported: { used: 40, currency: 'USD', limit: 100 } });
  const span = (v) => [v.from, v.resetsAt];
  // Before the month ends, and five minutes after: the same span, whose end has now passed.
  assert.deepEqual(span(spendView([], 0, seat(read), read)), [Date.UTC(2026, 11, 1), january]);
  assert.deepEqual(span(spendView([], 0, seat(read), now)), [Date.UTC(2026, 11, 1), january]);
  // The new month's reset, reported by an event since, is not this figure's.
  assert.equal(spendView([], 0, seat(read), now, Date.UTC(2027, 1, 1)).resetsAt, january);
  // Read again in January, even at the same amount: January's.
  assert.deepEqual(span(spendView([], 0, seat(now), now)), [january, Date.UTC(2027, 1, 1)]);
  // The local sum is worked out for the month it is, whenever the billing was learned.
  assert.deepEqual(span(spendView([], 0, { billing: 'api', at: read }, now)), [january, Date.UTC(2027, 1, 1)]);
});
