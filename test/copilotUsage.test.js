const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CopilotUsageCollector, copilotUsage, NANO_AIU_PER_USD } = require('../out/copilotUsage');
const { parseCopilotSession, parseCopilotTranscript } = require('../out/copilotCliParser');
const { dayKey } = require('../out/usage');
const { monthSpend } = require('../out/apiSpend');

const dir = path.join(__dirname, 'fixtures', 'copilot-cli-usage');
const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
const records = read('records.jsonl');
const totalsOnly = read('totals-only.jsonl');
const noUsage = read('no-usage.jsonl');
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-12, `${msg ?? ''} ${a} != ${b}`);
const day = dayKey(Date.parse('2026-11-20T10:00:00.000Z'));

test('copilot usage: tokens, credits and the estimate from request records, with a totals-only first segment', () => {
  const u = parseCopilotSession(records, 'f', 'id').usage;
  assert.equal(u.pricing, 'copilot');
  // The checkpoint's total: 100M nanoAiu before the CLI logged requests, then 133M + 40M + a subagent's 212.475M.
  close(u.cost, 485475000 / NANO_AIU_PER_USD);
  close(u.credits, 0.485475);
  close(u.subagentCost, 0.00212475);
  // Premium requests: the multiplier of the two requests the user started; agent and subagent follow-ups are free.
  assert.equal(u.premiumRequests, 2);
  // Four request records (one logged twice), and one the first segment's totals count.
  assert.equal(u.requests, 5);
  // Uncached input: inputTokens less cache reads and writes, plus the first segment's tokens from the shutdown.
  assert.deepEqual(u.tokens, { input: 23010, cacheWrite5m: 14990, cacheWrite1h: 0, cacheRead: 50000, output: 900 });
  // The request with no copilotUsage has tokens but no credits.
  assert.deepEqual(u.unpriced, ['mai-code-2-flash']);
  // Nothing in the Claude API month spend.
  assert.deepEqual(u.monthly, {});
});

test('copilot usage: the breakdown by token type adds up to the estimate', () => {
  const u = parseCopilotSession(records, 'f', 'id').usage;
  const c = u.costs;
  close(c.input + c.cacheWrite5m + c.cacheWrite1h + c.cacheRead + c.output + c.webSearch + c.unsplit, u.cost, 'sum');
  // The first segment's total is not split by type.
  close(c.unsplit, 0.001);
  // gpt-6-luna's cache writes at 12.5e9 nanoAiu per million tokens.
  close(c.cacheWrite5m, (14990 * 12500) / NANO_AIU_PER_USD);
  assert.equal(c.cacheWrite1h, 0);
  assert.equal(c.webSearch, 0);
});

test('copilot usage: context, cache, effort and per-day cost by model as logged', () => {
  const u = parseCopilotSession(records, 'f', 'id').usage;
  // The last main-thread request: its prompt (cache included) against the model's prompt limit.
  assert.deepEqual(u.context, { tokens: 22000, limit: 922000 });
  assert.equal(u.lastModel, 'mai-code-2-flash');
  assert.equal(u.effort, 'high');
  // The cache expires at the last request's cacheExpiresAt; its 30-minute lifetime comes from the checkpoint.
  const expires = Date.parse('2026-11-20T10:31:20.000Z');
  assert.deepEqual(u.cache, { lastRequest: expires - 1800000, ttlMs: 1800000 });
  assert.deepEqual(Object.keys(u.daily), [day]);
  close(u.daily[day]['mai-code-2-flash'], 0.00273);
  close(u.daily[day]['gpt-6-luna'], 0.00212475);
  // No peak, so the Claude chat's 1M model pick never reads a Copilot session.
  assert.equal(u.peakContext, undefined);
});

test('copilot usage: a 1.0.92 log with totals only shows the totals and no per-prompt figure', () => {
  const s = parseCopilotSession(totalsOnly, 'f', 'id');
  const u = s.usage;
  close(u.cost, 0.0025);
  close(u.costs.unsplit, 0.0025);
  assert.equal(u.requests, 2);
  assert.equal(u.premiumRequests, 1);
  assert.deepEqual(u.tokens, { input: 12000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 2000, output: 150 });
  assert.equal(u.context, undefined);
  // The shutdown names the model the totals were spent on.
  close(u.daily[day]['mai-code-1.1-flash'], 0.0025);
  const prompts = parseCopilotTranscript(totalsOnly).filter((e) => e.role === 'user');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].turn, undefined);
});

test('copilot usage: a log with no usage, or totals of zero, has none rather than $0', () => {
  assert.equal(parseCopilotSession(noUsage, 'f', 'id').usage, undefined);
  assert.equal('usage' in parseCopilotSession(noUsage, 'f', 'id'), false);
  assert.equal(copilotUsage([]), undefined);
  // Premium requests alone (a shutdown with no credits or tokens) are not usage either.
  const shutdown = { type: 'session.shutdown', data: { totalPremiumRequests: 3 }, timestamp: '2026-11-20T10:00:00.000Z' };
  assert.equal(copilotUsage([shutdown]), undefined);
});

