// media/tooltip.js (SA-289): the pure parts. What a `title` was to a screen reader (its name, or a description), and
// where the tooltip goes. The page wiring (taking titles over as they appear, hover, focus, Escape) is covered by the
// e2e scenarios `tooltip-*` in the sidebar, transcript and overview areas, which also compare the real accessibility
// tree with and without the module.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ariaKind, place, linesIn, opensOnFocus, moved, GAP, MARGIN, WIDE } = require('../media/tooltip.js');
const { renderTodos } = require('../out/chatView');
const { modelEffortHtml } = require('../out/subagentProgress');
const { escapeHtml } = require('../out/format');

const el = (tag, more = {}) => ({ tag, role: '', type: '', href: false, ariaLabel: false, labelledBy: false, described: false, alt: false, labelled: false, value: false, content: false, ...more });

test('a title is the name of a control nothing else names, and a description of the rest', () => {
  // An icon-only button: the title is its name (Chromium named it by the icon font's glyph; see ariaKind).
  assert.equal(ariaKind(el('button')), 'label');
  assert.equal(ariaKind(el('div', { role: 'button' })), 'label');
  assert.equal(ariaKind(el('a', { href: true })), 'label');
  // A button with text: named by it; the title described it.
  assert.equal(ariaKind(el('button', { content: true })), 'description');
  // A button whose own aria-label names it (the Chat here pickers).
  assert.equal(ariaKind(el('button', { ariaLabel: true })), 'description');
  assert.equal(ariaKind(el('div', { labelledBy: true })), 'description');
  // Generic text and dates (a card's tag, its date, a status icon, a figure in the top bar): Chromium does not name a
  // span, div, i or time from its title. It left the name empty and read the title as the description, so that stays.
  assert.equal(ariaKind(el('span', { content: true })), 'description');
  assert.equal(ariaKind(el('div')), 'description');
  assert.equal(ariaKind(el('i')), 'description');
  assert.equal(ariaKind(el('time', { content: true })), 'description');
  assert.equal(ariaKind(el('li', { content: true })), 'description');
  assert.equal(ariaKind(el('p', { content: true })), 'description');
  // ...unless the author already described it.
  assert.equal(ariaKind(el('span', { content: true, described: true })), 'none');
  // A role that takes its name from its content does; an img role is named from its title.
  assert.equal(ariaKind(el('div', { role: 'button', content: true })), 'description');
  assert.equal(ariaKind(el('span', { role: 'img', content: true })), 'label');
  assert.equal(ariaKind(el('span', { role: 'status', content: true })), 'description');
  // Links: only with an href. Without one, an `a` is generic.
  assert.equal(ariaKind(el('a', { href: true, content: true })), 'description');
  assert.equal(ariaKind(el('a', { content: true })), 'description');
  assert.equal(ariaKind(el('summary', { content: true })), 'description');
  assert.equal(ariaKind(el('h1', { content: true })), 'description');
  // Images: by their alt.
  assert.equal(ariaKind(el('img', { alt: true })), 'description');
  assert.equal(ariaKind(el('img')), 'label');
  // Fields: by their label, never by their content.
  assert.equal(ariaKind(el('input', { labelled: true })), 'description');
  assert.equal(ariaKind(el('input', { type: 'checkbox' })), 'label');
  assert.equal(ariaKind(el('textarea', { content: true })), 'label');
  assert.equal(ariaKind(el('input', { type: 'button', value: true })), 'description');
  assert.equal(ariaKind(el('input', { type: 'button' })), 'label');
});

test("text inside a button keeps the button's name: its title describes it, and an icon's still names it", () => {
  // A figure in the top bar's stats button: an aria-label would replace "12k" in the button's name.
  assert.equal(ariaKind(el('span', { content: true, inNamed: true })), 'description');
  // An icon with no text inside a button: the button's name is built from the icon's title; an aria-label does the same.
  assert.equal(ariaKind(el('i', { inNamed: true })), 'label');
  // The same icon outside any control is generic: its title described it.
  assert.equal(ariaKind(el('i', { inNamed: false })), 'description');
  // From markup: an icon-only button whose icon carries the title, and the same icon in a list item.
  const html = '<button class="icon-btn"><i class="codicon codicon-close" title="Close"></i></button><li><i class="codicon codicon-check" title="Done"></i></li>';
  assert.equal(checkRenderer('icons', html), 2);
  assert.deepEqual(all(parse(html)).filter((n) => 'title' in n.attrs).map((n) => ariaKind(facts(n))), ['label', 'description']);
});

