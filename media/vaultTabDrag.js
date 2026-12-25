// Dragging a card of the agent vault's editor tab to another status column (SA-518), or to another place in its own
// (SA-527). Pointer events, not HTML5 drag and drop: a redraw can't lose the event that ends the drag, and the e2e tests
// drive the real thing. The picture under the pointer, scrolling at the edges and Escape are then ours to do.
//
// `edgeScroll`, `dragger` and `cardMoves` have no DOM, so test/vaultTabDrag.test.js requires this file as a module; the
// page loads it before vaultTab.js, as `window.SessionsVaultTabDrag`, and calls `install()` and `cardMoves()`.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsVaultTabDrag = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  /** How far the pointer moves before a press is a drag, in px; up to it, the press is a click. */
  const SLOP = 5;
  /** How near an edge the cards scroll, in px, and how fast at the edge itself, in px a second. */
  const EDGE = 40;
  const SPEED = 900;
  /** The cards stop scrolling this long after the pointer last moved: the page isn't told when it leaves. */
  const REST = 1500;
  /** A card ranked from the keyboard is saved this long after the last press, if Alt is still down, in ms. */
  const PRESSES_END = 1000;

  /** How fast to scroll for a pointer at `at` between two edges: from -1 to 1, and 0 away from both. */
  const pull = (at, from, to) => (at > to - EDGE ? Math.min(1, (at - to + EDGE) / EDGE) : at < from + EDGE ? -Math.min(1, (from + EDGE - at) / EDGE) : 0);

  /**
   * Which way the cards scroll for a pointer at `{ x, y }`, each way from -1 to 1. `box` is where they show: `left`,
   * `right`, `head` (the top of the columns' headings), `top` (where the cards start, under them) and `bottom`. On the
   * headings they scroll sideways only, since a heading takes a drop itself; above them, not at all.
   */
  function edgeScroll({ x, y }, box) {
    if (y < box.head) return { x: 0, y: 0 };
    return { x: pull(x, box.left, box.right), y: y < box.top ? 0 : pull(y, box.top, box.bottom) };
  }

  /**
   * One drag at a time, from the pointer events it is given. `view` does what they mean:
   * - `lift(card, point)`: a drag starts; false when that card can't be dragged now.
   * - `follow(point)`: the pointer moved.
   * - `aim(point)`: returns what a drop there would land on, or null, and marks it. Also asked every frame, since the
   *   cards can scroll under a pointer held still.
   * - `box()`, `scrollBy(x, y)`: as `edgeScroll` takes it, and scrolls the cards.
   * - `end(target)`: the drag is over; null when it was cancelled or let go where nothing takes it.
   */
  function dragger(view, { frame = requestAnimationFrame, now = () => performance.now() } = {}) {
    /** The press that is or can become a drag: `{ card, id, x, y }`. */
    let press = null;
    /** Where the pointer is during a drag, otherwise null. */
    let at = null;
    let movedAt = 0;
    let drawnAt = 0;

    function finish(target) {
      const dragged = !!at;
      press = null;
      at = null;
      if (dragged) view.end(target);
    }

    function tick() {
      if (!at) return;
      const t = now();
      const ms = Math.min(t - drawnAt, 50);
      drawnAt = t;
      if (t - movedAt < REST) {
        const to = edgeScroll(at, view.box());
        const px = (way) => way && Math.sign(way) * Math.max(1, Math.round((Math.abs(way) * SPEED * ms) / 1000));
        if (to.x || to.y) view.scrollBy(px(to.x), px(to.y));
      }
      view.aim(at);
      frame(tick);
    }

    return {
      active: () => !!at,
      cancel: () => finish(null),
      /** A button went down on `card`, or on something that is none (null). */
      down(e, card) {
        // One during a drag means its release was never seen.
        finish(null);
        if (card && e.button === 0 && !e.ctrlKey && e.pointerType !== 'touch') press = { card, id: e.pointerId, x: e.clientX, y: e.clientY };
      },
      move(e) {
        if (!press || e.pointerId !== press.id) return;
        // Let go outside the page, which is not told until the pointer is back.
        if (!(e.buttons & 1)) return finish(null);
        const point = { x: e.clientX, y: e.clientY };
        const starts = !at;
        if (starts) {
          if (Math.hypot(point.x - press.x, point.y - press.y) <= SLOP) return;
          if (!view.lift(press.card, press)) {
            press = null;
            return;
          }
        }
        at = point;
        movedAt = now();
        view.follow(point);
        view.aim(point);
        if (starts) {
          drawnAt = movedAt;
          frame(tick);
        }
      },
      up(e) {
        if (!press || e.pointerId !== press.id) return;
        finish(at && view.aim({ x: e.clientX, y: e.clientY }));
      },
      /** The browser took the pointer for something else, such as scrolling with a pen. */
      lost(e) {
        if (press && e.pointerId === press.id) finish(null);
      },
    };
  }

  /**
   * The cards moved to another column or place and not saved yet, and the host's messages, which wait while `dragging()`
   * and then go to `receive(msg)` in the order they came. None of it is in the page's saved state: a page that loads again
   * shows what is on disk.
   *
   * A card ranked from the keyboard (SA-527) waits here for the presses to end (`press`, `flush`), and for its own write
   * still running, if any. Then `rank(key, { id, to, root, next, shown })` is to save it at `next`, with `start`, or to
   * `drop` it. When another card is moved meanwhile, it waits for neither (`id` is then its running write): the host makes
   * the writes in the order they are asked for, so that has to be the order of the moves, which is how they are drawn.
   */
  function cardMoves({ dragging, receive, rank, later = (fn, ms) => setTimeout(fn, ms), stop = (timer) => clearTimeout(timer) }) {
    /**
     * key -> `{ id, to, root, place, next, shown, due }`: the name of the last write asked for (none before the first), the
     * column's status, the folder of the card's vault, and where the write ranks it, if it does: `{ after }` or `{ before }`.
     * `next` is where presses since have put it, `shown` the cards that showed beside it then, and `due` once they have
     * ended. At most one card has a `next`, and it is the last of them.
     */
    const saving = new Map();
    let waiting = [];
    let last = 0;
    /** The card the keyboard moves now, and the timer that ends it. */
    let pressed;
    let timer;

    /** Saves the ranks whose presses have ended, but for a card that is still being written. */
    function saveDue() {
      for (const [key, m] of [...saving]) if (m.due && !m.id) rank(key, m);
    }

    /** Another card than `key` is moved: the one that waits is saved before it. */
    function saveOthers(key) {
      for (const [k, m] of [...saving]) if (k !== key && m.next) rank(k, m);
    }

    function flush() {
      stop(timer);
      const m = saving.get(pressed);
      pressed = undefined;
      if (!m?.next) return;
      m.due = true;
      saveDue();
    }

    return {
      saving: (key) => saving.has(key),
      /** The column each one goes in: key -> status. */
      columns: () => new Map([...saving].map(([key, m]) => [key, m.to])),
      /** Where each one that was ranked goes: key -> place, the one moved last at the end. */
      places: () => new Map([...saving].map(([key, m]) => [key, m.next ?? m.place]).filter(([, place]) => place)),
      /** Marks a card as being saved, and returns the write's name, which no earlier page of this tab has used. */
      start(key, to, root, place) {
        saveOthers(key);
        last = Math.max(last + 1, Date.now());
        const id = String(last);
        saving.set(key, { id, to, root, place });
        return id;
      },
      /** The keyboard moved a card to `place` in the column `to`, among the cards `shown`. It is saved once the presses end. */
      press(key, to, root, place, shown = []) {
        saveOthers(key);
        const m = saving.get(key) ?? { to, root };
        saving.delete(key);
        saving.set(key, { ...m, next: place, shown: new Set([...(m.next ? m.shown : []), ...shown]), due: false });
        pressed = key;
        stop(timer);
        timer = later(flush, PRESSES_END);
      },
      /** The presses are over: Alt was let go, or the page lost the keyboard. */
      flush,
      /** The card is where it was: nothing is to be saved. */
      drop: (key) => saving.delete(key),
      /** The write `id` is over: whether the card was marked for it. Presses since are for nothing if it failed. */
      over(key, id, ok = true) {
        const m = saving.get(key);
        if (!m?.id || m.id !== id) return false;
        if (ok && m.next) Object.assign(m, { id: undefined, place: undefined });
        else saving.delete(key);
        return true;
      },
      /** The vault in `root` is the one that shows: a card of another one is no longer marked. */
      keep(root) {
        for (const [key, m] of saving) if (m.root !== root) saving.delete(key);
      },
      message(msg) {
        if (dragging()) {
          waiting.push(msg);
          return;
        }
        receive(msg);
        saveDue();
      },
      /** The drag is over. */
      release() {
        const messages = waiting;
        waiting = [];
        messages.forEach(receive);
        saveDue();
      },
    };
  }

  /**
   * Makes the cards in `list` draggable to a column: a `.cell` or its `.col-head`, each with `data-column`. In its own
   * column's cell a card is ranked, and a line shows where it would land.
   * - `takes(key)`: how the columns take the card, as a function of a column's status and its lane's project (undefined
   *   for a heading, or with one lane): 'drop', 'own' for the one it is in, or 'none'. Null when it can't be dragged now.
   * - `rankOver(key, over)`: where a drop on the card `over` of the same cell ranks it, as vaultTabRows.js `rankAt` has it.
   * - `ended(key, status, place)`: the drag is over, with nothing of it left on the page. One of the two says what is to
   *   change: the status of another column, or the place in its own. Both are null when nothing is.
   *
   * Nothing may redraw the list between the two. Returns `active()` and `cancel()`.
   */
  function install({ list, takes, rankOver, ended }) {
    /**
     * The drag: its card's key, its picture and where that was held, how each column takes it, the one aimed at, and the
     * line that shows its place in its own column.
     */
    let held = null;
    /** Whether the next click is what is left of a drag, and does nothing. */
    let dropClick = false;

    const columns = () => list.querySelectorAll('.cell, .col-head');
    const wayOf = (el) => held.way(el.dataset.column, el.closest('.lane')?.dataset.lane);

    function aimAt(el) {
      if (held.over === el) return;
      held.over?.classList.remove('drop-here');
      held.over = el;
      el?.classList.add('drop-here');
    }

    /** The card at the height `y` in `cell`: the nearest one, between two cards or past either end. */
    function cardAt(cell, y) {
      let best;
      let least = Infinity;
      for (const card of cell.querySelectorAll('.card')) {
        const r = card.getBoundingClientRect();
        const away = Math.max(r.top - y, y - r.bottom, 0);
        if (away < least) [best, least] = [card, away];
      }
      return best;
    }

    /** Shows the line in `cell` where `rank` would put the card; none for null. */
    function showLine(cell, rank) {
      const at = rank ? `${rank.to} ${rank.below}` : '';
      if (held.lineAt === at) return;
      held.lineAt = at;
      held.line?.remove();
      held.line = null;
      if (!rank) return;
      const card = cell.querySelector(`.card[data-key="${CSS.escape(rank.to)}"]`);
      held.line = document.createElement('div');
      held.line.className = 'rank-line';
      // In the middle of the gap between two cards.
      held.line.style.top = `${rank.below ? card.offsetTop + card.offsetHeight + 2 : card.offsetTop - 4}px`;
      cell.append(held.line);
    }

    const drag = dragger({
      lift(key, { id, x, y }) {
        const card = list.querySelector(`.card[data-key="${CSS.escape(key)}"]`);
        const way = card && takes(key);
        if (!way) return false;
        const r = card.getBoundingClientRect();
        const copy = card.cloneNode(true);
        for (const name of ['data-key', 'tabindex', 'role']) copy.removeAttribute(name);
        copy.classList.add('drag-copy');
        copy.setAttribute('aria-hidden', 'true');
        copy.style.width = `${r.width}px`;
        held = { key, card, copy, way, over: null, line: null, lineAt: '', dx: x - r.left, dy: y - r.top };
        card.classList.add('drag-from');
        for (const el of columns()) el.classList.toggle('no-drop', wayOf(el) === 'none');
        for (const el of list.querySelectorAll('.lane')) el.classList.toggle('no-drop-lane', [...el.querySelectorAll('.cell')].every((c) => c.classList.contains('no-drop')));
        document.body.append(copy);
        document.body.classList.add('dragging');
        dropClick = true;
        // The rest of the drag goes to the list, so no card under the pointer opens its tooltip.
        try {
          list.setPointerCapture(id);
        } catch {
          // The pointer has gone: its next event ends the drag.
        }
        return true;
      },
      follow({ x, y }) {
        held.copy.style.transform = `translate(${Math.round(x - held.dx)}px, ${Math.round(y - held.dy)}px)`;
      },
      aim({ x, y }) {
        const on = document.elementFromPoint(x, y);
        const el = on?.closest('.cell, .col-head');
        const way = el && list.contains(el) ? wayOf(el) : undefined;
        document.body.classList.toggle('drag-refused', way === 'none');
        aimAt(way === 'drop' ? el : null);
        const over = way === 'own' && el.matches('.cell') ? on.closest('.card') || cardAt(el, y) : null;
        const rank = over && rankOver(held.key, over.dataset.key);
        showLine(el, rank);
        return held.over ? { status: held.over.dataset.column } : rank && { place: rank.place };
      },
      box() {
        const { left, top } = list.getBoundingClientRect();
        return { left, right: left + list.clientWidth, head: top, top: top + (list.querySelector('.head')?.offsetHeight ?? 0), bottom: top + list.clientHeight };
      },
      scrollBy(x, y) {
        list.scrollLeft += x;
        list.scrollTop += y;
      },
      end(target) {
        const { key, card, copy } = held;
        aimAt(null);
        showLine(null, null);
        held = null;
        copy.remove();
        card.classList.remove('drag-from');
        for (const el of list.querySelectorAll('.no-drop, .no-drop-lane')) el.classList.remove('no-drop', 'no-drop-lane');
        document.body.classList.remove('dragging', 'drag-refused');
        ended(key, target?.status ?? null, target?.place ?? null);
      },
    });

    window.addEventListener(
      'pointerdown',
      (e) => {
        dropClick = false;
        const card = e.target.closest?.('.card[data-key]');
        drag.down(e, card && list.contains(card) && !e.target.closest('button') ? card.dataset.key : null);
      },
      true,
    );
    window.addEventListener('pointermove', drag.move);
    window.addEventListener('pointerup', drag.up);
    window.addEventListener('pointercancel', drag.lost);
    window.addEventListener('blur', drag.cancel);
    // The release after a drag is a click on whatever both ends of it were in: the card itself, after Escape. One made
    // with the keyboard has no `detail`, and is never the drag's.
    window.addEventListener(
      'click',
      (e) => {
        if (!dropClick || !e.detail) return;
        dropClick = false;
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );
    // The keyboard stays on the card meanwhile. Escape gives the drag up; VS Code's own shortcuts still work.
    window.addEventListener(
      'keydown',
      (e) => {
        if (!drag.active() || (e.key !== 'Escape' && (e.ctrlKey || e.metaKey || e.altKey))) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') drag.cancel();
      },
      true,
    );
    window.addEventListener(
      'contextmenu',
      (e) => {
        if (!drag.active()) return;
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );
    return { active: drag.active, cancel: drag.cancel };
  }

  return { edgeScroll, dragger, cardMoves, install, SLOP, EDGE, REST, PRESSES_END };
});
