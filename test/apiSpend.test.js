// This month's API spend for an API-billed login (src/apiSpend.ts, SA-160): summed from each Claude Code session's
// cost by local day, against the monthly limit setting. Synthetic sessions.
const test = require('node:test');
const assert = require('node:assert/strict');
const { monthSpend, spendLimit, spendView } = require('../out/apiSpend');

/** Mid-November 2026, local time, as dayKey reads it. */
const NOW = new Date(2026, 10, 15, 12, 0, 0).getTime();
const session = (id, daily, source = 'claude') => ({ id, key: `${source}:${id}`, source, usage: daily && { daily } });
const close = (a, b) => Math.abs(a - b) < 1e-9;

test("the month's spend counts only this month's days of Claude Code sessions", () => {
  const sessions = [
    // Started last month: only November's part counts.
    session('a', { '2026-10-31': { 'opus-5-5': 4 }, '2026-11-01': { 'opus-5-5': 1.25, 'haiku-4-5': 0.25 } }),
    session('b', { '2026-11-15': { 'sonnet-4-6': 2 } }),
    // Nothing this month: not counted as a session that spent.
    session('c', { '2025-11-15': { 'sonnet-4-6': 9 }, '2026-12-01': { 'sonnet-4-6': 9 } }),
    // Another tool's session is not billed to the account.
    session('d', { '2026-11-02': { 'gpt-5': 7 } }, 'copilot-cli'),
    session('e', { '2026-11-03': { 'vscode-model': 7 } }, 'vscode-chat'),
    // No usage at all, and figures that are not numbers.
    session('f', undefined),
    session('g', { '2026-11-04': { x: 'lots', y: NaN, z: -1, w: Infinity } }),
    session('h', { '2026-11-05': null }),
  ];
  const m = monthSpend(sessions, NOW);
  assert.ok(close(m.usd, 3.5), `${m.usd}`);
  assert.equal(m.sessions, 2);
  assert.equal(m.from, new Date(2026, 10, 1).getTime(), 'midnight on the 1st, local time');
  assert.equal(m.resetsAt, new Date(2026, 11, 1).getTime(), 'the next month starts it again');
});

test('December rolls over into January', () => {
  const m = monthSpend([session('a', { '2026-12-31': { 'opus-5-5': 1 } })], new Date(2026, 11, 31, 23, 0).getTime());
  assert.ok(close(m.usd, 1));
  assert.equal(m.resetsAt, new Date(2027, 0, 1).getTime());
  assert.deepEqual(monthSpend([], NOW), { usd: 0, sessions: 0, from: new Date(2026, 10, 1).getTime(), resetsAt: new Date(2026, 11, 1).getTime() });
});

test('the limit setting: a positive number, anything else is none', () => {
  assert.equal(spendLimit(50), 50);
  assert.equal(spendLimit(0.5), 0.5);
  for (const none of [0, -5, undefined, null, '50', NaN, Infinity]) assert.equal(spendLimit(none), undefined, String(none));
  const sessions = [session('a', { '2026-11-02': { 'opus-5-5': 12.5 } })];
  const month = { from: new Date(2026, 10, 1).getTime(), resetsAt: new Date(2026, 11, 1).getTime() };
  // Nothing learned yet (a limit set before any check): the local sum, with no kind.
  assert.deepEqual(spendView(sessions, 50, undefined, NOW), { source: 'local', amount: 12.5, currency: 'USD', limit: 50, limitFrom: 'setting', sessions: 1, ...month });
  assert.equal('limit' in spendView(sessions, 0, undefined, NOW), false, 'no limit set');
  // An API key: the local sum, named.
  assert.deepEqual(spendView(sessions, 0, { billing: 'api', kind: 'API key', at: NOW }, NOW), { source: 'local', amount: 12.5, currency: 'USD', sessions: 1, ...month, billing: 'api', kind: 'API key' });
});

test("a seat billed by usage: Claude Code's own figure and limit when it reports them, never the setting's; else the local sum (SA-160)", () => {
  const sessions = [session('a', { '2026-11-02': { 'opus-5-5': 12.5 } })];
  const month = { from: new Date(2026, 10, 1).getTime(), resetsAt: new Date(2026, 11, 1).getTime() };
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
    ...month,
    billing: 'usage',
    kind,
  });
  // No limit reported: the amount alone, whatever the setting says; and Claude Code's note goes along.
  assert.deepEqual(spendView(sessions, 50, usage({ used: 42, currency: 'USD', note: 'A note.' }), NOW), { source: 'claude', amount: 42, currency: 'USD', ...month, billing: 'usage', kind, note: 'A note.' });
  assert.deepEqual(spendView(sessions, 50, usage({ used: 42, currency: 'EUR' }), NOW), { source: 'claude', amount: 42, currency: 'EUR', ...month, billing: 'usage', kind });
  // No figure reported: this computer's sessions.
  assert.deepEqual(spendView(sessions, 0, usage(), NOW), { source: 'local', amount: 12.5, currency: 'USD', sessions: 1, ...month, billing: 'usage', kind });
});
