// Copilot CLI's to-do list, read from the session's own database (SA-389). The databases are built here from the
// fixture's SQL (the table definition as Copilot CLI 1.0.123 made it, synthetic rows), so no binary is kept in git.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { copilotTodosDb, copilotTodoStatus, readCopilotTodos, setSqliteLoader, MAX_TODOS } = require('../out/copilotTodos');
const { TodoTracker } = require('../out/insights');
const { liveTodos, renderTodos } = require('../out/chatView');
const { CopilotLive } = require('../out/copilotChat');

const FIX = path.join(__dirname, 'fixtures', 'copilot-cli-todos');
const SCHEMA = fs.readFileSync(path.join(FIX, 'schema.sql'), 'utf8');
const ROWS = fs.readFileSync(path.join(FIX, 'rows.sql'), 'utf8');

const made = [];
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/**
 * A session folder with an events.jsonl, and a session.db made by `sql` (none when `sql` is null). The folder's name
 * has a space, `#` and `%`, which the immutable open's file URL has to carry.
 */
function session(sql = SCHEMA + ROWS, { wal = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa389 #%-'));
  made.push(dir);
  const events = path.join(dir, 'events.jsonl');
  fs.writeFileSync(events, '');
  const db = path.join(dir, 'session.db');
  if (sql !== null) {
    const w = new DatabaseSync(db);
    if (wal) {
      w.exec('PRAGMA journal_mode = WAL;');
    }
    w.exec(sql);
    w.close();
  }
  return { dir, events, db };
}

const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const snapshot = (db) => {
  const s = fs.statSync(db);
  return { size: s.size, mtimeMs: s.mtimeMs, hash: hash(db), files: fs.readdirSync(path.dirname(db)).sort() };
};

test.beforeEach(() => setSqliteLoader());

test('the list in the order Copilot made it, with its four states', () => {
  const { events } = session();
  assert.deepEqual(readCopilotTodos(events), [
    { text: 'Pick a topic', status: 'done' },
    { text: 'Draft the lines', status: 'active' },
    { text: 'Polish the wording', status: 'blocked' },
    { text: 'Read it aloud', status: 'pending' },
  ]);
});

test('status mapping: an unknown status is Not started', () => {
  assert.equal(copilotTodoStatus('pending'), 'pending');
  assert.equal(copilotTodoStatus('in_progress'), 'active');
  assert.equal(copilotTodoStatus('done'), 'done');
  assert.equal(copilotTodoStatus('blocked'), 'blocked');
  assert.equal(copilotTodoStatus('BLOCKED '), 'blocked');
  assert.equal(copilotTodoStatus('cancelled'), 'pending');
  assert.equal(copilotTodoStatus(null), 'pending');
});

test('a table the model made with other columns: the id stands in for a title, no status is Not started', () => {
  const { events } = session("CREATE TABLE todos (id TEXT PRIMARY KEY, note TEXT); INSERT INTO todos VALUES ('b', 'x'), ('a', 'y');");
  assert.deepEqual(readCopilotTodos(events), [
    { text: 'b', status: 'pending' },
    { text: 'a', status: 'pending' },
  ]);
  // Neither title nor id: nothing to show a row by.
  assert.equal(readCopilotTodos(session('CREATE TABLE todos (n INTEGER);INSERT INTO todos VALUES (1);').events), undefined);
});

test('an empty table is an empty list; a database without the table is no list', () => {
  assert.deepEqual(readCopilotTodos(session(SCHEMA).events), []);
  assert.equal(readCopilotTodos(session('CREATE TABLE other (x);').events), undefined);
});

test('blank titles are skipped and the list stops at MAX_TODOS', () => {
  const values = Array.from({ length: MAX_TODOS + 5 }, (_, i) => `('t${i}', 'Item ${i}', 'pending', '2026-12-01 10:00:00')`).join(',');
  const { events } = session(`${SCHEMA}INSERT INTO todos (id, title, status, created_at) VALUES ${values};`);
  const list = readCopilotTodos(events);
  assert.equal(list.length, MAX_TODOS);
  assert.equal(list[0].text, 'Item 0');
  const blank = session(`${SCHEMA}INSERT INTO todos (id, title) VALUES ('a', '  '), ('b', 'Kept');`);
  assert.deepEqual(readCopilotTodos(blank.events), [{ text: 'Kept', status: 'pending' }]);
});

test('missing, empty and garbage databases, and a flat log, give no list and throw nothing', () => {
  const none = session(null);
  assert.equal(readCopilotTodos(none.events), undefined);
  fs.writeFileSync(none.db, '');
  assert.equal(readCopilotTodos(none.events), undefined);
  fs.writeFileSync(none.db, 'this is not a database, just text that goes on for a while');
  assert.equal(readCopilotTodos(none.events), undefined);
  // A header that claims SQLite, then garbage.
  fs.writeFileSync(none.db, Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), crypto.randomBytes(4096)]));
  assert.equal(readCopilotTodos(none.events), undefined);
  assert.equal(copilotTodosDb(path.join(none.dir, 'abc.jsonl')), undefined);
  assert.equal(readCopilotTodos(path.join(none.dir, 'abc.jsonl')), undefined);
  assert.equal(readCopilotTodos(path.join(none.dir, 'nowhere', 'events.jsonl')), undefined);
});

