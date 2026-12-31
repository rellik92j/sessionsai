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
//
// The description has two editors (SA-522): the Markdown in a textarea, and a formatted one, which is bundled apart
// (src/webview/) and loaded the first time it is needed. Both make the Markdown that is saved.
(function () {
  /** This page's nonce, which the policy wants on the script of the formatted editor too. */
  const nonce = document.currentScript?.nonce || '';
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  /** Section key -> true when collapsed. History starts closed, since it is read only while open (SA-520). */
  const collapsed = { history: true, ...saved.collapsed };
  let scroll = saved.scroll || 0;
  /** What was at the top of the window then, from `readingPlace`: what is above it can change while the tab is hidden. */
  let place = saved.place || null;
  /**
   * How the comments are read (SA-665): the role shown, '' for everyone; the `commentKeys` of the long ones that are
   * open; and the vault they are in, since the same key can name another item after a change of the folder setting.
   */
  const reading = { root: saved.reading?.root ?? null, role: saved.reading?.role || '', open: new Set(saved.reading?.open) };
  /** The History section: the host's last answer, how many changes were asked for, and whether an answer is due. */
  const past = { answer: null, problem: '', limit: saved.historyLimit || 0, loading: false };
  let state = null;
  /** The last item drawn, kept under the "no longer in the vault" notice. */
  let lastModel = null;
  /**
   * The drafts being edited: { text, base, root } for the summary and the description, or null. The description's also
   * has `mode`, the editor it is in: 'markdown', with `why` when the formatted one can't open it, or 'formatted', with
   * `source`, the text that editor was opened on, `doc`, its document since the first change, and `ahead` while `text` is
   * behind that document. While a save is running, `sent` is { n }, its number. Kept with the draft, for a tab hidden or
   * closed meanwhile (SA-827).
   */
  // The comment being written (SA-454) is a plain string: comments only append, so it has no text to start from.
  const drafts = {
    summary: saved.drafts?.summary || null,
    description: saved.drafts?.description || null,
    comment: typeof saved.drafts?.comment === 'string' ? saved.drafts.comment : '',
    /** The vault the comment was started in; null while the box is empty. */
    commentRoot: saved.drafts?.commentRoot || null,
    /**
     * The comment on its way to the vault: { n, author, from }, its number, its author and the first index it can get;
     * null for none. The box is locked until its answer. Saved with the text, for a tab hidden meanwhile (SA-787). One
     * with no number would get no answer.
     */
    commentSent: typeof saved.drafts?.commentSent?.n === 'number' ? saved.drafts.commentSent : null,
  };
  /** The user's comment to show once it is there: { author, from, saved }; or null. */
  let own = drafts.commentSent && { author: drafts.commentSent.author, from: drafts.commentSent.from, saved: false };
  // One saved before there were two editors is Markdown.
  if (drafts.description && drafts.description.mode !== 'formatted') drafts.description.mode = 'markdown';
  /** Edits waiting for the host's answer: op -> true. */
  const busy = { summary: !!drafts.summary?.sent, description: !!drafts.description?.sent, comment: !!drafts.commentSent };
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
  const LINK_KINDS = { url: 'Web', file: 'File', folder: 'Folder', item: 'Item', outlook: 'Outlook', note: 'Note' };
  const LINK_ICONS = { url: 'link-external', file: 'file', folder: 'folder', item: 'link', outlook: 'mail', note: 'note' };
  const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
  const statusWord = (s) => STATUS_WORDS[s] || cap(String(s).replace(/_/g, ' '));

  const app = document.getElementById('app');
  const save = () => vscode.setState({ collapsed, scroll, place, reading: { ...reading, open: [...reading.open] }, drafts, showTouched, historyLimit: past.limit });

  /**
   * Saves, and tells the host the text of `field` now, or that there is none unsent: it keeps it for a closed tab and a
   * reloaded window (SA-794). A summary or description nobody has changed is not unsent, unless a save is running: the
   * vault's text is about to be another one then.
   */
  function keepText(field) {
    save();
    const d = drafts[field];
    let draft = null;
    if (field === 'comment') draft = d.trim() ? { text: d, sent: drafts.commentSent } : null;
    else if (d && (d.ahead || d.sent || d.text !== d.base)) draft = { text: d.text, base: d.base, mode: d.mode, saving: d.sent?.n, ahead: d.ahead ? { source: d.source, doc: d.doc } : null };
    vscode.postMessage({ type: 'unsent', field, root: field === 'comment' ? drafts.commentRoot : d?.root, draft });
  }

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const DATE_AND_TIME = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  /** A time as short local text; one that can't be read stays as it is. */
  function timeText(iso, parts = DATE_AND_TIME) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso ?? '') : d.toLocaleString(undefined, parts);
  }

  /**
   * A time as a short local date and time, with the ISO time in its tooltip. With only some `parts` shown, the tooltip is
   * the whole local time instead, on the same day as the timeline's divider.
   */
  function when(iso, parts) {
    if (Number.isNaN(new Date(iso).getTime())) return `<span class="odd-time">${esc(iso)}</span>`;
    const tip = parts ? timeText(iso, { weekday: 'short', ...DATE_AND_TIME }) : iso;
    return `<time datetime="${esc(iso)}" title="${esc(tip)}">${esc(timeText(iso, parts))}</time>`;
  }

  /** A date with no time, such as a due date, as a short local date; one that can't be read stays as it is. */
  function day(date) {
    const d = new Date(`${date}T12:00`);
    return Number.isNaN(d.getTime()) ? String(date) : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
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

  /** The type and key, the summary, and the fields as names and values. A `plain` chip's value is drawn as text. */
  function header(m, live) {
    const f = m.fields;
    const rows = [];
    const field = (key, name, ...values) => rows.push(`<div class="field f-${key}"><dt>${name}</dt><dd>${values.join('')}</dd></div>`);
    field('status', 'Status', editChip(live, 'status', `status s-${esc(f.status)}`, STATUS_ICONS[f.status] || 'circle-outline', statusWord(f.status), `Status: ${statusWord(f.status)}`, `Status: ${statusWord(f.status)}. Change the status`));
    field('priority', 'Priority', editChip(live, 'priority', `plain prio p-${esc(f.priority)}`, PRIORITY_ICONS[f.priority], cap(f.priority), `Priority: ${cap(f.priority)}`, `Priority: ${cap(f.priority)}. Change the priority`));
    if (f.assignee) field('assignee', 'Assignee', editChip(live, 'assignee', 'plain assignee', '', f.assignee, `Assignee: ${f.assignee}`, `Assignee: ${f.assignee}. Change the assignee`));
    else if (live) field('assignee', 'Assignee', editChip(live, 'assignee', 'add-assignee', 'person-add', 'Assign…', 'Unassigned. Assign it', 'Assign it'));
    if (f.reporter) field('reporter', 'Reporter', chip('plain reporter', '', f.reporter, `Reporter: ${f.reporter}`));
    if (f.category) field('category', 'Category', chip('plain category', '', f.category, `Category: ${f.category}`));
    if (typeof f.estimate === 'number') field('estimate', 'Estimate', chip('plain estimate', '', String(f.estimate), `Estimate: ${f.estimate}`));
    if (f.startDate) field('start', 'Start', chip('plain start', '', day(f.startDate), `Start date: ${f.startDate}`));
    if (f.dueDate) field('due', 'Due', chip('plain due', '', day(f.dueDate), `Due date: ${f.dueDate}`));
    if (f.cadence) field('cadence', 'Repeats', chip('plain cadence', '', cap(f.cadence), `Repeats: ${f.cadence}`));
    if (f.updated) field('updated', 'Updated', `<span class="chip plain updated">${when(f.updated)}</span>`);
    if (f.parent) {
      const p = f.parent;
      const about = p.missing ? '(no such item)' : p.summary;
      field('parent', 'Parent', `<button class="chip plain parent" data-item="${esc(p.key)}" title="${esc(`Parent: ${p.key} ${about}`)}"><i class="codicon codicon-arrow-up"></i><span><b>${esc(p.key)}</b> ${esc(about)}</span></button>`);
    }
    const labels = f.labels.map((l) => editChip(live, 'labels', 'label', 'tag', l, `Label: ${l}`, `Label: ${l}. Change the labels`, ` data-label="${esc(l)}"`));
    if (live) labels.push(editChip(live, 'labels', 'add-label', 'add', f.labels.length ? 'Labels…' : 'Add label…', 'Add or remove labels', 'Add or remove labels'));
    if (labels.length) field('labels', 'Labels', ...labels);
    const times = [f.created && `Created ${f.created}`, f.updated && `Updated ${f.updated}`].filter(Boolean).join('\n');
    const title =
      live && drafts.summary
        ? '<div class="slot" data-slot="summary"></div>'
        : `<h1 class="summary">${esc(m.summary)}</h1>${live ? '<button class="icon-btn edit-summary" data-edit="summary" title="Edit the summary" aria-label="Edit the summary"><i class="codicon codicon-edit"></i></button>' : ''}`;
    return `<header class="head">
      <div class="eyebrow">
        ${chip(`type t-${esc(f.type)}`, TYPE_ICONS[f.type] || 'circle-outline', cap(f.type), `Type: ${cap(f.type)}`)}
        <span class="key" title="${esc(times || m.key)}">${esc(m.key)}</span>
      </div>
      <div class="title-line">${title}</div>
      <dl class="fields" aria-label="Fields">${rows.join('')}</dl>
      ${m.ready ? '<div class="head-actions"><button class="btn start-worker" data-action="startWorker" title="Start a Claude Code session that claims this item and works it"><i class="codicon codicon-play"></i>Start a Worker</button></div>' : ''}
      ${errorLine('picker')}
    </header>`;
  }

  // ---------- the comments' timeline (SA-664) ----------

  /** The marks of the known roles: [icon, class]. Any other role has its first letter, on grey. */
  const ROLE_MARKS = new Map([
    ['orchestrator', ['compass', 'r-orchestrator']],
    ['reviewer', ['law', 'r-reviewer']],
    ['release-manager', ['package', 'r-release']],
    ['user', ['person', 'r-user']],
  ]);
  /** What the host says a comment is (src/vaultCommentKind.ts), as the sentence after its role. */
  const KIND_SAYS = {
    handoff: 'handed off',
    plan: 'wrote a plan',
    approved: 'approved the plan',
    changes: 'asked for changes',
    ready: 'reviewed it as ready',
    'plan-changes': 'asked for changes to the plan',
    'plan-ready': 'reviewed the plan as ready',
    said: 'recorded what the user said',
    released: 'released it',
  };

  /** `ext-worker@a-branch` is the role ext-worker on a branch; a name with no @ is all role. */
  function splitAuthor(author) {
    const at = author.indexOf('@');
    return at > 0 ? { role: author.slice(0, at), where: author.slice(at + 1) } : { role: author, where: '' };
  }

  const roleMark = (role) => ROLE_MARKS.get(role) || (/.-worker$/.test(role) ? ['tools', 'r-worker'] : [null, 'r-other']);

  /** A role's first character that can be seen, past spaces and invisible marks such as those that set the direction. */
  const firstLetter = (role) => (/[^\p{C}\p{Z}\p{M}\p{DI}\u2800]/u.exec(role)?.[0] ?? '?').toUpperCase();

  /** A role's round mark. `nth` tells apart two of one role on different branches. */
  function mark(role, nth) {
    const [icon] = roleMark(role);
    const inner = icon ? `<i class="codicon codicon-${icon}"></i>` : `<b>${esc(firstLetter(role))}</b>`;
    return `<span class="mark" aria-hidden="true">${inner}${nth ? `<span class="nth">${nth}</span>` : ''}</span>`;
  }

  /** Author -> its number, for each role that wrote from more than one branch, in the order they first wrote. */
  function numberAuthors(comments) {
    const byRole = new Map();
    for (const c of comments) {
      const { role, where } = splitAuthor(c.author);
      if (!where) continue;
      if (!byRole.has(role)) byRole.set(role, new Set());
      byRole.get(role).add(c.author);
    }
    const nth = new Map();
    for (const authors of byRole.values()) if (authors.size > 1) [...authors].forEach((a, i) => nth.set(a, i + 1));
    return nth;
  }

  /** A comment's HTML without a first line that is only `word`, where that is already said beside it. */
  const withoutTitle = (html, word) =>
    html.replace(new RegExp(`^\\s*<p>${word}\\s*(</p>|<br\\s*/?>)\\s*`), (_all, end) => (end === '</p>' ? '' : '<p>'));

  /** A key for each comment that a redraw keeps: its time and author, and a number when an earlier one has both. */
  function commentKeys(comments) {
    const seen = new Map();
    return comments.map((c) => {
      const key = `${c.at} ${c.author}`;
      const n = seen.get(key) || 0;
      seen.set(key, n + 1);
      return n ? `${key} ${n}` : key;
    });
  }

  /** One comment; with `joined`, right after another by the same author, which has named them. */
  function comment(c, i, key, pinned, nth, joined) {
    const { role, where } = splitAuthor(c.author);
    const says = KIND_SAYS[c.kind] || 'commented';
    const latest = i === pinned;
    const tag = c.handoff
      ? `<span class="tag handoff${latest ? '' : ' earlier'}" title="${latest ? 'The latest HANDOFF, pinned at the top' : 'An earlier HANDOFF; the latest is pinned at the top'}"><i class="codicon codicon-arrow-swap" aria-hidden="true"></i>${latest ? 'HANDOFF' : 'HANDOFF (earlier)'}</span>`
      : '';
    const html = c.kind === 'handoff' ? withoutTitle(c.html, 'HANDOFF') : c.kind === 'plan' ? withoutTitle(c.html, 'PLAN') : c.html;
    return `<article class="comment ${roleMark(role)[1]} k-${esc(c.kind || 'none')}${c.handoff ? ' is-handoff' : ''}${latest ? ' is-latest' : ''}${joined ? ' joined' : ''}" data-comment="${i}" data-comment-key="${esc(key)}" aria-label="${esc(`${c.author} ${says}, ${timeText(c.at)}`)}">
      <div class="comment-head">${joined ? '<span class="mark" aria-hidden="true"></span>' : `${mark(role, nth.get(c.author))}<span class="author" title="${esc(c.author)}"><span class="role">${esc(role)}</span>${where ? `<span class="at">@</span><span class="where"><i class="codicon codicon-git-branch" aria-hidden="true"></i>${esc(where)}</span>` : ''}</span>`}<span class="says">${says}</span>${tag}${when(c.at, { hour: '2-digit', minute: '2-digit' })}</div>
      <div class="comment-body"><div class="fold" id="comment-${i}"><div class="md">${html}</div></div></div>
    </article>`;
  }

  /** The buttons that show everyone's comments or one role's, each with its count; none while one role wrote them all. */
  function roleBar(comments) {
    const counts = new Map();
    for (const c of comments) {
      const { role } = splitAuthor(c.author);
      counts.set(role, (counts.get(role) || 0) + 1);
    }
    // Dropped, not only ignored: a comment by that role later must not hide the others again.
    if (reading.role && !counts.has(reading.role)) {
      reading.role = '';
      save();
    }
    if (counts.size < 2) return '';
    const button = (role, name, n) =>
      `<button class="who-chip${role ? ` ${roleMark(role)[1]}` : ''}" data-who="${esc(role)}" aria-pressed="${reading.role === role}">${role ? mark(role) : ''}<span class="name">${esc(name)}</span><span class="n">${n}</span></button>`;
    const names = [...counts].map(([role, n]) => button(role, firstLetter(role) === '?' ? 'No name' : role, n));
    return `<div class="who-bar" role="group" aria-label="Show comments by">${button('', 'Everyone', comments.length)}${names.join('')}</div>`;
  }

  /**
   * The comments of the role chosen in stored order, oldest first, with a divider before the first one of each local day.
   * Those in a row by one author name them once a day.
   */
  function timeline(m) {
    const bar = roleBar(m.comments);
    const nth = numberAuthors(m.comments);
    const keys = commentKeys(m.comments);
    let day = '';
    let last = null;
    const rows = m.comments.map((c, i) => {
      const d = new Date(c.at);
      // Of every comment, shown or not: one whose time can't be read is under the day of the one before it.
      if (!Number.isNaN(d.getTime())) day = d.toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
      if (reading.role && splitAuthor(c.author).role !== reading.role) return '';
      const divider = day === (last?.day ?? '') ? '' : `<div class="day"><span>${esc(day)}</span></div>`;
      const joined = !divider && last?.author === c.author;
      last = { day, author: c.author };
      return divider + comment(c, i, keys[i], m.pinned, nth, joined);
    });
    return `${bar}<div class="thread">${rows.join('')}</div>`;
  }

  // A comment taller than FOLD_OVER shows its first FOLD_TO, both in em, so about 12 and 9 lines of plain text. The gap
  // is there so that a comment is never folded to hide a line or two.
  const FOLD_OVER = 18;
  const FOLD_TO = 13;

  /** Folds the long comments that are not open, by their height as drawn now, and gives each long one its control. */
  function foldComments() {
    // Everything is measured before anything is changed, so the page is laid out once.
    const long = [];
    for (const box of app.querySelectorAll('.comment .fold')) {
      const md = box.firstElementChild;
      const em = parseFloat(getComputedStyle(md).fontSize);
      const top = md.getBoundingClientRect().top;
      const isLong = md.offsetHeight > FOLD_OVER * em;
      const folded = isLong && !reading.open.has(box.closest('.comment').dataset.commentKey);
      // What starts under the cut, or on a line that is nearly gone there.
      const under = folded ? [...md.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().top - top > (FOLD_TO - 1) * em) : [];
      long.push({ box, isLong, folded, under });
    }
    for (const { box, isLong, folded, under } of long) {
      box.classList.toggle('folded', folded);
      // Hidden, so that Tab does not stop on a link that can't be seen.
      box.querySelectorAll('.under-fold').forEach((e) => e.classList.remove('under-fold'));
      under.forEach((e) => e.classList.add('under-fold'));
      let button = box.nextElementSibling;
      if (!isLong) {
        button?.remove();
        continue;
      }
      if (!button) {
        button = el('button', { class: 'tool-btn fold-toggle', 'data-fold': box.closest('.comment').dataset.commentKey, 'aria-controls': box.id });
        box.after(button);
      }
      if (button.getAttribute('aria-expanded') === String(!folded)) continue;
      button.setAttribute('aria-expanded', String(!folded));
      button.innerHTML = `<i class="codicon codicon-chevron-${folded ? 'down' : 'up'}" aria-hidden="true"></i>${folded ? 'Show the whole comment' : 'Show less'}`;
    }
  }
  // A comment's height follows the panel's width and VS Code's font.
  const refold = new ResizeObserver(foldComments);

  /** Shows the comment the user just added, once it is both saved and drawn: whatever role is chosen, and in view. */
  function showOwnComment() {
    if (!own?.saved || state?.kind !== 'open') return;
    const i = state.model.comments.findLastIndex((c, n) => n >= own.from && c.author === own.author);
    if (i < 0) return;
    const { role } = splitAuthor(own.author);
    own = null;
    if (reading.role && reading.role !== role) {
      reading.role = '';
      save();
      keepPlace(render);
    }
    const row = app.querySelector(`[data-comment="${i}"]`);
    const at = row?.getBoundingClientRect();
    if (at && (at.top < 0 || at.bottom > innerHeight)) row.scrollIntoView({ block: at.height > innerHeight ? 'start' : 'nearest' });
  }

  function pinnedCard(m) {
    if (m.pinned === null || m.pinned === undefined) return '';
    const c = m.comments[m.pinned];
    // The card's title says HANDOFF, so the comment's first line, which is only that word, is left out.
    const html = withoutTitle(c.html, 'HANDOFF');
    return `<section class="pinned" aria-label="Latest HANDOFF">
      <div class="pinned-head"><i class="codicon codicon-pinned"></i><span class="label">Latest HANDOFF</span><span class="author">${esc(c.author)}</span>${when(c.at)}</div>
      <div class="pinned-body"><div class="md">${html}</div></div>
    </section>`;
  }

  /** One row naming another item; for a dependency, met or waiting. */
  function relatedRow(r, dep) {
    const status = r.missing ? 'no such item' : statusWord(r.status);
    const icon = r.missing ? 'question' : STATUS_ICONS[r.status] || 'circle-outline';
    const met = dep ? (r.met ? '<span class="met" title="Met: the item is closed"><i class="codicon codicon-check"></i><span>Met</span></span>' : '<span class="unmet" title="Not met yet"><i class="codicon codicon-debug-pause"></i><span>Waiting</span></span>') : '';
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
    const label = `<span class="lkind">${esc(LINK_KINDS[l.type] || 'Link')}</span>${l.label ? `<span class="llabel" title="${esc(l.label)}">${esc(l.label)}</span>` : ''}`;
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
    return section('sessions', 'Sessions', owned.length, body);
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
    return section('history', 'History', null, body);
  }

  /**
   * What the reader is looking at, as { sel, top }: what must stay put when something is added above it, such as a new
   * HANDOFF, which is pinned at the top, or a new change in History. It is the editor they are typing in while that is
   * well in view, else what is at the top of the window. Null at the top of the page.
   */
  function readingPlace() {
    const placeOf = (e, sel) => ({ sel, top: e.getBoundingClientRect().top });
    const typing = document.activeElement;
    // The comment box keeps the keyboard after a comment is sent, so an empty one says nothing.
    // With the draft's editor still to come, the page is new, so the reader has just gone to the box.
    const editor = [summaryEditor, descEditor, ...(commentInput.value.trim() || reopening ? [composer] : [])].find((e) => e.contains(typing));
    if (editor) {
      const { top, bottom, height } = typing.getBoundingClientRect();
      // Half of it, or a few lines of a tall one.
      if (Math.min(bottom, innerHeight) - Math.max(top, 0) >= Math.min(height / 2, 100)) return { ...placeOf(editor, `.${editor.classList[0]}`), typing: true };
    }
    if (window.scrollY <= 0) return null;
    const first = [...app.querySelectorAll('.head, .pinned, .sec:not([data-section="comments"], [data-section="history"]), .comment, [data-section="history"] .sec-top, .commit')].find((e) => e.getBoundingClientRect().bottom > 0);
    if (!first) return null;
    // By its text: its head can grow, and the frame of the latest HANDOFF goes when a newer one comes.
    if (first.matches('.comment')) return placeOf(first.querySelector('.md'), `[data-comment-key="${CSS.escape(first.dataset.commentKey)}"] .md`);
    if (first.matches('.commit')) return placeOf(first, `[data-commit="${CSS.escape(first.dataset.commit)}"]`);
    const section = first.closest('.sec')?.dataset.section;
    // The draft's editor is still to come, and long: what is under it, unless its title is in the window.
    if (reopening && descActions.isConnected && section === 'description' && first.getBoundingClientRect().top < 0) return placeOf(descActions, '.desc-editor .editor-actions');
    return placeOf(first, !section ? `.${first.classList[0]}` : `[data-section="${section}"]${section === 'history' ? ' .sec-top' : ''}`);
  }

  /** What starts a line of its own: the titles, the paragraphs, and the rows of the lists. */
  const lines = () => [...app.querySelectorAll('.head, .pinned, .sec-top, .comment, .md > *, .ProseMirror > *, .sec-body > :not(.md, .thread), .commit')];

  /** Where in `all` a block starts. */
  const startOf = (all, block) => all.findIndex((e) => e.contains(block) || block.contains(e));

  /**
   * The first line that starts in the window, for a new width, which wraps the text anew: as { i, text, top }, `i` counted
   * from its block, since a HANDOFF pinned above adds lines there. The block won't do then, as what is above the line in
   * it gets longer or shorter. Null when none starts there.
   */
  function readingLine() {
    const all = lines();
    // From the block at the top on, as measuring all of a long item takes too long for each scroll.
    const block = app.querySelector(place.sel);
    const from = startOf(all, block);
    // An editor being typed in is held by a line of its own. A pixel is what going back to a line can be off by.
    const i = all.findIndex((e, n) => n >= from && (!place.typing || block.contains(e)) && !e.matches('.under-fold') && e.getBoundingClientRect().top >= -1);
    const top = all[i]?.getBoundingClientRect().top;
    return top < innerHeight ? { i: i - from, text: all[i].textContent.slice(0, 40), top } : null;
  }

  /** Scrolls so that `was` is where it was in the window, or to `y` when it is null or gone. */
  function goBack(was, y) {
    let to = was;
    let e = was && app.querySelector(was.sel);
    if (e && was.line && was.width !== innerWidth) {
      const all = lines();
      const line = all[startOf(all, e) + was.line.i];
      // Not one that is another now, or that a fold hides.
      if (line?.textContent.startsWith(was.line.text) && !line.matches('.under-fold')) [e, to] = [line, was.line];
    }
    window.scrollTo(0, e ? window.scrollY + e.getBoundingClientRect().top - to.top : y);
  }

  /** Runs `redraw`, then puts the focus and the reader's place back. */
  function keepPlace(redraw) {
    const y = window.scrollY;
    const was = readingPlace();
    const focused = focusKeys(document.activeElement);
    redraw();
    findFocus(focused)?.focus({ preventScroll: true });
    goBack(was, y);
    if (returningAt === y) returningAt = window.scrollY;
    // What is held can be elsewhere on the page with no scrolling, so with no scroll event to note it.
    else if (restored) notePlace();
  }

  /** Notes where the reader is now: they have scrolled, or used something that changes the page. */
  function notePlace() {
    returningAt = null;
    scroll = window.scrollY;
    place = readingPlace();
    heldAt = null;
    if (place) Object.assign(place, { width: innerWidth, line: readingLine() });
    save();
  }

  /** The panel's width as last seen, where the page was put for it, or null, and when the reader last scrolled, or may have. */
  let width = innerWidth;
  let heldAt = null;
  let scrolledAt = -Infinity;
  /** The keys that can scroll the page. Ctrl+B can't, but it hides the side bar, which is a new width right after it. */
  const SCROLL_KEYS = /^(Ctrl\+(Home|End)|(Alt\+)?Arrow(Up|Down)|Page(Up|Down)|Home|End|Tab| )$/;
  const scrolls = (e) =>
    SCROLL_KEYS.test(`${e.ctrlKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.metaKey ? 'Cmd+' : ''}${e.key}`) && !(e.key === ' ' && e.target.matches('textarea, input, .ProseMirror'));
  for (const type of ['wheel', 'keydown', 'touchmove']) {
    window.addEventListener(type, (e) => { if (type !== 'keydown' || scrolls(e)) scrolledAt = performance.now(); }, { passive: true });
  }
  // A new width moves the text with no redraw. What was noted before it stays noted until the reader scrolls, so that
  // nothing is lost by dragging the edge back and forth. After `refold`, whose observer is told first.
  new ResizeObserver(() => {
    if (innerWidth === width) return;
    width = innerWidth;
    if (!restored) return;
    // Their scrolling goes on, wherever the browser has it.
    if (returningAt === null && performance.now() - scrolledAt < 300) return notePlace();
    goBack(place, scroll);
    // Not the reader's scrolling, for `restorePlace`.
    if (returningAt !== null) returningAt = window.scrollY;
    heldAt = window.scrollY;
  }).observe(app);

  function bytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  /** A section: its title, which opens and closes it, then its content in a frame. `tools` go beside the title while it is open. */
  function section(key, label, count, body, tools = '') {
    const shut = !!collapsed[key];
    return `<section class="sec" data-section="${esc(key)}">
      <div class="sec-top">
        <button class="sec-header" data-toggle="${esc(key)}" aria-expanded="${!shut}">
          <i class="codicon codicon-chevron-${shut ? 'right' : 'down'} twisty"></i>
          <span class="label">${esc(label)}</span>
          ${count === null ? '' : `<span class="n">${count}</span>`}
        </button>${shut ? '' : tools}
      </div>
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
    return rendered;
  }

  const EDIT_DESCRIPTION = '<button class="tool-btn" data-edit="description" title="Edit the description"><i class="codicon codicon-edit"></i><span>Edit</span></button>';

  function item(m, live) {
    const parts = [header(m, live), pinnedCard(m)];
    parts.push(section('description', 'Description', null, descriptionBody(m, live), live && !drafts.description ? EDIT_DESCRIPTION : ''));
    if (m.dependsOn.length) parts.push(section('dependsOn', 'Depends on', m.dependsOn.length, m.dependsOn.map((r) => relatedRow(r, true)).join('')));
    if (m.dependents.length) parts.push(section('dependents', 'Needed by', m.dependents.length, m.dependents.map((r) => relatedRow(r)).join('')));
    if (m.children.length) parts.push(section('children', 'Children', m.children.length, m.children.map((r) => relatedRow(r)).join('')));
    if (m.backlinks.length) parts.push(section('backlinks', 'Linked from', m.backlinks.length, m.backlinks.map((r) => relatedRow(r)).join('')));
    if (m.links.length) parts.push(section('links', 'Links', m.links.length, m.links.map(linkRow).join('')));
    if (m.sessions?.length) parts.push(renderSessions(m));
    if (m.attachments.length) parts.push(section('attachments', 'Attachments', m.attachments.length, m.attachments.map(attachmentRow).join('')));
    parts.push(
      section(
        'comments',
        'Comments',
        m.comments.length,
        (m.comments.length ? timeline(m) : '<div class="none">No comments.</div>') +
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
    refold.disconnect();
    draw();
    foldComments();
    const thread = app.querySelector('.thread');
    if (thread) refold.observe(thread);
  }

  function draw() {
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

  /**
   * The description's editor: a bar with the switch between the two editors, then the Markdown in a textarea with its
   * preview at the end, or the formatted text, whose buttons are in the bar too.
   */
  const descEditor = el('div', { class: 'desc-editor' });
  /** The bar's buttons: a name, an icon or a letter, what it is, its key, what it runs, and the mark or block it is on for. */
  const FORMATS = [
    ['bold', 'codicon-bold', 'Bold', 'Ctrl+B', (c) => c.toggleBold(), ['bold']],
    ['italic', 'codicon-italic', 'Italic', 'Ctrl+I', (c) => c.toggleItalic(), ['italic']],
    ['code', 'codicon-code', 'Inline code', 'Ctrl+E', (c) => c.toggleCode(), ['code']],
    ['link', 'codicon-link', 'Link…', 'Ctrl+K', null, ['link']],
    ['h1', 'H1', 'Heading 1', 'Ctrl+Alt+1', (c) => c.toggleHeading({ level: 1 }), ['heading', { level: 1 }]],
    ['h2', 'H2', 'Heading 2', 'Ctrl+Alt+2', (c) => c.toggleHeading({ level: 2 }), ['heading', { level: 2 }]],
    ['h3', 'H3', 'Heading 3', 'Ctrl+Alt+3', (c) => c.toggleHeading({ level: 3 }), ['heading', { level: 3 }]],
    ['bullets', 'codicon-list-unordered', 'Bulleted list', 'Ctrl+Shift+8', (c) => c.toggleBulletList(), ['bulletList']],
    ['numbers', 'codicon-list-ordered', 'Numbered list', 'Ctrl+Shift+7', (c) => c.toggleOrderedList(), ['orderedList']],
    ['quote', 'codicon-quote', 'Quote', 'Ctrl+Shift+B', (c) => c.toggleBlockquote(), ['blockquote']],
    ['codeblock', 'codicon-file-code', 'Code block', 'Ctrl+Alt+C', (c) => c.toggleCodeBlock(), ['codeBlock']],
  ];
  /** Those a code block has no place for. `editor.can()` is no guide: it says no to bold on text that is italic. */
  const INLINE = ['bold', 'italic', 'code', 'link'];
  const descBar = el('div', { class: 'desc-bar' });
  const descFormats = el(
    'div',
    { class: 'desc-formats', role: 'toolbar', 'aria-label': 'Formatting' },
    FORMATS.map(
      ([name, icon, label, key]) =>
        `<button class="icon-btn" data-format="${name}" aria-pressed="false" aria-label="${esc(label)}" title="${esc(`${label} (${key})`)}">${icon.startsWith('codicon-') ? `<i class="codicon ${icon}"></i>` : `<b>${icon}</b>`}</button>`,
    ).join(''),
  );
  const descSwitch = el('button', { class: 'tool-btn desc-switch', 'data-switch': '' });
  descBar.append(descFormats, descSwitch);
  /** The link's address, asked for under the bar. */
  const linkBox = el('div', { class: 'link-box', hidden: '' });
  const linkInput = el('input', { type: 'text', class: 'link-input', 'aria-label': "The link's address", placeholder: 'https://…', spellcheck: 'false' });
  const linkActions = el('div', { class: 'link-actions' }, '<button class="tool-btn" data-link-box="apply">Apply</button><button class="tool-btn" data-link-box="remove">Remove Link</button><button class="tool-btn" data-link-box="close">Cancel</button>');
  const linkProblem = el('div', { class: 'link-problem', role: 'alert' });
  linkBox.append(linkInput, linkActions, linkProblem);
  /** Why the description is in the Markdown editor although the formatted one was asked for. */
  const descWhy = el('div', { class: 'desc-why', role: 'status' });
  const descRich = el('div', { class: 'desc-rich' });
  const descInput = el('textarea', { class: 'desc-input', 'aria-label': 'Description, in Markdown', rows: '12', spellcheck: 'true' });
  const descActions = el(
    'div',
    { class: 'editor-actions' },
    '<button class="btn primary" data-editor="save-description">Save</button><button class="btn" data-editor="cancel-description">Cancel</button><span class="hint">Ctrl+Enter saves</span>',
  );
  const descNote = el('div', { class: 'editor-note' });
  const descPreview = el('div', { class: 'desc-preview md', 'aria-label': 'Preview' });
  descEditor.append(descBar, linkBox, descWhy, descRich, descInput, descActions, descNote, el('div', { class: 'preview-head' }, '<i class="codicon codicon-preview"></i>Preview'), descPreview);

  /** Puts the editors back in their slots after a redraw, keeping focus, the caret and what is typed. */
  function placeEditors(active) {
    for (const [slotName, node, input, field] of [
      ['summary', summaryEditor, summaryInput, 'summary'],
      ['description', descEditor, descInput, 'description'],
    ]) {
      const slot = app.querySelector(`[data-slot="${slotName}"]`);
      if (!slot) continue;
      const box = active instanceof HTMLElement && node.contains(active) && active.matches('input, textarea, [contenteditable="true"]') ? active : null;
      const start = box?.selectionStart;
      const end = box?.selectionEnd;
      if (field === 'description') drawDescEditor();
      if (drafts[field].mode !== 'formatted' && input.value !== drafts[field].text) input.value = drafts[field].text;
      slot.replaceWith(node);
      const saving = !!busy[field];
      node.querySelectorAll('[data-editor^="save"]').forEach((b) => (b.disabled = saving || (drafts[field].mode === 'formatted' && !rich)));
      node.classList.toggle('busy', saving);
      const note = field === 'summary' ? summaryNote : descNote;
      const said = errors[field]
        ? `<span class="edit-error" role="alert" data-error="${field}"><i class="codicon codicon-error"></i>${esc(errors[field])}</span>`
        : notes[field]
          ? `<span class="note-text">${esc(notes[field])}</span>`
          : '';
      note.innerHTML = otherVaultLine(field, drafts[field].root) + said;
      if (box) {
        focusOn(box);
        // The formatted editor has its selection in its own state.
        if (typeof start === 'number') box.setSelectionRange(start, end);
      }
    }
  }

  // ---------- the formatted description editor (SA-522) ----------

  /** What the bundle gives while an editor is open, `{ editor, text }`; null with none. Made for the draft shown. */
  let rich = null;
  const richLib = () => window.sessionsaiDescriptionEditor;
  const richBox = () => rich?.editor.view.dom;

  /** Gives `el` the keyboard. The formatted editor puts its selection back into the page itself. */
  function focusOn(el) {
    if (el && el === richBox()) rich.editor.view.focus();
    else el?.focus({ preventScroll: true });
  }

  /** The editor the description is in: the text itself. */
  const descBox = () => (drafts.description?.mode === 'formatted' ? richBox() : descInput);

  let richLoad = null;
  /** Loads the formatted editor's script, once; false when it can't be loaded, and the next call tries again. */
  function loadRich() {
    richLoad ??= new Promise((done) => {
      const script = document.createElement('script');
      script.nonce = nonce;
      script.src = app.dataset.descriptionEditor;
      const ended = () => {
        if (!richLib()) {
          richLoad = null;
          script.remove();
        }
        done(!!richLib());
      };
      script.addEventListener('load', ended);
      script.addEventListener('error', ended);
      document.head.append(script);
    });
    return richLoad;
  }

  function closeRich() {
    clearTimeout(textTimer);
    rich?.editor.destroy();
    rich = null;
    descRich.textContent = '';
    linkBox.hidden = true;
  }

  let textTimer = 0;
  /** Brings the draft's Markdown up to date with what the formatted editor holds. */
  function syncText() {
    clearTimeout(textTimer);
    const d = drafts.description;
    if (!rich || !d?.doc) return;
    d.text = rich.text();
    delete d.ahead;
  }

  /**
   * Opens the draft `d` in the formatted editor: on its text, or on the document it was left with. When that editor
   * can't hold the text, the draft is Markdown, with the reason. Says whether it opened.
   */
  function openRich(d) {
    closeRich();
    const source = d.doc ? d.source : d.text;
    let opened;
    let why;
    if (!richLib()) why = 'The formatted editor could not be loaded, so this is the text as Markdown.';
    else {
      try {
        opened = richLib().openDescription(source, {
          element: descRich,
          doc: d.doc,
          editorProps: {
            attributes: { class: 'md', role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Description, formatted', spellcheck: 'true' },
            handleKeyDown: (_view, e) => onRichKey(e),
          },
          onUpdate: ({ editor }) => {
            // The document at once, so a tab switch loses nothing; its Markdown takes longer in a long text.
            d.doc = editor.getJSON();
            d.ahead = true;
            clearTimeout(textTimer);
            textTimer = setTimeout(() => {
              syncText();
              keepText('description');
            }, 200);
            keepText('description');
          },
          onTransaction: drawFormats,
        });
        why = `The formatted editor can't open this text as it is. ${opened.reason}`;
      } catch (err) {
        console.error(err);
        why = 'The formatted editor failed to start, so this is the text as Markdown.';
      }
    }
    if (opened?.editor) {
      rich = opened;
      Object.assign(d, { mode: 'formatted', source, why: '' });
      drawFormats();
      return true;
    }
    descRich.textContent = '';
    Object.assign(d, { mode: 'markdown', why });
    delete d.source;
    delete d.doc;
    delete d.ahead;
    return false;
  }

  /** The answer to a save, while the draft's text is not known until its editor is open again; or null. */
  let lateAnswer = null;
  let reopening = false;
  /** A draft left in the formatted editor when the tab was hidden: it opens there again, the page being a new one. */
  async function reopenRich() {
    if (reopening) return;
    reopening = true;
    descRich.innerHTML = '<div class="none" role="status">Opening the editor…</div>';
    await loadRich();
    const d = drafts.description;
    const due = d?.mode === 'formatted' && !rich;
    // All of it in `keepPlace`, since the browser scrolls when a long text comes in above what it shows.
    keepPlace(() => {
      reopening = false;
      if (!due) return;
      openRich(d);
      if (d.ahead) syncText();
      keepText('description');
      const late = lateAnswer;
      lateAnswer = null;
      if (late) onEditResult(late);
      render();
    });
    if (due && d.mode === 'markdown') {
      requestPreview();
      // Its box scrolls by itself, so a place far into the text is not on the page: the editor's top, which says why.
      if (returningAt !== null && place && descEditor.closest(place.sel)) place = { sel: '.desc-editor', top: Math.max(place.top, 0) };
      save();
    }
    // Shown again with the draft open, the text the reader was in is only now there.
    restorePlace();
  }

  /** The description editor's own parts for the draft now, the textarea's text aside. */
  function drawDescEditor() {
    const d = drafts.description;
    const formatted = d.mode === 'formatted';
    if (formatted && !rich) void reopenRich();
    descEditor.classList.toggle('is-formatted', formatted);
    const to = formatted ? ['markdown', 'Markdown', 'Edit as Markdown text'] : ['edit', 'Formatted', 'Edit as formatted text'];
    const html = `<i class="codicon codicon-${to[0]}"></i><span>${to[1]}</span>`;
    if (descSwitch.innerHTML !== html) descSwitch.innerHTML = html;
    descSwitch.title = to[2];
    descWhy.innerHTML = !formatted && d.why ? `<i class="codicon codicon-info"></i><span>${esc(d.why)}</span>` : '';
  }

  /** Which of the bar's buttons are on where the caret is, and which have no place there. */
  function drawFormats() {
    if (!rich) return;
    const inCode = rich.editor.isActive('codeBlock');
    for (const [name, , , , , on] of FORMATS) {
      const button = descFormats.querySelector(`[data-format="${name}"]`);
      button.setAttribute('aria-pressed', String(rich.editor.isActive(...on)));
      button.disabled = inCode && INLINE.includes(name);
    }
  }

  /** The keys the page has in the formatted editor; the editor's own are left to it. */
  function onRichKey(e) {
    if (e.isComposing) return false;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      saveEdit('description');
      return true;
    }
    if (e.key === 'Escape') {
      syncText();
      // As in the Markdown editor: only an untouched draft.
      if (drafts.description?.text !== drafts.description?.base) return false;
      cancelEdit('description');
      return true;
    }
    if (e.keyCode === 75 && !e.shiftKey && !e.altKey && richLib().isEditorKey(e)) {
      openLinkBox();
      return true;
    }
    return false;
  }

  // On the editor's parent, so after the editor itself, and before VS Code's own listeners, which are on the window and
  // take a key for its key bindings, or open a link that is clicked, even when the page has used the event.
  descRich.addEventListener('keydown', (e) => {
    if (!richLib()?.isEditorKey(e)) return;
    e.preventDefault();
    e.stopPropagation();
  });
  for (const type of ['click', 'auxclick']) {
    descRich.addEventListener(type, (e) => {
      if (!e.target.closest('a[href]')) return;
      e.preventDefault();
      e.stopPropagation();
    });
  }

  // A press on the bar leaves the keyboard, and so the selection to format, in the text.
  descFormats.addEventListener('mousedown', (e) => e.preventDefault());
  descFormats.addEventListener('click', (e) => {
    const name = e.target.closest('[data-format]')?.dataset.format;
    if (!name || !rich) return;
    if (name === 'link') {
      openLinkBox();
      return;
    }
    const run = FORMATS.find((f) => f[0] === name)[4];
    focusOn(richBox());
    rememberFocus(richBox());
    run(rich.editor.chain()).run();
  });

  /** Asks for the address of the link the caret is in, or of one to make from the selection. */
  function openLinkBox() {
    if (!rich || rich.editor.isActive('codeBlock')) return;
    linkInput.value = rich.editor.getAttributes('link').href || '';
    linkProblem.textContent = '';
    linkActions.querySelector('[data-link-box="remove"]').hidden = !rich.editor.isActive('link');
    linkBox.hidden = false;
    linkInput.focus();
    linkInput.select();
  }

  function closeLinkBox() {
    linkBox.hidden = true;
    focusOn(richBox());
  }

  function applyLink() {
    if (!rich) return;
    const { editor } = rich;
    const typed = linkInput.value;
    const inLink = editor.isActive('link');
    if (inLink && typed === editor.getAttributes('link').href) {
      closeLinkBox();
      return;
    }
    const href = richLib().linkAddress(typed);
    if (!href) {
      linkProblem.textContent = 'Enter an http, https or mailto address.';
      return;
    }
    if (inLink) editor.chain().extendMarkRange('link').setLink({ href }).run();
    else if (editor.state.selection.empty) {
      // With nothing selected the address is the text too. The file ends a link's text at a `]`.
      const text = href.replace(/[[\]]/g, (c) => (c === '[' ? '%5B' : '%5D'));
      editor.commands.insertContent({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] });
    } else {
      const before = editor.state.doc;
      editor.commands.setLink({ href });
      if (before.eq(editor.state.doc)) {
        linkProblem.textContent = "Code can't be a link.";
        return;
      }
    }
    closeLinkBox();
  }

  linkInput.addEventListener('keydown', (e) => {
    if (e.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    e.preventDefault();
    if (e.key === 'Enter') applyLink();
    else closeLinkBox();
  });
  linkActions.addEventListener('click', (e) => {
    const what = e.target.closest('[data-link-box]')?.dataset.linkBox;
    if (what === 'apply') applyLink();
    else if (what === 'close') closeLinkBox();
    else if (what === 'remove') {
      rich?.editor.chain().extendMarkRange('link').unsetLink().run();
      closeLinkBox();
    }
  });

  /** Goes over to the other editor with the draft as it is; the choice is kept for every item. */
  async function switchDescEditor() {
    const d = drafts.description;
    if (!d || busy.description || (d.mode === 'formatted' && !rich)) return;
    if (d.mode === 'formatted') {
      syncText();
      closeRich();
      Object.assign(d, { mode: 'markdown', why: '' });
      delete d.source;
      delete d.doc;
    } else {
      await loadRich();
      if (drafts.description !== d || d.mode !== 'markdown' || busy.description) return;
      openRich(d);
    }
    keepText('description');
    keepPlace(render);
    if (d.mode === 'markdown') requestPreview();
    focusOn(descBox());
    // One the text can't be opened in was not chosen.
    if (!d.why) vscode.postMessage({ type: 'descriptionEditor', editor: d.mode });
  }
  descSwitch.addEventListener('click', () => void switchDescEditor());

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
  // The next mark on the timeline, dashed: who the comment will be by.
  const composerHead = el('div', { class: 'composer-head' });
  composer.append(composerHead, commentInput, composerActions, composerNote);
  commentInput.value = drafts.comment;

  /** Who the comment is signed as, from the host's last state; null when the setting is not a name. */
  const commentAuthorNow = () => (state?.kind === 'open' && state.commentAs && typeof state.commentAs.author === 'string' ? state.commentAs.author : null);

  /** The composer's buttons and note for the state now; the textarea itself is never redrawn. */
  function drawComposer() {
    const author = commentAuthorNow();
    const sending = !!busy.comment;
    const html = author
      ? `<button class="btn primary" data-editor="send-comment"${sending || !commentInput.value.trim() ? ' disabled' : ''} title="${esc(`Add the comment, signed ${author}`)}">Comment as ${esc(author)}</button><span class="hint" role="status">${sending ? 'Adding the comment…' : 'Ctrl+Enter sends'}</span>`
      : `<span class="composer-problem" role="status"><i class="codicon codicon-warning"></i>${esc(state?.commentAs?.problem || 'Comment Author is not set.')} Set Agent Vault: Comment Author to sign comments.</span><button class="btn" data-action="openCommentSetting"><i class="codicon codicon-gear"></i>Open Setting</button>`;
    // Only when it changed, so a focused button is not swapped for a copy on every keystroke.
    if (composerActions.innerHTML !== html) composerActions.innerHTML = html;
    const { role, where } = splitAuthor(author || '');
    const head = `${mark(role)}${author ? `<span class="role">${esc(role)}</span>` : ''}<span class="new">new comment</span>${where ? `<span class="where"><i class="codicon codicon-git-branch" aria-hidden="true"></i>${esc(where)}</span>` : ''}`;
    composerHead.className = `composer-head ${author ? roleMark(role)[1] : 'r-other'}`;
    if (composerHead.innerHTML !== head) composerHead.innerHTML = head;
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
    const sent = { n: Date.now(), author: commentAuthorNow(), from: state.model.comments.length };
    drafts.commentSent = sent;
    own = { author: sent.author, from: sent.from, saved: false };
    keepText('comment');
    drawComposer();
    vscode.postMessage({ type: 'addComment', body, root: drafts.commentRoot, n: sent.n });
  }

  commentInput.addEventListener('input', () => {
    // The first text in an empty box ties it to the vault shown now; more typing does not move it to another.
    if (!commentInput.value.trim()) drafts.commentRoot = null;
    else if (!drafts.comment.trim()) drafts.commentRoot = state?.root ?? null;
    drafts.comment = commentInput.value;
    keepText('comment');
    drawComposer();
  });
  commentInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      sendComment();
    }
  });

  /** Where the panel's item has the text each editor starts from. */
  const SOURCE = { summary: 'summary', description: 'descriptionSource' };

  function startEdit(field) {
    if (state?.kind !== 'open' || drafts[field]) return;
    const m = state.model;
    const base = m[SOURCE[field]];
    drafts[field] = { text: base, base, root: state.root };
    if (field === 'description') {
      drafts.description.mode = 'markdown';
      if (state.descriptionEditor !== 'markdown') openRich(drafts.description);
    }
    errors[field] = '';
    notes[field] = '';
    save();
    render();
    if (field === 'summary') {
      summaryInput.focus();
      summaryInput.select();
    } else {
      focusOn(descBox());
      if (drafts.description.mode === 'markdown') requestPreview();
    }
    notePlace();
  }

  /** Starts on the description once the editor it opens in is loaded, so on the text as it is then. */
  async function startDescription() {
    if (state?.kind === 'open' && state.descriptionEditor !== 'markdown') await loadRich();
    startEdit('description');
  }

  function stopEdit(field) {
    if (field === 'description') closeRich();
    drafts[field] = null;
    errors[field] = '';
    notes[field] = '';
    busy[field] = false;
    keepText(field);
    render();
    app.querySelector(field === 'summary' ? '[data-edit="summary"]' : '[data-edit="description"]')?.focus({ preventScroll: true });
  }

  function cancelEdit(field) {
    stopEdit(field);
    notePlace();
  }

  /** Before a save disables its button, which would leave the keyboard nowhere: from the button to the text it saves. */
  function keepInBox(editor, input) {
    if (editor.contains(document.activeElement)) focusOn(input);
  }

  function saveEdit(field) {
    const d = drafts[field];
    if (!d || busy[field] || state?.kind !== 'open' || (d.mode === 'formatted' && !rich)) return;
    if (field === 'summary') keepInBox(summaryEditor, summaryInput);
    else {
      syncText();
      keepInBox(descEditor, descBox());
    }
    busy[field] = true;
    errors[field] = '';
    notes[field] = '';
    d.sent = { n: Date.now() };
    keepText(field);
    render();
    notePlace();
    vscode.postMessage({ type: field === 'summary' ? 'saveSummary' : 'saveDescription', text: d.text, base: d.base, root: d.root, n: d.sent.n });
  }

  /**
   * After a save that took `text`: when more was typed since, which is not in the file, the editor stays open, on a draft
   * that starts from the saved text. Says whether it does.
   */
  function keepTyping(field, text, root) {
    const d = drafts[field];
    if (field === 'description') syncText();
    if (d.text === text) return false;
    d.base = text;
    if (root) d.root = root;
    notes[field] = 'Saved, but without what you typed since then.';
    return true;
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
      keepText('summary');
    }
  });
  summaryInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      saveEdit('summary');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit('summary');
    }
  });
  descInput.addEventListener('input', () => {
    if (drafts.description) {
      drafts.description.text = descInput.value;
      keepText('description');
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
      cancelEdit('description');
    }
  });

  /** The host's answer to an edit. */
  function onEditResult(msg) {
    const op = msg.op;
    const text = op === 'summary' || op === 'description';
    const sent = text ? drafts[op]?.sent : undefined;
    // The draft this save was of was given up while it ran: one open now is another.
    if (text && (!sent || sent.n !== msg.n)) return;
    // An answer the page has had already: the host gives it again to a page that still waits for it.
    if (op === 'comment' && drafts.commentSent?.n !== msg.n) return;
    // With the formatted editor still to open again, its document is ahead of the text, which may be what was saved or not.
    if (op === 'description' && drafts.description.ahead && !rich) {
      lateAnswer = msg;
      return;
    }
    if (sent) delete drafts[op].sent;
    busy[op] = false;
    if (op === 'comment') {
      // Added: the box empties, and the comment comes with the live update. Refused: the text stays, with the reason.
      // The box was locked since the comment was sent, so what is in it is what was sent.
      drafts.commentSent = null;
      if (msg.outcome === 'saved') {
        commentInput.value = '';
        drafts.comment = '';
        drafts.commentRoot = null;
        errors.comment = '';
        if (own) own.saved = true;
      } else {
        own = null;
        if (msg.outcome === 'failed') errors.comment = msg.error || 'Not added.';
      }
      keepText('comment');
      drawComposer();
      return;
    }
    if (msg.outcome === 'saved') {
      if (text && !keepTyping(op, msg.text, msg.root)) {
        stopEdit(op);
        return;
      }
      if (!text) errors.picker = '';
    } else if (msg.outcome === 'failed') {
      if (text) errors[op] = msg.error || 'Not saved.';
      else errors.picker = msg.error || 'Not changed.';
    } else if (text) {
      // The draft and the text it started from both stay, so the next Save asks again while they differ.
      notes[op] = 'Not saved: your draft is kept.';
    }
    if (text) keepText(op);
    render();
  }

  /** Text the host kept for this item from a closed tab or before a reload (SA-794), where the page has none of its own. */
  function takeUnsent({ root, texts }) {
    if (state?.kind !== 'open' || root !== state.root) return;
    for (const field of ['summary', 'description']) {
      const kept = texts[field];
      if (!kept || drafts[field]) continue;
      const { text, base, mode, ahead, saving } = kept;
      drafts[field] = { text, base, mode, root, ...(ahead ? { ...ahead, ahead: true } : {}), ...(saving !== undefined ? { sent: { n: saving } } : {}) };
      // One whose save is still to be answered here gets its note with the answer.
      busy[field] = saving !== undefined;
      notes[field] = busy[field] ? '' : 'You typed this earlier and did not save it.';
      keepText(field);
    }
    if (texts.comment && !drafts.comment.trim()) {
      const { text, sent } = texts.comment;
      commentInput.value = text;
      Object.assign(drafts, { comment: text, commentRoot: root, commentSent: sent || null });
      busy.comment = !!sent;
      own = sent ? { author: sent.author, from: sent.from, saved: false } : null;
      keepText('comment');
    }
    render();
    if (texts.description && drafts.description.mode === 'markdown') {
      descInput.value = drafts.description.text;
      requestPreview();
    }
  }

  // ---------- input ----------

  app.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (a) {
      // Every link in rendered markdown goes through the host's URL rule; the webview never follows one itself. VS Code's
      // own script around the page would open it too, by its own rule and whatever the page did with it, so the click
      // goes no further than here.
      e.preventDefault();
      e.stopPropagation();
      vscode.postMessage({ type: 'openHref', href: a.getAttribute('href') });
      return;
    }
    const action = e.target.closest('[data-action]');
    if (action) {
      vscode.postMessage({ type: action.dataset.action, root: state?.root });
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
      notePlace();
      return;
    }
    const fold = e.target.closest('[data-fold]');
    if (fold) {
      const key = fold.dataset.fold;
      if (!reading.open.delete(key)) reading.open.add(key);
      foldComments();
      // Folded from its end, a long one leaves the window: its start comes back, and the control with it.
      const top = fold.closest('.comment').getBoundingClientRect().top;
      if (top < 0 && !reading.open.has(key)) window.scrollBy(0, top - 8);
      notePlace();
      return;
    }
    const who = e.target.closest('[data-who]');
    if (who) {
      reading.role = who.dataset.who;
      // The buttons are what must stay put: the comments under them are others now.
      const y = window.scrollY;
      render();
      app.querySelector(`[data-who="${CSS.escape(reading.role)}"]`)?.focus({ preventScroll: true });
      window.scrollTo(0, y);
      notePlace();
      return;
    }
    if (state?.kind !== 'open') return;
    const editor = e.target.closest('[data-editor]');
    if (editor) {
      const [verb, field] = editor.dataset.editor.split('-');
      if (verb === 'send') sendComment();
      else if (verb === 'save') saveEdit(field);
      else cancelEdit(field);
      return;
    }
    const edit = e.target.closest('[data-edit]');
    if (edit) {
      const op = edit.dataset.edit;
      if (op === 'summary') {
        startEdit(op);
      } else if (op === 'description') {
        void startDescription();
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
      notePlace();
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
    // Not when it is the browser's own, for a new width, or `goBack`'s after it or on the way back to `place`.
    () => innerWidth === width && ![heldAt, returningAt].includes(window.scrollY) && notePlace(),
    { passive: true },
  );
  // Neither scrolls, and each can change what is held: the editor being typed in is, once it has the keyboard.
  for (const type of ['focusin', 'input']) {
    app.addEventListener(type, (e) => restored && e.target.matches('textarea, input, .ProseMirror') && notePlace());
  }

  /** Selectors that find a control again after a redraw, the first that matches being the one; none for no control. */
  function focusKeys(el) {
    if (!el || el === document.body) return [];
    // Every label's chip opens the same picker. One whose label is gone leaves it to the chip that is always there.
    if (el.dataset?.edit === 'labels') return [...(el.dataset.label === undefined ? [] : [`[data-label="${CSS.escape(el.dataset.label)}"]`]), '.chip.add-label'];
    // A History button can go with its own click (the last page, a retry): the section's title takes the keyboard then.
    if (el.dataset?.history) return [`[data-history="${CSS.escape(el.dataset.history)}"]`, '[data-toggle="history"]'];
    // A role's button goes when its last comment does; the one for everyone is then the one that is on.
    if (el.hasAttribute?.('data-who')) return [`[data-who="${CSS.escape(el.dataset.who)}"]`, '[data-who=""]'];
    for (const attr of ['data-fold', 'data-toggle', 'data-link', 'data-attachment', 'data-copy', 'data-edit', 'data-editor', 'data-session', 'data-touched', 'data-format', 'data-switch', 'data-link-box']) {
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
      // The formatted editor first: a link in it is only text there.
      rememberFocus(e.target.closest?.('[contenteditable="true"]') ?? e.target.closest?.('button, input, textarea, a[href]'));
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
    focusOn(el);
  });

  let restored = false;
  /**
   * Where the page is while the tab, shown again, is on its way back to `place`: until it has its history, its font and
   * the formatted editor of a draft, or `notePlace` notes another place; else null. `place` stays as it was saved till
   * then, so nothing is lost when the tab is hidden again first.
   */
  let returningAt = null;
  /** Goes there as far as the page is long enough now, unless the reader has scrolled meanwhile. */
  function restorePlace() {
    if (window.scrollY !== returningAt) returningAt = null;
    if (returningAt === null) return;
    goBack(place, scroll);
    // Done once nothing more is to come that moves the page.
    const done = !past.loading && !reopening && document.fonts.status === 'loaded';
    returningAt = done ? null : window.scrollY;
    // The text can be another than when the tab was hidden, and nothing may scroll. Not at the top: the page can be too
    // short to go back now, and long again the next time.
    if (done && window.scrollY > 0) notePlace();
  }
  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg?.type === 'editResult') {
      keepPlace(() => onEditResult(msg));
      showOwnComment();
      return;
    }
    if (msg?.type === 'unsent') {
      keepPlace(() => takeUnsent(msg));
      return;
    }
    if (msg?.type === 'history') {
      if (collapsed.history || state?.kind !== 'open') return;
      past.loading = false;
      past.limit = msg.limit;
      past.problem = msg.history.kind === 'failed' ? msg.history.message : '';
      if (!past.problem) past.answer = msg.history;
      keepPlace(render);
      // Shown again with the section open, the page is only now long enough to go back to where the reader was.
      restorePlace();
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
        if (state.kind === 'open' && state.root !== reading.root) {
          // Another vault's item, with comments of its own.
          reading.role = '';
          reading.open.clear();
          reading.root = state.root;
          save();
        }
        render();
      });
      showOwnComment();
      // A live redraw keeps the reader where they were; the saved position comes back once, with the first item.
      if (!restored && state.kind === 'open') {
        restored = true;
        returningAt = window.scrollY;
        if (!collapsed.history) askHistory(past.limit);
        restorePlace();
        // The icons' font comes later, and moves some lines by a pixel or two.
        void document.fonts.ready.then(restorePlace);
      }
    } else if (msg?.type === 'reduceMotion') {
      const value = msg.value === 'on' || msg.value === 'off' ? msg.value : 'auto';
      document.body.classList.remove('reduce-motion-on', 'reduce-motion-off', 'reduce-motion-auto');
      document.body.classList.add(`reduce-motion-${value}`);
    }
  });

  render();
  // For each save still running when the tab was hidden, the host gives its answer again once there is one.
  const waits = ['summary', 'description'].filter((op) => drafts[op]?.sent).map((op) => ({ op, n: drafts[op].sent.n, root: drafts[op].root }));
  if (drafts.commentSent) waits.push({ op: 'comment', n: drafts.commentSent.n, root: drafts.commentRoot });
  vscode.postMessage({ type: 'ready', waits });
  // A draft kept while the tab was hidden comes back with its preview; a formatted one opens once the item is drawn.
  if (drafts.description?.mode === 'markdown') {
    descInput.value = drafts.description.text;
    requestPreview();
  }
})();
