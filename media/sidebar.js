// Sidebar webview: renders the session list posted by SidebarView and sends user actions back.
(function () {
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  /** Group key -> true when collapsed. Missing keys fall back to the extension's default. */
  const collapsed = saved.collapsed || {};
  /** The same for a search, which starts with every group open and leaves `collapsed` as it was. Emptied when it ends. */
  let collapsedInSearch = saved.collapsedInSearch || {};
  let query = saved.query || '';
  let state = null;
  /**
   * Latest results from the extension, which does the matching (query syntax, card text and transcripts):
   * the query they answer, matching session ids, transcript snippets by id, how each session is linked to the items
   * its vault: terms name (by id), and the words to highlight.
   */
  let search = { query: '', ids: null, snippets: {}, vault: {}, highlight: [] };

  const LIVE_MS = 3 * 60 * 1000;

  /** Search syntax shown in the filter help: [what gets inserted, what it does], both already HTML-safe. */
  const SEARCH_FILTERS = [
    ['&quot;&quot;', 'Exact phrase, typed between the quotes'],
    ['-', 'Leave out the word that follows'],
    ['OR', 'Either the word before or after'],
    ['file:', 'Changed a file with this in its path'],
    ['skill:', 'Used a skill with this in its name'],
    ['source:', 'From claude, copilot or chat, among the sources shown'],
    ['has:commits', 'Made git commits'],
    ['has:pr', 'Opened a pull request'],
    ['has:edits', 'Changed files'],
    ['vault:', 'Linked to this agent vault item, as in vault:SA-12'],
  ];

  const app = document.getElementById('app');
  app.innerHTML = `
    <header class="toolbar">
      <label class="search">
        <i class="codicon codicon-search"></i>
        <input id="q" type="text" placeholder="Search sessions and transcripts" spellcheck="false" aria-label="Search sessions and transcripts" />
        <button class="icon-btn clear" id="clear" title="Clear (Esc)" aria-label="Clear search"><i class="codicon codicon-close"></i></button>
        <button class="icon-btn" id="help-toggle" title="Search filters" aria-label="Search filters" aria-expanded="false" aria-controls="search-help"><i class="codicon codicon-question"></i></button>
      </label>
      <div class="search-help" id="search-help" hidden>
        <p>Click a filter to add it to the search.</p>
        <ul>
          ${SEARCH_FILTERS.map(([insert, desc]) => `<li><button data-insert="${insert}"><code>${insert}</code></button><span>${desc}</span></li>`).join('')}
        </ul>
        <p class="note">file:, skill: and has: are for Claude Code and Copilot CLI sessions. Start one with - for the opposite: -has:pr. vault: needs an agent vault folder set.</p>
      </div>
      <div class="controls">
        <div class="segmented" role="radiogroup" aria-label="Group sessions by">
          <button role="radio" data-group="project" title="Group by project"><i class="codicon codicon-folder"></i><span>Projects</span></button>
          <button role="radio" data-group="date" title="Group by date"><i class="codicon codicon-history"></i><span>Recent</span></button>
        </div>
        <button class="chip" id="ws" title="Only show sessions from the folders open in this window"><i class="codicon codicon-filter"></i><span>Workspace</span></button>
        <span class="spacer"></span>
        <button class="icon-btn" id="refresh" title="Refresh" aria-label="Refresh"><i class="codicon codicon-refresh"></i></button>
      </div>
      <div class="sources" id="sources" role="group" aria-label="Show sessions from" hidden></div>
      <div class="summary" id="summary"></div>
    </header>
    <main id="list" class="list" role="list" aria-label="Sessions"></main>`;

  const $q = document.getElementById('q');
  const $list = document.getElementById('list');
  const $summary = document.getElementById('summary');
  const $sources = document.getElementById('sources');
  $q.value = query;

  const save = () => vscode.setState({ collapsed, collapsedInSearch, query });

  // ---------- helpers ----------

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const searching = () => !!query.trim();

  /** Words/phrases to highlight for the current query (the last results' until new ones arrive). */
  const words = () => (searching() ? search.highlight : []);

  /** Escapes text and wraps search matches in <mark>. */
  function hl(text, toks) {
    text = String(text ?? '');
    if (!toks.length) return esc(text);
    // Spaces in a phrase match any whitespace, as in the extension's matching.
    const pattern = (t) => t.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const re = new RegExp('(' + toks.map(pattern).join('|') + ')', 'gi');
    return text
      .split(re)
      .map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part)))
      .join('');
  }

  function relative(t, now) {
    const sec = Math.round((now - t) / 1000);
    if (sec < 45) return 'now';
    const min = Math.round(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr}h`;
    const day = Math.round(hr / 24);
    if (day < 7) return `${day}d`;
    const d = new Date(t);
    const sameYear = d.getFullYear() === new Date(now).getFullYear();
    return d.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short' });
  }

  const fullDate = (t) =>
    new Date(t).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  function initials(label) {
    const words = String(label).split(/[\s\-_.]+/).filter(Boolean);
    const s = words.length > 1 ? words[0][0] + words[1][0] : String(label).slice(0, 2);
    return s.toUpperCase();
  }

  // While new results are on their way, the previous ones keep filtering the list.
  function matches(s) {
    return !searching() || !search.ids || search.ids.has(s.id);
  }

  /** Asks the extension to search for the current query. */
  function requestSearch() {
    if (searching()) vscode.postMessage({ type: 'search', query });
  }

  /** Changes the query. The results kept no longer answer it, even if they once answered the same words. */
  function setQuery(value) {
    if (value !== query) search.query = null;
    query = value;
  }

  const searchPending = () => searching() && search.query !== query;

  const DATE_ICONS = { Today: 'calendar', Yesterday: 'history', 'Previous 7 Days': 'history', 'Previous 30 Days': 'history', Older: 'archive' };

  // ---------- rendering ----------

  const CONTEXT_SHOWN = 0.5;
  const CONTEXT_WARN = 0.8;

  function money(usd) {
    if (usd >= 1000) return `$${(usd / 1000).toFixed(1)}k`;
    return `$${usd.toFixed(usd >= 100 ? 0 : 2)}`;
  }

  /** Minutes (or hours) left on the prompt cache, or '' once it has expired. */
  function cacheLeft(expires, now) {
    const min = Math.ceil((expires - now) / 60000);
    if (min <= 0) return '';
    return min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}` : `${min}m`;
  }

  // To keep cards light, only what helps decide what to do next: the cost, the context once it is filling up
  // (time to continue in a new session), and the prompt cache while it is still warm (resuming now is cheap).
  function statTags(s, now) {
    const tags = [];
    // A Copilot CLI session's cost is an estimate from the AI credits its log records, not Claude API prices.
    const copilot = s.source === 'copilot-cli';
    if (s.cost >= 0.01) {
      const about = copilot ? 'Estimated cost, from the AI credits Copilot CLI logged (1 AI credit = $0.01), subagents included' : 'Cost at Claude API prices, subagents included';
      tags.push(`<span class="tag" title="${about}"><i class="codicon codicon-credit-card"></i>${money(s.cost)}</span>`);
    }
    if (s.context >= CONTEXT_SHOWN) {
      const pct = Math.round(s.context * 100);
      tags.push(
        `<span class="tag ctx${s.context >= CONTEXT_WARN ? ' warn' : ''}" title="Context window ${pct}% full at the last request"><i class="codicon codicon-pie-chart"></i>${pct}%</span>`,
      );
    }
    const left = s.cacheExpires ? cacheLeft(s.cacheExpires, now) : '';
    if (left && s.keptWarm) {
      const why =
        s.keptWarm.state === 'waiting'
          ? ' Waiting on another window’s refresh.'
          : s.keptWarm.state === 'watching'
            ? ' The last refresh failed; watching for another window’s.'
            : '';
      tags.push(
        `<span class="tag cache kept-warm" data-expires="${s.cacheExpires}" title="Prompt cache kept warm ${esc(s.keptWarm.summary)}. A short refresh before each expiry keeps it warm, so resuming reads the context instead of writing it again.${why}"><i class="codicon codicon-flame"></i><span>kept warm · ${left}</span></span>`,
      );
    } else if (left) {
      tags.push(
        `<span class="tag cache" data-expires="${s.cacheExpires}" title="Prompt cache still warm: resuming before it expires reuses it at the cheaper cache-read price"><i class="codicon codicon-watch"></i><span>${left}</span></span>`,
      );
    }
    return tags;
  }

  const VAULT_STATUS = {
    todo: ['circle-large-outline', 'To do'],
    in_progress: ['play-circle', 'In progress'],
    in_review: ['eye', 'In review'],
    blocked: ['debug-pause', 'Blocked'],
    done: ['pass', 'Done'],
    disregard: ['circle-slash', 'Disregarded'],
  };

  /**
   * The agent vault item the session worked on (SA-437), as a tag with its status's icon and its key, which opens the
   * item; or, for a session whose subagent runs worked on items, "N items", which opens a picker of them.
   */
  function vaultTag(s) {
    if (s.vault) {
      const [icon, word] = VAULT_STATUS[s.vault.status] || ['circle-outline', s.vault.status];
      const more = s.vault.more > 0 ? ` +${s.vault.more}` : '';
      const tip = `Agent vault item ${s.vault.key}: ${s.vault.summary} (${word})${s.vault.more > 0 ? `, and ${s.vault.more} more: right-click for them all` : ''}. Open it`;
      return `<button class="tag vault s-${esc(s.vault.status)}" data-action="openVaultItem" title="${esc(tip)}"><i class="codicon codicon-${icon}"></i>${esc(s.vault.key)}${more}</button>`;
    }
    if (s.vaultRuns) {
      const n = s.vaultRuns;
      return `<button class="tag vault-runs" data-action="pickVaultItem" title="Its subagent runs worked on ${n} agent vault item${n === 1 ? '' : 's'}. Pick one to open"><i class="codicon codicon-tasklist"></i>${n} item${n === 1 ? '' : 's'}</button>`;
    }
    return '';
  }

  /** For a fork (SA-733): which session it came from. It opens that one, unless that one's log is gone. */
  function forkTag(s) {
    if (!s.fork) return '';
    const inside = `<i class="codicon codicon-repo-forked"></i><span>${esc(s.fork.text)}</span>`;
    return s.fork.opens
      ? `<button class="tag fork" data-action="openForkOrigin" title="${esc(s.fork.tip)}">${inside}</button>`
      : `<span class="tag fork" title="${esc(s.fork.tip)}">${inside}</span>`;
  }

  /**
   * While a vault:KEY search shows the row (SA-456): whether the session worked on the item or only touched it. A row
   * whose own item tag already names the key needs no second one for working on it.
   */
  function vaultMatchTags(s) {
    if (!searching()) return '';
    return (search.vault[s.id] || [])
      .filter((m) => m.role === 'touched' || !(s.vault && s.vault.key === m.key))
      .map((m) =>
        m.role === 'touched'
          ? `<span class="tag vault-match touched" title="Wrote to agent vault item ${esc(m.key)} without working on it, as an orchestrator or a reviewer does"><i class="codicon codicon-eye"></i>touched ${esc(m.key)}</span>`
          : `<span class="tag vault-match owned" title="This session or one of its subagent runs worked on agent vault item ${esc(m.key)}"><i class="codicon codicon-tasklist"></i>worked on ${esc(m.key)}</span>`,
      )
      .join('');
  }

  function renderCard(s, showProject, toks, now) {
    const live = now - s.lastTime < LIVE_MS;
    const info = state.sourceInfo[s.source] || state.sourceInfo.claude;
    const claude = s.source === 'claude';
    const ctx = JSON.stringify({
      webviewSection: 'session',
      sessionKey: s.id,
      sessionSource: s.source,
      sessionHasPr: !!s.prNumber,
      // Keep Prompt Cache Warm… while the cache is warm enough to start (updateTimes drops it once it is not), and
      // Stop Keeping Warm while it is kept warm.
      sessionCanKeepWarm: !!s.canKeepWarm && (s.keepWarmOfferUntil === undefined || now < s.keepWarmOfferUntil),
      sessionKeptWarm: !!s.keptWarm,
      // Open Vault Item… while the session or its runs worked on an agent vault item (SA-437).
      sessionVaultItems: !!(s.vault || s.vaultRuns),
      preventDefaultContextMenuItems: true,
    });
    const meta = [
      // Open in another Claude Code process right now: resuming or chatting would put a second one on it.
      s.live
        ? `<span class="tag live-elsewhere${s.live.busy ? ' busy' : ''}" title="${esc(s.live.label)}. Another Claude Code process has this session open; resuming it here as well asks first."><i class="codicon codicon-broadcast"></i>${esc(s.live.label)}</span>`
        : '',
      // Which tool the session is from, once there is more than one to tell apart.
      state.sources.length ? `<span class="tag source ${esc(s.source)}" title="${esc(info.label)}"><i class="codicon codicon-${esc(info.icon)}"></i>${esc(info.short)}</span>` : '',
      showProject ? `<span class="tag project" style="--hue:${s.hue}"><span class="swatch"></span>${hl(s.project, toks)}</span>` : '',
      s.agent ? `<span class="tag agent" title="Agent"><i class="codicon codicon-hubot"></i>${hl(s.agent, toks)}</span>` : '',
      s.branch ? `<span class="tag" title="Git branch"><i class="codicon codicon-git-branch"></i>${hl(s.branch, toks)}</span>` : '',
      `<span class="tag" title="${s.prompts} prompt${s.prompts === 1 ? '' : 's'}${s.peers ? `, ${s.peers} message${s.peers === 1 ? '' : 's'} from other ${s.source === 'copilot-cli' ? 'agents' : 'sessions'}` : ''}"><i class="codicon codicon-comment"></i>${s.prompts + s.peers}</span>`,
      s.prNumber
        ? `<button class="tag pr" data-action="openPr" title="Open pull request ${esc(s.prRepository || '')}#${s.prNumber}"><i class="codicon codicon-git-pull-request"></i>#${s.prNumber}</button>`
        : '',
      forkTag(s),
      vaultTag(s),
      vaultMatchTags(s),
      ...statTags(s, now),
    ].join('');
    return `
      <div class="card${live ? ' is-live' : ''}" role="listitem" tabindex="-1" data-id="${esc(s.id)}"${s.canKeepWarm && s.keepWarmOfferUntil ? ` data-keep-warm-until="${s.keepWarmOfferUntil}"` : ''} data-vscode-context='${esc(ctx)}'>
        <div class="card-head">
          ${live ? '<span class="live" title="Active in the last few minutes"></span>' : ''}
          <div class="title">${hl(s.title, toks)}</div>
          <time data-t="${s.lastTime}" title="${esc(fullDate(s.lastTime))}">${relative(s.lastTime, now)}</time>
        </div>
        ${excerptHtml(s, toks)}
        <div class="meta">${meta}</div>
        <div class="card-actions">
          <button class="icon-btn accent" data-action="resume" title="${esc(info.resumeTitle)} (Ctrl+Enter)"><i class="codicon codicon-${s.source === 'vscode-chat' ? 'chat-sparkle' : 'play'}"></i></button>
          <button class="icon-btn" data-action="continueInNewSession" title="${esc((state.continueTitles || {})[s.source] || 'Continue in a new session, with a handoff of where this one left off')}"><i class="codicon codicon-arrow-circle-right"></i></button>
          ${claude && state.hasClaudeCode ? '<button class="icon-btn" data-action="openInClaudeCode" title="Open in Claude Code chat"><i class="codicon codicon-comment-discussion"></i></button>' : ''}
          <button class="icon-btn" data-action="openTranscript" title="Read transcript (Enter)"><i class="codicon codicon-book"></i></button>
          <button class="icon-btn" data-action="copyId" title="Copy session ID"><i class="codicon codicon-copy"></i></button>
        </div>
      </div>`;
  }

  // When the card itself doesn't explain the match, show where the transcript matched instead of the latest prompt.
  function excerptHtml(s, toks) {
    const snippet = searching() && search.snippets[s.id];
    if (snippet) {
      return `<div class="excerpt transcript-match" title="Found in the transcript"><i class="codicon codicon-quote"></i>${hl(snippet, toks)}</div>`;
    }
    return s.excerpt ? `<div class="excerpt">${hl(s.excerpt, toks)}</div>` : '';
  }

  const isClosed = (g) => (searching() ? !!collapsedInSearch[g.key] : collapsed[g.key] ?? !g.expanded);

  function renderGroup(g, toks, now) {
    const sessions = g.sessions.filter(matches);
    if (!sessions.length) return '';
    const isCollapsed = isClosed(g);
    const avatar =
      g.kind === 'project'
        ? `<span class="avatar" style="--hue:${g.hue}">${esc(initials(g.label))}</span>`
        : `<span class="avatar date"><i class="codicon codicon-${DATE_ICONS[g.label] || 'calendar'}"></i></span>`;
    return `
      <section class="group${isCollapsed ? ' collapsed' : ''}" data-key="${esc(g.key)}">
        <button class="group-header" aria-expanded="${!isCollapsed}" title="${esc(g.path || g.label)}"${
          g.path
            ? ` data-vscode-context='${esc(JSON.stringify({ webviewSection: 'project', projectPath: g.path, preventDefaultContextMenuItems: true }))}'`
            : ''
        }>
          <i class="codicon codicon-chevron-right chevron"></i>
          ${avatar}
          <span class="group-text">
            <span class="group-label">${esc(g.label)}</span>
            ${g.path ? `<span class="group-path">${esc(g.path)}</span>` : ''}
          </span>
          <span class="count">${sessions.length}</span>
        </button>
        <div class="cards">${isCollapsed ? '' : sessions.map((s) => renderCard(s, g.kind === 'date', toks, now)).join('')}</div>
      </section>`;
  }

  function emptyState(icon, title, body, action) {
    return `
      <div class="empty">
        <div class="empty-icon"><i class="codicon codicon-${icon}"></i></div>
        <h3>${esc(title)}</h3>
        <p>${esc(body)}</p>
        ${action || ''}
      </div>`;
  }

  /**
   * Source chips work as a filter: with everything shown, clicking a source shows just that one; clicking another adds
   * it; clicking a chosen one removes it, and removing the last one (or choosing them all) goes back to everything.
   * Returns the sources to show, or null for all of them.
   */
  function nextSources(chips, id) {
    const all = chips.every((x) => x.on);
    const chosen = chips.filter((x) => x.on).map((x) => x.id);
    if (all) return [id];
    const next = chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id];
    return next.length === 0 || next.length === chips.length ? null : next;
  }

  /** The source chips: All, then one per source with its session count. While all are shown, only All is lit. */
  function renderSources() {
    const list = state?.sources || [];
    $sources.hidden = !list.length;
    if (!list.length) return;
    const all = list.every((x) => x.on);
    $sources.innerHTML =
      `<button class="chip" data-source="*" aria-pressed="${all}" title="Show sessions from every source">All</button>` +
      list
        .map(
          (x) =>
            `<button class="chip" data-source="${esc(x.id)}" aria-pressed="${!all && x.on}" title="${esc(x.title)}${all ? ': show only these' : x.on ? ': stop showing these' : ': show these too'}"><i class="codicon codicon-${esc(x.icon)}"></i><span>${esc(x.label)}</span><span class="n">${x.count}</span></button>`,
        )
        .join('');
  }

  function render() {
    if (!searching()) collapsedInSearch = {};
    renderSources();
    document.querySelectorAll('[data-group]').forEach((b) => {
      const on = state && b.dataset.group === state.groupBy;
      b.classList.toggle('active', !!on);
      b.setAttribute('aria-checked', String(!!on));
    });
    const ws = document.getElementById('ws');
    ws.setAttribute('aria-pressed', String(!!state?.workspaceOnly));
    document.getElementById('clear').hidden = !query;

    if (!state || !state.loaded) {
      $summary.textContent = '';
      $list.innerHTML = Array.from({ length: 5 }, () => '<div class="card skeleton"><div></div><div></div><div></div></div>').join('');
      return;
    }

    const toks = words();
    const now = Date.now();
    const html = state.groups.map((g) => renderGroup(g, toks, now)).join('');
    const shown = state.groups.reduce((n, g) => n + g.sessions.filter(matches).length, 0);
    const projects = new Set(state.groups.flatMap((g) => g.sessions.map((s) => s.projectPath.toLowerCase()))).size;
    $summary.textContent = searching()
      ? `${shown} of ${state.total} sessions`
      : `${state.total} session${state.total === 1 ? '' : 's'} · ${projects} project${projects === 1 ? '' : 's'}`;

    if (state.hiddenBySource) {
      $list.innerHTML = emptyState(
        'filter',
        'Nothing from these sources',
        'Your sessions are from the sources that are switched off.',
        '<button class="btn" id="all-sources">Show all sources</button>',
      );
    } else if (state.hiddenByFilter) {
      $list.innerHTML = emptyState(
        'filter',
        'Nothing in this workspace',
        'None of your sessions were started in the folders open in this window.',
        '<button class="btn" id="show-all">Show all projects</button>',
      );
    } else if (state.total === 0) {
      $list.innerHTML = emptyState(
        'comment-discussion',
        'No sessions yet',
        'Run claude or copilot in a terminal, or chat in VS Code, and your sessions will show up here automatically.',
      );
    } else if (!html && searchPending()) {
      // Transcript results are on their way; avoid flashing "No matches".
      $list.innerHTML = '';
    } else if (!html && /(^|\s)vault:\S/i.test(query)) {
      $list.innerHTML = emptyState(
        'search',
        'No matches',
        `Nothing matches “${query}”. vault: finds the sessions linked to an agent vault item, which needs the agent vault folder set.`,
      );
    } else if (!html) {
      $list.innerHTML = emptyState('search', 'No matches', `Nothing matches “${query}”. Try fewer words, or check the quotes and minus signs.`);
    } else {
      $list.innerHTML = html;
    }
    ensureFocusable();
  }

  const cardOf = (id) => $list.querySelector(`.card[data-id="${CSS.escape(id)}"]`);

  const headerOf = (key) => $list.querySelector(`.group[data-key="${CSS.escape(key)}"] > .group-header`);

  /**
   * While the mouse button is down, a redraw waits for its release: it would take away the element pressed, and the
   * browser makes no click of a press and a release on two elements. Not longer than PRESS_MS, as the page hears nothing
   * of a release outside the view.
   */
  const PRESS_MS = 3000;
  let pressed = false;
  let redrawDue = false;
  let pressTimer;
  function released() {
    clearTimeout(pressTimer);
    pressed = false;
    // The click comes right after the release, in the same task.
    setTimeout(() => redrawDue && redraw());
  }
  window.addEventListener(
    'pointerdown',
    () => {
      clearTimeout(pressTimer);
      pressed = true;
      pressTimer = setTimeout(released, PRESS_MS);
    },
    true,
  );
  window.addEventListener('pointerup', released, true);

  /** The user is in the search box, so no press on the list is under way: draws at once what waited for its release. */
  function endPress() {
    clearTimeout(pressTimer);
    pressed = false;
    if (redrawDue) redraw();
  }

  /** Draws the list again, and keeps the keyboard on the card or group header that has it. */
  function redraw() {
    redrawDue = pressed;
    if (pressed) return;
    const focused = document.activeElement;
    const focusedId = focused?.closest?.('.card')?.dataset.id;
    const focusedKey = focused?.closest?.('.group-header')?.parentElement.dataset.key;
    const askedFrom = returnTo;
    render();
    const el = focusedId ? cardOf(focusedId) : focusedKey !== undefined && headerOf(focusedKey);
    if (el) {
      navItems().forEach((n) => (n.tabIndex = -1));
      el.tabIndex = 0;
      el.focus({ preventScroll: true });
    }
    // The focus above is not the user's. Gone from the list: the keyboard must not go to it when it comes back later, for
    // another reason.
    returnTo = askedFrom && cardOf(askedFrom) ? askedFrom : null;
    if (openWhenAnswered) openFirstResult();
  }

  /** Roving tabindex: exactly one card/header is in the tab order. */
  function ensureFocusable() {
    const items = navItems();
    if (items.length && !items.some((el) => el.tabIndex === 0)) {
      items[0].tabIndex = 0;
    }
  }

  const navItems = () => Array.from($list.querySelectorAll('.group-header, .card:not(.skeleton)'));

  function moveFocus(from, delta) {
    const items = navItems();
    const i = items.indexOf(from);
    const next = items[Math.max(0, Math.min(items.length - 1, i + delta))];
    if (next && next !== from) {
      items.forEach((el) => (el.tabIndex = -1));
      next.tabIndex = 0;
      next.focus({ preventScroll: true });
      revealInList(next);
    }
  }

  /**
   * Scrolls the list, and nothing else, just far enough to show `el`. Not `scrollIntoView` (nor a scrolling `focus()`):
   * those scroll every scrollable box up through the frames, VS Code's own box around this webview among them, and that
   * box left a few pixels scrolled makes clicks into the view now and then miss the page (SA-69).
   */
  function revealInList(el) {
    const view = $list.getBoundingClientRect();
    // A card's own group header sticks to the top of the list and covers whatever scrolls up under it, except in a very
    // short list, where it scrolls away with the cards (sidebar.css).
    const own = el.classList.contains('card') ? el.closest('.group')?.querySelector('.group-header') : null;
    const header = own && getComputedStyle(own).position === 'sticky' ? own : null;
    const edge = view.top + $list.clientTop;
    // The header sticks inside the list's padding, so its bottom is the padding plus its own height below the edge.
    const top = header ? edge + (parseFloat(getComputedStyle($list).paddingTop) || 0) + header.getBoundingClientRect().height : edge;
    const bottom = edge + $list.clientHeight;
    const r = el.getBoundingClientRect();
    if (r.top < top && r.bottom > bottom) return; // taller than the list and already across it
    if (r.top < top) $list.scrollTop += r.top - top;
    else if (r.bottom > bottom) $list.scrollTop += Math.min(r.bottom - bottom, r.top - top);
  }

  function updateTimes() {
    const now = Date.now();
    $list.querySelectorAll('time[data-t]').forEach((el) => {
      el.textContent = relative(Number(el.dataset.t), now);
      if (now - Number(el.dataset.t) < LIVE_MS) return;
      const card = el.closest('.card.is-live');
      card?.classList.remove('is-live');
      card?.querySelector('.live').remove();
    });
    $list.querySelectorAll('.tag.cache[data-expires]').forEach((el) => {
      const left = cacheLeft(Number(el.dataset.expires), now);
      if (left) el.lastElementChild.textContent = el.classList.contains('kept-warm') ? `kept warm · ${left}` : left;
      else el.remove();
    });
    // Too close to the expiry for keep-warm to start: the right-click menu stops offering it.
    $list.querySelectorAll('.card[data-keep-warm-until]').forEach((el) => {
      if (now < Number(el.dataset.keepWarmUntil)) return;
      try {
        el.dataset.vscodeContext = JSON.stringify({ ...JSON.parse(el.dataset.vscodeContext), sessionCanKeepWarm: false });
      } catch {
        // A context that does not parse is left alone: the menu's own check refuses a cold cache anyway.
      }
      delete el.dataset.keepWarmUntil;
    });
  }

  // ---------- events ----------

  /** What a card's button or key runs that can open a picker or a question first. */
  const CAN_ASK = new Set(['resume', 'continueInNewSession', 'openInClaudeCode', 'openVaultItem', 'pickVaultItem']);
  const run = (command, id, keepOpen = false) => {
    if (CAN_ASK.has(command)) returnTo = id;
    vscode.postMessage({ type: 'run', command, id, highlight: command === 'openTranscript' ? words() : undefined, keepOpen });
  };

  $list.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]');
    const card = e.target.closest('.card');
    if (e.target.closest('#show-all')) {
      vscode.postMessage({ type: 'setWorkspaceOnly', value: false });
      return;
    }
    if (e.target.closest('#all-sources')) {
      setSources(null);
      return;
    }
    const header = e.target.closest('.group-header');
    if (header) {
      const key = header.parentElement.dataset.key;
      const group = state.groups.find((g) => g.key === key);
      const nowCollapsed = !header.parentElement.classList.contains('collapsed');
      (searching() ? collapsedInSearch : collapsed)[key] = nowCollapsed;
      save();
      // Render the cards lazily on expand, and drop them on collapse, as render() does for a collapsed group. Hidden cards
      // left in the list would still be arrow-key steps that cannot take focus, so ArrowDown stopped at this header (SA-102).
      header.parentElement.querySelector('.cards').innerHTML =
        !nowCollapsed && group
          ? group.sessions
              .filter(matches)
              .map((s) => renderCard(s, group.kind === 'date', words(), Date.now()))
              .join('')
          : '';
      header.parentElement.classList.toggle('collapsed', nowCollapsed);
      header.setAttribute('aria-expanded', String(!nowCollapsed));
      return;
    }
    if (!card) return;
    if (action) {
      e.stopPropagation();
      run(action.dataset.action, card.dataset.id);
    } else {
      run('openTranscript', card.dataset.id);
    }
  });

  // Like VS Code's explorer: a click previews the transcript in the shared tab, a double-click keeps it open.
  $list.addEventListener('dblclick', (e) => {
    const card = e.target.closest('.card');
    if (card && !e.target.closest('[data-action], .group-header')) {
      run('openTranscript', card.dataset.id, true);
    }
  });

  $list.addEventListener('keydown', (e) => {
    const item = e.target.closest('.group-header, .card');
    if (!item) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveFocus(item, 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (navItems()[0] === item) $q.focus();
      else moveFocus(item, -1);
    } else if (e.key === 'Enter' && item.classList.contains('card') && !e.target.closest('button')) {
      e.preventDefault();
      run(e.ctrlKey || e.metaKey ? 'resume' : 'openTranscript', item.dataset.id);
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && item.classList.contains('group-header')) {
      const isCollapsed = item.parentElement.classList.contains('collapsed');
      if ((e.key === 'ArrowLeft') !== isCollapsed) item.click();
    }
  });

  $list.addEventListener('focusin', (e) => {
    const item = e.target.closest('.group-header, .card');
    if (item) {
      navItems().forEach((el) => (el.tabIndex = el === item ? 0 : -1));
    }
  });

  /**
   * The card whose right-click menu was opened (SA-528), or whose own button or key can open a picker or a question (SA-542),
   * until a press in the page or a focus on something else there. Those take the focus off the card, so when the view gets
   * the keyboard back nothing in the page would have it. The card's own focus keeps it, as a second question can follow.
   */
  let returnTo = null;
  $list.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.card');
    card?.focus({ preventScroll: true });
    returnTo = card?.dataset.id ?? null;
  });
  document.addEventListener('focusin', (e) => {
    if (e.target.closest('.card')?.dataset.id !== returnTo) returnTo = null;
  });
  window.addEventListener('pointerdown', () => (returnTo = null), true);
  window.addEventListener('focus', () => {
    if (returnTo && document.activeElement === document.body) cardOf(returnTo)?.focus({ preventScroll: true });
  });

  let searchTimer;
  /** Searches for what the box says now. The list may wait for a release to be redrawn: `endPress` first to read it after. */
  function searchBox() {
    clearTimeout(searchTimer);
    setQuery($q.value);
    save();
    requestSearch();
    redraw();
  }

  /**
   * Enter was pressed before the box's own results were in: their first one opens once they are (SA-758). The keyboard
   * stays in the box until then. Typing, Escape, or the focus going elsewhere, in the page or out of it, takes the Enter back.
   */
  let openWhenAnswered = false;
  function openFirstResult() {
    openWhenAnswered = !state?.loaded || searchPending();
    if (openWhenAnswered) return;
    // From the results, not from the list, which may be an older one. A group closed during the search comes last.
    const found = state.groups.filter((g) => g.sessions.some(matches));
    const group = found.find((g) => !isClosed(g)) ?? found[0];
    if (group) run('openTranscript', group.sessions.find(matches).id);
  }
  document.addEventListener('focusin', (e) => {
    if (e.target !== $q) openWhenAnswered = false;
  });
  window.addEventListener('blur', () => (openWhenAnswered = false));

  $q.addEventListener('input', () => {
    openWhenAnswered = false;
    // Here and not when the timer fires: a press on a card may have begun by then.
    endPress();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(searchBox, 60);
  });
  $q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $q.value) {
      e.stopPropagation();
      openWhenAnswered = false;
      $q.value = '';
      query = '';
      save();
      render();
    } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
      if (e.key === 'Enter') openWhenAnswered = false; // this one opens the result, not the redraw below
      endPress();
      // Typed just now: the search does not wait for the timer, whose redraw would take the focus off a card.
      if ($q.value !== query) searchBox();
      if (e.key === 'Enter' && searching()) {
        e.preventDefault();
        openFirstResult();
        return;
      }
      const first = $list.querySelector('.card') || navItems()[0];
      if (first) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  // ---------- search filter help ----------

  const $help = document.getElementById('search-help');
  const $helpToggle = document.getElementById('help-toggle');
  function setHelp(open) {
    $help.hidden = !open;
    $helpToggle.setAttribute('aria-expanded', String(open));
    $helpToggle.classList.toggle('active', open);
  }
  $helpToggle.addEventListener('click', (e) => {
    e.preventDefault(); // the button sits inside the search <label>, which would otherwise refocus the input
    setHelp($help.hidden);
  });
  // Adds the filter at the end of the query and leaves the cursor where the rest gets typed.
  $help.addEventListener('click', (e) => {
    const b = e.target.closest('[data-insert]');
    if (!b) return;
    const term = b.dataset.insert;
    const before = $q.value.replace(/\s+$/, '');
    const lead = before ? `${before} ` : '';
    const complete = term.startsWith('has:') || term === 'OR';
    $q.value = lead + term + (complete ? ' ' : '');
    const caret = term === '""' ? $q.value.length - 1 : $q.value.length;
    $q.focus();
    $q.setSelectionRange(caret, caret);
    $q.dispatchEvent(new Event('input'));
  });
  $help.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      setHelp(false);
      $helpToggle.focus();
    }
  });

  document.getElementById('clear').addEventListener('click', () => {
    $q.value = '';
    query = '';
    save();
    render();
    $q.focus();
  });

  document.querySelectorAll('[data-group]').forEach((b) =>
    b.addEventListener('click', () => vscode.postMessage({ type: 'setGroupBy', value: b.dataset.group })),
  );
  /** Asks for these source ids, or every source for null. */
  const setSources = (ids) => vscode.postMessage({ type: 'setSources', value: ids ?? Object.keys(state?.sourceInfo || {}) });

  $sources.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-source]');
    if (!chip || !state) return;
    const id = chip.dataset.source;
    setSources(id === '*' ? null : nextSources(state.sources, id));
  });

  document.getElementById('ws').addEventListener('click', () =>
    vscode.postMessage({ type: 'setWorkspaceOnly', value: !state?.workspaceOnly }),
  );
  document.getElementById('refresh').addEventListener('click', (e) => {
    const icon = e.currentTarget.querySelector('.codicon');
    icon.classList.add('spin');
    setTimeout(() => icon.classList.remove('spin'), 700);
    vscode.postMessage({ type: 'refresh' });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== $q) {
      e.preventDefault();
      $q.focus();
      $q.select();
    }
  });

  // A click or key here puts the keyboard in the sidebar. The extension then keeps a transcript tab opened before it
  // from taking the keyboard back when its page loads. Capture phase, so handlers that stop the event still report it.
  const input = () => vscode.postMessage({ type: 'input' });
  document.addEventListener('pointerdown', input, true);
  document.addEventListener('keydown', input, true);

  $list.addEventListener('scroll', () => document.body.classList.toggle('scrolled', $list.scrollTop > 2), { passive: true });

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg?.type === 'state') {
      // Results from before the sessions were read say nothing about them.
      if (!state?.loaded) search.query = null;
      state = msg;
      // Sessions may have changed; refresh transcript matches (the previous ones stay shown meanwhile).
      requestSearch();
      redraw();
    } else if (msg?.type === 'searchResults') {
      if (msg.query === query) {
        search = { query: msg.query, ids: new Set(msg.ids || []), snippets: msg.snippets || {}, vault: msg.vault || {}, highlight: msg.highlight || [] };
        redraw();
      }
    } else if (msg?.type === 'setQuery') {
      openWhenAnswered = false;
      $q.value = msg.query || '';
      collapsedInSearch = {};
      endPress();
      searchBox();
      $q.focus();
    } else if (msg?.type === 'focusSearch') {
      $q.focus();
      $q.select();
    } else if (msg?.type === 'reduceMotion') {
      // VS Code's Reduce Motion changed (workbench.reduceMotion): sidebar.css keys its animations off this class.
      const value = msg.value === 'on' || msg.value === 'off' ? msg.value : 'auto';
      document.body.classList.remove('reduce-motion-on', 'reduce-motion-off', 'reduce-motion-auto');
      document.body.classList.add(`reduce-motion-${value}`);
    }
  });

  window.SessionsViewKeyboard.report(vscode);
  setInterval(updateTimes, 30_000);
  render();
  vscode.postMessage({ type: 'ready' });
})();