test("an author's own description wins over a title, so the takeover adds none", () => {
  assert.equal(ariaKind(el('button', { content: true, described: true })), 'none');
  // It is never the name, though: a title that named an element still does.
  assert.equal(ariaKind(el('button', { described: true })), 'label');
});

test('a tooltip opens below its element, lined up with it', () => {
  const view = { width: 400, height: 600 };
  const at = place({ left: 20, top: 100, right: 60, bottom: 120, width: 40, height: 20 }, { width: 150, height: 40 }, view, 30);
  assert.deepEqual(at, { left: 20, top: 120 + GAP, side: 'below' });
});

test('below the element means below the pointer, which is on it', () => {
  const anchor = { left: 20, top: 100, right: 60, bottom: 120, width: 40, height: 20 };
  for (const y of [100, 110, 119]) assert.ok(place(anchor, { width: 100, height: 30 }, { width: 400, height: 600 }, 30).top > y);
});

test('a wide element (a row) puts it at the pointer, and the edges of the view keep it in', () => {
  const view = { width: 400, height: 600 };
  const row = { left: 0, top: 100, right: 400, bottom: 130, width: 400, height: 30 };
  assert.ok(row.width > WIDE);
  assert.equal(place(row, { width: 100, height: 30 }, view, 150).left, 160);
  // Past the right edge: moved in.
  assert.equal(place(row, { width: 100, height: 30 }, view, 380).left, 400 - MARGIN - 100);
  // Focus has no pointer: lined up with the element, then kept in.
  assert.equal(place(row, { width: 100, height: 30 }, view, undefined).left, MARGIN);
  // Wider than the view: from the left margin.
  assert.equal(place({ left: 300, top: 0, right: 340, bottom: 20, width: 40, height: 20 }, { width: 500, height: 30 }, view, 310).left, MARGIN);
});

test('it flips above only when there is no room below', () => {
  const view = { width: 400, height: 600 };
  const low = { left: 20, top: 560, right: 60, bottom: 580, width: 40, height: 20 };
  const at = place(low, { width: 150, height: 40 }, view, 30);
  assert.deepEqual(at, { left: 20, top: 560 - GAP - 40, side: 'above' });
  // Just enough room below: stays below.
  const fits = place({ ...low, top: 500, bottom: 520 }, { width: 150, height: 40 }, view, 30);
  assert.equal(fits.side, 'below');
  // Room on neither side: the side with more, kept inside the view.
  const tall = place({ left: 20, top: 200, right: 60, bottom: 220, width: 40, height: 20 }, { width: 150, height: 500 }, view, 30);
  assert.equal(tall.side, 'below');
  assert.ok(tall.top >= MARGIN && tall.top + 500 <= 600 - MARGIN + 1);
});

test('with room on neither side it is told the room, and shortened to that it is clear of its element (SA-672)', () => {
  const [line, frame] = [19, 6];
  // Rows of 45 px in views from VS Code's smallest height up, wherever the row is and however long its tooltip.
  for (let height = 120; height <= 300; height += 7) {
    for (let top = 0; top + 45 <= height; top += 3) {
      const row = { left: 0, top, right: 300, bottom: top + 45, width: 300, height: 45 };
      const view = { width: 300, height };
      for (let n = 1; n <= 9; n++) {
        const where = JSON.stringify({ height, top, n });
        const clear = (at, h) => at.top >= MARGIN && at.top + h <= height - MARGIN && (at.top >= row.bottom || at.top + h <= row.top);
        const whole = place(row, { width: 200, height: n * line + frame }, view, 90);
        if (whole.room === undefined) {
          assert.ok(clear(whole, n * line + frame), where);
          continue;
        }
        const lines = linesIn(whole.room, line, frame);
        assert.ok(lines >= 1 && lines < n, where);
        const short = place(row, { width: 200, height: lines * line + frame }, view, 90);
        assert.ok(short.room === undefined && clear(short, lines * line + frame), where);
      }
    }
  }
  // One that is clear of its element with less than GAP to it shows whole, where it always did, on either side.
  for (let gap = 0; gap <= GAP; gap++) {
    const view = { width: 300, height: 100 };
    const tip = { width: 90, height: 62 - gap };
    const under = { left: 0, top: 10, right: 40, bottom: 30, width: 40, height: 20 };
    assert.deepEqual(place(under, tip, view, 5), { left: MARGIN, top: 30 + gap, side: 'below' });
    assert.deepEqual(place({ ...under, top: 70, bottom: 90 }, tip, view, 5), { left: MARGIN, top: MARGIN, side: 'above' });
  }
  // A pixel over it is over it.
  assert.equal(place({ left: 0, top: 10, right: 40, bottom: 30, width: 40, height: 20 }, { width: 90, height: 63 }, { width: 300, height: 100 }, 5).room, 58);
  // A tooltip that just fits is not shortened, on either side.
  assert.equal(place({ left: 0, top: 10, right: 40, bottom: 30, width: 40, height: 20 }, { width: 90, height: 58 }, { width: 300, height: 100 }, 5).room, undefined);
  assert.equal(place({ left: 0, top: 70, right: 40, bottom: 90, width: 40, height: 20 }, { width: 90, height: 58 }, { width: 300, height: 100 }, 5).room, undefined);
  // An element as tall as the view leaves no room for a line.
  const tall = place({ left: 0, top: 10, right: 40, bottom: 95, width: 40, height: 85 }, { width: 90, height: 40 }, { width: 300, height: 100 }, 5);
  assert.equal(linesIn(tall.room, line, frame), 0);
});

