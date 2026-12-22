// The Agent Vault view's filters. No DOM here: the page loads it before vault.js (as `window.SessionsVaultFilter`),
// and test/vaultFilter.test.js requires it as a module.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsVaultFilter = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  /** The filter text as lower-case words; no operators. */
  function words(query) {
    return String(query || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
  }

  /**
   * Whether a row passes: its project is one of `projects` (null for every project), and each word is in its key,
   * summary, assignee, labels or category, case-insensitive.
   */
  function matches(row, ws, projects) {
    if (projects && !projects.includes(row.project)) return false;
    if (!ws.length) return true;
    // NUL between fields so a word can't match across two of them.
    const text = [row.key, row.summary, row.assignee, ...(row.labels || []), row.category]
      .filter(Boolean)
      .join('\0')
      .toLowerCase();
    return ws.every((w) => text.includes(w));
  }

  /**
   * The project chips work as the sessions list's source chips do: with every project shown, clicking one shows just
   * that one; clicking another adds it; clicking a chosen one removes it, and removing the last one (or choosing them
   * all) goes back to every project. `chosen` is the projects shown now, or null for all; `all` every project's key.
   * Returns the projects to show, or null for all of them.
   */
  function nextProjects(chosen, all, key) {
    if (!chosen) return [key];
    const next = chosen.includes(key) ? chosen.filter((x) => x !== key) : [...chosen, key];
    return next.length === 0 || all.every((k) => next.includes(k)) ? null : next;
  }

  /** The chosen projects that still exist; null when none do. */
  function keepProjects(chosen, all) {
    if (!chosen) return null;
    const kept = chosen.filter((k) => all.includes(k));
    return kept.length && kept.length < all.length ? kept : null;
  }

  return { words, matches, nextProjects, keepProjects };
});
