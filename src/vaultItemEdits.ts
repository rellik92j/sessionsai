import type { Item, Priority, Status } from '../vendor/vault/host.cjs';
import { normalizePath } from './format';
import type { VaultRules } from './vaultHost';
import { realFolder } from './vaultServer';
import { recordedVault } from './workerWorktrees';

/**
 * The edits the agent vault's item panel makes (SA-436), checked in the extension host before anything reaches the
 * vault. A message from the page is never trusted: it names no key (every write goes to the panel's own item), and
 * every value is checked here first. Core checks again when it writes, and its refusal is shown as it is
 * (`coreErrorText`). No vscode import, so the tests run it as it is.
 */

/** A value that passed, or the sentence saying why it did not. */
export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

const ok = <T>(value: T): Checked<T> => ({ ok: true, value });
const no = <T>(reason: string): Checked<T> => ({ ok: false, reason });

/**
 * An item across vaults (SA-644): another vault can have an item with the same key. A vault goes by its real folder, as for
 * a worker's start (SA-556).
 */
export function vaultItemId(root: string | undefined, key: string): string {
  return `${normalizePath(recordedVault(root, realFolder).vault)}\0${key}`;
}

/** The longest summary the vault's MCP server accepts. */
export const SUMMARY_MAX = 255;
/** The longest assignee the vault's MCP server accepts. */
export const ASSIGNEE_MAX = 120;
/** The longest label core accepts. */
export const LABEL_MAX = 60;
/** A cap on a description from the panel, so one message cannot write an unbounded file. */
export const DESCRIPTION_MAX = 100_000;

const LINE_BREAK = /[\r\n\u2028\u2029]/;

/** A summary: trimmed, one line, 1 to 255 characters. */
export function checkSummary(text: unknown): Checked<string> {
  if (typeof text !== 'string') return no('A summary is text.');
  const v = text.trim();
  if (!v) return no('A summary cannot be empty.');
  if (LINE_BREAK.test(v)) return no('A summary is one line.');
  if (v.length > SUMMARY_MAX) return no(`A summary is at most ${SUMMARY_MAX} characters.`);
  return ok(v);
}

/** A description: markdown text, at most 100,000 characters. Empty clears it. */
export function checkDescription(text: unknown): Checked<string> {
  if (typeof text !== 'string') return no('A description is text.');
  if (text.length > DESCRIPTION_MAX) return no(`A description is at most ${DESCRIPTION_MAX.toLocaleString('en-US')} characters.`);
  return ok(text);
}

/**
 * An assignee: trimmed, 1 to 120 characters, one line, and never "me" (the vault's anonymous default, which the
 * protocol forbids). null or blank means unassigned.
 */
export function checkAssignee(text: unknown): Checked<string | null> {
  if (text === null || text === undefined) return ok(null);
  if (typeof text !== 'string') return no('An assignee is text.');
  const v = text.trim();
  if (!v) return ok(null);
  if (LINE_BREAK.test(v)) return no('An assignee is one line.');
  if (v.length > ASSIGNEE_MAX) return no(`An assignee is at most ${ASSIGNEE_MAX} characters.`);
  if (v.toLowerCase() === 'me') return no('"me" names nobody: use a name.');
  return ok(v);
}

/** A label: trimmed, 1 to 60 characters, one line, with no comma (the desktop app's form splits labels on commas). */
export function checkLabel(text: unknown): Checked<string> {
  if (typeof text !== 'string') return no('A label is text.');
  const v = text.trim();
  if (!v) return no('A label cannot be empty.');
  if (LINE_BREAK.test(v)) return no('A label is one line.');
  if (v.includes(',')) return no('A label has no comma.');
  if (v.length > LABEL_MAX) return no(`A label is at most ${LABEL_MAX} characters.`);
  return ok(v);
}

/** What to add and remove to go from `current` to `picked`, each once, in the order given. */
export function labelDiff(current: readonly string[], picked: readonly string[]): { add: string[]; remove: string[] } {
  const have = new Set(current);
  const want = new Set(picked);
  return {
    add: [...want].filter((l) => !have.has(l)),
    remove: [...have].filter((l) => !want.has(l)),
  };
}

