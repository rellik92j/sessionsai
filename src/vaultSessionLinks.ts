// Sessions and agent vault items, both ways (SA-437): which item a session (or one of its subagent runs) worked on, and
// which sessions worked on an item. Matched by git branch, never by session id: a worker signs its vault writes
// `<role>@<branch>`, and an item carries its branch as a `branch` link and in its assignee. The vault is read through
// AgentVaultHost (SA-433) only; this module gets its items as data. No VS Code imports, so the tests run it as it is.

import { originalsOf } from './forks';
import type { VaultRole, VaultRoleOf } from './query';
import type { SessionInfo } from './sessionParser';
import type { AgentVaultHost, Disposable, VaultRules } from './vaultHost';
import { branchOfName, ownVaultWork, VaultWork } from './vaultWork';

/** Each status's codicon and words, as the Agent Vault view and the item panel draw them. */
export const VAULT_STATUS_ICONS: Record<string, string> = {
  todo: 'circle-large-outline',
  in_progress: 'play-circle',
  in_review: 'eye',
  blocked: 'debug-pause',
  done: 'pass',
  disregard: 'circle-slash',
};
const VAULT_STATUS_WORDS: Record<string, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  blocked: 'Blocked',
  done: 'Done',
  disregard: 'Disregarded',
};
export const vaultStatusWord = (s: string): string => VAULT_STATUS_WORDS[s] ?? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ');

/** What the views need of an item, kept small: the index is rebuilt on every change to the vault. */
export interface ItemBrief {
  key: string;
  status: string;
  summary: string;
  type?: string;
}

/** The fields of a vault item this module reads. */
export interface IndexableItem {
  key: string;
  status: string;
  summary: string;
  type?: string;
  assignee?: string;
  links?: Array<{ type: string; target: string; label?: string }>;
  comments?: Array<{ author?: string }>;
}

export interface LinkIndex {
  /** Branch -> the keys of the items it names, highest key first. */
  byBranch: Map<string, string[]>;
  items: Map<string, ItemBrief>;
}

/** Branches every checkout has, which name no one item. */
const SHARED_BRANCHES = new Set(['dev', 'main', 'HEAD']);

