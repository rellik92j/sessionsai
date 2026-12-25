// SA-518: dragging a card of the agent vault's editor tab to another column (media/vaultTabDrag.js, loaded by the page as
// is): when a press is a drag, how it ends, how the cards scroll, and the cards being saved while the host's messages wait.
// The page's own part, with the real pointer, is in the e2e scenarios vault-cards-drag-*.
const test = require('node:test');
const assert = require('node:assert/strict');
const { cardMoves, dragger, EDGE, edgeScroll, PRESSES_END, REST, SLOP } = require('../media/vaultTabDrag.js');
const { visibleBoard } = require('../media/vaultTabRows.js');

const BOX = { left: 0, right: 1000, head: 100, top: 130, bottom: 700 };

/** A drag driven by hand. `log` is what the page was asked to do; `over` what a drop would land on. */
function setup({ lifts = true } = {}) {
  const s = { log: [], over: null, clock: 0, frames: [], scrolled: [] };
  s.drag = dragger(
    {
      lift: (card) => (s.log.push(`lift ${card}`), lifts),
      follow: () => undefined,
      aim: () => s.over,
      box: () => BOX,
      scrollBy: (x, y) => s.scrolled.push([x, y]),
      end: (target) => s.log.push(`end ${target}`),
    },
    { frame: (fn) => s.frames.push(fn), now: () => s.clock },
  );
  const event = (more) => ({ pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, clientX: 500, clientY: 400, ...more });
  s.down = (more, card = 'A-1') => s.drag.down(event(more), card);
  s.move = (x, y, more) => s.drag.move(event({ clientX: x, clientY: y, ...more }));
  s.up = (more) => s.drag.up(event({ buttons: 0, ...more }));
  /** Runs `ms` of frames, 20 ms each. */
  s.run = (ms) => {
    for (const end = s.clock + ms; s.clock < end; ) {
      s.clock += 20;
      for (const fn of s.frames.splice(0)) fn();
    }
  };
  return s;
}

test('a press is a drag once the pointer has moved more than a few pixels, and a click before that', () => {
  const s = setup();
  s.down();
  s.move(500 + SLOP, 400);
  assert.equal(s.drag.active(), false);
  s.up();
  s.move(600, 400);
  assert.deepEqual(s.log, [], 'let go before it was one');
  s.down();
  s.move(500 + SLOP, 401);
  assert.equal(s.drag.active(), true);
  s.over = 'done';
  s.move(700, 400);
  s.up();
  assert.deepEqual(s.log, ['lift A-1', 'end done']);
  assert.equal(s.drag.active(), false);
  s.run(100);
  assert.equal(s.frames.length, 0, 'nothing runs on after it');
});

test('only the main button of a mouse or pen drags, only from a card, and only one that can be moved', () => {
  for (const [more, card] of [[{ button: 2, buttons: 2 }], [{ button: 1, buttons: 4 }], [{ ctrlKey: true }], [{ pointerType: 'touch' }], [{}, null]]) {
    const s = setup();
    s.down(more, card);
    s.move(700, 400);
    assert.deepEqual(s.log, [], JSON.stringify([more, card]));
  }
  const s = setup({ lifts: false });
  s.down();
  s.move(700, 400);
  s.move(720, 400);
  s.up();
  assert.deepEqual(s.log, ['lift A-1'], 'asked once, and then a click');
  assert.equal(s.drag.active(), false);
});

test('Escape, a lost pointer and a release nobody saw end a drag with nothing dropped', () => {
  const ways = {
    Escape: (s) => s.drag.cancel(),
    'the browser took the pointer': (s) => s.drag.lost({ pointerId: 1 }),
    'back with no button pressed': (s) => s.move(710, 400, { buttons: 0 }),
    'pressed again': (s) => s.down({}, null),
    'let go over nothing': (s) => ((s.over = null), s.up()),
  };
  for (const [what, end] of Object.entries(ways)) {
    const s = setup();
    s.over = 'done';
    s.down();
    s.move(700, 400);
    end(s);
    assert.deepEqual(s.log, ['lift A-1', 'end null'], what);
    // The button is still down after Escape: moving on starts nothing.
    s.move(300, 300);
    s.up();
    s.drag.cancel();
    assert.equal(s.log.length, 2, what);
  }
  const s = setup();
  s.down();
  s.move(700, 400);
  s.move(100, 100, { pointerId: 2, buttons: 0 });
  s.up({ pointerId: 2 });
  s.drag.lost({ pointerId: 2 });
  assert.equal(s.drag.active(), true, "another pointer's events are not the drag's");
});

