// The agent vault's editor tab (SA-496): every item of the vault in one list with sortable columns. The extension host
// (src/vaultTab.ts) posts the rows and their order for a grouping and a sort; a click on a heading asks it for another
// order. Filtering, and what is collapsed or hidden, happen here, on the rows it has (vaultTabRows.js).
//
// The same items show as cards in status columns too (SA-497), which the toolbar's switch changes to. The host sends the
// cards' order with the rows, so nothing is asked for then. Both are drawn in #list, one at a time. A change on disk
// never scrolls the cards; what the user does themselves (`renderForUser`) brings the card or heading they were on back.
//
// A right-click on a row or card, and Shift+F10 or the Menu key, open VS Code's own menu (SA-498, vaultRowMenu.js), which
// package.json contributes. `data-vscode-context` on the row says which item, and on #list which vault. The host makes the
// edit, and its message then says which item was edited (`edited`).
//
// A card is dragged to another status column too (SA-518, vaultTabDrag.js). It is drawn there at once, marked "Saving…",
// until the host says the write is over. What the host sends during a drag waits until the drag ends, so what is under
// the pointer never changes.
//
// Dropped in its own column, a card is ranked there (SA-527), and Alt+Up and Alt+Down do the same from the keyboard. Those
// presses are saved as one, when Alt is let go or they have stopped for a moment (`cardMoves`).
//
// The filters by type, reporter and later start (SA-521) are this page's too. The host says which types and reporters the
// vault has. What is overdue or starts later goes by this page's own day, so a new day draws the rows again.
(function () {
  const vscode = acquireVsCodeApi();
  const F = window.SessionsVaultFilter;
  const R = window.SessionsVaultTabRows;
  const P = window.SessionsVaultPage;
  const D = window.SessionsVaultTabDrag;
  const M = window.SessionsVaultRowMenu;
  const { cap, esc } = P;
  const saved = vscode.getState() || {};
  /** A status, a parent's `R.parentToggle(key)` or `R.NO_PARENT` -> true when collapsed, false when opened. */
  const collapsed = saved.collapsed || {};
  let query = saved.query || '';
  /** The projects shown, or null for every project. */
  let projects = Array.isArray(saved.projects) ? saved.projects : null;
  /** The types shown, or null for every type; the reporter shown, as `R.foldName` has it, or null for any. */
  let types = Array.isArray(saved.types) ? saved.types : null;
  let reporter = typeof saved.reporter === 'string' ? saved.reporter : null;
  /** Whether items to do that start after today are left out. */
  let hideLater = !!saved.hideLater;
  /** The day the rows were last drawn for. */
  let drawnDay = '';
  /** Whether done and disregarded items show where they have no group of their own. */
  let showClosed = !!saved.showClosed;
  /** What shows: 'list', or 'cards' in status columns. */
  let layout = saved.layout === 'cards' ? 'cards' : 'list';
  /** Whether the cards have a lane for each project. */
  let lanes = !!saved.lanes;
  /** Where each layout is scrolled to: `{ top, left }`. */
  const scrolls = { list: { top: 0, left: 0 }, cards: { top: 0, left: 0 }, ...saved.scrolls };
  /** The grouping and sort asked for last: `{ group, sort }`, or null for the host's default. */
  let view = saved.view || null;
  /** The row, card or heading that is the list's one Tab stop, as keepPlace's mark with no offset, and whether it has the focus. */
  let current = saved.current || null;
  let focused = !!saved.focused;
  let state = null;
  /** The vault the rows on the page are of: `state` can be another's while its order is on the way. */
  let drawnRoot;
  /** key -> row, of `state`'s model. */
  let rows = new Map();
  /** The cards as last drawn (`R.visibleBoard`), which the arrow keys go by. */
  let board = null;
  /** The rows the cards were last drawn from. `rows` is newer while an order asked for is on its way (`receive`). */
  let boardRows = rows;
  /** The cards moved and not saved yet, and what the host sent during a drag. */
  const moves = D.cardMoves({ dragging: () => drag.active(), receive, rank: saveRank });
  /** How many orders this page has asked for. The host's messages say how many it had seen, so an older one is not drawn. */
  let asked = 0;

  const COLUMNS = [
    { key: 'key', label: 'Key' },
    { key: 'type', label: 'Type', icon: 'symbol-misc' },
    { key: 'summary', label: 'Summary' },
    { key: 'status', label: 'Status', icon: 'circle-large-outline' },
    { key: 'priority', label: 'Priority', icon: 'arrow-up' },
    { key: 'due', label: 'Due', words: 'due date' },
    { key: 'assignee', label: 'Assignee' },
    { key: 'category', label: 'Category' },
    { key: 'updated', label: 'Updated' },
  ];
  const GROUPS = [
    { key: 'none', label: 'None', tip: 'One list of every item' },
    { key: 'status', label: 'Status', tip: 'Group the items by status' },
    { key: 'parent', label: 'Parent', tip: 'Show each item under its parent' },
  ];
  const STATUS_ICONS = { todo: 'circle-large-outline', in_progress: 'play-circle', in_review: 'eye', blocked: 'debug-pause', done: 'pass', disregard: 'circle-slash' };
  /** The sidebar leaves medium without an icon; here a narrow tab shows the icon alone, so it needs one. */
  const PRIORITY_ICONS = { ...P.PRIORITY_ICONS, medium: 'dash' };
  /** The deepest indent the stylesheet has (.d1 to .d6). */
  const MAX_INDENT = 6;
  const LAYOUTS = [
    { key: 'list', label: 'List', icon: 'list-flat', tip: 'Show the items as a list' },
    { key: 'cards', label: 'Cards', icon: 'project', tip: 'Show the items as cards, in a column for each status' },
  ];
  /** A card names this many of its labels; the rest are a number, whose tooltip lists them. */
  const MAX_LABELS = 2;
  /** A row of the list or a card, and a heading that opens and closes what is under it. */
  const ROW = ':is(.item, .card)[data-key]';
  const HEADING = ':is(.group-header, .col-head)';
  /** What heads a box of the list and stays in view over its rows: a group's heading, or a parent's own row. */
  const BOX_HEAD = ':is(.group-header, .band)';
  /** The space between two boxes of the list, with their edges, as the stylesheet has it. */
  const BOX_GAP = 12;
  /** What VS Code's right-click menu is told of a row or card. */
  const menuContext = (key) => `data-vscode-context="${esc(M.rowContext(key))}"`;

  const app = document.getElementById('app');
  app.innerHTML = `
    <header class="toolbar" id="toolbar">
      <div class="bar">
        <div class="views" role="group" aria-label="Show as">
          ${LAYOUTS.map((l) => `<button class="chip" data-layout="${l.key}" aria-pressed="false" title="${esc(l.tip)}"><i class="codicon codicon-${l.icon}" aria-hidden="true"></i>${l.label}</button>`).join('')}
        </div>
        <label class="search">
          <i class="codicon codicon-search"></i>
          <input id="q" type="text" placeholder="Filter items" spellcheck="false" aria-label="Filter items by key, summary, assignee, label or category" />
          <button class="icon-btn clear" id="clear" title="Clear (Esc)" aria-label="Clear filter"><i class="codicon codicon-close"></i></button>
        </label>
        <div class="group-by" id="groupBy" role="group" aria-label="Group by">
          <span class="group-by-label" aria-hidden="true">Group by</span>
          ${GROUPS.map((g) => `<button class="chip" data-group-by="${g.key}" aria-pressed="false" title="${esc(g.tip)}">${g.label}</button>`).join('')}
        </div>
        <button class="chip" id="closed" aria-pressed="false" hidden></button>
        <button class="chip" id="lanes" aria-pressed="false" title="Show the cards of each project in a lane of their own" hidden>Lane per project</button>
      </div>
      <div class="bar filters">
        <div class="projects" id="projects" role="group" aria-label="Show items from" hidden></div>
        <div class="projects" id="types" role="group" aria-label="Filter by type" hidden></div>
        <select class="reporter" id="reporter" aria-label="Filter by reporter" title="Show items one person or agent asked for" hidden></select>
        <button class="chip" id="later" aria-pressed="false" title="Hide items to do whose start date is after today">Hide later</button>
      </div>
      <div class="bar found">
        <div class="summary" id="summary"></div>
        <button class="link" id="clearFilters" data-action="clearFilters" title="Show every item again: clears the text, projects, types, reporter and Hide later" hidden>Clear Filters</button>
      </div>
      <div class="note" id="note" hidden></div>
      <div id="errors"></div>
    </header>
    <main id="list" class="list" aria-label="Agent vault list"></main>
    <div class="sr-only" id="say" role="status" aria-live="polite"></div>`;

  const $ = (id) => document.getElementById(id);
  const $q = $('q');
  const $list = $('list');
  const $toolbar = $('toolbar');
  const $projects = $('projects');
  const $types = $('types');
  const $reporter = $('reporter');
  const $later = $('later');
  const $clearFilters = $('clearFilters');
  const $closed = $('closed');
  const $lanes = $('lanes');
  const $note = $('note');
  $q.value = query;

  const save = () => vscode.setState({ collapsed, query, projects, types, reporter, hideLater, showClosed, layout, lanes, scrolls, view, current, focused });

  const headHeight = () => $list.querySelector('.head')?.offsetHeight ?? 0;
  const place = P.keepPlace({
    list: $list,
    row: ROW,
    header: HEADING,
    within: '.start-worker',
    board: () => layout === 'cards',
    // Nothing matches the filter: the box it is typed in, which stays when a match comes back.
    whenEmpty: () => ($toolbar.hidden ? null : $q),
    // The column headings stay at the top, and under them the heading of the row's box, or of the card's lane.
    covered: (el) =>
      el.matches('.col-head') ? 0 : headHeight() + ((!el.matches(BOX_HEAD) && el.closest('.group, .lane')?.querySelector(`${BOX_HEAD}, .lane-head`)?.offsetHeight) || 0),
  });

  // ---------- rendering ----------

  /** How long ago, in the words the item panel uses. */
  function ago(t) {
    const min = Math.floor((Date.now() - t) / 60_000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const day = Math.floor(hr / 24);
    if (day < 7) return `${day}d ago`;
    return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function updatedCell(r) {
    const t = Date.parse(r.updated ?? '');
    return Number.isNaN(t) ? '' : `<time data-t="${t}" title="${esc(new Date(t).toLocaleString())}">${esc(ago(t))}</time>`;
  }

  /** An item's due date, or ''. An overdue one has a warning icon, and says so to a screen reader and in its tooltip. */
  function dueHtml(r, icon = '') {
    if (!r.dueDate) return '';
    const overdue = R.isOverdue(r, drawnDay);
    const i = overdue ? 'warning' : icon;
    return `<span class="due${overdue ? ' overdue' : ''}" title="${esc(overdue ? `Overdue: was due ${r.dueDate}` : `Due ${r.dueDate}`)}">${i ? `<i class="codicon codicon-${i}" aria-hidden="true"></i>` : ''}<span class="date">${esc(r.dueDate)}</span>${overdue ? '<span class="sr-only"> overdue</span>' : ''}</span>`;
  }

  /** An icon and its word. A narrow tab shows the icon alone, whose tooltip is the word. */
  const iconAndWord = (icon, word, cls) =>
    `<i class="codicon codicon-${icon} ${cls}" aria-hidden="true" title="${esc(word)}"></i><span class="word">${esc(word)}</span>`;

  /** An item's assignee, its role apart from its branch, or ''. */
  function assigneeHtml(r) {
    if (!r.assignee) return '';
    const [role, ...branch] = r.assignee.split('@');
    return `<span class="who" title="${esc(`Assignee: ${r.assignee}`)}">${esc(role)}${branch.length ? `<span class="branch">@${esc(branch.join('@'))}</span>` : ''}</span>`;
  }

  const typeHtml = (r) => iconAndWord(P.TYPE_ICONS[r.type] || 'circle-outline', cap(r.type), `type t-${esc(r.type)}`);
  const priorityHtml = (r) => iconAndWord(PRIORITY_ICONS[r.priority] || 'dash', cap(r.priority), `prio p-${esc(r.priority)}`);

  /** A status or priority in a pill, whose colour goes by `value`: `s-…` or `p-…`. */
  const pill = (value, html) => `<span class="pill ${esc(value)}">${html}</span>`;

  /**
   * One row: `e` is its place from `R.visibleRows`, and `level` its level in the tree, when there is one. `nested` when
   * the rows sit under their parents, and `band` for the parent that heads its box.
   */
  function rowHtml(e, { level, nested = false, band = false } = {}) {
    const r = rows.get(e.key);
    const twisty = !nested
      ? ''
      : e.expanded === undefined
        ? '<span class="twisty"></span>'
        : `<i class="codicon codicon-chevron-${e.expanded ? 'down' : 'right'} twisty" data-twist aria-hidden="true"></i>`;
    // How many are under an open parent is read as its rows are, so only a collapsed one says it.
    const inside = e.inside ? `<span class="inside"${e.expanded ? ' aria-hidden="true"' : ''} title="${esc(`${e.inside} item${e.inside === 1 ? '' : 's'} under it`)}">${e.inside}</span>` : '';
    const cell = (column, html, cls = '') => `<div role="gridcell" class="c-${column}${cls}">${html}</div>`;
    const cls = ['item', band && 'band', e.expanded !== undefined && 'parent', e.context && 'context', r.closed && 'closed'].filter(Boolean).join(' ');
    return `<div class="${cls}" role="row" tabindex="-1" data-key="${esc(r.key)}" data-status="${esc(r.status)}" ${menuContext(r.key)}${level ? ` aria-level="${level}"` : ''}${e.expanded === undefined ? '' : ` aria-expanded="${e.expanded}"`}>${[
      cell('key', esc(r.key)),
      cell('type', typeHtml(r)),
      cell(
        'summary',
        `${twisty}<span class="text" title="${esc(r.summary)}">${esc(r.summary)}</span>${e.context ? '<span class="sr-only">(shown for the items under it)</span>' : ''}${inside}${e.context ? AS_PARENT : ''}${P.waitingChip(r)}`,
        nested && e.depth ? ` d${Math.min(e.depth, MAX_INDENT)}` : '',
      ),
      cell('status', pill(`s-${r.status}`, iconAndWord(STATUS_ICONS[r.status] || 'circle-large-outline', state.model.statusLabels[r.status] || r.status, `status s-${esc(r.status)}`))),
      cell('priority', pill(`p-${r.priority}`, priorityHtml(r))),
      cell('due', dueHtml(r)),
      cell('assignee', assigneeHtml(r)),
      cell('category', r.category ? `<span class="text" title="${esc(r.category)}">${esc(r.category)}</span>` : ''),
      cell('updated', updatedCell(r)),
      cell('start', P.startButton(r, ' tabindex="-1"')),
    ].join('')}</div>`;
  }

  /** On a parent that shows only for the items under it. A screen reader has that in words beside the summary. */
  const AS_PARENT =
    '<span class="as-parent" aria-hidden="true" title="Shown only for the items under it, and not counted"><i class="codicon codicon-filter"></i><span>shown as parent</span></span>';

  /** A box of rows under a heading: one status's, or the items with no parent. */
  function groupHtml(s) {
    const id = s.noParent ? R.NO_PARENT : s.status;
    const icon = s.noParent ? '' : `<i class="codicon codicon-${STATUS_ICONS[s.status] || 'circle-large-outline'} status s-${esc(s.status)}" aria-hidden="true"></i>`;
    return `<div class="group s-${esc(id)}" role="rowgroup" data-group="${esc(id)}">
      <div class="group-header" role="row" tabindex="-1" data-toggle="${esc(id)}" aria-level="1" aria-expanded="${s.open}">
        <div class="group-cell" role="gridcell" aria-colspan="${COLUMNS.length + 1}">
          <i class="codicon codicon-chevron-${s.open ? 'down' : 'right'} twisty" aria-hidden="true"></i>
          ${icon}
          <span class="label">${esc(s.noParent ? 'No parent' : s.label)}</span>
          <span class="n">${s.count}</span>
        </div>
      </div>${s.rows.map((e) => rowHtml(e, { level: 2, nested: !!s.noParent })).join('')}</div>`;
  }

  /** A parent's box, which its own row heads. */
  const familyHtml = (s) => `<div class="group" role="rowgroup">${s.rows.map((e, i) => rowHtml(e, { level: e.depth + 1, nested: true, band: !i })).join('')}</div>`;

  /** The grid with its column headings, made once: a redraw replaces only the rows, so a heading keeps the focus. */
  function grid() {
    let el = $list.querySelector('.grid');
    if (!el) {
      $list.innerHTML = `<div class="grid" aria-label="Agent vault items">
        <div class="head" role="rowgroup"><div class="head-row" role="row">${COLUMNS.map(
          (c) =>
            `<div role="columnheader" class="c-${c.key}" data-column="${c.key}"><button class="sort" data-sort="${c.key}" title="${esc(`Sort by ${c.words ?? c.label.toLowerCase()}`)}">${c.icon ? `<i class="codicon codicon-${c.icon} col-icon" aria-hidden="true"></i>` : ''}<span class="word">${c.label}</span><i class="codicon dir" aria-hidden="true"></i></button></div>`,
        ).join('')}<div role="columnheader" class="c-start"><span class="sr-only">Start a Worker</span></div></div></div>
        <div class="body" role="none"></div>
      </div>`;
      el = $list.querySelector('.grid');
    }
    return el;
  }

  function drawHead(el, { group, sort }) {
    el.setAttribute('role', group === 'none' ? 'grid' : 'treegrid');
    for (const th of el.querySelectorAll('[data-column]')) {
      const dir = sort?.column === th.dataset.column ? sort.dir : undefined;
      if (dir) th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
      th.querySelector('.dir').className = `codicon dir${dir ? ` codicon-arrow-${dir === 'asc' ? 'up' : 'down'}` : ''}`;
    }
  }

  // ---------- the cards ----------

  function labelsHtml(labels) {
    const more = labels.slice(MAX_LABELS);
    return `${labels
      .slice(0, MAX_LABELS)
      .map((l) => `<span class="label-chip" title="${esc(`Label: ${l}`)}">${esc(l)}</span>`)
      .join('')}${more.length ? `<span class="label-chip more" title="${esc(`More labels: ${more.join(', ')}`)}">+${more.length}<span class="sr-only"> more labels: ${esc(more.join(', '))}</span></span>` : ''}`;
  }

  /** On a card being saved. It goes where the priority is, in the card's first line, so the card keeps its height. */
  const SAVING = '<span class="saving-mark"><i class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></i>Saving…</span>';

  /** The line that names the item a card is under, or ''. A parent with no row is gone, could not be read, or is in an archived project. */
  function parentHtml(r) {
    if (!r.parent) return '';
    const p = rows.get(r.parent);
    const why = r.parentMissing ? 'not in the vault' : r.parentUnread ? "its file can't be read" : 'in an archived project';
    const tip = p ? `Parent: ${p.key} ${p.summary} (${state.model.statusLabels[p.status] || p.status})` : `Parent: ${r.parent}, ${why}`;
    return `<div class="card-parent" title="${esc(tip)}"><i class="codicon codicon-${p ? P.TYPE_ICONS[p.type] || 'circle-outline' : 'question'} type${p ? ` t-${esc(p.type)}` : ''}" aria-hidden="true"></i><span class="sr-only">Parent: </span><span class="parent-key">${esc(r.parent)}</span><span class="parent-text">${esc(p ? p.summary : why)}</span></div>`;
  }

  /** One card. Its height is set by which lines it has (.has-parent, and .lines-0 to .lines-2), never by its text. */
  function cardHtml(key) {
    const r = rows.get(key);
    const unsaved = moves.saving(key);
    const people = `${r.ready ? '<span class="ready-chip" title="Ready to be picked up">Ready</span>' : ''}${assigneeHtml(r)}${P.waitingChip(r)}`;
    const labels = dueHtml(r, 'watch') + labelsHtml(r.labels);
    const lines = [people, labels].filter(Boolean);
    const parent = parentHtml(r);
    return `<div class="card lines-${lines.length}${parent ? ' has-parent' : ''}${r.closed ? ' closed' : ''}${r.ready ? ' ready' : ''}${unsaved ? ' saving' : ''}"${unsaved ? ' aria-busy="true"' : ''} role="row" tabindex="-1" data-key="${esc(key)}" data-status="${esc(r.status)}" ${menuContext(key)}>
      <div class="card-main" role="gridcell">
        <div class="card-top"><span class="card-key">${esc(key)}</span>${typeHtml(r)}${unsaved ? SAVING : pill(`p-${r.priority}`, `${priorityHtml(r)}<span class="sr-only"> priority</span>`)}</div>
        <div class="card-text" title="${esc(r.summary)}">${esc(r.summary)}</div>
        ${parent}${lines.map((l) => `<div class="card-line">${l}</div>`).join('')}
      </div>${r.ready && !unsaved ? `<div class="card-start" role="gridcell">${P.startButton(r, ' tabindex="-1"')}</div>` : ''}</div>`;
  }

  /** The columns' headings, then the cards lane by lane. In a lane of its own, a collapsed column says how many it holds there. */
  function boardHtml(b) {
    const nameOf = (project) => state.model.projects.find((p) => p.key === project)?.name;
    const items = (n) => `${n} item${n === 1 ? '' : 's'}`;
    return `<div class="board${b.lanes.some((l) => l.project) ? ' laned' : ''}" role="group" aria-label="Agent vault cards">
      <div class="head"><div class="cells">${b.columns
        .map(
          (c) => `<div class="col-head s-${esc(c.status)}" role="button" tabindex="-1" data-column="${esc(c.status)}" data-toggle="${esc(R.columnToggle(c.status))}" aria-expanded="${c.open}" title="${esc(`${c.label}: ${items(c.count)}`)}">
          <i class="codicon codicon-chevron-${c.open ? 'down' : 'right'} twisty" aria-hidden="true"></i>
          <i class="codicon codicon-${STATUS_ICONS[c.status] || 'circle-large-outline'} status s-${esc(c.status)}" aria-hidden="true"></i>
          <span class="label">${esc(c.label)}</span>
          <span class="n">${c.count}</span>
        </div>`,
        )
        .join('')}</div></div>
      ${b.lanes
        .map(
          (l) => `<section class="lane"${l.project ? ` data-lane="${esc(l.project)}" aria-label="${esc(nameOf(l.project) || l.project)}"` : ''}>
        ${l.project ? `<h2 class="lane-head"><span class="lane-name"><span class="card-key">${esc(l.project)}</span>${esc(nameOf(l.project) || '')}<span class="n">${l.count}</span></span></h2>` : ''}
        <div class="cells">${l.cells
          .map((cell, i) => {
            const c = b.columns[i];
            const inside = c.open ? cell.keys.map(cardHtml).join('') || '<div class="none">No items</div>' : l.project && cell.count ? `<span class="inside" title="${esc(`${c.label}: ${items(cell.count)}`)}">${cell.count}</span>` : '';
            // A grid with no rows is none.
            const grid = cell.keys.length ? ` role="grid" aria-label="${esc([l.project, c.label].filter(Boolean).join(', '))}"` : '';
            return `<div class="cell${c.open ? '' : ' shut'}" data-column="${esc(c.status)}"${grid}>${inside}</div>`;
          })
          .join('')}</div>
      </section>`,
        )
        .join('')}
    </div>`;
  }

  function drawBoard(b) {
    boardRows = rows;
    $list.innerHTML = boardHtml(b);
    // Set from here, since the page's CSP allows no style attribute.
    const open = b.columns.filter((c) => c.open).length;
    const { style } = $list.querySelector('.board');
    style.setProperty('--board-columns', b.columns.map((c) => (c.open ? 'minmax(var(--card-width), 1fr)' : 'var(--shut-width)')).join(' '));
    style.setProperty('--open', open);
    style.setProperty('--shut', b.columns.length - open);
  }

  const render = () => {
    place.redraw(draw);
    markCurrent();
  };

  /** The element of `current` when it is drawn: that very row, card or heading, not the one now in its place. */
  function currentEl() {
    const el = current && place.findMark(current);
    return el && (current.key ? el.dataset.key === current.key : el.dataset.toggle === current.toggle) ? el : null;
  }

  /** Whether something the user did during a drag is not drawn yet. */
  let drawAfterDrag = false;

  /**
   * Draws again for something the user did. A change on disk leaves the cards where they are; this brings theirs back.
   * During a drag it waits for the end: Ctrl+Z still undoes what was typed in the filter.
   */
  function renderForUser() {
    if (drag.active()) {
      drawAfterDrag = true;
      return;
    }
    render();
    const el = layout === 'cards' && currentEl();
    if (el) place.reveal(el);
  }

  /** The group or column `el` is in, in every lane, for `M.redrawEdited`. */
  function sectionOf(el) {
    const column = el.closest('.cell')?.dataset.column;
    const group = el.closest('.group')?.dataset.group;
    const inside = column ? `.cell[data-column="${CSS.escape(column)}"]` : group ? `.group[data-group="${CSS.escape(group)}"]` : '.group';
    return { inside, toggle: column ? R.columnToggle(column) : group };
  }

  /**
   * Draws again after an edit of `key` made here (`M.redrawEdited`). A card that keeps the keyboard is brought into view if
   * it was in view before. With `show`, it is brought into view wherever it was.
   */
  function renderEdited(key, show = false) {
    const { kept, to } = M.redrawEdited({ list: $list, place, draw, row: ROW, key, section: sectionOf });
    if (to) current = to;
    markCurrent();
    const card = (show || kept?.seen) && layout === 'cards' && $list.querySelector(`${ROW}[data-key="${CSS.escape(key)}"]`);
    if (card) place.reveal(card);
  }

  /** The filters as they are now: whether one is on, and whether a row passes them all. */
  function filters() {
    const ws = F.words(query);
    return {
      filtering: !!ws.length || !!projects || !!types || !!reporter || hideLater,
      passes: (r) => F.matches(r, ws, projects) && R.passesFilters(r, { types, reporter, hideLater, day: drawnDay }),
    };
  }

  /** The cards to draw now. */
  const boardNow = () =>
    R.visibleBoard({ board: state.model.board, lanes: lanes && state.model.projects.length > 1, rows, ...filters(), collapsed, saving: moves.columns(), places: moves.places() });

  /** The type chips. Made again only when the vault's types change, so a redraw leaves the keyboard on one. */
  function drawTypes(list) {
    if ($types.dataset.list !== list.join()) {
      const active = document.activeElement;
      const on = document.hasFocus() && $types.contains(active) ? active.dataset.type : undefined;
      $types.dataset.list = list.join();
      $types.innerHTML = list.map((t) => `<button class="chip" data-type="${esc(t)}">${esc(cap(t))}</button>`).join('');
      $types.hidden = list.length < 2;
      if (on !== undefined) ($types.hidden ? $q : $types.querySelector(`[data-type="${CSS.escape(on)}"]`) || $types.firstElementChild).focus({ preventScroll: true });
    }
    for (const b of $types.children) {
      const on = !!types?.includes(b.dataset.type);
      b.setAttribute('aria-pressed', String(on));
      b.title = !types ? 'Show only this type' : on ? 'Stop showing this type' : 'Show this type too';
    }
  }

  /** The reporters to choose from. Made again only when they change, so a redraw leaves an open list alone. */
  function drawReporters(names) {
    const html = `<option value="">Any reporter</option>${names.map((n) => `<option value="${esc(R.foldName(n))}">${esc(n)}</option>`).join('')}`;
    if ($reporter.dataset.names !== html) {
      $reporter.dataset.names = html;
      $reporter.innerHTML = html;
    }
    $reporter.value = reporter ?? '';
    $reporter.classList.toggle('on', !!reporter);
    // As the lanes button: one that has the keyboard stays until it has gone elsewhere.
    $reporter.hidden = !names.length && document.activeElement !== $reporter;
  }

  let messageShown = '';
  /** A message in place of the rows. Drawn again only when it changes, so its button keeps the focus. */
  function showMessage(html) {
    if ($list.querySelector('.empty') && messageShown === html) return;
    messageShown = html;
    $list.innerHTML = html;
  }

  function draw() {
    drawnDay = R.today();
    $('clear').hidden = !query;
    const open = state?.kind === 'open';
    $toolbar.hidden = !open;
    if (!open) {
      showMessage(P.notOpen(state));
      return;
    }
    const model = state.model;
    $list.dataset.vscodeContext = M.listContext(state.root);
    drawnRoot = state.root;
    P.drawProjects($projects, model.projects, projects);
    drawTypes(model.types);
    drawReporters(model.reporters);
    $later.setAttribute('aria-pressed', String(hideLater));
    $('errors').innerHTML = P.errorsLine(model.errors);
    for (const b of document.querySelectorAll('[data-layout]')) b.setAttribute('aria-pressed', String(b.dataset.layout === layout));
    for (const b of document.querySelectorAll('[data-group-by]')) b.setAttribute('aria-pressed', String(b.dataset.groupBy === model.view.group));

    const { filtering, passes } = filters();
    const cards = layout === 'cards';
    // Among the cards, as grouped by status, Done and Disregard have a heading of their own to open.
    const byStatus = cards || model.view.group === 'status';
    board = cards ? boardNow() : null;
    const byParent = !cards && model.view.group === 'parent';
    const found = board ?? R.visibleRows({ sections: model.sections, rows, passes, collapsed, showClosed, byParent });
    $('groupBy').hidden = cards;
    // One that has the keyboard stays until it has gone elsewhere.
    $lanes.hidden = !cards || (model.projects.length < 2 && document.activeElement !== $lanes);
    $lanes.setAttribute('aria-pressed', String(lanes));

    $('summary').textContent = [
      filtering ? `${found.shown} of ${found.total} items` : `${found.total} item${found.total === 1 ? '' : 's'}`,
      ...(state.updating ? ['Updating…'] : []),
    ].join(' · ');
    $clearFilters.hidden = !filtering && document.activeElement !== $clearFilters;
    // Grouped by status, Done and Disregard are groups to open; otherwise this chip shows them.
    $closed.hidden = byStatus;
    $closed.setAttribute('aria-pressed', String(showClosed));
    $closed.textContent = `Show done and disregarded (${found.closedMatches})`;
    const alsoMatch = !byStatus && !showClosed && filtering ? found.closedMatches : 0;
    $note.hidden = !alsoMatch;
    $note.innerHTML = alsoMatch
      ? `${alsoMatch} done or disregarded item${alsoMatch === 1 ? ' also matches' : 's also match'}. <button class="link" data-action="showClosed">Show</button>`
      : '';

    if (!found.shown && (filtering || !byStatus)) {
      showMessage(
        filtering
          ? P.message(
              'search',
              'Nothing matches',
              alsoMatch ? 'No open item matches the filters.' : 'No item matches the filters.',
              '<button class="btn" data-action="clearFilters">Clear Filters</button>',
            )
          : found.closedMatches
            ? P.message('pass', 'Nothing is open', 'Every item in the vault is done or disregarded.')
            : P.message('book', 'No items yet', 'The vault has no items.'),
      );
      return;
    }
    if (cards) {
      drawBoard(board);
      return;
    }
    const el = grid();
    drawHead(el, model.view);
    el.querySelector('.body').innerHTML = byStatus
      ? found.sections.filter((s) => !filtering || s.count).map(groupHtml).join('')
      : byParent
        ? found.sections.map((s) => (s.noParent ? groupHtml(s) : familyHtml(s))).join('')
        : `<div class="group" role="rowgroup">${found.sections[0].rows.map((e) => rowHtml(e)).join('')}</div>`;
  }

  // ---------- the list's one Tab stop ----------

  /** Makes `el`, a row, a card or a heading, what Tab goes to in the list, and its Start a Worker button the next stop. */
  function setTabStop(el) {
    for (const old of $list.querySelectorAll(`:is(${ROW}, ${HEADING}, .start-worker)[tabindex="0"]`)) old.tabIndex = -1;
    if (!el) return;
    el.tabIndex = 0;
    const start = el.querySelector('.start-worker');
    if (start) start.tabIndex = 0;
  }

  /** After a redraw: the Tab stop goes to the row it was on, or the one now in its place. */
  const markCurrent = () => setTabStop((current && place.findMark(current)) || place.focusables()[0]);

  document.addEventListener('focusin', (e) => {
    const el = e.target.closest?.(`${ROW}, ${HEADING}`);
    focused = !!el;
    if (el) {
      const { top, ...mark } = place.markOf(e.target);
      current = mark;
      setTabStop(el);
    }
    save();
  });

  // ---------- input ----------

  function setQuery(v) {
    query = v;
    save();
    renderForUser();
  }

  /** Asks the host for another order. The rows are drawn when it comes. */
  function arrange(next) {
    view = next;
    save();
    vscode.postMessage({ type: 'arrange', view, seq: ++asked });
  }

  function sortWords(sort) {
    if (!sort) return 'Not sorted';
    const { label, words } = COLUMNS.find((c) => c.key === sort.column);
    const way =
      sort.column === 'updated'
        ? sort.dir === 'desc' ? 'newest first' : 'oldest first'
        : sort.column === 'due'
          ? sort.dir === 'asc' ? 'earliest first' : 'latest first'
          : sort.dir === 'asc' ? 'ascending' : 'descending';
    return `Sorted by ${words ?? label.toLowerCase()}, ${way}`;
  }

  /** Tells a screen reader what changed between two arrangements. */
  function announce(before, after) {
    if (before.group !== after.group) $('say').textContent = after.group === 'none' ? 'Not grouped' : `Grouped by ${after.group}`;
    else if (JSON.stringify(before.sort) !== JSON.stringify(after.sort)) $('say').textContent = sortWords(after.sort);
  }

  /** Changes between the list and the cards, bringing the row, card or heading the keyboard was last on into view there. */
  function setLayout(next) {
    if (next === layout) return;
    const { top, left } = scrolls[next];
    layout = next;
    // The same status's heading in the other layout.
    const heading = (status) => (next === 'cards' ? R.columnToggle(status) : status);
    if (current?.toggle) current = { ...current, toggle: heading(current.toggle.replace(/^column:/, '')) };
    render();
    $list.scrollTop = top;
    $list.scrollLeft = left;
    if (current?.key && !currentEl() && rows.has(current.key)) {
      // Not drawn there, say in a collapsed column: the heading it is under.
      const { key, group, ...mark } = current;
      const under = { ...mark, toggle: heading(rows.get(key).status) };
      if ($list.querySelector(`[data-toggle="${CSS.escape(under.toggle)}"]`)) current = under;
    }
    markCurrent();
    const el = currentEl();
    if (el) place.reveal(el);
    save();
    $('say').textContent = next === 'cards' ? 'Shown as cards' : 'Shown as a list';
  }

  function toggle(key, shut) {
    collapsed[key] = shut;
    save();
    render();
  }

  /** Closes or opens a group's heading or a parent's row; nothing for a row with nothing under it. */
  function setOpen(el, open) {
    if (!el.hasAttribute('aria-expanded') || (el.getAttribute('aria-expanded') === 'true') === open) return false;
    const mark = place.markOf(el);
    toggle(el.dataset.toggle ?? R.parentToggle(el.dataset.key), !open);
    // The user asked for this redraw, unlike a change on disk: a heading or row scrolled out of view comes back into it.
    const now = place.findMark(mark);
    if (now) place.reveal(now);
    return true;
  }

  function setShowClosed(v) {
    showClosed = v;
    save();
    render();
  }

  $q.addEventListener('input', () => setQuery($q.value));
  $q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $q.value) {
      e.preventDefault();
      $q.value = '';
      setQuery('');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusRow(place.focusables()[0]);
    }
  });
  $('clear').addEventListener('click', () => {
    $q.value = '';
    setQuery('');
    $q.focus();
  });
  $closed.addEventListener('click', () => setShowClosed(!showClosed));
  $lanes.addEventListener('click', () => {
    lanes = !lanes;
    save();
    renderForUser();
  });

  $projects.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-project]');
    if (!chip || state?.kind !== 'open') return;
    const key = chip.dataset.project;
    projects = key === '*' ? null : F.nextProjects(projects, state.model.projects.map((p) => p.key), key);
    save();
    renderForUser();
  });

  /** Draws with the filters as they now are. */
  function filtersChanged() {
    save();
    renderForUser();
  }

  $types.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-type]');
    if (!chip || state?.kind !== 'open') return;
    // The chips go as the project chips do: choosing every type is choosing none.
    types = F.nextProjects(types, state.model.types, chip.dataset.type);
    filtersChanged();
  });
  $reporter.addEventListener('change', () => {
    reporter = $reporter.value || null;
    filtersChanged();
  });
  $later.addEventListener('click', () => {
    hideLater = !hideLater;
    filtersChanged();
  });

  /** What a click on a row, or Enter, does: opens the item, or opens and closes a group. */
  function activate(el) {
    if (el.dataset.key) vscode.postMessage({ type: 'open', key: el.dataset.key });
    else setOpen(el, el.getAttribute('aria-expanded') !== 'true');
  }

  app.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'clearFilters') {
      projects = types = reporter = null;
      hideLater = false;
      $q.value = '';
      // First, since the button goes with the filters.
      $q.focus();
      setQuery('');
    } else if (action === 'showClosed') {
      setShowClosed(true);
      $closed.focus();
    } else if (action) {
      vscode.postMessage({ type: action });
    }
    if (action || state?.kind !== 'open') return;

    const show = e.target.closest('[data-layout]');
    if (show) return setLayout(show.dataset.layout);
    const groupBy = e.target.closest('[data-group-by]');
    if (groupBy) return arrange({ ...view, group: groupBy.dataset.groupBy });
    const sort = e.target.closest('[data-sort]');
    if (sort) return arrange({ ...view, sort: R.nextSort(view.sort, sort.dataset.sort, view.group) });
    const start = e.target.closest('[data-start]');
    if (start) return vscode.postMessage({ type: 'startWorker', key: start.dataset.start, root: drawnRoot });
    const row = e.target.closest(`${ROW}, ${HEADING}`);
    if (!row) return;
    if (e.target.closest('[data-twist]')) setOpen(row, row.getAttribute('aria-expanded') !== 'true');
    else activate(row);
  });

  function focusRow(el) {
    if (!el) return;
    el.focus({ preventScroll: true });
    place.reveal(el);
  }

  /** An arrow, Home, End or Page key among the cards; whether it was one. */
  function moveOnBoard(el, key, onButton) {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(key)) return false;
    if (onButton && key === 'ArrowLeft') {
      focusRow(el);
      return true;
    }
    const at = el.dataset.key ? { key: el.dataset.key } : { status: board.columns.find((c) => R.columnToggle(c.status) === el.dataset.toggle)?.status };
    const card = $list.querySelector('.card');
    const page = card ? Math.max(1, Math.floor(($list.clientHeight - headHeight()) / card.offsetHeight) - 1) : 1;
    const to = R.nextOnBoard(board, at, key, page);
    if (to?.filter) $q.focus();
    else if (to) focusRow($list.querySelector(to.key ? `.card[data-key="${CSS.escape(to.key)}"]` : `[data-toggle="${CSS.escape(R.columnToggle(to.status))}"]`));
    return true;
  }

  $list.addEventListener('keydown', (e) => {
    const el = e.target.closest(`${ROW}, ${HEADING}`);
    if (el?.dataset.key && M.openOnMac(e, el, $list)) return;
    if (el?.dataset.key && layout === 'cards' && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      // Or the cards scroll.
      e.preventDefault();
      // Held down, the key repeats faster than many cards are drawn: the presses left waiting would go on after it is let go.
      if (!e.repeat || performance.now() - e.timeStamp < 100) rankByKey(el.dataset.key, e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (!el || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const onButton = e.target !== el;
    if (e.key === 'Enter' || e.key === ' ') {
      // On Start a Worker, the button's own.
      if (onButton) return;
      e.preventDefault();
      activate(el);
      return;
    }
    if (layout === 'cards') {
      if (board && moveOnBoard(el, e.key, onButton)) e.preventDefault();
      return;
    }
    const all = place.focusables();
    const i = all.indexOf(el);
    // By the rows' own heights, which differ. A heading that stays in view takes its height off the room.
    const page = (way) =>
      R.pageFrom(
        all.map((x) => x.offsetHeight + (x === x.parentElement.firstElementChild ? BOX_GAP : 0)),
        i,
        way,
        $list.clientHeight - headHeight() - ($list.querySelector(BOX_HEAD)?.offsetHeight ?? 0),
      );
    let next;
    if (e.key === 'ArrowDown') next = all[i + 1];
    else if (e.key === 'ArrowUp') next = i === 0 ? $q : all[i - 1];
    else if (e.key === 'Home') next = all[0];
    else if (e.key === 'End') next = all[all.length - 1];
    else if (e.key === 'PageDown') next = all[page(1)];
    else if (e.key === 'PageUp') next = all[page(-1)];
    else if (e.key === 'ArrowRight') setOpen(el, true);
    else if (e.key === 'ArrowLeft') {
      // As in a tree: Left closes an open row, and on any other goes to the row it is under.
      if (onButton) next = el;
      else if (!setOpen(el, false)) {
        const level = Number(el.getAttribute('aria-level'));
        next = all.slice(0, i).findLast((x) => Number(x.getAttribute('aria-level')) < level);
      }
    } else return;
    e.preventDefault();
    if (next === $q) $q.focus();
    else focusRow(next);
  });

  $list.addEventListener(
    'scroll',
    () => {
      if (state?.kind !== 'open') return;
      document.body.classList.toggle('scrolled', $list.scrollTop > 2);
      scrolls[layout] = { top: $list.scrollTop, left: $list.scrollLeft };
      // Whether its row shows, for a tab shown again: one scrolled out of view is not scrolled back to.
      const el = current && place.findMark(current);
      if (el) current = { ...current, seen: place.seen(el) };
      save();
    },
    { passive: true },
  );

  // ---------- ranking a card from the keyboard (SA-527) ----------

  /** Sends the host a card's new place in the column `status`. */
  function sendRank(key, status, root, place) {
    vscode.postMessage({ type: 'rank', id: moves.start(key, status, root, place), key, root, status, ...place });
  }

  /** Alt+Down (`way` 1) or Alt+Up (-1) on a card: one place among the shown cards of its project. */
  function rankByKey(key, way) {
    // As for a drag: not while newer rows wait to be drawn, nor during one.
    if (drag.active() || boardRows !== rows || state?.kind !== 'open') return;
    const cell = R.cellOf(board, key);
    // A card on its way into a collapsed column still shows in the one it leaves.
    if (!cell || (moves.columns().get(key) ?? cell.status) !== cell.status) return;
    const step = R.rankStep({ keys: cell.keys, rows, key, way, busy: moves.saving });
    if (!step) return;
    if (step.waitsFor) {
      $('say').textContent = `${key} can't move ${way > 0 ? 'down' : 'up'} yet: ${step.waitsFor} is still being saved`;
      return;
    }
    moves.press(key, cell.status, state.root, step.place, R.ownCards(cell.keys, rows, key));
    renderEdited(key, true);
    $('say').textContent = `${key}: ${step.at} of ${step.of} in ${state.model.statusLabels[cell.status] || cell.status}`;
  }

  /**
   * The presses on a card are over: saves its place, unless they left it where it was. That can't be told while an earlier
   * write of it runs (`id`), and the host says what is wrong when the card or its neighbour has gone.
   */
  function saveRank(key, { id, to, root, next, shown }) {
    const known = state?.kind === 'open' && rows.has(key) && rows.has(next.after ?? next.before);
    if (id || !known || !R.backInPlace({ order: state.model.board.order, places: moves.places(), key, shown })) {
      sendRank(key, to, root, next);
      return;
    }
    moves.drop(key);
    if (drag.active()) drawAfterDrag = true;
    else renderEdited(key);
  }

  window.addEventListener('keyup', (e) => e.key === 'Alt' && moves.flush());
  // The keyboard went to another view or program. A tab hidden or closed while Alt is down has no page left to send the
  // place from: that move is dropped, and the vault keeps the card where it was.
  window.addEventListener('blur', () => moves.flush());

  // ---------- dragging a card to another column, or within its own (SA-518, SA-527) ----------

  const drag = D.install({
    list: $list,
    takes(key) {
      // Newer rows have come and are drawn with the order asked for: until then no card is taken, since its status, its
      // vault or a move of it just saved can differ from what shows. During a drag, what comes waits (`cardMoves`).
      if (boardRows !== rows) return null;
      const card = rows.get(key);
      if (layout !== 'cards' || state?.kind !== 'open' || !card || moves.saving(key)) return null;
      const allowed = state.model.board.moves;
      return (status, lane) => R.dropOn({ moves: allowed, card, status, lane });
    },
    rankOver: (key, over) => R.rankOver({ keys: R.cellOf(board, key).keys, rows, key, over, busy: moves.saving }),
    ended(key, to, place) {
      const { root } = state ?? {};
      if (place) {
        sendRank(key, rows.get(key).status, root, place);
        renderEdited(key, true);
      } else if (to) {
        vscode.postMessage({ type: 'move', id: moves.start(key, to, root), key, root, from: rows.get(key).status, to });
        // Into a collapsed column, the card stays where it is until it is saved, which can be out of view by now.
        if (board.columns.find((c) => c.status === to).open) renderEdited(key, true);
        else render();
      } else if (drawAfterDrag) renderForUser();
      drawAfterDrag = false;
      moves.release();
    },
  });

  // ---------- the host's messages ----------

  /** The edit whose rows have come but are not drawn yet, since an order asked for is still on its way. */
  let edited = null;
  let restored = false;
  /** The scroll position and the row that had the focus come back once, with the first rows after the page loads. */
  function restore() {
    if (restored) return;
    restored = true;
    const mark = focused && current;
    const { top, left } = saved.scrolls?.[layout] ?? scrolls[layout];
    $list.scrollTop = top;
    $list.scrollLeft = left;
    if (mark && (!document.activeElement || document.activeElement === document.body)) place.place(mark);
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg?.type === 'reduceMotion') P.reduceMotion(msg);
    if (!['state', 'order', 'moveEnded'].includes(msg?.type)) return;
    // The vault closed, or another one opened: the card being dragged is not in it.
    if (msg.type === 'state' && msg.state.root !== state?.root) drag.cancel();
    moves.message(msg);
  });

  /** A card's write is over. One that was saved has come with its rows before this, unless the host could not send them. */
  function moveEnded({ id, key, ok }) {
    if (!moves.over(key, id, ok)) return;
    if (state?.kind === 'open') renderEdited(key);
    if (!ok) $('say').textContent = `${key} was not moved`;
  }

  function receive(msg) {
    if (msg.type === 'moveEnded') return moveEnded(msg);
    const before = state?.kind === 'open' ? state.model.view : undefined;
    if (msg.type === 'state') {
      state = msg.state;
      edited = msg.edited ?? edited;
      if (edited?.move) moves.over(edited.key, edited.move);
      if (state.kind === 'open') {
        moves.keep(state.root);
        rows = new Map(state.model.rows.map((r) => [r.key, r]));
        projects = F.keepProjects(projects, state.model.projects.map((p) => p.key));
        types = F.keepProjects(types, state.model.types);
        reporter = R.keepReporter(reporter, state.model.reporters);
      }
    } else if (state?.kind === 'open') {
      state = { ...state, model: { ...state.model, view: msg.view, sections: msg.sections } };
    }
    if (state.kind === 'open') {
      // An order asked for since is on its way: these rows are drawn with it.
      if (msg.seq !== asked) return;
      view = state.model.view;
    }
    const done = edited;
    edited = null;
    if (done && state.kind === 'open') renderEdited(done.key);
    else render();
    if (state.kind !== 'open') return;
    restore();
    if (done) $('say').textContent = done.say;
    else if (before) announce(before, view);
  }

  // "3h ago" gets older with nothing else to redraw it.
  setInterval(() => {
    for (const el of $list.querySelectorAll('time[data-t]')) {
      const text = ago(Number(el.dataset.t));
      if (el.textContent !== text) el.textContent = text;
    }
    // A new day: other items are overdue, and others start later. Nothing is drawn during a drag; the next minute will do.
    if (state?.kind === 'open' && R.today() !== drawnDay && !drag.active()) render();
  }, 60_000);

  render();
  vscode.postMessage({ type: 'ready', view, seq: asked });
})();
