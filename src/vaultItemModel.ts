import type { Item, ItemType, LinkType, Priority, RelatedItems, Status } from '../vendor/vault/host.cjs';
import type { VaultRules } from './vaultHost';
import type { ItemSessionView } from './vaultSessionLinks';

/**
 * What the agent vault's item panel (SA-435, edits SA-436) shows for one item, worked out in the extension host as plain data the
 * page draws. Dependencies, dependents, children, backlinks and the status of each linked item are core's own answers
 * (AgentVaultHost.dependencies, dependents, related); closed is rules `isClosed`. No vscode import, so the tests run it
 * as it is.
 */

/**
 * Whether a comment is a HANDOFF, by the vault's own rule: the body trimmed, its first line (split on `\r?\n`)
 * trimmed, equal to `HANDOFF`, case-sensitive. A copy of core's check (todo-vault session-start.ts, `isHandoff` in
 * mcp-server.cjs), which rules.cjs does not export yet; TV-77 exports it, and this switches to that once the pinned
 * release has it. "HANDOFF  \nState…" is one; "HANDOFF notes are…" and "HANDOFF:" are not.
 */
export function isHandoff(comment: { body: string }): boolean {
  return String(comment.body ?? '').trim().split(/\r?\n/, 1)[0].trim() === 'HANDOFF';
}

/** One row naming another item: a dependency, a dependent, a child, a backlink, or the parent. */
export interface RelatedRow {
  key: string;
  /** Unset for a key that names no item. */
  summary?: string;
  status?: Status;
  type?: ItemType;
  /** True for a key that names no item. */
  missing?: true;
  /** For a dependency: met when its item exists and is closed (the rule `vault_get_item` uses). */
  met?: boolean;
}

export interface CommentRow {
  author: string;
  /** ISO time, as stored. */
  at: string;
  /** The body as markdown-it renders it (raw HTML off). */
  html: string;
  handoff: boolean;
}

export interface LinkView {
  type: LinkType;
  target: string;
  label?: string;
  /** For an `item` link: its item's status, or null for a key that names nothing. */
  status?: Status | null;
}

export interface AttachmentView {
  /** Its title, else the stored path's last segment. */
  name: string;
  path: string;
  bytes?: number;
}

/** The item's fields as the header's chips: each present only when the item has it. */
export interface ItemFields {
  type: ItemType;
  status: Status;
  priority: Priority;
  assignee?: string;
  category?: string;
  labels: string[];
  reporter?: string;
  parent?: RelatedRow;
  startDate?: string;
  dueDate?: string;
  /** Unset for `none`. */
  cadence?: string;
  estimate?: number;
  created?: string;
  updated?: string;
}

export interface ItemPanelModel {
  key: string;
  project: string;
  summary: string;
  closed: boolean;
  fields: ItemFields;
  descriptionHtml: string;
  /** The description's markdown as stored, which the editor starts from (SA-436); "" when there is none. */
  descriptionSource: string;
  /** Oldest first, as stored. */
  comments: CommentRow[];
  /** The index in `comments` of the latest HANDOFF (the last in stored order, as core picks it), or null. */
  pinned: number | null;
  dependsOn: RelatedRow[];
  dependents: RelatedRow[];
  children: RelatedRow[];
  /** Items pointing here that are neither dependents nor children, so each row shows once. */
  backlinks: RelatedRow[];
  links: LinkView[];
  attachments: AttachmentView[];
  /** The sessions and runs that worked on it (SA-437): owned first, then touched, each newest first. */
  sessions: ItemSessionView[];
}

export interface ItemModelInputs {
  /** The sessions and runs that worked on it (SA-437); none when left out. */
  sessions?: ItemSessionView[];
  dependencies: Array<{ key: string; item: Item | undefined }>;
  dependents: readonly Item[];
  related: RelatedItems;
  /** The parent item, when the item has one and it exists. */
  parent?: Item;
  rules: Pick<VaultRules, 'isClosed'>;
  /** Markdown to HTML: `kind` 'assistant' for the description, 'user' (line breaks kept) for comments. */
  render: (text: string, kind: 'assistant' | 'user') => string;
}

const rowOf = (i: Item): RelatedRow => ({ key: i.key, summary: i.summary, status: i.status, type: i.type });

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

export function buildItemModel(item: Item, inputs: ItemModelInputs): ItemPanelModel {
  const { rules, render } = inputs;
  const comments: CommentRow[] = (item.comments ?? []).map((c) => ({
    author: c.author || 'me',
    at: c.at,
    html: render(c.body ?? '', 'user'),
    handoff: isHandoff(c),
  }));
  let pinned: number | null = null;
  comments.forEach((c, i) => {
    if (c.handoff) {
      pinned = i;
    }
  });
  const dependents = inputs.dependents.map(rowOf);
  const children = inputs.related.children.map(rowOf);
  const shown = new Set([...dependents, ...children].map((r) => r.key));
  const fields: ItemFields = {
    type: item.type,
    status: item.status,
    priority: item.priority,
    ...(item.assignee ? { assignee: item.assignee } : {}),
    ...(item.category ? { category: item.category } : {}),
    labels: [...(item.labels ?? [])],
    ...(item.reporter ? { reporter: item.reporter } : {}),
    ...(item.parent
      ? { parent: inputs.parent ? rowOf(inputs.parent) : { key: item.parent, missing: true as const } }
      : {}),
    ...(item.startDate ? { startDate: item.startDate } : {}),
    ...(item.dueDate ? { dueDate: item.dueDate } : {}),
    ...(item.cadence && item.cadence !== 'none' ? { cadence: item.cadence } : {}),
    ...(typeof item.estimate === 'number' ? { estimate: item.estimate } : {}),
    ...(item.created ? { created: item.created } : {}),
    ...(item.updated ? { updated: item.updated } : {}),
  };
  return {
    key: item.key,
    project: item.project,
    summary: item.summary,
    closed: rules.isClosed(item.status),
    fields,
    descriptionHtml: item.description?.trim() ? render(item.description, 'assistant') : '',
    descriptionSource: item.description ?? '',
    comments,
    pinned,
    dependsOn: inputs.dependencies.map((d) =>
      d.item ? { ...rowOf(d.item), met: rules.isClosed(d.item.status) } : { key: d.key, missing: true as const, met: false },
    ),
    dependents,
    children,
    backlinks: inputs.related.backlinks.filter((b) => !shown.has(b.key)).map(rowOf),
    links: (item.links ?? []).map((l) => ({
      type: l.type,
      target: l.target,
      ...(l.label ? { label: l.label } : {}),
      ...(l.type === 'item' ? { status: inputs.related.linked[l.target] ?? null } : {}),
    })),
    attachments: (item.attachments ?? []).map((a) => ({
      name: a.title || baseName(a.path),
      path: a.path,
      ...(typeof a.bytes === 'number' ? { bytes: a.bytes } : {}),
    })),
    sessions: [...(inputs.sessions ?? [])],
  };
}

/** Whether two models draw the same page, so a change elsewhere in the vault does not redraw this one. */
export function sameModel(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The panel's tab title: the key and the summary, cut to about 40 characters. */
export function panelTitle(key: string, summary: string | undefined, max = 40): string {
  const full = summary ? `${key} ${summary}` : key;
  return full.length > max ? `${full.slice(0, max - 1).trimEnd()}…` : full;
}

/** A key as typed into the palette's box, upper-cased, or undefined when it is not one. */
export function parseItemKey(text: string): string | undefined {
  const key = text.trim().toUpperCase();
  return /^[A-Z][A-Z0-9]{1,9}-\d+$/.test(key) ? key : undefined;
}