/**
 * Text as core stores it, for "did it change on disk" checks: line endings as LF and no surrounding whitespace. Core
 * turns CRLF into LF and trims a description's end, so comparing raw text would see a change that isn't one.
 */
export function normalizeText(text: string | undefined): string {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/** Whether the field's value on disk still matches the text the editor was seeded from. */
export function unchangedSince(base: string, onDisk: string | undefined): boolean {
  return normalizeText(base) === normalizeText(onDisk);
}

/** A save from the page: the field, the new text and the text the editor started from. */
export interface TextSave {
  field: 'summary' | 'description';
  text: string;
  base: string;
}

/** A `saveSummary` or `saveDescription` message from the page, checked; anything else is refused. */
export function parseTextSave(msg: unknown): Checked<TextSave> {
  const m = (msg ?? {}) as { type?: unknown; text?: unknown; base?: unknown };
  const field = m.type === 'saveSummary' ? 'summary' : m.type === 'saveDescription' ? 'description' : undefined;
  if (!field) return no('Not a save.');
  if (typeof m.base !== 'string') return no('The save has no starting text.');
  const checked = field === 'summary' ? checkSummary(m.text) : checkDescription(m.text);
  return checked.ok ? ok({ field, text: checked.value, base: m.base }) : no(checked.reason);
}

/** The assignees and labels a vault has, for the pickers. */
export interface KnownValues {
  assignees: string[];
  labels: string[];
}

/** The vault's assignees and labels, each once and sorted, for the pickers. "me" is left out. */
export function knownValues(items: readonly Pick<Item, 'assignee' | 'labels'>[]): KnownValues {
  const assignees = new Set<string>();
  const labels = new Set<string>();
  for (const i of items) {
    if (i.assignee && i.assignee.toLowerCase() !== 'me') assignees.add(i.assignee);
    for (const l of i.labels ?? []) labels.add(l);
  }
  const sort = (s: Set<string>) => [...s].sort((a, b) => a.localeCompare(b));
  return { assignees: sort(assignees), labels: sort(labels) };
}

/** The statuses the workflow allows from `from`, as rules.cjs `TRANSITIONS` says; none for a status it doesn't know. */
export function legalMoves(transitions: Readonly<Record<string, readonly Status[]>>, from: string): readonly Status[] {
  return Object.prototype.hasOwnProperty.call(transitions, from) ? transitions[from] : [];
}

/** Whether `to` is one of the vault's priorities. */
export function isPriority(priorities: readonly string[], to: unknown): to is Priority {
  return typeof to === 'string' && priorities.includes(to);
}

/**
 * Core's refusal as a sentence. A validation failure arrives as a zod issue list in JSON; each issue becomes
 * "field: message". Anything else is core's own sentence, shown as it is.
 */
export function coreErrorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      const issues = JSON.parse(trimmed) as Array<{ path?: unknown; message?: unknown }>;
      if (Array.isArray(issues) && issues.length && issues.every((i) => i && typeof i.message === 'string')) {
        return issues
          .map((i) => {
            const where = Array.isArray(i.path) ? i.path.filter((p) => typeof p === 'string' || typeof p === 'number').join('.') : '';
            return where ? `${where}: ${i.message}` : String(i.message);
          })
          .join('; ');
      }
    } catch {
      // Not JSON after all: shown as it is.
    }
  }
  return text;
}

// ------------------------------------------------------------ comments (SA-454)

/** A cap on a comment from the panel, so one message cannot write an unbounded file. */
export const COMMENT_MAX = 100_000;

/** The comment author setting, under `claudeSessions`, and what it is when unset. */
export const COMMENT_AUTHOR_SETTING = 'agentVault.commentAuthor';
export const COMMENT_AUTHOR_DEFAULT = 'user';

/**
 * The first todo-vault release whose `VaultService.addComment` stores the author it is given (TV-75). v0.11.0 and
 * before take the argument and sign every comment "me"; the tests hold the vendored manifest to this.
 */
export const SIGNED_COMMENTS_SINCE = '0.12.0';