test('focus opens a tooltip only when a key moved it to go there, not when a key closed a list (SA-303)', () => {
  for (const key of ['Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']) assert.ok(opensOnFocus(key), key);
  // Escape closing a picker's list, and Enter or Space picking from it, put the focus back on its button.
  for (const key of ['Escape', 'Enter', ' ', 'a', 'Shift', '']) assert.ok(!opensOnFocus(key), JSON.stringify(key));
});

test('an element counts as moved from under its tooltip past a pixel either way', () => {
  const at = { left: 100, top: 200 };
  assert.ok(!moved(at, { left: 100.5, top: 199.2 }));
  assert.ok(moved(at, { left: 100, top: 222 }));
  assert.ok(moved(at, { left: 98, top: 200 }));
});

// ---- the renderers: every title they write keeps its meaning ----

/** A small HTML scanner: elements with their attributes, children and text, enough for the renderers' markup. */
function parse(html) {
  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'col', 'source']);
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) {
      top.children.push({ text: m[5] });
      continue;
    }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      const i = stack.map((n) => n.tag).lastIndexOf(tag);
      if (i > 0) stack.length = i;
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) attrs[a[1].toLowerCase()] = a[2] ?? '';
    const node = { tag, attrs, children: [], parent: top };
    top.children.push(node);
    if (!VOID.has(tag) && !m[4]) stack.push(node);
  }
  return root;
}

const textOf = (n) => (n.text !== undefined ? n.text : n.children.map(textOf).join(''));
const all = (n, out = []) => {
  for (const c of n.children || []) if (c.tag) out.push(c), all(c, out);
  return out;
};
/** What media/tooltip.js's describe() reads from the live element, from the scanned one. */
function facts(n) {
  const a = n.attrs;
  const named = all(n).some((d) => d.attrs['aria-hidden'] !== 'true' && ('aria-label' in d.attrs || 'title' in d.attrs || (d.tag === 'img' && d.attrs.alt)));
  return {
    tag: n.tag,
    role: a.role || '',
    type: (a.type || '').toLowerCase(),
    href: 'href' in a,
    ariaLabel: !!(a['aria-label'] || '').trim(),
    labelledBy: !!(a['aria-labelledby'] || '').trim(),
    described: 'aria-describedby' in a || 'aria-description' in a,
    alt: n.tag === 'img' && !!(a.alt || '').trim(),
    labelled: false,
    value: !!(a.value || '').trim(),
    content: !!textOf(n).trim() || named,
    inNamed: insideNamed(n),
  };
}

/** Inside a button, link or label with no aria-label of its own: its name is built from what is in it. */
function insideNamed(n) {
  for (let a = n.parent; a && a.tag !== '#root'; a = a.parent) {
    if ((a.attrs['aria-label'] || '').trim() || (a.attrs['aria-labelledby'] || '').trim()) return false;
    if (a.attrs.role ? ['button', 'link', 'tab', 'option', 'menuitem', 'heading', 'cell', 'row', 'treeitem'].includes(a.attrs.role) : ['button', 'summary', 'option', 'label', 'h1', 'h2', 'h3', 'td', 'th'].includes(a.tag) || (a.tag === 'a' && 'href' in a.attrs)) return true;
  }
  return false;
}

/**
 * The accessible-name rule `title` follows in Chromium, written out from the element as it is: the title is the name
 * when nothing earlier in the computation gives one (aria-labelledby, aria-label, an img's alt, a field's label, or
 * content for the roles named from content) and the role is one Chromium names from a title (a control, an image, a
 * field, or an icon inside a control); the description otherwise (generic text, a date), unless the author described
 * it already.
 */
