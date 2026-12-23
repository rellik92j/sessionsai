// The agent vault's editor tab (SA-496): every item of the vault in one list with sortable columns. The extension host
// (src/vaultTab.ts) posts the rows and their order for a grouping and a sort; a click on a heading asks it for another
// order. Filtering, and what is collapsed or hidden, happen here, on the rows it has (vaultTabRows.js).
(function () {
  const vscode = acquireVsCodeApi();
  const F = window.SessionsVaultFilter;
  const R = window.SessionsVaultTabRows;
  const P = window.SessionsVaultPage;
  const { cap, esc } = P;
  const saved = vscode.getState() || {};
  /** A status, or a parent's `R.parentToggle(key)` -> true when collapsed, false when opened. */
  const collapsed = saved.collapsed || {};
  let query = saved.query || '';
  /** The projects shown, or null for every project. */
  let projects = Array.isArray(saved.projects) ? saved.projects : null;
  /** Whether done and disregarded items show where they have no group of their own. */
  let showClosed = !!saved.showClosed;
  let scroll = saved.scroll || 0;
  let scrollLeft = saved.scrollLeft || 0;
  /** The grouping and sort asked for last: `{ group, sort }`, or null for the host's default. */
  let view = saved.view || null;
  /** The row or group header that is the list's one Tab stop, as keepPlace's mark with no offset, and whether it has the focus. */
  let current = saved.current || null;
  let focused = !!saved.focused;
  let state = null;
  /** key -> row, of `state`'s model. */
  let rows = new Map();
  /** How many orders this page has asked for. The host's messages say how many it had seen, so an older one is not drawn. */
  let asked = 0;

  const COLUMNS = [
    { key: 'key', label: 'Key' },
    { key: 'type', label: 'Type', icon: 'symbol-misc' },
    { key: 'summary', label: 'Summary' },
    { key: 'status', label: 'Status', icon: 'circle-large-outline' },
    { key: 'priority', label: 'Priority', icon: 'arrow-up' },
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

  const app = document.getElementById('app');
  // `.views` is the toolbar's place for a switch between ways to show the vault; the list is the only one so far.
  app.innerHTML = `
    <header class="toolbar" id="toolbar">
      <div class="bar">
        <div class="views"></div>
        <label class="search">
          <i class="codicon codicon-search"></i>
          <input id="q" type="text" placeholder="Filter items" spellcheck="false" aria-label="Filter items by key, summary, assignee, label or category" />
          <button class="icon-btn clear" id="clear" title="Clear (Esc)" aria-label="Clear filter"><i class="codicon codicon-close"></i></button>
        </label>
        <div class="group-by" role="group" aria-label="Group by">
          <span class="group-by-label" aria-hidden="true">Group by</span>
          ${GROUPS.map((g) => `<button class="chip" data-group-by="${g.key}" aria-pressed="false" title="${esc(g.tip)}">${g.label}</button>`).join('')}
        </div>
        <button class="chip" id="closed" aria-pressed="false" hidden></button>
      </div>
      <div class="projects" id="projects" role="group" aria-label="Show items from" hidden></div>
      <div class="summary" id="summary"></div>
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
  const $closed = $('closed');
  const $note = $('note');
  $q.value = query;

  const save = () => vscode.setState({ collapsed, query, projects, showClosed, scroll, scrollLeft, view, current, focused });

  const headHeight = () => $list.querySelector('.head')?.offsetHeight ?? 0;
  const place = P.keepPlace({
    list: $list,
    row: '.item[data-key]',
    header: '.group-header',
    within: '.start-worker',
    // The column headings stay at the top, and under them the heading of the row's group.
    covered: (el) => headHeight() + ((!el.dataset.toggle && el.closest('.group')?.querySelector('.group-header')?.offsetHeight) || 0),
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

  /** An icon and its word. A narrow tab shows the icon alone, whose tooltip is the word. */
  const iconAndWord = (icon, word, cls) =>
    `<i class="codicon codicon-${icon} ${cls}" aria-hidden="true" title="${esc(word)}"></i><span class="word">${esc(word)}</span>`;

  /** One row: `e` is its place from `R.visibleRows`; `tree` when the rows are nested, at `level` 1 and deeper. */
  function rowHtml(e, tree, level) {
    const r = rows.get(e.key);
    const nested = tree && level === undefined;
    const twisty = !nested
      ? ''
      : e.expanded === undefined
        ? '<span class="twisty"></span>'
        : `<i class="codicon codicon-chevron-${e.expanded ? 'down' : 'right'} twisty" data-twist aria-hidden="true"></i>`;
    const inside = e.inside ? `<span class="inside" title="${esc(`${e.inside} item${e.inside === 1 ? '' : 's'} under it`)}">${e.inside}</span>` : '';
    const [role, ...branch] = (r.assignee ?? '').split('@');
    const assignee = r.assignee
      ? `<span class="who" title="${esc(`Assignee: ${r.assignee}`)}">${esc(role)}${branch.length ? `<span class="branch">@${esc(branch.join('@'))}</span>` : ''}</span>`
      : '';
    const cell = (column, html, cls = '') => `<div role="gridcell" class="c-${column}${cls}">${html}</div>`;
    return `<div class="item${e.context ? ' context' : ''}" role="row" tabindex="-1" data-key="${esc(r.key)}" data-status="${esc(r.status)}"${tree ? ` aria-level="${level ?? e.depth + 1}"` : ''}${e.expanded === undefined ? '' : ` aria-expanded="${e.expanded}"`}>${[
      cell('key', esc(r.key)),
      cell('type', iconAndWord(P.TYPE_ICONS[r.type] || 'circle-outline', cap(r.type), `type t-${esc(r.type)}`)),
      cell(
        'summary',
        `${twisty}<span class="text" title="${esc(r.summary)}">${esc(r.summary)}</span>${e.context ? '<span class="sr-only">(shown for the items under it)</span>' : ''}${inside}${P.waitingChip(r)}`,
        nested && e.depth ? ` d${Math.min(e.depth, MAX_INDENT)}` : '',
      ),
      cell('status', iconAndWord(STATUS_ICONS[r.status] || 'circle-large-outline', state.model.statusLabels[r.status] || r.status, `status s-${esc(r.status)}`)),
      cell('priority', iconAndWord(PRIORITY_ICONS[r.priority] || 'dash', cap(r.priority), `prio p-${esc(r.priority)}`)),
      cell('assignee', assignee),
      cell('category', r.category ? `<span class="text" title="${esc(r.category)}">${esc(r.category)}</span>` : ''),
      cell('updated', updatedCell(r)),
      cell('start', P.startButton(r, ' tabindex="-1"')),
    ].join('')}</div>`;
  }

  /** One status's rows under its heading. */
  function groupHtml(s) {
    return `<div class="group s-${esc(s.status)}" role="rowgroup" data-group="${esc(s.status)}">
      <div class="group-header" role="row" tabindex="-1" data-toggle="${esc(s.status)}" aria-level="1" aria-expanded="${s.open}">
        <div class="group-cell" role="gridcell" aria-colspan="${COLUMNS.length + 1}">
          <i class="codicon codicon-chevron-${s.open ? 'down' : 'right'} twisty" aria-hidden="true"></i>
          <i class="codicon codicon-${STATUS_ICONS[s.status] || 'circle-large-outline'} status s-${esc(s.status)}" aria-hidden="true"></i>
          <span class="label">${esc(s.label)}</span>
          <span class="n">${s.count}</span>
        </div>
      </div>${s.rows.map((e) => rowHtml(e, true, 2)).join('')}</div>`;
  }

  /** The grid with its column headings, made once: a redraw replaces only the rows, so a heading keeps the focus. */
  function grid() {
    let el = $list.querySelector('.grid');
    if (!el) {
      $list.innerHTML = `<div class="grid" aria-label="Agent vault items">
        <div class="head" role="rowgroup"><div class="head-row" role="row">${COLUMNS.map(
          (c) =>
            `<div role="columnheader" class="c-${c.key}" data-column="${c.key}"><button class="sort" data-sort="${c.key}" title="${esc(`Sort by ${c.label.toLowerCase()}`)}">${c.icon ? `<i class="codicon codicon-${c.icon} col-icon" aria-hidden="true"></i>` : ''}<span class="word">${c.label}</span><i class="codicon dir" aria-hidden="true"></i></button></div>`,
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

  const render = () => {
    place.redraw(draw);
    markCurrent();
  };

  function draw() {
    $('clear').hidden = !query;
    const open = state?.kind === 'open';
    $toolbar.hidden = !open;
    if (!open) {
      $list.innerHTML = P.notOpen(state);
      return;
    }
    const model = state.model;
    P.drawProjects($projects, model.projects, projects);
    $('errors').innerHTML = P.errorsLine(model.errors);
    for (const b of document.querySelectorAll('[data-group-by]')) b.setAttribute('aria-pressed', String(b.dataset.groupBy === model.view.group));

    const ws = F.words(query);
    const filtering = !!ws.length || !!projects;
    const byStatus = model.view.group === 'status';
    const found = R.visibleRows({ sections: model.sections, rows, passes: (r) => F.matches(r, ws, projects), collapsed, showClosed });

    $('summary').textContent = [
      filtering ? `${found.shown} of ${found.total} items` : `${found.total} item${found.total === 1 ? '' : 's'}`,
      ...(state.updating ? ['Updating…'] : []),
    ].join(' · ');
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
      $list.innerHTML = filtering
        ? P.message(
            'search',
            'Nothing matches',
            alsoMatch ? 'No open item matches this filter.' : 'No item matches this filter.',
            '<button class="btn" data-action="clearFilters">Clear Filters</button>',
          )
        : found.closedMatches
          ? P.message('pass', 'Nothing is open', 'Every item in the vault is done or disregarded.')
          : P.message('book', 'No items yet', 'The vault has no items.');
      return;
    }
    const el = grid();
    drawHead(el, model.view);
    el.querySelector('.body').innerHTML = byStatus
      ? found.sections.filter((s) => !filtering || s.count).map(groupHtml).join('')
      : `<div class="group" role="rowgroup">${found.sections[0].rows.map((e) => rowHtml(e, model.view.group === 'parent')).join('')}</div>`;
  }

  // ---------- the list's one Tab stop ----------

  /** Makes `el`, a row or a group's heading, what Tab goes to in the list, and its Start a Worker button the next stop. */
  function setTabStop(el) {
    for (const old of $list.querySelectorAll('.item[tabindex="0"], .group-header[tabindex="0"], .start-worker[tabindex="0"]')) old.tabIndex = -1;
    if (!el) return;
    el.tabIndex = 0;
    const start = el.querySelector('.start-worker');
    if (start) start.tabIndex = 0;
  }

  /** After a redraw: the Tab stop goes to the row it was on, or the one now in its place. */
  const markCurrent = () => setTabStop((current && place.findMark(current)) || place.focusables()[0]);

  document.addEventListener('focusin', (e) => {
    const el = e.target.closest?.('.item[data-key], .group-header');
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
    render();
  }

  /** Asks the host for another order. The rows are drawn when it comes. */
  function arrange(next) {
    view = next;
    save();
    vscode.postMessage({ type: 'arrange', view, seq: ++asked });
  }

  function sortWords(sort) {
    if (!sort) return 'Not sorted';
    const { label } = COLUMNS.find((c) => c.key === sort.column);
    const way = sort.column === 'updated' ? (sort.dir === 'desc' ? 'newest first' : 'oldest first') : sort.dir === 'asc' ? 'ascending' : 'descending';
    return `Sorted by ${label.toLowerCase()}, ${way}`;
  }

  /** Tells a screen reader what changed between two arrangements. */
  function announce(before, after) {
    if (before.group !== after.group) $('say').textContent = after.group === 'none' ? 'Not grouped' : `Grouped by ${after.group}`;
    else if (JSON.stringify(before.sort) !== JSON.stringify(after.sort)) $('say').textContent = sortWords(after.sort);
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

  $projects.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-project]');
    if (!chip || state?.kind !== 'open') return;
    const key = chip.dataset.project;
    projects = key === '*' ? null : F.nextProjects(projects, state.model.projects.map((p) => p.key), key);
    save();
    render();
  });

  /** What a click on a row, or Enter, does: opens the item, or opens and closes a group. */
  function activate(el) {
    if (el.dataset.key) vscode.postMessage({ type: 'open', key: el.dataset.key });
    else setOpen(el, el.getAttribute('aria-expanded') !== 'true');
  }

  app.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'clearFilters') {
      projects = null;
      $q.value = '';
      setQuery('');
      $q.focus();
    } else if (action === 'showClosed') {
      setShowClosed(true);
      $closed.focus();
    } else if (action) {
      vscode.postMessage({ type: action });
    }
    if (action || state?.kind !== 'open') return;

    const groupBy = e.target.closest('[data-group-by]');
    if (groupBy) return arrange({ ...view, group: groupBy.dataset.groupBy });
    const sort = e.target.closest('[data-sort]');
    if (sort) return arrange({ ...view, sort: R.nextSort(view.sort, sort.dataset.sort, view.group) });
    const start = e.target.closest('[data-start]');
    if (start) return vscode.postMessage({ type: 'startWorker', key: start.dataset.start });
    const row = e.target.closest('.item[data-key], .group-header');
    if (!row) return;
    if (e.target.closest('[data-twist]')) setOpen(row, row.getAttribute('aria-expanded') !== 'true');
    else activate(row);
  });

  function focusRow(el) {
    if (!el) return;
    el.focus({ preventScroll: true });
    place.reveal(el);
  }

  $list.addEventListener('keydown', (e) => {
    const el = e.target.closest('.item[data-key], .group-header');
    if (!el || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const onButton = e.target !== el;
    if (e.key === 'Enter' || e.key === ' ') {
      // On Start a Worker, the button's own.
      if (onButton) return;
      e.preventDefault();
      activate(el);
      return;
    }
    const all = place.focusables();
    const i = all.indexOf(el);
    const page = () => Math.max(1, Math.floor(($list.clientHeight - headHeight()) / el.offsetHeight) - 1);
    let next;
    if (e.key === 'ArrowDown') next = all[i + 1];
    else if (e.key === 'ArrowUp') next = i === 0 ? $q : all[i - 1];
    else if (e.key === 'Home') next = all[0];
    else if (e.key === 'End') next = all[all.length - 1];
    else if (e.key === 'PageDown') next = all[Math.min(i + page(), all.length - 1)];
    else if (e.key === 'PageUp') next = all[Math.max(i - page(), 0)];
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
      scroll = $list.scrollTop;
      scrollLeft = $list.scrollLeft;
      // Whether its row shows, for a tab shown again: one scrolled out of view is not scrolled back to.
      const el = current && place.findMark(current);
      if (el) current = { ...current, seen: place.seen(el) };
      save();
    },
    { passive: true },
  );

  // ---------- the host's messages ----------

  let restored = false;
  /** The scroll position and the row that had the focus come back once, with the first rows after the page loads. */
  function restore() {
    if (restored) return;
    restored = true;
    const mark = focused && current;
    $list.scrollTop = saved.scroll || 0;
    $list.scrollLeft = saved.scrollLeft || 0;
    if (mark && (!document.activeElement || document.activeElement === document.body)) place.place(mark);
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg?.type === 'reduceMotion') P.reduceMotion(msg);
    if (msg?.type !== 'state' && msg?.type !== 'order') return;
    const before = state?.kind === 'open' ? state.model.view : undefined;
    if (msg.type === 'state') {
      state = msg.state;
      if (state.kind === 'open') {
        rows = new Map(state.model.rows.map((r) => [r.key, r]));
        projects = F.keepProjects(projects, state.model.projects.map((p) => p.key));
      }
    } else if (state?.kind === 'open') {
      state = { ...state, model: { ...state.model, view: msg.view, sections: msg.sections } };
    }
    if (state.kind === 'open') {
      // An order asked for since is on its way: these rows are drawn with it.
      if (msg.seq !== asked) return;
      view = state.model.view;
    }
    render();
    if (state.kind !== 'open') return;
    restore();
    if (before) announce(before, view);
  });

  // "3h ago" gets older with nothing else to redraw it.
  setInterval(() => {
    for (const el of $list.querySelectorAll('time[data-t]')) {
      const text = ago(Number(el.dataset.t));
      if (el.textContent !== text) el.textContent = text;
    }
  }, 60_000);

  render();
  vscode.postMessage({ type: 'ready', view, seq: asked });
})();
