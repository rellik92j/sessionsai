import type { Item, Status, VaultSnapshot } from '../vendor/vault/host.cjs';
import { unreadKeys, type VaultRules } from './vaultHost';
import type { PickStart, RowOp } from './vaultItemEditor';
import { KnownValues, knownValues, RankPlace } from './vaultItemEdits';
import { parseItemKey } from './vaultItemModel';
import { openItems, rowBuilder, statusLabel, statusOrder, VaultProjectChip, VaultRow } from './vaultItems';

/**
 * What the agent vault's editor tab (SA-496) shows: every item of the vault as a row, and the order of the rows for the
 * grouping and the sort the user chose. The rows are the Agent Vault view's own (`rowBuilder`), and the order comes from
 * core: `boardColumns` for the status groups, `backlogOrder` for children under their parents. rules.cjs is CommonJS and
 * the page loads no bundle, so ordering runs here, and the page draws the keys in the order it is given. Filtering, and
 * what is collapsed or hidden, are the page's (media/vaultTabRows.js). No vscode import, so the tests run it as it is.
 *
 * The same items as cards (SA-497) are core's `boardLanes`. Both ways to lay them out go with every model, as keys only,
 * so the page changes between the list, the cards and the lanes at once, with nothing to wait for.
 */

export const TAB_GROUPS = ['none', 'status', 'parent'] as const;
export type TabGroup = (typeof TAB_GROUPS)[number];

export const TAB_COLUMNS = ['key', 'type', 'summary', 'status', 'priority', 'due', 'assignee', 'category', 'updated'] as const;
export type TabColumn = (typeof TAB_COLUMNS)[number];

export interface TabSort {
  column: TabColumn;
  dir: 'asc' | 'desc';
}

/** How the rows are arranged: the grouping, and the sorted column, or null for core's own order. */
export interface TabView {
  group: TabGroup;
  sort: TabSort | null;
}

/** By status and unsorted, so the tab first looks like the sidebar's view. */
export const DEFAULT_TAB_VIEW: TabView = { group: 'status', sort: null };

/** One row of the tab: the sidebar's row, with what only the tab needs. */
export interface TabRow extends VaultRow {
  /** Done or disregard, by rules `isClosed`. */
  closed: boolean;
  /** When the item last changed, as the vault has it (ISO). */
  updated?: string;
  /** Who asked for the work, as written on the item. */
  reporter?: string;
  /** The day the work is meant to begin, and the day it is due (YYYY-MM-DD). The page compares them with its own today. */
  startDate?: string;
  dueDate?: string;
  /** The key of the item it is under. The page reads what that item is from its own row. */
  parent?: string;
  /** No item of the vault has that key. A parent with neither of these two nor a row is in an archived project. */
  parentMissing?: true;
  /** The vault has a file for that item, but it could not be read. */
  parentUnread?: true;
}

/** A row's place: its key, and how deep it sits under its parents (0 unless grouped by parent). */
export interface TabEntry {
  key: string;
  depth: number;
}

/** A run of rows: one per status when grouped by status, otherwise one with no status. */
export interface TabSection {
  status?: Status;
  label?: string;
  closed?: boolean;
  entries: TabEntry[];
}

/** One lane of the cards: core's board lane, as keys. */
export interface TabLane {
  /** The lane's project; null in the one lane that holds every project. */
  project: string | null;
  /** The keys in each column, in the order of `TabBoard.columns`. */
  cells: string[][];
}

/** The items as cards in status columns, in the order the desktop app's board has them. */
export interface TabBoard {
  columns: Array<{ status: Status; label: string; closed: boolean }>;
  /** Every project in one lane. */
  together: TabLane[];
  /** One lane for each project that has items, in the projects' order. */
  byProject: TabLane[];
  /** Every key in the order a column has its cards, which is the same in each, so a card being moved has a place (SA-518). */
  order: string[];
  /** The statuses the workflow lets an item move to, by the one it has. */
  moves: VaultRules['TRANSITIONS'];
}

export interface VaultTabModel {
  projects: VaultProjectChip[];
  /** Every item outside archived projects, in the snapshot's order. */
  rows: TabRow[];
  /** The types the rows have, in core's order, and their reporters, for the filters (SA-521). */
  types: string[];
  reporters: string[];
  /** Each status's words. */
  statusLabels: Record<string, string>;
  /** Files core could not parse; the page says so rather than hide them. */
  errors: number;
  view: TabView;
  sections: TabSection[];
  board: TabBoard;
}

type TabRules = Pick<VaultRules, 'STATUSES' | 'PRIORITIES' | 'ITEM_TYPES' | 'TRANSITIONS' | 'boardColumns' | 'boardLanes' | 'visibleBoardStatuses' | 'backlogOrder' | 'isClosed'>;