/** A branch name as compared: trimmed, without `refs/heads/`; undefined for a shared or empty one. */
export function normalBranch(name: string | undefined): string | undefined {
  const b = name?.trim().replace(/^refs\/heads\//, '');
  return b && !SHARED_BRANCHES.has(b) ? b : undefined;
}

/**
 * The branch a `branch` link names: the part after `/tree/` of a URL (GitHub's branch page), or the target itself when
 * it is not a URL and has no spaces.
 */
export function branchFromTarget(target: string): string | undefined {
  const t = target.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    const m = /\/tree\/(.+?)\/?(?:[?#].*)?$/.exec(t);
    if (!m) {
      return undefined;
    }
    try {
      return normalBranch(decodeURIComponent(m[1]));
    } catch {
      return normalBranch(m[1]);
    }
  }
  return /\s/.test(t) ? undefined : normalBranch(t);
}

/** The number in a key, for ordering keys of one project ("SA-12" before "SA-3" is wrong). */
const keyNumber = (key: string) => Number(key.slice(key.lastIndexOf('-') + 1)) || 0;
/** Higher key first: newer work first when two items share a branch. */
const byKeyDesc = (a: string, b: string) => keyNumber(b) - keyNumber(a) || b.localeCompare(a);

/**
 * Branch -> items, from every item: (a) a `branch` link, (b) an assignee `<role>@<branch>`, and, only for a branch
 * neither names, (c) the item with the most comments signed `@<branch>`. Comment authors are a weak signal (a worker
 * may comment on another item), so (c) never adds to (a) and (b).
 */
export function buildLinkIndex(items: readonly IndexableItem[]): LinkIndex {
  const strong = new Map<string, Set<string>>();
  const weak = new Map<string, Map<string, number>>();
  const briefs = new Map<string, ItemBrief>();
  const add = (branch: string | undefined, key: string) => {
    if (branch) {
      (strong.get(branch) ?? strong.set(branch, new Set()).get(branch)!).add(key);
    }
  };
  for (const item of items) {
    if (!item || typeof item.key !== 'string') {
      continue;
    }
    briefs.set(item.key, { key: item.key, status: item.status, summary: item.summary, ...(item.type ? { type: item.type } : {}) });
    for (const l of item.links ?? []) {
      if (l && (l.label ?? '').trim().toLowerCase() === 'branch' && typeof l.target === 'string') {
        add(branchFromTarget(l.target), item.key);
      }
    }
    add(normalBranch(branchOfName(item.assignee)), item.key);
    for (const c of item.comments ?? []) {
      const b = normalBranch(branchOfName(c?.author));
      if (b) {
        const counts = weak.get(b) ?? weak.set(b, new Map()).get(b)!;
        counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
      }
    }
  }
  const byBranch = new Map<string, string[]>();
  for (const [b, keys] of strong) {
    byBranch.set(b, [...keys].sort(byKeyDesc));
  }
  for (const [b, counts] of weak) {
    if (byBranch.has(b)) {
      continue;
    }
    const most = Math.max(...counts.values());
    byBranch.set(b, [...counts].filter(([, n]) => n === most).map(([k]) => k).sort(byKeyDesc));
  }
  return { byBranch, items: briefs };
}

/** How a session came to own an item. */
export type Via = 'branch' | 'claim' | 'signed' | 'gitBranch';

export interface OwnedItem {
  key: string;
  /** The subagent run that owns it; unset for the session's own thread. */
  run?: string;
  via: Via;
  /** The name it signed its writes with, if any. */
  name?: string;
  /** When it last wrote to it (ms), if it did. */
  at?: number;
  /** It claimed this item (`vault_claim`, which went through). */
  claimed?: true;
}

export interface TouchedItem {
  key: string;
  run?: string;
  at?: number;
}

export interface SessionItems {
  /** Most recently written first; with no writes, the higher key first. */
  owned: OwnedItem[];
  /** Items the session wrote to and owns nowhere: an orchestrator's or a reviewer's. Once each. */
  touched: TouchedItem[];
}

const NONE: SessionItems = { owned: [], touched: [] };

/**
 * The items a session and its runs worked on, each thread on its own:
 * 1. each branch its writes were signed with (`<role>@<branch>`), through the index;
 * 2. with signed writes and no branch in the vault (or a claim that did not stick): the claimed key, else the key it
 *    signed the most writes to;
 * 3. the session's own thread only: its git branch, through the index. A run's git branch is its parent checkout's.
 * Every other key a thread wrote to is touched.
 */
export function sessionItems(session: Pick<SessionInfo, 'gitBranch' | 'vaultWork'>, index: LinkIndex | undefined): SessionItems {
  if (!index) {
    return NONE;
  }
  const threads = new Map<string, VaultWork[]>();
  for (const w of session.vaultWork ?? []) {
    const id = w.run ?? '';
    (threads.get(id) ?? threads.set(id, []).get(id)!).push(w);
  }
  if (!threads.has('')) {
    threads.set('', []);
  }
  const owned = new Map<string, OwnedItem>();
  const own = (o: OwnedItem) => {
    const id = `${o.key}\0${o.run ?? ''}`;
    if (index.items.has(o.key) && !owned.has(id)) {
      const claimed = (threads.get(o.run ?? '') ?? []).some((w) => w.key === o.key && w.claim);
      owned.set(id, claimed ? { ...o, claimed: true } : o);
    }
  };
  const lastAt = (works: VaultWork[], key: string) =>
    works.filter((w) => w.key === key && w.at !== undefined).reduce<number | undefined>((m, w) => (m === undefined || w.at! > m ? w.at : m), undefined);
  const written: TouchedItem[] = [];
  for (const [id, works] of threads) {
    const run = id || undefined;
    const signed = works.filter((w) => w.branch);
    const before = owned.size;
    for (const b of new Set(signed.map((w) => normalBranch(w.branch)).filter((x): x is string => !!x))) {
      for (const key of index.byBranch.get(b) ?? []) {
        const name = signed.find((w) => normalBranch(w.branch) === b)?.name;
        own({ key, run, via: 'branch', name, at: lastAt(works, key) });
      }
    }
    if (owned.size === before && signed.length) {
      const claimed = signed.filter((w) => w.claim);
      if (claimed.length) {
        for (const w of claimed) {
          own({ key: w.key, run, via: 'claim', name: w.name, at: lastAt(works, w.key) });
        }
      } else {
        // Not a name on a shared branch (`claude@main` is the protocol's name before a branch exists): it says nothing.
        const counts = new Map<string, number>();
        for (const w of signed.filter((x) => normalBranch(x.branch))) {
          counts.set(w.key, (counts.get(w.key) ?? 0) + w.n);
        }
        const top = [...counts].sort((a, b) => b[1] - a[1] || byKeyDesc(a[0], b[0]))[0];
        if (top) {
          own({ key: top[0], run, via: 'signed', name: signed.find((w) => w.key === top[0])?.name, at: lastAt(works, top[0]) });
        }
      }
    }
    if (!run) {
      const b = normalBranch(session.gitBranch);
      for (const key of (b && index.byBranch.get(b)) || []) {
        own({ key, via: 'gitBranch', at: lastAt(works, key) });
      }
    }
    for (const w of works) {
      written.push({ key: w.key, ...(run ? { run } : {}), ...(w.at !== undefined ? { at: w.at } : {}) });
    }
  }
  const ownedKeys = new Set([...owned.values()].map((o) => o.key));
  const touched = new Map<string, TouchedItem>();
  for (const t of written) {
    if (ownedKeys.has(t.key) || !index.items.has(t.key)) {
      continue;
    }
    const prev = touched.get(t.key);
    if (!prev || (t.at ?? 0) > (prev.at ?? 0)) {
      touched.set(t.key, t);
    }
  }
  const newest = (a: { key: string; at?: number }, b: { key: string; at?: number }) => (b.at ?? -1) - (a.at ?? -1) || byKeyDesc(a.key, b.key);
  return {
    owned: [...owned.values()].map(strip).sort(newest),
    touched: [...touched.values()].sort(newest),
  };
}

/** Drops the fields left undefined, so two results compare equal as JSON. */
function strip<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** What a session's sidebar row and transcript header show. */
export interface SessionChip {
  /** The item the session's own thread owns, most recently written first; unset when its thread owns none. */
  primary?: ItemBrief;
  /** Every item the session or its runs own, primary first, once each. */
  owned: ItemBrief[];
  /** Items it only touched. */
  touched: ItemBrief[];
}

/** The row's and the header's view of `items`; undefined when the session owns and touched nothing. */
export function sessionChip(items: SessionItems, index: LinkIndex | undefined, run?: string): SessionChip | undefined {
  if (!index || (!items.owned.length && !items.touched.length)) {
    return undefined;
  }
  const brief = (key: string) => index.items.get(key)!;
  const mine = items.owned.filter((o) => o.run === run);
  const keys = [...new Set([...mine, ...(run ? [] : items.owned)].map((o) => o.key))];
  const touched = run ? items.touched.filter((t) => t.run === run) : items.touched;
  if (!keys.length && !touched.length) {
    return undefined;
  }
  return {
    ...(mine.length ? { primary: brief(mine[0].key) } : {}),
    owned: keys.map(brief),
    touched: touched.map((t) => brief(t.key)),
  };
}

/**
 * The sidebar search's `vault:KEY` answer for one session, from its chip (SA-456): `'owned'` when it or one of its runs
 * worked on the item, `'touched'` when it only wrote to it. Undefined with no chip: no vault, or nothing linked.
 */
export function vaultRoleOf(chip: SessionChip | undefined): VaultRoleOf | undefined {
  if (!chip) {
    return undefined;
  }
  const owned = new Set(chip.owned.map((b) => b.key.toUpperCase()));
  const touched = new Set(chip.touched.map((b) => b.key.toUpperCase()));
  return (key) => {
    const k = key.toUpperCase();
    return owned.has(k) ? 'owned' : touched.has(k) ? 'touched' : undefined;
  };
}

/**
 * The Search Sessions quick pick's mark for a `vault:KEY` hit (SA-461), put before the row's description: for each item
 * asked for, "touched" or "worked on", as the sidebar's tags say. The pick's rows have no item tag of their own, so
 * every hit is marked. Empty with no `vault:` term.
 */
export function vaultMark(vault: readonly { key: string; role: VaultRole }[] | undefined): string {
  return (vault ?? []).map((m) => (m.role === 'touched' ? `$(eye) touched ${m.key}` : `$(tasklist) worked on ${m.key}`)).join(' · ');
}

/** A sidebar row's item tag (SA-437). */
export interface CardVault {
  key: string;
  status: string;
  summary: string;
  /** Other items the session or its runs own. */
  more: number;
}

/**
 * What a row shows of the vault: `vault`, the item its own thread worked on, with how many more; else `vaultRuns`, how
 * many items its runs did. Neither for a session that only touched items.
 */
export function cardVault(chip: SessionChip | undefined): { vault?: CardVault; vaultRuns?: number } {
  if (!chip) {
    return {};
  }
  if (chip.primary) {
    const p = chip.primary;
    return { vault: { key: p.key, status: p.status, summary: p.summary, more: chip.owned.length - 1 } };
  }
  return chip.owned.length ? { vaultRuns: chip.owned.length } : {};
}

/** One session (or one of its runs) on an item's Sessions list. */
export interface ItemSessionRow {
  sessionKey: string;
  run?: string;
  role: 'owned' | 'touched';
  via?: Via;
  claimed?: true;
  /** The signed name, for a run: whose run it was. */
  name?: string;
  /** When it last wrote to the item, else when the session was last active (ms). */
  at: number;
}

/** One row of an item panel's Sessions section, as the page draws it. */
export interface ItemSessionView {
  sessionKey: string;
  run?: string;
  /** The session's title, or for a run, "<role> run in <session title>". */
  title: string;
  source: string;
  at: number;
  role: 'owned' | 'touched';
  /** What the row's tag says: claimed, worked on, on its branch, or touched. */
  tag: 'claimed' | 'worked on' | 'on its branch' | 'touched';
}

/** The rows as the item panel shows them, for the sessions the store still has. */
export function itemSessionViews(
  rows: readonly ItemSessionRow[],
  find: (sessionKey: string) => { title: string; source: string } | undefined,
): ItemSessionView[] {
  const out: ItemSessionView[] = [];
  for (const r of rows) {
    const s = find(r.sessionKey);
    if (!s) {
      continue;
    }
    const role = r.name ? r.name.slice(0, r.name.indexOf('@') > 0 ? r.name.indexOf('@') : undefined) : 'Subagent';
    out.push({
      sessionKey: r.sessionKey,
      ...(r.run ? { run: r.run } : {}),
      title: r.run ? `${role} run in ${s.title}` : s.title,
      source: s.source,
      at: r.at,
      role: r.role,
      tag: r.role === 'touched' ? 'touched' : r.claimed ? 'claimed' : r.via === 'gitBranch' ? 'on its branch' : 'worked on',
    });
  }
  return out;
}

/** The sessions and runs that worked on `key`: owned first, then touched, each newest first. */
export function itemSessions<S extends Pick<SessionInfo, 'key' | 'lastTime' | 'startTime'>>(
  key: string,
  sessions: readonly S[],
  itemsOf: (s: S) => SessionItems,
): ItemSessionRow[] {
  const rows: ItemSessionRow[] = [];
  for (const s of sessions) {
    const items = itemsOf(s);
    const last = s.lastTime ?? s.startTime ?? 0;
    for (const o of items.owned) {
      if (o.key === key) {
        rows.push({ sessionKey: s.key, ...(o.run ? { run: o.run } : {}), role: 'owned', via: o.via, ...(o.claimed ? { claimed: true as const } : {}), ...(o.name ? { name: o.name } : {}), at: o.at ?? last });
      }
    }
    const t = items.touched.find((x) => x.key === key);
    if (t) {
      rows.push({ sessionKey: s.key, ...(t.run ? { run: t.run } : {}), role: 'touched', at: t.at ?? last });
    }
  }
  return rows.sort((a, b) => (a.role === b.role ? b.at - a.at : a.role === 'owned' ? -1 : 1));
}

/** Whether the index has anything at all; an empty vault links nothing. */
export const hasLinks = (index: LinkIndex | undefined): index is LinkIndex => !!index && index.items.size > 0;

/**
 * Per-session results, kept while the session and the index are the same objects: the session store hands back the
 * same SessionInfo until its log changes, and the host builds a new index on every vault change.
 */
export class SessionItemsCache {
  private cache = new WeakMap<object, SessionItems>();
  private index: LinkIndex | undefined;

  get(session: Pick<SessionInfo, 'gitBranch' | 'vaultWork'>, index: LinkIndex | undefined): SessionItems {
    if (index !== this.index) {
      this.cache = new WeakMap();
      this.index = index;
    }
    let r = this.cache.get(session);
    if (!r) {
      r = sessionItems(session, index);
      this.cache.set(session, r);
    }
    return r;
  }
}

/** The latest HANDOFF on an item: its author, time and markdown. */
export interface LatestHandoff {
  author: string;
  at: string;
  body: string;
}

/**
 * The last comment that is a HANDOFF by rules.cjs `isHandoff` (the vault's own rule: `HANDOFF` alone on the trimmed
 * body's first line), applied to the comments in stored order.
 */
export function latestHandoff(
  comments: ReadonlyArray<{ author?: string; at?: string; body?: string }>,
  isHandoff: VaultRules['isHandoff'],
): LatestHandoff | undefined {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    if (isHandoff({ body: String(c?.body ?? '') })) {
      return { author: c.author || 'me', at: c.at ?? '', body: String(c.body) };
    }
  }
  return undefined;
}

/** The part of AgentVaultHost the links use. */
export type LinksHost = Pick<AgentVaultHost, 'links' | 'onDidChangeLinks' | 'acquire' | 'item' | 'rules' | 'state'>;

export interface SessionVaultLinksDeps {
  host: LinksHost;
  /** The agent vault folder setting as it is now: nothing is held while it is empty. */
  folder: () => string;
  /** The loaded sessions, among which a fork's original is looked for. */
  sessions: () => readonly SessionInfo[];
}

/**
 * The sessions side of the vault for the views (SA-437): holds the vault while the sessions sidebar wants it and a
 * folder is set, and answers which items a session owns and which sessions an item has. With no folder, a refused or
 * failed vault, or before the vault opens, every answer is empty, and nothing is logged per row.
 */
export class SessionVaultLinks {
  private readonly cache = new SessionItemsCache();
  /** Each fork without the vault work it copied, and the reading of its original that was told by (SA-786). */
  private readonly forks = new WeakMap<SessionInfo, { original: SessionInfo; own: Pick<SessionInfo, 'gitBranch' | 'vaultWork'> }>();
  private hold: Disposable | undefined;
  private wanted = false;

  constructor(private readonly deps: SessionVaultLinksDeps) {}

  /** The link index was built again or dropped: views redraw what they show of it. */
  onDidChange(listener: () => void): Disposable {
    return this.deps.host.onDidChangeLinks(listener);
  }

  /** Whether the vault is held for the sessions now. */
  get holding(): boolean {
    return !!this.hold;
  }

  /** The sidebar wants the vault (shown, with its sessions drawn once), or no longer does. */
  want(on: boolean): void {
    this.wanted = on;
    this.sync();
  }

  /** The folder setting changed: hold or let go to match. */
  folderChanged(): void {
    this.sync();
  }

  dispose(): void {
    this.wanted = false;
    this.sync();
  }

  private sync(): void {
    const should = this.wanted && !!this.deps.folder().trim();
    if (should && !this.hold) {
      try {
        this.hold = this.deps.host.acquire();
      } catch {
        // A disposed host (the window closing) holds nothing.
      }
    } else if (!should && this.hold) {
      this.hold.dispose();
      this.hold = undefined;
    }
  }

  private index(): LinkIndex | undefined {
    const index = this.deps.host.links;
    return hasLinks(index) ? index : undefined;
  }

  /**
   * The session as its items are worked out: a fork without the vault work it copied from its original, which is that
   * session's. Its git branch counts as any session's does. A fork whose original is gone keeps all of it.
   */
  private own(session: SessionInfo): Pick<SessionInfo, 'gitBranch' | 'vaultWork'> {
    const original = session.vaultCalls ? originalsOf(session, this.deps.sessions()).originals[0] : undefined;
    if (!original) {
      return session;
    }
    const known = this.forks.get(session);
    if (known?.original === original) {
      return known.own;
    }
    const own = { gitBranch: session.gitBranch, vaultWork: ownVaultWork(session, original) };
    this.forks.set(session, { original, own });
    return own;
  }

  /** What a session owns and touched. */
  items(session: SessionInfo): SessionItems {
    return this.cache.get(this.own(session), this.index());
  }

  /** The session's row and header chip; for `run`, that run's own. */
  chip(session: SessionInfo, run?: string): SessionChip | undefined {
    const index = this.index();
    return index ? sessionChip(this.items(session), index, run) : undefined;
  }

  /** The sessions and runs that worked on `key`, owned first, newest first. */
  sessionsFor(key: string, sessions: readonly SessionInfo[]): ItemSessionRow[] {
    const index = this.index();
    return index && index.items.has(key) ? itemSessions(key, sessions, (s) => this.items(s)) : [];
  }

  /** The item's latest HANDOFF, read through the host; undefined when there is none or the vault is not open. */
  handoff(key: string): LatestHandoff | undefined {
    if (this.deps.host.state.kind !== 'open') {
      return undefined;
    }
    try {
      const item = this.deps.host.item(key);
      return item ? latestHandoff(item.comments ?? [], this.deps.host.rules().isHandoff) : undefined;
    } catch {
      return undefined;
    }
  }
}
