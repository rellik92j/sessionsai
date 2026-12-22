// What a tab keeps of its waiting question cards (SA-488), read back from its saved state: where each card stands, and
// what was picked and typed. Anything of the wrong shape is left out, so it can never keep the page from drawing. No DOM
// here: the page loads it before transcript.js (as `window.SessionsAskState`), and test/askState.test.js requires it.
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

  return { readAskState };
});