/**
 * The vault as last read, kept so that a new sort or grouping, and a tab shown again while the vault opens, need no read
 * from disk. The items are without their texts, which nothing here uses and which are most of a vault's size.
 */
export interface VaultTabBase {
  /** The folder of the vault this is of. */
  root: string;
  projects: VaultProjectChip[];
  items: Item[];
  rows: TabRow[];
  /** The assignees and labels of the whole vault, archived projects included, for the pickers. */
  known: KnownValues;
  errors: number;
  /** The keys of the items whose files could not be read. */
  unread: ReadonlySet<string>;
  rules: TabRules;
}

type Dependencies = (key: string) => Array<{ key: string; item: Item | undefined }>;

/** An item without its texts. */
const bare = (i: Item): Item => ({ ...i, description: '', comments: [], links: [], attachments: [] });

/** The rows of `items`, which are those of `all`, the whole vault, outside archived projects. `unread` is the base's. */
function tabRows(items: readonly Item[], all: readonly Item[], unread: ReadonlySet<string>, ready: readonly Item[], dependencies: Dependencies, rules: TabRules): TabRow[] {
  const toRow = rowBuilder(ready, dependencies, rules);
  const known = new Set(all.map((i) => i.key));
  const lost = (parent: string) => (known.has(parent) ? {} : unread.has(parent) ? { parentUnread: true as const } : { parentMissing: true as const });
  return items.map((i) => ({
    ...toRow(i),
    closed: rules.isClosed(i.status),
    ...(i.updated ? { updated: i.updated } : {}),
    ...(i.reporter ? { reporter: i.reporter } : {}),
    ...(i.startDate ? { startDate: i.startDate } : {}),
    ...(i.dueDate ? { dueDate: i.dueDate } : {}),
    ...(i.parent ? { parent: i.parent, ...lost(i.parent) } : {}),
  }));
}

/** The types `items` have, in core's order; one core does not know goes last. */
export function typesOf(items: readonly Pick<Item, 'type'>[], rules: Pick<VaultRules, 'ITEM_TYPES'>): string[] {
  const has = new Set<string>(items.map((i) => i.type));
  const known: string[] = rules.ITEM_TYPES.filter((t) => has.has(t));
  return [...known, ...[...has].filter((t) => !known.includes(t)).sort()];
}

/**
 * The names `items` have as reporter, sorted. Names that differ only in case are one, in the spelling used most and then
 * the first alphabetically, as the desktop app's own list has them.
 */