test('near an edge the cards scroll, faster the nearer, and on the headings sideways only', () => {
  const at = (x, y) => edgeScroll({ x, y }, BOX);
  assert.deepEqual(at(500, 400), { x: 0, y: 0 });
  assert.deepEqual(at(500, BOX.bottom - EDGE / 2), { x: 0, y: 0.5 });
  assert.deepEqual(at(500, BOX.bottom + 300), { x: 0, y: 1 }, 'past the edge, no faster');
  assert.deepEqual(at(500, BOX.top + EDGE / 2), { x: 0, y: -0.5 });
  assert.deepEqual(at(BOX.right - EDGE / 4, 400), { x: 0.75, y: 0 });
  assert.deepEqual(at(0, BOX.bottom), { x: -1, y: 1 });
  assert.deepEqual(at(BOX.right, 115), { x: 1, y: 0 }, 'a heading off to the side can be reached');
  assert.deepEqual(at(BOX.right, 50), { x: 0, y: 0 }, 'on the toolbar');
});

test('held still at an edge the cards scroll on, and stop a while after the pointer last moved', () => {
  const s = setup();
  s.down();
  s.move(500, BOX.bottom);
  s.run(REST - 20);
  const n = s.scrolled.length;
  assert.ok(n > 50 && s.scrolled.every(([x, y]) => x === 0 && y > 0), `scrolled ${n} times`);
  s.run(1000);
  assert.ok(s.scrolled.length <= n + 1, 'it may have left the page');
  assert.equal(s.drag.active(), true);
  const before = s.scrolled.length;
  s.move(501, BOX.bottom);
  s.run(100);
  assert.ok(s.scrolled.length > before, 'any movement starts it again');
  // What the cards bring under a pointer held still is what a drop lands on.
  s.over = 'blocked';
  s.up();
  assert.equal(s.log.at(-1), 'end blocked');
});

// ---------- the cards being saved ----------

const ORDER = ['A-1', 'A-2', 'A-3'];
/** A vault's cards as the host sends them: key -> status. */
const vault = (statuses, more = {}) => ({ type: 'state', root: '/vault', statuses, ...more });

/** The page's part of a drop, without the page: what it was sent last, drawn with the cards being saved. */
function page() {
  const p = { dragging: false, drawn: [] };
  let shown;
  const moves = cardMoves({
    dragging: () => p.dragging,
    receive(msg) {
      if (msg.type === 'moveEnded') moves.over(msg.key, msg.id);
      else {
        shown = msg;
        if (msg.move) moves.over(msg.key, msg.move);
        moves.keep(msg.root);
      }
      p.drawn.push(p.cards());
    },
  });
  /** Each column's cards, a card being saved with a `*`. */
  p.cards = () => {
    const columns = ['todo', 'in_progress', 'blocked'].map((status) => ({ status, label: status, closed: false }));
    const cells = columns.map((c) => ORDER.filter((k) => shown.statuses[k] === c.status));
    const board = { columns, order: ORDER, together: [{ project: null, cells }], byProject: [] };
    const drawn = visibleBoard({ board, lanes: false, rows: new Map(ORDER.map((k) => [k, { key: k }])), passes: () => true, collapsed: {}, filtering: false, saving: moves.columns() });
    return drawn.lanes[0].cells.map((c) => c.keys.map((k) => k + (moves.saving(k) ? '*' : '')).join(' '));
  };
  return Object.assign(p, { moves });
}

