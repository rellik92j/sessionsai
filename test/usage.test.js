const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSession } = require('../out/sessionParser');
const { modelKey, UsageCollector, MAX_FIRST_BLOCK_WAIT_MS } = require('../out/usage');
const { formatTokens, formatUsd } = require('../out/format');
const { sessionCacheState, cacheExpiry, nextPingAt } = require('../out/keepWarm');
const fs = require('node:fs');
const path = require('node:path');

const jsonl = (...recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const asst = (id, usage, extra = {}) => ({
  type: 'assistant',
  message: { id, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage },
  timestamp: '2026-10-01T10:00:00.000Z',
  ...extra,
});
const usage = (input, w5, w1h, read, output, extra = {}) => ({
  input_tokens: input,
  cache_creation_input_tokens: w5 + w1h,
  cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1h },
  cache_read_input_tokens: read,
  output_tokens: output,
  ...extra,
});
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≉ ${b}`);

test('model ids map to price keys', () => {
  assert.equal(modelKey('claude-opus-5-5'), 'opus-5-5');
  assert.equal(modelKey('claude-opus-4-1-20250805'), 'opus-4-1');
  assert.equal(modelKey('claude-3-5-haiku-20241022'), '3-5-haiku');
  assert.equal(modelKey('us.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'sonnet-4-5');
  assert.equal(modelKey('claude-opus-5-5[1m]'), 'opus-5-5');
});

test('cost: each token type at its own rate, blocks of one message counted once', () => {
  // Opus 5.5: $4 in, $20 out, cache reads 0.05x, writes 1.25x / 2x.
  const u = usage(1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000);
  const s = parseSession(jsonl(asst('m1', u), asst('m1', u)), 'f', 'p', 'id').usage;
  assert.equal(s.requests, 1);
  close(s.costs.input, 4);
  close(s.costs.cacheWrite5m, 5);
  close(s.costs.cacheWrite1h, 8);
  close(s.costs.cacheRead, 0.2);
  close(s.costs.output, 20);
  close(s.cost, 37.2);
  assert.equal(s.tokens.cacheRead, 1_000_000);
});

test('fast mode, US inference and web searches', () => {
  const fast = parseSession(jsonl(asst('m1', usage(1_000_000, 0, 0, 0, 0, { speed: 'fast', inference_geo: 'us' }))), 'f', 'p', 'id').usage;
  close(fast.cost, 4 * 2 * 1.1);
  const search = parseSession(jsonl(asst('m1', usage(0, 0, 0, 0, 0, { server_tool_use: { web_search_requests: 3 } }))), 'f', 'p', 'id').usage;
  close(search.cost, 0.03);
});

test('Haiku 5.5 bills prompts over 100K tokens at the higher tier', () => {
  const haiku = (id, u) => {
    const r = asst(id, u);
    r.message.model = 'claude-haiku-5-5';
    return r;
  };
  // Up to 100K: $0.10 in, $0.50 out, cache reads $0.01.
  const short = parseSession(jsonl(haiku('m1', usage(40_000, 0, 0, 60_000, 1_000_000))), 'f', 'p', 'id').usage;
  close(short.costs.input, 0.004);
  close(short.costs.cacheRead, 0.0006);
  close(short.costs.output, 0.5);
  // Over 100K, cache reads and writes included: $0.50 in, $2.50 out, cache reads $0.05, 5m writes $0.625.
  const long = parseSession(jsonl(haiku('m1', usage(40_000, 1, 0, 60_000, 1_000_000))), 'f', 'p', 'id').usage;
  close(long.costs.input, 0.02);
  close(long.costs.cacheRead, 0.003);
  close(long.costs.cacheWrite5m, 0.000000625);
  close(long.costs.output, 2.5);
  assert.equal(long.context.limit, 1_000_000);
});

test('subagents add to cost but not to context or cache', () => {
  const main = asst('m1', usage(10, 0, 1000, 5000, 100), { timestamp: '2026-10-01T10:00:00.000Z' });
  const side = asst('s1', usage(10, 50_000, 0, 0, 100), { isSidechain: true, timestamp: '2026-10-01T11:00:00.000Z' });
  const sub = jsonl(asst('a1', usage(1_000_000, 0, 0, 0, 0)));
  const s = parseSession(jsonl(main, side), 'f', 'p', 'id', [sub]).usage;
  assert.equal(s.requests, 3);
  assert.ok(s.subagentCost > 4);
  assert.deepEqual(s.context, { tokens: 6010, limit: 1_000_000 });
  assert.deepEqual(s.cache, { lastRequest: Date.parse('2026-10-01T10:00:00.000Z'), ttlMs: 3_600_000 });
});

test('context: last main request; cache TTL from the last write', () => {
  const s = parseSession(
    jsonl(
      asst('m1', usage(5, 2000, 0, 0, 10), { timestamp: '2026-10-01T10:00:00.000Z' }),
      asst('m2', usage(5, 0, 0, 2000, 10), { timestamp: '2026-10-01T10:03:00.000Z', effort: 'high' }),
    ),
    'f', 'p', 'id',
  ).usage;
  assert.equal(s.context.tokens, 2005);
  assert.deepEqual(s.cache, { lastRequest: Date.parse('2026-10-01T10:03:00.000Z'), ttlMs: 300_000 });
  assert.equal(s.effort, 'high');
});

test('older models have a 200K window unless the log shows more; unknown models are not costed', () => {
  const haiku = asst('m1', usage(150_000, 0, 0, 0, 0));
  haiku.message.model = 'claude-haiku-4-5';
  assert.equal(parseSession(jsonl(haiku), 'f', 'p', 'id').usage.context.limit, 200_000);
  const big = asst('m1', usage(300_000, 0, 0, 0, 0));
  big.message.model = 'claude-sonnet-4-5-20250929';
  assert.equal(parseSession(jsonl(big), 'f', 'p', 'id').usage.context.limit, 1_000_000);
  const odd = asst('m1', usage(1000, 0, 0, 0, 0));
  odd.message.model = 'some-other-model';
  const s = parseSession(jsonl(odd), 'f', 'p', 'id').usage;
  assert.deepEqual(s.unpriced, ['some-other-model']);
  assert.equal(s.cost, 0);
  assert.equal(s.tokens.input, 1000);
});

// Two replies whose blocks span minutes: each block is logged as it finishes, so the first one lands after the request
// was sent (2 and 2.5 minutes after, behind long thinking blocks). The request is timed from the send. Before the
// second reply, two side records: a queue-operation stamped after its api-request but before its first block, and a
// file-history-delta stamped after its first block, as such records can be.
const LONG_REPLY = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'long-reply-blocks.jsonl'), 'utf8');
const SIDE_RECORD = '"type":"queue-operation","operation":"enqueue","timestamp":"2026-10-07T10:05:20.000Z"';
const at = (iso) => Date.parse(iso);

test('cache: the last request is timed from its api-request record, not from its first or last block', () => {
  const s = parseSession(LONG_REPLY, 'f', 'p', 'id').usage;
  assert.equal(s.requests, 2);
  // The second reply's api-request, not the later queue-operation (10:05:20), its first block (10:07:30) or its last
  // block (10:09:00).
  assert.deepEqual(s.cache, { lastRequest: at('2026-10-07T10:05:00.250Z'), ttlMs: 300_000 });
  // The tile, the top-bar timer and keep-warm all read this one value, so they agree on the expiry: 10:10:00.250.
  const st = sessionCacheState({ usage: s });
  assert.equal(st.lastRequest, s.cache.lastRequest);
  assert.equal(cacheExpiry(st.lastRequest, undefined, st.ttlMs), at('2026-10-07T10:10:00.250Z'));
  assert.equal(nextPingAt(st.lastRequest, undefined, st.ttlMs), at('2026-10-07T10:08:00.250Z'));
});

test('cache: without api-request records, a reply is timed from the record before its first block', () => {
  // Older Claude Code writes no api-request: the latest record before the first block marks the send. That is the
  // queue-operation here, the best the log offers without an api-request.
  const older = LONG_REPLY.split('\n').filter((l) => !l.includes('"type":"api-request"')).join('\n');
  assert.deepEqual(parseSession(older, 'f', 'p', 'id').usage.cache, { lastRequest: at('2026-10-07T10:05:20.000Z'), ttlMs: 300_000 });
  // Without that side record, the tool result that went out with the request.
  const noSide = older.split('\n').filter((l) => !l.includes(SIDE_RECORD)).join('\n');
  assert.deepEqual(parseSession(noSide, 'f', 'p', 'id').usage.cache, { lastRequest: at('2026-10-07T10:05:00.200Z'), ttlMs: 300_000 });
  // The first reply alone: from the attachment sent with the prompt, not from its thinking block at 10:02.
  const first = older.split('\n').slice(0, 9).join('\n');
  assert.deepEqual(parseSession(first, 'f', 'p', 'id').usage.cache, { lastRequest: at('2026-10-07T10:00:00.020Z'), ttlMs: 300_000 });
});

test('cache: a reply with no record before it, or only a stale one, is timed from its first block', () => {
  const t = (iso) => ({ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: iso });
  const reply = (iso) => asst('m1', usage(5, 2000, 0, 0, 10), { timestamp: iso });
  const none = new UsageCollector();
  none.add(reply('2026-10-01T10:00:00.000Z'), false);
  assert.equal(none.summary().cache.lastRequest, at('2026-10-01T10:00:00.000Z'));
  // More than MAX_FIRST_BLOCK_WAIT_MS before: taken to belong to something else.
  const stale = new UsageCollector();
  stale.sent(t(new Date(at('2026-10-01T10:00:00.000Z') - MAX_FIRST_BLOCK_WAIT_MS - 1).toISOString()));
  stale.add(reply('2026-10-01T10:00:00.000Z'), false);
  assert.equal(stale.summary().cache.lastRequest, at('2026-10-01T10:00:00.000Z'));
  // A record stamped after the first block (one written on the side while the reply streamed) is not the send.
  const after = new UsageCollector();
  after.sent(t('2026-10-01T10:00:05.000Z'));
  after.add(reply('2026-10-01T10:00:00.000Z'), false);
  assert.equal(after.summary().cache.lastRequest, at('2026-10-01T10:00:00.000Z'));
  // ...and does not hide the prompt logged before it.
  const behind = new UsageCollector();
  behind.sent(t('2026-10-01T09:59:00.000Z'));
  behind.sent({ type: 'file-history-delta', timestamp: '2026-10-01T10:00:05.000Z' });
  behind.sent({ type: 'last-prompt' }); // no timestamp: ignored
  behind.add(reply('2026-10-01T10:00:00.000Z'), false);
  assert.equal(behind.summary().cache.lastRequest, at('2026-10-01T09:59:00.000Z'));
  // A marker is used once: a second reply with nothing sent before it keeps its own first block.
  const once = new UsageCollector();
  once.sent(t('2026-10-01T09:59:00.000Z'));
  once.add(reply('2026-10-01T10:00:00.000Z'), false);
  once.add(asst('m2', usage(5, 0, 0, 2000, 10), { timestamp: '2026-10-01T10:01:00.000Z' }), false);
  assert.equal(once.summary().cache.lastRequest, at('2026-10-01T10:01:00.000Z'));
});

test('cache: a local command logged after the prompt times the request it sent', () => {
  const s = parseSession(
    jsonl(
      { type: 'user', message: { role: 'user', content: 'go' }, timestamp: '2026-10-01T09:50:00.000Z' },
      { type: 'system', subtype: 'local_command', content: '<command-name>/review</command-name>', level: 'info', isMeta: false, timestamp: '2026-10-01T09:58:00.000Z' },
      asst('m1', usage(5, 2000, 0, 0, 10), { timestamp: '2026-10-01T09:58:02.000Z' }),
    ),
    'f', 'p', 'id',
  ).usage;
  assert.equal(s.cache.lastRequest, at('2026-10-01T09:58:00.000Z'));
});

test('cache: a sidechain user record does not time the main thread', () => {
  const s = parseSession(
    jsonl(
      { type: 'user', message: { role: 'user', content: 'go' }, timestamp: '2026-10-01T09:58:00.000Z' },
      { type: 'user', isSidechain: true, message: { role: 'user', content: 'sub' }, timestamp: '2026-10-01T09:59:00.000Z' },
      { type: 'attachment', isSidechain: true, attachment: { type: 'total_tokens_reminder' }, timestamp: '2026-10-01T09:59:30.000Z' },
      asst('m1', usage(5, 2000, 0, 0, 10), { timestamp: '2026-10-01T10:00:00.000Z' }),
    ),
    'f', 'p', 'id',
  ).usage;
  assert.equal(s.cache.lastRequest, at('2026-10-01T09:58:00.000Z'));
});

test('no usage: synthetic messages and logs without usage', () => {
  const synthetic = asst('m1', usage(5, 0, 0, 0, 0));
  synthetic.message.model = '<synthetic>';
  assert.equal(parseSession(jsonl(synthetic), 'f', 'p', 'id').usage, undefined);
  assert.equal(new UsageCollector().summary(), undefined);
});

test('token and dollar formatting', () => {
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(1234), '1.2k');
  assert.equal(formatTokens(312_400), '312k');
  assert.equal(formatTokens(1_234_567), '1.23M');
  assert.equal(formatTokens(1_000_000), '1M');
  assert.equal(formatUsd(0.004), '<$0.01');
  assert.equal(formatUsd(12.345), '$12.35');
});
