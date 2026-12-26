import { execFile } from 'child_process';
import type { Item, VaultService } from '../vendor/vault/host.cjs';
import { vaultGitEnv } from './vaultGitEnv';

/**
 * An item's history of changes, for the item panel's History section (SA-520): one read of core's
 * `VaultService.getHistory`, and what each commit changed in words. The wording is SessionsAI's own, since the bundle
 * exports none. No vscode import, so the tests run it as it is.
 */

// The bundle's types export only the service, so the rest are read off it.
type HistoryPage = Awaited<ReturnType<VaultService['getHistory']>>;
type HistoryEntry = HistoryPage['entries'][number];
type FileChange = HistoryEntry['files'][number];
type FieldChange = FileChange['fields'][number];

/** How many more changes each Show Older Changes asks for. */
export const HISTORY_STEP = 25;
/**
 * The most shown, core's own limit for one read. Pages always start at the newest change and grow, because core's
 * `offset` is wrong for one item: git's `--skip` counts every commit in the vault, not only the item's, when it
 * follows a file through renames.
 */
export const HISTORY_MAX = 100;

const VALUE_MAX = 160;
const COMMENT_MAX = 240;
/** At most this many lines for one change. */
const LINES_MAX = 12;

/** One line of a change: a field with its values before and after, or a plain sentence. */
export type HistoryLine = { field: string; before: string; after: string } | { text: string };

/** One change (a commit), newest first in a list. */
export interface HistoryRow {
  /** The commit's hash: the row's identity across redraws. */
  id: string;
  /** ISO time of the commit. */
  at: string;
  lines: HistoryLine[];
}

/** What the section shows. `note` stands above the rows. `none` and `off` (a vault that keeps no history) say so in `message`; `failed` says why. */
export type ItemHistory =
  | { kind: 'entries'; rows: HistoryRow[]; more: boolean; capped: boolean; note?: string }
  | { kind: 'none' | 'off' | 'failed'; message: string };

/** The page's `limit`, as one this module serves. */
export function historyLimit(asked: unknown): number {
  const n = typeof asked === 'number' && Number.isFinite(asked) ? Math.ceil(asked / HISTORY_STEP) * HISTORY_STEP : HISTORY_STEP;
  return Math.min(Math.max(n, HISTORY_STEP), HISTORY_MAX);
}

// ------------------------------------------------------------------ wording

const ABSENT = 'none';

/** Fields whose name read apart into words is not what the panel calls them. */
const FIELD_LABELS: Record<string, string> = {
  key: 'Key',
  'sync.jiraKey': 'Jira key',
  'sync.jiraId': 'Jira id',
  'sync.lastPushedAt': 'Pushed to Jira',
  'sync.state': 'Jira sync',
};

/** What one entry of a list field is called, for "1 link added". */
const ENTRY_NOUNS: Record<string, string> = { comments: 'comment', links: 'link', attachments: 'attachment', labels: 'label', dependsOn: 'dependency' };

const STATUS_LABELS: Record<string, string> = { todo: 'To do', in_progress: 'In progress', in_review: 'In review', blocked: 'Blocked', done: 'Done', disregard: 'Disregarded' };

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `startDate` -> "Start date". A field SessionsAI does not know is named the same way. */
export function fieldLabel(field: string): string {
  return Object.hasOwn(FIELD_LABELS, field) ? FIELD_LABELS[field] : cap(field.replace(/[._]/g, ' ').replace(/([a-z])([A-Z])/g, (_m, a: string, b: string) => `${a} ${b.toLowerCase()}`));
}

/** Text on one line, cut to `max` characters. */
export function shorten(text: string, max = VALUE_MAX): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

function value(field: string, v: string | undefined): string {
  if (v === undefined || v === '') {
    return ABSENT;
  }
  if (field === 'status') {
    return Object.hasOwn(STATUS_LABELS, v) ? STATUS_LABELS[v] : v;
  }
  return field === 'priority' || field === 'type' || field === 'cadence' ? cap(v) : shorten(v);
}

type ItemComments = NonNullable<Item['comments']>;

/** "Comment by reviewer: …"; the author is left out unless the item's own comments name exactly one for that text. */
function commentLine(body: string, comments: ItemComments): string {
  const authors = new Set(comments.filter((c) => c.body === body).map((c) => c.author));
  const author = authors.size === 1 ? [...authors][0] : undefined;
  return `Comment added${author ? ` by ${author}` : ''}: ${shorten(body, COMMENT_MAX)}`;
}

