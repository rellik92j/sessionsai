// When a figure on the Plan usage line resets, as the line says it: the 5-hour and weekly windows, and the monthly
// spend and extra usage (SA-185). No DOM here: the page loads it before transcript.js (as `window.SessionsResetText`),
// and test/resetText.test.js requires it as a module. `locale` is for the tests; the page passes none and gets the
// user's own.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsResetText = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const time = (d, locale) => d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });

  /** A window's reset: "resets 3:20 PM" today, "resets Mon 6:00 PM" within the week, "resets Dec 4" after that. */
  function resetText(at, now = Date.now(), locale = undefined) {
    const d = new Date(at);
    const today = new Date(now);
    if (d.toDateString() === today.toDateString()) return `resets ${time(d, locale)}`;
    if (at - now < 6 * 86_400_000) return `resets ${d.toLocaleDateString(locale, { weekday: 'short' })} ${time(d, locale)}`;
    return `resets ${d.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}`;
  }

  /**
   * When a monthly figure starts again, in local time with the day and the time, as Claude Desktop shows it: "Dec 31,
   * 5:00 PM" in UTC-7 for a reset at 00:00 UTC on Jan 1. Always both, since that moment is seldom local midnight.
   */
  function monthResetWhen(at, locale = undefined) {
    const d = new Date(at);
    return `${d.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}, ${time(d, locale)}`;
  }

  /** "resets Dec 31, 5:00 PM": the monthly spend and extra usage rows. */
  function monthResetText(at, locale = undefined) {
    return `resets ${monthResetWhen(at, locale)}`;
  }

  return { resetText, monthResetWhen, monthResetText };
});
