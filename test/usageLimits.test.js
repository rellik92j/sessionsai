// The plan's usage limits (src/usageLimits.ts): rate_limit_event and get_usage replies, from the fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { limitsFromRateLimitEvent, limitsFromUsageReply, limitsView, mergeLimits, monthReset, normalizeLimits, usageRequestLine, windowLabel } = require('../out/usageLimits');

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

test("a plan's extra usage goes with the windows, starting again at 00:00 UTC on the 1st after it was read (SA-161, SA-185)", () => {
  const limits = limitsFromRateLimitEvent(lines[0], NOW);
  const readAt = Date.parse('2026-11-30T15:00:00Z');
  const extra = { used: 12.5, currency: 'USD', limit: 50, pct: 25, at: readAt };
  const v = limitsView(limits, NOW, extra);
  assert.deepEqual(v.windows.map((w) => w.id), ['five_hour', 'seven_day'], 'the windows as before');
  assert.equal(v.at, limits.at, "the windows' read time");
  assert.deepEqual(v.extra, { ...extra, resetsAt: Date.UTC(2026, 11, 1) });
  // Without it, the view is exactly as before.
  assert.deepEqual(limitsView(limits, NOW, undefined), limitsView(limits, NOW));
  assert.equal('extra' in limitsView(limits, NOW), false);
  // No windows known: the extra usage alone, with its own read time.
  const alone = limitsView(undefined, NOW, extra);
  assert.deepEqual([alone.windows, alone.at, alone.extra.used], [[], readAt, 12.5]);
});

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

test('a monthly figure resets at 00:00 UTC on the 1st, not local midnight, in UTC-7 and UTC+10 (SA-185)', () => {
  const JAN_1 = Date.UTC(2027, 0, 1);
  for (const [tz, local] of [
    ['America/Phoenix', [2026, 11, 31, 17]],
    ['Australia/Brisbane', [2027, 0, 1, 10]],
  ]) {
    inZone(tz, () => {
      // Read late on Dec 31 local time in UTC-7 (still December in UTC), and early on Jan 1 local in UTC+10 (still
      // December in UTC): either way the figure is December's.
      for (const at of [Date.parse('2026-12-31T22:00:00Z'), Date.parse('2026-12-31T15:00:00Z'), Date.parse('2026-12-01T00:00:00Z')]) {
        assert.equal(monthReset(at), JAN_1, `${tz}, read at ${new Date(at).toISOString()}`);
      }
      // Read a minute after the reset: January's, starting again on Feb 1.
      assert.equal(monthReset(JAN_1 + 60_000), Date.UTC(2027, 1, 1), tz);
      const d = new Date(JAN_1);
      assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()], local, `${tz}: the reset in local time`);
      // The view the page gets: the same instant, for a figure read in either zone's last local evening.
      const v = limitsView(undefined, JAN_1 - 3600_000, { used: 1, currency: 'USD', at: JAN_1 - 3600_000 });
      assert.equal(v.extra.resetsAt, JAN_1, tz);
    });
  }
});