function fieldLines(change: FieldChange, at: string, comments: ItemComments): HistoryLine[] {
  const { field } = change;
  if (field === 'comments' && change.before === undefined && change.after !== undefined) {
    // Up to v0.15.0 core gave only a count for a list's first entries. Comments only append, so they are the item's
    // first ones, unless one is newer than this change (its time has no milliseconds), which means the file was edited by hand.
    const first = comments.slice(0, Number(change.after));
    if (first.length === Number(change.after) && first.every((c) => Date.parse(c.at) < Date.parse(at) + 1000)) {
      return first.map((c) => ({ text: commentLine(c.body, comments) }));
    }
  }
  if (change.items?.length) {
    return change.items.map((e) => {
      if (field === 'comments' && e.op === 'added') {
        return { text: commentLine(e.after ?? '', comments) };
      }
      const noun = cap(Object.hasOwn(ENTRY_NOUNS, field) ? ENTRY_NOUNS[field] : fieldLabel(field));
      return e.op === 'changed'
        ? { field: `${noun} changed`, before: value(field, e.before), after: value(field, e.after) }
        : { text: `${noun} ${e.op}: ${value(field, e.op === 'added' ? e.after : e.before)}` };
    });
  }
  if (field === 'comments' || field === 'links' || field === 'attachments') {
    const added = change.before === undefined;
    const n = Number(added ? change.after : change.before);
    if ((added || change.after === undefined) && Number.isInteger(n)) {
      return [{ text: `${n} ${ENTRY_NOUNS[field]}${n === 1 ? '' : 's'} ${added ? 'added' : 'removed'}` }];
    }
  }
  return [{ field: fieldLabel(field), before: value(field, change.before), after: value(field, change.after) }];
}

const KIND_TEXT: Partial<Record<FileChange['kind'], string>> = {
  added: 'Created',
  deleted: 'Deleted',
  trashed: 'Moved to the trash',
  restored: 'Restored from the trash',
};

/**
 * Core reads git's paths from the repository's root, so in a vault that is a folder inside a larger repository it takes
 * no file for an item and says nothing about what changed.
 */
const outsideCore = (file: FileChange) => file.subject === 'other' && /\/items\/[^/]+\.md$/.test(file.path);

const NESTED_NOTE = "What changed can't be shown, because this vault is a folder inside a larger Git repository.";

/** The commits in which core itself changes the keys of items, by the subjects it gives them. */
const REKEYED = /^(Rename project|Move) \S+ to /;

/**
 * Whether the item starts at this change, so that everything older is another item's. Git follows copies as well as
 * renames, so an item made with much the same text as another continues into that one's history. Only a change that
 * brings the file from another path can be the start: an `id` edited in place is a change like any other. A copy always
 * is, since the file it was made from is still there. A rename is when the `id` changed: an item keeps it when its key
 * changes. Where core gives no ids (see `outsideCore`), a rename is the item's own only to or from the trash, or in a
 * commit core made to change keys, so there a key changed and committed by hand ends the list early.
 */
