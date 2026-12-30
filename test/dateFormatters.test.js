// SA-756: the transcript's times come from kept Intl.DateTimeFormat objects. They must say what toLocaleString and
// toLocaleTimeString with the same options say, in this machine's locale and time zone.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { escapeHtml, formatDateTime } = require('../out/format');

/** out/transcriptPanel.js, loaded against a stand-in for the vscode module that it only needs at load time. */
function loadPanel() {
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  try {
    return require(path.join(__dirname, '..', 'out', 'transcriptPanel.js'));
  } finally {
    Module._load = originalLoad;
  }
}
const { time } = loadPanel();

const FULL = { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
const SHORT = { hour: 'numeric', minute: '2-digit' };
// Local times, so that midnight and noon are those of the machine the test runs on.
const DATES = [
  new Date(2026, 0, 1, 0, 0),
  new Date(2026, 0, 1, 12, 0),
  new Date(2026, 2, 8, 0, 0),
  new Date(2026, 2, 8, 2, 30),
  new Date(2026, 5, 15, 9, 5),
  new Date(2026, 10, 1, 1, 30),
  new Date(2026, 11, 31, 23, 59, 59, 999),
  new Date(1969, 6, 20, 12, 0),
  new Date(0),
];

/** Runs `body` with the calls that build a formatter each time made to fail. */
function withoutLocaleCalls(body) {
  const saved = { toLocaleString: Date.prototype.toLocaleString, toLocaleTimeString: Date.prototype.toLocaleTimeString };
  const fail = () => assert.fail('a formatter was built for one call');
  Object.assign(Date.prototype, { toLocaleString: fail, toLocaleTimeString: fail });
  try {
    return body();
  } finally {
    Object.assign(Date.prototype, saved);
  }
}

test('formatDateTime says what toLocaleString says, without calling it', () => {
  const expected = DATES.map((d) => d.toLocaleString(undefined, FULL));
  assert.deepEqual(withoutLocaleCalls(() => DATES.map((d) => formatDateTime(d.getTime()))), expected);
});

test('formatDateTime still answers for no time and for one that is not a date', () => {
  assert.equal(formatDateTime(undefined), 'unknown');
  for (const t of [NaN, Infinity, 9e15]) {
    assert.equal(formatDateTime(t), new Date(t).toLocaleString(undefined, FULL));
  }
});

test("a message's time says what the two locale calls say, without calling them", () => {
  const expected = DATES.map((d) => `<time title="${escapeHtml(d.toLocaleString(undefined, FULL))}">${escapeHtml(d.toLocaleTimeString(undefined, SHORT))}</time>`);
  assert.deepEqual(withoutLocaleCalls(() => DATES.map((d) => time(d.toISOString()))), expected);
  assert.equal(time(undefined), '');
  assert.equal(time('not a date'), '');
});
