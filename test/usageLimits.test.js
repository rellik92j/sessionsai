// The plan's usage limits (src/usageLimits.ts): rate_limit_event and get_usage replies, from the fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { billingFromUsageReply, limitsFromRateLimitEvent, limitsFromUsageReply, limitsView, mergeLimits, normalizeBilling, normalizeLimits, usageRequestLine, windowLabel } = require('../out/usageLimits');

const lines = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'rate-limits.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const NOW = Date.parse('2026-11-28T12:00:00Z');

test('a rate_limit_event gives each window: used % from the fraction, reset from Unix seconds, status', () => {
  const l = limitsFromRateLimitEvent(lines[0], NOW);
  assert.equal(l.at, NOW);
  assert.deepEqual(l.windows, [
    { id: 'five_hour', usedPct: 42, resetsAt: 1795000000 * 1000, status: 'allowed' },
    { id: 'seven_day', usedPct: 7, resetsAt: 1795400000 * 1000, status: 'allowed' },
  ]);
});

test('an event with no unifiedWindows gives the one window its top level names', () => {
  const l = limitsFromRateLimitEvent(lines[1], NOW);
  assert.deepEqual(l.windows, [{ id: 'five_hour', usedPct: 86, resetsAt: 1795000000 * 1000, status: 'allowed_warning' }]);
});

test('unknown windows, non-number figures, null windows and unknown fields are skipped, not a crash', () => {
  const l = limitsFromRateLimitEvent(lines[2], NOW);
  assert.deepEqual(
    l.windows.map((w) => w.id),
    ['seven_day_sonnet'],
    'five_hour has no number, tangelo is a code name, seven_day is null',
  );
  assert.equal(l.windows[0].usedPct, 50);
  assert.equal(limitsFromRateLimitEvent(lines[3], NOW), undefined, 'an event with no rate_limit_info');
  for (const junk of [null, 1, 'x', {}, { rate_limit_info: [] }, { rate_limit_info: { unifiedWindows: { five_hour: { utilization: NaN } } } }]) {
    assert.equal(limitsFromRateLimitEvent(junk, NOW), undefined, JSON.stringify(junk));
  }
});

test('a get_usage reply gives the same windows: used % as sent, reset from the ISO date; code-named and null keys skipped', () => {
  const l = limitsFromUsageReply(lines[4].response.response, NOW);
  assert.deepEqual(l, {
    at: NOW,
    windows: [
      { id: 'five_hour', usedPct: 61, resetsAt: Date.parse('2027-01-01T00:00:00Z') },
      { id: 'seven_day', usedPct: 9, resetsAt: Date.parse('2027-01-07T00:00:00Z') },
    ],
  });
  assert.equal(limitsFromUsageReply(lines[5].response.response, NOW), undefined, 'rate_limits_available: false');
  assert.equal(limitsFromUsageReply(undefined, NOW), undefined);
  assert.equal(limitsFromUsageReply({ rate_limits: { five_hour: { utilization: 250 } } }, NOW).windows[0].usedPct, 100, 'clamped to 100');
});

test('a get_usage reply tells an API-billed login from a plan (SA-160)', () => {
  assert.equal(billingFromUsageReply(lines[4].response.response), 'plan', 'figures');
  // An API key or a Console login: plan limits do not apply and there is no subscription.
  assert.equal(billingFromUsageReply(lines[5].response.response), 'api');
  assert.equal(billingFromUsageReply({ rate_limits_available: false }), 'api', 'subscription_type absent');
  // A subscription that has no figures to give (missing profile scope) is not API-billed.
  assert.equal(billingFromUsageReply(lines[7].response.response), undefined);
  assert.equal(billingFromUsageReply({ rate_limits_available: true, rate_limits: null, subscription_type: 'max' }), 'plan', 'limits apply, none read yet');
  for (const junk of [undefined, null, 'x', [], {}, { rate_limits_available: 'no' }]) {
    assert.equal(billingFromUsageReply(junk), undefined, JSON.stringify(junk));
  }
});

