// Transcript page interactions: header actions, copy buttons, tool toggle, jump-to-latest.
(function () {
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  /** Rewind on a prompt (SA-324), as the last chat state gave it: offered in this tab, and why it is greyed out now. */
  let rewindState = { offered: false, why: '' };
  const REWIND_TITLE = 'Rewind to before this prompt';
  // A new tab is focused by the workbench before its page exists, and that focus is lost; the extension gives it again.
  // Only once the page's `load` has fired: VS Code's webview host keeps a new page in a hidden pending frame until then
  // and only makes it the frame that takes focus on that event. A focus request that arrives sooner, while there is no
  // such frame yet, goes to the host itself and the keyboard can stay where it was (SA-70).
  // `touched`: the reader clicked or pressed a key in the page before that. The host shows a page whose `load` is slow
  // to come, so its buttons work by then, and focusing the page again would close the picker one of them opened (SA-473).
  let touched = false;
  const touch = () => (touched = true);
  const pageLoaded = () => {
    for (const type of ['pointerdown', 'keydown']) window.removeEventListener(type, touch, true);
    vscode.postMessage({ command: 'pageLoaded', touched });
  };
  if (document.readyState === 'complete') pageLoaded();
  else {
    for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, touch, true);
    window.addEventListener('load', pageLoaded, { once: true });
  }

  /** The page's zoom, 1 at 100% (see "zoom" below). */
  function zoomFactor() {
    return Number(document.body.style.zoom) || 1;
  }

  // The conversation scrolls in <body>, not the window (transcript.css). <body> stops at the docked Session details
  // panel, so its scrollbar stands between the conversation and the panel rather than beyond the panel, beside the
  // panel's own (SA-291). These read and move that scroll in the window's pixels, as the window's own scroll was read:
  // <body> carries the zoom, so its scrollTop and scrollHeight are in its unzoomed pixels.
  const scroller = document.body;
  /** How far the conversation is scrolled. */
  const pageTop = () => scroller.scrollTop * zoomFactor();
  /** How tall the scrolled content is. */
  const pageHeight = () => scroller.scrollHeight * zoomFactor();
  /** How much of it shows at once. */
  const pageView = () => scroller.clientHeight * zoomFactor();
  /** Within this many pixels of the bottom, the reader is following along and new messages scroll into view. */
  const AT_BOTTOM = 80;
  const fromBottom = () => pageHeight() - (pageTop() + pageView());
  /** Whether the page was at its end before its tab changed size, kept by noteEnd (below). */
  let atEnd = false;
  /** Where the page was left short of its end, to keep a card's focused control in view (a holdPlace); else null. */
  let heldShort = null;
  /**
   * What a hold is compared by: how far the page is scrolled, where the conversation starts on it (below the header),
   * and how tall the conversation and the chat's pending part are together. The message box is in none of them: it gets
   * taller as the user types, and moves nothing the reader is looking at.
   */
  function holdPlace() {
    const talk = document.querySelector('.conversation')?.getBoundingClientRect();
    const live = document.getElementById('chat-live')?.getBoundingClientRect();
    const top = pageTop();
    return { top, start: top + (talk?.top ?? 0), height: (talk?.height ?? 0) + (live?.height ?? 0) };
  }
  /** Whether the header above changed height since the hold and the browser scrolled the page along with it. */
  const carriedByHeader = (now) => Math.abs(now.start - heldShort.start) >= 1 && Math.abs(now.top - heldShort.top - (now.start - heldShort.start)) < 1;
  /** Whether the reader has not scrolled since the page was held short. */
  const heldThere = (now) => !!heldShort && (now.top === heldShort.top || carriedByHeader(now));
  /** Whether new messages scroll into view, asked before they are drawn. */
  const followsEnd = () => fromBottom() <= AT_BOTTOM || heldThere(holdPlace());
  /**
   * Brings the end into view after something was drawn, still short of it for that control while the page is held so.
   * `keep`: short of it for that control in any case.
   */
  function followToEnd(keep = false) {
    const held = keep || !!heldShort;
    scrollPageTo(pageHeight());
    if (held) bringFocusBack();
  }
  function scrollPageTo(top, behavior = 'auto') {
    if (top >= pageHeight()) {
      atEnd = true;
      heldShort = null;
    }
    scroller.scrollTo({ top: top / zoomFactor(), behavior });
  }
  function scrollPageBy(dy, behavior = 'auto') {
    scroller.scrollBy({ top: dy / zoomFactor(), behavior });
  }

  // A start's SessionStart hooks row (SA-417) the user opened stays open in this tab: when the live reply is drawn
  // again, and when the logged reply's row, with the same key, takes the live one's place.
  const hooksOpen = new Set();
  document.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.matches('.chat-start-hooks') || !d.dataset.hooksKey) return;
      if (d.open) hooksOpen.add(d.dataset.hooksKey);
      else hooksOpen.delete(d.dataset.hooksKey);
    },
    true,
  );
  /** Opens again the rows the user had open, in what was just drawn. */
  function keepHooksOpen(root) {
    if (!hooksOpen.size || !root) return;
    root.querySelectorAll('details.chat-start-hooks[data-hooks-key]').forEach((d) => {
      if (hooksOpen.has(d.dataset.hooksKey)) d.open = true;
    });
  }

  /** Where the header ends when the pin button has pinned it, in the window's pixels; 0 when it isn't pinned. */
  function pinnedBottom() {
    if (!document.body.classList.contains('header-pinned')) return 0;
    return document.querySelector('.hero')?.getBoundingClientRect().bottom ?? 0;
  }

  /** How far a box must scroll so [start, end] sits at `block` ('start', 'center' or 'nearest') of [viewStart, viewEnd]. */
  function alignBy(start, end, viewStart, viewEnd, block) {
    if (block === 'start') return start - viewStart;
    if (block === 'center') return (start + end) / 2 - (viewStart + viewEnd) / 2;
    if ((start < viewStart && end > viewEnd) || (start >= viewStart && end <= viewEnd)) return 0;
    return start < viewStart ? start - viewStart : Math.min(end - viewEnd, start - viewStart);
  }

  /**
   * Brings `el` into view the way `el.scrollIntoView({ block, behavior })` would, but scrolls only this page's own
   * scrollers: the scrolling boxes around it (a tool's output, a wide code block), then <body>. `scrollIntoView`
   * scrolls every scrollable box up through the frames as well, VS Code's own box around this webview among them, and
   * that box left scrolled by a pixel makes clicks into the tab now and then miss the page (SA-69).
   */
  function reveal(el, block, behavior = 'auto') {
    for (let box = el.parentElement; box && box !== document.body; box = box.parentElement) {
      const s = getComputedStyle(box);
      const scrollsY = /auto|scroll/.test(s.overflowY) && box.scrollHeight > box.clientHeight;
      const scrollsX = /auto|scroll/.test(s.overflowX) && box.scrollWidth > box.clientWidth;
      if (!scrollsY && !scrollsX) continue;
      const b = box.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      // Rects are in the page's pixels and scrollTop in the box's own, which differ by the page's zoom.
      const scale = b.height / (box.offsetHeight || b.height || 1) || 1;
      const top = b.top + box.clientTop * scale;
      const left = b.left + box.clientLeft * scale;
      if (scrollsY) box.scrollTop += alignBy(r.top, r.bottom, top, top + box.clientHeight * scale, block) / scale;
      if (scrollsX) box.scrollLeft += alignBy(r.left, r.right, left, left + box.clientWidth * scale, 'nearest') / scale;
    }
    const r = el.getBoundingClientRect();
    // A pinned header covers the top of the window: the view starts below it, with a small gap instead of the margin
    // that clears the top bar alone.
    const top = pinnedBottom();
    const margin = block !== 'start' ? 0 : top ? 12 : (parseFloat(getComputedStyle(el).scrollMarginTop) || 0) * zoomFactor();
    const dy = alignBy(r.top - margin, r.bottom, top, pageView(), block);
    if (Math.abs(dy) >= 1) scrollPageBy(dy, behavior);
  }

  document.addEventListener('click', (e) => {
    const cmd = e.target.closest('[data-cmd]');
    if (cmd) {
      // A button in a section's heading (Review all changes) does its own thing without folding the section.
      if (cmd.closest('.side-section summary')) e.preventDefault();
      vscode.postMessage({ command: cmd.dataset.cmd, arg: cmd.dataset.arg });
      return;
    }
    const vaultLink = e.target.closest('.side-handoff-body a[href]');
    if (vaultLink) {
      // A HANDOFF is the vault's text, so its links go through the vault's URL rule, as in the item's panel (SA-641). VS
      // Code's own script around the page would open it too, by its own rule, so the click goes no further than here.
      e.preventDefault();
      e.stopPropagation();
      vscode.postMessage({ command: 'openVaultHref', arg: vaultLink.getAttribute('href') });
      return;
    }
    const jumpTo = e.target.closest('[data-jump]');
    if (jumpTo) {
      // VS Code's own script around the page also handles a click on an in-page link, whatever the page did with it,
      // and scrolls to the target with scrollIntoView, which shifts its box around the webview as well (SA-69). The
      // click goes no further than here.
      e.preventDefault();
      e.stopPropagation();
      const target = document.getElementById(jumpTo.dataset.jump);
      if (target) {
        reveal(target, 'start', 'smooth');
        target.classList.remove('flash');
        void target.offsetWidth;
        target.classList.add('flash');
      }
      if (!docked()) setSide(false);
      return;
    }
    const more = e.target.closest('[data-more]');
    if (more) {
      more.closest('.side-section').querySelectorAll('[data-extra]').forEach((li) => (li.hidden = false));
      more.remove();
    }
    const copy = e.target.closest('.copy-code');
    if (copy) {
      const code = copy.closest('.code-block')?.querySelector('code')?.innerText ?? '';
      vscode.postMessage({ command: 'copyText', text: code });
      const icon = copy.querySelector('.codicon');
      icon.classList.replace('codicon-copy', 'codicon-check');
      setTimeout(() => icon.classList.replace('codicon-check', 'codicon-copy'), 1200);
    }
  });

  // A block the reader opened or closed keeps that state when a live update redraws the message it is in.
  document.addEventListener(
    'click',
    (e) => {
      const summary = e.target.closest('.conversation summary');
      if (summary) summary.parentElement.dataset.touched = '';
    },
    true,
  );

  // ---------- new messages ----------

  // The page is rebuilt on every reload, so only messages added since the last render of this same session get the
  // entrance animation; opening a transcript, or switching this tab to another one, shows it still. Nor does one that
  // took a Chat here message's place (data-from-live): it was on screen already.
  {
    const msgs = document.querySelectorAll('.conversation .msg');
    const key = document.body.dataset.session;
    if (key && saved.seen?.key === key) {
      for (let i = saved.seen.count; i < msgs.length; i++) {
        if (!msgs[i].closest('[data-from-live]')) msgs[i].classList.add('new');
      }
    }
    saved.seen = { key, count: msgs.length };
    vscode.setState({ ...saved });
  }

  // The pin button keeps the header under the top bar (the pinTranscriptHeader setting, the same in every tab). The
  // header sticks at the bar's height, kept in --bar-h, which a zoom, a resize or the bar's buttons wrapping can change.
  {
    const bar = document.querySelector('.topbar');
    const pin = document.getElementById('pin-header');
    if (bar) {
      const barHeight = () => document.body.style.setProperty('--bar-h', `${bar.offsetHeight}px`);
      new ResizeObserver(barHeight).observe(bar);
      barHeight();
    }
    const setPinned = (on) => {
      document.body.classList.toggle('header-pinned', on);
      if (pin) {
        pin.setAttribute('aria-pressed', String(on));
        pin.title = on
          ? 'Unpin the session info, so it scrolls away with the page'
          : 'Pin the session info (title, chips, stats and plan usage) under the top bar';
        const icon = pin.querySelector('.codicon');
        icon?.classList.toggle('codicon-pinned', on);
        icon?.classList.toggle('codicon-pin', !on);
      }
      // The compact stats under the bar show only while the header is out of view, which pinning changes without a
      // scroll; their check runs on resize too.
      window.dispatchEvent(new Event('resize'));
    };
    pin?.addEventListener('click', () => {
      const on = !document.body.classList.contains('header-pinned');
      setPinned(on);
      vscode.postMessage({ command: 'pinHeader', on });
    });
    window.addEventListener('message', (e) => {
      if (e.data?.type === 'pinHeader') setPinned(e.data.value === true);
    });
  }

  // The continueInNewSessionTarget setting, changed while the tab is open: the top bar's Continue in new session says
  // where it goes now. tooltip.js moves a title to data-tip, so either may hold the one shown now.
  window.addEventListener('message', (e) => {
    if (e.data?.type !== 'continueTitle' || typeof e.data.title !== 'string') return;
    const btn = document.querySelector('.topbar-actions [data-cmd="continueInNewSession"]');
    if (btn && btn.title !== e.data.title && btn.getAttribute('data-tip') !== e.data.title) btn.title = e.data.title;
  });

  // The transcriptLineWidth setting, changed while the tab is open.
  window.addEventListener('message', (e) => {
    if (e.data?.type === 'lineWidth') {
      document.body.classList.remove('line-full', 'line-comfortable', 'line-narrow');
      document.body.classList.add(`line-${e.data.value}`);
    }
  });

  // VS Code's Reduce Motion (workbench.reduceMotion), changed while the tab is open: transcript.css keys its
  // animations off this class rather than the system's media query alone, so "off" keeps the spinners turning (SA-325).
  window.addEventListener('message', (e) => {
    if (e.data?.type !== 'reduceMotion') return;
    const value = e.data.value === 'on' || e.data.value === 'off' ? e.data.value : 'auto';
    document.body.classList.remove('reduce-motion-on', 'reduce-motion-off', 'reduce-motion-auto');
    document.body.classList.add(`reduce-motion-${value}`);
  });

  // Spinners (codicon-modifier-spin) keep turning through redraws (SA-325). A redraw replaces the spinner's element,
  // and a new element's CSS animation starts again at 0deg, so a running row redrawn every half second or so never got
  // past half a turn and looked stuck. Every spinner's animation is started at the document's time 0 instead, so a
  // redrawn one carries on at the angle the one it replaced had reached. The observer runs before the page is painted,
  // so the new spinner is never shown at 0deg first; `animationstart` catches one that starts later, as when a hidden
  // section is shown.
  const SPIN = 'codicon-modifier-spin';
  function lockSpin(el) {
    if (!el.getAnimations) return;
    for (const a of el.getAnimations()) {
      // CSS animations only (the spin), not a transition that happens to run on the same element.
      if (typeof a.animationName === 'string' && a.startTime !== 0) a.startTime = 0;
    }
  }
  function lockSpinsIn(node) {
    if (node.nodeType !== 1) return;
    if (node.classList.contains(SPIN)) lockSpin(node);
    for (const el of node.getElementsByClassName(SPIN)) lockSpin(el);
  }
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') {
        if (r.target.classList?.contains(SPIN)) lockSpin(r.target);
      } else {
        for (const n of r.addedNodes) lockSpinsIn(n);
      }
    }
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  document.addEventListener('animationstart', (e) => {
    if (e.target instanceof Element && e.target.classList.contains(SPIN)) lockSpin(e.target);
  }, true);
  lockSpinsIn(document.body);

  // The session went live in another Claude Code process or stopped being, or a subagent or shell it runs ended.
  window.addEventListener('message', (e) => {
    if (e.data?.type !== 'liveElsewhere') return;
    const notice = document.getElementById('live-elsewhere');
    if (!notice) return;
    const html = typeof e.data.html === 'string' ? e.data.html : '';
    // A run's Open run button that had the keyboard keeps it when the notice is redrawn and the run is still listed.
    // Clicks need nothing here: the page's one click listener handles [data-cmd] wherever it is.
    const focused = notice.contains(document.activeElement) ? document.activeElement.dataset?.arg : undefined;
    notice.innerHTML = html;
    notice.hidden = !html;
    tickElapsed();
    if (focused) {
      const again = [...notice.querySelectorAll('[data-cmd="openSubagent"]')].find((b) => b.dataset.arg === focused);
      if (again) again.focus();
    }
  });

  // How long a running task has run, as Claude Code's agent list says it ("9m 59s", "1h 2m"); the same as `elapsed`
  // in src/liveSessions.ts, which draws the first value.
  function elapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ${m % 60}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
  }
  /** Brings the notice's elapsed times up to now; only text changes, so focus and hover are left as they are. */
  function tickElapsed() {
    const now = Date.now();
    document.querySelectorAll('#live-elsewhere .live-elapsed[data-since]').forEach((el) => {
      const since = Number(el.dataset.since);
      if (!Number.isFinite(since)) return;
      const text = elapsed(now - since);
      if (el.textContent !== text) el.textContent = text;
    });
  }
  setInterval(tickElapsed, 1000);

  // ---------- keep-warm ----------

  // The session's keep-warm, as the extension last sent it (keepWarmView in src/keepWarmView.ts); null when it was
  // never started here. Read here, before the message box, since both it and the prompt cache tile go by it, and this
  // listener comes first, so theirs see the new value.
  let keepWarm = null;
  try {
    keepWarm = JSON.parse(document.body.dataset.keepWarmView || 'null');
  } catch {
    // Malformed attribute: shown as not kept warm until the extension sends it again.
  }
  window.addEventListener('message', (e) => {
    if (e.data?.type === 'keepWarm') {
      keepWarm = e.data.view || null;
      updateCache();
    }
  });

  /**
   * When the prompt cache expires: `logExpires` (the log's last request + TTL), or keep-warm's expiry when that is
   * later, since its refreshes never reach the log (cacheExpiresWith in src/keepWarmView.ts).
   */
  const cacheExpiresWith = (logExpires) => Math.max(Number(logExpires) || 0, (keepWarm && keepWarm.expiresAt) || 0);

  /** Puts the running chat's permission mode on the top bar (SA-313); set by the message box, which knows the chat. */
  let renderStripMode = () => {};

  // ---------- message box ----------

  // Type the next message at the bottom of the transcript; it goes to this session or, when that isn't wise or
  // possible, to a new session with a handoff that ends with it. The line under the box always says which.
  const composer = document.getElementById('composer');
  if (composer) {
    const cfg = JSON.parse(composer.dataset.composer);
    const input = document.getElementById('composer-input');
    const sendBtn = document.getElementById('composer-send');
    const moreBtn = document.getElementById('composer-more');
    const menu = document.getElementById('composer-menu');
    const status = document.getElementById('composer-status');
    const key = document.body.dataset.session || '';
    const drafts = saved.drafts || {};
    let target = cfg.target;
    /** Set when chosen in the menu; otherwise the default for the target. */
    let chosenMode = null;
    let sending = false;
    /**
     * While a send waits to be taken (`sent` or `sendFailed`): the message, as `takeMessage` made it from the box. The box
     * keeps its text and images until then, and is emptied of them only if they are still what it holds (SA-265).
     * `lifted` is set when the sent text left the box meanwhile, as the page itself put text in it (a restore, Quote in
     * reply; SA-275) or a message was queued behind it: a `sendFailed` puts it back, before (`start`) or after (`end`)
     * what the box holds. `imagesOut` says its images left the box too, `contextOut` that the box's context chip is no
     * longer the one it went with, and `inside` is the queued message that starts with its text, if one does.
     */
    let pending = null;
    /**
     * Enter (or Send) pressed on new text while a send was pending: the messages, as they were then (SA-703). They leave
     * the box for bubbles of their own (renderUnsent), and go one by one, each once the one before it is taken. So does one
     * sent while its images were still being read, with no send before it: it goes once they are in (SA-763).
     */
    let waiting = [];
    let waitingSeq = 0;
    /** The text of a send that was pending when this page took the place of an earlier one: the draft still has it. */
    let early = null;
    /** Enter (or Send) pressed on new text while a send to another tool was pending: not sent, and the note says so. */
    let held = false;
    /**
     * What the note says since an image could not be read, kept while the sends before it are taken, or '' (SA-763). An
     * edit of the box or a new send ends that: from then on the note changes as any other does.
     */
    let unreadNote = '';

    const info = () => cfg.targets.find((t) => t.id === target) || cfg.targets[0];
    // "Chat here" (Claude Code and Copilot CLI sessions): the reply streams into this tab from the CLI in the background.
    const chat = cfg.chat;
    const chatBar = document.getElementById('chat-bar');
    // The pickers' toolbar inside the box (SA-213); it shows and hides with the status row above the box.
    const chatPickers = document.getElementById('chat-pickers');
    // The editor context chip (SA-345, Claude Code's Chat here): the last editor's file and lines, which go with the
    // next message. `editorCtx` is what the extension last said ({ id, label, title }, or null); × hides it until
    // the file or selection changes (a new id) or a message is sent.
    const contextBox = document.getElementById('composer-context');
    let editorCtx = null;
    let dismissedCtx = 0;
    const contextShown = () => !!(contextBox && target === 'here' && editorCtx && editorCtx.id && editorCtx.id !== dismissedCtx);
    /**
     * Why the chip's context would not go with what the box holds now, or ''. A slash command takes none. Nor does a
     * message with an `@` mention: Claude Code reads a mention only in a message of text alone, and the context makes it
     * a list of blocks (docs/dev/claude-stream-json.md section 22).
     */
    const contextHeld = (text = input.value.trim()) => {
      if (text.startsWith('/')) return 'Not sent with a slash command.';
      if (/(^|\s)@("[^"\n]+"|[^\s"]+)/.test(text)) return 'Not sent with an @ mention: Claude Code reads the mentioned file only in a message of text alone.';
      return '';
    };
    /** The context goes with a Chat here message now: shown, not dismissed, and not held back by what was typed. */
    const contextSent = (text) => contextShown() && !contextHeld(text);
    function renderContext() {
      if (!contextBox) return;
      const show = contextShown();
      const held = show ? contextHeld() : '';
      contextBox.hidden = !show;
      contextBox.innerHTML = show
        ? `<span class="composer-context-chip${held ? ' held' : ''}" title="${esc(held || editorCtx.title || '')}"><i class="codicon codicon-file-code" aria-hidden="true"></i><span class="composer-context-label">${esc(editorCtx.label)}</span><button type="button" class="composer-context-dismiss" data-dismiss-context title="Don't send this with the message" aria-label="Don't send ${esc(editorCtx.label)} with the message"><i class="codicon codicon-close" aria-hidden="true"></i></button></span>`
        : '';
    }
    contextBox?.addEventListener('click', (e) => {
      if (!e.target.closest('button[data-dismiss-context]') || !editorCtx) return;
      dismissedCtx = editorCtx.id;
      renderContext();
      input.focus();
    });
    const chatMode = document.getElementById('chat-mode');
    const chatModel = document.getElementById('chat-model');
    const chatEffort = document.getElementById('chat-effort');
    const pickMenu = document.getElementById('chat-pick-menu');
    const chatState = document.getElementById('chat-state');
    const chatStop = document.getElementById('chat-stop');
    const chatEnd = document.getElementById('chat-end');
    const chatRemote = document.getElementById('chat-remote');
    const chatRemoteInfo = document.getElementById('chat-remote-info');
    let remoteHtml = '';
    const chatLive = document.getElementById('chat-live');
    // Claude's to-do list (Claude Code only), above the chat bar. Folded away, it stays folded in this tab, also when
    // the page is drawn anew (a tool call in the log does that).
    const chatTodos = document.getElementById('chat-todos');
    let todosHtml = '';
    let todosFolded = !!saved.todosFolded;
    let chatStatus = chat ? chat.state : null;
    // SA-257: the mode picks are numbered, and the last one wins over any chat state until a state carries its number,
    // so a Send right after a pick runs in the picked mode.
    let modeSeq = (chatStatus && chatStatus.modeSeq) || 0;
    let pendingMode = null;
    /** An expired cache only tips the default to a handoff from this many tokens of context. */
    const LARGE_CONTEXT = 100_000;
    /**
     * Why this session shouldn't simply be resumed, if there is a reason: a nearly full context, or an expired prompt
     * cache on a large conversation, since resuming then pays to cache all of it again while a handoff starts small.
     * While the cache is warm (kept warm included), or the conversation is small, resuming is the cheap way on.
     */
    const reason = () => {
      if (cfg.context) return `Context is ${cfg.context}% full.`;
      const expires = cacheExpiresWith(cfg.cacheExpires);
      return expires && Date.now() >= expires && cfg.contextTokens >= LARGE_CONTEXT
        ? `The prompt cache has expired, so resuming would pay to cache all ${Math.round(cfg.contextTokens / 1000)}k tokens again.`
        : '';
    };
    const mode = () => (target === 'here' ? 'same' : !info().same ? 'handoff' : chosenMode || (reason() ? 'handoff' : 'same'));

    function describe() {
      const t = info();
      let text;
      if (target === 'here') {
        // A full context or a cold cache is worth knowing, but chatting here is still this session.
        const why = reason();
        const picked = chat && modePick ? chat.modes.find((m) => m.id === modePick.value) : null;
        const approval = (picked && picked.note) || 'tools that need approval ask you here first.';
        const tool = (chat && chat.tool) || 'Claude Code';
        const first = chat && chat.draft && (chat.draft === 'fork' ? 'the fork' : `a new ${tool} session in this folder`);
        const what = first ? `Your first message starts ${first}, and you chat with it in this tab.` : 'Chats with this session in this tab.';
        status.innerHTML = `<i class="codicon codicon-${t.icon}"></i><span>${esc(`${what} ${tool} runs in the background; ${approval}`)}</span>${why ? `<span class="why">${esc(why)}</span>` : ''}`;
        renderChat();
        return;
      }
      if (mode() === 'same') {
        text = t.id === 'claude-chat' ? 'Opens this session in the Claude Code chat, with your message in its input box.' : `Resumes this session in ${t.label} and sends your message.`;
      } else if (t.id === 'claude-chat') {
        text = 'Opens a new Claude Code chat with a handoff of this session and your message in its input box.';
      } else if (t.id === 'chat-here') {
        text = 'Starts a new Claude Code session in a tab of its own here, with a handoff of this one, and sends your message.';
      } else {
        // The extension leaves it unsent for a folder this window doesn't have open: a VS Code chat works in the window's.
        const unless = t.id === 'vscode-chat' ? ", unless the session's folder isn't open in this window" : '';
        text = `Starts a new session in ${t.label} with a handoff of this one, then sends your message${unless}.`;
      }
      const why = mode() === 'handoff' && !chosenMode ? (t.same ? reason() : cfg.targets[0].id === t.id ? `${t.label} can't take a message into an existing chat.` : '') : '';
      status.innerHTML = `<i class="codicon codicon-${t.icon}"></i><span>${esc(text)}</span>${why ? `<span class="why">${esc(why)}</span>` : ''}`;
      renderChat();
    }

    /**
     * The chat's status row above the box and its pickers in the box: shown for "Chat here", and while a chat is still
     * running whatever the target. Hidden, the box is as it is for any other target, the text and Send on one row.
     */
    function renderChat() {
      renderContext();
      if (!chat || !chatBar) return;
      const s = chatStatus || {};
      syncRewind({ offered: !!s.rewindOffered, why: s.rewindWhy });
      // Fork from here (SA-739) needs no chat and changes nothing here, so it is offered whatever the session does.
      document.body.classList.toggle('fork-on', !!s.forkOffered);
      chatBar.hidden = !(target === 'here' || s.running || s.busy || s.waiting);
      if (chatPickers) chatPickers.hidden = chatBar.hidden;
      chatPickers?.parentElement.classList.toggle('has-pickers', !chatBar.hidden);
      if (chatBar.hidden) closePicker(false);
      renderMode(s);
      renderModel(s);
      renderEffort(s);
      renderStripMode();
      const yours = s.waiting > 1 ? `Your ${s.waiting} messages start` : 'Your message starts';
      const who = chat.assistant || 'Claude';
      chatState.textContent = s.finishing
        ? s.waiting
          ? `Chat ended: ${who} is finishing its reply. ${yours} a new chat after it.`
          : `Chat ended: ${who} is finishing its reply, then it stops.`
        : s.waiting
        ? `${yours} a new chat once the ended one has stopped…`
        : s.awaiting
        ? `Waiting for your answer${s.awaiting > 1 ? ` (${s.awaiting} requests)` : ''}…${s.queued ? ` ${s.queued} queued.` : ''}`
        : s.busy && s.stopping
        ? `Stopping…${s.queued ? ` ${s.queued} queued.` : ''}`
        : s.busy && s.ownTurn
        ? `${who} is going on by itself: something in the background ended.${s.queued ? ` ${s.queued} queued until it is done, or until you press Stop.` : ''}`
        : s.busy
        ? `${who} is working…${s.queued ? ` ${s.queued} queued.` : ''}`
        : s.running
          ? `Ready${s.background ? ` · ${s.background}` : s.last ? ` · ${s.last}` : ''}`
          : s.terminalOut
            ? 'Open in a terminal'
            : s.last || '';
      // The row is one line: a long state ends in an ellipsis, and its tooltip has all of it.
      chatState.title = chatState.textContent;
      chatState.classList.toggle('busy', !!s.busy || !!s.waiting);
      chatStop.hidden = !s.busy;
      chatEnd.hidden = !(s.running || s.busy) || !!s.finishing;
      renderRemote(s);
      // With nothing to say and no button to show, the row takes no room.
      chatBar.classList.toggle('empty', !chatState.textContent && [chatStop, chatEnd, chatRemote].every((b) => !b || b.hidden));
      const later = target === 'here' && (s.busy || s.waiting);
      sendBtn.querySelector('span').textContent = later ? 'Queue' : 'Send';
      sendBtn.title = !later
        ? 'Send (Enter). Shift+Enter adds a line.'
        : s.finishing || s.waiting
          ? 'Queue this message: it starts a new chat once the ended one has finished its reply (Enter)'
          : 'Queue this message: it goes when the running turn ends (Enter)';
    }

    // ---------- the pickers: permission mode, model, effort (SA-212) ----------

    // Each is a chip: its icon, the short name of what it shows, and a ▾, in a toolbar along the bottom of the box
    // (SA-213). Opening one lists its entries in the box's chat-pick-menu, a composer-menu like the Send ⌃ menu, with
    // the notes the chip leaves out ("(Claude Code default)", "(last used)", a model's full name); the chip's tooltip
    // has them too. A picker is
    // `{ chip, entries, value, lines }`: `entries` as the list shows them (`{ value, label, note, detail, title,
    // disabled }`), `value` the one the chip shows, and `lines` what its tooltip says after the first line.

    /** What the pickers add to the entry that shows what Claude Code's own settings give (SA-86). */
    const CLAUDE_DEFAULT = '(Claude Code default)';
    /** What the effort picker adds to the level managed settings give (SA-236). */
    const MANAGED = '(managed settings)';
    /** What the pickers add to what the session last ran with, from its log (SA-312). */
    const LAST_USED = '(last used)';
    /** What a Copilot CLI model picker says when only Auto has gone through after refusals (SA-371). */
    const AUTO_ONLY = 'Copilot CLI refused other models on this session and only Auto has worked, so your account may allow only Auto.';
    /**
     * An effort level as the picker names it: Low, Medium, High, Extra high (`xhigh`), Max; a Copilot CLI tab also has
     * None and Minimal (SA-338).
     */
    const effortName = (v) => (v === 'xhigh' ? 'Extra high' : v ? v.charAt(0).toUpperCase() + v.slice(1) : v);
    /** What an effort level's tooltip in the list says besides its note. */
    const effortAbout = (v) => (v === 'xhigh' ? `${chat && chat.modelsFor === 'copilot' ? 'Copilot CLI' : 'Claude Code'}'s xhigh level` : '');
    /** What a Copilot CLI tab's effort chip says while the model picker is on Auto, which takes no level (SA-338). */
    const AUTO_EFFORT = 'Auto picks its own effort level, so none is passed while the model picker is on Auto.';
    /** Claude Code's effort levels, lowest first, to compare a level with a maxEffortLevel cap (SA-241). */
    const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
    const newPicker = (chip, entries, value) => (chip ? { chip, entries, value, lines: [] } : null);
    const modePick = chat ? newPicker(chatMode, chat.modes.map((m) => ({ value: m.id, label: m.label, title: m.title })), chat.mode) : null;
    const modelPick =
      chat && chat.models ? newPicker(chatModel, chat.models.map((m) => ({ value: m.id, label: m.label, title: `${m.id}: the latest ${m.label} model` })), '') : null;
    const effortPick = chat && chat.efforts ? newPicker(chatEffort, ['', ...chat.efforts].map((e) => ({ value: e, label: e ? effortName(e) : 'Default' })), '') : null;
    /** The picker whose list is open, if one is. */
    let openPick = null;
    let pickHtml = '';

    /** The chip as its picker stands: the short name, the accessible name, and the tooltip with the rest. */
    function renderChip(p) {
      const e = p.entries.find((x) => x.value === p.value);
      const label = e ? e.label : p.value || 'Default';
      const role = p.chip.dataset.role;
      const text = p.chip.querySelector('.chat-pick-label');
      if (text.textContent !== label) text.textContent = label;
      p.chip.dataset.value = p.value;
      p.chip.setAttribute('aria-label', `${role}: ${label}`);
      const head = `${role}: ${label}${e && e.note ? ` ${e.note}` : ''}${e && e.detail ? `, ${e.detail}` : ''}`;
      p.chip.title = [head, ...p.lines, p.chip.dataset.about].filter(Boolean).join('\n');
      if (openPick === p) renderPickMenu();
    }

    /**
     * The permission-mode picker. With no mode picked (Claude Code only), the chat runs with no --permission-mode and
     * the picker shows the mode Claude Code's settings give, marked as Claude Code's default; one the picker has no
     * entry for (dontAsk, bypassPermissions) is added under its CLI name, and cannot be picked.
     */
    function renderMode(s) {
      if (!modePick) return;
      if (pendingMode) s = { ...s, mode: pendingMode.value, modeDefault: false, modeLastUsed: false, modeUnoffered: undefined };
      const value = s.mode || modePick.value;
      modePick.entries = modePick.entries.filter((e) => !e.unlisted || e.value === value);
      if (value && !modePick.entries.some((e) => e.value === value)) {
        modePick.entries.push({ value, label: value, unlisted: true, disabled: true, title: 'A mode Claude Code runs in by its own settings. It cannot be picked here.' });
      }
      // SA-312: the mode the session last ran in, from its log, is marked as last used.
      for (const e of modePick.entries) e.note = e.value !== value ? '' : s.modeLastUsed ? LAST_USED : s.modeDefault ? CLAUDE_DEFAULT : '';
      modePick.value = value;
      const shownLabel = (modePick.entries.find((e) => e.value === value) || {}).label || value;
      // No settings file sets one (SA-266): the mode is Claude Code's built-in one, and no file is named.
      modePick.lines = [
        s.modeLastUsed ? 'No mode picked, so a chat here starts in the mode this session last ran in. Picking a mode applies from the next message.' : '',
        !s.modeDefault
          ? ''
          : s.modeBuiltIn || !s.modeSource
            ? "No mode picked, and none of Claude Code's settings files sets permissions.defaultMode, so Claude Code starts in its built-in default mode. Picking a mode applies to this chat from the next message."
            : `No mode picked, so Claude Code's own settings decide it: ${s.modeSource}. Picking a mode applies to this chat from the next message.`,
        // A mode Chat here does not offer (bypassPermissions, dontAsk) is never started in from the log.
        s.modeUnoffered ? `This session last ran in ${s.modeUnoffered}, which Chat here doesn't offer, so it starts in ${shownLabel}.` : '',
      ].filter(Boolean);
      renderChip(modePick);
    }

    /**
     * The top bar's permission mode (SA-313). The page is drawn with the mode the session's log last records; while a
     * chat runs here it shows the chat's own mode instead, named as the picker names it, and goes back to the log's
     * when the chat stops (a mode only the chat had is taken off again).
     */
    renderStripMode = () => {
      const strip = document.querySelector('.strip-stats');
      // Claude Code only, as only its log records a mode for the bar to start from.
      if (!strip || !modePick || chat.modelsFor !== 'claude') return;
      const s = chatStatus || {};
      let el = strip.querySelector(':scope > .mode');
      const set = (name, title) => {
        const text = el.lastElementChild;
        if (text.textContent !== name) text.textContent = name;
        // tooltip.js moves a title to data-tip, so either may hold the one shown now.
        if (el.title !== title && el.getAttribute('data-tip') !== title) el.title = title;
      };
      if (!(s.running || s.busy) || !s.mode) {
        if (el && el.dataset.modeLog === undefined) el.remove();
        else if (el) set(el.dataset.modeLog, `Permission mode this session last ran in: ${el.dataset.modeLog}`);
        return;
      }
      const name = (modePick.entries.find((e) => e.value === s.mode) || {}).label || s.mode;
      if (!el) {
        el = document.createElement('span');
        el.className = 'mode';
        el.innerHTML = '<i class="codicon codicon-shield"></i><span></span>';
        const model = strip.querySelector(':scope > .model');
        if (model) model.after(el);
        else strip.prepend(el);
      }
      set(name, `Permission mode of the chat running here: ${name}`);
    };

    /** A model's full name, for the list and the tooltip, when its short name is not simply an alias's. */
    const modelDetail = (v, label) => (v && label !== v && !chat.models.some((m) => m.id === v) ? v : '');

    /**
     * The model picker (Claude Code only): the aliases, and the model the session runs on when it is none of them (a
     * full name, from init or the log), added as it first shows under its short name ("Opus 5.5"). With no model known
     * yet (a new session before its first reply), "Default". Default (no --model) can be picked, and picked back after
     * another model, while no chat runs in the tab (SA-312, modelDefaultPickable); once one does, it cannot. When Claude
     * Code's settings name a model, that entry names it as Claude Code's default. When none does (SA-266), it names the
     * model Claude Code said it starts on, or says it is the account's default until Claude Code has said which.
     */
    function renderModel(s) {
      if (!modelPick) return;
      if (chat.modelsFor === 'copilot') {
        renderCopilotModel(s);
        return;
      }
      const value = s.model || '';
      if (!modelPick.entries.some((e) => e.value === value)) {
        const label = value ? s.modelLabel || value : 'Default';
        modelPick.entries.unshift({ value, label, detail: modelDetail(value, label), disabled: !value });
      }
      // SA-312: over the model the session last ran on, Default (no --model) can be picked until a chat starts.
      if (s.modelLastUsed && s.modelDefaultPickable && !modelPick.entries.some((e) => e.value === '')) {
        modelPick.entries.unshift({ value: '', label: 'Default' });
      }
      for (const e of modelPick.entries) {
        if (e.value !== '') {
          e.note = s.modelLastUsed && e.value === value ? LAST_USED : '';
          if (e.baseTitle === undefined) e.baseTitle = e.title || '';
          e.title = e.note ? 'The model this session last ran on' : e.baseTitle;
        }
      }
      const blank = modelPick.entries.find((e) => e.value === '');
      if (blank) blank.disabled = !s.modelDefaultPickable;
      const own = !!s.defaultModelOwn;
      const ownWhy = !own
        ? ''
        : `None of Claude Code's settings files names a model, so it starts on your account's default${
            s.defaultModel ? `, which Claude Code reports as ${s.defaultModel}` : '. Claude Code has not said which model that is yet'
          }`;
      if (blank) {
        blank.label = s.defaultModel ? s.defaultModelLabel || s.defaultModel : 'Default';
        blank.note = s.defaultModel ? CLAUDE_DEFAULT : own ? "(your account's default)" : '';
        blank.detail = s.defaultModel ? modelDetail(s.defaultModel, blank.label) : '';
        blank.title = own ? ownWhy : s.defaultModel ? `The model Claude Code's settings give, ${s.defaultModelSource || ''}` : 'Whatever your Claude Code settings say';
      }
      modelPick.value = value;
      modelPick.lines = [
        s.modelId ? `Claude Code in this chat runs on ${s.modelId} now.` : '',
        s.modelLastUsed ? 'No model picked, so a chat here starts on the model this session last ran on.' : '',
        !value && own ? `${ownWhy}.` : '',
      ];
      renderChip(modelPick);
    }

    /** What a model from `copilot help config` says in a Copilot CLI tab's list (SA-334). */
    const COPILOT_LISTED =
      'A model this Copilot CLI version knows. Your account may not have it: Copilot CLI then refuses it, and this tab says so.';
    /** The value of Other model… in a Copilot CLI tab's list (SA-355). No model id starts with ':' (isCopilotModel). */
    const COPILOT_OTHER = ':other';

    /**
     * A Copilot CLI tab's model picker (SA-334): Default (no --model, so Copilot CLI decides), Auto (`--model=auto`,
     * Copilot picks per turn), then the models `copilot help config` lists, by their short names with the id beside.
     * That list is what this Copilot CLI version knows, not what the account has, which the chip's tooltip says. The
     * model the session was last set to is marked as last used while nothing is picked, and added when the list lacks
     * it. Every turn is a process of its own, so any entry, Default included, can be picked at any time.
     */
    function renderCopilotModel(s) {
      const value = s.model || '';
      const listed = (s.copilotModels || []).filter((m) => m.id !== 'auto');
      const entries = [
        { value: '', label: 'Default', title: "No --model: Copilot CLI decides, from its own settings or the session's model" },
        { value: 'auto', label: 'Auto', title: 'Copilot picks the model for each turn (--model=auto)' },
        ...listed.map((m) => ({ value: m.id, label: m.label || m.id, detail: m.label && m.label !== m.id ? m.id : '', title: COPILOT_LISTED })),
      ];
      // SA-355: ids typed in this tab stay offered, by their ids, until Copilot CLI refuses one.
      const typed = s.copilotTyped || [];
      const TYPED = 'A model id typed in this tab. It is not in the list this Copilot CLI version gives';
      if (value && !entries.some((e) => e.value === value)) {
        const label = s.modelLabel || value;
        entries.push({ value, label, detail: label !== value ? value : '', title: typed.includes(value) ? TYPED : "Not in the list this Copilot CLI version gives" });
      }
      for (const id of typed) {
        if (!entries.some((e) => e.value === id)) entries.push({ value: id, label: id, title: TYPED });
      }
      for (const e of entries) {
        e.note = s.modelLastUsed && value && e.value === value ? LAST_USED : '';
        if (e.note) e.title = 'The model this session was last set to';
      }
      // Last, a box to type an id the list lacks, a model newer than this Copilot CLI version, say. It picks nothing
      // itself: the extension asks for the id.
      entries.push({ value: COPILOT_OTHER, label: 'Other model…', title: 'Type a model id, as for copilot --model' });
      modelPick.entries = entries;
      modelPick.value = value;
      const shown = (entries.find((e) => e.value === value) || {}).label || 'Default';
      // SA-371: models were refused and only Auto has gone through since. Said above the list, which keeps every entry.
      modelPick.hint = s.modelAutoOnly ? AUTO_ONLY : '';
      modelPick.lines = [
        modelPick.hint,
        s.modelId ? `Copilot CLI in this chat last answered with ${s.modelId}${value === 'auto' ? ', picked by Auto' : ''}.` : '',
        s.modelLastUsed ? 'No model picked, so a chat here starts on the model this session was last set to.' : '',
        s.modelRefused ? `Copilot CLI refused ${s.modelRefused} on this account, so the picker is on ${shown} again.` : '',
        s.copilotModelsState === 'loading'
          ? 'Reading the list of models from Copilot CLI…'
          : s.copilotModelsState === 'failed'
            ? "Copilot CLI's list of models could not be read, so only Default, Auto and this session's own model are offered."
            : '',
      ];
      renderChip(modelPick);
    }

    /**
     * The effort picker (Claude Code only): Default (no --effort, so Claude Code's settings decide), then the levels.
     * The level the session's last request ran at, from its log, is marked as last used.
     */
    function renderEffort(s) {
      if (!effortPick) return;
      if (chat.modelsFor === 'copilot') {
        renderCopilotEffort(s);
        return;
      }
      const used = s.usedEffort || '';
      // Managed settings give the level for this model (SA-236). It is only where a chat with none picked starts: a
      // level picked here overrides it, up to any maxEffortLevel (SA-475), so it is named as theirs and locks nothing.
      const managed = !!s.effortManaged && !!s.defaultEffort;
      // A maxEffortLevel caps the level for this model (SA-241): Claude Code runs any level above it at the cap, a level
      // picked here included, so those levels cannot be picked and the one shown says what it runs at.
      const cap = s.effortCap || '';
      const above = (v) => !!cap && !!v && EFFORT_LEVELS.indexOf(v) > EFFORT_LEVELS.indexOf(cap);
      const runsAt = cap ? `(runs at ${effortName(cap)})` : '';
      // An organization's cap for the model on its account (SA-255) is no setting, so it is named for what it is.
      const capped = !cap
        ? ''
        : s.effortCapOrg
          ? `Your organization caps the effort at ${effortName(cap)} for this model (${s.effortCapSource || ''})`
          : `maxEffortLevel caps the effort at ${effortName(cap)} for this model (${s.effortCapSource || ''})`;
      // No settings file sets a level for the model (SA-266): it runs at the model's own default, named when Claude Code
      // has reported it, and otherwise said whose it is. The user's own top-level effortLevel, when there is one, counts
      // only for older models (SA-235), which the tooltip says.
      const own = !!s.defaultEffortOwn;
      const ownModel = s.defaultEffortModel || 'this model';
      const whose = s.defaultEffortModel ? `${s.defaultEffortModel}'s own default` : "the model's own default";
      const ownWhy = !own
        ? ''
        : s.defaultEffort && s.defaultEffortCapped
          ? // Claude Code reports the level after any cap, so one at the cap may not be the model's own default.
            `No settings file sets an effort for ${ownModel}, so Claude Code runs it at ${effortName(s.defaultEffort)} under ${s.effortCapOrg ? "your organization's cap" : 'the maxEffortLevel cap'}, as Claude Code reports it.`
          : s.defaultEffort
            ? `No settings file sets an effort for ${ownModel}, so Claude Code runs it at ${whose}, ${effortName(s.defaultEffort)}, as Claude Code reports it.`
            : s.defaultEffortNone
              ? `No settings file sets an effort for ${ownModel}, and Claude Code reports no effort level for it.`
              : `No settings file sets an effort for ${ownModel}, so Claude Code runs it at ${whose}. Claude Code has not said which level that is yet.`;
      const skipped =
        own && s.defaultEffortSkipped
          ? `The top-level effortLevel (${effortName(s.defaultEffortSkipped)}) in your ~/.claude/settings.json counts only for older models, so Claude Code does not apply it to ${ownModel}.`
          : '';
      for (const e of effortPick.entries) {
        if (!e.value) {
          // Default: no --effort, so the level Claude Code's settings give, named when they give one (SA-86), or the
          // model's own (SA-266).
          e.label = s.defaultEffort ? effortName(s.defaultEffort) : 'Default';
          e.note = [
            managed ? MANAGED : s.defaultEffort ? CLAUDE_DEFAULT : own ? (s.defaultEffortNone ? `(none for ${ownModel})` : `(${whose})`) : '',
            above(s.defaultEffort) ? runsAt : '',
          ]
            .filter(Boolean)
            .join(' ');
          e.title = own
            ? [ownWhy, skipped].filter(Boolean).join(' ')
            : s.defaultEffort
              ? `The effort level Claude Code's settings give, ${s.defaultEffortSource || ''}`
              : 'Whatever your Claude Code settings say';
        } else {
          const last = e.value === used;
          e.note = [last ? '(last used)' : '', above(e.value) ? runsAt : ''].filter(Boolean).join(' ');
          e.disabled = above(e.value);
          e.title = [effortAbout(e.value), last ? "The level this session's last request ran at" : '', above(e.value) ? capped : ''].filter(Boolean).join('. ');
        }
      }
      effortPick.value = s.effort || '';
      // Extra high is Claude Code's xhigh, which its settings and the New Session picker call it.
      const shown = effortPick.value || s.defaultEffort || '';
      effortPick.lines = [
        // A level above the cap, picked or from the settings, runs at the cap; any cap is named, with its file.
        above(shown) ? `${effortName(shown)} is above the cap, so Claude Code runs at ${effortName(cap)}: ${capped}.` : cap ? `${capped}.` : '',
        // No level picked: where the one Claude Code's settings give comes from, which may be per model (SA-234).
        !effortPick.value && own
          ? [`No level picked. ${ownWhy}`, skipped].filter(Boolean).join(' ')
          : !effortPick.value && s.defaultEffort
            ? `No level picked, so Claude Code's settings decide it for this model: ${s.defaultEffortSource || ''}.${managed ? ` A level picked here overrides it${cap ? `, up to ${effortName(cap)}` : ''}.` : ''}`
            : '',
        // SA-312: nothing picked, so the level the session last ran at.
        s.effortLastUsed ? 'No level picked, so a chat here starts at the level this session last ran at.' : '',
        shown === 'xhigh' ? "Extra high is Claude Code's xhigh level." : '',
      ];
      renderChip(effortPick);
    }

    /**
     * A Copilot CLI tab's effort picker (SA-338): Default (no --reasoning-effort, so Copilot CLI's effortLevel setting
     * decides, else the model's own default), then Copilot CLI's levels. It starts on Default, never on the level the
     * session last ran at, which is only marked as last used: Auto refuses every level. With the model picker on Auto
     * the chip is greyed out and nothing is passed; a level picked before is kept for when another model is picked.
     */
    function renderCopilotEffort(s) {
      const used = s.usedEffort || '';
      const auto = (s.model || '').trim().toLowerCase() === 'auto';
      for (const e of effortPick.entries) {
        if (!e.value) {
          e.label = 'Default';
          e.note = '';
          e.title = "No --reasoning-effort: Copilot CLI's effortLevel setting decides, else the model's own default";
        } else {
          const last = e.value === used;
          e.note = last ? LAST_USED : '';
          e.title = [effortAbout(e.value), last ? "The level this session's last request ran at" : ''].filter(Boolean).join('. ');
        }
      }
      effortPick.value = s.effort || '';
      effortPick.lines = [
        auto ? AUTO_EFFORT : '',
        auto && effortPick.value ? `${effortName(effortPick.value)} applies again once another model is picked.` : '',
        !auto && !effortPick.value ? "No level picked, so Copilot CLI's effortLevel setting decides, else the model's own default." : '',
      ];
      if (auto && openPick === effortPick) closePicker(false);
      effortPick.chip.setAttribute('aria-disabled', String(auto));
      renderChip(effortPick);
    }

    /** The open picker's list: its name, then each entry, the one shown checked; the focus stays on its entry. */
    function renderPickMenu() {
      const p = openPick;
      if (!p) return;
      const html =
        `<div class="menu-label" role="presentation">${esc(p.chip.dataset.role)}</div>` +
        // A note is no option, so like the label it is presentation inside the listbox; the listbox points at it with
        // aria-describedby, so a screen reader reads it as the list opens (SA-371).
        (p.hint ? `<div class="menu-hint" id="chat-pick-hint" role="presentation"><i class="codicon codicon-info" aria-hidden="true"></i><span>${esc(p.hint)}</span></div>` : '') +
        p.entries
          .map((e, i) => {
            const on = e.value === p.value;
            return (
              `<button type="button" role="option" aria-selected="${on}" data-pick="${i}" data-value="${esc(e.value)}"${e.disabled ? ' disabled aria-disabled="true"' : ''}${e.title ? ` title="${esc(e.title)}"` : ''}>` +
              `<i class="codicon codicon-${on ? 'check' : 'blank'}"></i>` +
              `<span class="pick-text"><span class="pick-label">${esc(e.label)}</span>${e.note ? ` <span class="pick-note">${esc(e.note)}</span>` : ''}</span>` +
              (e.detail ? `<span class="pick-detail">${esc(e.detail)}</span>` : '') +
              `</button>`
            );
          })
          .join('');
      if (html === pickHtml) return;
      const focused = pickMenu.contains(document.activeElement) ? document.activeElement.dataset.value : undefined;
      pickHtml = html;
      pickMenu.innerHTML = html;
      if (p.hint) pickMenu.setAttribute('aria-describedby', 'chat-pick-hint');
      else pickMenu.removeAttribute('aria-describedby');
      if (focused !== undefined) [...pickMenu.querySelectorAll('button:not([disabled])')].find((b) => b.dataset.value === focused)?.focus();
    }

    /** Opens `p`'s list above its chip, with the focus on the entry it shows (or the first that can be picked). */
    function openPicker(p) {
      closePicker(false);
      setMenu(false);
      openPick = p;
      pickHtml = '';
      renderPickMenu();
      pickMenu.setAttribute('aria-label', p.chip.dataset.role);
      pickMenu.hidden = false;
      p.chip.setAttribute('aria-expanded', 'true');
      // Above the box, from the chip's left edge, kept inside the box (the chips' offsetParent, as the list's).
      pickMenu.style.left = `${Math.max(0, Math.min(p.chip.offsetLeft, pickMenu.parentElement.clientWidth - pickMenu.offsetWidth))}px`;
      (pickMenu.querySelector('button[aria-selected="true"]:not([disabled])') || pickMenu.querySelector('button:not([disabled])'))?.focus();
    }

    /** Closes the open list; `refocus` puts the focus back on its chip. */
    function closePicker(refocus) {
      const p = openPick;
      if (!p) return;
      openPick = null;
      pickHtml = '';
      pickMenu.hidden = true;
      pickMenu.innerHTML = '';
      pickMenu.removeAttribute('aria-describedby');
      p.chip.setAttribute('aria-expanded', 'false');
      if (refocus) p.chip.focus();
    }

    /** An entry picked: the chip shows it at once, and the extension applies it as the select's change did. */
    function choose(p, value) {
      if (p === modelPick && value === COPILOT_OTHER) {
        // SA-355: the chip stays on what it shows until the extension has the typed id.
        vscode.postMessage({ command: 'chatModelOther' });
        return;
      }
      p.value = value;
      renderChip(p);
      if (p === modePick) {
        pendingMode = { value, seq: ++modeSeq };
        vscode.postMessage({ command: 'chatMode', mode: value, seq: modeSeq });
        describe();
      } else if (p === modelPick) {
        // '' is Default, over the model the session last ran on (SA-312).
        vscode.postMessage({ command: 'chatModel', model: value });
      } else if (p === effortPick) {
        vscode.postMessage({ command: 'chatEffort', effort: value });
      }
    }

    if (pickMenu) {
      for (const p of [modePick, modelPick, effortPick]) {
        if (!p) continue;
        // A greyed-out chip (aria-disabled, so its tooltip still shows: a Copilot CLI effort chip on Auto) opens nothing.
        const off = () => p.chip.getAttribute('aria-disabled') === 'true';
        p.chip.addEventListener('click', () => (openPick === p ? closePicker(true) : off() ? undefined : openPicker(p)));
        p.chip.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (openPick !== p && !off()) openPicker(p);
          }
        });
      }
      pickMenu.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-pick]');
        const p = openPick;
        if (!b || b.disabled || !p) return;
        const entry = p.entries[Number(b.dataset.pick)];
        closePicker(true);
        // The entry shown picks nothing.
        if (entry && entry.value !== p.value) choose(p, entry.value);
      });
      pickMenu.addEventListener('keydown', (e) => {
        const items = [...pickMenu.querySelectorAll('button:not([disabled])')];
        const i = items.indexOf(document.activeElement);
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closePicker(true);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
        } else if (e.key === 'Home' || e.key === 'End') {
          e.preventDefault();
          (e.key === 'Home' ? items[0] : items.at(-1))?.focus();
        } else if (e.key === 'Tab') {
          // The focus goes back to the chip, and Tab carries on from there.
          closePicker(true);
        }
      });
      // The focus going anywhere but the list and its chip closes it, however it went: a click, or the page moving it
      // (Quote in reply, Edit on a queued message), so the list never stays up beside the box's / or @ menu.
      document.addEventListener('focusin', (e) => {
        if (openPick && !pickMenu.contains(e.target) && e.target !== openPick.chip) closePicker(false);
      });
      document.addEventListener('click', (e) => {
        if (!openPick || e.target.closest('#chat-pick-menu, .chat-pick')) return;
        // A click on nothing that takes the focus leaves it on the chip, not lost with the list.
        const lost = !document.activeElement || document.activeElement === document.body || pickMenu.contains(document.activeElement);
        closePicker(lost);
      });
    }

    /**
     * Remote Control (Claude Code only): the button in the chat bar, and while it is on, a line under the bar that says
     * so plainly, with the link and a Copy button. Anyone with the link can drive the chat, so it is never hidden away.
     */
    function renderRemote(s) {
      if (!chatRemote) return;
      const r = s.remote || { state: 'off' };
      const on = r.state !== 'off';
      // Hidden while the session is out in a terminal (SA-218): a chat here can't start until it is back.
      chatRemote.hidden = !!s.finishing || !!s.waiting || !!s.terminalOut;
      // An icon-only toggle (SA-213): its name stays "Remote Control" and aria-pressed says whether it is on; the icon
      // spins while it turns on, and the tooltip says what a press does.
      chatRemote.setAttribute('aria-pressed', String(on));
      chatRemote.classList.toggle('on', on);
      chatRemote.querySelector('.codicon').className = r.state === 'starting' ? 'codicon codicon-loading codicon-modifier-spin' : 'codicon codicon-remote';
      chatRemote.title = r.state === 'starting'
        ? 'Remote Control is turning on. Press to turn it off.'
        : on
          ? 'Remote Control is on. Press to turn it off: the link stops working for this chat.'
          : 'Turn on Remote Control: get a link to carry on this chat from claude.ai or the Claude app. Anyone with the link can send messages and approve tools here.';
      chatRemoteInfo.hidden = chatBar.hidden || !on;
      const html = !on
        ? ''
        : r.state === 'starting'
          ? '<i class="codicon codicon-loading codicon-modifier-spin"></i><span>Turning on Remote Control…</span>'
          : `<i class="codicon codicon-remote"></i><span class="rc-text"><strong>Remote Control is on.</strong> Anyone with this link can send messages in this chat and answer its permission requests.</span>` +
            (r.url
              ? `<code class="rc-url" title="${esc(r.url)}">${esc(r.url)}</code><button class="btn" data-rc="copy" title="Copy the link to the clipboard"><i class="codicon codicon-copy"></i><span>Copy link</span></button>`
              : '<span class="rc-url none">Claude Code gave no link.</span>') +
            '<button class="btn" data-rc="off" title="Turn off Remote Control"><i class="codicon codicon-debug-disconnect"></i><span>Turn off</span></button>';
      if (html !== remoteHtml) {
        remoteHtml = html;
        chatRemoteInfo.innerHTML = html;
      }
      chatRemoteInfo.dataset.url = r.url || '';
    }

    /** The chat's pending messages, below the logged conversation; following along keeps the newest in view. */
    function renderLive(html) {
      if (!chatLive) return;
      const following = followsEnd();
      // A question card being answered is drawn again whenever the chat changes: what was picked and typed stays.
      const kept = askKeep();
      const noted = noteKeep();
      const control = cardControlKeep();
      const focusedTop = () => (chatLive.contains(document.activeElement) ? document.activeElement.getBoundingClientRect().top : undefined);
      // Scrolled up, the browser holds what is at the top of the view, unless this draw replaces it: then the page would
      // jump, so the control the reader is on is held instead.
      const loggedShows = document.querySelector('.conversation').getBoundingClientRect().bottom > 0;
      const was = following || loggedShows ? undefined : focusedTop();
      patchLive(html);
      keepHooksOpen(chatLive);
      askRestore(kept);
      noteRestore(noted);
      cardControlRestore(control);
      if (saved.asks && !chatLive.querySelector('.chat-ask.pending')) askSave();
      if (saved.denyNote && !noteKeep()) noteSave();
      syncAskCards();
      if (following) followToEnd();
      const now = was === undefined ? undefined : focusedTop();
      if (now !== undefined) scrollPageBy(now - was);
    }

    /** What the extension last sent for each top-level part of the pending part (a bubble, the notice), by element. */
    const liveSent = new WeakMap();

    /**
     * Draws the pending part, replacing only the top-level parts whose HTML changed since the extension last sent them
     * (SA-377). While a reply streams only its bubble changes, so a queued bubble keeps its elements: a press on its
     * Edit, Remove or Send now that a streamed line lands in the middle of still reaches the button, and hover and focus
     * stay. Compared with what was sent, not with the element as it is now, which the page changes (tooltips, buttons
     * turned off after a press). A part that is kept is never moved, since moving it would lose the press too: parts
     * before it that went (the prompt, once the log has it) are removed, and new ones are put in around it.
     */
    function patchLive(html) {
      const t = document.createElement('template');
      t.innerHTML = html;
      const old = [...chatLive.childNodes];
      let j = 0;
      for (const n of [...t.content.childNodes]) {
        const sent = n.nodeType === Node.ELEMENT_NODE ? n.outerHTML : n.textContent;
        let k = j;
        while (k < old.length && liveSent.get(old[k]) !== sent) k++;
        if (k < old.length) {
          old.slice(j, k).forEach((o) => o.remove());
          j = k + 1;
        } else {
          liveSent.set(n, sent);
          chatLive.insertBefore(n, old[j] ?? null);
        }
      }
      old.slice(j).forEach((o) => o.remove());
    }

    /** The page changed this part of the pending part (turned its buttons off): the next draw replaces it, as sent. */
    function liveTouched(el) {
      const part = el && [...chatLive.children].find((c) => c.contains(el));
      if (part) liveSent.delete(part);
    }

    /**
     * A button in the pending part that was just pressed and turned off (Send now, a permission card's answer, Send
     * answers) had the keyboard, and Chromium takes it away from a disabled element, leaving it on the page's body: the
     * next key typed went nowhere, even after the window lost and got back the focus (SA-416). The box takes it then,
     * with its caret where it was. Anything else that still has the keyboard (an input the card opened) keeps it.
     */
    function keepKeyboardInChat() {
      const a = document.activeElement;
      if (a && a !== document.body && a.isConnected && !a.disabled) return;
      if (input.disabled) return;
      input.focus({ preventScroll: true });
    }

    /** The to-do panel: hidden when the extension sends no list, folded to its head line when the user folded it. */
    function renderTodos(html) {
      if (!chatTodos) return;
      if (html !== todosHtml) {
        todosHtml = html;
        chatTodos.innerHTML = html;
      }
      chatTodos.hidden = !html;
      chatTodos.classList.toggle('folded', todosFolded);
      chatTodos.querySelector('[data-todos="toggle"]')?.setAttribute('aria-expanded', String(!todosFolded));
    }

    /** One input of an open question card: its card, question and choice (or `text` for the Other box). */
    function askKey(input) {
      const card = input.closest('.chat-ask');
      const q = input.closest('.ask-q');
      return card && q ? `${card.dataset.request}|${q.dataset.q}|${input.type === 'text' ? 'text' : input.value}` : undefined;
    }

    // Where each waiting card of several questions stands, by request: the question shown (chatQuestionLayout's one at a
    // time) and the questions skipped. Kept with the picks in the tab's saved state, so a page drawn anew while the card
    // waits (the log's first tool call does that) has them too.
    const askSaved = window.SessionsAskState.readAskState(saved.asks);
    const askState = askSaved.cards;
    const askOf = (card) => {
      const r = card.dataset.request;
      if (!askState.has(r)) askState.set(r, { at: 0, skipped: new Set() });
      return askState.get(r);
    };
    const askOne = () => !document.body.classList.contains('ask-stacked');

    function askSave() {
      const waiting = new Set([...chatLive.querySelectorAll('.chat-ask.pending')].map((c) => c.dataset.request));
      for (const r of [...askState.keys()]) if (!waiting.has(r)) askState.delete(r);
      if (waiting.size) {
        saved.asks = {
          cards: Object.fromEntries([...askState].map(([r, s]) => [r, { at: s.at, skipped: [...s.skipped] }])),
          inputs: [...askKeep().inputs],
        };
      } else delete saved.asks;
      vscode.setState({ ...saved });
    }

    function askKeep() {
      const inputs = new Map();
      chatLive.querySelectorAll('.chat-ask.active input').forEach((i) => {
        const key = askKey(i);
        if (key) inputs.set(key, i.type === 'text' ? i.value : i.checked);
      });
      const f = document.activeElement;
      const focus = f && chatLive.contains(f) && f.matches('.chat-ask input') ? { key: askKey(f), start: f.selectionStart, end: f.selectionEnd } : undefined;
      return { inputs, focus };
    }

    function askRestore(kept) {
      // The question shown first: a hidden input cannot take the focus back.
      chatLive.querySelectorAll('.chat-ask.pending').forEach(askShow);
      chatLive.querySelectorAll('.chat-ask.active input').forEach((i) => {
        const v = kept.inputs.get(askKey(i));
        if (v === undefined) return;
        if (i.type === 'text') i.value = v;
        else i.checked = v;
        if (kept.focus && kept.focus.key === askKey(i)) {
          i.focus({ preventScroll: true });
          if (i.type === 'text' && kept.focus.start != null) i.setSelectionRange(kept.focus.start, kept.focus.end);
        }
      });
      // With nothing kept too: a card that was waiting behind another one says at once what is still to answer.
      chatLive.querySelectorAll('.chat-ask.active').forEach(askUpdate);
    }

    /**
     * What a question card's inputs say, one entry per question: the options picked, and the Other text when chosen, or
     * that it was skipped.
     */
    function askPicks(card) {
      const { skipped } = askOf(card);
      return [...card.querySelectorAll('.ask-q')].map((q, i) => {
        if (skipped.has(i)) return { options: [], skipped: true };
        const options = [...q.querySelectorAll('input[data-ask-option]:checked')].map((i) => Number(i.value));
        const text = (q.querySelector('input[data-ask-text]')?.value || '').trim();
        // A question with a text box alone has no Other to pick.
        const own = q.querySelector('input[data-ask-other]')?.checked ?? true;
        return own && text ? { options, other: text } : { options };
      });
    }

    /** Draws where a card of several questions stands: the question shown, its place, and the ones skipped. */
    function askShow(card) {
      if (!card.matches('.ask-many') || card.querySelector('[data-sent]')) return;
      const st = askOf(card);
      const qs = [...card.querySelectorAll('.ask-q')];
      st.at = Math.min(Math.max(st.at, 0), qs.length - 1);
      qs.forEach((q, i) => {
        q.classList.toggle('ask-shown', i === st.at);
        q.querySelector('.ask-skipped').hidden = !st.skipped.has(i);
      });
      card.classList.toggle('ask-last', st.at === qs.length - 1);
      const pos = card.querySelector('[data-ask-pos]');
      const text = `${st.at + 1} of ${qs.length}`;
      // Set only when it changed, as a screen reader reads out each change.
      if (pos.textContent !== text) pos.textContent = text;
      card.querySelector('.ask-pager [data-ask-nav="prev"]').disabled = st.at === 0;
      card.querySelector('.ask-pager [data-ask-nav="next"]').disabled = st.at === qs.length - 1;
      const skip = card.querySelector('[data-ask-skip]');
      if (skip) skip.disabled = st.skipped.has(st.at);
    }

    /**
     * Send answers is enabled once every question has an answer or is skipped. With all of them skipped there is nothing
     * to send: one at a time, the button reads Skip all and declines the call; stacked, the card has its own Skip all.
     */
    function askUpdate(card) {
      const b = card.querySelector('button[data-ask="submit"]');
      if (!b || b.dataset.sent) return;
      askShow(card);
      const picks = askPicks(card);
      const missing = picks.flatMap((p, i) => (p.options.length || p.other || p.skipped ? [] : [i]));
      const none = !!picks.length && picks.every((p) => p.skipped);
      b.disabled = !picks.length || !!missing.length || (none && !askOne());
      if (!card.matches('.ask-many')) return;
      const skipAll = none && askOne();
      const label = b.querySelector('span');
      const says = skipAll ? 'Skip all' : 'Send answers';
      if (label.textContent !== says) {
        label.textContent = says;
        b.querySelector('.codicon').className = `codicon codicon-${skipAll ? 'close' : 'send'}`;
        // The tooltips are the card's own, as they name who asked: the stacked layout's Skip all has that one.
        // media/tooltip.js moves a title to data-tip.
        const tip = (el) => el.title || el.dataset.tip || '';
        b.dataset.sendTitle ??= tip(b);
        b.title = skipAll ? tip(card.querySelector('button[data-ask="skip"]')) : b.dataset.sendTitle;
      }
      // On the last question, which has Send answers: what still keeps it from being pressed.
      const { at } = askOf(card);
      const line = card.querySelector('.ask-missing');
      const html = at === picks.length - 1 && missing.length
        ? `Still to answer or skip: ${missing.map((i) => (i === at ? 'this question' : `<button type="button" data-ask-go="${i}">question ${i + 1}</button>`)).join(', ')}.`
        : '';
      if (line.dataset.html !== html) {
        line.dataset.html = html;
        line.innerHTML = html;
      }
      line.hidden = !html;
    }

    /**
     * Shows question `to` of a card. The keyboard stays on the pager button that was pressed while it can be pressed again,
     * and otherwise goes to the question's picked choice, or its first. The page stays at its end if it was there, and is
     * not scrolled otherwise.
     */
    function askGo(card, to, from) {
      const st = askOf(card);
      const qs = card.querySelectorAll('.ask-q');
      if (to < 0 || to >= qs.length) return;
      const following = followsEnd();
      st.at = to;
      askShow(card);
      askUpdate(card);
      askSave();
      if (!from?.closest('.ask-pager') || from.disabled) {
        const q = qs[to];
        // A card behind another one has its choices turned off: the pager's other button takes the keyboard there.
        const f = q.querySelector('input:checked:not(:disabled)') || q.querySelector('input:not(:disabled)') || card.querySelector('.ask-pager button:not(:disabled)');
        f?.focus({ preventScroll: true });
      }
      if (following) followToEnd();
    }

    /** Skip, one question at a time: marks the question shown skipped and goes to the next. It never sends the card. */
    function askSkipShown(card) {
      const st = askOf(card);
      const q = card.querySelectorAll('.ask-q')[st.at];
      st.skipped.add(st.at);
      // Nothing stays picked on it. Text typed under Other stays in its box, for coming back to it; a box that is the
      // whole question is emptied, as nothing else could pick its text again.
      q.querySelectorAll('input[data-ask-option], input[data-ask-other]').forEach((i) => (i.checked = false));
      if (!q.querySelector('input[data-ask-other]')) q.querySelectorAll('input[data-ask-text]').forEach((i) => (i.value = ''));
      if (st.at < card.querySelectorAll('.ask-q').length - 1) {
        askGo(card, st.at + 1);
        return;
      }
      askUpdate(card);
      askSave();
      // Skip is off now: the keyboard goes to what comes next.
      (card.querySelector('button[data-ask="submit"]:not(:disabled)') || card.querySelector('.ask-missing button'))?.focus();
    }

    function askSend(card, how) {
      const b = card.querySelector(`button[data-ask="${how}"]`);
      if (!b || b.disabled) return;
      const picks = askPicks(card);
      card.querySelectorAll('.perm-actions button, .ask-pager button, .ask-missing button, input').forEach((x) => (x.disabled = true));
      liveTouched(card);
      keepKeyboardInChat();
      b.dataset.sent = '1';
      if (how === 'submit' && !picks.every((p) => p.skipped)) vscode.postMessage({ command: 'chatAnswer', requestId: card.dataset.request, picks });
      else vscode.postMessage({ command: 'chatPermission', requestId: card.dataset.request, allow: false });
    }

    // ---------- the keyboard on a waiting card drawn again (SA-508) ----------

    /** What says which of a card's buttons one is, and so what a press of it does. */
    const CARD_CONTROL_KEYS = ['perm', 'planMode', 'permDiff', 'denyNote', 'ask', 'askNav', 'askGo', 'askSkip'];
    const cardControlKey = (el) => {
      const does = CARD_CONTROL_KEYS.filter((k) => el.dataset[k] !== undefined).map((k) => `${k}=${el.dataset[k]}`);
      // A plan's own links and code blocks have none of these: what they say.
      return `${el.tagName} ${does.length ? does.join(' ') : el.textContent}`;
    };
    const cardControlsLike = (card, tag, key) => [...card.getElementsByTagName(tag)].filter((el) => cardControlKey(el) === key);

    /** The waiting card's control that has the keyboard, for cardControlRestore. Its inputs are askKeep's and noteKeep's. */
    function cardControlKeep() {
      const f = document.activeElement;
      const card = f && chatLive.contains(f) ? f.closest('.chat-permission.pending') : null;
      // One turned off was just pressed: the card is being answered.
      if (!card || f.disabled || f.tagName === 'INPUT') return undefined;
      const key = cardControlKey(f);
      return { request: card.dataset.request, tag: f.tagName, key, nth: cardControlsLike(card, f.tagName, key).indexOf(f) };
    }

    /**
     * Gives the keyboard back to the same control of the same waiting request, and to nothing else: on another request's
     * card, or another button, the next Enter would answer what the user has not read.
     */
    function cardControlRestore(kept) {
      if (!kept || document.activeElement !== document.body) return;
      const card = [...chatLive.querySelectorAll('.chat-permission.pending')].find((c) => c.dataset.request === kept.request);
      if (card) cardControlsLike(card, kept.tag, kept.key)[kept.nth]?.focus({ preventScroll: true });
    }

    /** What this tab's session goes by. A new session's first page has another key than the pages after it. */
    const tabSessions = [document.body.dataset.session, document.body.dataset.adoptedFrom].filter(Boolean);

    // ---------- Deny with note on a permission card (SA-118) ----------

    /** The open note box of the waiting card, what is typed in it and whether it has the focus, kept across redraws. */
    function noteKeep() {
      const box = chatLive.querySelector('.chat-permission.active .perm-note:not([hidden])');
      const i = box?.querySelector('input[data-deny-text]');
      if (!box || !i) return undefined;
      const focused = document.activeElement === i;
      return { request: box.closest('.chat-permission').dataset.request, value: i.value, focused, start: i.selectionStart, end: i.selectionEnd };
    }

    function noteRestore(kept) {
      if (!kept) return;
      const card = [...chatLive.querySelectorAll('.chat-permission.active')].find((c) => c.dataset.request === kept.request);
      if (!card) return;
      const i = noteOpen(card, false);
      if (!i) return;
      i.value = kept.value;
      noteUpdate(card);
      if (kept.focused) {
        i.focus({ preventScroll: true });
        if (kept.start != null) i.setSelectionRange(kept.start, kept.end);
      }
    }

    /**
     * Keeps the open note box in the tab's saved state, as askSave does a question card's picks: a page loaded again has
     * it wherever the keyboard is (SA-550).
     */
    function noteSave() {
      const note = noteKeep();
      if (note) saved.denyNote = { sessions: tabSessions, request: note.request, value: note.value };
      else if (saved.denyNote) delete saved.denyNote;
      else return;
      vscode.setState({ ...saved });
    }

    // ---------- the keyboard on a waiting card when the whole page is loaded again (SA-517) ----------

    // The first tool call in a session's log does that. The page that goes writes down which control had the keyboard as
    // it goes, and not when the load began: the reader can move on while the new page loads out of sight, and Allow must
    // not get the keyboard they had put on Deny. It is in sessionStorage, which the new page, on the same origin, reads at
    // once; what setState keeps reaches a page only as it was when its load began.
    // Every transcript tab of the window shares that storage, and a page that goes cannot tell a load from its tab being
    // closed (SA-551). So each note names its session and when it was written, and what was typed goes in it only when a
    // page waiting to take this one's place has said so: a closed tab leaves none of it behind.
    const CARD_FOCUS = 'sessionsai.cardFocus';
    const CARD_FOCUS_WAITING = 'sessionsai.cardFocusWaiting';

    /** Takes a note out of the storage. Undefined unless this tab's own session left it, a moment ago. */
    function handoverTake(name) {
      try {
        const note = JSON.parse(sessionStorage.getItem(name));
        return window.SessionsAskState.isHandover(note, tabSessions, Date.now()) ? note : undefined;
      } catch {
        return undefined;
      } finally {
        try {
          sessionStorage.removeItem(name);
        } catch {
          // No storage: nothing to take out.
        }
      }
    }

    function handoverLeave(name, note) {
      try {
        sessionStorage.setItem(name, JSON.stringify({ ...note, sessions: tabSessions, at: Date.now() }));
      } catch {
        // No storage: the keyboard goes to the page's body.
      }
    }

    function cardFocusLeave() {
      const waiting = !!handoverTake(CARD_FOCUS_WAITING);
      handoverTake(CARD_FOCUS);
      // The keyboard is elsewhere in VS Code, or in another window: it stays there.
      if (!document.hasFocus()) return;
      const ask = askKeep();
      const note = noteKeep();
      const control = cardControlKeep();
      if (!control && !ask.focus && !note?.focused) return;
      // No page waiting: the tab is being closed, or its new page is so slow to load that the host did not wait for it.
      handoverLeave(CARD_FOCUS, {
        control,
        note: note && { ...note, value: waiting ? note.value : undefined },
        ask: { focus: ask.focus, inputs: waiting ? [...ask.inputs] : undefined },
      });
    }

    /**
     * Run once, as this page first gets the keyboard. The webview host takes the old page out and then focuses this one,
     * if the old one had the keyboard. When this page gets it at any later time, no note is used: the page before it
     * wrote none, and one left by a closed tab is another session's or too old, or its request is no longer waiting. The
     * rule is cardControlRestore's: the same control of the same waiting request, or none.
     */
    function cardFocusTake() {
      handoverTake(CARD_FOCUS_WAITING);
      const kept = handoverTake(CARD_FOCUS);
      if (!kept || document.activeElement !== document.body) return;
      const following = followsEnd();
      // What was typed is not in every note: then it is what this page has already, from the tab's saved state.
      askRestore({ focus: kept.ask.focus, inputs: kept.ask.inputs ? new Map(kept.ask.inputs) : askKeep().inputs });
      const note = noteKeep();
      noteRestore(kept.note && { value: note?.request === kept.note.request ? note.value : '', ...kept.note });
      noteSave();
      cardControlRestore(kept.control);
      if (following) followToEnd();
    }

    /** Opens the card's note box; its text input, focused when `focus`. */
    function noteOpen(card, focus) {
      const box = card.querySelector('.perm-note');
      const i = box?.querySelector('input[data-deny-text]');
      if (!box || !i) return undefined;
      box.hidden = false;
      if (focus) i.focus();
      return i;
    }

    function noteClose(card) {
      const box = card.querySelector('.perm-note');
      if (!box) return;
      box.hidden = true;
      const i = box.querySelector('input[data-deny-text]');
      if (i) i.value = '';
      noteUpdate(card);
      noteSave();
      card.querySelector('button[data-deny-note="open"]')?.focus();
    }

    /** The note's send button is enabled once something is typed. */
    function noteUpdate(card) {
      const b = card.querySelector('button[data-deny-note="send"]');
      const i = card.querySelector('input[data-deny-text]');
      if (b && i && !b.dataset.sent) b.disabled = !i.value.trim();
    }

    function noteSend(card) {
      const b = card.querySelector('button[data-deny-note="send"]');
      const i = card.querySelector('input[data-deny-text]');
      const note = (i?.value || '').trim();
      if (!b || b.disabled || !note) return;
      card.querySelectorAll('.perm-actions button, .perm-note button, .perm-note input').forEach((x) => (x.disabled = true));
      liveTouched(card);
      keepKeyboardInChat();
      b.dataset.sent = '1';
      delete saved.denyNote;
      vscode.setState({ ...saved });
      vscode.postMessage({ command: 'chatDenyNote', requestId: card.dataset.request, note });
    }

    if (chat && chatMode) {
      renderMode(chatStatus || {});
      renderModel(chatStatus || {});
      renderEffort(chatStatus || {});
      // A button on the tab's own notice (Show Terminal): the extension acts on it.
      chatLive?.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-notice]');
        if (b) vscode.postMessage({ command: b.dataset.notice });
      });
      // Edit / Remove on a queued message (SA-117): it leaves the queue; Edit brings it back to the box (chatRestore).
      // Send now (SA-136, Claude Code only) writes it to the running turn; the extension redraws the bubble as sent.
      chatLive?.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-queued]');
        if (!b || b.disabled) return;
        b.closest('.queued-actions')?.querySelectorAll('button').forEach((x) => (x.disabled = true));
        liveTouched(b);
        keepKeyboardInChat();
        vscode.postMessage({ command: 'chatQueued', action: b.dataset.queued, id: Number(b.dataset.id) });
      });
      // Allow / Allow for this session / Always allow / Deny on a permission card. The buttons go inactive at once; the
      // extension redraws the card.
      chatLive?.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-perm]');
        if (!b || b.disabled) return;
        b.closest('.perm-actions')?.querySelectorAll('button').forEach((x) => (x.disabled = true));
        liveTouched(b);
        keepKeyboardInChat();
        const perm = b.dataset.perm;
        vscode.postMessage({
          command: 'chatPermission',
          requestId: b.dataset.request,
          allow: perm === 'allow' || perm === 'session' || perm === 'project',
          session: perm === 'session',
          project: perm === 'project',
          // A plan card's approve buttons name the mode Claude goes on in (SA-186).
          planMode: b.dataset.planMode,
        });
      });
      // View diff / Edit, then allow / Allow with my edits on an Edit or Write card (SA-123): the extension opens the diff
      // or answers, and redraws the card. Allow with my edits answers it, so the card's buttons go inactive at once.
      chatLive?.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-perm-diff]');
        if (!b || b.disabled) return;
        if (b.dataset.permDiff === 'allow') {
          b.closest('.chat-permission')?.querySelectorAll('.perm-actions button').forEach((x) => (x.disabled = true));
          liveTouched(b);
          keepKeyboardInChat();
        }
        vscode.postMessage({ command: 'chatDiff', requestId: b.dataset.request, action: b.dataset.permDiff });
      });
      // Deny with note: the button opens the note box; Enter or its Deny sends the deny with the note, Escape or Cancel
      // closes it. The extension redraws the card once it is answered.
      chatLive?.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-deny-note]');
        const card = b?.closest('.chat-permission.active');
        if (!card || b.disabled) return;
        if (b.dataset.denyNote === 'open') {
          noteOpen(card, true);
          noteSave();
        } else if (b.dataset.denyNote === 'cancel') noteClose(card);
        else noteSend(card);
      });
      chatLive?.addEventListener('input', (e) => {
        const card = e.target.matches('input[data-deny-text]') && e.target.closest('.chat-permission.active');
        if (!card) return;
        noteUpdate(card);
        noteSave();
      });
      chatLive?.addEventListener('keydown', (e) => {
        if (e.isComposing || !e.target.matches('.chat-permission.active input[data-deny-text]')) return;
        const card = e.target.closest('.chat-permission');
        if (e.key === 'Enter') {
          e.preventDefault();
          noteSend(card);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          noteClose(card);
        }
      });
      // Claude's questions (AskUserQuestion): typing under Other picks Other; Enter there sends once every question
      // has an answer; Send answers and Skip go to the extension, which redraws the card.
      const askChanged = (e) => {
        const card = e.target.closest('.chat-ask.active');
        if (!card) return;
        if (e.target.matches('input[data-ask-text]') && e.target.value.trim()) {
          const other = e.target.closest('.ask-other')?.querySelector('input[data-ask-other]');
          if (other) other.checked = true;
        }
        // An answer un-skips its question. Stacked, it is also the one shown if the layout changes. Not one at a time: text
        // typed under Other is reported as changed only once Enter has gone on to the next question.
        const q = e.target.closest('.ask-q');
        if (q && card.matches('.ask-many')) {
          const st = askOf(card);
          const i = Number(q.dataset.q);
          if (!askOne()) st.at = i;
          const typed = !q.querySelector('input[data-ask-other]') && q.querySelector('input[data-ask-text]')?.value.trim();
          if (typed || q.querySelector('input:checked')) st.skipped.delete(i);
        }
        askUpdate(card);
        askSave();
      };
      chatLive?.addEventListener('input', askChanged);
      chatLive?.addEventListener('change', askChanged);
      chatLive?.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.isComposing || !e.target.matches('.chat-ask.active input[data-ask-text]')) return;
        e.preventDefault();
        const card = e.target.closest('.chat-ask');
        // One at a time, Enter goes on as Next does; only on the last question does it send, and never a skip of them all.
        if (askOne() && card.matches('.ask-many:not(.ask-last)')) askGo(card, askOf(card).at + 1);
        else if (!askPicks(card).every((p) => p.skipped)) askSend(card, 'submit');
      });
      chatLive?.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-ask-nav], button[data-ask-go], button[data-ask-skip]');
        const card = b?.closest('.chat-ask.pending');
        if (!card || b.disabled) return;
        if (b.dataset.askGo) askGo(card, Number(b.dataset.askGo));
        else if (b.dataset.askNav) askGo(card, askOf(card).at + (b.dataset.askNav === 'next' ? 1 : -1), b);
        else askSkipShown(card);
      });
      // The chatQuestionLayout setting, changed while the tab is open: the same card, drawn the other way.
      window.addEventListener('message', (e) => {
        if (e.data?.type !== 'questionLayout' || !chatLive) return;
        const following = followsEnd();
        document.body.classList.toggle('ask-stacked', e.data.value === 'stacked');
        chatLive.querySelectorAll('.chat-ask.active').forEach(askUpdate);
        if (following) followToEnd();
      });
      // One press never both goes on and sends: Skip on the last question gives the focus to the button that sends, which
      // Enter held down would then press, and Send answers comes up under the pointer where Next or Skip was, for a
      // double-click's second click. So Enter counts once until it comes up, and a click that follows another on the same
      // spot does not send. A keyboard's or a screen reader's click has a detail of 0 or 1.
      chatLive?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.repeat && e.target.closest('.chat-ask button')) e.preventDefault();
      });
      chatLive?.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-ask]');
        const card = b?.closest('.chat-ask.active');
        if (card && !(e.detail > 1 && b.dataset.ask === 'submit' && askOne() && card.matches('.ask-many'))) askSend(card, b.dataset.ask);
      });
      // Messages still waiting in the page come back to the box, as the extension's own queue does on both.
      chatStop.addEventListener('click', () => {
        takeBack(waiting);
        vscode.postMessage({ command: 'chatStop' });
      });
      chatEnd.addEventListener('click', () => {
        takeBack(waiting);
        vscode.postMessage({ command: 'chatEnd' });
      });
      chatRemote?.addEventListener('click', () => {
        const r = (chatStatus && chatStatus.remote) || { state: 'off' };
        vscode.postMessage({ command: 'chatRemote', on: r.state === 'off' });
      });
      chatRemoteInfo?.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-rc]');
        if (!b) return;
        if (b.dataset.rc === 'copy' && chatRemoteInfo.dataset.url) vscode.postMessage({ command: 'copyText', text: chatRemoteInfo.dataset.url });
        if (b.dataset.rc === 'off') vscode.postMessage({ command: 'chatRemote', on: false });
      });
      chatTodos?.addEventListener('click', (e) => {
        if (!e.target.closest('[data-todos="toggle"]')) return;
        todosFolded = !todosFolded;
        saved.todosFolded = todosFolded;
        vscode.setState({ ...saved });
        renderTodos(todosHtml);
      });
      if (chatLive) {
        patchLive(chat.live || '');
        askRestore({ inputs: askSaved.inputs });
        noteRestore(window.SessionsAskState.readDenyNote(saved.denyNote, tabSessions));
        noteSave();
        window.addEventListener('pagehide', cardFocusLeave);
        if (document.hasFocus()) cardFocusTake();
        else {
          handoverLeave(CARD_FOCUS_WAITING);
          window.addEventListener('focus', cardFocusTake, { once: true });
        }
      }
      renderTodos(chat.todos || '');
    }

    function esc(s) {
      return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    }

    function grow() {
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
      sendBtn.disabled =
        (sending && unchanged()) ||
        (!input.value.trim() && !newImages().length && !readsFor(null).length) ||
        // A rewind under way (SA-324): a message now would land on the branch it leaves. The box keeps the text.
        (target === 'here' && !!(chatStatus && chatStatus.rewinding));
    }

    /** The box still holds the text of the pending send, and no other. */
    const holdsPending = () => !!pending && !pending.lifted && input.value.trim() === pending.text;
    /** The images in the box that are not on their way with the pending send. */
    const newImages = () => (pending ? images.filter((im) => !pending.images.includes(im)) : images);

    /** The box holds just what the pending send took from it: nothing typed or added since. */
    function unchanged() {
      return holdsPending() && !newImages().length && !readsFor(null).length;
    }

    /**
     * The page is about to put text in the box (a restore, Quote in reply) while a send waits to be taken. If the box
     * still holds just the text that send took, that text leaves the box now: it is on its way, and left beside the new
     * text, `sent` could no longer tell it apart, so the next Enter would send it again (SA-275). Text typed or changed
     * since is the person's and stays. `where` is where a `sendFailed` puts it back: `start` or `end` of the box.
     */
    function liftPending(where) {
      if (!pending || !pending.text || !holdsPending()) return;
      input.value = '';
      pending.lifted = where;
    }

    /**
     * What the box would hold if nothing on its way or waiting went: the pending send's text (unless the box or a waiting
     * message still starts with it), the waiting messages, then the draft. A refused send leaves the box so, and it is
     * what the tab's saved state keeps, so a page drawn anew during the wait loses no text.
     */
    function allText() {
      const p = pending;
      const box = input.value;
      const has = !p || !p.text || (p.lifted ? !!p.inside && (waiting.includes(p.inside) || box.includes(p.text)) : box.trim().startsWith(p.text));
      if (has && !waiting.length) return box;
      const rest = [...waiting.map((m) => m.text), box.replace(/\s+$/, '')];
      const all = has ? rest : p.lifted === 'end' ? [...rest, p.text] : [p.text, ...rest];
      return all.filter((t) => t.trim()).join('\n\n');
    }

    /** What the note says while messages wait, behind the pending send or for the first one's images; '' when none does. */
    const waitingNote = () =>
      waiting.length > 1
        ? `${waiting.length} messages queued. They send in order once ${sending ? 'the message before them is taken' : "the first one's images are read"}.`
        : waiting.length
          ? `Queued. Sends once ${sending ? 'the message before it is taken' : 'its images are read'}.`
          : '';

    /**
     * The messages waiting in the page, as bubbles below the chat's pending part, with the pill, Edit and Remove that a
     * message queued behind a turn has (renderLive in src/chatView.ts). They are in a section of their own, since the
     * extension draws #chat-live whole. One that has gone to the extension keeps its bubble until it is taken, without
     * the buttons: it cannot be taken back then.
     */
    let unsentBox = null;
    function renderUnsent() {
      const list = pending && pending.queued ? [pending, ...waiting] : waiting;
      if (!chatLive || (!unsentBox && !list.length)) return;
      if (!unsentBox) {
        unsentBox = document.createElement('section');
        unsentBox.id = 'chat-unsent';
        unsentBox.className = 'chat-live';
        unsentBox.setAttribute('aria-label', 'Messages waiting to be sent');
        unsentBox.setAttribute('aria-live', 'polite');
        chatLive.after(unsentBox);
        unsentBox.addEventListener('click', (e) => {
          const b = e.target.closest('button[data-unsent]');
          const m = b && waiting.find((x) => x.id === Number(b.dataset.id));
          if (!m) return;
          if (b.dataset.unsent === 'edit') takeBack([m]);
          else {
            waiting = waiting.filter((x) => x !== m);
            waitingChanged();
          }
          // The one behind it may have waited only for this one's images.
          if (!sending && sendNext()) waitingChanged();
          input.focus();
        });
      }
      const following = followsEnd();
      // The keyboard on one of the buttons: they are all drawn anew, and it would fall to the page's body.
      const f = document.activeElement;
      const had = f && unsentBox.contains(f) ? f.dataset : null;
      unsentBox.innerHTML = list
        .map((m) => {
          const n = m.images.length + readsFor(m).length;
          const why = !sending && m === waiting[0] ? 'Sent once its images are read' : 'Sent once the message before it is taken';
          const buttons =
            m === pending
              ? ''
              : `<span class="queued-actions"><button class="icon-btn" data-unsent="edit" data-id="${m.id}" title="Edit: back to the message box, out of the queue" aria-label="Edit queued message"><i class="codicon codicon-edit"></i></button>` +
                `<button class="icon-btn" data-unsent="remove" data-id="${m.id}" title="Remove from the queue" aria-label="Remove queued message"><i class="codicon codicon-trash"></i></button></span>`;
          return (
            `<div class="msg user chat-pending queued"><div class="msg-meta"><span class="pill" title="${why}"><i class="codicon codicon-history"></i>queued</span>${buttons}You</div>` +
            `<div class="bubble">${m.text ? `<div class="unsent-text">${esc(m.text)}</div>` : ''}` +
            (n ? `<div class="chat-images"><i class="codicon codicon-file-media"></i>${n === 1 ? '1 image' : `${n} images`}</div>` : '') +
            (m.contextLabel
              ? `<div class="prompt-context"><span class="prompt-context-chip" title="Sent with the message: the open file, and the selected lines if any"><i class="codicon codicon-file-code" aria-hidden="true"></i><span>${esc(m.contextLabel)}</span></span></div>`
              : '') +
            '</div></div>'
          );
        })
        .join('');
      if (had) {
        unsentBox.querySelector(`button[data-unsent="${had.unsent}"][data-id="${had.id}"]`)?.focus({ preventScroll: true });
        keepKeyboardInChat();
      }
      if (following) followToEnd();
    }

    /** `waiting` or the box changed with no input event: the bubbles, the menus, the saved draft and the note follow. */
    function waitingChanged() {
      if (!sending && !waiting.length) held = false;
      renderUnsent();
      renderContext();
      renderSlash();
      renderMention();
      saveDraft();
      if (!held) note(unreadNote || waitingNote());
      renderImages();
    }

    /**
     * Messages come back to the box: a context chip taken off for any of them, or for the draft, stays off, so no file
     * lines go that the person took off. A file or selection that changed since has a new number, and its chip shows.
     */
    function keepDismissed(list) {
      const off = [dismissedCtx, ...list.map((m) => m.dismissed)];
      dismissedCtx = editorCtx && off.includes(editorCtx.id) ? editorCtx.id : Math.max(...off);
    }

    /** Puts waiting messages back in the box, before what it holds, with their images (Edit, Stop, End chat). */
    function takeBack(list) {
      if (!list.length) return;
      const texts = list.map((m) => m.text).filter(Boolean);
      if (texts.length) {
        liftPending('start');
        input.value = [...texts, ...(input.value.trim() ? [input.value] : [])].join('\n\n');
      }
      images = [...list.flatMap((m) => m.images), ...images];
      readsToBox(list);
      waiting = waiting.filter((m) => !list.includes(m));
      keepDismissed(list);
      waitingChanged();
    }

    // ---------- images pasted or dropped into the box ----------

    // They go with the next "Chat here" message of a Claude Code session, as image blocks (docs/dev/claude-stream-json.md
    // section 12). Unlike the text, they are not kept in the tab's saved state, so a reload of the tab drops them.
    const imagesBox = document.getElementById('composer-images');
    const noteBox = document.getElementById('composer-note');
    const box = composer.querySelector('.composer-box');
    /** The images waiting to go: { mediaType, data (base64), size }. */
    let images = [];
    /**
     * The images still being read from the clipboard or a drop: { size, for }. `for` is null while one is the box's, or
     * the waiting message it was added to, once Enter was pressed on that (SA-763).
     */
    let reads = [];
    const readsFor = (m) => reads.filter((r) => r.for === m);
    /** Messages come back to the box: so do their images still being read. */
    const readsToBox = (list) => reads.forEach((r) => list.includes(r.for) && (r.for = null));
    const bytesOf = (list) => list.reduce((n, x) => n + x.size, 0);
    /** The bytes of the images waiting to go, all together. */
    const imageBytes = () => bytesOf(images);
    const mb =(n) => `${Math.round((n / 1024 / 1024) * 10) / 10} MB`;

    function note(text) {
      noteBox.textContent = text || '';
      noteBox.hidden = !text;
    }

    function renderImages() {
      imagesBox.hidden = !images.length;
      imagesBox.innerHTML = images
        .map(
          (im, i) =>
            `<div class="composer-image"><img src="data:${esc(im.mediaType)};base64,${im.data}" alt="Image ${i + 1}"><button data-remove-image="${i}" title="Remove this image" aria-label="Remove image ${i + 1}"><i class="codicon codicon-close"></i></button></div>`,
        )
        .join('');
      grow();
    }

    /** Takes the image files of a paste or a drop; false when there were none. Why any is refused goes in the note. */
    function addImages(files) {
      const list = Array.from(files).filter((f) => f.type.startsWith('image/'));
      if (!list.length) return false;
      const can = chat && chat.images;
      if (!can) {
        note(chat ? `Images can't be sent to ${chat.tool} from here: only Claude Code sessions take them.` : 'Images can only be sent with Chat here, in a Claude Code session.');
        return true;
      }
      if (target !== 'here') {
        note('Images go only with Chat here. Pick Chat here in the ⌃ menu next to Send to send them.');
        return true;
      }
      let refused = '';
      for (const f of list) {
        if (!can.types.includes(f.type)) {
          refused = `${f.type.replace('image/', '').toUpperCase()} images can't be sent: only PNG, JPEG, GIF and WebP.`;
          continue;
        }
        if (f.size > can.maxBytes) {
          refused = `That image is ${mb(f.size)}; the limit is ${mb(can.maxBytes)} per image.`;
          continue;
        }
        if (images.length + readsFor(null).length >= can.max) {
          refused = `A message can take up to ${can.max} images.`;
          break;
        }
        if (imageBytes() + bytesOf(readsFor(null)) + f.size > can.maxTotalBytes) {
          refused = `That image would take this message's images past ${mb(can.maxTotalBytes)} in all. Send these first, or remove some.`;
          continue;
        }
        const read = { size: f.size, for: null };
        reads.push(read);
        unreadNote = '';
        const reader = new FileReader();
        reader.onload = () => {
          reads = reads.filter((r) => r !== read);
          const url = String(reader.result);
          const image = { mediaType: f.type, data: url.slice(url.indexOf(',') + 1), size: f.size };
          if (!read.for) {
            images.push(image);
            renderImages();
            return;
          }
          read.for.images.push(image);
          if (!sending && sendNext()) waitingChanged();
        };
        reader.onerror = () => {
          reads = reads.filter((r) => r !== read);
          const at = waiting.indexOf(read.for);
          if (at >= 0) {
            // Not sent without it unasked. What was queued behind it comes back too, as behind a refused send.
            takeBack(waiting.slice(at));
            unreadNote = 'Not sent, as an image could not be read. It is back in the box without that image.';
            note(unreadNote);
          } else if (!read.for) {
            unreadNote = unreadNote || 'An image could not be read.';
            note(unreadNote);
            grow();
          }
        };
        reader.readAsDataURL(f);
      }
      note(refused || waitingNote());
      grow();
      return true;
    }

    input.addEventListener('paste', (e) => {
      const files = e.clipboardData ? Array.from(e.clipboardData.files) : [];
      // Excel, Word, PowerPoint and OneNote put a picture of the selection beside its text (SA-226): the text wins, and
      // the paste goes ahead as text. Only an image with no text (a screenshot, Copy image) is taken as an image.
      const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
      if (text.trim()) return;
      if (files.some((f) => f.type.startsWith('image/'))) {
        e.preventDefault();
        addImages(files);
      }
    });
    const dragsFiles = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    box.addEventListener('dragover', (e) => {
      if (!dragsFiles(e)) return;
      e.preventDefault();
      box.classList.add('drop-target');
    });
    box.addEventListener('dragleave', () => box.classList.remove('drop-target'));
    box.addEventListener('drop', (e) => {
      box.classList.remove('drop-target');
      const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
      if (!files.length) return;
      e.preventDefault();
      if (!addImages(files)) note('Only images can be dropped here.');
    });
    imagesBox.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-remove-image]');
      if (!b) return;
      images.splice(Number(b.dataset.removeImage), 1);
      unreadNote = '';
      note('');
      renderImages();
      input.focus();
    });

    /**
     * Puts `text` in the box at the cursor, replacing a selection, as typing it would: insertText keeps it on the box's
     * undo stack (Ctrl+Z takes it out) and fires the `input` event, which saves the draft and sizes the box. Where
     * insertText does nothing, the text goes in directly and the event is fired by hand.
     */
    function pastePlain(raw) {
      const text = raw.replace(/\r\n?/g, '\n');
      if (!text) return;
      input.focus();
      if (document.execCommand('insertText', false, text)) return;
      const end = input.selectionEnd ?? input.value.length;
      input.setRangeText(text, input.selectionStart ?? end, end, 'end');
      input.dispatchEvent(new Event('input'));
    }

    function saveDraft() {
      const text = allText();
      if (text) drafts[key] = text;
      else delete drafts[key];
      saved.drafts = drafts;
      // The part of the draft that is on its way: a page drawn anew takes it out once it hears `sent`.
      const going = pending ? pending.text : early;
      if (going) saved.onItsWay = { key, text: going };
      else delete saved.onItsWay;
      vscode.setState({ ...saved });
    }

    /**
     * A message made of `text` and `imgs`, with all that goes with it as it is now but the permission mode (dispatch);
     * `post` is what the extension gets.
     */
    function takeMessage(text, imgs, pickModel) {
      const m = { text, images: imgs.slice(), target, dismissed: dismissedCtx };
      if (target !== 'here') {
        m.post = { command: 'send', text, target, mode: mode(), pickModel: !!pickModel };
        return m;
      }
      // The editor context goes by the number of the snapshot its chip shows, so it is the one seen (SA-345). A slash
      // command or an @ mention takes none (contextHeld); the extension checks that again.
      const context = contextSent(text);
      if (context) m.contextLabel = editorCtx.label;
      m.post = {
        command: 'chatSend',
        text,
        context: context ? editorCtx.id : undefined,
      };
      return m;
    }

    /** Hands a message to the extension; `sent` or `sendFailed` answers it. */
    function dispatch(m) {
      sending = true;
      pending = m;
      early = null;
      if (m.post.command === 'chatSend') {
        // Taken here, not at Enter: some can have been still being read then.
        m.post.images = m.images.length ? m.images.map((im) => ({ mediaType: im.mediaType, data: im.data })) : undefined;
        // The mode the picker shows now, not at Enter: it can have changed while the message waited, by a pick or as the
        // session went on elsewhere, and an older one would count as a new pick and switch the tab back (SA-703).
        m.post.permissionMode = modePick ? modePick.value : undefined;
        m.post.modeSeq = pendingMode ? pendingMode.seq : (chatStatus && chatStatus.modeSeq) || 0;
      }
      vscode.postMessage(m.post);
    }

    /** Sends the first waiting message, unless its images are still being read; true when it went. */
    function sendNext() {
      const next = waiting[0];
      if (!next || readsFor(next).length) return false;
      waiting.shift();
      // Out of the box since it was queued, so it is neither looked for there nor lost if it fails.
      Object.assign(next, { queued: true, lifted: 'start', imagesOut: true, contextOut: true });
      dispatch(next);
      return true;
    }

    function send(pickModel) {
      // While a send is pending the box can still hold what it took: that is on its way, and is not sent again.
      const text = holdsPending() ? '' : input.value.trim();
      const imgs = newImages();
      const unread = readsFor(null);
      const count = imgs.length + unread.length;
      if (!text && !count) {
        setMenu(false);
        return;
      }
      if (count && target !== 'here') {
        note('Images go only with Chat here. Remove them, or pick Chat here in the ⌃ menu next to Send.');
        return;
      }
      // Messages taken back unsent can bring more back to the box than one message takes.
      const max = chat && chat.images ? chat.images.max : 0;
      if (count > max) {
        note(`A message can take up to ${max} images. Remove ${count - max} to send.`);
        return;
      }
      const maxTotal = chat && chat.images ? chat.images.maxTotalBytes : 0;
      const bytes = bytesOf(imgs) + bytesOf(unread);
      if (count && bytes > maxTotal) {
        note(`This message's images come to ${mb(bytes)}; one message takes up to ${mb(maxTotal)}. Remove some to send.`);
        return;
      }
      unreadNote = '';
      if (sending || waiting.length || unread.length) {
        // The send before is not taken yet. Enter again on the same text does nothing (it is on its way); new text waits
        // its turn and goes once that one is taken, so a quick follow-up is neither dropped nor wiped (SA-265). With no
        // send before it, a message whose images are still being read waits for them, and later ones behind it (SA-763).
        const before = waiting.at(-1) || pending;
        if (before && before.target !== 'here') {
          // Except behind a send to another tool: that one usually closes this tab once it has gone
          // (closeTranscriptOnResume), which would drop a queued message, and with the tab kept the queued one would
          // start a second hand-off. So new text stays in the box, unsent, and the note promises nothing (SA-275).
          const to = cfg.targets.find((t) => t.id === before.target);
          held = true;
          note(`Not sent, as the message before it is still on its way${to ? ` to ${to.label}` : ''}. This tab may close once it has gone.`);
          setMenu(false);
          grow();
          return;
        }
        // It goes as it is now, and leaves the box to what is typed next (SA-703).
        const m = takeMessage(text, imgs, pickModel);
        m.id = ++waitingSeq;
        for (const r of unread) r.for = m;
        waiting.push(m);
        if (text) {
          if (pending && !pending.lifted) {
            if (pending.text && text.startsWith(pending.text)) pending.inside = m;
            pending.lifted = 'start';
          }
          if (pending) pending.imagesOut = true;
          input.value = '';
          images = [];
        } else images = images.filter((im) => !imgs.includes(im));
        // A chip dismissed for that message shows again for the next one.
        dismissedCtx = 0;
        if (pending) pending.contextOut = true;
        setMenu(false);
        waitingChanged();
        return;
      }
      dispatch(takeMessage(text, imgs, pickModel));
      sendBtn.disabled = true;
      setMenu(false);
      saveDraft();
    }

    function renderMenu() {
      const m = mode();
      const t = info();
      const item = (attrs, icon, label, on, disabled, title) =>
        `<button role="menuitemradio" aria-checked="${on}" ${attrs}${disabled ? ' disabled' : ''}${title ? ` title="${esc(title)}"` : ''}><i class="codicon codicon-${on ? 'check' : icon}"></i><span>${esc(label)}</span></button>`;
      menu.innerHTML =
        `<div class="menu-label">Send to</div>` +
        item('data-mode="same"', 'blank', 'This session', m === 'same', !t.same, t.same ? '' : `${t.label} can't continue this session`) +
        item('data-mode="handoff"', 'blank', 'A new session, with a handoff', m === 'handoff', t.id === 'here', t.id === 'here' ? 'Chat here continues this session. Pick a tool below for a handoff.' : '') +
        `<div class="menu-label">In</div>` +
        cfg.targets.map((x) => item(`data-target="${x.id}"`, x.icon, x.label, x.id === target, false)).join('') +
        (t.cli ? `<div class="menu-sep"></div><button role="menuitem" data-pick-model${input.value.trim() ? '' : ' disabled'}><i class="codicon codicon-settings"></i><span>Send with a model and effort…</span></button>` : '') +
        // Continue in terminal (SA-218 Claude Code, SA-335 Copilot CLI): the session carries on in a terminal and comes back here from it.
        // It sends nothing, so what the box holds stays there. While the session is out, it brings that terminal forward.
        (chat && chat.terminal
          ? `${t.cli ? '' : '<div class="menu-sep"></div>'}<button role="menuitem" data-to-terminal title="${esc(
              chatStatus && chatStatus.terminalOut
                ? 'Bring forward the terminal this session is open in'
                : 'End the chat here and resume this session in a terminal. Back to chat here, on the notice, brings it back.',
            )}"><i class="codicon codicon-terminal"></i><span>${chatStatus && chatStatus.terminalOut ? 'Show terminal' : 'Continue in terminal'}</span></button>`
          : '');
    }

    function setMenu(open) {
      menu.hidden = !open;
      moreBtn.setAttribute('aria-expanded', String(open));
      if (open) {
        renderMenu();
        menu.querySelector('button:not([disabled])')?.focus();
      }
    }

    menu.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || b.disabled) return;
      if ('pickModel' in b.dataset) {
        send(true);
        return;
      }
      if ('toTerminal' in b.dataset) {
        setMenu(false);
        vscode.postMessage({ command: 'chatToTerminal' });
        return;
      }
      if (b.dataset.mode) chosenMode = b.dataset.mode;
      if (b.dataset.target) {
        target = b.dataset.target;
        if (!info().same) chosenMode = null;
      }
      renderMenu();
      describe();
      input.focus();
    });
    menu.addEventListener('keydown', (e) => {
      const items = Array.from(menu.querySelectorAll('button:not([disabled])'));
      const i = items.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenu(false);
        moreBtn.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
      }
    });
    moreBtn.addEventListener('click', () => setMenu(menu.hidden));
    document.addEventListener('click', (e) => {
      if (!menu.hidden && !e.target.closest('#composer-menu, #composer-more')) setMenu(false);
    });

    // ---------- the / menu (Chat here) ----------

    // A `/` at the start of the box opens a list of what can follow it: Chat here's own commands and the slash commands
    // and skills Claude Code last listed in this folder (slashCommands.ts); in a Copilot CLI tab, the folder's skills
    // that Copilot's model loads from a message (copilotSkills.ts, SA-339). A `/` at the start of a later word opens it
    // with the rows marked midMessage only (SA-188, SA-194): Claude Code runs a command only at the start of a message,
    // and a skill, or a command that is not built in, named later is one Claude loads itself
    // (docs/dev/claude-stream-json.md section 18). Typing filters it; the arrow keys move,
    // Enter or Tab puts the name in place of the word (nothing is sent), and Escape closes it. A name typed out in full
    // still goes with one Enter, as before the list. The box keeps the keyboard throughout, and the list is its listbox
    // (aria-activedescendant). The text handling is media/mentions.js.
    const slashBox = document.getElementById('slash-menu');
    const slashText = window.SessionsMentions;
    let slashCommands = (chat && chat.commands) || [];
    // The rows are another folder's list, since Claude Code has not listed this folder's yet (SA-187): the menu says
    // so, and opening it asks the extension for this folder's own, which comes as chatCommands.
    let slashProvisional = !!(chat && chat.commandsProvisional);
    // This folder's own list has been asked to be checked once from this page (SA-193): a skill added since it was
    // stored then shows before the first message. The extension checks a folder once per window at most.
    let slashChecked = false;
    // A Copilot CLI tab's skills are read only once `/` is typed (SA-339), so with no rows yet a `/` still asks, once.
    const slashAsk = !!(chat && chat.commandsAsk);
    let slashRows = [];
    let slashActive = 0;
    let slashQuery = null;
    /** Where the `/` Escape closed the list at: it stays closed while the cursor is still in that word. */
    let slashDismissed = -1;
    const SLASH_KIND = { chat: 'Chat here', skill: 'skill', command: 'command' };

    /**
     * The `/word` the cursor is at the end of (`{ start, query }`, the query lower case), when the box offers the menu
     * for it; else null. A `/` anywhere but the start of the box offers it only when there are rows marked midMessage.
     */
    function slashTyped() {
      if (!slashBox || !slashText || target !== 'here' || !slashCommands.length) return null;
      // The box holds just a message on its way (SA-409): the Enter that sent it must not open the menu again over it.
      if (input.selectionStart !== input.selectionEnd || unchanged()) return null;
      const m = slashText.slashAt(input.value, input.selectionStart);
      if (!m || (m.start > 0 && !slashCommands.some((c) => c.midMessage))) return null;
      return { start: m.start, query: m.query.toLowerCase() };
    }

    /** The command's aliases (other names Claude Code takes for it), lower case. */
    const slashAliases = (c) => (Array.isArray(c.aliases) ? c.aliases.map((a) => String(a).toLowerCase()) : []);

    /** The alias of `c` the word finds it by, when its name does not: typed out in full, else the first it starts. */
    function slashAliasHit(c, q) {
      if (!q || c.name.toLowerCase().startsWith(q)) return null;
      const all = slashAliases(c);
      const i = all.indexOf(q) >= 0 ? all.indexOf(q) : all.findIndex((a) => a.startsWith(q));
      return i >= 0 ? c.aliases[i] : null;
    }

    /** The word is the command's name or one of its aliases, typed out in full: Enter sends it as typed. */
    const slashTypedInFull = (c, q) => !!c && (c.name.toLowerCase() === q || slashAliases(c).includes(q));

    /**
     * The name typed out in full first, then an alias typed out in full, then names that start with the word, then
     * aliases that do, then names that contain it, each in the order given. The full name leads so that Enter sends it
     * even when a longer name with the same start is listed ahead of it (a project skill `context-loader` before the
     * built-in `context`).
     */
    function slashMatches(q, midMessage) {
      const exact = [];
      const exactAlias = [];
      const starts = [];
      const aliasStarts = [];
      const within = [];
      for (const c of slashCommands) {
        if (midMessage && !c.midMessage) continue;
        const n = c.name.toLowerCase();
        const aliases = slashAliases(c);
        if (n === q) exact.push(c);
        else if (q && aliases.includes(q)) exactAlias.push(c);
        else if (n.startsWith(q)) starts.push(c);
        else if (q && aliases.some((a) => a.startsWith(q))) aliasStarts.push(c);
        else if (n.includes(q)) within.push(c);
      }
      return [...exact, ...exactAlias, ...starts, ...aliasStarts, ...within];
    }

    function closeSlash() {
      if (!slashBox || slashBox.hidden) return;
      slashBox.hidden = true;
      slashBox.innerHTML = '';
      slashRows = [];
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }

    /**
     * A `/word` typed with no rows yet, in a tab whose rows come only when asked: ask, once for each `/` typed (SA-404:
     * a tab that stays open asks again, and the extension decides whether a read is due).
     */
    let slashEmptyAsked = false;
    function askSlashEmpty() {
      if (!slashAsk || slashCommands.length || !slashText || target !== 'here') return;
      const at = input.selectionStart === input.selectionEnd ? slashText.slashAt(input.value, input.selectionStart) : null;
      if (!at) {
        slashEmptyAsked = false;
        return;
      }
      if (slashEmptyAsked) return;
      vscode.postMessage({ command: 'slashCommands', provisional: false });
      slashEmptyAsked = true;
    }

    function renderSlash() {
      askSlashEmpty();
      const typed = slashTyped();
      if (!typed) slashDismissed = -1;
      if (!typed || typed.start === slashDismissed || document.activeElement !== input) {
        slashQuery = null;
        closeSlash();
        return;
      }
      const q = typed.query;
      if (q !== slashQuery) slashActive = 0;
      // Opened (not typed on): a provisional list asks for this folder's own, each time; this folder's stored list asks
      // once to be checked. The menu shows what it has meanwhile, and chatCommands updates it in place. The extension
      // runs one probe per folder at a time, and none once the tab's own chat has started.
      // A Copilot CLI tab asks on every open (SA-404): CopilotSkillCatalog reads when due, so a list that went stale or
      // a read that failed is tried again in a tab that stays open.
      if (slashQuery === null && (slashAsk || slashProvisional || !slashChecked)) {
        vscode.postMessage({ command: 'slashCommands', provisional: slashProvisional });
        slashChecked = true;
      }
      slashQuery = q;
      slashRows = slashMatches(q, typed.start > 0);
      if (!slashRows.length) {
        closeSlash();
        return;
      }
      slashActive = Math.min(slashActive, slashRows.length - 1);
      slashBox.innerHTML = slashRows
        .map((c, i) => {
          const kind = c.terminal ? 'terminal' : SLASH_KIND[c.kind] || '';
          // The row shows Claude Code's description when there is one (else Chat here's note), and the tooltip all of
          // it: the description in full, the note, and the other names.
          const text = c.description || c.note || '';
          const alias = slashAliasHit(c, q);
          const others = Array.isArray(c.aliases) && c.aliases.length ? `Also: ${c.aliases.map((a) => `/${a}`).join(', ')}` : '';
          const title = [c.description, c.note, others].filter(Boolean).join('\n');
          return (
            `<div role="option" id="slash-opt-${i}" class="slash-item${i === slashActive ? ' active' : ''}${c.terminal ? ' terminal' : ''}" aria-selected="${i === slashActive}" data-slash="${i}"${title ? ` title="${esc(title)}"` : ''}>` +
            `<span class="slash-name">/${esc(c.name)}</span>` +
            (alias ? `<span class="slash-alias">/${esc(alias)}</span>` : '') +
            (c.argumentHint ? `<span class="slash-hint">${esc(c.argumentHint)}</span>` : '') +
            (text ? `<span class="slash-note">${esc(text)}</span>` : '') +
            (kind ? `<span class="slash-kind">${esc(kind)}</span>` : '') +
            `</div>`
          );
        })
        .join('') +
        // After the rows, so a row's index is still its place among the box's children.
        (slashProvisional
          ? `<div class="slash-foot" role="presentation" title="These are Claude Code's commands and your skills as another folder listed them. This folder's own show once Claude Code has listed them.">Not yet confirmed for this folder</div>`
          : '');
      slashBox.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-activedescendant', `slash-opt-${slashActive}`);
      // The list's own scroll only: scrollIntoView would scroll the boxes around the webview too (docs/dev/e2e.md).
      const row = slashBox.children[slashActive];
      if (row) {
        if (row.offsetTop < slashBox.scrollTop) slashBox.scrollTop = row.offsetTop;
        else if (row.offsetTop + row.offsetHeight > slashBox.scrollTop + slashBox.clientHeight) slashBox.scrollTop = row.offsetTop + row.offsetHeight - slashBox.clientHeight;
      }
    }

    /** Puts `/name ` in place of the `/word` typed, ready for its arguments, the rest of the box kept; nothing is sent. */
    function pickSlash(i) {
      const c = slashRows[i];
      const typed = slashTyped();
      if (!c || !typed) return;
      const done = slashText.insertSlash(input.value, typed.start, input.selectionStart, c.name);
      input.value = done.text;
      input.focus();
      input.setSelectionRange(done.cursor, done.cursor);
      closeSlash();
      saveDraft();
      grow();
    }

    /** A key in the box while the list is open: true when the list took it. */
    function slashKey(e) {
      if (!slashBox || slashBox.hidden || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        slashActive = (slashActive + (e.key === 'ArrowDown' ? 1 : -1) + slashRows.length) % slashRows.length;
        renderSlash();
      } else if (e.key === 'Enter' && !e.shiftKey && slashTypedInFull(slashRows[slashActive], slashQuery)) {
        // The command (or one of its aliases) is typed out in full and picked: Enter sends it as typed, as it would
        // with no list.
        closeSlash();
        return false;
      } else if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
        pickSlash(slashActive);
      } else if (e.key === 'Escape') {
        slashDismissed = slashTyped()?.start ?? -1;
        closeSlash();
        e.stopPropagation();
      } else {
        return false;
      }
      e.preventDefault();
      return true;
    }

    if (slashBox) {
      // The box keeps the keyboard: a press on a row picks it without blurring the box first.
      slashBox.addEventListener('mousedown', (e) => e.preventDefault());
      slashBox.addEventListener('click', (e) => {
        const row = e.target.closest('[data-slash]');
        if (row) pickSlash(Number(row.dataset.slash));
      });
      input.setAttribute('aria-autocomplete', 'list');
      input.setAttribute('aria-controls', 'slash-menu');
      input.setAttribute('aria-expanded', 'false');
      input.addEventListener('focus', renderSlash);
      input.addEventListener('blur', closeSlash);
      // The cursor moved off the end of the `/word` (a click, Home): the list goes.
      input.addEventListener('keyup', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') renderSlash();
      });
      input.addEventListener('mouseup', renderSlash);
    }

    // ---------- the @ menu (Chat here, Claude Code and Copilot CLI) ----------

    // An `@` at the start of the box or after a space opens a list of the files and folders in the session's folder,
    // which Claude Code reads in when the message names one (SA-124), and Copilot CLI attaches as a reference its model
    // opens (SA-318; paths with a space are left out there, as Copilot CLI cannot take them). It works like the / menu: typing filters, the
    // arrows move, Enter or Tab puts `@path ` in the box (nothing is sent), Escape closes it. The extension lists the
    // folder when the page asks, at most once in MENTION_FRESH_MS, so typing never waits on the disk. The text handling
    // is media/mentions.js.
    const mentionBox = document.getElementById('mention-menu');
    const mentions = window.SessionsMentions;
    const MENTION_FRESH_MS = 30_000;
    /** The folder's list as the extension last sent it, with when it came; null until then. */
    let mentionList = null;
    let mentionAsked = 0;
    let mentionRows = [];
    let mentionActive = 0;
    let mentionQuery = null;
    /** Where the `@` Escape closed the list at: it stays closed while the cursor is still in that mention. */
    let mentionDismissed = -1;

    /** The mention the cursor is at the end of (`{ start, query }`), when the box offers the menu; else null. */
    function mentionTyped() {
      if (!mentionBox || !mentions || target !== 'here' || !(chat && chat.mentions)) return null;
      // As for the / menu: not over a message on its way.
      if (input.selectionStart !== input.selectionEnd || unchanged()) return null;
      return mentions.mentionAt(input.value, input.selectionStart);
    }

    /** Asks the extension for the folder's list, unless one came (or was asked for) in the last MENTION_FRESH_MS. */
    function askMentions() {
      const now = Date.now();
      if (now - mentionAsked < MENTION_FRESH_MS || (mentionList && now - mentionList.at < MENTION_FRESH_MS)) return;
      mentionAsked = now;
      vscode.postMessage({ command: 'mentionFiles' });
    }

    function closeMention() {
      if (!mentionBox || mentionBox.hidden) return;
      mentionBox.hidden = true;
      mentionBox.innerHTML = '';
      mentionRows = [];
      input.setAttribute('aria-expanded', 'false');
      input.setAttribute('aria-controls', 'slash-menu');
      input.removeAttribute('aria-activedescendant');
    }

    function renderMention() {
      const m = mentionTyped();
      if (!m) mentionDismissed = -1;
      if (!m || m.start === mentionDismissed || document.activeElement !== input) {
        mentionQuery = null;
        closeMention();
        return;
      }
      askMentions();
      if (m.query !== mentionQuery) mentionActive = 0;
      mentionQuery = m.query;
      const ranked = mentionList ? mentions.rankMentions(mentionList.entries, m.query) : { rows: [], more: 0 };
      mentionRows = ranked.rows;
      if (!mentionRows.length) {
        closeMention();
        return;
      }
      mentionActive = Math.min(mentionActive, mentionRows.length - 1);
      const more = ranked.more
        ? `${ranked.more} more: type more of the name or path.`
        : mentionList.truncated
          ? `Only the first ${mentionList.entries.length.toLocaleString()} files and folders are listed.`
          : '';
      mentionBox.innerHTML =
        mentionRows
          .map((p, i) => {
            const dir = p.endsWith('/');
            const bare = dir ? p.slice(0, -1) : p;
            const cut = bare.lastIndexOf('/');
            return (
              `<div role="option" id="mention-opt-${i}" class="slash-item${i === mentionActive ? ' active' : ''}" aria-selected="${i === mentionActive}" data-mention="${i}" data-path="${esc(p)}" title="${esc(p)}">` +
              `<i class="codicon codicon-${dir ? 'folder' : 'file'}"></i>` +
              `<span class="slash-name">${esc(bare.slice(cut + 1))}${dir ? '/' : ''}</span>` +
              (cut >= 0 ? `<span class="slash-note">${esc(bare.slice(0, cut + 1))}</span>` : '') +
              `</div>`
            );
          })
          .join('') + (more ? `<div class="mention-more">${esc(more)}</div>` : '');
      mentionBox.hidden = false;
      input.setAttribute('aria-controls', 'mention-menu');
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-activedescendant', `mention-opt-${mentionActive}`);
      // The list's own scroll only, as for the / menu.
      const row = mentionBox.children[mentionActive];
      if (row) {
        if (row.offsetTop < mentionBox.scrollTop) mentionBox.scrollTop = row.offsetTop;
        else if (row.offsetTop + row.offsetHeight > mentionBox.scrollTop + mentionBox.clientHeight) mentionBox.scrollTop = row.offsetTop + row.offsetHeight - mentionBox.clientHeight;
      }
    }

    /** Puts the picked path's mention and a space in place of what was typed after the `@`; nothing is sent. */
    function pickMention(i) {
      const p = mentionRows[i];
      const m = mentionTyped();
      if (!p || !m) return;
      const done = mentions.insertMention(input.value, m.start, input.selectionStart, p, chat.mentions);
      input.value = done.text;
      input.focus();
      input.setSelectionRange(done.cursor, done.cursor);
      closeMention();
      saveDraft();
      grow();
    }

    /** A key in the box while the list is open: true when the list took it. */
    function mentionKey(e) {
      if (!mentionBox || mentionBox.hidden || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        mentionActive = (mentionActive + (e.key === 'ArrowDown' ? 1 : -1) + mentionRows.length) % mentionRows.length;
        renderMention();
      } else if (e.key === 'Enter' && !e.shiftKey && mentions.typedInFull(mentionRows[mentionActive], mentionQuery)) {
        // The path is typed out in full (a message that ends with a mention): Enter sends, as it would with no list.
        closeMention();
        return false;
      } else if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        pickMention(mentionActive);
      } else if (e.key === 'Escape') {
        mentionDismissed = mentionTyped()?.start ?? -1;
        closeMention();
        e.stopPropagation();
      } else {
        return false;
      }
      e.preventDefault();
      return true;
    }

    if (mentionBox) {
      mentionBox.addEventListener('mousedown', (e) => e.preventDefault());
      mentionBox.addEventListener('click', (e) => {
        const row = e.target.closest('[data-mention]');
        if (row) pickMention(Number(row.dataset.mention));
      });
      input.addEventListener('focus', renderMention);
      input.addEventListener('blur', closeMention);
      input.addEventListener('keyup', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') renderMention();
      });
      input.addEventListener('mouseup', renderMention);
    }

    input.addEventListener('input', () => {
      unreadNote = '';
      grow();
      saveDraft();
      renderSlash();
      renderMention();
      renderContext();
    });
    input.addEventListener('keydown', (e) => {
      if (slashKey(e) || mentionKey(e)) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send(false);
      }
    });
    sendBtn.addEventListener('click', () => send(false));

    window.addEventListener('message', (e) => {
      if (e.data?.type === 'update' && e.data.composer) {
        // The session ran on: its context and cache, and with them the default route, may have changed.
        Object.assign(cfg, e.data.composer);
        describe();
        if (!menu.hidden) renderMenu();
      } else if (e.data?.type === 'keepWarm') {
        // Keep-warm started, stopped or refreshed the cache: the cache's expiry, and with it the default route, may
        // have moved. The keep-warm listener above has already taken the new view.
        describe();
        if (!menu.hidden) renderMenu();
      } else if (e.data?.type === 'sent') {
        // What was sent leaves the box. Anything typed or added while it waited to be taken stays (SA-265). Text the
        // page put in meanwhile is all that is left once the sent text has been lifted out (SA-275).
        const took = pending;
        if (took) {
          if (holdsPending()) input.value = '';
          images = newImages();
          // A chip dismissed for that message shows again for the next one; one dismissed since stays so.
          if (!took.contextOut && dismissedCtx === took.dismissed) dismissedCtx = 0;
        } else if (early) {
          // Sent from the page this one took the place of: the draft brought the text along.
          const box = input.value;
          if (box.trim() === early) input.value = '';
          else if (box.startsWith(`${early}\n\n`)) input.value = box.slice(early.length + 2);
          else if (box.endsWith(`\n\n${early}`)) input.value = box.slice(0, -early.length - 2);
        }
        early = null;
        sending = false;
        pending = null;
        sendNext();
        // The box changed with no input event: the / and @ menus follow what it holds now, closed once it is empty
        // (SA-409).
        waitingChanged();
      } else if (e.data?.type === 'sendFailed') {
        // Cancelled or refused: the text stays, ready to send again. The messages queued behind it are not sent: they
        // come back to the box after it, before what was typed since, and the note says why.
        const took = pending;
        const behind = waiting.length;
        const text = allText();
        if (text !== input.value) input.value = text;
        images = [...(took && took.imagesOut ? took.images : []).filter((im) => !images.includes(im)), ...waiting.flatMap((m) => m.images), ...images];
        readsToBox(waiting);
        keepDismissed([...(took ? [took] : []), ...waiting]);
        sending = false;
        pending = null;
        early = null;
        waiting = [];
        const told = held;
        held = false;
        const said = noteBox.textContent;
        waitingChanged();
        if (behind) note('Not sent, as the message before it was not taken. It is all back in the box.');
        else if (!told && !(took && took.queued)) note(said);
        input.focus();
      } else if (e.data?.type === 'editorContext') {
        // The last editor's file and lines changed, or the setting was turned off (no id): the chip follows.
        editorCtx = e.data.id ? { id: e.data.id, label: String(e.data.label || ''), title: String(e.data.title || '') } : null;
        renderContext();
      } else if (e.data?.type === 'chatLive') {
        renderLive(e.data.html);
        if (typeof e.data.todos === 'string') renderTodos(e.data.todos);
      } else if (e.data?.type === 'chatState') {
        const wasRewinding = !!(chatStatus && chatStatus.rewinding);
        chatStatus = e.data;
        if (pendingMode && e.data.modeSeq >= pendingMode.seq) pendingMode = null;
        renderChat();
        if (wasRewinding !== !!e.data.rewinding) grow();
      } else if (e.data?.type === 'chatCommands' && Array.isArray(e.data.commands)) {
        // Claude Code listed its commands anew (a turn's init): the open list follows.
        slashCommands = e.data.commands;
        slashProvisional = !!e.data.provisional;
        renderSlash();
      } else if (e.data?.type === 'mentionFiles' && Array.isArray(e.data.entries)) {
        // The folder's list for the @ menu, asked for when an `@` was typed: an open (or waiting) list follows it.
        // `chat.mentions` names the tab's tool ('claude' or 'copilot'): Copilot CLI's tab leaves out paths it cannot take.
        const entries = e.data.entries.filter((p) => typeof p === 'string');
        mentionList = { entries: mentions ? mentions.mentionable(entries, chat && chat.mentions) : entries, truncated: !!e.data.truncated, at: Date.now() };
        renderMention();
      } else if (e.data?.type === 'chatRestore' && (e.data.text || e.data.images)) {
        // Messages that never reached Claude (Stop, or Claude Code would not start) come back to the box, with their
        // images. A refused `/rc` (ifEmpty) comes back only if nothing has been typed since; the chat says why.
        if (e.data.ifEmpty && input.value.trim()) return;
        if (e.data.here && target !== 'here' && cfg.targets.some((x) => x.id === 'here')) {
          // A rewound prompt (SA-324) is sent again in Chat here, where it was cut.
          target = 'here';
          chosenMode = null;
          describe();
          if (!menu.hidden) renderMenu();
        }
        if (e.data.text) {
          // A send still waiting to be taken leaves the box first (SA-275). The restored messages are older, so should
          // it fail, it comes back after them.
          liftPending('end');
          input.value = input.value.trim() ? `${e.data.text}\n\n${input.value}` : e.data.text;
        }
        // The send still waiting to be taken can be what comes back (Stop): its `sent` then leaves the chip off.
        if (pending && (e.data.text || '').includes(pending.text)) {
          keepDismissed([pending]);
          pending.contextOut = true;
          renderContext();
        }
        saveDraft();
        if (Array.isArray(e.data.images) && e.data.images.length) {
          const back = e.data.images.map((im) => ({ mediaType: im.mediaType, data: im.data, size: (im.data.length / 4) * 3 - (im.data.match(/=*$/)[0].length) }));
          images = [...back, ...images];
          renderImages();
        }
        grow();
        // Edit on a queued message: the box is where it is edited now.
        if (e.data.focus) input.focus();
      } else if (e.data?.type === 'pastePlainText' && typeof e.data.text === 'string') {
        // Paste as Plain Text from the box's right-click menu (SA-226): the clipboard's text at the cursor, replacing a
        // selection, tabs and line breaks as they are, never an image.
        pastePlain(e.data.text);
      } else if (e.data?.type === 'backHere') {
        // The session came back from the terminal Continue in terminal opened (SA-218): Chat here, ready to type in.
        if (cfg.targets.some((x) => x.id === 'here')) {
          target = 'here';
          chosenMode = null;
          describe();
          if (!menu.hidden) renderMenu();
        }
        const toBox = () => input.focus();
        toBox();
        // The tab is brought forward as this comes, and the workbench can hand the page the keyboard a moment later,
        // to whatever had it before: the box takes it then.
        window.addEventListener('focus', toBox, { once: true });
        setTimeout(() => window.removeEventListener('focus', toBox), 2000);
      } else if (e.data?.type === 'promoted') {
        // Chatting keeps this tab, so it is no longer the shared preview tab.
        document.querySelector('[data-cmd="keepOpen"]')?.remove();
      }
    });

    // Quote in reply (see "quote in reply" below): the passage goes in at the cursor, as Markdown quote lines, unsent.
    if (chat) {
      // The box keeps its cursor once the mouse goes down in the conversation to select, so the quote goes there.
      composer.quote = (passage) => {
        const quoted = passage.replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '').split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');
        // A send still waiting to be taken leaves the box first (SA-275). Should it fail, it comes back on the side of
        // the quote the cursor was on: after it only when the cursor was at its very start.
        liftPending(input.selectionStart === 0 && input.selectionEnd === 0 ? 'end' : 'start');
        const at = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? at;
        const before = input.value.slice(0, at);
        const after = input.value.slice(end);
        const lead = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
        const text = `${lead}${quoted}\n\n`;
        input.value = before + text + after.replace(/^\n+/, '');
        const pos = before.length + text.length;
        input.focus();
        input.setSelectionRange(pos, pos);
        saveDraft();
        grow();
      };
    }

    // The window lost the focus (alt-tab) with the keyboard in the box: when it comes back and the keyboard has landed
    // on the page's body rather than back in the box, the box takes it, with the selection it had (SA-416). Not when the
    // keyboard was elsewhere in the page (find box, a menu, a selected passage), nor when the return came with a click
    // in the page, which puts the keyboard where the user chose. The record is for one return only. A click is noted
    // from the moment the window is left, since one that brings the window back can come before or after its focus.
    {
      let away = null;
      let pressed = false;
      window.addEventListener('blur', () => {
        away = document.activeElement === input ? { start: input.selectionStart, end: input.selectionEnd } : null;
        pressed = false;
      });
      document.addEventListener('pointerdown', () => (pressed = true), true);
      window.addEventListener('focus', () => {
        const kept = away;
        away = null;
        if (!kept) return;
        setTimeout(() => {
          const a = document.activeElement;
          if (pressed || (a && a !== document.body) || input.disabled) return;
          input.focus({ preventScroll: true });
          if (kept.start != null) input.setSelectionRange(kept.start, kept.end);
        }, 0);
      });
    }

    // The cache can lapse while the tab is open, which changes the default.
    setInterval(describe, 30_000);
    // A new session's tab that has just taken its session: what was typed in its box moves to the session's key.
    const from = document.body.dataset.adoptedFrom;
    if (from && from !== key) {
      if (drafts[from] && !drafts[key]) drafts[key] = drafts[from];
      delete drafts[from];
      saved.drafts = drafts;
      if (saved.onItsWay && saved.onItsWay.key === from) saved.onItsWay.key = key;
      vscode.setState({ ...saved });
    }
    input.value = drafts[key] || '';
    if (saved.onItsWay && saved.onItsWay.key === key && input.value.includes(saved.onItsWay.text)) early = saved.onItsWay.text;
    document.body.classList.add('has-composer');
    describe();
    grow();
    // The jump-to-latest button sits just above the box, whatever its height.
    new ResizeObserver(() => document.body.style.setProperty('--composer-h', `${composer.offsetHeight}px`)).observe(composer);
  }

  // ---------- a subagent run's message box (SA-279) ----------

  // A running background subagent can be sent a message: the main session's chat passes it on. The box is disabled,
  // with the reason in place of the help, whenever that can't happen; the extension says when that changes.
  const runBox = document.getElementById('run-message');
  if (runBox) {
    const input = document.getElementById('run-message-input');
    const sendBtn = document.getElementById('run-message-send');
    const help = document.getElementById('run-message-help');
    const reason = document.getElementById('run-message-reason');
    const status = document.getElementById('run-message-status');
    let blocked = runBox.dataset.blocked || '';
    /** A message is on its way to the extension; the box keeps it until the extension says it went. */
    let sending = false;
    /** The status says a message was given back unsent; a change of state leaves that note alone. */
    let unsent = false;
    const grow = () => {
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
    };
    const show = () => {
      input.disabled = !!blocked;
      // What is being sent stays on show, unchanged, until the extension says whether it went.
      input.readOnly = sending;
      sendBtn.disabled = !!blocked || sending || !input.value.trim();
      reason.hidden = !blocked;
      reason.querySelector('span').textContent = blocked;
      help.hidden = !!blocked;
      runBox.dataset.blocked = blocked;
    };
    const send = () => {
      const text = input.value;
      if (blocked || sending || !text.trim()) return;
      sending = true;
      unsent = false;
      status.textContent = '';
      // Not kept as the draft any more: a page rebuilt before the extension answers starts with an empty box, and gets
      // the text back only if the send is refused (runMessageState) or given back (runMessageUnsent). Kept, it would
      // come back in the box with no word of having gone, to be sent twice.
      keep();
      show();
      vscode.postMessage({ command: 'runMessage', text });
    };
    // What is typed in the box, and a "Not sent" note, outlive the page, which is rebuilt as the run's log grows. `seen`:
    // the messages given back that the page has taken, by number, so one drawn into the page again is not taken twice.
    const kept = saved.runBox || { draft: '', note: '', seen: [] };
    const keep = () => {
      kept.draft = sending ? '' : input.value;
      kept.note = unsent ? status.textContent : '';
      saved.runBox = kept;
      vscode.setState({ ...saved });
    };
    /** `text` back in the box, after anything typed since. */
    const putBack = (text) => {
      if (typeof text === 'string' && text.trim()) input.value = input.value.trim() ? `${input.value}\n\n${text}` : text;
    };
    /** A message the main session took back before passing it on (its Stop, say). */
    const takeBack = (u) => {
      if (typeof u?.seq !== 'number') return;
      if (!kept.seen.includes(u.seq)) {
        // The text comes back after anything typed since, and the note says why. It stays until the next send,
        // whatever the box's state does.
        putBack(u.text);
        status.textContent = typeof u.note === 'string' ? u.note : 'Not sent.';
        unsent = true;
        kept.seen = [...kept.seen, u.seq].slice(-20);
        keep();
        grow();
        show();
      }
      vscode.postMessage({ command: 'runUnsentTaken', seq: u.seq });
    };
    sendBtn.addEventListener('click', send);
    // The run's Stop (SA-280): off, with the reason as its tooltip, when it cannot stop; the extension asks first.
    const stopBtn = document.getElementById('run-stop');
    const showStop = (blockedWhy, stopping) => {
      if (!stopBtn) return;
      const off = !!blockedWhy || !!stopping;
      stopBtn.setAttribute('aria-disabled', String(off));
      stopBtn.dataset.blocked = blockedWhy || '';
      stopBtn.classList.toggle('stopping', !!stopping);
      stopBtn.title = stopping ? 'Stopping this subagent…' : blockedWhy || 'Stop this subagent and let the main session carry on. Asks first.';
      const icon = stopBtn.querySelector('.codicon');
      icon.className = `codicon codicon-${stopping ? 'loading codicon-modifier-spin' : 'debug-stop'}`;
      stopBtn.querySelector('span').textContent = stopping ? 'Stopping…' : 'Stop subagent';
    };
    stopBtn?.addEventListener('click', () => {
      if (stopBtn.getAttribute('aria-disabled') === 'true') return;
      vscode.postMessage({ command: 'stopSubagent', arg: stopBtn.dataset.agent });
    });
    window.addEventListener('message', (e) => {
      if (e.data?.type === 'runStopState') showStop(typeof e.data.blocked === 'string' ? e.data.blocked : '', e.data.stopping === true);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send();
      }
    });
    input.addEventListener('input', () => {
      grow();
      show();
      keep();
    });
    window.addEventListener('message', (e) => {
      const msg = e.data;
      if (msg?.type === 'runMessageSent') {
        // Only this page's own send leaves the box; a page rebuilt since then has nothing of it there, and what has
        // been typed in it meanwhile stays.
        if (sending) input.value = '';
        sending = false;
        grow();
        status.textContent = 'Sent to the main session, which passes it on. The reply shows here once the subagent has read it.';
        unsent = false;
        keep();
        show();
      } else if (msg?.type === 'runMessageUnsent') {
        takeBack(msg);
      } else if (msg?.type === 'runMessageState') {
        // A refused send keeps its text in the box, with the reason why it did not go. A page rebuilt since the send
        // gets it back from the extension.
        if (msg.refused && !sending) putBack(msg.text);
        sending = false;
        blocked = typeof msg.blocked === 'string' ? msg.blocked : '';
        if (msg.refused) status.textContent = 'Not sent.';
        else if (blocked && !unsent) status.textContent = '';
        keep();
        grow();
        show();
      }
    });
    document.body.classList.add('has-composer');
    input.value = kept.draft || '';
    if (kept.note) {
      status.textContent = kept.note;
      unsent = true;
    }
    // Given back while the page was being rebuilt: the extension drew them in, and keeps them until the page has them.
    let pending = [];
    try {
      pending = JSON.parse(runBox.dataset.unsent || '[]');
    } catch {
      pending = [];
    }
    if (Array.isArray(pending)) pending.forEach(takeBack);
    show();
    grow();
    new ResizeObserver(() => document.body.style.setProperty('--composer-h', `${runBox.offsetHeight}px`)).observe(runBox);
  }

  // ---------- quote in reply ----------

  // Text selected in the conversation (or in the reply streaming in) offers Quote in reply, just under the selection.
  // Only where Chat here has a message box to put it in (composer.quote is set above); the page offers none otherwise.
  if (composer && composer.quote) {
    const quoteBtn = document.createElement('button');
    quoteBtn.className = 'btn quote-reply';
    quoteBtn.id = 'quote-reply';
    quoteBtn.type = 'button';
    quoteBtn.hidden = true;
    quoteBtn.title = 'Put the selected text in the message box as a quote, at the cursor. Nothing is sent.';
    quoteBtn.innerHTML = '<i class="codicon codicon-quote"></i><span>Quote in reply</span>';
    document.body.appendChild(quoteBtn);

    /** The selected text when all of it is in the conversation or the live reply; '' otherwise. */
    const quotable = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
      const inside = (n) => {
        const el = n && (n.nodeType === 1 ? n : n.parentElement);
        return !!el && !!el.closest('.conversation, #chat-live');
      };
      return inside(sel.anchorNode) && inside(sel.focusNode) ? sel.toString().trim() : '';
    };
    const place = () => {
      const text = quotable();
      quoteBtn.hidden = !text;
      if (!text) return;
      const rects = window.getSelection().getRangeAt(0).getClientRects();
      const r = rects[rects.length - 1] || window.getSelection().getRangeAt(0).getBoundingClientRect();
      // Rects are in the window's pixels and the button's left and top in the zoomed page's, which differ by the zoom.
      const z = zoomFactor();
      const w = quoteBtn.offsetWidth * z;
      const h = quoteBtn.offsetHeight * z;
      const below = r.bottom + 6 + h <= (composer.getBoundingClientRect().top || window.innerHeight);
      const top = below ? r.bottom + 6 : Math.max(0, r.top - 6 - h);
      const left = Math.min(Math.max(4, r.right - w), window.innerWidth - w - 4);
      quoteBtn.style.left = `${left / z}px`;
      quoteBtn.style.top = `${top / z}px`;
    };
    let pending = false;
    const later = () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        place();
      });
    };
    document.addEventListener('selectionchange', later);
    scroller.addEventListener('scroll', later, { passive: true });
    window.addEventListener('resize', later);
    // Pressed without taking the selection away; the click then quotes what is still selected.
    quoteBtn.addEventListener('mousedown', (e) => e.preventDefault());
    quoteBtn.addEventListener('click', () => {
      const text = quotable();
      if (!text) return;
      composer.quote(text);
      window.getSelection().removeAllRanges();
      quoteBtn.hidden = true;
    });
  }

  // ---------- session details side panel ----------

  /**
   * From this width the panel sits beside the conversation, which moves over to make room (body.side-docked in
   * transcript.css). Below it, the panel covers the conversation, so it starts closed and only opens on request;
   * opening or closing it there isn't remembered for wider tabs. The width is in the page's zoomed pixels, so a
   * zoomed-in page needs a wider tab before the panel docks and the conversation keeps room for a line of prose.
   */
  const SIDE_DOCK_WIDTH = 900;
  const docked = () => window.innerWidth / zoomFactor() >= SIDE_DOCK_WIDTH;
  // ---------- Session details' width ----------

  // The docked panel's left edge drags wider or narrower, and the arrow keys move it once the handle is focused. The
  // width chosen is the transcriptDetailsWidth setting, the same in every tab: the extension sends it here and writes
  // what a drag chose. The panel is drawn at it as far as the tab has room: a narrower tab draws it narrower and a wider
  // one gives the chosen width back, while docking still starts at SIDE_DOCK_WIDTH. Undocked, it covers the
  // conversation at the default width. Widths are in the page's zoomed pixels, as SIDE_DOCK_WIDTH is.

  const SIDE_MIN = 300;
  /** The room the conversation keeps beside the docked panel: what SIDE_DOCK_WIDTH leaves it beside the default width. */
  const SIDE_LEAVES = SIDE_DOCK_WIDTH - SIDE_MIN;
  /** How long after the last arrow key the width is written to the setting, as for a zoom: one write per run of keys. */
  const SIDE_WRITE_DELAY = 400;
  /** The width chosen, which the tab may have no room for. */
  let sideChosen = Number(document.body.dataset.sideWidth) || SIDE_MIN;
  const sash = document.getElementById('side-sash');

  /**
   * The widest the docked panel is drawn in this tab: the conversation keeps its room, and the panel never takes more
   * than half the tab (user, SA-292).
   */
  function sideWidthMax() {
    const page = window.innerWidth / zoomFactor();
    return Math.max(SIDE_MIN, Math.floor(Math.min(page - SIDE_LEAVES, page / 2)));
  }
  const clampSide = (w) => Math.round(Math.min(sideWidthMax(), Math.max(SIDE_MIN, w)));

  /** Draws the panel at the chosen width, or as much of it as the tab has room for; returns the width drawn. */
  function applySideWidth() {
    const w = docked() ? clampSide(sideChosen) : SIDE_MIN;
    document.body.style.setProperty('--side', `${w}px`);
    if (sash) {
      sash.setAttribute('aria-valuenow', String(w));
      sash.setAttribute('aria-valuemax', String(sideWidthMax()));
    }
    return w;
  }

  let sideWriteTimer;
  function saveSideWidth() {
    clearTimeout(sideWriteTimer);
    sideWriteTimer = undefined;
    vscode.postMessage({ command: 'sideWidth', value: Math.round(sideChosen) });
  }

  let sideDrag = null;

  function wireSash() {
    if (!sash) return;
    let frame = 0;
    let lastX = 0;
    /** Follows the pointer: the edge moves with it, in the page's pixels, from where it was grabbed. */
    const follow = () => {
      frame = 0;
      if (!sideDrag || lastX === sideDrag.x) return;
      sideDrag.moved = true;
      sideChosen = clampSide(sideDrag.width + (sideDrag.x - lastX) / zoomFactor());
      applySideWidth();
    };
    sash.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      sash.setPointerCapture(e.pointerId);
      sideDrag = { x: e.clientX, width: applySideWidth(), moved: false };
      lastX = e.clientX;
      document.body.classList.add('side-resizing');
    });
    // One width a frame however fast the pointer moves, so the conversation re-flows at most once a frame.
    sash.addEventListener('pointermove', (e) => {
      if (!sideDrag) return;
      lastX = e.clientX;
      if (!frame) frame = requestAnimationFrame(follow);
    });
    const endDrag = (e) => {
      if (!sideDrag) return;
      if (frame) cancelAnimationFrame(frame);
      if (e.type === 'pointerup') lastX = e.clientX;
      follow();
      const moved = sideDrag.moved;
      sideDrag = null;
      document.body.classList.remove('side-resizing');
      // A click that didn't move it (the first of a double-click, say) leaves the setting alone.
      if (moved) saveSideWidth();
    };
    sash.addEventListener('pointerup', endDrag);
    sash.addEventListener('pointercancel', endDrag);
    sash.addEventListener('lostpointercapture', endDrag);
    sash.addEventListener('dblclick', () => {
      sideChosen = SIDE_MIN;
      applySideWidth();
      saveSideWidth();
    });
    // The window splitter's keys: Left widens the panel and Right narrows it, by 10 (50 with Shift); Home is the
    // narrowest, End the widest the tab has room for, and Enter goes back to the default.
    sash.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const drawn = applySideWidth();
      const step = e.shiftKey ? 50 : 10;
      const to = { ArrowLeft: drawn + step, ArrowRight: drawn - step, Home: SIDE_MIN, End: sideWidthMax(), Enter: SIDE_MIN }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      sideChosen = clampSide(to);
      applySideWidth();
      clearTimeout(sideWriteTimer);
      sideWriteTimer = setTimeout(saveSideWidth, SIDE_WRITE_DELAY);
    });
  }

  // The setting, changed in another tab, by hand, or by this tab's own write coming back. A drag or a run of keys
  // under way here wins: theirs is the newer width, and its write follows.
  window.addEventListener('message', (e) => {
    if (e.data?.type !== 'sideWidth' || sideDrag || sideWriteTimer) return;
    const w = Number(e.data.value);
    if (!Number.isFinite(w)) return;
    sideChosen = w;
    applySideWidth();
  });

  /** Called after the page's zoom changed, as after a resize; set below when the page has a side panel. */
  let relayoutSide = () => {};
  const side = document.getElementById('side');
  const sideToggle = document.getElementById('side-toggle');
  function setSide(open, remember) {
    document.body.classList.toggle('side-open', open);
    sideToggle?.setAttribute('aria-expanded', String(open));
    sideToggle?.classList.toggle('active', open);
    if (remember && docked()) {
      saved.sideOpen = open;
      vscode.setState({ ...saved });
    }
  }
  if (side && sideToggle) {
    document.body.classList.toggle('side-docked', docked());
    applySideWidth();
    setSide(docked() && saved.sideOpen !== false);
    sideToggle.addEventListener('click', () => setSide(!document.body.classList.contains('side-open'), true));
    document.getElementById('side-close').addEventListener('click', () => setSide(false, true));
    // A tab that narrows (an editor split, a smaller window, zooming in) closes the panel rather than letting it cover
    // the conversation; widening again brings back what was chosen while it was docked.
    let wasDocked = docked();
    relayoutSide = () => {
      const now = docked();
      document.body.classList.toggle('side-docked', now);
      applySideWidth();
      if (now !== wasDocked) setSide(now && saved.sideOpen !== false);
      wasDocked = now;
    };
    window.addEventListener('resize', relayoutSide);
    wireSections();
    wireSash();
  }

  /** Which sections are expanded survives reloads of the tab, and live updates that redraw them. */
  function wireSections() {
    const sections = saved.sections || {};
    side?.querySelectorAll('details[data-section]').forEach((d) => {
      if (d.dataset.section in sections) d.open = sections[d.dataset.section];
      // A section held through a redraw (holdSection) is wired already.
      if (d.dataset.wired) return;
      d.dataset.wired = '1';
      d.addEventListener('toggle', () => {
        saved.sections = { ...(saved.sections || {}), [d.dataset.section]: d.open };
        vscode.setState({ ...saved });
      });
    });
  }

  // The hero and the sticky top bar each have a tool-call switch; they stay in step.
  const toggles = Array.from(document.querySelectorAll('[data-tools-toggle]'));
  const applyTools = (show) => {
    toggles.forEach((t) => (t.checked = show));
    document.body.classList.toggle('hide-tools', toggles.length > 0 && !show);
  };
  toggles.forEach((t) =>
    t.addEventListener('change', () => {
      saved.showTools = t.checked;
      vscode.setState({ ...saved });
      applyTools(t.checked);
    }),
  );
  applyTools(saved.showTools !== false);

  // Compact top bar gets a shadow once the hero scrolls away; the jump button shows when far from the bottom.
  // While messages arrive below the part being read, the button also says so, until the reader reaches the bottom.
  const jump = document.getElementById('jump');
  const tabSize = () => `${window.innerWidth}x${window.innerHeight}`;
  let sizeSeen = tabSize();
  const measure = () => ({ top: pageTop(), gap: fromBottom(), height: pageHeight() });
  let seen = measure();

  /** The part of the page nothing covers: below the top bar and its stats line (or the pinned header), above the message box. */
  function clearView() {
    const strip = document.querySelector('.topbar-stats')?.getBoundingClientRect().bottom ?? 0;
    const box = document.querySelector('.composer')?.getBoundingClientRect().top ?? window.innerHeight;
    return { top: Math.max(readingTop(), strip) + 4, bottom: box - 4 };
  }
  /** The control in the chat's pending part (a waiting card's, say) that has the keyboard. */
  const liveFocus = () => {
    const el = document.activeElement;
    return el?.closest('#chat-live') ? el : null;
  };
  /** That control when the reader could see it, as last noted: its middle was covered by nothing. */
  let focusSeen = null;
  const noteFocus = () => {
    if (tabSize() !== sizeSeen) return;
    focusSeen = liveFocus();
    if (!focusSeen) return;
    const r = focusSeen.getBoundingClientRect();
    const view = clearView();
    const middle = (r.top + r.bottom) / 2;
    if (middle < view.top || middle > view.bottom) focusSeen = null;
  };
  document.addEventListener('focusin', noteFocus);

  /**
   * Notes whether the page is at its end, for when the tab changes size: by then it can't be measured. VS Code's window
   * sizes this page's frame, so the page is drawn at a new size, and its observers called, a moment before its resize
   * event. Until that event the note stays as it was.
   *
   * A change of the tab's size alone never turns the note on: a taller tab leaves a reader who had scrolled up near the
   * end too, the browser scrolling the page back when it has nothing left below. The resize listener takes that place as
   * seen, so the note changes only once the page scrolls, or its content grows or shrinks, from there.
   */
  const noteEnd = () => {
    if (tabSize() !== sizeSeen) return;
    const now = measure();
    if (heldShort) {
      // The reader's own scroll ends a hold, and so does the conversation or the pending part growing or shrinking. The
      // message box or the header doesn't.
      const place = holdPlace();
      if (!heldThere(place) || Math.abs(place.height - heldShort.height) >= 1) heldShort = null;
      else if (carriedByHeader(place)) heldShort = place;
    }
    if (heldShort) {
      // Still where it was held: at its end, as far as the reader is concerned.
    } else if (now.top !== seen.top || now.height !== seen.height) {
      atEnd = now.gap <= AT_BOTTOM;
    }
    seen = now;
    noteFocus();
  };
  let barWidth = -1;
  const onScroll = () => {
    document.body.classList.toggle('scrolled', pageTop() > 8);
    const gap = fromBottom();
    noteEnd();
    if (gap <= AT_BOTTOM) setNewBelow(false);
    jump.classList.toggle('visible', gap > 600 || jump.classList.contains('has-new'));
    // The buttons and the find bar float clear of <body>'s scrollbar, which shows only while the conversation is
    // longer than the tab (transcript.css, --page-bar).
    const w = scroller.offsetWidth - scroller.clientWidth;
    if (w !== barWidth) {
      barWidth = w;
      scroller.style.setProperty('--page-bar', `${w}px`);
    }
  };
  function setNewBelow(on) {
    jump.classList.toggle('has-new', on);
    jump.title = on ? 'New messages below' : 'Jump to latest';
  }
  scroller.addEventListener('scroll', onScroll, { passive: true });
  // A tab made shorter (the window, or VS Code's bottom panel opening under it) keeps its scrollTop, and one made narrower
  // wraps into a longer page, so a page at its end would be left short of it and stop following new messages. It goes
  // back to its end; a reader who has scrolled up is not moved. The size is compared because the page also sends itself
  // a resize event when the header is pinned.
  window.addEventListener('resize', () => {
    if (tabSize() !== sizeSeen) {
      if (atEnd) {
        const keep = !!focusSeen && focusSeen === liveFocus();
        scrollPageTo(pageHeight());
        if (keep) bringFocusBack();
      }
      sizeSeen = tabSize();
      seen = measure();
    }
    onScroll();
  });
  /**
   * The end of a much shorter tab can leave the card's control that has the keyboard above the view, where Enter would
   * press it unseen. One the reader could see is brought back, and the page still follows new messages from there.
   * One that isn't shown is left alone: it measures 0, which would read as above the view.
   */
  function bringFocusBack() {
    const el = liveFocus();
    const by = el?.getClientRects().length ? el.getBoundingClientRect().top - clearView().top : 0;
    if (by >= 0) return;
    scrollPageBy(by);
    heldShort = holdPlace();
  }
  // Content that grows or shrinks (a tool's output opened, an image drawn) moves the end without a scroll.
  const drawn = new ResizeObserver(noteEnd);
  for (const part of scroller.children) drawn.observe(part);
  jump.addEventListener('click', () => scrollPageTo(pageHeight(), 'smooth'));

  // A small box that floats over the conversation (the jump button, the find bar) passes the mouse wheel on to it, as
  // it did when the window scrolled. A fixed element's wheel goes to the window, not to <body>, and the window no
  // longer scrolls. Session details keeps its wheel to itself, like VS Code's own side panels (user, SA-291).
  function passWheelOn(el) {
    el.addEventListener(
      'wheel',
      (e) => {
        // Ctrl+wheel zooms (below); a sideways wheel has nothing to scroll here.
        if (e.ctrlKey || e.metaKey || !e.deltaY) return;
        e.preventDefault();
        scrollPageBy(e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * pageView() : e.deltaY);
      },
      { passive: false },
    );
  }
  passWheelOn(jump);

  // Page Up and Down, Home and End, Space and the arrow keys scroll the conversation with nothing focused, as they did
  // when the window scrolled. The browser starts a key's scroll from the focused element, or from where the reader last
  // clicked; on a page nobody has clicked yet it would scroll the window, which no longer moves. A focused button or
  // link, the message box, and a click into a box that scrolls itself (Session details, a tool's output) keep the
  // browser's own handling, so the keyboard stays where it is.
  let pressedIn = null;
  document.addEventListener('pointerdown', (e) => (pressedIn = e.target instanceof Element ? e.target : null), true);
  const scrollsItself = (el) => {
    for (let box = el; box && box !== scroller; box = box.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight) return true;
    }
    return false;
  };
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.target !== document.body && e.target !== document.documentElement) return;
    if (pressedIn?.isConnected && scrollsItself(pressedIn)) return;
    // With Shift, the keys scroll as they do without it, unless there is a selection for them to extend.
    if (e.shiftKey && e.key !== ' ' && document.getSelection()?.isCollapsed === false) return;
    const view = pageView();
    const page = Math.max(view * 0.875, view - 40);
    const by = {
      PageDown: page,
      PageUp: -page,
      ' ': e.shiftKey ? -page : page,
      ArrowDown: 40,
      ArrowUp: -40,
    }[e.key];
    if (by !== undefined) scrollPageBy(by, 'smooth');
    else if (e.key === 'Home') scrollPageTo(0, 'smooth');
    else if (e.key === 'End') scrollPageTo(pageHeight(), 'smooth');
    else return;
    e.preventDefault();
  });

  // ---------- zoom ----------

  // Ctrl+wheel (Cmd+wheel on macOS; a trackpad pinch arrives as a ctrl+wheel too) zooms this tab's content, not VS
  // Code's. The extension owns the level: it sends it to every transcript tab and keeps it in the transcriptZoom
  // setting. The level is CSS zoom on <body>, set first thing by a script in the page, so the parts drawn at fixed
  // pixel sizes (code, cards, pills, the message box) grow with the text. <body> is also what scrolls, so its scrollTop
  // is in the zoomed page's pixels; pageTop and the rest above turn it into the window's.

  /** How far the wheel has to turn for one step: a mouse notch is about 100, a pinch sends many small deltas. */
  const WHEEL_STEP = 40;
  let wheelTurn = 0;
  let wheelIdle;
  window.addEventListener(
    'wheel',
    (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 100 : e.deltaY;
      // A turn the other way starts over, so a step never needs undoing first.
      if (Math.sign(dy) !== Math.sign(wheelTurn)) wheelTurn = 0;
      wheelTurn += dy;
      clearTimeout(wheelIdle);
      wheelIdle = setTimeout(() => (wheelTurn = 0), 300);
      if (Math.abs(wheelTurn) >= WHEEL_STEP) {
        vscode.postMessage({ command: 'zoom', step: wheelTurn < 0 ? 1 : -1 });
        wheelTurn = 0;
      }
    },
    { passive: false },
  );

  // Ctrl+0 resets the zoom through a keybinding that only applies while a transcript has the keyboard; without it,
  // the key would go on to VS Code's Focus Side Bar.
  const postFocus = () => vscode.postMessage({ command: 'pageFocus', focused: document.hasFocus() });
  window.addEventListener('focus', postFocus);
  window.addEventListener('blur', postFocus);
  postFocus();

  // Alt-tab away and back (SA-416): VS Code's webview host hands every key on to the workbench, which saw the Alt go
  // down as the window was left. The Alt coming up after the return completes a lone Alt press for the workbench, and
  // its title bar's menu took the keyboard from the page. The release itself has to reach the workbench, or VS Code
  // goes on thinking Alt is down (its toolbars show and run their Alt commands, Split Editor Down for Split Editor Right)
  // until the next key. What makes it a lone Alt press is that no other key went down between the press and the
  // release; the workbench forgets the press on a key down that is not a new modifier. So just before such a late
  // release goes on, the page hands the workbench two key downs of no key at all, with Alt held (the host passes on key
  // events a script makes in an extension's webview). The page cannot tell whether the workbench thinks Alt is down:
  // a release the page never saw pressed also comes after a return without Alt held, or when Alt went down in the
  // workbench before the page took the keyboard. If it does not, the first one is the Alt press for it, and the second
  // makes it forget that press; if it does, both make it forget. Either way the release clears Alt and the menu bar
  // stays as it was; where Alt was not down, the toolbars show their Alt commands only until the release lands, a
  // moment later. Nothing takes the keyboard anywhere, so whatever the user does next in the workbench is left alone.
  // The two keys reach VS Code as "Alt+unknown", which runs no command: they show in its keyboard shortcuts
  // troubleshooting log, and end a chord typed half way (Ctrl+K pending) as any other key would. A release whose press
  // the page saw (Alt pressed and released in the page) is untouched, so a lone Alt still focuses the menu bar, and a
  // chord (Alt+key) is untouched.
  {
    let altDown = false;
    window.addEventListener('focus', () => (altDown = false));
    window.addEventListener('blur', () => (altDown = false));
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.isTrusted && e.key === 'Alt') altDown = true;
      },
      true,
    );
    window.addEventListener(
      'keyup',
      (e) => {
        if (!e.isTrusted || e.key !== 'Alt') return;
        const late = !altDown;
        altDown = false;
        if (!late) return;
        for (let i = 0; i < 2; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified', altKey: true }));
      },
      true,
    );
  }

  let zoomBadge;
  let zoomBadgeTimer;
  function showZoomBadge(value) {
    if (!zoomBadge) {
      zoomBadge = document.createElement('div');
      zoomBadge.className = 'zoom-badge';
      zoomBadge.setAttribute('role', 'status');
      document.body.append(zoomBadge);
    }
    zoomBadge.textContent = `${value}%`;
    zoomBadge.classList.add('visible');
    clearTimeout(zoomBadgeTimer);
    zoomBadgeTimer = setTimeout(() => zoomBadge.classList.remove('visible'), 1200);
  }

  /** Where the reading area starts: the bottom of the sticky top bar, or of the header when it is pinned below it. */
  const readingTop = () => Math.max(document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0, pinnedBottom());

  /** The message at the top of the reading area, under the top bar. */
  function topMessage() {
    const top = readingTop() + 4;
    const conv = document.querySelector('.conversation');
    const x = conv ? conv.getBoundingClientRect().left + Math.min(40, conv.clientWidth / 2) : window.innerWidth / 2;
    const hit = document.elementFromPoint(x, top)?.closest('.msg');
    if (hit) return hit;
    return [...document.querySelectorAll('.conversation .msg')].find((m) => m.getBoundingClientRect().bottom > top) ?? null;
  }

  /** Called after the page's zoom changed, for what measured the page as drawn; added to further down. */
  const afterZoom = [];

  function applyZoom(value, show) {
    const z = Math.min(2, Math.max(0.7, Number(value) / 100 || 1));
    if (Math.abs(zoomFactor() - z) > 0.001) {
      // Whoever was following along stays at the bottom. Anyone else keeps the same line at the top: the same message,
      // the same share of the way through it.
      const following = followsEnd();
      const anchor = following ? null : topMessage();
      const r = anchor?.getBoundingClientRect();
      const through = r && r.height ? (readingTop() - r.top) / r.height : 0;
      // The browser's own scroll anchoring would move the page as well, on top of the move made here.
      scroller.style.overflowAnchor = 'none';
      document.body.style.zoom = String(z);
      document.body.style.setProperty('--zoom', String(z));
      if (following) {
        followToEnd();
      } else if (anchor) {
        for (let i = 0; i < 3; i++) {
          const now = anchor.getBoundingClientRect();
          const off = now.top + through * now.height - readingTop();
          if (Math.abs(off) < 1) break;
          scrollPageBy(off);
        }
      }
      requestAnimationFrame(() => (scroller.style.overflowAnchor = ''));
      relayoutSide();
      afterZoom.forEach((f) => f());
      onScroll();
    }
    if (show) showZoomBadge(Math.round(z * 100));
  }

  window.addEventListener('message', (e) => {
    if (e.data?.type === 'zoom') applyZoom(e.data.value, e.data.show === true);
  });

  // ---------- stats ----------

  // Widths are set here because the page's CSP doesn't allow inline style attributes.
  function applyFills(root) {
    root.querySelectorAll('.meter [data-fill], .side-bar [data-fill]').forEach((el) => {
      el.style.width = `${Math.min(100, Number(el.dataset.fill) * 100)}%`;
    });
  }
  applyFills(document);

  function duration(ms) {
    const min = Math.max(1, Math.round(ms / 60000));
    if (min < 60) return `${min}m`;
    const hr = Math.round(min / 60);
    return hr < 48 ? `${hr}h` : `${Math.round(hr / 24)}d`;
  }

  const clockTime = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  /**
   * The tile and the timer open the keep-warm menu while it can start (more than `data-keep-warm` ms left) or while
   * the session is kept warm; otherwise they are plain figures again.
   */
  function offerKeepWarm(el, on) {
    if (!el.hasAttribute('data-keep-warm')) return;
    // media/tooltip.js has moved a title drawn with the page to data-tip.
    if (el.dataset.baseTitle === undefined) el.dataset.baseTitle = el.title || el.dataset.tip || '';
    el.classList.toggle('keep-warm-offer', on);
    if (on) {
      el.dataset.cmd = 'keepWarmMenu';
      const tile = el.classList.contains('stat');
      el.title = `${el.dataset.baseTitle}${tile ? '' : '.'} Click to keep it warm, or to stop.`;
      if (tile) {
        el.setAttribute('role', 'button');
        el.tabIndex = 0;
      }
    } else {
      delete el.dataset.cmd;
      el.title = el.dataset.baseTitle;
      el.removeAttribute('role');
      el.removeAttribute('tabindex');
    }
  }

  /**
   * The prompt cache tile and its top-bar twin count down while the cache is warm, then say how long ago it expired.
   * While the session is kept warm they count down from the last refresh, and the tile says until when and what it has
   * cost. Once the expiry has passed they say it expired, whatever keep-warm is still waiting on. Looked up each time,
   * since a live update replaces both.
   */
  function updateCache() {
    const cacheTile = document.querySelector('.stat.cache');
    const cacheShort = document.querySelector('.topbar-stats .cache');
    const el = cacheTile || cacheShort;
    if (!el) return;
    const kw = keepWarm;
    // A refresh moves the expiry past what the log alone says.
    const expires = cacheExpiresWith(el.dataset.expires);
    const left = expires - Date.now();
    const warm = left > 0;
    const kept = !!kw?.active && warm;
    const status = kept ? kw.state : undefined;
    const lead = Number(el.dataset.keepWarm) || 0;
    if (cacheShort) {
      cacheShort.classList.toggle('warm', warm);
      cacheShort.classList.toggle('kept', kept);
      const text =
        status === 'waiting'
          ? 'cache waiting on another window'
          : status === 'watching'
            ? 'cache refresh failed, watching'
            : kept
              ? `kept warm · ${duration(left)} left`
              : warm
                ? `cache ${duration(left)} left`
                : 'cache expired';
      cacheShort.querySelector('[data-cache-short]').textContent = text;
      // The title holds the whole text, which a narrow top bar cuts short; offerKeepWarm adds the click to it.
      cacheShort.dataset.baseTitle = text[0].toUpperCase() + text.slice(1);
      if (!cacheShort.hasAttribute('data-keep-warm')) cacheShort.title = cacheShort.dataset.baseTitle;
    }
    for (const t of [cacheTile, cacheShort]) if (t) offerKeepWarm(t, !!kw?.active || left > lead);
    if (cacheTile) {
      cacheTile.classList.toggle('warm', warm);
      cacheTile.classList.toggle('kept', kept);
      const value = cacheTile.querySelector('[data-cache-value]');
      const sub = cacheTile.querySelector('[data-cache-sub]');
      if (status === 'waiting') {
        value.textContent = 'Waiting on another window…';
        sub.textContent = `${duration(left)} left · ${kw.spent}`;
      } else if (status === 'watching') {
        value.textContent = 'Refresh failed, watching for another window…';
        sub.textContent = `${duration(left)} left · ${kw.spent}`;
      } else if (kept) {
        value.textContent = `Kept warm until ${kw.until ? clockTime(kw.until) : 'you stop'}`;
        sub.textContent = `${duration(left)} left · ${kw.spent}`;
      } else {
        value.textContent = warm ? `${duration(left)} left` : 'Expired';
        // As the terminal's status line has it: how long since the last request, beside the time left.
        const since = Date.now() - Number(cacheTile.dataset.last);
        const last = Number.isFinite(since) && since >= 0 ? ` · last request ${since < 60_000 ? 'just now' : `${duration(since)} ago`}` : '';
        sub.textContent = warm ? `Warm${last}` : `${duration(-left)} ago`;
      }
      const stop = cacheTile.querySelector('[data-cmd="keepWarmStop"]');
      if (stop) stop.hidden = !kw?.active;
      const note = cacheTile.querySelector('[data-keep-warm-note]');
      if (note) {
        note.hidden = !kw?.note;
        note.textContent = kw?.note ? kw.note.text : '';
        note.className = `keep-warm-note${kw?.note ? ` ${kw.note.tone}` : ''}`;
      }
    }
  }
  updateCache();

  // The tile is a button while it offers keep-warm: Enter and Space open the menu too.
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof Element && e.target.matches('.stat.cache[data-cmd]')) {
      e.preventDefault();
      e.target.click();
    }
  });

  // ---------- plan usage limits ----------

  // The 5-hour and weekly windows a chat last read (docs/dev/claude-stream-json.md section 11). They belong to the
  // account, not the session, so they come in their own message, and the page works out their age and reset times.
  const limitsBox = document.getElementById('limits');
  let limits = null;
  try {
    limits = JSON.parse(limitsBox?.dataset.limits || 'null');
  } catch {
    // Malformed attribute: none shown until a chat reads them.
  }
  // For an API-billed login, which has no plan windows: this month's spend from the sessions on this machine, and the
  // monthly limit from the setting when one is set (SA-160). While it is set, the line shows it instead of the windows.
  let spend = null;
  try {
    spend = JSON.parse(limitsBox?.dataset.spend || 'null');
  } catch {
    // Malformed attribute: the plan line until the extension sends the spend.
  }
  /** Read this recently, the figures count as current and no age is shown. */
  const LIMITS_FRESH_MS = 60_000;
  /** Older than this, they are dimmed. */
  const LIMITS_STALE_MS = 30 * 60_000;
  const STRIP_LABELS = { five_hour: '5h', seven_day: 'wk' };
  const escText = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  // As the terminal's status line colours it: green under 50%, yellow under 80%, red from there. Chosen from the
  // rounded % the label shows, so 49.6 reads "50%" in yellow, not green.
  const limitLevel = (pct) => {
    const shown = Math.round(pct);
    return shown >= 80 ? 'high' : shown >= 50 ? 'mid' : 'ok';
  };

  // The reset wording lives in media/resetText.js, loaded before this script. Without it the rows just leave it out.
  const resetTexts = window.SessionsResetText;
  /** A window's reset: "resets 3:20 PM" today, "resets Mon 6:00 PM" within the week, "resets Dec 4" after that. */
  const resetText = (at) => (resetTexts ? resetTexts.resetText(at) : '');
  /** A monthly figure's reset, with the day and the time: "resets Dec 31, 5:00 PM" (00:00 UTC on Jan 1 in UTC-7). */
  const monthResetText = (at) => (resetTexts ? resetTexts.monthResetText(at) : '');
  /** The same moment for a tooltip: "Dec 31, 5:00 PM". */
  const monthResetWhen = (at) => (resetTexts ? resetTexts.monthResetWhen(at) : new Date(at).toLocaleString());

  // "Check now": a click asks the extension to start one short check (doc section 11). The extension also starts one
  // by itself when the figures are old, and says so with the same limitsCheck messages. While
  // it runs the button says so and takes no clicks. A failure shows its reason for a while, and the figures stay.
  let checking = limitsBox?.dataset.checking === '1';
  let checkError = '';
  let checkErrorTimer;
  /** How long a failed check's reason stays on the line. */
  const CHECK_ERROR_MS = 15_000;
  function checkControl() {
    const button = checking
      ? '<button class="limits-check" id="limits-check" disabled><i class="codicon codicon-loading codicon-modifier-spin"></i>Checking…</button>'
      : '<button class="limits-check" id="limits-check" title="Ask Claude Code for the plan usage limits now. Starts a short Claude Code process with no session.">Check now</button>';
    return `${button}${checkError ? `<span class="limits-error" role="status">${escText(checkError)}</span>` : ''}`;
  }
  limitsBox?.addEventListener('click', (e) => {
    if (e.target instanceof Element && e.target.closest('#spend-limit-set')) {
      vscode.postMessage({ command: 'openSpendLimitSetting' });
      return;
    }
    const b = e.target instanceof Element ? e.target.closest('#limits-check') : null;
    if (!b || checking) return;
    checking = true;
    checkError = '';
    renderLimits();
    vscode.postMessage({ command: 'checkLimits' });
  });

  /** An amount of `currency`: "$1,234.50" for US dollars, "€12.00" for euros. */
  const money = (v, currency) => {
    try {
      return Number(v).toLocaleString('en-US', { style: 'currency', currency });
    } catch {
      return `${Number(v).toFixed(2)} ${currency}`;
    }
  };

  /**
   * The spend line, in place of the plan windows, for a login billed through the API or by usage: "API spend · API key
   * · This month [bar] 25% $12.50 of $50.00 on this computer resets Dec 31, 5:00 PM" with a limit (in UTC-7),
   * coloured as the windows are; "API spend · API key · This month $12.50 on this computer · Set a monthly limit"
   * without one. A plan seat billed by
   * usage reads "Usage spend", and Claude Code's own figure, when it reports one, says "per Claude Code" instead. The
   * top bar shows "mo 25%", or "mo $12.50" with no limit. Claude Code's figure from a month that is over reads "reset"
   * until the next check, as a window's does after its reset (SA-775).
   */
  function renderSpend(strip) {
    limitsBox.hidden = false;
    limitsBox.classList.remove('no-figures', 'stale');
    limitsBox.classList.add('spend');
    const title = spend.billing === 'usage' ? 'Usage spend' : 'API spend';
    limitsBox.setAttribute('aria-label', `${title} this month`);
    const fromClaude = spend.source === 'claude';
    const currency = typeof spend.currency === 'string' && /^[A-Z]{3}$/.test(spend.currency) ? spend.currency : 'USD';
    const amount = Math.max(0, Number(spend.amount) || 0);
    const limit = typeof spend.limit === 'number' && spend.limit > 0 ? spend.limit : 0;
    const kind = typeof spend.kind === 'string' ? spend.kind : '';
    const reset = typeof spend.resetsAt === 'number' ? monthResetText(spend.resetsAt) : '';
    const note = fromClaude && typeof spend.note === 'string' && spend.note ? ` Claude Code adds: "${spend.note}"` : '';
    const where = fromClaude
      ? `Claude Code's own figure for this account, as its /usage shows it, so use on other computers counts too.${note}`
      : 'Summed at Claude API list prices from the Claude Code sessions on this computer only: use on other computers, in other apps or in the Console is not counted. The month is counted in UTC, as Anthropic bills it: it ends at 00:00 UTC on the 1st, not at local midnight.';
    const source = `<span class="limit-source">${fromClaude ? 'per Claude Code' : 'on this computer'}</span>`;
    const stripFrom = fromClaude ? "Claude Code's figure" : "from this computer's Claude Code sessions";
    let row;
    let stripText;
    let stripLevel = '';
    let stripTitle;
    if (fromClaude && typeof spend.resetsAt === 'number' && spend.resetsAt <= Date.now()) {
      const tip = `This month: started again at 0 on ${monthResetWhen(spend.resetsAt)}. The figure read before that no longer holds.`;
      row = `<span class="limit reset" data-window="month" title="${escText(tip)}">
        <span class="limit-label">This month</span>
        <span class="meter"><span data-fill="0"></span></span>
        <span class="limit-pct">reset</span>
      </span>`;
      stripText = 'mo reset';
      stripLevel = 'reset';
      stripTitle = `${title} this month: reset`;
    } else if (limit) {
      const pct = typeof spend.pct === 'number' && spend.pct >= 0 ? spend.pct : (amount / limit) * 100;
      const shown = Math.round(pct);
      const level = limitLevel(pct);
      const limitWhere = spend.limitFrom === 'claude' ? 'The limit is the one Claude Code reports for this account.' : 'The limit is the claudeSessions.apiSpendLimitUsd setting.';
      const tip = `This month: ${money(amount, currency)} of the ${money(limit, currency)} monthly limit (${shown}%)${typeof spend.resetsAt === 'number' ? `, starts again at 0 on ${monthResetWhen(spend.resetsAt)}` : ''}. ${where} ${limitWhere}`;
      row = `<span class="limit ${level}" data-window="month" title="${escText(tip)}">
        <span class="limit-label">This month</span>
        <span class="meter"><span data-fill="${Math.min(1, pct / 100).toFixed(4)}"></span></span>
        <span class="limit-pct">${shown}%</span>
        <span class="limit-amount">${escText(money(amount, currency))} of ${escText(money(limit, currency))}</span>
        ${source}${reset ? `<span class="limit-reset">${escText(reset)}</span>` : ''}
      </span>`;
      stripText = `mo ${shown}%`;
      stripLevel = level;
      stripTitle = `${title} this month: ${money(amount, currency)} of ${money(limit, currency)} (${shown}%), ${stripFrom}`;
    } else {
      // The setting's limit is only for the local sum: Claude Code's own figure is shown as it reports it.
      const offer = !fromClaude;
      const tip = `This month: ${money(amount, currency)}. ${where}${offer ? ' Set a monthly limit to see it as a share of that.' : ''}`;
      row = `<span class="limit" data-window="month" title="${escText(tip)}">
        <span class="limit-label">This month</span>
        <span class="limit-amount">${escText(money(amount, currency))}</span>
        ${source}
      </span>${offer ? '<button class="limits-check" id="spend-limit-set" title="Open the claudeSessions.apiSpendLimitUsd setting">Set a monthly limit</button>' : ''}`;
      stripText = `mo ${money(amount, currency)}`;
      stripTitle = `${title} this month: ${money(amount, currency)}, ${stripFrom}`;
    }
    // Which kind of login was detected, so it is plain why the line shows spend and not plan windows.
    const why =
      spend.billing === 'usage'
        ? `Claude Code reports this login as ${kind || 'a Claude plan billed by usage'}: no 5-hour or weekly limits apply, so the line shows this month's spend.`
        : spend.billing === 'api'
          ? `Claude Code reports this login as billed through the Claude API${kind ? ` (${kind})` : ''}, which has no plan usage limits.`
          : 'No check has said yet how this login is billed. The line shows API spend because a monthly limit is set (claudeSessions.apiSpendLimitUsd).';
    limitsBox.innerHTML = `<span class="limits-title" title="${escText(why)}"><i class="codicon codicon-dashboard"></i>${title}</span>${kind ? `<span class="limits-kind" title="${escText(why)}">${escText(kind)}</span>` : ''}${row}`;
    applyFills(limitsBox);
    if (strip) {
      strip.hidden = false;
      strip.className = `strip-limits${stripLevel ? ` ${stripLevel}` : ''}`;
      strip.title = stripTitle;
      strip.innerHTML = `<i class="codicon codicon-dashboard"></i>${escText(stripText)}`;
    }
  }

  /**
   * A plan's paid extra usage while it is on (SA-161), drawn after the windows: "Extra usage [bar] 25% $12.50 of
   * $50.00 resets Dec 31, 5:00 PM", coloured as the windows are; "Extra usage $12.50" with no monthly limit;
   * "reached" with a full red bar once the monthly limit is. Claude Code's own words about the figure go in the tooltip. Gives the row,
   * and the top bar's text, level and tooltip for when no window is left to show there.
   */
  function extraUsage(extra, now) {
    const currency = typeof extra.currency === 'string' && /^[A-Z]{3}$/.test(extra.currency) ? extra.currency : 'USD';
    const amount = Math.max(0, Number(extra.used) || 0);
    const limit = typeof extra.limit === 'number' && extra.limit > 0 ? extra.limit : 0;
    const reached = extra.reached === true;
    const note = typeof extra.note === 'string' && extra.note ? ` Claude Code adds: "${extra.note}"` : '';
    const about = `Paid extra usage beyond the plan's limits, this month. Claude Code's own figure for this account, as its /usage shows it, so use on other computers counts too.${note}`;
    // Read last month: the figure no longer holds once the month has started again, as a window's after its reset.
    if (typeof extra.resetsAt === 'number' && extra.resetsAt <= now) {
      return {
        row: `<span class="limit reset extra" data-window="extra" title="${escText(`Extra usage: started again at 0 on ${monthResetWhen(extra.resetsAt)}. The figure read before that no longer holds.`)}">
        <span class="limit-label">Extra usage</span>
        <span class="meter"><span data-fill="0"></span></span>
        <span class="limit-pct">reset</span>
      </span>`,
        strip: { text: 'extra reset', level: 'reset', title: 'Extra usage: reset' },
      };
    }
    const reset = typeof extra.resetsAt === 'number' ? monthResetText(extra.resetsAt) : '';
    const restart = typeof extra.resetsAt === 'number' ? `, starts again at 0 on ${monthResetWhen(extra.resetsAt)}` : '';
    if (limit) {
      const pct = reached ? Math.max(100, typeof extra.pct === 'number' ? extra.pct : 0) : typeof extra.pct === 'number' && extra.pct >= 0 ? extra.pct : (amount / limit) * 100;
      const shown = Math.round(pct);
      const level = reached ? 'high' : limitLevel(pct);
      const figure = `${money(amount, currency)} of ${money(limit, currency)}`;
      const tip = `Extra usage: ${figure} monthly limit${reached ? ', reached' : ` (${shown}%)`}${restart}. ${about}`;
      return {
        row: `<span class="limit ${level} extra" data-window="extra" title="${escText(tip)}">
        <span class="limit-label">Extra usage</span>
        <span class="meter"><span data-fill="${Math.min(1, pct / 100).toFixed(4)}"></span></span>
        <span class="limit-pct">${reached ? 'reached' : `${shown}%`}</span>
        <span class="limit-amount">${escText(figure)}</span>${reset ? `<span class="limit-reset">${escText(reset)}</span>` : ''}
      </span>`,
        strip: { text: reached ? 'extra reached' : `extra ${shown}%`, level, title: `Extra usage: ${figure}${reached ? ', limit reached' : ` (${shown}%)`}` },
      };
    }
    const tip = `Extra usage: ${money(amount, currency)}${reached ? ', monthly limit reached' : ', with no monthly limit'}${restart}. ${about}`;
    return {
      row: `<span class="limit${reached ? ' high' : ''} extra" data-window="extra" title="${escText(tip)}">
        <span class="limit-label">Extra usage</span>${reached ? '<span class="limit-pct">reached</span>' : ''}
        <span class="limit-amount">${escText(money(amount, currency))}</span>
      </span>`,
      strip: { text: reached ? 'extra reached' : `extra ${money(amount, currency)}`, level: reached ? 'high' : '', title: `Extra usage: ${money(amount, currency)}${reached ? ', limit reached' : ''}` },
    };
  }

  function renderLimits() {
    if (!limitsBox) return;
    const strip = document.getElementById('strip-limits');
    if (spend && typeof spend === 'object') {
      renderSpend(strip);
      return;
    }
    limitsBox.classList.remove('spend');
    limitsBox.setAttribute('aria-label', 'Plan usage limits');
    const now = Date.now();
    const windows = (Array.isArray(limits?.windows) ? limits.windows : []).filter((w) => typeof w?.usedPct === 'number');
    // A plan's extra usage, only while it is on: with it off the extension sends none, and the line is the windows.
    const extra = limits?.extra && typeof limits.extra === 'object' && typeof limits.extra.used === 'number' ? extraUsage(limits.extra, now) : undefined;
    // A window whose reset has passed no longer holds the figure it had: it shows as reset, not as that figure. The
    // extension marks one that had passed when it sent them; one that passes while the page is open is caught here.
    const isReset = (w) => w.reset === true || (typeof w.resetsAt === 'number' && w.resetsAt <= now);
    // With no figures, the line is just the way to get some. (Not the class "empty", which is the empty
    // conversation's big centred placeholder.)
    limitsBox.hidden = false;
    limitsBox.classList.toggle('no-figures', !windows.length && !extra);
    if (strip) strip.hidden = !windows.length && !extra;
    if (!windows.length && !extra) {
      limitsBox.classList.remove('stale');
      limitsBox.innerHTML = `<span class="limits-title"><i class="codicon codicon-dashboard"></i>Plan usage</span>${checkControl()}`;
      return;
    }
    const age = now - Number(limits.at);
    const fresh = !(age >= LIMITS_FRESH_MS);
    limitsBox.classList.toggle('stale', age >= LIMITS_STALE_MS);
    const pct = (w) => Math.round(w.usedPct);
    // A per-model weekly limit Claude Code reports by the model's name (SA-162): its row may wrap and cut a long name,
    // and its tooltip says what it is.
    const modelRow = (w) => typeof w.id === 'string' && w.id.startsWith('model:');
    const perModel = (w) => (modelRow(w) ? ` A weekly limit for ${w.id.slice('model:'.length)} only, as Claude Code's /usage reports it, beside the weekly limit for all models.` : '');
    const rows = windows.map((w) => {
      const kind = modelRow(w) ? ' model' : '';
      if (isReset(w)) {
        const title = `${w.label} limit: reset${typeof w.resetsAt === 'number' ? ` at ${new Date(w.resetsAt).toLocaleString()}` : ''}. The figure read before that no longer holds.${perModel(w)}`;
        return `<span class="limit reset${kind}" data-window="${escText(w.id)}" title="${escText(title)}">
        <span class="limit-label">${escText(w.label)}</span>
        <span class="meter"><span data-fill="0"></span></span>
        <span class="limit-pct">reset</span>
      </span>`;
      }
      const reset = typeof w.resetsAt === 'number' ? resetText(w.resetsAt) : '';
      const title = `${w.label} limit: ${pct(w)}% used${typeof w.resetsAt === 'number' ? `, resets ${new Date(w.resetsAt).toLocaleString()}` : ''}${w.status === 'rejected' ? '. Limit reached.' : ''}${perModel(w) ? `.${perModel(w)}` : ''}`;
      return `<span class="limit ${limitLevel(w.usedPct)}${kind}" data-window="${escText(w.id)}" title="${escText(title)}">
        <span class="limit-label">${escText(w.label)}</span>
        <span class="meter"><span data-fill="${Math.min(1, w.usedPct / 100).toFixed(4)}"></span></span>
        <span class="limit-pct">${pct(w)}%</span>${reset ? `<span class="limit-reset">${escText(reset)}</span>` : ''}
      </span>`;
    });
    if (extra) rows.push(extra.row);
    const read = fresh ? 'Read just now' : `Read ${duration(age)} ago`;
    limitsBox.innerHTML = `<span class="limits-title"><i class="codicon codicon-dashboard"></i>Plan usage</span>${rows.join('')}<span class="limits-age" title="When they were last read">${read}</span>${checkControl()}`;
    applyFills(limitsBox);
    // The top bar keeps the first window, as before, unless no window is left to show: then the extra usage.
    if (strip && extra && windows.every(isReset)) {
      strip.className = `strip-limits${extra.strip.level ? ` ${extra.strip.level}` : ''}${limitsBox.classList.contains('stale') ? ' stale' : ''}`;
      strip.title = extra.strip.title;
      strip.innerHTML = `<i class="codicon codicon-dashboard"></i>${escText(extra.strip.text)}`;
    } else if (strip) {
      const first = windows[0];
      const reset = isReset(first);
      strip.className = `strip-limits ${reset ? 'reset' : limitLevel(first.usedPct)}${limitsBox.classList.contains('stale') ? ' stale' : ''}`;
      strip.title = reset ? `${first.label} limit: reset` : `${first.label} limit: ${pct(first)}% used${fresh ? '' : `, read ${duration(age)} ago`}`;
      strip.innerHTML = `<i class="codicon codicon-dashboard"></i>${escText(STRIP_LABELS[first.id] ?? first.label)} ${reset ? 'reset' : `${pct(first)}%`}`;
    }
  }
  renderLimits();
  window.addEventListener('message', (e) => {
    if (e.data?.type === 'limits') {
      limits = e.data.limits ?? null;
      renderLimits();
    } else if (e.data?.type === 'apiSpend') {
      spend = e.data.spend ?? null;
      renderLimits();
    } else if (e.data?.type === 'limitsCheck') {
      checking = e.data.checking === true;
      clearTimeout(checkErrorTimer);
      checkError = typeof e.data.error === 'string' ? e.data.error : '';
      if (checkError) {
        checkErrorTimer = setTimeout(() => {
          checkError = '';
          renderLimits();
        }, CHECK_ERROR_MS);
      }
      renderLimits();
    }
  });

  setInterval(() => {
    updateCache();
    renderLimits();
  }, 30_000);

  // The compact stats appear in the top bar once the title and stats tiles have scrolled away.
  const hero = document.querySelector('.hero');
  if (hero && document.querySelector('.topbar-stats')) {
    // Measured each time rather than watched with an IntersectionObserver: in a webview, a frame from another origin,
    // an observer's rootMargin is ignored, so it saw the hero leave the window, not go under the bar. Measuring both
    // as drawn also follows a zoom or a resize that changes the bar's height, with nothing kept to go stale.
    const bar = document.querySelector('.topbar');
    const placeStats = () =>
      document.body.classList.toggle('hero-hidden', hero.getBoundingClientRect().bottom <= bar.getBoundingClientRect().bottom);
    scroller.addEventListener('scroll', placeStats, { passive: true });
    window.addEventListener('resize', placeStats);
    // A live update can change the hero's height (new chips, a wrapped title), or the bar's, without a scroll. Showing
    // the bar's stats doesn't change its height (.topbar-stats is placed absolutely), so this can't feed back on itself.
    const sizes = new ResizeObserver(placeStats);
    sizes.observe(hero);
    sizes.observe(bar);
    // What covers the page below the bar, for the scroll margins of a waiting card's controls (transcript.css).
    const strip = document.querySelector('.topbar-stats');
    const covers = new ResizeObserver(() => {
      document.body.style.setProperty('--stats-h', `${strip.offsetHeight}px`);
      document.body.style.setProperty('--hero-h', `${hero.offsetHeight}px`);
    });
    covers.observe(strip);
    covers.observe(hero);
    afterZoom.push(placeStats);
    placeStats();
    document.getElementById('to-top').addEventListener('click', (e) => {
      // The cache timer in it opens the keep-warm menu instead (the page's click listener sends that).
      if (e.target instanceof Element && e.target.closest('[data-cmd]')) return;
      scrollPageTo(0, 'smooth');
    });
  }

  // When the bar's figures don't all fit beside the Tool calls switch (a narrow editor, Session details open), the last
  // ones are cut short with an ellipsis, each in turn, rather than the bar cutting the last one off mid-character. Each
  // keeps its icon and a character or two; their titles hold the whole values. Should even that not fit, the last
  // figures are left out altogether.
  const stripStats = document.querySelector('.strip-stats');
  if (stripStats) {
    const fitStrip = () => {
      const figures = [...stripStats.children];
      for (const f of figures) {
        f.style.maxWidth = '';
        f.style.display = '';
      }
      const shown = figures.filter((f) => f.getClientRects().length);
      if (!shown.length) return;
      // Sizes are drawn with the page's zoom in them, and a max-width is set without it: this converts.
      const scale = stripStats.getBoundingClientRect().width / parseFloat(getComputedStyle(stripStats).width) || 1;
      const overBy = () => (shown[shown.length - 1].getBoundingClientRect().right - stripStats.getBoundingClientRect().right) / scale;
      let over = overBy();
      for (let i = shown.length - 1; i >= 0 && over > 0; i--) {
        const f = shown[i];
        const text = f.lastElementChild;
        if (!text || text === f.firstElementChild) continue;
        const width = f.getBoundingClientRect().width / scale;
        // What it keeps: the icon, the gap and about two characters.
        const least = width - text.getBoundingClientRect().width / scale + 2 * parseFloat(getComputedStyle(f).fontSize);
        const to = Math.max(least, Math.floor(width - over));
        if (to >= width) continue;
        f.style.maxWidth = `${to}px`;
        over -= width - to;
      }
      // Half a pixel spare for rounding, since this hides a whole figure.
      while (shown.length > 1 && overBy() > 0.5) shown.pop().style.display = 'none';
    };
    new ResizeObserver(fitStrip).observe(stripStats);
    // A live update redraws the figures, and the cache timer's text changes as it counts down.
    new MutationObserver(fitStrip).observe(stripStats, { childList: true, subtree: true, characterData: true });
    afterZoom.push(fitStrip);
    document.fonts?.ready.then(fitStrip);
    fitStrip();
  }

  // ---------- search highlights (when opened from a search) ----------

  let highlight = [];
  try {
    highlight = JSON.parse(document.body.dataset.highlight || '[]');
  } catch {
    // Malformed attribute; open without highlights.
  }

  /** Wraps every occurrence of the search words in `root`'s message text (not tool calls or thinking) in <mark class="hit">. */
  function markHits(words, root) {
    // Spaces in a phrase match any whitespace. A phrase split by formatting (e.g. "dark **mode**") isn't marked.
    const pattern = (w) => w.split(' ').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const re = new RegExp(words.map(pattern).join('|'), 'gi');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n.parentElement.closest('.md') && !n.parentElement.closest('details.tool, details.thinking, .code-head')
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT,
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const text = node.nodeValue;
      re.lastIndex = 0;
      if (!re.test(text)) continue;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      for (let m; (m = re.exec(text)); ) {
        if (!m[0]) break;
        frag.append(text.slice(last, m.index));
        const mark = document.createElement('mark');
        mark.className = 'hit';
        mark.textContent = m[0];
        frag.append(mark);
        last = m.index + m[0].length;
      }
      frag.append(text.slice(last));
      node.replaceWith(frag);
    }
  }

  const hitsIn = (root) => Array.from(root.querySelectorAll('mark.hit'));

  const searched = document.querySelector('.conversation');
  if (searched && highlight.length) markHits(highlight, searched);
  /** Every match marked, in the order they stand in the conversation. */
  let hits = searched ? hitsIn(searched) : [];
  let current = -1;

  /** Floating bar with the match count and previous/next/close buttons. */
  function buildFindBar() {
    const bar = document.createElement('div');
    bar.className = 'findbar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Search matches');
    bar.innerHTML = `
      <i class="codicon codicon-search"></i>
      <span class="find-query"></span>
      <span class="find-count" aria-live="polite"></span>
      <button class="icon-btn" data-find="prev" title="Previous match (Shift+F3)" aria-label="Previous match"><i class="codicon codicon-arrow-up"></i></button>
      <button class="icon-btn" data-find="next" title="Next match (F3)" aria-label="Next match"><i class="codicon codicon-arrow-down"></i></button>
      <button class="icon-btn" data-find="close" title="Clear highlights (Esc)" aria-label="Clear highlights"><i class="codicon codicon-close"></i></button>`;
    bar.querySelector('.find-query').textContent = highlight.join(' ');
    bar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-find]');
      if (!b) return;
      if (b.dataset.find === 'close') clearHits();
      else go(b.dataset.find === 'next' ? 1 : -1);
    });
    passWheelOn(bar);
    document.body.append(bar);
    return bar;
  }

  function go(delta) {
    if (!hits.length) return;
    hits[current]?.classList.remove('current');
    current = (current + delta + hits.length) % hits.length;
    const mark = hits[current];
    mark.classList.add('current');
    // A match in a subagent's prompt sits in two collapsed blocks; open every one around it.
    for (let d = mark.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])')) {
      d.setAttribute('open', '');
      d.dataset.touched = '';
    }
    reveal(mark, 'center');
    countHits();
  }

  function countHits() {
    const count = findBar.querySelector('.find-count');
    const text = `${current + 1} of ${hits.length}`;
    if (count.textContent !== text) count.textContent = text;
  }

  /**
   * Counts the matches again after an update drew blocks with their own marks (patchBlocks). The current match stays
   * where it is. If its message was redrawn, it is the match in the same place there: `at` is its block's index and its
   * place among the block's matches, from before the update.
   */
  function recountHits(conv, at) {
    const mark = hits[current];
    hits = hitsIn(conv);
    if (!hits.length) return clearHits();
    if (!mark.isConnected) {
      const inBlock = hits.filter((m) => blockOf(m) === at.block);
      const next = inBlock[Math.min(at.place, inBlock.length - 1)] ?? hits.find((m) => blockOf(m) > at.block) ?? hits[hits.length - 1];
      next.classList.add('current');
      current = hits.indexOf(next);
    } else {
      current = hits.indexOf(mark);
    }
    countHits();
  }

  const blockOf = (mark) => Number(mark.closest('.block').dataset.block);

  /** The current match's block and its place among that block's matches, for recountHits. */
  function currentHitAt() {
    const mark = hits[current];
    return { block: blockOf(mark), place: hitsIn(mark.closest('.block')).indexOf(mark) };
  }

  function clearHits() {
    for (const mark of hits) {
      const parent = mark.parentNode;
      mark.replaceWith(mark.textContent);
      parent?.normalize();
    }
    hits.length = 0;
    findBar?.remove();
    findBar = null;
  }

  let findBar = hits.length ? buildFindBar() : null;
  if (findBar) {
    document.addEventListener('keydown', (e) => {
      if (!findBar) return;
      if (e.key === 'F3' || (e.key === 'Enter' && e.target === document.body)) {
        e.preventDefault();
        go(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        clearHits();
      }
    });
    // Open at the first match.
    go(1);
  } else {
    // Open at the latest message, like a chat.
    scrollPageTo(pageHeight());
  }
  atEnd = fromBottom() <= AT_BOTTOM;
  onScroll();

  // ---------- a prompt's images ----------

  // The page is drawn without the images' bytes (a session can hold tens of MB of screenshots). A thumbnail asks the
  // extension for its image, by the id it was drawn with, once it comes near the view. The images kept are capped:
  // past the cap, the least recently shown ones not in view are let go, and asked for again if they come back.
  const IMAGE_CACHE_CHARS = 48 * 1024 * 1024;
  const IMAGE_CACHE_COUNT = 60;
  /** Loaded images by id, least recently shown first: the data: URI. */
  const imageCache = new Map();
  let imageCacheChars = 0;
  /** Ids asked for and not answered yet. */
  const imagesAsked = new Set();
  /** Ids waiting for the next request. */
  let imagesWanted = new Set();
  let imageRequestTimer = 0;
  /** Thumbnails near the view now. */
  const imagesInView = new Set();
  // <body>, what scrolls, as the root: in a webview (a frame from another origin) the margin is ignored without one,
  // and with the document as the root, <body>'s edge would cut it off.
  const imageObserver =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(
          (seen) => {
            for (const e of seen) {
              if (e.isIntersecting) {
                imagesInView.add(e.target);
                showImage(e.target);
              } else {
                imagesInView.delete(e.target);
              }
            }
          },
          { root: scroller, rootMargin: '300px 0px' },
        )
      : null;

  /** Every thumbnail watched, so ones a live update redrew can be let go. */
  const imagesWatched = new Set();

  /** Starts watching thumbnails drawn since the last call (the page, or blocks a live update redrew). */
  function watchImages() {
    for (const thumb of imagesWatched) {
      if (!thumb.isConnected) {
        imagesWatched.delete(thumb);
        imagesInView.delete(thumb);
        imageObserver?.unobserve(thumb);
      }
    }
    for (const thumb of document.querySelectorAll('.prompt-image[data-image]')) {
      if (imagesWatched.has(thumb)) continue;
      imagesWatched.add(thumb);
      if (imageObserver) imageObserver.observe(thumb);
      else showImage(thumb);
    }
  }

  /** Draws a thumbnail from what is loaded, or asks for its image. */
  function showImage(thumb) {
    if (thumb.classList.contains('loaded') || !thumb.isConnected) return;
    const id = thumb.dataset.image;
    const src = imageCache.get(id);
    if (src) {
      imageCache.delete(id);
      imageCache.set(id, src);
      setThumb(thumb, src);
      return;
    }
    if (imagesAsked.has(id)) return;
    imagesWanted.add(id);
    // Everything that came into view at once goes in one request, so the log is read once for them.
    if (!imageRequestTimer) {
      imageRequestTimer = setTimeout(() => {
        imageRequestTimer = 0;
        const ids = [...imagesWanted];
        imagesWanted = new Set();
        ids.forEach((i) => imagesAsked.add(i));
        // The extension answers at most 48 ids per request.
        for (let i = 0; i < ids.length; i += 48) vscode.postMessage({ command: 'loadImages', ids: ids.slice(i, i + 48) });
      }, 30);
    }
  }

  function setThumb(thumb, src) {
    const img = document.createElement('img');
    img.alt = thumb.getAttribute('aria-label') || 'Image';
    img.addEventListener('error', () => setMissing(thumb), { once: true });
    img.src = src;
    thumb.replaceChildren(img);
    thumb.classList.add('loaded');
  }

  /** An image that cannot be shown: the "[image]" placeholder in its place, as before thumbnails. */
  function setMissing(thumb) {
    const span = document.createElement('span');
    span.className = 'prompt-image-missing';
    span.textContent = '[image]';
    imagesWatched.delete(thumb);
    imagesInView.delete(thumb);
    imageObserver?.unobserve(thumb);
    thumb.replaceWith(span);
  }

  /** Lets go of the least recently shown images past the cap, except ones in view. */
  function trimImages() {
    for (const [id, src] of imageCache) {
      if (imageCache.size <= IMAGE_CACHE_COUNT && imageCacheChars <= IMAGE_CACHE_CHARS) break;
      const thumbs = Array.from(document.querySelectorAll('.prompt-image.loaded')).filter((t) => t.dataset.image === id);
      if (thumbs.some((t) => imagesInView.has(t))) continue;
      imageCache.delete(id);
      imageCacheChars -= src.length;
      for (const t of thumbs) {
        t.classList.remove('loaded');
        t.replaceChildren();
      }
    }
  }

  window.addEventListener('message', (e) => {
    if (e.data?.type !== 'images' || !Array.isArray(e.data.images)) return;
    for (const { id, src } of e.data.images) {
      if (typeof id !== 'string') continue;
      imagesAsked.delete(id);
      const thumbs = Array.from(document.querySelectorAll('.prompt-image[data-image]')).filter((t) => t.dataset.image === id);
      if (typeof src !== 'string' || !src.startsWith('data:image/')) {
        thumbs.forEach(setMissing);
        continue;
      }
      if (!imageCache.has(id)) imageCacheChars += src.length;
      imageCache.delete(id);
      imageCache.set(id, src);
      thumbs.forEach((t) => {
        if (!t.classList.contains('loaded')) setThumb(t, src);
      });
    }
    trimImages();
  });

  // A click on a thumbnail opens its image full size over the page; Escape or a click closes it.
  let imageOverlay = null;
  function closeImage() {
    if (!imageOverlay) return;
    const { box, from } = imageOverlay;
    imageOverlay = null;
    box.remove();
    if (from.isConnected) from.focus();
  }
  document.addEventListener('click', (e) => {
    const thumb = e.target instanceof Element ? e.target.closest('.prompt-image.loaded') : null;
    const img = thumb?.querySelector('img');
    if (!img) return;
    e.preventDefault();
    closeImage();
    const box = document.createElement('div');
    box.className = 'image-overlay';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', `${thumb.getAttribute('aria-label')?.replace(/, open full size$/, '') || 'Image'}, full size. Escape or a click closes it.`);
    box.tabIndex = -1;
    const full = document.createElement('img');
    full.alt = img.alt;
    full.src = img.src;
    box.appendChild(full);
    box.addEventListener('click', closeImage);
    document.body.appendChild(box);
    imageOverlay = { box, from: thumb };
    box.focus();
  });
  // In the capture phase, so the find bar and the menus do not take the same Escape.
  document.addEventListener(
    'keydown',
    (e) => {
      if (imageOverlay && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeImage();
      }
    },
    true,
  );
  watchImages();
  // A page drawn anew comes with the chat's cards as they stand.
  syncAskCards();

  // ---------- Rewind on a prompt (SA-324) ----------

  // Each Claude Code prompt with a record of its own, and each prompt taken into a running turn (SA-408), has a Rewind
  // button in its header row, shown only in a tab that can
  // Chat here (`body.rewind-on`), on hover or focus. While a rewind cannot go it is greyed out, and its tooltip says why.
  // The chat state says which (`rewindOffered`, `rewindWhy`); the buttons drawn since take it too.
  // (rewindState and REWIND_TITLE are declared at the top: the chat state can come before this part of the page runs.)
  function syncRewind(state) {
    if (state) rewindState = { offered: !!state.offered, why: typeof state.why === 'string' ? state.why : '' };
    document.body.classList.toggle('rewind-on', rewindState.offered);
    // aria-disabled rather than disabled: a greyed-out button still shows its tooltip, and the keyboard still reaches it.
    document.querySelectorAll('.msg-rewind').forEach((b) => {
      b.setAttribute('aria-disabled', String(!rewindState.offered || !!rewindState.why));
      b.title = rewindState.why ? `${REWIND_TITLE}: not now. ${rewindState.why}.` : REWIND_TITLE;
    });
  }
  syncRewind();

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button.msg-rewind');
    if (!b || !rewindState.offered || rewindState.why) return;
    const msg = b.closest('.msg.user');
    // The latest prompt the page shows, as Claude Code knows it: a slash command counts too (it has no button), and
    // Claude Code refuses a rewind that names an older one (docs/dev/rewind-and-checkpoints.md section 7, SA-332). A page
    // drawn before entries carried it falls back to the latest Rewind button.
    const known = document.querySelectorAll('.msg.user[data-seen]');
    const shown = document.querySelectorAll('.msg.user .msg-rewind[data-rewind]');
    const seen = known.length ? known[known.length - 1].dataset.seen : shown.length ? shown[shown.length - 1].dataset.rewind : '';
    const prompt = msg?.querySelector('.bubble')?.innerText || '';
    // Its images, by thumbnail id: after a conversation rewind they go back in the box with its text (SA-330).
    const images = msg ? Array.from(msg.querySelectorAll('.prompt-image[data-image]'), (t) => t.dataset.image) : [];
    // Greyed out at once; the next chat state says whether it may be pressed again.
    syncRewind({ offered: true, why: 'A rewind is already under way' });
    // A message taken into a running turn has no file checkpoint of its own (SA-408): Code Only goes back to the prompt
    // that started the turn, which the confirm names by its text (SA-418).
    const midTurn = b.dataset.midTurn === '1';
    const turnPrompt = midTurn ? b.dataset.turnPrompt || '' : '';
    const start = turnPrompt ? Array.from(known).find((m) => m.dataset.seen === turnPrompt) : undefined;
    const turnPromptText = start?.querySelector('.bubble')?.innerText || '';
    vscode.postMessage({ command: 'chatRewind', uuid: b.dataset.rewind, seen, prompt, images, midTurn, turnPrompt, turnPromptText });
  });

  // Fork from here (SA-739), beside Rewind on each prompt with something before it: the extension opens the fork's tab, and
  // reads where it leaves the session and what goes in its box from the log. One that can't be forked at is greyed out.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button.msg-fork');
    if (!b || b.getAttribute('aria-disabled') === 'true' || !document.body.classList.contains('fork-on')) return;
    vscode.postMessage({ command: 'forkFromHere', uuid: b.dataset.fork });
  });

  // ---------- live updates ----------

  // The session's log grew while the tab was open. Only what changed is redrawn, in place, so the scroll position,
  // the message box, the find widget and the blocks the reader opened or closed all stay as they were.
  window.addEventListener('message', (e) => {
    if (e.data?.type === 'update') applyUpdate(e.data);
  });

  /** What the last update sent for each region, so a region that comes back the same is not redrawn. */
  const lastSent = {};
  const changed = (region, html) => {
    if (typeof html !== 'string' || lastSent[region] === html) return false;
    lastSent[region] = html;
    return true;
  };

  function applyUpdate(u) {
    const following = followsEnd();
    const talk = document.querySelector('.conversation');
    const height = talk?.getBoundingClientRect().height;
    const last = u.patch && !following ? lastReply() : undefined;
    const added = u.patch ? patchBlocks(u.patch, u.fromLive) : 0;
    if (u.patch) {
      keepHooksOpen(document.body);
      syncRewind();
      watchImages();
      syncAskCards();
    }

    setText('.hero h1', u.title);
    setText('.topbar-title > span:last-child', u.title);
    document.title = u.title;
    setHtml('.hero .chips', u.chips);
    setText('[data-tool-label]', u.toolLabel);
    setHtml('.strip-stats', u.strip);
    renderStripMode();

    const heroStats = document.getElementById('hero-stats');
    if (heroStats && changed('heroStats', u.heroStats)) {
      const breakdownOpen = heroStats.querySelector('.cost-breakdown')?.open;
      heroStats.innerHTML = u.heroStats;
      const breakdown = heroStats.querySelector('.cost-breakdown');
      if (breakdown && breakdownOpen) breakdown.open = true;
      applyFills(heroStats);
    }

    if (changed('side', u.side)) drawSide(u.side);
    updateCache();

    // Claude's next text or tool call in the same turn is drawn into its last message: nothing is added, but the end moves.
    // The header's own height doesn't count. A card's focused control that the reader could see stays in view.
    if (following) {
      if (added || Math.abs(talk?.getBoundingClientRect().height - height) >= 1) followToEnd(!!focusSeen && focusSeen === liveFocus());
    } else if (added || (last && replyGrew(last))) {
      setNewBelow(true);
    }
    onScroll();
  }

  /** What a reply is made of, in order: its texts and tool calls (question and plan cards among them), and its other rows. */
  function replyPieces(msg) {
    const kinds = ['md', 'tool', 'logged-ask', 'logged-plan'];
    return [...msg.querySelectorAll(':scope > .msg-main > :not(.msg-meta, .tool-group), :scope > .msg-main > .tool-group > .tool')].map((el) => {
      const kind = kinds.find((k) => el.classList.contains(k)) ?? '';
      // A call is known by its tool alone: its input and state can change once its result is in.
      // White space counts as one space: a list is drawn with other line breaks once it has a blank line in it.
      const text = kind === 'md' ? el.textContent.replace(/\s+/g, ' ').trimEnd() : kind === 'tool' ? el.querySelector('.tool-name')?.textContent : '';
      return { el, kind, text };
    });
  }

  /**
   * The last message, when it is a reply: the block it is in, and its pieces. A last block with nothing in it is a reply
   * with none yet: only its thinking is logged, which is hidden, and its first text or tool call goes in that block.
   */
  function lastReply() {
    const block = [...document.querySelectorAll('.conversation > .block')].pop();
    if (block && !block.querySelector(':scope > .msg, :scope > .divider.system')) return { index: block.dataset.block, pieces: [] };
    const msg = [...document.querySelectorAll('.conversation > .block > .msg')].pop();
    return msg?.matches('.assistant') ? { index: msg.parentElement.dataset.block, pieces: replyPieces(msg) } : undefined;
  }

  /**
   * Whether an update added a text or a tool call at the end of `last` (a lastReply from before it), or more of its last
   * text, that the reader can see. All it had must still be there, in order, so neither a result filling in nor another
   * message taking its block counts. Nor does a tool call while tool calls are hidden.
   */
  function replyGrew({ index, pieces }) {
    const msg = document.querySelector(`.conversation > .block[data-block="${index}"] > .msg.assistant`);
    if (!msg) return false;
    const now = replyPieces(msg);
    const end = pieces.length - 1;
    const more = (was, is) => was.kind === 'md' && is.text.length > was.text.length && is.text.startsWith(was.text);
    const kept = pieces.every((p, i) => p.kind === now[i]?.kind && (p.text === now[i].text || (i === end && more(p, now[i]))));
    return kept && now.some((p, i) => p.kind && p.el.getClientRects().length > 0 && (i > end || (i === end && more(pieces[i], p))));
  }

  /** Draws Session details afresh from `html`, keeping what the user had there: expanded lists, the keyboard, and rows held still. */
  function drawSide(html) {
    const sideBody = document.getElementById('side-body');
    if (!sideBody) return;
    // Sections whose "Show more" was clicked stay expanded.
    const expanded = Array.from(sideBody.querySelectorAll('details[data-section]'))
      .filter((d) => !d.querySelector('[data-more]') && d.querySelector('[data-extra]'))
      .map((d) => d.dataset.section);
    // A running subagent redraws the panel every second or so; whatever had the keyboard keeps it.
    const focus = sideFocus(sideBody);
    const held = HELD_SECTIONS
      .map((id) => sideBody.querySelector(`details[data-section="${id}"]`))
      .filter((d) => d && (d.matches(':hover') || d.matches(':focus-within')));
    sideBody.innerHTML = html;
    for (const d of held) holdSection(d, sideBody);
    for (const id of expanded) {
      const d = sideBody.querySelector(`details[data-section="${id}"]`);
      d?.querySelectorAll('[data-extra]').forEach((li) => (li.hidden = false));
      d?.querySelector('[data-more]')?.remove();
    }
    applyFills(sideBody);
    openHandoffs(sideBody);
    wireSections();
    focus?.();
  }

  /** The vault items' HANDOFFs shown whole (SA-437), by item key, so a redraw of Session details keeps them open. */
  const handoffsOpen = new Set();
  function openHandoffs(root) {
    root.querySelectorAll('.side-handoff[data-handoff]').forEach((el) => {
      const open = handoffsOpen.has(el.dataset.handoff);
      el.classList.toggle('open', open);
      const more = el.querySelector('[data-handoff-more]');
      if (more) more.textContent = open ? 'Show less' : 'Show more';
    });
  }
  document.addEventListener('click', (e) => {
    const more = e.target.closest?.('[data-handoff-more]');
    const box = more?.closest('.side-handoff[data-handoff]');
    if (!box) return;
    const key = box.dataset.handoff;
    if (handoffsOpen.has(key)) handoffsOpen.delete(key);
    else handoffsOpen.add(key);
    openHandoffs(box.parentElement);
  });

  /**
   * The ids of the Session details sections that group their rows while some are live (SA-286, SA-290), and so hold
   * still under the pointer (holdSection). Each row there carries a `data-hold` key, from the extension, that finds
   * the same row in a redraw: it does not depend on the group a row is drawn in or on the run id a subagent gets
   * once its log has been read (SA-299).
   */
  const HELD_SECTIONS = ['agents', 'todos'];

  /**
   * While the pointer or the keyboard is in a section of HELD_SECTIONS, a redraw keeps its rows where they are
   * (SA-286, SA-290): the section drawn before stays, each row in it swapped for its redrawn self, so a subagent that
   * finishes stays in the Running group, a to-do that is done stays under In progress, and a new row goes after the
   * last row shown, and nothing moves under the pointer. Once the pointer and the keyboard have left, the section is
   * drawn afresh and the rows take their groups.
   */
  function holdSection(held, root) {
    const fresh = root.querySelector(`details[data-section="${held.dataset.section}"]`);
    if (!fresh) return;
    const keyed = (section) => [...section.querySelectorAll('.side-list > li[data-hold]')].map((li) => [li.dataset.hold, li]);
    const freshRows = new Map(keyed(fresh));
    for (const [key, li] of keyed(held)) {
      const next = freshRows.get(key);
      freshRows.delete(key);
      if (!next) {
        li.remove();
        continue;
      }
      next.hidden = li.hidden;
      next.toggleAttribute('data-extra', li.hasAttribute('data-extra'));
      li.replaceWith(next);
    }
    let last = [...held.querySelectorAll('.side-list > li:not([hidden])')].pop();
    for (const li of freshRows.values()) {
      li.hidden = false;
      li.removeAttribute('data-extra');
      if (last) last.after(li);
      else held.querySelector('.side-list')?.append(li);
      last = li;
    }
    held.querySelectorAll('.side-group').forEach((g) => {
      const n = g.querySelector('.side-group-head span');
      if (n) n.textContent = String(g.querySelectorAll('.side-list > li').length);
    });
    held.querySelector('summary')?.replaceWith(fresh.querySelector('summary'));
    const hidden = held.querySelectorAll('li[data-extra][hidden]').length;
    const more = held.querySelector('[data-more]');
    if (more && hidden) more.textContent = `Show ${hidden} more`;
    else more?.remove();
    fresh.replaceWith(held);
    if (!held.dataset.holds) {
      held.dataset.holds = '1';
      const release = () =>
        setTimeout(() => {
          if (held.isConnected && typeof lastSent.side === 'string' && !held.matches(':hover') && !held.matches(':focus-within')) drawSide(lastSent.side);
        }, 0);
      held.addEventListener('pointerleave', release);
      held.addEventListener('focusout', release);
    }
  }

  /**
   * Notes which element in `root` has the keyboard, by what it does (data-cmd and data-arg, the nth of the same) or,
   * for a section heading, by its section, and returns a function that focuses the same element once `root` has been
   * drawn again. Undefined when nothing in `root` has the keyboard.
   */
  function sideFocus(root) {
    const el = document.activeElement;
    if (!el || el === root || !root.contains(el)) return undefined;
    const { cmd, arg } = el.dataset || {};
    if (cmd) {
      const same = (r) => [...r.querySelectorAll('[data-cmd]')].filter((b) => b.dataset.cmd === cmd && b.dataset.arg === arg);
      const index = same(root).indexOf(el);
      return () => {
        const again = same(root);
        (again[index] || again[0])?.focus({ preventScroll: true });
      };
    }
    const section = el.tagName === 'SUMMARY' ? el.parentElement?.dataset.section : undefined;
    if (section) {
      return () => root.querySelector(`details[data-section="${CSS.escape(section)}"] > summary`)?.focus({ preventScroll: true });
    }
    return undefined;
  }

  /**
   * A question Claude asked that the log has no answer for yet would show twice while the chat's own card for it waits:
   * in the transcript and in the chat below it. The transcript's is hidden then, so the waiting card stands right below
   * the text that asks it (SA-227). Once answered and logged, the chat's card goes and the transcript's shows the answers.
   */
  function syncAskCards() {
    // A plan waiting for approval is handled the same way (SA-228).
    const waiting = new Set([...document.querySelectorAll('#chat-live .chat-permission[data-tool-use]')].map((c) => c.dataset.toolUse));
    document.querySelectorAll('.conversation .logged-ask[data-ask-call], .conversation .logged-plan[data-ask-call]').forEach((c) => {
      c.hidden = waiting.has(c.dataset.askCall);
    });
  }

  /**
   * Replaces the blocks that changed and adds the new ones; returns how many messages were added. Those of `fromLive`
   * (block indexes) take the place of Chat here's pending ones, so they appear without the entrance animation.
   */
  function patchBlocks(patch, fromLive = []) {
    const conv = document.querySelector('.conversation');
    if (!conv) return 0;
    const hitAt = findBar && currentHitAt();
    let added = 0;
    for (const { index, html } of patch.blocks) {
      const block = document.createElement('div');
      block.className = 'block';
      block.dataset.block = String(index);
      block.innerHTML = html;
      if (findBar) markHits(highlight, block);
      const old = conv.querySelector(`:scope > .block[data-block="${index}"]`);
      if (old) {
        keepTouched(old, block);
        old.replaceWith(block);
      } else {
        // Blocks arrive in order, so a new one goes after every block before it.
        const next = Array.from(conv.querySelectorAll(':scope > .block')).find((b) => Number(b.dataset.block) > index);
        conv.insertBefore(block, next ?? conv.querySelector(':scope > .empty'));
        block.querySelectorAll('.msg').forEach((m) => {
          if (!fromLive.includes(index)) m.classList.add('new');
          added++;
        });
      }
    }
    conv.querySelectorAll(':scope > .block').forEach((b) => {
      if (Number(b.dataset.block) >= patch.length) b.remove();
    });
    if (conv.querySelector(':scope > .block > *')) conv.querySelector(':scope > .empty')?.remove();

    if (findBar) recountHits(conv, hitAt);

    // The entrance animation is for messages that arrived since the page was drawn; remember how many there are now.
    saved.seen = { key: document.body.dataset.session, count: conv.querySelectorAll('.msg').length };
    vscode.setState({ ...saved });
    return added;
  }

  /** Carries over the open state of the blocks the reader opened or closed, matched by their order in the message. */
  function keepTouched(from, to) {
    const before = from.querySelectorAll('details');
    const after = to.querySelectorAll('details');
    before.forEach((d, i) => {
      if ('touched' in d.dataset && after[i]) {
        after[i].open = d.open;
        after[i].dataset.touched = '';
      }
    });
  }

  function setText(selector, text) {
    const el = document.querySelector(selector);
    if (el && typeof text === 'string' && el.textContent !== text) el.textContent = text;
  }

  function setHtml(selector, html) {
    const el = document.querySelector(selector);
    if (el && changed(selector, html)) el.innerHTML = html;
  }
})();
