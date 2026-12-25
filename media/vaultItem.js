// The agent vault's item panel (SA-435): draws the model VaultItemPanels posts (built in the extension host from core's
// own answers) and sends back what to open. Links and attachments are sent by their index in the model, never by
// value, so the page cannot ask for anything the item does not list; a link inside rendered markdown goes through the
// host's URL rule.
//
// Edits (SA-436): the status, priority, assignee and label chips ask the host for its pickers; the summary and the
// description are edited here and sent with the text they started from, so the host can tell whether another writer
// changed them meanwhile. The editors are kept as DOM nodes outside render()'s string and put back after each redraw,
// so a live update never loses what is being typed; their drafts are saved with setState too. Each draft keeps the
// folder of the vault it was started in (SA-482) and is sent with it: after a change of the folder setting the same key
// can name another item, so the editor says where the text came from and the host asks before it writes it there.
(function () {
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  /** Section key -> true when collapsed. History starts closed, since it is read only while open (SA-520). */
  const collapsed = { history: true, ...saved.collapsed };
  let scroll = saved.scroll || 0;
  /** The History section: the host's last answer, how many changes were asked for, and whether an answer is due. */
  const past = { answer: null, problem: '', limit: saved.historyLimit || 0, loading: false };
  let state = null;
  /** The last item drawn, kept under the "no longer in the vault" notice. */
  let lastModel = null;
  /** The drafts being edited: { text, base, root } for the summary and the description, or null. */
  // The comment being written (SA-454) is a plain string: comments only append, so it has no text to start from.
  const drafts = {
    summary: saved.drafts?.summary || null,
    description: saved.drafts?.description || null,
    comment: typeof saved.drafts?.comment === 'string' ? saved.drafts.comment : '',
    /** The vault the comment was started in; null while the box is empty. */
    commentRoot: saved.drafts?.commentRoot || null,
  };
  /** Edits waiting for the host's answer: op -> true. */
  const busy = {};
  /** The last refusal per op, shown beside its control until the next try. */
  const errors = {};
  /** A note per text editor, such as "Not saved: your draft is kept". */
  const notes = {};

  const TYPE_ICONS = { epic: 'rocket', story: 'bookmark', task: 'tasklist', bug: 'bug', subtask: 'list-tree' };
  const PRIORITY_ICONS = { highest: 'arrow-up', high: 'chevron-up', medium: 'dash', low: 'chevron-down', lowest: 'arrow-down' };
  const STATUS_ICONS = {
    todo: 'circle-large-outline',
    in_progress: 'play-circle',
    in_review: 'eye',
    blocked: 'debug-pause',
    done: 'pass',
    disregard: 'circle-slash',
  };
  const STATUS_WORDS = { todo: 'To do', in_progress: 'In progress', in_review: 'In review', blocked: 'Blocked', done: 'Done', disregard: 'Disregarded' };
  const LINK_ICONS = { url: 'link-external', file: 'file', folder: 'folder', item: 'link', outlook: 'mail', note: 'note' };
  const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
  const statusWord = (s) => STATUS_WORDS[s] || cap(String(s).replace(/_/g, ' '));

  const app = document.getElementById('app');
  const save = () => vscode.setState({ collapsed, scroll, drafts, showTouched, historyLimit: past.limit });

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  /** A time as a short local date and time; the ISO time goes in the tooltip. */
  function when(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return esc(iso);
    const text = d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return `<time datetime="${esc(iso)}" title="${esc(iso)}">${esc(text)}</time>`;
  }

  // ---------- rendering ----------

  function chip(cls, icon, text, tip) {
    return `<span class="chip ${cls}" title="${esc(tip)}">${icon ? `<i class="codicon codicon-${icon}"></i>` : ''}<span>${esc(text)}</span></span>`;
  }

  /** A chip that opens one of the host's pickers (`op`), or a plain chip when the item can't be edited now. */
  function editChip(live, op, cls, icon, text, tip, label, attrs = '') {
    if (!live) return chip(cls, icon, text, tip);
    return `<button class="chip editable ${cls}${busy[op] ? ' busy' : ''}" data-edit="${esc(op)}"${attrs} title="${esc(tip)}" aria-label="${esc(label)}">${icon ? `<i class="codicon codicon-${icon}"></i>` : ''}<span>${esc(text)}</span><i class="codicon codicon-edit edit-hint" aria-hidden="true"></i></button>`;
  }

  function header(m, live) {
    const f = m.fields;
    const chips = [
      chip(`type t-${esc(f.type)}`, TYPE_ICONS[f.type] || 'circle-outline', cap(f.type), `Type: ${cap(f.type)}`),
      editChip(live, 'status', `status s-${esc(f.status)}`, STATUS_ICONS[f.status] || 'circle-outline', statusWord(f.status), `Status: ${statusWord(f.status)}`, `Status: ${statusWord(f.status)}. Change the status`),
      editChip(live, 'priority', `prio p-${esc(f.priority)}`, PRIORITY_ICONS[f.priority], cap(f.priority), `Priority: ${cap(f.priority)}`, `Priority: ${cap(f.priority)}. Change the priority`),
    ];
    if (f.assignee) chips.push(editChip(live, 'assignee', 'assignee', 'account', f.assignee, `Assignee: ${f.assignee}`, `Assignee: ${f.assignee}. Change the assignee`));
    else if (live) chips.push(editChip(live, 'assignee', 'add-assignee', 'person-add', 'Assign…', 'Unassigned. Assign it', 'Assign it'));
    if (f.reporter) chips.push(chip('reporter', 'person', f.reporter, `Reporter: ${f.reporter}`));
    if (f.category) chips.push(chip('category', 'folder-library', f.category, `Category: ${f.category}`));
    for (const l of f.labels) chips.push(editChip(live, 'labels', 'label', 'tag', l, `Label: ${l}`, `Label: ${l}. Change the labels`, ` data-label="${esc(l)}"`));
    if (live) chips.push(editChip(live, 'labels', 'add-label', 'add', f.labels.length ? 'Labels…' : 'Add label…', 'Add or remove labels', 'Add or remove labels'));
    if (f.parent) {
      const p = f.parent;
      const tip = p.missing ? `Parent: ${p.key} (no such item)` : `Parent: ${p.key} ${p.summary}`;
      chips.push(
        `<button class="chip parent" data-item="${esc(p.key)}" title="${esc(tip)}"><i class="codicon codicon-arrow-up"></i><span>${esc(p.key)}</span></button>`,
      );
    }
    if (f.startDate) chips.push(chip('date start', 'calendar', `Start ${f.startDate}`, `Start date: ${f.startDate}`));
    if (f.dueDate) chips.push(chip('date due', 'watch', `Due ${f.dueDate}`, `Due date: ${f.dueDate}`));
    if (f.cadence) chips.push(chip('cadence', 'sync', cap(f.cadence), `Repeats: ${f.cadence}`));
    if (typeof f.estimate === 'number') chips.push(chip('estimate', 'dashboard', String(f.estimate), `Estimate: ${f.estimate}`));
    const times = [f.created && `Created ${f.created}`, f.updated && `Updated ${f.updated}`].filter(Boolean).join('\n');
    const title =
      live && drafts.summary
        ? '<div class="slot" data-slot="summary"></div>'
        : `<h1 class="summary">${esc(m.summary)}</h1>${live ? '<button class="icon-btn edit-summary" data-edit="summary" title="Edit the summary" aria-label="Edit the summary"><i class="codicon codicon-edit"></i></button>' : ''}`;
    return `<header class="head">
      <div class="title-line">
        <span class="key" title="${esc(times || m.key)}">${esc(m.key)}</span>
        ${title}
      </div>
      <div class="chips" aria-label="Fields">${chips.join('')}</div>
      ${m.ready ? '<div class="head-actions"><button class="btn start-worker" data-action="startWorker" title="Start a Claude Code session that claims this item and works it"><i class="codicon codicon-play"></i>Start a Worker</button></div>' : ''}
      ${errorLine('picker')}
    </header>`;
  }

  function comment(c, i, pinned) {
    const tag = c.handoff
      ? i === pinned
        ? '<span class="tag handoff" title="The latest HANDOFF, pinned at the top">HANDOFF</span>'
        : '<span class="tag handoff earlier" title="An earlier HANDOFF; the latest is pinned at the top">HANDOFF (earlier)</span>'
      : '';
    return `<article class="comment${c.handoff ? ' is-handoff' : ''}" data-comment="${i}">
      <div class="comment-head"><i class="codicon codicon-account"></i><span class="author">${esc(c.author)}</span>${when(c.at)}${tag}</div>
      <div class="md">${c.html}</div>
    </article>`;
  }

  function pinnedCard(m) {
    if (m.pinned === null || m.pinned === undefined) return '';
    const c = m.comments[m.pinned];
    return `<section class="pinned" aria-label="Latest HANDOFF">
      <div class="pinned-head"><i class="codicon codicon-pinned"></i><span class="label">Latest HANDOFF</span><span class="author">${esc(c.author)}</span>${when(c.at)}</div>
      <div class="md">${c.html}</div>
    </section>`;
  }

  /** One row naming another item; for a dependency, met or waiting. */
  function relatedRow(r, dep) {
    const status = r.missing ? 'no such item' : statusWord(r.status);
    const icon = r.missing ? 'question' : STATUS_ICONS[r.status] || 'circle-outline';
    const met = dep ? (r.met ? '<span class="met" title="Met: the item is closed"><i class="codicon codicon-check"></i></span>' : '<span class="unmet" title="Not met yet"><i class="codicon codicon-debug-pause"></i></span>') : '';
    const tip = r.missing ? `${r.key}: no such item` : `${r.key}: ${r.summary} (${status})`;
    const inner = `${met}<i class="codicon codicon-${TYPE_ICONS[r.type] || 'circle-outline'} type"></i>
      <span class="rkey">${esc(r.key)}</span>
      <span class="text">${esc(r.summary || '')}</span>
      <span class="rstatus s-${esc(r.status || 'missing')}"><i class="codicon codicon-${icon}"></i><span>${esc(status)}</span></span>`;
    return r.missing
      ? `<div class="rel missing" data-rel="${esc(r.key)}" title="${esc(tip)}">${inner}</div>`
      : `<button class="rel" data-item="${esc(r.key)}" data-rel="${esc(r.key)}" title="${esc(tip)}">${inner}</button>`;
  }

  function linkRow(l, i) {
    const icon = LINK_ICONS[l.type] || 'link';
    const label = l.label ? `<span class="llabel">${esc(l.label)}</span>` : '';
    if (l.type === 'note') {
      return `<div class="link note" data-link="${i}"><i class="codicon codicon-${icon}"></i>${label}<span class="ltext">${esc(l.target)}</span></div>`;
    }
    if (l.type === 'outlook') {
      return `<div class="link outlook" data-link="${i}"><i class="codicon codicon-${icon}"></i>${label}<span class="ltext" title="${esc(l.target)}">${esc(l.target)}</span>
        <button class="icon-btn" data-copy="${i}" title="Copy the Outlook id"><i class="codicon codicon-copy"></i></button></div>`;
    }
    const status =
      l.type === 'item'
        ? `<span class="rstatus s-${esc(l.status || 'missing')}">${esc(l.status ? statusWord(l.status) : 'no such item')}</span>`
        : '';
    const tip = l.type === 'url' ? `Open ${l.target}` : l.type === 'file' ? `Open ${l.target}` : l.type === 'folder' ? `Show ${l.target} in the file manager` : `Open ${l.target}`;
    return `<button class="link t-${esc(l.type)}" data-link="${i}" title="${esc(tip)}"><i class="codicon codicon-${icon}"></i>${label}<span class="ltext">${esc(l.target)}</span>${status}</button>`;
  }

  function attachmentRow(a, i) {
    const size = typeof a.bytes === 'number' ? `<span class="size">${esc(bytes(a.bytes))}</span>` : '';
    return `<button class="link attachment" data-attachment="${i}" title="${esc(`Open ${a.path}`)}"><i class="codicon codicon-file-binary"></i><span class="ltext">${esc(a.name)}</span>${size}</button>`;
  }

  // ---------- sessions (SA-437) ----------

  /** Whether the sessions that only touched the item are shown. */
  let showTouched = !!saved.showTouched;
  const SOURCE_ICONS = { claude: 'sparkle', 'copilot-cli': 'copilot', 'vscode-chat': 'chat-sparkle' };

  function ago(t) {
    const sec = Math.round((Date.now() - t) / 1000);
    if (sec < 45) return 'now';
    const min = Math.round(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const day = Math.round(hr / 24);
    if (day < 7) return `${day}d ago`;
    return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  /** One session or run that worked on the item; it opens the transcript, or the run's own tab. */
  function sessionRow(r, i) {
    const icon = r.run ? 'hubot' : SOURCE_ICONS[r.source] || 'sparkle';
    const when = new Date(r.at);
    return `<button class="session-row" data-session="${i}" title="${esc(`Open ${r.run ? 'the run' : 'the transcript'}: ${r.title}`)}">
      <i class="codicon codicon-${icon}"></i>
      <span class="stitle">${esc(r.title)}</span>
      <span class="tag stag t-${esc(r.tag.replace(/\s+/g, '-'))}">${esc(r.tag)}</span>
      <time datetime="${esc(Number.isNaN(when.getTime()) ? '' : when.toISOString())}" title="${esc(Number.isNaN(when.getTime()) ? '' : when.toLocaleString())}">${esc(ago(r.at))}</time>
    </button>`;
  }

  /** The sessions on the item's branch, newest first; those that only touched it behind a toggle. */
  function renderSessions(m) {
    const rows = m.sessions.map((r, i) => ({ r, i }));
    const owned = rows.filter((x) => x.r.role === 'owned');
    const touched = rows.filter((x) => x.r.role !== 'owned');
    const n = touched.length;
    const toggle = n
      ? `<button class="tool-btn touched-toggle" data-touched aria-expanded="${showTouched}">${showTouched ? `Hide the ${n} session${n === 1 ? '' : 's'} that only touched it` : `Show ${n} session${n === 1 ? '' : 's'} that only touched it`}</button>`
      : '';
    const body =
      (owned.length ? owned.map((x) => sessionRow(x.r, x.i)).join('') : '<div class="none">No session worked on it on its branch.</div>') +
      toggle +
      (showTouched ? `<div class="touched">${touched.map((x) => sessionRow(x.r, x.i)).join('')}</div>` : '');
    return section('sessions', 'Sessions', 'history', owned.length, body);
  }

  // ---------- history (SA-520) ----------

  /** Asks the host for the item's latest changes; a limit it does not serve is rounded there. */
  function askHistory(limit) {
    past.limit = limit;
    past.loading = true;
    past.problem = '';
    save();
    vscode.postMessage({ type: 'openHistory', limit });
  }

  function historyLine(l) {
    if (l.text !== undefined) return `<div class="change">${esc(l.text)}</div>`;
    return `<div class="change"><span class="cfield">${esc(l.field)}:</span> <span class="before">${esc(l.before)}</span> <i class="codicon codicon-arrow-right" role="img" aria-label="changed to"></i> <span class="after">${esc(l.after)}</span></div>`;
  }

  function historyRow(r) {
    return `<li class="commit" data-commit="${esc(r.id)}">${when(r.at)}<div class="changes">${r.lines.map(historyLine).join('')}</div></li>`;
  }

  const HISTORY_READING = '<div class="none reading" role="status"><i class="codicon codicon-loading codicon-modifier-spin"></i>Reading the item\'s history…</div>';

  function renderHistory() {
    const a = past.answer;
    const problem = past.problem
      ? `<div class="edit-error" role="alert"><i class="codicon codicon-error"></i><span>${esc(past.problem)}</span></div><button class="tool-btn" data-history="retry"><i class="codicon codicon-refresh"></i>Try Again</button>`
      : '';
    let body;
    if (!a) body = problem || HISTORY_READING;
    else if (a.kind !== 'entries') body = `<div class="none">${esc(a.message)}</div>${problem}`;
    else {
      body = `${a.note ? `<div class="none">${esc(a.note)}</div>` : ''}<ol class="commits">${a.rows.map(historyRow).join('')}</ol>${problem}`;
      if (a.more && !past.problem) {
        // Not the disabled attribute while it loads, which would drop the keyboard focus.
        body += `<button class="tool-btn" data-history="more" aria-disabled="${past.loading}">${past.loading ? '<i class="codicon codicon-loading codicon-modifier-spin"></i>Reading older changes…' : 'Show Older Changes'}</button>`;
      } else if (a.capped) body += `<div class="none">Only the latest ${a.rows.length} changes are shown.</div>`;
    }
    return section('history', 'History', 'git-commit', null, body);
  }

  /**
   * The change at the top of the window, when the reader has scrolled into History: a new change is added above it, so
   * it, and not the scroll position, is what must stay put. Null anywhere else.
   */
  function historyPlace() {
    const list = app.querySelector('.commits');
    if (!list || list.getBoundingClientRect().top >= 0) return null;
    const row = [...list.children].find((r) => r.getBoundingClientRect().bottom > 0);
    return row ? { id: row.dataset.commit, top: row.getBoundingClientRect().top } : null;
  }

  /** Runs `redraw`, then puts the focus and the reader's place back. */
  function keepPlace(redraw) {
    const y = window.scrollY;
    const at = historyPlace();
    const focused = focusKeys(document.activeElement);
    redraw();
    findFocus(focused)?.focus({ preventScroll: true });
    const row = at && app.querySelector(`[data-commit="${CSS.escape(at.id)}"]`);
    window.scrollTo(0, row ? window.scrollY + row.getBoundingClientRect().top - at.top : y);
  }

  function bytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  function section(key, label, icon, count, body) {
    const shut = !!collapsed[key];
    return `<section class="sec" data-section="${esc(key)}">
      <button class="sec-header" data-toggle="${esc(key)}" aria-expanded="${!shut}">
        <i class="codicon codicon-chevron-${shut ? 'right' : 'down'} twisty"></i>
        <i class="codicon codicon-${icon}"></i>
        <span class="label">${esc(label)}</span>
        ${count === null ? '' : `<span class="n">${count}</span>`}
      </button>
      ${shut ? '' : `<div class="sec-body">${body}</div>`}
    </section>`;
  }

  /** The refusal last given for `op`, as a line under its control. */
  function errorLine(op) {
    return errors[op] ? `<div class="edit-error" role="alert" data-error="${esc(op)}"><i class="codicon codicon-error"></i><span>${esc(errors[op])}</span></div>` : '';
  }

  function descriptionBody(m, live) {
    const rendered = m.descriptionHtml ? `<div class="md">${m.descriptionHtml}</div>` : '<div class="none">No description.</div>';
    if (!live) return rendered;
    if (drafts.description && fromOtherVault(drafts.description.root)) {
      return `<div class="slot" data-slot="description"></div><div class="on-disk"><div class="on-disk-head"><i class="codicon codicon-warning"></i>The description in the vault open now:</div>${rendered}</div>`;
    }
    if (drafts.description) {
      // The editor; under it, when the description changed on disk since the editor opened, the text there now.
      const changed = norm(m.descriptionSource) !== norm(drafts.description.base);
      return `<div class="slot" data-slot="description"></div>${
        changed ? `<div class="on-disk"><div class="on-disk-head"><i class="codicon codicon-warning"></i>Changed on disk since you started editing. It says now:</div>${rendered}</div>` : ''
      }`;
    }
    return `<div class="desc-tools"><button class="tool-btn" data-edit="description" title="Edit the description as Markdown"><i class="codicon codicon-edit"></i><span>Edit</span></button></div>${rendered}`;
  }

  function item(m, live) {
    const parts = [header(m, live), pinnedCard(m)];
    parts.push(section('description', 'Description', 'note', null, descriptionBody(m, live)));
    if (m.dependsOn.length) parts.push(section('dependsOn', 'Depends on', 'debug-pause', m.dependsOn.length, m.dependsOn.map((r) => relatedRow(r, true)).join('')));
    if (m.dependents.length) parts.push(section('dependents', 'Needed by', 'debug-step-out', m.dependents.length, m.dependents.map((r) => relatedRow(r)).join('')));
    if (m.children.length) parts.push(section('children', 'Children', 'list-tree', m.children.length, m.children.map((r) => relatedRow(r)).join('')));
    if (m.backlinks.length) parts.push(section('backlinks', 'Linked from', 'references', m.backlinks.length, m.backlinks.map((r) => relatedRow(r)).join('')));
    if (m.links.length) parts.push(section('links', 'Links', 'link', m.links.length, m.links.map(linkRow).join('')));
    if (m.sessions?.length) parts.push(renderSessions(m));
    if (m.attachments.length) parts.push(section('attachments', 'Attachments', 'file-binary', m.attachments.length, m.attachments.map(attachmentRow).join('')));
    parts.push(
      section(
        'comments',
        'Comments',
        'comment-discussion',
        m.comments.length,
        (m.comments.length ? m.comments.map((c, i) => comment(c, i, m.pinned)).join('') : '<div class="none">No comments.</div>') +
          (live ? '<div class="slot" data-slot="composer"></div>' : ''),
      ),
    );
    if (live) parts.push(renderHistory());
    return parts.join('');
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

  function render() {
    const kind = state?.kind;
    const active = document.activeElement;
    if (!state || kind === 'opening') {
      app.innerHTML = '<main class="page"><div class="skeleton"></div><div class="skeleton short"></div><div class="skeleton"></div></main>';
      return;
    }
    if (kind === 'none') {
      app.innerHTML = message('book', 'No agent vault folder is set', 'Set the folder of your agent vault to see its items.', SETTING_BUTTON);
      return;
    }
    if (kind === 'refused') {
      app.innerHTML = message('warning', 'The agent vault is not open', state.reason, SETTING_BUTTON);
      return;
    }
    if (kind === 'failed') {
      app.innerHTML = message(
        'error',
        'The agent vault could not be opened',
        state.message,
        `<div class="actions"><button class="btn" data-action="retry"><i class="codicon codicon-refresh"></i>Retry</button>${SETTING_BUTTON}</div>`,
      );
      return;
    }
    if (kind === 'gone') {
      const notice = `<div class="gone" role="status"><i class="codicon codicon-warning"></i>${esc(state.key)} is no longer in the vault.</div>`;
      app.innerHTML = `<main class="page is-gone">${notice}${lastModel ? `<div class="stale">${item(lastModel, false)}</div>` : ''}</main>`;
      return;
    }
    lastModel = state.model;
    app.innerHTML = `<main class="page${state.model.closed ? ' is-closed' : ''}">${item(state.model, true)}</main>`;
    placeEditors(active);
    placeComposer(active);
  }

  // ---------- editors ----------

  /** Text as core stores it, for "changed on disk" checks: LF line endings and no surrounding whitespace. */
  const norm = (s) => String(s ?? '').replace(/\r\n?/g, '\n').trim();

  /** Whether text started in the vault at `root` is now shown on another vault's item. */
  const fromOtherVault = (root) => state?.kind === 'open' && root !== state.root;

  /** The line under an editor whose text was started in another vault, or ''. */
  const otherVaultLine = (field, root) =>
    fromOtherVault(root)
      ? `<div class="other-vault" role="status" data-other-vault="${field}"><i class="codicon codicon-warning"></i><span>You started this in another vault${root ? ` (${esc(root)})` : ''}. The panel now shows ${esc(state.model.key)} in ${esc(state.root)}.</span></div>`
      : '';

  const el = (tag, attrs, html) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
    if (html) e.innerHTML = html;
    return e;
  };

  /** The summary's editor: one input, Enter saves, Escape cancels. Made once, moved into each redraw. */
  const summaryEditor = el('div', { class: 'summary-editor' });
  const summaryInput = el('input', { type: 'text', class: 'summary-input', 'aria-label': 'Summary', maxlength: '255', spellcheck: 'true' });
  const summaryActions = el(
    'div',
    { class: 'editor-actions' },
    '<button class="btn primary" data-editor="save-summary">Save</button><button class="btn" data-editor="cancel-summary">Cancel</button><span class="hint">Enter saves, Escape cancels</span>',
  );
  const summaryNote = el('div', { class: 'editor-note' });
  summaryEditor.append(summaryInput, summaryActions, summaryNote);

  /** The description's editor: Markdown in a textarea, its preview under it. */
  const descEditor = el('div', { class: 'desc-editor' });
  const descInput = el('textarea', { class: 'desc-input', 'aria-label': 'Description, in Markdown', rows: '12', spellcheck: 'true' });
  const descActions = el(
    'div',
    { class: 'editor-actions' },
    '<button class="btn primary" data-editor="save-description">Save</button><button class="btn" data-editor="cancel-description">Cancel</button><span class="hint">Ctrl+Enter saves</span>',
  );
  const descNote = el('div', { class: 'editor-note' });
  const descPreview = el('div', { class: 'desc-preview md', 'aria-label': 'Preview' });
  descEditor.append(descInput, descActions, descNote, el('div', { class: 'preview-head' }, '<i class="codicon codicon-preview"></i>Preview'), descPreview);

  /** Puts the editors back in their slots after a redraw, keeping focus, the caret and what is typed. */
  function placeEditors(active) {
    for (const [slotName, node, input, field] of [
      ['summary', summaryEditor, summaryInput, 'summary'],
      ['description', descEditor, descInput, 'description'],
    ]) {
      const slot = app.querySelector(`[data-slot="${slotName}"]`);
      if (!slot) continue;
      const hadFocus = active === input;
      const start = input.selectionStart;
      const end = input.selectionEnd;
      if (input.value !== drafts[field].text) input.value = drafts[field].text;
      slot.replaceWith(node);
      const saving = !!busy[field];
      node.querySelectorAll('[data-editor^="save"]').forEach((b) => (b.disabled = saving));
      node.classList.toggle('busy', saving);
      const note = field === 'summary' ? summaryNote : descNote;
      const said = errors[field]
        ? `<span class="edit-error" role="alert" data-error="${field}"><i class="codicon codicon-error"></i>${esc(errors[field])}</span>`
        : notes[field]
          ? `<span class="note-text">${esc(notes[field])}</span>`
          : '';
      note.innerHTML = otherVaultLine(field, drafts[field].root) + said;
      if (hadFocus) {
        input.focus({ preventScroll: true });
        try {
          input.setSelectionRange(start, end);
        } catch {
          // Not a text input any more.
        }
      }
    }
  }

  // ---------- the comment composer (SA-454) ----------

  /**
   * At the end of Comments: a textarea and a button naming who the comment is signed as. Made once and moved into each
   * redraw like the editors, so a live update never loses what is being written. The host signs and checks the comment;
   * the page only says the name the host last told it, or why there is none.
   */
  const composer = el('div', { class: 'comment-composer' });
  const commentInput = el('textarea', { class: 'comment-input', 'aria-label': 'Add a comment, in Markdown', rows: '3', spellcheck: 'true', placeholder: 'Add a comment…' });
  const composerActions = el('div', { class: 'editor-actions' });
  const composerNote = el('div', { class: 'editor-note' });
  composer.append(commentInput, composerActions, composerNote);
  commentInput.value = drafts.comment;

  /** Who the comment is signed as, from the host's last state; null when the setting is not a name. */
  const commentAuthorNow = () => (state?.kind === 'open' && state.commentAs && typeof state.commentAs.author === 'string' ? state.commentAs.author : null);

  /** The composer's buttons and note for the state now; the textarea itself is never redrawn. */
  function drawComposer() {
    const author = commentAuthorNow();
    const sending = !!busy.comment;
    const html = author
      ? `<button class="btn primary" data-editor="send-comment"${sending || !commentInput.value.trim() ? ' disabled' : ''} title="${esc(`Add the comment, signed ${author}`)}">Comment as ${esc(author)}</button><span class="hint">Ctrl+Enter sends</span>`
      : `<span class="composer-problem" role="status"><i class="codicon codicon-warning"></i>${esc(state?.commentAs?.problem || 'Comment Author is not set.')} Set Agent Vault: Comment Author to sign comments.</span><button class="btn" data-action="openCommentSetting"><i class="codicon codicon-gear"></i>Open Setting</button>`;
    // Only when it changed, so a focused button is not swapped for a copy on every keystroke.
    if (composerActions.innerHTML !== html) composerActions.innerHTML = html;
    commentInput.readOnly = sending;
    composer.classList.toggle('busy', sending);
    const refused = errors.comment ? `<span class="edit-error" role="alert" data-error="comment"><i class="codicon codicon-error"></i>${esc(errors.comment)}</span>` : '';
    const note = (commentInput.value.trim() ? otherVaultLine('comment', drafts.commentRoot) : '') + refused;
    if (composerNote.innerHTML !== note) composerNote.innerHTML = note;
  }

  function placeComposer(active) {
    const slot = app.querySelector('[data-slot="composer"]');
    if (!slot) return;
    const hadFocus = active === commentInput;
    const start = commentInput.selectionStart;
    const end = commentInput.selectionEnd;
    slot.replaceWith(composer);
    drawComposer();
    if (hadFocus) {
      commentInput.focus({ preventScroll: true });
      try {
        commentInput.setSelectionRange(start, end);
      } catch {
        // Nothing to restore.
      }
    }
  }

  function sendComment() {
    const body = commentInput.value;
    if (busy.comment || state?.kind !== 'open' || !commentAuthorNow() || !body.trim()) return;
    keepInBox(composer, commentInput);
    busy.comment = true;
    errors.comment = '';
    drawComposer();
    vscode.postMessage({ type: 'addComment', body, root: drafts.commentRoot });
  }

  commentInput.addEventListener('input', () => {
    // The first text in an empty box ties it to the vault shown now; more typing does not move it to another.
    if (!commentInput.value.trim()) drafts.commentRoot = null;
    else if (!drafts.comment.trim()) drafts.commentRoot = state?.root ?? null;
    drafts.comment = commentInput.value;
    save();
    drawComposer();
  });
  commentInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      sendComment();
    }
  });

  function startEdit(field) {
    if (state?.kind !== 'open' || drafts[field]) return;
    const m = state.model;
    const base = field === 'summary' ? m.summary : m.descriptionSource;
    drafts[field] = { text: base, base, root: state.root };
    errors[field] = '';
    notes[field] = '';
    save();
    render();
    const input = field === 'summary' ? summaryInput : descInput;
    input.focus();
    if (field === 'summary') input.select();
    else requestPreview();
  }

  function stopEdit(field) {
    drafts[field] = null;
    errors[field] = '';
    notes[field] = '';
    busy[field] = false;
    save();
    render();
    app.querySelector(field === 'summary' ? '[data-edit="summary"]' : '[data-edit="description"]')?.focus({ preventScroll: true });
  }

  /** Before a save disables its button, which would leave the keyboard nowhere: from the button to the text it saves. */
  function keepInBox(editor, input) {
    if (editor.contains(document.activeElement)) input.focus({ preventScroll: true });
  }

  function saveEdit(field) {
    const d = drafts[field];
    if (!d || busy[field] || state?.kind !== 'open') return;
    if (field === 'summary') keepInBox(summaryEditor, summaryInput);
    else keepInBox(descEditor, descInput);
    busy[field] = true;
    errors[field] = '';
    notes[field] = '';
    render();
    vscode.postMessage({ type: field === 'summary' ? 'saveSummary' : 'saveDescription', text: d.text, base: d.base, root: d.root });
  }

  let previewN = 0;
  let previewTimer = 0;
  function requestPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => vscode.postMessage({ type: 'preview', text: descInput.value, n: ++previewN }), 300);
  }

  summaryInput.addEventListener('input', () => {
    if (drafts.summary) {
      drafts.summary.text = summaryInput.value;
      save();
    }
  });
  summaryInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      saveEdit('summary');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      stopEdit('summary');
    }
  });
  descInput.addEventListener('input', () => {
    if (drafts.description) {
      drafts.description.text = descInput.value;
      save();
      requestPreview();
    }
  });
  descInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      saveEdit('description');
    } else if (e.key === 'Escape' && drafts.description && drafts.description.text === drafts.description.base) {
      // Escape leaves only an untouched draft; a changed one needs Cancel, so a stray key loses nothing.
      e.preventDefault();
      stopEdit('description');
    }
  });

  /** The host's answer to an edit. */
  function onEditResult(msg) {
    const op = msg.op;
    busy[op] = false;
    if (op === 'comment') {
      // Added: the box empties, and the comment comes with the live update. Refused: the text stays, with the reason.
      if (msg.outcome === 'saved') {
        commentInput.value = '';
        drafts.comment = '';
        drafts.commentRoot = null;
        errors.comment = '';
        save();
      } else if (msg.outcome === 'failed') {
        errors.comment = msg.error || 'Not added.';
      }
      drawComposer();
      return;
    }
    const text = op === 'summary' || op === 'description';
    if (msg.outcome === 'saved') {
      if (text) {
        stopEdit(op);
        return;
      }
      errors.picker = '';
    } else if (msg.outcome === 'failed') {
      if (text) errors[op] = msg.error || 'Not saved.';
      else errors.picker = msg.error || 'Not changed.';
    } else if (text) {
      // The draft and the text it started from both stay, so the next Save asks again while they differ.
      notes[op] = 'Not saved: your draft is kept.';
    }
    render();
  }

  // ---------- input ----------

  app.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (a) {
      // Every link in rendered markdown goes through the host's URL rule; the webview never follows one itself.
      e.preventDefault();
      vscode.postMessage({ type: 'openHref', href: a.getAttribute('href') });
      return;
    }
    const action = e.target.closest('[data-action]');
    if (action) {
      vscode.postMessage({ type: action.dataset.action });
      return;
    }
    const copyCode = e.target.closest('.copy-code');
    if (copyCode) {
      const code = copyCode.closest('.code-block')?.querySelector('code');
      if (code) vscode.postMessage({ type: 'copy', text: code.textContent });
      return;
    }
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      const l = state?.kind === 'open' ? state.model.links[Number(copy.dataset.copy)] : undefined;
      if (l) vscode.postMessage({ type: 'copy', text: l.target });
      return;
    }
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const key = toggle.dataset.toggle;
      collapsed[key] = !collapsed[key];
      if (key === 'history') {
        past.answer = null;
        if (collapsed.history) vscode.postMessage({ type: 'closeHistory' });
        else askHistory(0);
      }
      save();
      render();
      app.querySelector(`[data-toggle="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
      return;
    }
    if (state?.kind !== 'open') return;
    const editor = e.target.closest('[data-editor]');
    if (editor) {
      const [verb, field] = editor.dataset.editor.split('-');
      if (verb === 'send') sendComment();
      else if (verb === 'save') saveEdit(field);
      else stopEdit(field);
      return;
    }
    const edit = e.target.closest('[data-edit]');
    if (edit) {
      const op = edit.dataset.edit;
      if (op === 'summary' || op === 'description') {
        startEdit(op);
      } else if (!busy[op]) {
        busy[op] = true;
        errors.picker = '';
        vscode.postMessage({ type: `pick${op.charAt(0).toUpperCase()}${op.slice(1)}` });
      }
      return;
    }
    const it = e.target.closest('[data-item]');
    if (it) {
      vscode.postMessage({ type: 'openItem', key: it.dataset.item });
      return;
    }
    const touchedToggle = e.target.closest('[data-touched]');
    if (touchedToggle) {
      showTouched = !showTouched;
      save();
      render();
      app.querySelector('[data-touched]')?.focus({ preventScroll: true });
      return;
    }
    const session = e.target.closest('[data-session]');
    if (session) {
      vscode.postMessage({ type: 'openSession', i: Number(session.dataset.session) });
      return;
    }
    const older = e.target.closest('[data-history]');
    if (older) {
      if (past.loading) return;
      const retry = older.dataset.history === 'retry';
      keepPlace(() => {
        askHistory(retry ? past.limit : past.answer.rows.length + 1);
        render();
      });
      return;
    }
    const link = e.target.closest('button[data-link]');
    if (link) {
      vscode.postMessage({ type: 'openLink', i: Number(link.dataset.link) });
      return;
    }
    const att = e.target.closest('[data-attachment]');
    if (att) vscode.postMessage({ type: 'openAttachment', i: Number(att.dataset.attachment) });
  });

  app.addEventListener('dblclick', (e) => {
    if (state?.kind === 'open' && e.target.closest('h1.summary')) startEdit('summary');
  });

  window.addEventListener(
    'scroll',
    () => {
      scroll = window.scrollY;
      save();
    },
    { passive: true },
  );

  /** Selectors that find a control again after a redraw, the first that matches being the one; none for no control. */
  function focusKeys(el) {
    if (!el || el === document.body) return [];
    // Every label's chip opens the same picker. One whose label is gone leaves it to the chip that is always there.
    if (el.dataset?.edit === 'labels') return [...(el.dataset.label === undefined ? [] : [`[data-label="${CSS.escape(el.dataset.label)}"]`]), '.chip.add-label'];
    // A History button can go with its own click (the last page, a retry): the section's title takes the keyboard then.
    if (el.dataset?.history) return [`[data-history="${CSS.escape(el.dataset.history)}"]`, '[data-toggle="history"]'];
    for (const attr of ['data-toggle', 'data-link', 'data-attachment', 'data-copy', 'data-edit', 'data-editor', 'data-session', 'data-touched']) {
      if (el.hasAttribute?.(attr)) return [`[${attr}="${CSS.escape(el.getAttribute(attr))}"]`];
    }
    if (el.hasAttribute?.('data-rel')) {
      const sec = el.closest('[data-section]')?.dataset.section;
      return [`[data-section="${CSS.escape(sec || '')}"] [data-rel="${CSS.escape(el.getAttribute('data-rel'))}"]`];
    }
    if (el.classList?.contains('parent')) return ['.chip.parent'];
    return [];
  }

  function findFocus(keys) {
    for (const key of keys) {
      const el = app.querySelector(key);
      if (el) return el;
    }
    return null;
  }

  // Chromium takes the focus off a page's control when anything outside the page gets it, such as a picker, a question or
  // the side bar, and does not put it back. So the page remembers the control, and puts it back when it has the keyboard
  // again (SA-525). The pickers and questions are the host's, so this goes by the focus and not by the edit.
  /** The control the keyboard was last on, and its `focusKeys`; null when the user put it on none. */
  let lastFocus = null;
  const rememberFocus = (el) => (lastFocus = el ? { el, keys: focusKeys(el) } : null);
  document.addEventListener('focusin', (e) => rememberFocus(e.target));
  // A press puts the keyboard where it lands, or nowhere. It comes before the window's focus event when it brings the
  // keyboard back, and gives no focusin on a control that has it already. Capture, to be before anything that stops it.
  window.addEventListener(
    'pointerdown',
    (e) => {
      // The page's own scrollbar takes the keyboard from nothing.
      const root = document.documentElement;
      if (e.target === root && (e.clientX >= root.clientWidth || e.clientY >= root.clientHeight)) return;
      rememberFocus(e.target.closest?.('button, input, textarea, a[href]'));
    },
    true,
  );
  // A key can still be down when the keyboard comes to a control, from a picker or from another control here. It repeats
  // there, where the user did not press it: Enter would open the picker again and pick from it, Escape drop a draft.
  /** The last key pressed since the page got the keyboard, and the control it was pressed on; null for none. */
  let pressed = null;
  window.addEventListener(
    'keydown',
    (e) => {
      if (!e.repeat) pressed = { code: e.code, el: e.target };
      else if (['Enter', ' ', 'Escape'].includes(e.key) && !(pressed?.code === e.code && pressed.el === e.target)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  window.addEventListener('focus', () => {
    pressed = null;
    if (!lastFocus || (document.activeElement && document.activeElement !== document.body)) return;
    const el = lastFocus.el.isConnected ? lastFocus.el : findFocus(lastFocus.keys);
    el?.focus({ preventScroll: true });
  });

  let restored = false;
  /** Where the reader was before the tab was hidden, and how far down the page could go without its history; or null. */
  let scrollBack = null;
  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg?.type === 'editResult') {
      keepPlace(() => onEditResult(msg));
      return;
    }
    if (msg?.type === 'history') {
      if (collapsed.history || state?.kind !== 'open') return;
      const first = !past.answer;
      past.loading = false;
      past.limit = msg.limit;
      past.problem = msg.history.kind === 'failed' ? msg.history.message : '';
      if (!past.problem) past.answer = msg.history;
      keepPlace(render);
      // Shown again with the section open, the page is only now long enough to go back to where the reader was.
      if (first && scrollBack !== null && window.scrollY === scrollBack.at) window.scrollTo(0, scrollBack.to);
      scrollBack = null;
      return;
    }
    if (msg?.type === 'preview') {
      // Only the newest preview is drawn; its HTML is the host's markdown renderer's, raw HTML off.
      if (msg.n === previewN) descPreview.innerHTML = msg.html || '<div class="none">Nothing to preview.</div>';
      return;
    }
    if (msg?.type === 'state') {
      const root = state?.root;
      keepPlace(() => {
        state = msg.state;
        // Another vault's history, or one from before this vault was closed: the host reads it again by itself.
        if (state.root !== root) {
          past.answer = null;
          past.problem = '';
        }
        render();
      });
      // A live redraw keeps the reader where they were; the saved position comes back once, with the first item.
      if (!restored && state.kind === 'open') {
        restored = true;
        const to = scroll;
        window.scrollTo(0, to);
        if (!collapsed.history) {
          scrollBack = { to, at: window.scrollY };
          askHistory(past.limit);
        }
      }
    } else if (msg?.type === 'reduceMotion') {
      const value = msg.value === 'on' || msg.value === 'off' ? msg.value : 'auto';
      document.body.classList.remove('reduce-motion-on', 'reduce-motion-off', 'reduce-motion-auto');
      document.body.classList.add(`reduce-motion-${value}`);
    }
  });

  render();
  vscode.postMessage({ type: 'ready' });
  // A draft kept while the tab was hidden comes back with its preview.
  if (drafts.description) {
    descInput.value = drafts.description.text;
    requestPreview();
  }
})();
