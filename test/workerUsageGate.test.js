// The usage warning before Start a Worker (src/workerUsageGate.ts, SA-460): the threshold rule and what it says.
const test = require('node:test');
const assert = require('node:assert/strict');
const { resetText, threshold, untilText, usageFresh, usageGate, usageWarning, usageWarnOff, WORKER_USAGE_MAX_AGE_MS, WORKER_USAGE_WARN_DEFAULTS } = require('../out/workerUsageGate');

const NOW = Date.UTC(2026, 8, 21, 10, 0, 0);
const HOUR = 3_600_000;
const T = { fiveHour: 85, weekly: 97 };

const limits = (five, week, extra = {}) => ({
  at: NOW - 60_000,
  windows: [
    ...(five === undefined ? [] : [{ id: 'five_hour', usedPct: five, resetsAt: NOW + HOUR + 12 * 60_000 }]),
    ...(week === undefined ? [] : [{ id: 'seven_day', usedPct: week, resetsAt: NOW + 3 * 24 * HOUR }]),
    ...(extra.windows ?? []),
  ],
  ...(extra.at === undefined ? {} : { at: extra.at }),
});

const ids = (hits) => hits.map((w) => w.id);

test('the defaults are the orchestrator thresholds, 85% of the 5-hour window and 97% of the weekly one', () => {
  assert.deepEqual({ ...WORKER_USAGE_WARN_DEFAULTS }, { fiveHour: 85, weekly: 97 });
});

test('under both thresholds: no warning', () => {
  assert.deepEqual(usageGate(limits(84, 96), NOW, T), []);
});

test('at a threshold warns, as does over it', () => {
  assert.deepEqual(ids(usageGate(limits(85, 10), NOW, T)), ['five_hour']);
  assert.deepEqual(ids(usageGate(limits(99.5, 10), NOW, T)), ['five_hour']);
  assert.deepEqual(ids(usageGate(limits(10, 97), NOW, T)), ['seven_day']);
  assert.deepEqual(ids(usageGate(limits(10, 100), NOW, T)), ['seven_day']);
});

test('both windows over: both are named, the 5-hour first', () => {
  assert.deepEqual(ids(usageGate(limits(90, 98), NOW, T)), ['five_hour', 'seven_day']);
});

test('a threshold of 0 turns that window off', () => {
  assert.deepEqual(ids(usageGate(limits(100, 100), NOW, { fiveHour: 0, weekly: 97 })), ['seven_day']);
  assert.deepEqual(ids(usageGate(limits(100, 100), NOW, { fiveHour: 85, weekly: 0 })), ['five_hour']);
  assert.equal(usageWarnOff({ fiveHour: 0, weekly: 0 }), true);
  assert.equal(usageWarnOff({ fiveHour: 0, weekly: 97 }), false);
});

test('a window whose reset has passed is not counted: its figure no longer holds', () => {
  const l = { at: NOW - 60_000, windows: [{ id: 'five_hour', usedPct: 99, resetsAt: NOW - 1 }, { id: 'seven_day', usedPct: 10, resetsAt: NOW + HOUR }] };
  assert.deepEqual(usageGate(l, NOW, T), []);
});

test('per-model weekly windows never warn, however high', () => {
  const l = limits(10, 10, { windows: [{ id: 'seven_day_opus', usedPct: 100 }, { id: 'model:Synthetic', usedPct: 100 }] });
  assert.deepEqual(usageGate(l, NOW, T), []);
});

test('no figures, or no 5-hour or weekly window: no warning', () => {
  assert.deepEqual(usageGate(undefined, NOW, T), []);
  assert.deepEqual(usageGate({ at: NOW, windows: [] }, NOW, T), []);
});

test('stored figures are fresh within five minutes, with no window reset since', () => {
  assert.equal(usageFresh(limits(10, 10), NOW), true);
  assert.equal(usageFresh(limits(10, 10, { at: NOW - WORKER_USAGE_MAX_AGE_MS - 1 }), NOW), false, 'too old');
  assert.equal(usageFresh(limits(10, 10, { at: NOW + 60_000 }), NOW), false, 'read in the future');
  assert.equal(usageFresh(undefined, NOW), false);
  assert.equal(usageFresh({ at: NOW, windows: [] }, NOW), false, 'no windows');
  assert.equal(usageFresh({ at: NOW, windows: [{ id: 'seven_day_opus', usedPct: 5 }] }, NOW), false, 'only a per-model window');
  assert.equal(usageFresh({ at: NOW - 60_000, windows: [{ id: 'five_hour', usedPct: 50, resetsAt: NOW - 1 }] }, NOW), false, 'reset since');
});

test('a setting value outside 0-100 or not a number falls back to the default', () => {
  assert.equal(threshold(70, 85), 70);
  assert.equal(threshold(0, 85), 0);
  assert.equal(threshold(100, 85), 100);
  assert.equal(threshold(-1, 85), 85);
  assert.equal(threshold(101, 85), 85);
  assert.equal(threshold('90', 85), 85);
  assert.equal(threshold(undefined, 97), 97);
  assert.equal(threshold(Number.NaN, 97), 97);
});

test('how long until a reset', () => {
  assert.equal(untilText(NOW + 5 * 60_000, NOW), 'in 5 min');
  assert.equal(untilText(NOW + 10_000, NOW), 'in 1 min');
  assert.equal(untilText(NOW + HOUR, NOW), 'in 1 h');
  assert.equal(untilText(NOW + HOUR + 12 * 60_000, NOW), 'in 1 h 12 min');
  assert.equal(untilText(NOW + 24 * HOUR, NOW), 'in 1 day');
  assert.equal(untilText(NOW + 3 * 24 * HOUR + 4 * HOUR, NOW), 'in 3 days 4 h');
});

test('a reset time: the clock today, with the day otherwise', () => {
  assert.equal(resetText(NOW + HOUR, NOW, 'UTC'), '11:00');
  assert.equal(resetText(NOW + 3 * 24 * HOUR, NOW, 'UTC'), 'Sep 24 10:00');
});

test('the warning names each figure, its reset and the thresholds', () => {
  const hits = usageGate(limits(88, 98), NOW, T);
  const { message, detail } = usageWarning('DEMO-2', hits, T, NOW, 'UTC');
  assert.equal(message, "Your plan's usage is high: 5-hour 88% (resets 11:12, in 1 h 12 min) and weekly 98% (resets Sep 24 10:00, in 3 days). Start a worker on DEMO-2 anyway?");
  assert.match(detail, /warns at 5-hour 85%, weekly 97%/);
  assert.match(detail, /workerUsageWarnFiveHour/);
});