test('stored billing is read back only when usable', () => {
  assert.deepEqual(normalizeBilling({ billing: 'api', at: NOW }), { billing: 'api', at: NOW });
  assert.deepEqual(normalizeBilling({ billing: 'plan', at: NOW, extra: 1 }), { billing: 'plan', at: NOW });
  for (const junk of [undefined, null, {}, { billing: 'api' }, { billing: 'free', at: NOW }, { billing: 'api', at: 'now' }]) {
    assert.equal(normalizeBilling(junk), undefined, JSON.stringify(junk));
  }
});

test('the request line asks for usage without the scan of local transcripts', () => {
  assert.deepEqual(JSON.parse(usageRequestLine('usage-7')), { type: 'control_request', request_id: 'usage-7', request: { subtype: 'get_usage', skip_behaviors: true } });
});

test('merging: the newer figures win, windows the newer ones leave out are kept until their reset passes', () => {
  const full = limitsFromUsageReply(lines[4].response.response, NOW);
  const event = limitsFromRateLimitEvent(lines[2], NOW + 1000);
  const merged = mergeLimits(full, event, NOW + 1000);
  assert.equal(merged.at, NOW + 1000);
  assert.deepEqual(
    merged.windows.map((w) => [w.id, w.usedPct]),
    [['five_hour', 61], ['seven_day', 9], ['seven_day_sonnet', 50]],
    'shown in order: 5-hour, weekly, then the rest',
  );
  // An older read never replaces a newer one.
  assert.equal(mergeLimits(merged, full, NOW + 2000), merged);
  // After the 5-hour reset, the kept 5-hour figure no longer holds.
  const later = Date.parse('2027-01-01T01:00:00Z');
  const after = mergeLimits(full, { at: later, windows: [{ id: 'seven_day_sonnet', usedPct: 1 }] }, later);
  assert.deepEqual(after.windows.map((w) => w.id), ['seven_day', 'seven_day_sonnet']);
});

test('stored figures are read back field by field; anything unusable is dropped', () => {
  const good = limitsFromRateLimitEvent(lines[0], NOW);
  assert.deepEqual(normalizeLimits(JSON.parse(JSON.stringify(good))), good);
  assert.equal(normalizeLimits(undefined), undefined);
  assert.equal(normalizeLimits({ at: 'yesterday', windows: [] }), undefined);
  assert.equal(normalizeLimits({ at: NOW, windows: [{ id: 'tangelo', usedPct: 3 }, { id: 'five_hour' }] }), undefined);
  assert.deepEqual(normalizeLimits({ at: NOW, windows: [{ id: 'five_hour', usedPct: 3, resetsAt: 'soon' }, 7] }), { at: NOW, windows: [{ id: 'five_hour', usedPct: 3, resetsAt: undefined, status: undefined }] });
});

test('the page gets each window with its label', () => {
  assert.equal(windowLabel('five_hour'), '5-hour');
  assert.equal(windowLabel('seven_day'), 'Weekly');
  assert.equal(windowLabel('seven_day_opus'), 'Weekly Opus');
  const v = limitsView(limitsFromRateLimitEvent(lines[0], NOW));
  assert.deepEqual(v.windows.map((w) => w.label), ['5-hour', 'Weekly']);
  assert.equal(limitsView(undefined), undefined);
});

test('a window whose reset has passed is marked reset, even read back with no new figures', () => {
  // Stored before the 5-hour reset (1795000000 s), read back after it: the weekly one still holds.
  const stored = normalizeLimits(JSON.parse(JSON.stringify(limitsFromRateLimitEvent(lines[0], 1795000000 * 1000 - 3 * 3600_000))));
  const before = limitsView(stored, 1795000000 * 1000 - 1);
  assert.deepEqual(before.windows.map((w) => [w.id, w.reset]), [['five_hour', false], ['seven_day', false]]);
  // At the reset time itself it counts as reset, and the weekly window is untouched.
  const at = limitsView(stored, 1795000000 * 1000);
  assert.deepEqual(at.windows.map((w) => [w.id, w.reset, w.usedPct]), [['five_hour', true, 42], ['seven_day', false, 7]]);
  assert.equal(at.at, stored.at, 'the read time is the one stored, not the time of the view');
  // A window with no reset time is never marked reset.
  assert.equal(limitsView({ at: 0, windows: [{ id: 'five_hour', usedPct: 5 }] }, Date.parse('2030-01-01')).windows[0].reset, false);
});
