// What a tab keeps of its waiting question cards (SA-488), read back from its saved state: where each card stands, and
// what was picked and typed. Anything of the wrong shape is left out, so it can never keep the page from drawing. No DOM
// here: the page loads it before transcript.js (as `window.SessionsAskState`), and test/askState.test.js requires it.
// Also whose a note about a waiting card is (SA-551), as every transcript tab of a window shares one sessionStorage.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsAskState = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const isIndex = (n) => Number.isInteger(n) && n >= 0;
  const isRecord = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

  /**
   * `cards`: by request, the question shown (`at`, the first when it is no index) and the set of the ones skipped.
   * `inputs`: by input key (`<request>|<question>|<choice>`, or `…|text` for the Other box), its text, or whether it is
   * picked.
   */
  function readAskState(asks) {
    const cards = new Map();
    const inputs = new Map();
    if (!isRecord(asks)) return { cards, inputs };
    for (const [request, c] of isRecord(asks.cards) ? Object.entries(asks.cards) : []) {
      if (!isRecord(c)) continue;
      cards.set(request, { at: isIndex(c.at) ? c.at : 0, skipped: new Set(Array.isArray(c.skipped) ? c.skipped.filter(isIndex) : []) });
    }
    for (const pair of Array.isArray(asks.inputs) ? asks.inputs : []) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
      const [key, value] = pair;
      if (typeof value === (key.endsWith('|text') ? 'string' : 'boolean')) inputs.set(key, value);
    }
    return { cards, inputs };
  }

  /** How long what one page of a tab wrote down for the next is good for. The next one takes over at once. */
  const HANDOVER_MS = 10_000;

  /**
   * Whether a page of one of `sessions` left this note. Both are the names its tab's session goes by: its key, and the
   * one it had as a new session, before its log gave it that key.
   */
  const isOwnNote = (note, sessions) => isRecord(note) && Array.isArray(note.sessions) && note.sessions.some((s) => sessions.includes(s));

  /** The same for a note only the page loaded in the writer's place may use: written within HANDOVER_MS before `now`. */
  const isHandover = (note, sessions, now) => isOwnNote(note, sessions) && Number.isFinite(note.at) && note.at <= now && now - note.at <= HANDOVER_MS;

  /** The open Deny with note box a tab of `sessions` kept (SA-550): its request, and what was typed in it. */
  const readDenyNote = (note, sessions) =>
    isOwnNote(note, sessions) && typeof note.request === 'string' && typeof note.value === 'string' ? { request: note.request, value: note.value } : undefined;

  return { HANDOVER_MS, isHandover, isOwnNote, readAskState, readDenyNote };
});
