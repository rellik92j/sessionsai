// The Agent Vault view: renders the rows VaultView posts (already grouped and ordered in the extension host by core's
// rules) and sends a row's key back to open it. Filtering by project and text happens here, on the rows it has. What it
// shares with the vault's editor tab is in vaultPage.js.
//
// A row has the tab's right-click menu too (SA-513, vaultRowMenu.js). The host makes the edit, and its message then says
// which item was edited (`edited`).
(function () {
  const vscode = acquireVsCodeApi();
  const F = window.SessionsVaultFilter;
  const M = window.SessionsVaultRowMenu;
  const { TYPE_ICONS, cap, esc, waitingLines, waitingChip, startButton, drawProjects, errorsLine, message, notOpen, reduceMotion, keepPlace } = window.SessionsVaultPage;
  // A group's and a priority's icon, as in the tab's table (vaultTab.js).
  const GROUP_ICONS = { ready: 'play', todo: 'circle-large-outline', in_progress: 'play-circle', in_review: 'eye', blocked: 'debug-pause', done: 'pass', disregard: 'circle-slash' };
  const PRIORITY_ICONS = { ...window.SessionsVaultPage.PRIORITY_ICONS, medium: 'dash' };
  const saved = vscode.getState() || {};
  /** Group key ('ready' or a status) -> true when collapsed, false when opened; missing keys take the default. */
  const collapsed = saved.collapsed || {};
  let query = saved.query || '';
  /** The projects shown, or null for every project. */
  let projects = Array.isArray(saved.projects) ? saved.projects : null;
  let scroll = saved.scroll || 0;
  let state = null;

  const app = document.getElementById('app');
  app.innerHTML = `
    <header class="toolbar" id="toolbar">
      <label class="search">
        <i class="codicon codicon-search"></i>
        <input id="q" type="text" placeholder="Filter items" spellcheck="false" aria-label="Filter items by key, summary, assignee, label or category" />
        <button class="icon-btn clear" id="clear" title="Clear (Esc)" aria-label="Clear filter"><i class="codicon codicon-close"></i></button>
      </label>
      <div class="projects" id="projects" role="group" aria-label="Show items from" hidden></div>
      <div class="summary" id="summary"></div>
    </header>
    <main id="list" class="list" aria-label="Agent vault items"></main>
    <div class="sr-only" id="say" role="status" aria-live="polite"></div>`;

  const $q = document.getElementById('q');
  const $list = document.getElementById('list');
  const $summary = document.getElementById('summary');
  const $projects = document.getElementById('projects');
  const $toolbar = document.getElementById('toolbar');
  $q.value = query;

  const save = () => vscode.setState({ collapsed, query, projects, scroll });

  /** How much of the list's top a group's heading covers: nothing in a list too short for it to stay (vaultView.css). */
  const stuckHeight = (header) => (header && getComputedStyle(header).position === 'sticky' ? header.offsetHeight : 0);
  const place = keepPlace({
    list: $list,
    row: '.row[data-key]',
    header: '.group-header',
    within: '.start-worker',
    around: '.row-wrap',
    // A row's group heading stays at the top, below the list's own padding.
    covered: (el) => (el.dataset.toggle ? 0 : parseFloat(getComputedStyle($list).paddingTop) + stuckHeight(el.closest('.group')?.querySelector('.group-header'))),
    // Nothing matches the filter: the box it is typed in, which stays when a match comes back.
    whenEmpty: () => ($toolbar.hidden ? null : $q),
  });
  const { focusables, redraw, reveal } = place;
  /** Redraws the list, keeping the focused row (or header) focused and its place on screen, and the scroll position. */
  const render = () => redraw(draw);
  /** The section a row is in, for `M.redrawEdited`. */
  function sectionOf(el) {
    const { group } = el.closest('.group').dataset;
    return { inside: `.group[data-group="${CSS.escape(group)}"]`, toggle: group };
  }
  /** Moves the keyboard to a row or header for a key the user pressed, scrolling the list just far enough to show it. */
  function focusRow(el) {
    if (!el) return;
    el.focus({ preventScroll: true });
    reveal(el);
  }

  /** The row `el` is in, or is the Start a Worker of; undefined when it is neither. */
  const rowOf = (el) => el.closest('.row-wrap')?.querySelector('.row');

  const isCollapsed = (key, closed) => (key in collapsed ? collapsed[key] : !!closed);

  // ---------- rendering ----------

  /** An assignee's role: what comes before the "@". */
  const roleOf = (r) => (r.assignee ? r.assignee.split('@')[0] : '');

  /** Everything a row says, for its tooltip: a narrow view shortens or leaves out what does not fit. */
  function rowTip(r) {
    const lines = [`${r.key}: ${r.summary}`, `${cap(r.type)}, ${r.priority} priority`];
    if (r.assignee) lines.push(`Assignee: ${r.assignee}`);
    if (r.waitingOn.length) lines.push(waitingLines(r));
    return lines.join('\n');
  }

  /** What a screen reader hears for a row, whatever its width. */
  function rowName(r) {
    const parts = [`${r.key}: ${r.summary}`, cap(r.type), `${r.priority} priority`];
    if (r.waitingOn.length) parts.push(`waiting on ${r.waitingOn.length}`);
    if (r.assignee) parts.push(`assigned to ${roleOf(r)}`);
    return parts.join(', ');
  }

  /** Two lines: the summary beside the type icon, and under it the key, priority, "waiting on" and assignee. */
  function row(r) {
    const typeIcon = TYPE_ICONS[r.type] || 'circle-outline';
    const assignee = r.assignee
      ? `<span class="assignee" title="${esc(`Assignee: ${r.assignee}`)}"><i class="codicon codicon-account"></i><span>${esc(roleOf(r))}</span></span>`
      : '';
    // A ready item's Start a Worker (SA-438): beside the row, not in it, since a button can't hold another. Tab reaches
    // it from the row. The empty aria-description keeps the tooltip, which says what the name does, from being read too.
    return `<div class="row-wrap${r.ready ? ' has-start' : ''}" data-vscode-context="${esc(M.rowContext(r.key))}"><button class="row" data-key="${esc(r.key)}" data-status="${esc(r.status)}" title="${esc(rowTip(r))}" aria-label="${esc(rowName(r))}" aria-description="">
      <i class="codicon codicon-${typeIcon} type t-${esc(r.type)}" title="${esc(cap(r.type))}"></i>
      <span class="text">${esc(r.summary)}</span>
      <span class="under">
        <span class="key">${esc(r.key)}</span>
        <span class="prio p-${esc(r.priority)}" title="${esc(`${cap(r.priority)} priority`)}"><i class="codicon codicon-${PRIORITY_ICONS[r.priority] || 'dash'}"></i><span class="word">${esc(cap(r.priority))}</span></span>
        ${waitingChip(r)}${assignee}
      </span>
    </button>${startButton(r)}</div>`;
  }

  /** One collapsible section: its header with the count, and its rows unless collapsed. */
  function section(key, label, rows, closed, emptyText) {
    const shut = isCollapsed(key, closed);
    const body = shut ? '' : rows.length ? rows.map(row).join('') : emptyText ? `<div class="none">${esc(emptyText)}</div>` : '';
    return `<section class="group s-${esc(key)}${rows.length ? '' : ' zero'}" data-group="${esc(key)}">
      <button class="group-header" data-toggle="${esc(key)}" aria-expanded="${!shut}">
        <i class="codicon codicon-chevron-${shut ? 'right' : 'down'} twisty"></i>
        <i class="codicon codicon-${GROUP_ICONS[key] || 'circle-large-outline'}"></i>
        <span class="label">${esc(label)}</span>
        <span class="n">${rows.length}</span>
      </button>
      <div class="rows">${body}</div>
    </section>`;
  }

  function draw() {
    document.getElementById('clear').hidden = !query;
    drawProjects($projects, state?.kind === 'open' ? state.model.projects : [], projects);
    const kind = state?.kind;
    $toolbar.hidden = kind !== 'open';
    if (kind !== 'open') {
      if (!state || kind === 'opening') $summary.textContent = '';
      $list.innerHTML = notOpen(state);
      return;
    }
    const model = state.model;
    $list.dataset.vscodeContext = M.listContext(state.root);
    const ws = F.words(query);
    const filtering = !!ws.length || !!projects;
    const pass = (r) => F.matches(r, ws, projects);
    const ready = model.ready.filter(pass);
    const groups = model.groups.map((g) => ({ ...g, rows: g.rows.filter(pass) }));
    const shownGroups = groups.filter((g) => !filtering || g.rows.length);
    const total = groups.reduce((n, g) => n + g.rows.length, 0);

    const parts = [];
    if (!filtering || ready.length) parts.push(section('ready', 'Ready', ready, false, 'Nothing is ready to pick up.'));
    for (const g of shownGroups) parts.push(section(g.status, g.label, g.rows, g.closed));
    const errors = errorsLine(model.errors);
    $summary.textContent = filtering ? `${total} of ${model.groups.reduce((n, g) => n + g.rows.length, 0)} items` : '';
    $list.innerHTML = filtering && !total && !ready.length ? message('search', 'Nothing matches', 'No item matches this filter.', '<button class="btn" data-action="clearFilters">Clear Filters</button>') + errors : errors + parts.join('');
  }

  // ---------- input ----------

  function setQuery(v) {
    query = v;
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
      focusRow(focusables()[0]);
    }
  });
  document.getElementById('clear').addEventListener('click', () => {
    $q.value = '';
    setQuery('');
    $q.focus();
  });

  $projects.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-project]');
    if (!chip || state?.kind !== 'open') return;
    const key = chip.dataset.project;
    projects = key === '*' ? null : F.nextProjects(projects, state.model.projects.map((p) => p.key), key);
    save();
    render();
  });

  app.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]');
    if (action) {
      const a = action.dataset.action;
      if (a === 'clearFilters') {
        projects = null;
        $q.value = '';
        setQuery('');
      } else {
        vscode.postMessage({ type: a });
      }
      return;
    }
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const key = toggle.dataset.toggle;
      const group = state?.kind === 'open' ? state.model.groups.find((g) => g.status === key) : undefined;
      collapsed[key] = !isCollapsed(key, group?.closed);
      save();
      render();
      const header = $list.querySelector(`[data-toggle="${CSS.escape(key)}"]`);
      if (header) {
        header.focus({ preventScroll: true });
        // The user asked for this redraw, unlike a change on disk: a heading scrolled out of view comes back into it.
        reveal(header);
      }
      return;
    }
    const start = e.target.closest('[data-start]');
    if (start) {
      vscode.postMessage({ type: 'startWorker', key: start.dataset.start, root: state.root });
      return;
    }
    const r = e.target.closest('.row[data-key]');
    if (r) vscode.postMessage({ type: 'open', key: r.dataset.key });
  });

  // The menu opens on a row's Start a Worker button too: the keyboard goes to the row, which it comes back to.
  $list.addEventListener('contextmenu', (e) => rowOf(e.target)?.focus({ preventScroll: true }));

  // The browser moves the keyboard for Tab and Shift+Tab, and takes a row under its group's heading for one in view.
  // Only for those keys: a click, or a redraw that gives the focus back, scrolls nothing here.
  let tabbed = false;
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Tab') return;
      tabbed = true;
      // The focus moves before this runs, or not at all.
      setTimeout(() => (tabbed = false));
    },
    true,
  );
  document.addEventListener('focusin', (e) => {
    if (tabbed && $list.contains(e.target)) {
      const row = rowOf(e.target);
      if (row) reveal(row);
      // In a list lower than a row, showing the row can leave its Start a Worker out of sight.
      if (e.target !== row) reveal(e.target);
    }
    tabbed = false;
  });

  $list.addEventListener('keydown', (e) => {
    const row = rowOf(e.target);
    if (row && M.openOnMac(e, row, $list)) return;
    // On a row's Start a Worker, the keys go from its row.
    const onButton = !!row && document.activeElement !== row;
    const el = onButton ? row : document.activeElement;
    const all = focusables();
    const i = all.indexOf(el);
    // Ctrl+Page Up and Down are VS Code's own.
    if (i < 0 || (e.key.startsWith('Page') && (e.ctrlKey || e.metaKey || e.altKey))) return;
    /** The place a page away, by the heights of rows and headings. The row's own heading takes its height off the room. */
    const page = (way) => {
      const room = $list.clientHeight - stuckHeight($list.querySelector('.group-header'));
      let to = i;
      for (let used = el.offsetHeight; all[to + way]; to += way) {
        used += all[to + way].offsetHeight;
        if (used > room) break;
      }
      return all[to === i ? i + way : to];
    };
    let next;
    if (e.key === 'ArrowDown') next = all[i + 1];
    else if (e.key === 'ArrowUp') next = i === 0 ? $q : all[i - 1];
    else if (e.key === 'Home') next = all[0];
    else if (e.key === 'End') next = all[all.length - 1];
    else if (e.key === 'PageDown') next = page(1);
    else if (e.key === 'PageUp') next = page(-1);
    else if (e.key === 'ArrowLeft' && onButton) next = row;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // As in a tree: Left on a row goes to its group's header, Left on an open header closes it, Right opens it.
      const header = el.closest('.group')?.querySelector('.group-header');
      if (!header) return;
      const open = header.getAttribute('aria-expanded') === 'true';
      e.preventDefault();
      if (el !== header) {
        if (e.key === 'ArrowLeft') focusRow(header);
      } else if ((e.key === 'ArrowLeft') === open) {
        header.click();
      }
      return;
    } else return;
    e.preventDefault();
    if (next === $q) $q.focus({ preventScroll: true });
    else focusRow(next);
  });

  $list.addEventListener(
    'scroll',
    () => {
      document.body.classList.toggle('scrolled', $list.scrollTop > 2);
      scroll = $list.scrollTop;
      save();
    },
    { passive: true },
  );

  let restored = false;
  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg?.type === 'state') {
      state = msg.state;
      if (state.kind === 'open') projects = F.keepProjects(projects, state.model.projects.map((p) => p.key));
      if (msg.edited && state.kind === 'open') {
        M.redrawEdited({ list: $list, place, draw, row: '.row', key: msg.edited.key, section: sectionOf });
        document.getElementById('say').textContent = msg.edited.say;
      } else {
        render();
      }
      // The scroll position comes back once, with the first rows after the page loads.
      if (!restored && state.kind === 'open') {
        restored = true;
        $list.scrollTop = scroll;
      }
    } else if (msg?.type === 'reduceMotion') {
      reduceMotion(msg);
    }
  });

  window.SessionsViewKeyboard.report(vscode);

  render();
  vscode.postMessage({ type: 'ready' });
})();