test('copilot usage: per-prompt cost covers the main agent only, from the prompt to its last reply', () => {
  const prompts = parseCopilotTranscript(records).filter((e) => e.role === 'user');
  // The first prompt's segment logged totals only; the subagent's prompt is not the user's.
  assert.equal(prompts[0].turn, undefined);
  const t = prompts[1].turn;
  close(t.cost, 173000000 / NANO_AIU_PER_USD);
  assert.equal(t.requests, 3);
  assert.equal(t.outputTokens, 350);
  // 10:01:01 to the turn's end at 10:01:22.
  assert.equal(t.durationMs, 21000);
  assert.equal(t.pricing, 'copilot');
  // The subagent's prompt is on its card, not a user bubble (SA-343).
  assert.equal(prompts.length, 2);
});

test('copilot usage: what Copilot CLI does by itself after a background command ends costs the prompt, but its time stops at the reply', () => {
  const log = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-own-turn', 'events.jsonl'), 'utf8');
  const [first, second] = parseCopilotTranscript(log).filter((e) => e.role === 'user').map((e) => e.turn);
  close(first.cost, 180000000 / NANO_AIU_PER_USD);
  assert.equal(first.requests, 3);
  // From 10:00:01 to the reply's end at 10:00:09, not to the end of Copilot's own turn three minutes later.
  assert.equal(first.durationMs, 8000);
  // A command that ends while the reply runs is part of it: 10:05:00 to 10:05:24.
  assert.equal(second.requests, 2);
  assert.equal(second.durationMs, 24000);
});

test('copilot usage: a record logged twice counts once, by its accounting sequence, usage id or record id', () => {
  const rec = (id, accounting, nano) => ({
    type: 'session.usage_record',
    id,
    timestamp: '2026-11-20T10:00:00.000Z',
    data: { usage: { model: 'm', initiator: 'user', cost: 1, inputTokens: 10, outputTokens: 1, accounting, copilotUsage: { totalNanoAiu: nano } } },
  });
  const c = new CopilotUsageCollector();
  assert.ok(c.add(rec('a', { sourceSessionId: 's', sequence: 1, usageId: 'x' }, 1e9)));
  assert.equal(c.add(rec('b', { sourceSessionId: 's', sequence: 1, usageId: 'y' }, 1e9)), undefined);
  // The same sequence in a subagent's own accounting is another request.
  assert.ok(c.add(rec('c', { sourceSessionId: 'sub', sequence: 1 }, 1e9)));
  assert.ok(c.add(rec('d', { usageId: 'u1' }, 1e9)));
  assert.equal(c.add(rec('e', { usageId: 'u1' }, 1e9)), undefined);
  assert.ok(c.add(rec('f', undefined, 1e9)));
  assert.equal(c.add(rec('f', undefined, 1e9)), undefined);
  const u = c.summary();
  assert.equal(u.requests, 4);
  close(u.cost, 4e9 / NANO_AIU_PER_USD);
});

test('copilot usage: a running total below what is counted adds nothing, so nothing counts twice', () => {
  const ts = '2026-11-20T10:00:00.000Z';
  const call = { type: 'session.usage_record', id: 'r1', timestamp: ts, data: { usage: { model: 'm', initiator: 'user', cost: 1, inputTokens: 100, outputTokens: 10, copilotUsage: { totalNanoAiu: 5e8 } } } };
  // A per-segment total (smaller than the records) after the record.
  const low = { type: 'session.shutdown', timestamp: ts, data: { totalNanoAiu: 1e8, totalPremiumRequests: 0, tokenDetails: { input: { tokenCount: 1 } }, modelMetrics: { m: { requests: { count: 1 } } } } };
  const u = copilotUsage([call, low]);
  close(u.cost, 5e8 / NANO_AIU_PER_USD);
  assert.equal(u.requests, 1);
  assert.equal(u.premiumRequests, 1);
  assert.equal(u.tokens.input, 100);
  assert.equal(u.costs.unsplit, 5e8 / NANO_AIU_PER_USD);
});

test('copilot usage: odd and cut-off records are skipped, never thrown on', () => {
  const lines = records.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const cut of [1, 7, 40, 200]) {
      const broken = [...lines.slice(0, i), lines[i].slice(0, cut), ...lines.slice(i + 1)].join('\n');
      parseCopilotSession(broken, 'f', 'id');
      parseCopilotTranscript(broken);
    }
  }
  const c = new CopilotUsageCollector();
  for (const r of [null, 1, 'x', {}, { type: 'session.usage_record' }, { type: 'session.usage_record', data: { usage: { model: 5 } } }, { type: 'session.usage_checkpoint', data: { totalNanoAiu: 'x', modelCacheState: 'no' } }, { type: 'session.shutdown', data: { modelMetrics: { m: null }, tokenDetails: { input: null } } }]) {
    c.add(r);
  }
  assert.equal(c.summary(), undefined);
});

test('copilot usage: nothing in the Claude API month spend, even counted as a Claude session', () => {
  const s = parseCopilotSession(records, 'f', 'id');
  const now = Date.parse('2026-11-25T00:00:00Z');
  assert.equal(monthSpend([s], now).usd, 0);
  assert.equal(monthSpend([{ ...s, source: 'claude' }], now).usd, 0);
});