export function reportersOf(items: readonly Pick<Item, 'reporter'>[]): string[] {
  const people = new Map<string, Map<string, number>>();
  for (const i of items) {
    const name = i.reporter?.trim();
    if (!name) {
      continue;
    }
    const spellings = people.get(name.toLowerCase()) ?? new Map<string, number>();
    spellings.set(name, (spellings.get(name) ?? 0) + 1);
    people.set(name.toLowerCase(), spellings);
  }
  return [...people.values()]
    .map((spellings) => [...spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0])
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/** A grouping and sort as the page sent them, checked against the known ones; anything else falls back to the default. */
export function parseTabView(raw: unknown): TabView {
  const v = (raw ?? {}) as { group?: unknown; sort?: { column?: unknown; dir?: unknown } | null };
  const group = TAB_GROUPS.find((g) => g === v.group) ?? DEFAULT_TAB_VIEW.group;
  const column = TAB_COLUMNS.find((c) => c === v.sort?.column);
  const dir = v.sort?.dir;
  return { group, sort: column && (dir === 'asc' || dir === 'desc') ? { column, dir } : null };
}

/** A card dropped on another column (SA-518). */
export interface CardMove {
  /** The page's own name for the move, which the answer gives back. */
  id: string;
  key: string;
  /** The folder of the vault the card was drawn from. */
  root: string;
  /** The status the card had when it was picked up, and the column's. */
  from: string;
  to: string;
}

/** A `move` message from the page; undefined when it is none. The edit checks the statuses (`ItemEdit.move`). */
export function parseMove(raw: unknown): CardMove | undefined {
  const { id, key: rawKey, root, from, to } = (raw ?? {}) as Record<string, unknown>;
  const key = typeof rawKey === 'string' ? parseItemKey(rawKey) : undefined;
  return key && typeof id === 'string' && typeof root === 'string' && typeof from === 'string' && typeof to === 'string' ? { id, key, root, from, to } : undefined;
}

/** A card ranked within its column (SA-527), as `CardMove` has the same fields. `status` is the column's. */
export interface CardRank {
  id: string;
  key: string;
  root: string;
  status: string;
  place: RankPlace;
}

/** A `rank` message from the page, which names one card to go next to; undefined when it is none. */
export function parseRank(raw: unknown): CardRank | undefined {
  const { id, key: rawKey, root, status, after: rawAfter, before: rawBefore } = (raw ?? {}) as Record<string, unknown>;
  const keyOf = (v: unknown) => (typeof v === 'string' ? parseItemKey(v) : undefined);
  const [key, after, before] = [rawKey, rawAfter, rawBefore].map(keyOf);
  if (!key || typeof id !== 'string' || typeof root !== 'string' || typeof status !== 'string' || (rawAfter === undefined) === (rawBefore === undefined)) {
    return undefined;
  }
  const place: RankPlace | undefined = after ? { after } : before ? { before } : undefined;
  return place && (after ?? before) !== key ? { id, key, root, status, place } : undefined;
}

/** Reads what the tab needs from a snapshot. The other arguments are as `buildVaultView` takes them. */
export function buildTabBase(
  root: string,
  snapshot: Pick<VaultSnapshot, 'projects' | 'items' | 'errors'>,
  ready: readonly Item[],
  dependencies: Dependencies,
  rules: TabRules,
): VaultTabBase {
  const projects = snapshot.projects.filter((p) => !p.hidden);
  const hidden = new Set(snapshot.projects.filter((p) => p.hidden).map((p) => p.key));
  const items = snapshot.items.filter((i) => !hidden.has(i.project));
  const unread = new Set(unreadKeys(snapshot.errors));
  return {
    root,
    projects: projects.map((p) => ({ key: p.key, name: p.name, open: p.openItems })),
    items: items.map(bare),
    rows: tabRows(items, snapshot.items, unread, ready, dependencies, rules),
    known: knownValues(snapshot.items),
    errors: snapshot.errors.length,
    unread,
    rules,
  };
}

/**
 * `base` with the vault's items as they are after an edit, so the tab shows it without another read from disk. The other
 * arguments are as `buildTabBase` takes them, all from after the edit: closing an item can make others ready.
 */
export function withItems(base: VaultTabBase, all: readonly Item[], ready: readonly Item[], dependencies: Dependencies): VaultTabBase {
  const { rules } = base;
  const open = openItems(base.projects, all, rules);
  const items = all.filter((i) => open.has(i.project));
  return {
    ...base,
    projects: base.projects.map((p) => ({ ...p, open: open.get(p.key) ?? 0 })),
    items: items.map(bare),
    rows: tabRows(items, all, base.unread, ready, dependencies, rules),
    known: knownValues(all),
  };
}

/** What an edit's picker opens from: the item as last read. Undefined when `base` has no such item. */
export function pickStart(base: VaultTabBase, key: string): PickStart | undefined {
  const item = base.items.find((i) => i.key === key);
  return item && { item, known: base.known };
}

/** What a screen reader hears after an edit. */
export function editedWords(op: RowOp, item: Pick<Item, 'key' | 'status' | 'priority' | 'assignee' | 'labels'>): string {
  switch (op) {
    case 'status':
      return `${item.key} is now ${statusLabel(item.status)}`;
    case 'priority':
      return `${item.key} now has ${item.priority} priority`;
    case 'rank':
      return `${item.key} is saved in its new place`;
    case 'assignee':
      return item.assignee ? `${item.key} is now assigned to ${item.assignee}` : `${item.key} is now unassigned`;
    default:
      return item.labels?.length ? `${item.key} now has the label${item.labels.length === 1 ? '' : 's'} ${item.labels.join(', ')}` : `${item.key} now has no labels`;
  }
}

/** The page's model of `base`, arranged as `view` asks. */
export function buildTabModel(base: VaultTabBase, view: TabView): VaultTabModel {
  return {
    projects: base.projects,
    rows: base.rows,
    types: typesOf(base.items, base.rules),
    reporters: reportersOf(base.items),
    statusLabels: Object.fromEntries(statusOrder(base.rules).map((s) => [s, statusLabel(s)])),
    errors: base.errors,
    view,
    sections: arrange(base, view),
    board: buildBoard(base),
  };
}

/** The cards: every item once in each layout, in the columns and order of core's board. */
export function buildBoard(base: Pick<VaultTabBase, 'items' | 'projects' | 'rules'>): TabBoard {
  const { items, projects, rules } = base;
  const statuses = rules.visibleBoardStatuses(false, 'all');
  const order = projects.map((p) => p.key);
  const lanes = (grouped: boolean): TabLane[] =>
    rules.boardLanes(items, order, grouped, statuses).map((l) => ({ project: l.project, cells: l.columns.map((c) => c.items.map((i) => i.key)) }));
  return {
    columns: statuses.map((status) => ({ status, label: statusLabel(status), closed: rules.isClosed(status) })),
    together: lanes(false),
    byProject: lanes(true),
    // Core's own order, by asking for every item as one column.
    order: rules.boardColumns(items.map((i) => ({ ...i, status: statuses[0] })), order, [statuses[0]])[0].items.map((i) => i.key),
    moves: rules.TRANSITIONS,
  };
}

/** The rows' order for a grouping and a sort. Every item is in it once, whatever the grouping. */
export function arrange(base: Pick<VaultTabBase, 'items' | 'projects' | 'rules'>, view: TabView): TabSection[] {
  const { items, rules } = base;
  const { group, sort } = view;
  const flat = (list: readonly Item[]): TabEntry[] => list.map((i) => ({ key: i.key, depth: 0 }));
  if (group === 'status') {
    // Within a group every row has the same status, so sorting by Status turns the groups round instead.
    const columns = rules.boardColumns(items, base.projects.map((p) => p.key), statusOrder(rules));
    const sections = columns.map((c) => ({
      status: c.status,
      label: statusLabel(c.status),
      closed: rules.isClosed(c.status),
      entries: flat(sort?.column === 'status' ? c.items : sortItems(c.items, sort, rules)),
    }));
    return sort?.column === 'status' && sort.dir === 'desc' ? sections.reverse() : sections;
  }
  const sorted = sortItems(items, sort, rules);
  if (group === 'parent') {
    // backlogOrder keeps its input's order among siblings, so the sort holds at every level.
    return [{ entries: rules.backlogOrder(cutLoops(sorted)).map((r) => ({ key: r.item.key, depth: r.depth })) }];
  }
  return [{ entries: flat(sorted) }];
}

/**
 * The items, with the parent taken off each one that is its own ancestor. Core refuses to write such a loop, but a file
 * edited by hand can hold one, and `backlogOrder`, which starts from the items with no parent, would leave the whole
 * loop out, and everything under it.
 */
function cutLoops(items: Item[]): Item[] {
  const parentOf = new Map(items.map((i) => [i.key, i.parent]));
  const inLoop = (key: string): boolean => {
    const seen = new Set<string>();
    for (let k = parentOf.get(key); k !== undefined && parentOf.has(k) && !seen.has(k); k = parentOf.get(k)) {
      if (k === key) {
        return true;
      }
      seen.add(k);
    }
    return false;
  };
  const looped = items.filter((i) => i.parent && inLoop(i.key));
  if (!looped.length) {
    return items;
  }
  const cut = new Set(looped.map((i) => i.key));
  const roots = looped.map((i) => ({ ...i, parent: undefined }));
  return [...items.filter((i) => !cut.has(i.key)), ...roots];
}

/** Sorts by one column. Items with no value go last both ways, and ties keep the order they came in. */
function sortItems(items: readonly Item[], sort: TabSort | null, rules: TabRules): Item[] {
  if (!sort) {
    return [...items];
  }
  const value = sortValue(sort.column, rules);
  const sign = sort.dir === 'desc' ? -1 : 1;
  return items
    .map((item) => ({ item, v: value(item) }))
    .sort((a, b) => {
      if (a.v === undefined || b.v === undefined) {
        return Number(a.v === undefined) - Number(b.v === undefined);
      }
      return sign * compare(a.v, b.v);
    })
    .map((x) => x.item);
}

const words = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const compare = (a: string | number, b: string | number): number =>
  typeof a === 'number' && typeof b === 'number' ? a - b : words.compare(String(a), String(b));

/**
 * What a column sorts by. Type, status and priority go in core's order (status in the view's), not by their names; a
 * value core does not know goes after those it does.
 */
function sortValue(column: TabColumn, rules: TabRules): (item: Item) => string | number | undefined {
  const rank = (order: readonly string[]) => (v: string | undefined) => {
    if (!v) {
      return undefined;
    }
    const i = order.indexOf(v);
    return i < 0 ? order.length : i;
  };
  switch (column) {
    case 'type': {
      const of = rank(rules.ITEM_TYPES);
      return (i) => of(i.type);
    }
    case 'status': {
      const of = rank(statusOrder(rules));
      return (i) => of(i.status);
    }
    case 'priority': {
      const of = rank(rules.PRIORITIES);
      return (i) => of(i.priority);
    }
    case 'due':
      return (i) => i.dueDate || undefined;
    case 'updated':
      return (i) => {
        const t = Date.parse(i.updated ?? '');
        return Number.isNaN(t) ? undefined : t;
      };
    default:
      return (i) => i[column]?.trim() || undefined;
  }
}