function startsItem(entry: HistoryEntry): boolean {
  return entry.files.some((f) => {
    if (f.fromPath === undefined) {
      return false;
    }
    if (f.kind === 'modified' || f.fields.some((c) => c.field === 'id')) {
      return true;
    }
    return f.subject === 'other' && ![f.fromPath, f.path].some((p) => /(^|\/)\.trash\/items\//.test(p)) && !REKEYED.test(entry.subject);
  });
}

/**
 * The index of the change the item starts at, or -1. A file copied byte for byte has no lines in git's patch for core to
 * read its paths from, and neither has a change of file mode, so core gives both an empty path. The changes on either
 * side tell them apart: only across a copy does the file have another path before than after. With no older change on
 * the page, as when the copy is its last row, it cannot be told yet: the row reads as a save with no visible change, and
 * Show Older Changes puts it right, except at `HISTORY_MAX`, where there is no larger page.
 */
function itemStart(entries: HistoryEntry[]): number {
  /** Where the file was before the changes seen so far. */
  let from: string | undefined;
  return entries.findIndex((entry, i) => {
    if (startsItem(entry)) {
      return true;
    }
    const file = entry.files[0];
    if (file?.path === '') {
      const older = entries.slice(i + 1).find((e) => e.files[0]?.path)?.files[0].path;
      return from !== undefined && older !== undefined && older !== from;
    }
    from = file ? (file.fromPath ?? file.path) : from;
    return false;
  });
}

function fileLines(file: FileChange, at: string, comments: ItemComments): HistoryLine[] {
  const lines: HistoryLine[] = [];
  const kind = KIND_TEXT[file.kind];
  if (kind) {
    lines.push({ text: kind });
  }
  if (outsideCore(file)) {
    return kind ? lines : [{ text: 'Changed' }];
  }
  if (file.unparsed) {
    lines.push({ text: file.unparsed === 'partial' ? 'Changed, but the change is too large to describe' : 'Changed, but the file could not be read as an item' });
    return lines;
  }
  // The lists come last: their entries take a line each, and can fill all that are shown (LINES_MAX).
  const isList = (c: FieldChange) => !!c.items?.length;
  const say = (fields: FieldChange[]) => fields.flatMap((c) => fieldLines(c, at, comments));
  lines.push(...say(file.fields.filter((c) => !isList(c))));
  if (file.bodyChanged) {
    const d = file.body;
    lines.push({ text: d && !d.truncated ? `Description edited: ${d.added} line${d.added === 1 ? '' : 's'} added, ${d.removed} removed` : 'Description edited' });
  }
  lines.push(...say(file.fields.filter(isList)));
  return lines;
}

/** One commit as the section shows it. `comments` are the item's as they are now, which name their authors. */
export function historyRow(entry: HistoryEntry, comments: ItemComments = []): HistoryRow {
  const lines = entry.files.flatMap((f) => fileLines(f, entry.at, comments));
  if (lines.length > LINES_MAX) {
    const hidden = lines.length - (LINES_MAX - 1);
    lines.splice(LINES_MAX - 1, hidden, { text: `${hidden} more changes` });
  }
  return { id: entry.hash, at: entry.at, lines: lines.length ? lines : [{ text: 'Saved with no visible change' }] };
}

/** A page of commits as the section shows it, ending with the item's own first change. */
function pageRows(page: HistoryPage, comments: ItemComments | undefined, limit: number): ItemHistory {
  const start = itemStart(page.entries);
  const own = start < 0 ? page.entries : page.entries.slice(0, start);
  const rows = own.map((e) => historyRow(e, comments));
  if (start >= 0) {
    rows.push({ id: page.entries[start].hash, at: page.entries[start].at, lines: [{ text: 'Created' }] });
  }
  const older = start < 0 && page.hasMore;
  return {
    kind: 'entries',
    rows,
    more: older && limit < HISTORY_MAX,
    capped: older && limit >= HISTORY_MAX,
    ...(own.some((e) => e.files.some(outsideCore)) ? { note: NESTED_NOTE } : {}),
  };
}

// ------------------------------------------------------------------ reading

/** How a git command ended. `missing`: git could not be started. */
export interface GitRun {
  ok: boolean;
  missing?: boolean;
  stdout: string;
  stderr: string;
}

const runGit = (cwd: string, args: string[]): Promise<GitRun> =>
  new Promise((resolve) => {
    // In English, since `whyEmpty` reads what git says.
    execFile('git', args, { cwd, timeout: 30_000, windowsHide: true, encoding: 'utf8', env: { ...vaultGitEnv(process.env), LC_ALL: 'C' } }, (err, stdout, stderr) =>
      resolve({ ok: !err, missing: (err as NodeJS.ErrnoException | null)?.code === 'ENOENT', stdout, stderr }),
    );
  });

const NONE: ItemHistory = { kind: 'none', message: 'No changes to this item have been recorded yet.' };
/** After a colon, since a reason from core or git can start in lower case. */
const failed = (why: string): ItemHistory => ({ kind: 'failed', message: `This item's history could not be read${why ? `: ${why}` : '.'}` });

/**
 * Why core's page came back empty. Up to v0.15.0 core answered a git command that failed the same way as an item with no
 * commits, so git is asked about this item's file. Since v0.16.0 a failed read rejects instead.
 */
async function whyEmpty(root: string, key: string, live: () => boolean, git: typeof runGit): Promise<ItemHistory> {
  const log = await git(root, ['log', '-1', '--format=%H', '--', `items/${key}.md`]);
  if (log.ok) {
    if (log.stdout.trim()) {
      return failed('');
    }
    return live() && (await git(root, ['check-ignore', '-q', '.'])).ok
      ? { kind: 'off', message: 'This vault keeps no history: the Git repository it is in ignores its folder.' }
      : NONE;
  }
  if (log.missing) {
    return failed('Git was not found.');
  }
  if (/not a git repository/i.test(log.stderr)) {
    return { kind: 'off', message: 'This vault keeps no history: its folder is not in a Git repository.' };
  }
  if (/does not have any commits yet/i.test(log.stderr)) {
    return NONE;
  }
  return failed(shorten(log.stderr.split('\n').find((l) => l.trim()) ?? 'Git did not answer.', 300));
}

/**
 * The item's latest `limit` changes. `live` turns false when the vault was let go of meanwhile: no further git process
 * is started in its folder, and the answer is undefined.
 */
export async function readItemHistory(
  service: { getHistory(query: { key: string; limit: number }): Promise<HistoryPage> },
  root: string,
  item: Item,
  limit: number,
  live: () => boolean,
  git: typeof runGit = runGit,
): Promise<ItemHistory | undefined> {
  let result: ItemHistory;
  try {
    const page = await service.getHistory({ key: item.key, limit });
    if (!live()) {
      return undefined;
    }
    result = page.entries.length ? pageRows(page, item.comments, limit) : await whyEmpty(root, item.key, live, git);
  } catch (err) {
    // Core's own sentence for this (v0.16.0) says the same as `failed` before it gives git's reason.
    result = failed((err instanceof Error ? err.message : String(err)).replace(/^This vault's history could not be read: /, ''));
  }
  return live() ? result : undefined;
}

/**
 * Whether the item was saved after the newest change listed. A change from outside is seen on disk a moment before its
 * writer commits it, so the panel reads again. Git keeps whole seconds: a save in the newest change's own second may be
 * that change or a later one, and counts as later for as long as its commit could still be on its way.
 */
export function historyBehind(item: Item, history: ItemHistory, now = Date.now()): boolean {
  if (history.kind === 'none') {
    return true;
  }
  if (history.kind !== 'entries') {
    return false;
  }
  const saved = Date.parse(item.updated);
  const newest = Date.parse(history.rows[0].at);
  return newest + 1000 <= saved || (newest <= saved && now - saved < 5000);
}
