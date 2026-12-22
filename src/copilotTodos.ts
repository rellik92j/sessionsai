// A Copilot CLI session's to-do list (SA-389). Copilot CLI 1.0.123 keeps it in the session's own SQLite database,
// `session-state/<id>/session.db`, tables `todos` and `todo_deps`, which the model writes through its `sql` tool. The
// log has no record of the list (`session.todos_changed` is ephemeral and carries nothing), so it is read from the
// database, read-only, with Node's built-in `node:sqlite` (docs/dev/copilot-chat.md, "To-do lists").
//
// Never writes: an open that could create files or take a write lock is never made. A missing database, a VS Code
// whose Node has no `node:sqlite`, a table that is not there or a file that is not a database give no list
// (undefined), and nothing is thrown or shown. No VS Code imports here, so it can be unit-tested with plain Node.

import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { Todo, TodoStatus } from './insights';

/** The part of `node:sqlite` read here (Node 22.13+, unflagged; VS Code 1.148's Electron has Node 24). */
interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
export interface SqliteModule {
  DatabaseSync: new (location: string, options?: { readOnly?: boolean; timeout?: number }) => SqliteDatabase;
}

/** At most this many to-dos are read: a list the model let run away must not slow the page. */
export const MAX_TODOS = 500;

let loaded: SqliteModule | null | undefined;

/** `node:sqlite`, or null where this Node has none (VS Code before its Node 22.13 builds). Loaded once, on first use. */
function defaultLoader(): SqliteModule | null {
  if (loaded === undefined) {
    try {
      // A plain require, which esbuild leaves alone (a node: builtin), and which an older Node refuses at run time.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      loaded = require('node:sqlite') as SqliteModule;
    } catch {
      loaded = null;
    }
  }
  return loaded;
}

let loader: () => SqliteModule | null = defaultLoader;

/** For tests: the loader `node:sqlite` comes from (one that returns null stands for a Node without it). None restores it. */
export function setSqliteLoader(fn?: () => SqliteModule | null): void {
  loader = fn ?? defaultLoader;
  cache.clear();
}

/** The database a session's log sits beside, or undefined for an older flat `<id>.jsonl` log, which has none. */
export function copilotTodosDb(eventsFile: string): string | undefined {
  return path.basename(eventsFile).toLowerCase() === 'events.jsonl' ? path.join(path.dirname(eventsFile), 'session.db') : undefined;
}

/** What Copilot CLI's `todos.status` holds (`CHECK(status IN ('pending', 'in_progress', 'done', 'blocked'))`), as a TodoStatus. */
export function copilotTodoStatus(value: unknown): TodoStatus {
  switch (String(value ?? '').trim().toLowerCase()) {
    case 'done':
      return 'done';
    case 'in_progress':
      return 'active';
    case 'blocked':
      return 'blocked';
    default:
      return 'pending';
  }
}

interface Cached {
  sig: string;
  todos: Todo[] | undefined;
}

const cache = new Map<string, Cached>();

function stat(file: string): fs.Stats | undefined {
  try {
    return fs.statSync(file);
  } catch {
    return undefined;
  }
}

/** The SQLite header's first 16 bytes, and byte 18 (2 when the database is in WAL mode). */
function header(file: string): { sqlite: boolean; wal: boolean } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(19);
    const n = fs.readSync(fd, buf, 0, 19, 0);
    return { sqlite: n === 19 && buf.toString('latin1', 0, 16) === 'SQLite format 3\0', wal: buf[18] === 2 };
  } catch {
    return { sqlite: false, wal: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Nothing to do.
      }
    }
  }
}

/**
 * Whether an error says another connection holds the database, or the read caught a page mid-write, so the last list
 * read still stands and the next read tries again.
 */
const isBusy = (err: unknown): boolean => /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked|disk image is malformed/i.test(String((err as Error)?.message ?? err));

