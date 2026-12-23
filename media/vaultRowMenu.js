// The right-click menu of the agent vault's rows and cards, in the vault's tab (SA-498) and in the Agent Vault view (SA-513),
// and where the keyboard goes after an edit made from it.
// The page loads it before its own script, as `window.SessionsVaultRowMenu`; test/vaultRowMenu.test.js requires it as a module.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsVaultRowMenu = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  /** What VS Code's right-click menu is told of a row or card, as its `data-vscode-context`. */
  const rowContext = (key) => JSON.stringify({ webviewSection: 'vaultItem', vaultItemKey: key, preventDefaultContextMenuItems: true });

  /** And of the list around them: the folder of the vault they were drawn from. */
  const listContext = (root) => JSON.stringify({ vaultRoot: root });

  /**
   * Whether a key press is Shift+F10 on a Mac, where neither the system nor the browser opens the right-click menu for
   * it. Elsewhere they do, for the Menu key too, and the page leaves both to them.
   */
  const opensMenuOnMac = (e, platform) => /^mac/i.test(platform) && e.key === 'F10' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;

  /** Where the menu then opens: at the left of the row, just under it, or at the edge of the list when that is out of view. */
  const menuPoint = (row, list) => ({
    clientX: Math.round(Math.min(Math.max(row.left, list.left), list.right)),
    clientY: Math.round(Math.min(Math.max(row.bottom, list.top), list.bottom)),
  });

  /** Opens the menu of `el`, a row of `list`, when the key press `e` asks for it on a Mac; whether it did. */
  function openOnMac(e, el, list) {
    if (!opensMenuOnMac(e, navigator.platform)) return false;
    e.preventDefault();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window, ...menuPoint(el.getBoundingClientRect(), list.getBoundingClientRect()) }));
    return true;
  }

  /**
   * Where the keyboard goes when the item it was on is no longer drawn after an edit: of `keys`, its group's or column's
   * as they were, the next one still in `drawn`, else the one before. Undefined when none is left there.
   */
  function besideEdited(keys, key, drawn) {
    const i = keys.indexOf(key);
    return keys.slice(i + 1).find((k) => drawn.has(k)) ?? keys.slice(0, Math.max(i, 0)).findLast((k) => drawn.has(k));
  }

  /**
   * Draws `list` again after an edit of `key` made here. The row keeps the keyboard wherever it went. When it is no longer
   * drawn, the keyboard goes to the one beside it, or to the heading of the group it was in, and nothing scrolls.
   *
   * - `place`: the page's `keepPlace`. `draw()` draws the list. `row`: a selector for its rows, each with `data-key`.
   * - `section(el)`: the group or column a row is in, as `{ inside, toggle }`: a selector for what is in it, and the
   *   `data-toggle` of its heading, if it has one.
   *
   * Returns `kept`, the keyboard's mark when it stayed on the row, or `to`, the mark of what it went to instead.
   */
  function redrawEdited({ list, place, draw, row, key, section }) {
    const drawn = () => [...list.querySelectorAll(`${row}[data-key="${CSS.escape(key)}"]`)];
    const keysIn = (inside) => [...list.querySelectorAll(`${inside} ${row}`)].map((x) => x.dataset.key);
    // In the view a ready item shows twice: in Ready, and in its status group.
    const were = drawn().map((el) => {
      const at = section(el);
      return { ...at, group: el.closest('.group')?.dataset.group, keys: keysIn(at.inside) };
    });
    const went = {};
    place.redraw(draw, (mark) => {
      const from = were.find((w) => w.group === mark.group) ?? were[0];
      if (mark.key !== key || !from) return mark;
      if (drawn().length) {
        went.kept = mark;
        return mark;
      }
      const next = besideEdited(from.keys, key, new Set(keysIn(from.inside)));
      const el = next
        ? list.querySelector(`${from.inside} ${row}[data-key="${CSS.escape(next)}"]`)
        : from.toggle && list.querySelector(`[data-toggle="${CSS.escape(from.toggle)}"]`);
      if (!el) return { ...mark, seen: undefined };
      const { top, ...to } = place.markOf(el);
      went.to = to;
      return { ...to, seen: undefined };
    });
    return went;
  }

  return { rowContext, listContext, opensMenuOnMac, menuPoint, openOnMac, besideEdited, redrawEdited };
});
