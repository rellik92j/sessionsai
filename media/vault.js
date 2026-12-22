// The Agent Vault view: renders the rows VaultView posts (already grouped and ordered in the extension host by core's
// rules) and sends a row's key back to open it. Filtering by project and text happens here, on the rows it has.
(function () {
  const vscode = acquireVsCodeApi();
  const F = window.SessionsVaultFilter;
  const saved = vscode.getState() || {};
  /** Group key ('ready' or a status) -> true when collapsed, false when opened; missing keys take the default. */
  const collapsed = saved.collapsed || {};
  let query = saved.query || '';
  /** The projects shown, or null for every project. */
  let projects = Array.isArray(saved.projects) ? saved.projects : null;
  let scroll = saved.scroll || 0;
  let state = null;

  const TYPE_ICONS = { epic: 'rocket', story: 'bookmark', task: 'tasklist', bug: 'bug', subtask: 'list-tree' };
  const PRIORITY_ICONS = { highest: 'arrow-up', high: 'chevron-up', low: 'chevron-down', lowest: 'arrow-down' };
  const STATUS_WORDS = { todo: 'to do', in_progress: 'in progress', in_review: 'in review', blocked: 'blocked', done: 'done', disregard: 'disregarded' };
  const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);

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
    <main id="list" class="list" aria-label="Agent vault items"></main>`;

  const $q = document.getElementById('q');
  const $list = document.getElementById('list');
  const $summary = document.getElementById('summary');
  const $projects = document.getElementById('projects');
  const $toolbar = document.getElementById('toolbar');
  $q.value = query;

  const save = () => vscode.setState({ collapsed, query, projects, scroll });

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const isCollapsed = (key, closed) => (key in collapsed ? collapsed[key] : !!closed);

  // ---------- rendering ----------

  function row(r) {
    const typeIcon = TYPE_ICONS[r.type] || 'circle-outline';
    const prioIcon = PRIORITY_ICONS[r.priority];
    const waiting = r.waitingOn.length
      ? `<span class="waiting" title="${esc(
          `Waiting on:\n${r.waitingOn.map((w) => `${w.key}: ${w.status ? STATUS_WORDS[w.status] || w.status : 'no such item'}`).join('\n')}`,
        )}"><i class="codicon codicon-debug-pause"></i><span>waiting on ${r.waitingOn.length}</span></span>`
      : '';
    const role = r.assignee ? r.assignee.split('@')[0] : '';
    const assignee = r.assignee
      ? `<span class="assignee" title="${esc(`Assignee: ${r.assignee}`)}"><i class="codicon codicon-account"></i><span>${esc(role)}</span></span>`
      : '';
    // A ready item's Start a Worker (SA-438): beside the row, not in it, since a button can't hold another. It shows
    // on hover and on focus, and Tab reaches it from the row.
    const start = r.ready
      ? `<button class="icon-btn start-worker" data-start="${esc(r.key)}" title="${esc(`Start a worker on ${r.key}`)}" aria-label="${esc(`Start a worker on ${r.key}`)}"><i class="codicon codicon-play"></i></button>`
      : '';
    return `<div class="row-wrap${r.ready ? ' has-start' : ''}"><button class="row" data-key="${esc(r.key)}" data-status="${esc(r.status)}" title="${esc(`${r.key}: ${r.summary}`)}">
      <i class="codicon codicon-${typeIcon} type t-${esc(r.type)}" title="${esc(cap(r.type))}"></i>
      <span class="prio p-${esc(r.priority)}" title="${esc(`${cap(r.priority)} priority`)}">${prioIcon ? `<i class="codicon codicon-${prioIcon}"></i>` : ''}</span>
      <span class="key">${esc(r.key)}</span>
      <span class="text">${esc(r.summary)}</span>
      ${waiting}${assignee}
    </button>${start}</div>`;
  }

  /** One collapsible section: its header with the count, and its rows unless collapsed. */
  function section(key, label, icon, rows, closed, emptyText) {
    const shut = isCollapsed(key, closed);
    const body = shut ? '' : rows.length ? rows.map(row).join('') : emptyText ? `<div class="none">${esc(emptyText)}</div>` : '';
    return `<section class="group s-${esc(key)}" data-group="${esc(key)}">
      <button class="group-header" data-toggle="${esc(key)}" aria-expanded="${!shut}">
        <i class="codicon codicon-chevron-${shut ? 'right' : 'down'} twisty"></i>
        <i class="codicon codicon-${icon}"></i>
        <span class="label">${esc(label)}</span>
        <span class="n">${rows.length}</span>
      </button>
      <div class="rows">${body}</div>
    </section>`;
  }

  function renderProjects() {
    const list = state?.kind === 'open' ? state.model.projects : [];
    $projects.hidden = list.length < 2;
    if (list.length < 2) return;
    $projects.innerHTML =
      `<button class="chip" data-project="*" aria-pressed="${!projects}" title="Show items from every project">All</button>` +
      list
        .map((p) => {
          const on = !!projects && projects.includes(p.key);
          const tip = `${p.name} (${p.open} open)${!projects ? ': show only these' : on ? ': stop showing these' : ': show these too'}`;
          return `<button class="chip" data-project="${esc(p.key)}" aria-pressed="${on}" title="${esc(tip)}"><span>${esc(p.key)}</span><span class="n">${p.open}</span></button>`;
        })
        .join('');
  }

  function message(icon, title, body, actions) {
    return `<div class="empty">
      <div class="empty-icon"><i class="codicon codicon-${icon}"></i></div>
      <h3>${esc(title)}</h3>
      <p>${esc(body)}</p>
      ${actions || ''}
    </div>`;
  }

  const SETTING_BUTTON = '<button class="btn" data-action="openSetting"><i class="codicon codicon-gear"></i>Open Setting</button>';

  // ---------- keeping keyboard focus across a redraw ----------

  /**
   * Where the list's focus was when a redraw replaced it while the view did not have focus (say a row was clicked and
   * its item panel took focus, then the vault changed). Put back when the view gets focus again, not before, so a
   * redraw never takes focus from the editor.
   */
  let lostFocus = null;
  /**
   * The row or header in the list that last had focus, while nothing outside the list has taken it since. When the
   * view loses focus, the webview leaves nothing focused in the page, so this is what tells where the focus was.
   */
  let lastFocused = null;

  /** A row by its key and group (a key can show twice, in Ready and in its status) or a group header, with its place in the focus order and its offset from the list's top. */
  function markOf(el) {
    const all = focusables();
    const top = el.getBoundingClientRect().top - $list.getBoundingClientRect().top;
    if (el.dataset.toggle) return { toggle: el.dataset.toggle, index: all.indexOf(el), top };
    if (el.dataset.key) return { key: el.dataset.key, group: el.closest('.group')?.dataset.group, index: all.indexOf(el), top };
    return null;
  }

  /** Where the list's focus is, or was when the view lost focus, so a redraw can find it again; null when it is elsewhere. */
  function focusMark() {
    const el = document.activeElement;
    if (el && el !== document.body) return $list.contains(el) ? markOf(el) : null;
    // Nothing focused while the page has focus: the user put it nowhere (say a click on blank space).
    if (document.hasFocus()) return null;
    if (lastFocused?.isConnected && $list.contains(lastFocused)) return markOf(lastFocused);
    return lostFocus;
  }

  /** The element a mark names in the redrawn list: the same row in the same group, else that key anywhere, else the one now in its place. */
  function findMark(m) {
    if (m.toggle) {
      const header = $list.querySelector(`[data-toggle="${CSS.escape(m.toggle)}"]`);
      if (header) return header;
    } else if (m.key) {
      const key = `.row[data-key="${CSS.escape(m.key)}"]`;
      const row = (m.group && $list.querySelector(`.group[data-group="${CSS.escape(m.group)}"] ${key}`)) || $list.querySelector(key);
      if (row) return row;
    }
    const all = focusables();
    return all.length ? all[Math.min(Math.max(m.index, 0), all.length - 1)] : null;
  }

  /** Focuses what a mark names, scrolling the list so it stays where it was on screen. */
  function restoreFocus(m) {
    const el = findMark(m);
    if (!el) return;
    el.focus({ preventScroll: true });
    if (typeof m.top === 'number') $list.scrollTop += el.getBoundingClientRect().top - $list.getBoundingClientRect().top - m.top;
    reveal(el);
  }

  // The view gets focus back with nothing focused in it: back to the row (or header) it had, redrawn or not.
  window.addEventListener('focus', () => {
    const m = lostFocus;
    lostFocus = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (m) restoreFocus(m);
    else if (lastFocused?.isConnected && $list.contains(lastFocused)) lastFocused.focus({ preventScroll: true });
  });
  // A press of the mouse puts focus where it lands, so the view gets no place from before a redraw back. Restoring one
  // there scrolled the list to that row under the pointer, between the press and the release, and the click landed on
  // another row or on the toolbar: no item opened (SA-458). Capture, so this runs before the window's focus event.
  window.addEventListener('pointerdown', () => (lostFocus = null), true);
  // Focus put anywhere makes an older place moot.
  document.addEventListener('focusin', (e) => {
    lostFocus = null;
    lastFocused = $list.contains(e.target) ? e.target : null;
  });

  /** Redraws the list, keeping the focused row (or header) focused and its place on screen, and the scroll position. */
  function render() {
    const mark = focusMark();
    const top = $list.scrollTop;
    draw();
    $list.scrollTop = top;
    if (!mark) return;
    if (document.hasFocus()) {
      lostFocus = null;
      restoreFocus(mark);
    } else {
      lostFocus = mark;
    }
  }

  function draw() {
    document.getElementById('clear').hidden = !query;
    renderProjects();
    const kind = state?.kind;
    $toolbar.hidden = kind !== 'open';
    if (!state || kind === 'opening') {
      $summary.textContent = '';
      $list.innerHTML = Array.from({ length: 6 }, () => '<div class="row skeleton"><div></div></div>').join('');
      return;
    }
    if (kind === 'none') {
      // The welcome (SA-452): pick the folder in a dialog, or type its path in the setting.
      $list.innerHTML = message(
        'book',
        'No agent vault folder is set',
        'Pick the folder of your agent vault, the one agents track their work in, to see its items here.',
        `<div class="actions"><button class="btn" data-action="pickFolder"><i class="codicon codicon-folder-opened"></i>Pick Vault Folder…</button><button class="btn secondary" data-action="openSetting"><i class="codicon codicon-gear"></i>Open Setting</button></div>`,
      );
      return;
    }
    if (kind === 'refused') {
      $list.innerHTML = message('warning', 'The agent vault is not open', state.reason, SETTING_BUTTON);
      return;
    }
    if (kind === 'failed') {
      $list.innerHTML = message(
        'error',
        'The agent vault could not be opened',
        state.message,
        `<div class="actions"><button class="btn" data-action="retry"><i class="codicon codicon-refresh"></i>Retry</button>${SETTING_BUTTON}</div>`,
      );
      return;
    }
    const model = state.model;
    const ws = F.words(query);
    const filtering = !!ws.length || !!projects;
    const pass = (r) => F.matches(r, ws, projects);
    const ready = model.ready.filter(pass);
    const groups = model.groups.map((g) => ({ ...g, rows: g.rows.filter(pass) }));
    const shownGroups = groups.filter((g) => !filtering || g.rows.length);
    const total = groups.reduce((n, g) => n + g.rows.length, 0);

    const parts = [];
    if (!filtering || ready.length) parts.push(section('ready', 'Ready', 'play-circle', ready, false, 'Nothing is ready to pick up.'));
    for (const g of shownGroups) parts.push(section(g.status, g.label, g.closed ? 'pass' : 'circle-large-outline', g.rows, g.closed));
    const errors = model.errors
      ? `<div class="errors" title="Files in the vault that core could not read. They are left out of every list."><i class="codicon codicon-warning"></i>${model.errors} file${model.errors === 1 ? '' : 's'} could not be read</div>`
      : '';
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
      focusables()[0]?.focus({ preventScroll: true });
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
      $list.querySelector(`[data-toggle="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const start = e.target.closest('[data-start]');
    if (start) {
      vscode.postMessage({ type: 'startWorker', key: start.dataset.start });
      return;
    }
    const r = e.target.closest('.row[data-key]');
    if (r) vscode.postMessage({ type: 'open', key: r.dataset.key });
  });

  /** The rows and group headers, in the order they show. */
  const focusables = () => [...$list.querySelectorAll('.group-header, .row[data-key]')];

  /** Scrolls the list, and nothing else, just far enough to show `el` (see the sidebar's revealInList, SA-69). */
  function reveal(el) {
    const view = $list.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.top < view.top) $list.scrollTop += r.top - view.top;
    else if (r.bottom > view.bottom) $list.scrollTop += r.bottom - view.bottom;
  }

  $list.addEventListener('keydown', (e) => {
    const all = focusables();
    const i = all.indexOf(document.activeElement);
    if (i < 0) return;
    let next;
    if (e.key === 'ArrowDown') next = all[i + 1];
    else if (e.key === 'ArrowUp') next = i === 0 ? $q : all[i - 1];
    else if (e.key === 'Home') next = all[0];
    else if (e.key === 'End') next = all[all.length - 1];
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // As in a tree: Left on a row goes to its group's header, Left on an open header closes it, Right opens it.
      const el = document.activeElement;
      const header = el.closest('.group')?.querySelector('.group-header');
      if (!header) return;
      const open = header.getAttribute('aria-expanded') === 'true';
      e.preventDefault();
      if (el !== header) {
        if (e.key === 'ArrowLeft') header.focus({ preventScroll: true });
      } else if ((e.key === 'ArrowLeft') === open) {
        header.click();
      }
      return;
    } else return;
    e.preventDefault();
    if (next) {
      next.focus({ preventScroll: true });
      if (next !== $q) reveal(next);
    }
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
      render();
      // The scroll position comes back once, with the first rows after the page loads.
      if (!restored && state.kind === 'open') {
        restored = true;
        $list.scrollTop = scroll;
      }
    } else if (msg?.type === 'reduceMotion') {
      const value = msg.value === 'on' || msg.value === 'off' ? msg.value : 'auto';
      document.body.classList.remove('reduce-motion-on', 'reduce-motion-off', 'reduce-motion-auto');
      document.body.classList.add(`reduce-motion-${value}`);
    }
  });

  render();
  vscode.postMessage({ type: 'ready' });
})();