test('a card being saved keeps its place and its mark through redraws, and goes back when the write fails', () => {
  const p = page();
  p.moves.message(vault({ 'A-1': 'todo', 'A-2': 'todo', 'A-3': 'in_progress' }));
  const id = p.moves.start('A-1', 'in_progress', '/vault');
  assert.deepEqual(p.cards(), ['A-2', 'A-1* A-3', '']);
  assert.equal(p.moves.saving('A-1'), true, 'so it is not picked up again');
  assert.equal(p.moves.saving('A-2'), false);
  // An update of something else, then the answer to a move of an earlier page.
  p.moves.message(vault({ 'A-1': 'todo', 'A-2': 'blocked', 'A-3': 'in_progress' }));
  p.moves.message({ type: 'moveEnded', key: 'A-1', id: 'older' });
  assert.deepEqual(p.cards(), ['', 'A-1* A-3', 'A-2']);
  p.moves.message({ type: 'moveEnded', key: 'A-1', id });
  assert.deepEqual(p.cards(), ['A-1', 'A-3', 'A-2']);
  // A page that loads again starts with no marks.
  p.moves.start('A-1', 'in_progress', '/vault');
  const again = page();
  again.moves.message(vault({ 'A-1': 'todo', 'A-2': 'blocked', 'A-3': 'in_progress' }));
  assert.deepEqual(again.cards(), ['A-1', 'A-3', 'A-2']);
});

test('a write that ends during a second drag is drawn, in order, when that drag ends', () => {
  for (const saved of [true, false]) {
    const p = page();
    p.moves.message(vault({ 'A-1': 'todo', 'A-2': 'todo', 'A-3': 'in_progress' }));
    const first = p.moves.start('A-1', 'in_progress', '/vault');
    p.dragging = true;
    p.drawn.length = 0;
    // Another writer's change, then the first card's own end.
    p.moves.message(vault({ 'A-1': 'todo', 'A-2': 'todo', 'A-3': 'blocked' }));
    if (saved) p.moves.message(vault({ 'A-1': 'in_progress', 'A-2': 'todo', 'A-3': 'blocked' }, { key: 'A-1', move: first }));
    p.moves.message({ type: 'moveEnded', key: 'A-1', id: first });
    assert.deepEqual(p.drawn, [], 'nothing moves under the pointer');
    assert.deepEqual(p.cards(), ['A-2', 'A-1* A-3', '']);
    // Dropped: the second card is being saved, and the first no longer is.
    p.dragging = false;
    p.moves.start('A-2', 'blocked', '/vault');
    p.moves.release();
    assert.deepEqual(p.cards(), saved ? ['', 'A-1', 'A-2* A-3'] : ['A-1', '', 'A-2* A-3']);
    const n = p.drawn.length;
    p.moves.release();
    assert.equal(p.drawn.length, n, 'each message once');
  }
});

test("another vault's card with the same key is not marked", () => {
  const p = page();
  p.moves.message(vault({ 'A-1': 'todo' }));
  p.moves.start('A-1', 'blocked', '/vault');
  p.moves.message(vault({ 'A-1': 'todo' }, { root: '/other' }));
  assert.deepEqual(p.cards(), ['A-1', '', '']);
});

// ---------- a card ranked from the keyboard (SA-527) ----------

/** `cardMoves` with a clock moved by hand. `sent` is what was to be saved, as 'A-1 >A-2'; `move.id` the last write's name. */
function presses() {
  const s = { sent: [], timers: new Map(), moves: undefined };
  let n = 0;
  s.moves = cardMoves({
    dragging: () => false,
    receive: (msg) => s.moves.over(msg.key, msg.id, msg.ok),
    rank(key, { id, to, root, next }) {
      s.running = id;
      s.id = s.moves.start(key, to, root, next);
      s.sent.push(`${key} ${next.after ? `>${next.after}` : `<${next.before}`}`);
    },
    later: (fn, ms) => (s.timers.set(++n, { fn, ms }), n),
    stop: (timer) => s.timers.delete(timer),
  });
  s.press = (key, place) => s.moves.press(key, 'todo', '/vault', place);
  s.fire = () => {
    const [[id, { fn, ms }]] = s.timers;
    s.timers.delete(id);
    fn();
    return ms;
  };
  s.ended = (ok, key = 'A-1', id = s.id) => s.moves.message({ type: 'moveEnded', key, id, ok });
  return s;
}