test('a Node without node:sqlite gives no list', () => {
  const { events } = session();
  setSqliteLoader(() => null);
  assert.equal(readCopilotTodos(events), undefined);
});

test('the database is never written: rollback journal (as Copilot CLI makes it) and WAL with no writer open', () => {
  for (const wal of [false, true]) {
    const { events, db } = session(undefined, { wal });
    const before = snapshot(db);
    assert.equal(readCopilotTodos(events).length, 4);
    setSqliteLoader();
    assert.equal(readCopilotTodos(events).length, 4);
    assert.deepEqual(snapshot(db), before, wal ? 'WAL: no -wal or -shm made' : 'rollback: untouched');
  }
});

test('WAL with a writer open: rows still in the -wal file are read', () => {
  const { events, db } = session(undefined, { wal: true });
  const w = new DatabaseSync(db);
  try {
    w.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO todos (id, title, status, created_at) VALUES ('late', 'Added later', 'pending', '2026-12-01 11:00:00');");
    assert.ok(fs.existsSync(`${db}-wal`));
    assert.equal(readCopilotTodos(events).at(-1).text, 'Added later');
  } finally {
    w.close();
  }
});

test('a database another connection holds: the last list read stands, and an unread one shows none', () => {
  const { events, db } = session();
  const first = readCopilotTodos(events);
  const w = new DatabaseSync(db);
  try {
    w.exec("BEGIN EXCLUSIVE; UPDATE todos SET status = 'done' WHERE id = 'polish';");
    // The uncommitted change made a journal: the read tries the database, finds it busy and keeps the last list.
    assert.deepEqual(readCopilotTodos(events), first);
    setSqliteLoader();
    assert.equal(readCopilotTodos(events), undefined);
    w.exec('COMMIT;');
  } finally {
    w.close();
  }
  assert.equal(readCopilotTodos(events)[2].status, 'done', 'read again once the lock is gone');
});

test('cached while nothing changed; read again when the database changes', () => {
  const { events, db } = session();
  const real = require('node:sqlite');
  let opens = 0;
  setSqliteLoader(() => ({
    DatabaseSync: class extends real.DatabaseSync {
      constructor(...a) {
        super(...a);
        opens++;
      }
    },
  }));
  readCopilotTodos(events);
  readCopilotTodos(events);
  assert.equal(opens, 1);
  const w = new DatabaseSync(db);
  w.exec("UPDATE todos SET status = 'done', title = 'Draft the lines, done' WHERE id = 'draft-lines';");
  w.close();
  // Make sure the time moves even on a coarse clock.
  const t = new Date(Date.now() + 2000);
  fs.utimesSync(db, t, t);
  assert.equal(readCopilotTodos(events)[1].text, 'Draft the lines, done');
  assert.equal(opens, 2);
  // A caller changing the list it got does not change the cache.
  readCopilotTodos(events)[0].text = 'changed';
  assert.equal(readCopilotTodos(events)[0].text, 'Pick a topic');
});

test('blocked: a fourth to-do state for the tracker, the to-do panel and its icon; the panel names Copilot', () => {
  const t = new TodoTracker();
  t.add({ kind: 'tool_use', id: 'w1', name: 'TodoWrite', args: { todos: JSON.stringify([{ content: 'A', status: 'blocked' }]) } });
  assert.deepEqual(t.todos, [{ text: 'A', status: 'blocked' }]);
  const base = TodoTracker.fromList([
    { text: 'One', status: 'done' },
    { text: 'Two', status: 'blocked' },
  ]);
  assert.deepEqual(liveTodos(base, []), [
    { text: 'One', status: 'done' },
    { text: 'Two', status: 'blocked' },
  ]);
  const html = renderTodos(liveTodos(base, []), false, 'Copilot');
  assert.match(html, /title="Show or hide Copilot's to-do list"/);
  assert.match(html, /1 of 2 done/);
  assert.match(html, /<li class="todo blocked"><i class="codicon codicon-circle-slash" title="Blocked"><\/i><span>Two<\/span><\/li>/);
  assert.match(renderTodos([{ text: 'x', status: 'pending' }], false), /Claude's to-do list/, 'Claude stays the default');
});

test('the chat counts session.todos_changed (ephemeral, empty); the sql call itself changes no list', () => {
  const live = new CopilotLive();
  live.addUser('Plan a short poem with to-dos.', false);
  const lines = fs.readFileSync(path.join(FIX, 'stream.jsonl'), 'utf8').split('\n').filter(Boolean);
  let changedOnTodos = false;
  for (const l of lines) {
    const rec = JSON.parse(l);
    const changed = live.applyCopilot(rec);
    if (rec.type === 'session.todos_changed') {
      changedOnTodos = changed;
    }
  }
  assert.equal(live.todosChanged, 1);
  assert.equal(changedOnTodos, true, 'the tab is told, so it reads the database again');
  assert.deepEqual(liveTodos(undefined, live.pieces), []);
  // A subagent's counts too.
  live.applyCopilot({ type: 'session.todos_changed', data: {}, ephemeral: true, agentId: 'sub-1' });
  assert.equal(live.todosChanged, 2);
});
