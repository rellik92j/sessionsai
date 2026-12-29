// The tooltips of all three webviews (SA-289). Pages keep writing `title`, as they always have; this module takes each
// one over as it appears (at load, and when a live update or a script adds or changes one later), moves the text to
// `data-tip`, and removes `title`, so Chromium never shows its own. Chromium places a native tooltip a fixed few pixels
// from the pointer's hotspot, so a large pointer hides its first lines, and it closes as soon as the pointer moves.
// This one behaves like VS Code's own hover instead: it opens below its element after `workbench.hover.delay` (above
// only when there is no room below), stays put while the pointer is on the element or on the tooltip, closes 200 ms
// after the pointer leaves both, and shows for focus moved with the keyboard (Tab, the arrows) too. Any key, a click,
// the window losing focus, or its element moving (a scroll, or the page redrawn around it) closes it.
//
// What `title` gave screen readers is kept: the text becomes the element's `aria-label` where `title` was its name, and
// its `aria-description` where it was a description (see `ariaKind`). docs/dev/tooltips.md has the rule for new UI.
//
// The pure parts (`ariaKind`, `place`, `linesIn`, `opensOnFocus`, `moved`) have no DOM, so test/tooltip.test.js requires
// this file as a module; the page loads it before its own script, as `window.SessionsTooltip`, and calls `install()`.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    root.SessionsTooltip = factory();
    // Loaded at the end of <body>, before the page's own script: everything drawn so far is taken over at once.
    if (root.document && root.document.body) root.SessionsTooltip.install(root.document, root);
  }
})(typeof self !== 'undefined' ? self : this, function () {
  /** How long the pointer rests before a tooltip opens, when the page does not pass VS Code's `workbench.hover.delay`. */
  const DEFAULT_DELAY = 500;
  /** The grace after the pointer leaves the element and the tooltip, and the window in which the next one opens at once. */
  const GRACE = 200;
  /** The gap between the element and the tooltip, and the least room kept between the tooltip and the view's edges. */
  const GAP = 4;
  const MARGIN = 8;
  /** Up to this width a tooltip lines up with its element's left edge; past it, with the pointer (a row, a long line). */
  const WIDE = 240;
  /** How often an open tooltip checks that its element has not moved from under it (a reply finishing, a row added). */
  const ANCHOR_CHECK = 150;
  /**
   * The keys that move the focus to go somewhere, as Tab does or the arrows do in a list: focus they bring shows the
   * element's tooltip. Other keys can move the focus too, but as a side effect: Escape closing a list puts it back on
   * the list's button, and Enter picking an entry does the same. The person did not go to that button to read about
   * it, and the tooltip would open where the list just was, over what they reach for next (SA-303).
   */
  const NAV_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

  /** Whether focus that key `key` brought (KeyboardEvent.key) opens its element's tooltip. */
  const opensOnFocus = (key) => NAV_KEYS.has(key);

  /** Whether an element has moved since its tooltip opened, from `at` to `now` (each `{ left, top }`, in px). */
  const moved = (at, now) => Math.abs(now.left - at.left) > 1 || Math.abs(now.top - at.top) > 1;

  // Roles whose accessible name comes from their content (ARIA 1.2), and the HTML elements that have one of them.
  const CONTENT_ROLES = new Set([
    'button', 'cell', 'checkbox', 'columnheader', 'gridcell', 'heading', 'link', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'radio', 'row', 'rowheader', 'switch', 'tab', 'tooltip', 'treeitem',
  ]);
  const CONTENT_TAGS = new Set(['button', 'summary', 'option', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'tr']);
  const FIELD_TAGS = new Set(['input', 'textarea', 'select']);
  const BUTTON_INPUTS = new Set(['button', 'submit', 'reset']);
  // Roles Chromium names from `title` when nothing else names them: controls, images and fields. Every other role (a
  // span or div's generic, `time`, a paragraph, a list item) is not named from it: Chromium reads the title as the
  // element's description, with its name left empty, so the takeover does the same.
  const TITLE_NAMED_ROLES = new Set([
    ...CONTENT_ROLES, 'img', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton',
  ]);

  /** Whether Chromium would name `e` from its title when nothing else names it (see TITLE_NAMED_ROLES). */
  function namedFromTitle(e) {
    const tag = e.tag;
    const role = (e.role || '').trim().split(/\s+/)[0] || '';
    if (role) return TITLE_NAMED_ROLES.has(role);
    return CONTENT_TAGS.has(tag) || FIELD_TAGS.has(tag) || tag === 'img' || (tag === 'a' && !!e.href);
  }

  /**
   * What a `title` was to assistive technology, so the takeover can say the same with ARIA: 'label' where it was the
   * element's accessible name (nothing else names it, and its role is one Chromium names from a title), 'description'
   * where something else names it or its role is not named from a title (generic text, a date), and 'none' where the
   * author's own description wins over a title anyway.
   *
   * An icon inside a control named from its content (an icon-only button's icon) is the one exception to the role
   * rule: Chromium builds the control's name from the icon's title, so an `aria-label` on the icon keeps that name.
   *
   * One deliberate difference from Chromium: an icon-only button. Chromium names it by its icon font's glyph (a
   * private-use character from CSS `content`), which is no name to a person, and so reads its title as a description.
   * Here the title is its name, which is what the title was for (the user's choice).
   *
   * `e` describes the element as it stands without anything this module added: `tag` (lower case), `role` (the role
   * attribute, if any), `type` (an input's), `href` (an `a` that has one), `ariaLabel`/`labelledBy` (non-empty),
   * `described` (aria-describedby or aria-description present), `alt` (an img's non-empty alt), `labelled` (a field a
   * `<label>` names), `value` (a button input's value), `content` (whether its content gives a name: text, or a
   * descendant that has a name of its own) and `inNamed` (it is inside a button, link or label, whose name is built
   * from the content of everything in it).
   */
  function ariaKind(e) {
    const tag = e.tag;
    const role = (e.role || '').trim().split(/\s+/)[0] || '';
    let named = !!(e.ariaLabel || e.labelledBy);
    if (!named && tag === 'img' && e.alt) named = true;
    if (!named && FIELD_TAGS.has(tag)) {
      named = tag === 'input' && BUTTON_INPUTS.has(e.type || '') ? !!e.value : !!e.labelled;
    } else if (!named && e.content) {
      const fromContent = role ? CONTENT_ROLES.has(role) : CONTENT_TAGS.has(tag) || (tag === 'a' && !!e.href);
      if (fromContent) named = true;
    }
    // Text inside something named by its content (a figure in a button): that name is built from the text, not the
    // title, and an aria-label here would replace the text in it. The title can only have described it.
    if (!named && e.content && e.inNamed) named = true;
    // Nothing names it: the title did, where its role is one named from a title, or it is an icon in such a control.
    if (!named && (namedFromTitle(e) || e.inNamed)) return 'label';
    return e.described ? 'none' : 'description';
  }

  /** Whether `el` is inside an element whose accessible name is built from its content (a button, a link, a label). */
  function insideNamedByContent(el) {
    for (let a = el.parentElement; a && a.tagName !== 'BODY'; a = a.parentElement) {
      if ((a.getAttribute('aria-label') || '').trim() || (a.getAttribute('aria-labelledby') || '').trim()) return false;
      const tag = a.tagName.toLowerCase();
      const role = (a.getAttribute('role') || '').trim().split(/\s+/)[0];
      if (role ? CONTENT_ROLES.has(role) : CONTENT_TAGS.has(tag) || tag === 'label' || (tag === 'a' && a.hasAttribute('href'))) return true;
    }
    return false;
  }

  /**
   * Where a tooltip goes, in viewport pixels: below `anchor` (a DOMRect-like box), lined up with its left edge, or with
   * `pointerX` + 10 for an element wider than WIDE (VS Code's "mouse" placement, for rows). Above it only when it would
   * cross the bottom of `view` and fits above; when it fits on neither side, on the side with more room. Kept MARGIN
   * inside the view.
   *
   * Kept inside, it may have less than GAP to `anchor`, or lie over it, where it would take the click meant for it.
   * `room`, there only when it lies over it, is the height that side has, for the caller to shorten the tooltip to and
   * place it again.
   */
  function place(anchor, tip, view, pointerX) {
    const wide = anchor.width > WIDE && typeof pointerX === 'number';
    let left = wide ? pointerX + 10 : anchor.left;
    left = Math.max(MARGIN, Math.min(left, view.width - MARGIN - tip.width));
    const below = anchor.bottom + GAP;
    const above = anchor.top - GAP - tip.height;
    let top = below;
    let side = 'below';
    if (below + tip.height > view.height - MARGIN) {
      if (above >= MARGIN || anchor.top > view.height - anchor.bottom) {
        top = above;
        side = 'above';
      }
    }
    top = Math.round(Math.max(MARGIN, Math.min(top, view.height - MARGIN - tip.height)));
    const at = { left: Math.round(left), top, side };
    if (top >= anchor.bottom || top + tip.height <= anchor.top) return at;
    return { ...at, room: side === 'above' ? anchor.top - GAP - MARGIN : view.height - MARGIN - below };
  }

  /** How many whole lines of `line` px fit in `room`, with `frame` px of padding and border around them. */
  const linesIn = (room, line, frame) => Math.max(0, Math.floor((room - frame) / line));

  /** The facts `ariaKind` needs about a live element, leaving out the ARIA this module set on it. */
  function describe(el) {
    const mine = el.getAttribute('data-tip-aria');
    const ariaLabel = mine === 'label' ? '' : (el.getAttribute('aria-label') || '').trim();
    const described = mine === 'description' ? false : el.hasAttribute('aria-describedby') || el.hasAttribute('aria-description');
    const tag = el.tagName.toLowerCase();
    let labelled = false;
    if (FIELD_TAGS.has(tag)) labelled = !!(el.labels && el.labels.length);
    const content =
      !!(el.textContent || '').trim() ||
      // A descendant with a name of its own names its parent too. Not taken over yet, it still has its `title`.
      !!el.querySelector(
        '[aria-label]:not([aria-hidden="true"]), [title]:not([aria-hidden="true"]), [data-tip]:not([aria-hidden="true"]), img[alt]:not([alt=""])',
      );
    return {
      tag,
      role: el.getAttribute('role') || '',
      type: (el.getAttribute('type') || '').toLowerCase(),
      href: el.hasAttribute('href'),
      ariaLabel: !!ariaLabel,
      labelledBy: !!(el.getAttribute('aria-labelledby') || '').trim(),
      described,
      alt: tag === 'img' && !!(el.getAttribute('alt') || '').trim(),
      labelled,
      value: !!(el.getAttribute('value') || '').trim(),
      content,
      inNamed: insideNamedByContent(el),
    };
  }

  /** Takes back what this module set on `el`'s ARIA, if the author has not changed it since. */
  function dropAria(el) {
    const mine = el.getAttribute('data-tip-aria');
    const tip = el.getAttribute('data-tip');
    if (mine === 'label' && el.getAttribute('aria-label') === tip) el.removeAttribute('aria-label');
    if (mine === 'description' && el.getAttribute('aria-description') === tip) el.removeAttribute('aria-description');
    el.removeAttribute('data-tip-aria');
  }

  /** Sets `el`'s tooltip to `text`, or clears it for an empty one, with the ARIA that goes with it. */
  function setTip(el, text) {
    const mine = el.getAttribute('data-tip-aria');
    // An author who has since set the attribute this module wrote owns it now.
    if (mine === 'label' && el.getAttribute('aria-label') !== el.getAttribute('data-tip')) el.removeAttribute('data-tip-aria');
    if (mine === 'description' && el.getAttribute('aria-description') !== el.getAttribute('data-tip')) el.removeAttribute('data-tip-aria');
    dropAria(el);
    if (!text) {
      el.removeAttribute('data-tip');
      return;
    }
    el.setAttribute('data-tip', text);
    const kind = ariaKind(describe(el));
    if (kind === 'label') el.setAttribute('aria-label', text);
    else if (kind === 'description') el.setAttribute('aria-description', text);
    if (kind !== 'none') el.setAttribute('data-tip-aria', kind);
  }

  /** Moves `el`'s `title` to its tooltip. `<title>` in the head is not an attribute and is never touched. */
  function adopt(el) {
    if (!el.hasAttribute('title') || el.namespaceURI === 'http://www.w3.org/2000/svg') return;
    const text = el.getAttribute('title');
    el.removeAttribute('title');
    setTip(el, text);
  }

  function adoptWithin(node) {
    if (node.nodeType !== 1) return;
    adopt(node);
    for (const el of node.querySelectorAll('[title]')) adopt(el);
  }

  /**
   * Starts the tooltips on this page: takes over every `title` now and from here on, and shows them. The delay comes
   * from `data-hover-delay` on `<body>` (VS Code's `workbench.hover.delay`). Returns the module's controls, which the
   * e2e tests use: `pause()` puts every title back as it was and stops taking them over, `resume()` takes them over
   * again, and `shown()` says which element's tooltip is open.
   */
  function install(doc = document, win = window) {
    if (win.__sessionsTooltip) return win.__sessionsTooltip;
    const body = doc.body;
    const delayAttr = Number(body && body.dataset.hoverDelay);
    const delay = Number.isFinite(delayAttr) && delayAttr >= 0 ? delayAttr : DEFAULT_DELAY;

    const tip = doc.createElement('div');
    tip.className = 'sessions-tip';
    tip.setAttribute('role', 'tooltip');
    // The text is on the element already, as its name or description; a screen reader would read it twice.
    tip.setAttribute('aria-hidden', 'true');
    tip.hidden = true;
    // Outside <body>, which a page may zoom: the tooltip is placed in viewport pixels.
    doc.documentElement.appendChild(tip);

    let current = null; // the element whose tooltip shows
    let anchorAt = null; // where it was when its tooltip opened
    let byFocus = false; // shown for keyboard focus, not the pointer
    let pending = null; // { el, timer, byFocus }
    let hideTimer = 0;
    let hiddenAt = 0;
    let pointer = null; // { x, y } last seen
    let over = null; // the [data-tip] element under the pointer
    let onTip = false;
    // After a click or a key, no pointer tooltip until the pointer moves. Nor on a page that loads (or redraws) under a
    // pointer resting where it was: Chromium tells the page what is under it, but nobody pointed at it.
    let quiet = true;
    let lastInput = 'pointer';
    let lastKey = '';
    let anchorTimer = 0;
    let paused = false;

    const anchorOf = (target) => {
      if (!target || target.nodeType !== 1 || tip.contains(target)) return null;
      return target.closest('[data-tip]');
    };

    function cancelPending() {
      if (pending) clearTimeout(pending.timer);
      pending = null;
    }

    function cancelHide() {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }

    function hide() {
      cancelHide();
      clearInterval(anchorTimer);
      anchorTimer = 0;
      if (!current) return;
      current = null;
      byFocus = false;
      onTip = false;
      tip.hidden = true;
      tip.classList.remove('instant');
      hiddenAt = Date.now();
    }

    function show(el, focus) {
      cancelPending();
      cancelHide();
      const text = el.getAttribute('data-tip');
      if (!text || !el.isConnected) return hide();
      const instant = current !== null || Date.now() - hiddenAt < GRACE;
      current = el;
      byFocus = focus;
      tip.textContent = text;
      tip.classList.toggle('instant', instant);
      const zoom = parseFloat((body && body.style.zoom) || '') || 1;
      tip.style.zoom = String(zoom);
      tip.style.left = '0px';
      tip.style.top = '0px';
      tip.classList.remove('short', 'over');
      tip.style.maxHeight = '';
      tip.hidden = false;
      tip.scrollTop = 0;
      const r = el.getBoundingClientRect();
      anchorAt = { left: r.left, top: r.top };
      const placed = () => place(r, tip.getBoundingClientRect(), { width: win.innerWidth, height: win.innerHeight }, focus || !pointer ? undefined : pointer.x);
      let at = placed();
      if (at.room !== undefined) {
        // Shortened to the lines that fit beside the element, the last one ending in "…". With no room for even one (an
        // element about as tall as the view), it stays over the element.
        const s = win.getComputedStyle(tip);
        const px = (...names) => names.reduce((sum, n) => sum + parseFloat(s[n]), 0);
        const lines = linesIn(at.room / zoom, px('lineHeight'), px('paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'));
        tip.style.setProperty('--lines', String(lines));
        tip.classList.add(lines ? 'short' : 'over');
        at = placed();
      }
      // Positions inside a zoomed box are multiplied by its zoom.
      tip.style.left = `${at.left / zoom}px`;
      tip.style.top = `${at.top / zoom}px`;
      tip.dataset.side = at.side;
      // Placed once, it stays put. If its element moves (the page redrawn around it, with no scroll), it would cover
      // whatever moved in under it, the element itself included, and a click there would land on the tooltip.
      clearInterval(anchorTimer);
      anchorTimer = setInterval(anchorMoved, ANCHOR_CHECK);
    }

    // The "…" of a shortened tooltip hides the end of its line, so the first scroll takes it away and keeps the height:
    // the line count goes past any tooltip's. The class stays, since without it `display` changes, and Chromium then
    // stops the scroll under way (a drag of the scroll bar, a selection) at its first step. `show` resets both.
    tip.addEventListener('scroll', () => {
      if (!tip.scrollTop || tip.style.maxHeight || !tip.classList.contains('short')) return;
      tip.style.maxHeight = win.getComputedStyle(tip).height;
      tip.style.setProperty('--lines', '9999');
    });

    /** Closes the tooltip if its element has gone or moved since it opened. */
    function anchorMoved() {
      if (!current || !anchorAt) return;
      if (!current.isConnected || moved(anchorAt, current.getBoundingClientRect())) hide();
    }

    function schedule(el, focus) {
      if (pending && pending.el === el && pending.byFocus === focus) return;
      cancelPending();
      const wait = current !== null || Date.now() - hiddenAt < GRACE ? 0 : delay;
      pending = { el, byFocus: focus, timer: setTimeout(() => show(el, focus), wait) };
    }

    /** The pointer has left the element and the tooltip: close after the grace, unless it comes back. */
    function leaveSoon() {
      if (hideTimer || !current || byFocus) return;
      hideTimer = setTimeout(() => {
        hideTimer = 0;
        hide();
        if (over && !quiet) schedule(over, false);
      }, GRACE);
    }

    function track(target) {
      onTip = !!target && target.nodeType === 1 && tip.contains(target);
      over = anchorOf(target);
      if (current && (onTip || over === current)) {
        cancelHide();
        cancelPending();
        return;
      }
      if (current && !byFocus) leaveSoon();
      if (pending && !pending.byFocus && pending.el !== over) cancelPending();
      // With one open, the next opens when this one closes (leaveSoon), at once.
      if (!current && over && !quiet) schedule(over, false);
    }

    win.addEventListener(
      'pointermove',
      (e) => {
        if (e.pointerType === 'touch') return;
        const moved = !pointer || pointer.x !== e.clientX || pointer.y !== e.clientY;
        pointer = { x: e.clientX, y: e.clientY };
        if (moved) {
          quiet = false;
          lastInput = 'pointer';
        }
        track(e.target);
      },
      true,
    );
    win.addEventListener(
      'pointerover',
      (e) => {
        if (e.pointerType === 'touch') return;
        track(e.target);
      },
      true,
    );
    // The pointer leaving the page (out of the webview, onto the rest of VS Code) is an `out` with nowhere it went to.
    const leftPage = (e) => {
      if (e.relatedTarget || e.pointerType === 'touch') return;
      over = null;
      onTip = false;
      cancelPending();
      if (current && !byFocus) leaveSoon();
    };
    win.addEventListener('pointerout', leftPage, true);
    win.addEventListener('mouseout', leftPage, true);
    doc.documentElement.addEventListener('pointerleave', leftPage);
    // Capture on the window, so it runs before anything that stops the event: a click closes the tooltip, unless it
    // is in the tooltip itself (selecting its text).
    win.addEventListener(
      'pointerdown',
      (e) => {
        lastInput = 'pointer';
        if (tip.contains(e.target)) return;
        cancelPending();
        hide();
        quiet = true;
      },
      true,
    );
    // Any key closes it and still does what it does on the page (Escape still clears a search or closes a menu).
    win.addEventListener(
      'keydown',
      (e) => {
        lastInput = 'key';
        lastKey = e.key;
        cancelPending();
        hide();
        quiet = true;
      },
      true,
    );
    doc.addEventListener(
      'focusin',
      (e) => {
        const el = e.target;
        if (lastInput !== 'key' || !opensOnFocus(lastKey) || !el || el.nodeType !== 1 || !el.hasAttribute('data-tip')) return;
        let visible = true;
        try {
          visible = el.matches(':focus-visible');
        } catch {}
        if (visible) schedule(el, true);
      },
      true,
    );
    doc.addEventListener(
      'focusout',
      (e) => {
        if (pending && pending.byFocus && pending.el === e.target) cancelPending();
        if (current === e.target && byFocus) hide();
      },
      true,
    );
    // A scroll that moves the element closes its tooltip; one elsewhere (a chat streaming into the transcript while the
    // pointer rests on the top bar) does not.
    doc.addEventListener(
      'scroll',
      anchorMoved,
      true,
    );
    win.addEventListener('blur', () => {
      cancelPending();
      hide();
    });

    const observer = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes') {
          if (r.target.hasAttribute('title')) adopt(r.target);
        } else {
          for (const n of r.addedNodes) adoptWithin(n);
        }
      }
      if (current) {
        if (!current.isConnected) hide();
        else if (!tip.hidden && tip.textContent !== current.getAttribute('data-tip')) {
          const text = current.getAttribute('data-tip');
          if (text) tip.textContent = text;
          else hide();
        }
      }
      if (pending && !pending.el.isConnected) cancelPending();
    });
    const observe = () => observer.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });

    function start() {
      adoptWithin(doc.body || doc.documentElement);
      observe();
    }

    const api = {
      /** The element whose tooltip is open, or null. */
      shown: () => current,
      /** The open tooltip's element. */
      element: tip,
      /** Puts every `title` back as the page wrote it and stops taking them over (for the e2e accessibility check). */
      pause() {
        if (paused) return;
        paused = true;
        observer.disconnect();
        cancelPending();
        hide();
        for (const el of doc.querySelectorAll('[data-tip]')) {
          const text = el.getAttribute('data-tip');
          setTip(el, '');
          el.setAttribute('title', text);
        }
      },
      /** Takes the titles over again after `pause()`. */
      resume() {
        if (!paused) return;
        paused = false;
        start();
      },
    };
    start();
    win.__sessionsTooltip = api;
    return api;
  }

  return { ariaKind, place, linesIn, opensOnFocus, moved, install, DEFAULT_DELAY, GRACE, GAP, MARGIN, WIDE };
});
