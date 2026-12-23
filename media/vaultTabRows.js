// The agent vault's editor tab: which rows show, and what a click on a column's heading asks for. No DOM here: the page
// loads it before vaultTab.js (as `window.SessionsVaultTabRows`), and test/vaultTabRows.test.js requires it as a module.
// The order of the rows is the extension host's (src/vaultTabModel.ts); nothing here changes it.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsVaultTabRows = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  /**
   * The sort after a click on `column`'s heading: one way, then the other, then unsorted (null). Ascending comes first,
   * but for Updated (newest first), and for Status while the rows are grouped by it, where ascending is how the groups
   * already stand and the click would seem to do nothing.
   */
  function nextSort(sort, column, group) {
    const first = column === 'updated' || (column === 'status' && group === 'status') ? 'desc' : 'asc';
    if (!sort || sort.column !== column) return { column, dir: first };
    return sort.dir === first ? { column, dir: first === 'asc' ? 'desc' : 'asc' } : null;
  }

  /** The key a parent row's collapsed state is kept under, apart from the status groups'. */
  const parentToggle = (key) => `parent:${key}`;

  /**
   * The rows to draw, section by section, from the host's `sections` (each a list of `{ key, depth }`, children after
   * their parent and one deeper).
   *
   * - `rows`: key -> row. `passes(row)`: whether a row passes the filters.
   * - `collapsed`: a status, or `parentToggle(key)` -> true when collapsed, false when opened. Missing ones take the
   *   default: a closed status is collapsed, everything else is open.
   * - `showClosed`: whether done and disregarded items show where they have no group of their own to be collapsed in.
   *
   * A row that shows keeps every parent above it, as `context` when the parent would not show by itself; those are not
   * counted. Each row is `{ key, depth, context }`, with `expanded` when it has rows under it, and `inside`, how many of
   * those pass, when it is collapsed.
   *
   * Also returns `shown` (rows that pass, collapsed ones included), `total` (what `shown` would be with no filter) and
   * `closedMatches` (done and disregarded rows that pass the filters, 0 when they have groups of their own).
   */
  function visibleRows({ sections, rows, passes, collapsed, showClosed }) {
    const out = [];
    let shown = 0;
    let total = 0;
    let closedMatches = 0;
    for (const section of sections) {
      const entries = section.entries.filter((e) => rows.has(e.key));
      if (section.status) {
        const passing = entries.filter((e) => passes(rows.get(e.key)));
        shown += passing.length;
        total += entries.length;
        const open = !(section.status in collapsed ? collapsed[section.status] : section.closed);
        out.push({ ...section, entries: undefined, open, count: passing.length, rows: open ? passing.map((e) => ({ key: e.key, depth: 0, context: false })) : [] });
        continue;
      }
      // Each row's parent is the last row before it that is one less deep.
      const parents = [];
      const parentAt = entries.map((e, i) => {
        parents.length = e.depth;
        const p = e.depth ? parents[e.depth - 1] : undefined;
        parents[e.depth] = i;
        return p;
      });
      const pass = entries.map((e) => {
        const row = rows.get(e.key);
        const eligible = showClosed || !row.closed;
        const ok = passes(row);
        if (eligible) total++;
        if (row.closed && ok) closedMatches++;
        return eligible && ok;
      });
      // How many rows under each one pass, from the last row up, so a row's own count is whole before its parent's.
      const under = entries.map(() => 0);
      for (let i = entries.length - 1; i >= 0; i--) {
        if (parentAt[i] !== undefined) under[parentAt[i]] += under[i] + (pass[i] ? 1 : 0);
      }
      const hidden = [];
      const drawn = [];
      entries.forEach((e, i) => {
        if (pass[i]) shown++;
        const p = parentAt[i];
        const shut = !!collapsed[parentToggle(e.key)];
        hidden[i] = p !== undefined && (hidden[p] || !!collapsed[parentToggle(entries[p].key)]);
        if (hidden[i] || (!pass[i] && !under[i])) return;
        drawn.push({
          key: e.key,
          depth: e.depth,
          context: !pass[i],
          ...(under[i] ? { expanded: !shut } : {}),
          ...(under[i] && shut ? { inside: under[i] } : {}),
        });
      });
      out.push({ rows: drawn });
    }
    return { sections: out, shown, total, closedMatches };
  }

  return { nextSort, parentToggle, visibleRows };
});