/**
 * The session's to-dos as Copilot CLI's database holds them, in the order they were made, or undefined when there is
 * no list to read (see the top of this file). A table with no rows is an empty list.
 *
 * How it opens, so as never to write (docs/dev/copilot-chat.md):
 * - Not a SQLite file (missing, empty, anything else): not opened at all.
 * - A WAL database with no `-wal` file beside it (no writer has it open): opened as `immutable`, since even a
 *   read-only open of such a database creates the `-wal` and `-shm` files. Copilot CLI 1.0.123's is not WAL.
 * - Otherwise (the rollback journal Copilot CLI uses, or WAL with a writer live): a read-only open with SQLite's own
 *   locking, which never creates a file for a rollback database and finds the WAL files already there.
 * A database another connection holds (busy) keeps the last list read. The list is cached on the files' size and time,
 * so a page re-render with nothing changed does not open the database again.
 */
export function readCopilotTodos(eventsFile: string): Todo[] | undefined {
  const db = copilotTodosDb(eventsFile);
  if (!db) {
    return undefined;
  }
  const main = stat(db);
  if (!main?.isFile()) {
    cache.delete(db);
    return undefined;
  }
  const wal = stat(`${db}-wal`);
  const journal = stat(`${db}-journal`);
  const sig = [main.size, main.mtimeMs, wal?.size, wal?.mtimeMs, journal?.size, journal?.mtimeMs].join(':');
  const last = cache.get(db);
  if (last && last.sig === sig) {
    return last.todos?.map((t) => ({ ...t }));
  }
  const sqlite = loader();
  if (!sqlite) {
    return undefined;
  }
  const head = header(db);
  if (!head.sqlite) {
    cache.set(db, { sig, todos: undefined });
    return undefined;
  }
  let todos: Todo[] | undefined;
  let conn: SqliteDatabase | undefined;
  try {
    conn =
      head.wal && !wal
        ? new sqlite.DatabaseSync(`${pathToFileURL(db).href}?immutable=1`, { readOnly: true })
        : new sqlite.DatabaseSync(db, { readOnly: true, timeout: 50 });
    todos = readTodos(conn);
  } catch (err) {
    if (isBusy(err)) {
      // Not cached: the next read tries again.
      return last?.todos?.map((t) => ({ ...t }));
    }
    todos = undefined;
  } finally {
    try {
      conn?.close();
    } catch {
      // Nothing to do.
    }
  }
  cache.set(db, { sig, todos });
  return todos?.map((t) => ({ ...t }));
}

/** The `todos` rows: the model writes the SQL, so only the columns that are there are read. */
function readTodos(conn: SqliteDatabase): Todo[] | undefined {
  const cols = new Set(conn.prepare("SELECT name FROM pragma_table_info('todos')").all().map((r) => String(r.name).toLowerCase()));
  if (!cols.size) {
    return undefined;
  }
  const text = cols.has('title') ? 'title' : cols.has('id') ? 'id' : undefined;
  if (!text) {
    return undefined;
  }
  const status = cols.has('status') ? 'status' : 'NULL';
  const order = cols.has('created_at') ? 'created_at, rowid' : 'rowid';
  let rows: Record<string, unknown>[];
  try {
    rows = conn.prepare(`SELECT ${text} AS text, ${status} AS status${cols.has('id') ? ', id' : ''} FROM todos ORDER BY ${order} LIMIT ${MAX_TODOS}`).all();
  } catch {
    // A table made WITHOUT ROWID has no rowid to order by.
    rows = conn.prepare(`SELECT ${text} AS text, ${status} AS status${cols.has('id') ? ', id' : ''} FROM todos LIMIT ${MAX_TODOS}`).all();
  }
  const out: Todo[] = [];
  for (const r of rows) {
    const t = r.text ?? r.id;
    if (t === null || t === undefined || String(t).trim() === '') {
      continue;
    }
    out.push({ text: String(t).trim(), status: copilotTodoStatus(r.status) });
  }
  return out;
}