/** A comment's body: text that is not blank, at most 100,000 characters, with surrounding whitespace trimmed. */
export function checkCommentBody(text: unknown): Checked<string> {
  if (typeof text !== 'string') return no('A comment is text.');
  const v = text.trim();
  if (!v) return no('A comment cannot be empty.');
  if (v.length > COMMENT_MAX) return no(`A comment is at most ${COMMENT_MAX.toLocaleString('en-US')} characters.`);
  return ok(v);
}

/**
 * The name the panel signs comments with, from the setting: trimmed, one line, 1 to 120 characters, and never "me",
 * the vault's anonymous default, which the protocol forbids. Unset is the default, "user".
 */
export function commentAuthor(setting: unknown): Checked<string> {
  if (setting === undefined || setting === null) return ok(COMMENT_AUTHOR_DEFAULT);
  if (typeof setting !== 'string') return no('Comment Author is not text.');
  const v = setting.trim();
  if (!v) return no('Comment Author is empty.');
  if (LINE_BREAK.test(v)) return no('Comment Author is one line.');
  if (v.length > ASSIGNEE_MAX) return no(`Comment Author is at most ${ASSIGNEE_MAX} characters.`);
  if (v.toLowerCase() === 'me') return no('"me" names nobody: Comment Author needs a name.');
  return ok(v);
}

/** Whether version `v` ("0.12.0", "1.2.3-beta") is at least `min`, by its numeric major.minor.patch. */
export function versionAtLeast(v: string | undefined, min: string): boolean {
  const parse = (s: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(s)?.slice(1).map(Number);
  const a = v === undefined ? undefined : parse(v);
  const b = parse(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/** Where a card is ranked (SA-527): right after a card of its column, or right before one. */
export type RankPlace = { after: string; before?: undefined } | { before: string; after?: undefined };

/**
 * The two items that ranking `item` at `place` puts it between, for core's `moveItem`, or undefined when it is there
 * already. They are neighbours in the project's order of open or of closed items, in whatever column: core refuses two
 * that are no longer in that order, so one that another program closes just before the write can't take the card to the
 * wrong place. At the top only the second is named, and at the end neither, which core takes as the end.
 */
export function rankBetween(items: readonly Item[], item: Item, place: RankPlace, rules: Pick<VaultRules, 'isClosed' | 'compareByManualRank'>): { after?: string; before?: string } | undefined {
  const closed = rules.isClosed(item.status);
  const side = items.filter((i) => i.project === item.project && rules.isClosed(i.status) === closed).sort(rules.compareByManualRank);
  const column = side.filter((i) => i.status === item.status).map((i) => i.key);
  const at = column.indexOf(item.key);
  if (place.after !== undefined ? at > 0 && column[at - 1] === place.after : at >= 0 && column[at + 1] === place.before) {
    return undefined;
  }
  const others = side.map((i) => i.key).filter((k) => k !== item.key);
  const next = place.after !== undefined ? others.indexOf(place.after) + 1 : others.indexOf(place.before);
  const [after, before] = [others[next - 1], others[next]];
  return before === undefined ? {} : { ...(after === undefined ? {} : { after }), before };
}

/** How long a write may take before the panel says it is still being made. */
export const SLOW_WRITE_MS = 1000;
/** The same for a card moved in the vault tab, which says itself that it is being saved (SA-518, SA-527). */
export const SLOW_MOVE_MS = 5000;

/**
 * Runs `write`, and calls `notice` with a promise that settles with it if it is still running after `afterMs`. A
 * write normally takes milliseconds, so nothing is shown; one waiting on the vault's write lock (another process is
 * writing, or a crashed one left the lock, for up to 30 s) gets a progress notice instead of a panel that looks
 * stuck. Resolves or rejects as `write` does.
 */
export function withSlowNotice<T>(
  write: () => Promise<T>,
  notice: (done: Promise<void>) => void,
  afterMs = SLOW_WRITE_MS,
): Promise<T> {
  const work = write();
  const done = work.then(
    () => undefined,
    () => undefined,
  );
  const timer = setTimeout(() => notice(done), afterMs);
  void done.then(() => clearTimeout(timer));
  return work;
}
