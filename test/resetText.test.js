// How the Plan usage line says when a figure resets (media/resetText.js, SA-185): the monthly spend and extra usage
// with the local day and time, as Claude Desktop shows them; the 5-hour and weekly windows as before.
const test = require('node:test');
const assert = require('node:assert/strict');
const { monthResetText, monthResetWhen, resetText } = require('../media/resetText.js');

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

/** Some ICU builds put a narrow no-break space before AM/PM: read as a plain space. */
const plain = (s) => s.replace(/[  ]/g, ' ');
const JAN_1 = Date.UTC(2027, 0, 1);

test('the monthly reset reads in local time with the day: 5 PM on Dec 31 in UTC-7, 10 AM on Jan 1 in UTC+10', () => {
  inZone('America/Phoenix', () => {
    assert.equal(plain(monthResetText(JAN_1, 'en-US')), 'resets Dec 31, 5:00 PM');
    assert.equal(plain(monthResetWhen(JAN_1, 'en-US')), 'Dec 31, 5:00 PM');
  });
  inZone('Australia/Brisbane', () => {
    assert.equal(plain(monthResetText(JAN_1, 'en-US')), 'resets Jan 1, 10:00 AM');
  });
  // In UTC itself it is midnight, still said in full.
  inZone('UTC', () => assert.equal(plain(monthResetText(JAN_1, 'en-US')), 'resets Jan 1, 12:00 AM'));
});

test("a window's reset keeps its wording: the time today, the weekday and time this week, the date after", () => {
  inZone('America/Phoenix', () => {
    const now = Date.parse('2026-12-31T16:00:00Z'); // 9 AM on Dec 31 local
    assert.equal(plain(resetText(JAN_1, now, 'en-US')), 'resets 5:00 PM', 'later today');
    assert.equal(plain(resetText(JAN_1 + 86_400_000, now, 'en-US')), 'resets Fri 5:00 PM', 'within the week');
    assert.equal(plain(resetText(JAN_1 + 10 * 86_400_000, now, 'en-US')), 'resets Jan 10', 'further off');
  });
});