test('presses on a card are saved once, when they end: Alt let go, the page left, or a pause', () => {
  const s = presses();
  s.press('A-1', { after: 'A-2' });
  s.press('A-1', { after: 'A-3' });
  assert.deepEqual([s.sent, s.timers.size], [[], 1], 'nothing yet, and one timer');
  assert.ok(s.moves.saving('A-1'), 'but it is marked');
  assert.deepEqual([...s.moves.places()], [['A-1', { after: 'A-3' }]]);
  s.moves.flush();
  assert.deepEqual(s.sent, ['A-1 >A-3']);
  assert.equal(s.timers.size, 0);
  s.moves.flush();
  assert.equal(s.sent.length, 1, 'once');
  s.ended(true);
  assert.equal(s.moves.saving('A-1'), false);

  s.press('A-1', { before: 'A-2' });
  assert.equal(s.fire(), PRESSES_END);
  s.moves.flush();
  assert.deepEqual(s.sent, ['A-1 >A-3', 'A-1 <A-2']);
  s.ended(true);

  // Another card: the first one's presses are over.
  s.press('A-1', { after: 'A-2' });
  s.press('B-1', { after: 'B-2' });
  assert.deepEqual(s.sent.slice(2), ['A-1 >A-2']);
  s.moves.flush();
  assert.deepEqual(s.sent.slice(3), ['B-1 >B-2']);
});

test('presses while the card is being saved wait for that, and are dropped when it fails', () => {
  const s = presses();
  s.press('A-1', { after: 'A-2' });
  s.moves.flush();
  const first = s.id;
  s.press('A-1', { after: 'A-3' });
  s.moves.flush();
  assert.deepEqual(s.sent, ['A-1 >A-2'], 'one write at a time');
  s.ended(true, 'A-1', 'another');
  assert.equal(s.sent.length, 1);
  s.ended(true, 'A-1', first);
  assert.deepEqual(s.sent, ['A-1 >A-2', 'A-1 >A-3']);
  assert.ok(s.moves.saving('A-1'));

  // Alt is still down when the write is over: the presses have not ended.
  s.press('A-1', { after: 'A-4' });
  s.ended(true);
  assert.equal(s.sent.length, 2);
  assert.deepEqual([...s.moves.places()], [['A-1', { after: 'A-4' }]]);
  s.moves.flush();
  assert.equal(s.sent.at(-1), 'A-1 >A-4');

  s.press('A-1', { after: 'A-5' });
  s.moves.flush();
  s.ended(false);
  assert.equal(s.sent.length, 3, 'where the card is now is not where those presses began');
  assert.equal(s.moves.saving('A-1'), false);
  assert.equal(s.moves.places().size, 0);
});

test('a card that waits is saved before another one is moved, also while an earlier write of it runs', () => {
  for (const how of ['press', 'drag']) {
    const s = presses();
    s.press('A-1', { after: 'A-2' });
    s.moves.flush();
    const first = s.id;
    s.press('A-1', { after: 'A-5' });
    if (how === 'press') s.press('A-5', { after: 'A-7' });
    else s.moves.start('A-5', 'todo', '/vault', { after: 'A-7' });
    assert.deepEqual(s.sent, ['A-1 >A-2', 'A-1 >A-5'], how);
    assert.equal(s.running, first);
    assert.deepEqual([...s.moves.places()], [['A-1', { after: 'A-5' }], ['A-5', { after: 'A-7' }]]);
    // The end of the first write is not the end of the card's: it stays marked until the second one's.
    const second = s.id;
    for (const ok of [true, false]) s.ended(ok, 'A-1', first);
    assert.ok(s.moves.saving('A-1'));
    s.ended(true, 'A-1', second);
    assert.equal(s.moves.saving('A-1'), false);
    s.moves.flush();
    assert.deepEqual(s.sent.slice(2), how === 'press' ? ['A-5 >A-7'] : []);
  }
});

test('presses in a vault that is no longer shown are dropped', () => {
  const s = presses();
  s.press('A-1', { after: 'A-2' });
  s.moves.keep('/other');
  s.moves.flush();
  assert.deepEqual(s.sent, []);
});