test("a rate_limit_event's overageResetsAt is kept, and the extra usage resets then when it fits (SA-185)", () => {
  const JAN_1 = Date.UTC(2027, 0, 1);
  const withWindows = limitsFromRateLimitEvent(lines[8], NOW);
  assert.deepEqual(withWindows, { at: NOW, windows: [{ id: 'five_hour', usedPct: 42, resetsAt: 1795000000 * 1000, status: 'allowed' }], overageResetsAt: JAN_1 });
  // An event with only the overage (no window it knows): no windows, the reset alone.
  assert.deepEqual(limitsFromRateLimitEvent(lines[9], NOW), { at: NOW, windows: [], overageResetsAt: JAN_1 });
  // Not Unix seconds: skipped, and with nothing else in the event, no figures at all.
  assert.equal(limitsFromRateLimitEvent(lines[10], NOW), undefined);
  // Stored and read back; a later event without it keeps it while it is to come, and drops it once it has passed.
  assert.deepEqual(normalizeLimits(JSON.parse(JSON.stringify(withWindows))), withWindows);
  assert.deepEqual(normalizeLimits({ at: NOW, windows: [], overageResetsAt: JAN_1 }), { at: NOW, windows: [], overageResetsAt: JAN_1 });
  assert.equal(normalizeLimits({ at: NOW, windows: [], overageResetsAt: 'soon' }), undefined);
  const later = limitsFromRateLimitEvent(lines[0], NOW + 1000);
  assert.equal(mergeLimits(withWindows, later, NOW + 1000).overageResetsAt, JAN_1);
  assert.equal('overageResetsAt' in mergeLimits(withWindows, later, JAN_1 + 1), false, 'passed');
  // A windows-only figure merged with an overage-only event keeps the windows.
  const merged = mergeLimits(limitsFromUsageReply(lines[4].response.response, NOW), limitsFromRateLimitEvent(lines[9], NOW + 1000), NOW + 1000);
  assert.deepEqual([merged.windows.map((w) => w.id), merged.overageResetsAt], [['five_hour', 'seven_day'], JAN_1]);
  // An overage reset alone is no window to show.
  assert.equal(limitsView({ at: NOW, windows: [], overageResetsAt: JAN_1 }, NOW), undefined);
  // The extra usage takes the reported reset when it falls after the read and ends the cycle the read falls in.
  const extra = { used: 12.5, currency: 'USD', at: NOW };
  const reported = Date.parse('2026-12-01T08:00:00Z');
  assert.equal(limitsView({ ...withWindows, overageResetsAt: reported }, NOW, extra).extra.resetsAt, reported);
  assert.equal(monthReset(NOW, reported), reported);
  for (const unfit of [NOW - 1, NOW, NOW + 32 * 86_400_000, NaN, undefined]) {
    assert.equal(monthReset(NOW, unfit), Date.UTC(2026, 11, 1), String(unfit));
  }
});

test("a reported reset is taken only for the month the figure was read in, not the next one (SA-185)", () => {
  // Read on Oct 31; the reset reported later is November's end (Dec 1). October's figure ends on Nov 1, so on Nov 15 it
  // shows as reset, not as November's.
  const oct31 = Date.parse('2026-10-31T12:00:00Z');
  const dec1 = Date.UTC(2026, 11, 1);
  assert.equal(monthReset(oct31, dec1), Date.UTC(2026, 10, 1));
  const v = limitsView({ at: oct31, windows: [], overageResetsAt: dec1 }, Date.parse('2026-11-15T12:00:00Z'), { used: 40, currency: 'USD', limit: 50, at: oct31 });
  assert.equal(v.extra.resetsAt, Date.UTC(2026, 10, 1));
  // Read on Jan 29, before a short February: March 1 ends February's cycle, not January's.
  const jan29 = Date.parse('2027-01-29T12:00:00Z');
  assert.equal(monthReset(jan29, Date.UTC(2027, 2, 1)), Date.UTC(2027, 1, 1));
  // A read inside the cycle the reported reset ends still takes it, including one not on the 1st, and one read right at
  // the cycle's start.
  assert.equal(monthReset(Date.parse('2027-02-01T00:00:00Z'), Date.UTC(2027, 2, 1)), Date.UTC(2027, 2, 1));
  assert.equal(monthReset(Date.parse('2027-02-20T00:00:00Z'), Date.UTC(2027, 2, 15, 8)), Date.UTC(2027, 2, 15, 8));
  assert.equal(monthReset(Date.parse('2027-02-15T07:59:59Z'), Date.UTC(2027, 2, 15, 8)), Date.UTC(2027, 2, 1), 'before that cycle began');
  // A reset on the 31st: the cycle began on the last day of the shorter month before it, not past its end.
  assert.equal(monthReset(Date.parse('2027-03-01T00:00:00Z'), Date.UTC(2027, 2, 31)), Date.UTC(2027, 2, 31));
  assert.equal(monthReset(Date.parse('2027-02-27T00:00:00Z'), Date.UTC(2027, 2, 31)), Date.UTC(2027, 2, 1));
});
