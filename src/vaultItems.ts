import type { Item, ItemType, Priority, Status, VaultSnapshot } from '../vendor/vault/host.cjs';
import type { VaultRules } from './vaultHost';

/**
 * What the Agent Vault view (SA-434) shows, worked out in the extension host from core's own answers: the ready set
 * from `AgentVaultHost.ready()`, the grouping and order within a group from rules.cjs `boardColumns`, and closed from
 * rules `isClosed`. Nothing here decides readiness or order itself. No vscode import, so the tests run it as it is.
 * The page gets the rows already grouped, since rules.cjs is CommonJS and the page loads no bundle.
 */

/** The order of the view's status groups: open work first, done and disregard (closed, collapsed) last. */
export const STATUS_ORDER: readonly Status[] = ['in_progress', 'in_review', 'blocked', 'todo', 'done', 'disregard'];

const STATUS_LABELS: Record<string, string> = {
  in_progress: 'In Progress',
  in_review: 'In Review',
  blocked: 'Blocked',
  todo: 'To Do',
  done: 'Done',
  disregard: 'Disregard',
};

/** One unmet dependency: the key, and the status of the item it names, or none for a key that names no item. */
export interface WaitingOn {
  key: string;
  status?: Status;
}

/** One row of the view. Plain data, posted to the page. */
export interface VaultRow {
  key: string;
  project: string;
  type: ItemType;
  priority: Priority;
  summary: string;
  status: Status;
  assignee?: string;
  labels: string[];
  category?: string;
  /** The item's unmet dependencies; empty for a closed item. */
  waitingOn: WaitingOn[];
  /** In the ready set, in whichever section the row shows: it gets Start a Worker (SA-438). */
  ready: boolean;
}

export interface VaultGroup {
  status: Status;
  label: string;
  /** Done or disregard, by rules `isClosed`: shown collapsed until opened. */
  closed: boolean;
  rows: VaultRow[];
}

export interface VaultProjectChip {
  key: string;
  name: string;
  /** Open items, as core counts them. */
  open: number;
}

export interface VaultViewModel {
  projects: VaultProjectChip[];
  /** The ready set, in core's work order. */
  ready: VaultRow[];
  groups: VaultGroup[];
  /** Files core could not parse; the view says so rather than hide them. */
  errors: number;
}

/**
 * The statuses in the view's order, limited to those core has; a status core adds later goes at the end rather than
 * vanish (boardColumns returns only the statuses it is asked for).
 */
export function statusOrder(rules: Pick<VaultRules, 'STATUSES'>): Status[] {
  const known = new Set<string>(rules.STATUSES);
  const order = STATUS_ORDER.filter((s) => known.has(s));
  return [...order, ...rules.STATUSES.filter((s) => !order.includes(s))];
}

export const statusLabel = (status: string): string =>
  STATUS_LABELS[status] ?? status.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/**
 * Makes a row of an item, for the view and for the vault's editor tab (vaultTabModel.ts), so both say the same of it.
 * `ready` and `dependencies` are as `buildVaultView` takes them.
 */
export function rowBuilder(
  ready: readonly Item[],
  dependencies: (key: string) => Array<{ key: string; item: Item | undefined }>,
  rules: Pick<VaultRules, 'isClosed'>,
): (item: Item) => VaultRow {
  const readyKeys = new Set(ready.map((i) => i.key));
  return (i) => {
    const waitingOn = rules.isClosed(i.status)
      ? []
      : (i.dependsOn?.length ? dependencies(i.key) : [])
          .filter((d) => !d.item || !rules.isClosed(d.item.status))
          .map((d) => (d.item ? { key: d.key, status: d.item.status } : { key: d.key }));
    return {
      key: i.key,
      project: i.project,
      type: i.type,
      priority: i.priority,
      summary: i.summary,
      status: i.status,
      ...(i.assignee ? { assignee: i.assignee } : {}),
      labels: [...(i.labels ?? [])],
      ...(i.category ? { category: i.category } : {}),
      waitingOn,
      ready: readyKeys.has(i.key),
    };
  };
}

/** How many of `items` are open in each of `projects`, by its key, as core counts them. */
export function openItems(projects: ReadonlyArray<{ key: string }>, items: readonly Item[], rules: Pick<VaultRules, 'isClosed'>): Map<string, number> {
  const open = new Map(projects.map((p) => [p.key, 0]));
  for (const i of items) {
    const n = open.get(i.project);
    if (n !== undefined && !rules.isClosed(i.status)) {
      open.set(i.project, n + 1);
    }
  }
  return open;
}

/** What of a snapshot the view is built from. */
export type ViewSnapshot = Pick<VaultSnapshot, 'projects' | 'items' | 'errors'>;

/** `snapshot` with the vault's items as they are after an edit, so the view shows it without another read from disk. */
export function snapshotWith(snapshot: ViewSnapshot, items: Item[], rules: Pick<VaultRules, 'isClosed'>): ViewSnapshot {
  const open = openItems(snapshot.projects, items, rules);
  return { projects: snapshot.projects.map((p) => ({ ...p, openItems: open.get(p.key) ?? 0 })), items, errors: snapshot.errors };
}

/**
 * Builds the view. `ready` is the ready set as `AgentVaultHost.ready()` gives it; `dependencies(key)` each key in an
 * item's `dependsOn` with the item it names (undefined for a key that names nothing), as `AgentVaultHost.dependencies`
 * gives it. A dependency is unmet when its item is missing or not closed, the rule `vault_get_item` uses. Items in
 * archived (hidden) projects are left out, and so are their project chips.
 */
export function buildVaultView(
  snapshot: ViewSnapshot,
  ready: readonly Item[],
  dependencies: (key: string) => Array<{ key: string; item: Item | undefined }>,
  rules: Pick<VaultRules, 'STATUSES' | 'boardColumns' | 'isClosed'>,
): VaultViewModel {
  const hidden = new Set(snapshot.projects.filter((p) => p.hidden).map((p) => p.key));
  const shown = (i: Item) => !hidden.has(i.project);
  const toRow = rowBuilder(ready, dependencies, rules);
  const projects = snapshot.projects.filter((p) => !p.hidden);
  const items = snapshot.items.filter(shown);
  const columns = rules.boardColumns(
    items,
    projects.map((p) => p.key),
    statusOrder(rules),
  );
  return {
    projects: projects.map((p) => ({ key: p.key, name: p.name, open: p.openItems })),
    ready: ready.filter(shown).map(toRow),
    groups: columns.map((c) => ({
      status: c.status,
      label: statusLabel(c.status),
      closed: rules.isClosed(c.status),
      rows: c.items.map(toRow),
    })),
    errors: snapshot.errors.length,
  };
}
