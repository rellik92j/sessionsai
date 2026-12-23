// The agent vault's editor tab: the filters only it has, which rows and cards show, what a click on a column's heading asks for, where the arrow
// keys go among the cards, which columns take a dragged one, and where the keyboard goes after an edit. No DOM here: the
// page loads it before vaultTab.js (as `window.SessionsVaultTabRows`), and test/vaultTabRows.test.js requires it as a module.
// The order of the rows is the extension host's (src/vaultTabModel.ts); nothing here changes it.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsVaultTabRows = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // ---------- the filters by type, reporter and later start, and what is overdue (SA-521) ----------

  /** The day it is here, as the vault writes days (YYYY-MM-DD), so the two compare as text. */
  function today(d = new Date()) {
    const two = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  }

  /** Whether an item starts after `day`. As in the desktop app, only one still to do: any other has begun, or is over. */
  const isLater = (row, day) => row.status === 'todo' && !!row.startDate && row.startDate > day;

  /** Whether an open item was due before `day`. One due that day is not overdue yet. */
  const isOverdue = (row, day) => !row.closed && !!row.dueDate && row.dueDate < day;

  /** A reporter's name as the filter compares it: names that differ only in case are one. */
  const foldName = (name) => String(name || '').trim().toLowerCase();

  /** Whether a row passes: `types` to show (null for all), `reporter` (a folded name, or null for any) and `hideLater`. */
  const passesFilters = (row, { types, reporter, hideLater, day }) =>
    (!types || types.includes(row.type)) && (!reporter || foldName(row.reporter) === reporter) && !(hideLater && isLater(row, day));

  /** The chosen reporter while one of `names` is still that person, otherwise null. */
  const keepReporter = (reporter, names) => (reporter && names.some((n) => foldName(n) === reporter) ? reporter : null);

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

  /** The key a card column's collapsed state is kept under, apart from the list's status groups. */
  const columnToggle = (status) => `column:${status}`;

  /**
   * How a column takes a dragged card (SA-518): 'drop', 'own' for the column it is in, or 'none'. `moves` is each status's
   * moves in the vault's workflow, and `lane` the column's project, undefined where the column is every project's.
   */
  function dropOn({ moves, card, status, lane }) {
    if (lane !== undefined && lane !== card.project) return 'none';
    if (status === card.status) return 'own';
    return moves[card.status]?.includes(status) ? 'drop' : 'none';
  }

  /**
   * A lane's `cells` with each card being saved in the column it was dropped on, at its place in `order`, so it stays
   * there once saved. One on its way into a collapsed column stays where it is, since it would be gone before it is saved.
   */
  function withSaving(cells, columns, order, saving) {
    const goes = new Map();
    for (const [key, status] of saving) {
      const to = columns.findIndex((c) => c.open && c.status === status);
      if (to >= 0 && cells.some((keys) => keys.includes(key))) goes.set(key, to);
    }
    if (!goes.size) return cells;
    const place = new Map(order.map((key, i) => [key, i]));
    return cells.map((keys, i) => {
      const stay = keys.filter((k) => !goes.has(k));
      const come = [...goes.keys()].filter((k) => goes.get(k) === i);
      return come.length ? [...stay, ...come].sort((a, b) => place.get(a) - place.get(b)) : stay;
    });
  }

  /**
   * The cards to draw, from the host's `board` (`{ columns, together, byProject, order }`, each lane's cells being keys).
   *
   * - `lanes`: one lane per project, rather than one that holds them all.
   * - `rows`, `passes`, `collapsed`: as `visibleRows` takes them, a column's state under `columnToggle(status)`. A closed
   *   status's column starts collapsed.
   * - `filtering`: whether a filter is on. A lane with no card that passes is then left out.
   * - `saving`: the cards dropped on another column and not saved yet, as key -> that column's status.
   *
   * Returns `columns` (each with `open` and `count`, the cards that pass in every lane), `lanes` (each `{ project, count,
   * cells: [{ count, keys }] }`, with no keys in a collapsed column), and `shown` and `total` as `visibleRows` has them.
   */
  function visibleBoard({ board, lanes, rows, passes, collapsed, filtering, saving = new Map() }) {
    const columns = board.columns.map((c) => {
      const toggle = columnToggle(c.status);
      return { ...c, open: !(toggle in collapsed ? collapsed[toggle] : c.closed), count: 0 };
    });
    let total = 0;
    const drawn = (lanes ? board.byProject : board.together).map((lane) => {
      const cells = withSaving(lane.cells, columns, board.order, saving).map((keys, i) => {
        const known = keys.filter((k) => rows.has(k));
        const passing = known.filter((k) => passes(rows.get(k)));
        total += known.length;
        columns[i].count += passing.length;
        return { count: passing.length, keys: columns[i].open ? passing : [] };
      });
      return { project: lane.project, count: cells.reduce((n, c) => n + c.count, 0), cells };
    });
    return { columns, lanes: drawn.filter((l) => l.count || !filtering), shown: columns.reduce((n, c) => n + c.count, 0), total };
  }

  /**
   * Where a key goes among the cards of `board` (from `visibleBoard`). `at` is where the keyboard is: `{ key }` on a card,
   * or `{ status }` on a column's heading. Up and Down go through a column, lane after lane, below its heading, and Page
   * Up and Page Down go `page` cards. Left and Right go to the column beside, to the card as far down in the same lane,
   * or to the heading when that column shows no card there: a collapsed column can then be opened.
   *
   * Returns the place to go to, `{ filter: true }` for Up from a heading, or undefined for nowhere.
   */
  function nextOnBoard(board, at, key, page) {
    const { columns, lanes } = board;
    let col = columns.findIndex((c) => c.status === at.status);
    let lane = -1;
    let place = -1;
    if (at.key) {
      lane = lanes.findIndex((l) => l.cells.some((c) => c.keys.includes(at.key)));
      if (lane < 0) return undefined;
      col = lanes[lane].cells.findIndex((c) => c.keys.includes(at.key));
      place = lanes[lane].cells[col].keys.indexOf(at.key);
    }
    if (col < 0) return undefined;
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const to = col + (key === 'ArrowLeft' ? -1 : 1);
      if (!columns[to]) return undefined;
      const beside = at.key ? lanes[lane].cells[to].keys : [];
      return beside.length ? { key: beside[Math.min(place, beside.length - 1)] } : { status: columns[to].status };
    }
    const all = lanes.flatMap((l) => l.cells[col].keys);
    const i = at.key ? all.indexOf(at.key) : -1;
    if (key === 'ArrowUp' && i < 1) return i < 0 ? { filter: true } : { status: columns[col].status };
    const to = { ArrowUp: i - 1, ArrowDown: i + 1, Home: 0, End: all.length - 1, PageUp: Math.max(i - page, 0), PageDown: Math.min(i + page, all.length - 1) }[key];
    return all[to] === undefined ? undefined : { key: all[to] };
  }

  /**
   * Where the keyboard goes when the item it was on is no longer drawn after an edit: of `keys`, its group's or column's
   * as they were, the next one still in `drawn`, else the one before. Undefined when none is left there.
   */
  function besideEdited(keys, key, drawn) {
    const i = keys.indexOf(key);
    return keys.slice(i + 1).find((k) => drawn.has(k)) ?? keys.slice(0, Math.max(i, 0)).findLast((k) => drawn.has(k));
  }

  /**
   * Whether a key press is Shift+F10 on a Mac, where neither the system nor the browser opens the right-click menu for
   * it. Elsewhere they do, for the Menu key too, and the page leaves both to them.
   */
  const opensMenuOnMac = (e, platform) => /^mac/i.test(platform) && e.key === 'F10' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;

  /** Where the menu then opens: at the left of the row, just under it, or at the edge of the list when that is out of view. */
  const menuPoint = (row, list) => ({
    clientX: Math.round(Math.min(Math.max(row.left, list.left), list.right)),
    clientY: Math.round(Math.min(Math.max(row.bottom, list.top), list.bottom)),
  });

  return { today, isLater, isOverdue, foldName, passesFilters, keepReporter, nextSort, parentToggle, columnToggle, visibleRows, dropOn, visibleBoard, nextOnBoard, besideEdited, opensMenuOnMac, menuPoint };
});
