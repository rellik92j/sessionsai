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
  assert.deepEqual(spendView(sessions, 50, NOW), { usd: 12.5, sessions: 1, from: new Date(2026, 10, 1).getTime(), resetsAt: new Date(2026, 11, 1).getTime(), limitUsd: 50 });
  assert.equal('limitUsd' in spendView(sessions, 0, NOW), false, 'no limit set');
});