function titleRole(n) {
  const a = n.attrs;
  if ((a['aria-labelledby'] || '').trim() || (a['aria-label'] || '').trim()) return 'aria-describedby' in a || 'aria-description' in a ? 'none' : 'description';
  const f = facts(n);
  const NAMED_BY_CONTENT = new Set(['button', 'summary', 'option', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'tr']);
  const byContent = f.role ? ['button', 'link', 'tab', 'option', 'menuitem', 'checkbox', 'switch', 'radio', 'treeitem', 'heading', 'cell', 'row'].includes(f.role) : NAMED_BY_CONTENT.has(n.tag) || (n.tag === 'a' && f.href);
  if (byContent && f.content) return f.described ? 'none' : 'description';
  // Text inside a button: the button's name is built from the text, so the title can only have described it.
  if (f.inNamed && f.content) return f.described ? 'none' : 'description';
  const titleNamed = f.role
    ? ['button', 'link', 'tab', 'option', 'menuitem', 'checkbox', 'switch', 'radio', 'treeitem', 'heading', 'cell', 'row', 'img', 'textbox'].includes(f.role)
    : NAMED_BY_CONTENT.has(n.tag) || ['input', 'textarea', 'select', 'img'].includes(n.tag) || (n.tag === 'a' && f.href);
  if (titleNamed || f.inNamed) return 'label';
  return f.described ? 'none' : 'description';
}

function checkRenderer(what, html) {
  const titled = all(parse(html)).filter((n) => 'title' in n.attrs);
  assert.ok(titled.length, `${what} has no titles to check`);
  for (const n of titled) {
    const kind = ariaKind(facts(n));
    assert.equal(kind, titleRole(n), `${what}: <${n.tag} title="${n.attrs.title}"> becomes its ${kind}`);
    assert.ok(kind !== 'none' || 'aria-describedby' in n.attrs || 'aria-description' in n.attrs, `${what}: a title lost its meaning`);
  }
  return titled.length;
}

test("the to-do list's titles keep their meaning: the head button's and each status icon's describe them", () => {
  const html = renderTodos(
    [
      { text: 'Read <notes>', status: 'done' },
      { text: 'Write it', status: 'active' },
      { text: 'Check it', status: 'pending' },
    ],
    true,
  );
  assert.equal(checkRenderer('the to-do list', html), 4);
  const [head, ...icons] = all(parse(html)).filter((n) => 'title' in n.attrs);
  assert.equal(ariaKind(facts(head)), 'description');
  // A status icon is an `i` in a list item, not in a control: generic, so its title was its description.
  for (const i of icons) assert.equal(ariaKind(facts(i)), 'description');
});

test("a subagent's model chip keeps its own spoken name, and its title describes it", () => {
  const html = modelEffortHtml({ model: 'claude-opus-5-5', effort: 'medium' }, escapeHtml, 'live-model');
  assert.equal(checkRenderer('the model chip', html), 1);
  const chip = all(parse(html))[0];
  assert.ok(chip.attrs['aria-label'], 'the chip has no aria-label of its own');
  assert.equal(ariaKind(facts(chip)), 'description');
});

test('the top-bar markup: icon buttons are named by their titles, text buttons described', () => {
  const html =
    '<button class="btn primary" data-cmd="resume" title="Resume this session"><i class="codicon codicon-play"></i><span>Resume</span></button>' +
    '<button class="icon-btn" data-cmd="refresh" title="Reload"><i class="codicon codicon-refresh"></i></button>' +
    '<button class="icon-btn" id="side-toggle" title="Session details" aria-controls="side" aria-expanded="false"><i class="codicon codicon-layout-sidebar-right"></i></button>' +
    '<button class="chat-pick" id="chat-model" aria-label="Model: Opus" title="Model: Opus\nFrom your settings"><span class="chat-pick-label">Opus</span></button>' +
    '<span class="tag" title="Git branch">main</span>' +
    '<button class="strip-stats" id="to-top" title="Back to the top"><span title="Tokens in and out: 12k"><i class="codicon codicon-arrow-swap"></i><span>12k</span></span></button>';
  assert.equal(checkRenderer('the top bar', html), 7);
  const kinds = all(parse(html)).filter((n) => 'title' in n.attrs).map((n) => ariaKind(facts(n)));
  // The branch tag is generic text, so its title stays a description.
  assert.deepEqual(kinds, ['description', 'label', 'label', 'description', 'description', 'description', 'description']);
});
