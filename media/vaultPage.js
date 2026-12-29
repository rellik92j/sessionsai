// What the agent vault's two pages share: the Agent Vault view (vault.js) and the vault's editor tab (vaultTab.js).
// The pieces of a row, the project chips, the states with no vault to show, and keeping the keyboard's place and the
// scroll position while a list is drawn again. Loaded before either, as `window.SessionsVaultPage`.
(function () {
  const TYPE_ICONS = { epic: 'rocket', story: 'bookmark', task: 'tasklist', bug: 'bug', subtask: 'list-tree' };
  const PRIORITY_ICONS = { highest: 'arrow-up', high: 'chevron-up', low: 'chevron-down', lowest: 'arrow-down' };
  const STATUS_WORDS = { todo: 'to do', in_progress: 'in progress', in_review: 'in review', blocked: 'blocked', done: 'done', disregard: 'disregarded' };
  const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ---------- pieces of a row ----------

  /** The items a row waits on, each with its status, one per line. */
  const waitingLines = (r) => `Waiting on:\n${r.waitingOn.map((w) => `${w.key}: ${w.status ? STATUS_WORDS[w.status] || w.status : 'no such item'}`).join('\n')}`;

  /** The "waiting on N" chip, whose tooltip lists each unmet dependency. The view hides `.words` when it is narrow. */
  const waitingChip = (r) =>
    r.waitingOn.length
      ? `<span class="waiting" title="${esc(waitingLines(r))}"><i class="codicon codicon-debug-pause"></i><span><span class="words">waiting on </span>${r.waitingOn.length}</span></span>`
      : '';

  /** A ready item's Start a Worker (SA-438); `attrs` is more attributes for it. */
  const startButton = (r, attrs = '') =>
    r.ready
      ? `<button class="icon-btn start-worker" data-start="${esc(r.key)}"${attrs} title="${esc(`Start a worker on ${r.key}`)}" aria-label="${esc(`Start a worker on ${r.key}`)}"><i class="codicon codicon-play"></i></button>`
      : '';

  /** The project chips: All, then each project with its open items. `chosen` is the projects shown, or null for all. */
  const projectChips = (list, chosen) =>
    `<button class="chip" data-project="*" aria-pressed="${!chosen}" title="Show items from every project">All</button>` +
    list
      .map((p) => {
        const on = !!chosen && chosen.includes(p.key);
        const tip = `${p.name} (${p.open} open)${!chosen ? ': show only these' : on ? ': stop showing these' : ': show these too'}`;
        return `<button class="chip" data-project="${esc(p.key)}" aria-pressed="${on}" title="${esc(tip)}"><span>${esc(p.key)}</span><span class="n">${p.open}</span></button>`;
      })
      .join('');

  /** Draws the project chips in `el`, hidden with fewer than two projects. A chip with the focus keeps it. */
  function drawProjects(el, list, chosen) {
    const active = document.activeElement;
    // Only while the page has the focus, so a redraw never takes it from the editor.
    const on = document.hasFocus() && el.contains(active) ? active.dataset.project : undefined;
    el.hidden = list.length < 2;
    el.innerHTML = el.hidden ? '' : projectChips(list, chosen);
    if (on === undefined) return;
    // All, when the chip's project is gone.
    (el.querySelector(`[data-project="${CSS.escape(on)}"]`) || el.querySelector('[data-project="*"]'))?.focus({ preventScroll: true });
  }

  const errorsLine = (n) =>
    n
      ? `<div class="errors" title="Files in the vault that core could not read. They are left out of every list."><i class="codicon codicon-warning"></i>${n} file${n === 1 ? '' : 's'} could not be read</div>`
      : '';

  // ---------- the states with no vault to show ----------

  function message(icon, title, body, actions) {
    return `<div class="empty">
      <div class="empty-icon"><i class="codicon codicon-${icon}"></i></div>
      <h3>${esc(title)}</h3>
      <p>${esc(body)}</p>
      ${actions || ''}
    </div>`;
  }

  const SETTING_BUTTON = '<button class="btn" data-action="openSetting"><i class="codicon codicon-gear"></i>Open Setting</button>';

  /** What the list shows while the vault is not open (opening, no folder, refused, failed); undefined when it is open. */
  function notOpen(state) {
    switch (state?.kind) {
      case 'open':
        return undefined;
      case 'none':
        // The welcome (SA-452): pick the folder in a dialog, create a vault (SA-499), or type its path in the setting.
        return message(
          'book',
          'No agent vault folder is set',
          'Pick the folder of your agent vault, the one agents track their work in, to see its items here. If you have none yet, create one.',
          `<div class="actions"><button class="btn" data-action="pickFolder"><i class="codicon codicon-folder-opened"></i>Pick Vault Folder…</button><button class="btn secondary" data-action="createVault"><i class="codicon codicon-new-folder"></i>Create Agent Vault…</button><button class="btn secondary" data-action="openSetting"><i class="codicon codicon-gear"></i>Open Setting</button></div>`,
        );
      case 'refused':
        return message('warning', 'The agent vault is not open', state.reason, SETTING_BUTTON);
      case 'failed':
        return message(
          'error',
          'The agent vault could not be opened',
          state.message,
          `<div class="actions"><button class="btn" data-action="retry"><i class="codicon codicon-refresh"></i>Retry</button>${SETTING_BUTTON}</div>`,
        );
      default:
        return Array.from({ length: 6 }, () => '<div class="row skeleton"><div></div></div>').join('');
    }
  }

  /** The host's `reduceMotion` message: VS Code's Reduce Motion as a class on <body>. */
  function reduceMotion(msg) {
    const value = msg.value === 'on' || msg.value === 'off' ? msg.value : 'auto';
    document.body.classList.remove('reduce-motion-on', 'reduce-motion-off', 'reduce-motion-auto');
    document.body.classList.add(`reduce-motion-${value}`);
  }

  // ---------- keeping keyboard focus and the scroll position across a redraw ----------

  /**
   * Keeps the place in `list`, a scroller whose rows (`row`, a selector, each with `data-key`) and group headers
   * (`header`, each with `data-toggle`) sit in `.group[data-group]` sections, while `redraw(draw)` replaces them.
   * `covered(el)` is how many pixels at the list's top something sticky covers `el` with; none when left out.
   * `within` is a selector for a control inside a row that can have the focus too (a row's button), by its row.
   * `around` is one for what holds both, when that control is beside its row rather than in it; the row when left out.
   * `board()` is whether the list shows columns side by side (the vault tab's cards). One scroll position then belongs to
   * every column, so a redraw leaves it as it is rather than follow the focused card, and `reveal` scrolls sideways too.
   * `whenEmpty()` is what gets the focus when a redraw leaves no row or header to have it; nothing when left out.
   */
  function keepPlace({ list, row, header, covered = () => 0, within, around = row, board = () => false, whenEmpty = () => null }) {
    /**
     * Where the list's focus was when a redraw replaced it while the view did not have focus (say a row was clicked and
     * its item panel took focus, then the vault changed). Put back when the view gets focus again, not before, so a
     * redraw never takes focus from the editor. `at` is the scroll position then.
     */
    let lostFocus = null;
    /**
     * The row or header in the list that last had focus, while nothing outside the list has taken it since. When the
     * view loses focus, the webview leaves nothing focused in the page, so this is what tells where the focus was.
     */
    let lastFocused = null;

    /** The rows and group headers, in the order they show. */
    const focusables = () => [...list.querySelectorAll(`${header}, ${row}`)];

    /** How much of `el` shows in the list: 'whole', 'part', or undefined when it is scrolled out of view. */
    function seen(el) {
      const view = list.getBoundingClientRect();
      const top = view.top + covered(el);
      const r = el.getBoundingClientRect();
      if (r.bottom <= top || r.top >= view.bottom) return undefined;
      return r.top >= top - 1 && r.bottom <= view.bottom + 1 ? 'whole' : 'part';
    }

    /**
     * A row by its key and group (a key can show twice, in Ready and in its status) or a group header, with its place
     * in the focus order, its offset from the list's top and how much of it shows.
     */
    function markOf(el) {
      const inner = within && el.closest(within) ? within : undefined;
      const holder = inner && el.closest(around);
      const at = holder && !holder.matches(row) ? holder.querySelector(row) : holder || el;
      if (!at) return null;
      const all = focusables();
      const where = { index: all.indexOf(at), top: at.getBoundingClientRect().top - list.getBoundingClientRect().top, seen: seen(at) };
      if (at.dataset.toggle) return { toggle: at.dataset.toggle, ...where };
      if (at.dataset.key) return { key: at.dataset.key, group: at.closest('.group')?.dataset.group, ...where, ...(inner ? { inner } : {}) };
      return null;
    }

    /** `lostFocus`, no longer to be scrolled to when the list has been scrolled since: that is where the user wants it. */
    const lostMark = () => (lostFocus && lostFocus.at !== list.scrollTop ? { ...lostFocus, seen: undefined } : lostFocus);

    /** Where the list's focus is, or was when the view lost focus, so a redraw can find it again; null when it is elsewhere. */
    function focusMark() {
      const el = document.activeElement;
      if (el && el !== document.body) return list.contains(el) ? markOf(el) : null;
      // Nothing focused while the page has focus: the user put it nowhere (say a click on blank space).
      if (document.hasFocus()) return null;
      if (lastFocused?.isConnected && list.contains(lastFocused)) return markOf(lastFocused);
      return lostMark();
    }

    /**
     * The element a mark names in the redrawn list: the same row in the same group, else that key anywhere, else the one
     * now in its place. A key that shows twice shows in Ready first and then in its status group, whose row it is then:
     * the last one.
     */
    function findMark(m) {
      if (m.toggle) {
        const h = list.querySelector(`[data-toggle="${CSS.escape(m.toggle)}"]`);
        if (h) return h;
      } else if (m.key) {
        const key = `${row}[data-key="${CSS.escape(m.key)}"]`;
        const r = (m.group && list.querySelector(`.group[data-group="${CSS.escape(m.group)}"] ${key}`)) || [...list.querySelectorAll(key)].at(-1);
        if (r) return r;
      }
      const all = focusables();
      return all.length ? all[Math.min(Math.max(m.index, 0), all.length - 1)] : null;
    }

    /** Scrolls the list, and nothing else, just far enough to show `el` (see the sidebar's revealInList, SA-69). */
    function reveal(el) {
      const view = list.getBoundingClientRect();
      const top = view.top + covered(el);
      const r = el.getBoundingClientRect();
      if (r.top < top) list.scrollTop += r.top - top;
      else if (r.bottom > view.bottom) list.scrollTop += r.bottom - view.bottom;
      if (!board()) return;
      // Columns that scroll sideways have a scroll bar along the bottom, over the last of what was just scrolled to.
      const over = Math.min(el.getBoundingClientRect().bottom - (view.top + list.clientHeight), el.getBoundingClientRect().top - top);
      if (over > 0) list.scrollTop += over;
      // A little beside it too, so it does not touch the edge. Too wide to fit, its left side is what shows.
      const gap = 10;
      const right = view.left + list.clientWidth;
      if (r.left < view.left + gap || r.width + 2 * gap > list.clientWidth) list.scrollLeft += r.left - view.left - gap;
      else if (r.right > right - gap) list.scrollLeft += r.right - right + gap;
    }

    /**
     * Focuses what a mark names, scrolling the list so it stays where it was on screen. One that was scrolled out of
     * view gets the focus and nothing scrolls, so a redraw never takes the list from where the user has scrolled it.
     */
    function restoreFocus(m) {
      const el = findMark(m);
      if (!el) {
        whenEmpty()?.focus({ preventScroll: true });
        return;
      }
      // The row's control, when the row still has it.
      ((m.inner && el.dataset.key === m.key && el.closest(around).querySelector(m.inner)) || el).focus({ preventScroll: true });
      if (!m.seen || board()) return;
      if (typeof m.top === 'number') list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top - m.top;
      if (m.seen === 'whole') reveal(el);
    }

    // The view gets focus back with nothing focused in it: back to the row (or header) it had, redrawn or not.
    window.addEventListener('focus', () => {
      const m = lostMark();
      lostFocus = null;
      if (document.activeElement && document.activeElement !== document.body) return;
      if (m) restoreFocus(m);
      else if (lastFocused?.isConnected && list.contains(lastFocused)) lastFocused.focus({ preventScroll: true });
    });
    // A press of the mouse puts focus where it lands, so the view gets no place from before a redraw back. Restoring one
    // there scrolled the list to that row under the pointer, between the press and the release, and the click landed on
    // another row or on the toolbar: no item opened (SA-458). Capture, so this runs before the window's focus event.
    window.addEventListener('pointerdown', () => (lostFocus = null), true);
    // Focus put anywhere makes an older place moot.
    document.addEventListener('focusin', (e) => {
      lostFocus = null;
      lastFocused = list.contains(e.target) ? e.target : null;
    });

    /**
     * Redraws the list, keeping the focused row (or header) focused and its place on screen, and the scroll position.
     * `moved(mark)` gives the mark to go to instead of the focused one's, once the list is drawn; the same when left out.
     */
    function redraw(draw, moved = (mark) => mark) {
      const mark = focusMark();
      const top = list.scrollTop;
      const left = list.scrollLeft;
      draw();
      list.scrollTop = top;
      list.scrollLeft = left;
      if (mark) place(moved(mark));
    }

    /** Puts the focus where `mark` says: now when the page has focus, otherwise once it gets it. */
    function place(mark) {
      if (document.hasFocus()) {
        lostFocus = null;
        restoreFocus(mark);
      } else {
        lostFocus = { ...mark, at: list.scrollTop };
      }
    }

    return { focusables, findMark, markOf, place, redraw, reveal, seen };
  }

  window.SessionsVaultPage = { TYPE_ICONS, PRIORITY_ICONS, STATUS_WORDS, cap, esc, waitingLines, waitingChip, startButton, drawProjects, errorsLine, message, notOpen, reduceMotion, keepPlace };
})();
