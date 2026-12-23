import type { Item, ProjectSummary } from '../vendor/vault/host.cjs';
import type { VaultRules } from './vaultHost';
import { parseItemKey } from './vaultItemModel';
import { VAULT_STATUS_ICONS, vaultStatusWord } from './vaultSessionLinks';

/**
 * What Open Agent Vault Item… (SA-519, vaultItemPicker.ts) lists: which items match the typed text, in which order, and
 * the words of each row. No vscode import, so the tests run it as it is.
 */

/** One item, with only what the search needs of it. */
export interface SearchItem {
  key: string;
  summary: string;
  status: string;
  /** Its project's name. */
  project: string;
  /** In an archived project: listed only for its full key. */
  archived: boolean;
  /** Done or disregard, by rules `isClosed`. */
  closed: boolean;
  /** The key and the summary in lower case, a line each, so a typed word never matches across the two. */
  text: string;
}

/** Every item of the vault, in the two orders the rows come in, so that a key press sorts nothing. */
export interface SearchList {
  /** The most recently changed first. */
  recent: SearchItem[];
  /** By project key, then number. */
  byKey: SearchItem[];
}

/** One row of the list. `icon` is a codicon's name. A row with no `key` says something, and opens nothing. */
export interface SearchRow {
  icon: string;
  label: string;
  description?: string;
  detail?: string;
  key?: string;
}

/** The most typed text a row repeats. */
const TYPED_MAX = 60;

export function buildSearchList(items: readonly Item[], projects: ReadonlyArray<Pick<ProjectSummary, 'key' | 'name' | 'hidden'>>, isClosed: VaultRules['isClosed']): SearchList {
  const byProject = new Map(projects.map((p) => [p.key, p]));
  const keys = new Intl.Collator('en', { numeric: true });
  const all = items
    .map((i) => {
      const project = byProject.get(i.project);
      const item: SearchItem = {
        key: i.key,
        summary: i.summary,
        status: i.status,
        project: project?.name || i.project,
        archived: project?.hidden === true,
        closed: isClosed(i.status),
        text: `${i.key}\n${i.summary}`.toLowerCase(),
      };
      return { item, updated: Date.parse(i.updated ?? '') || 0 };
    })
    .sort((a, b) => keys.compare(a.item.key, b.item.key));
  const byKey = all.map((x) => x.item);
  // Items changed at the same moment stay in key order.
  return { byKey, recent: all.sort((a, b) => b.updated - a.updated).map((x) => x.item) };
}

export const findItem = (list: SearchList, key: string): SearchItem | undefined => list.byKey.find((i) => i.key === key);

/**
 * The items whose key or summary has every typed word, in any order and any case. The item whose full key was typed is
 * first, then open items, then closed ones; in each of those, the keys that start with the typed text by number, then
 * the most recently changed. Items in archived projects are left out, as in the vault's views, except by full key.
 */
export function searchItems(list: SearchList, typed: string): SearchItem[] {
  const text = typed.trim().toLowerCase();
  const words = text.split(/\s+/).filter(Boolean);
  const exact: SearchItem[] = [];
  const open: SearchItem[] = [];
  const closed: SearchItem[] = [];
  const isExact = (i: SearchItem) => i.key.toLowerCase() === text;
  const starts = (i: SearchItem) => text !== '' && i.text.startsWith(text);
  const add = (i: SearchItem) => void (i.closed ? closed : open).push(i);
  for (const i of text ? list.byKey : []) {
    if (isExact(i)) {
      exact.push(i);
    } else if (!i.archived && starts(i)) {
      add(i);
    }
  }
  for (const i of list.recent) {
    if (!i.archived && !starts(i) && words.every((w) => i.text.includes(w))) {
      add(i);
    }
  }
  return [...exact, ...open, ...closed];
}

/** `text` with no `$(name)` in it that VS Code would draw as an icon. */
const plain = (text: string): string => text.replace(/\$\([a-z0-9~-]+\)/gi, '\\$&');

function itemRow(i: SearchItem): SearchRow {
  return {
    icon: VAULT_STATUS_ICONS[i.status] ?? 'circle-outline',
    // The key alone: VS Code's highlight and its own sort, where it still applies, go by the label.
    label: i.key,
    description: plain(i.summary),
    detail: plain([vaultStatusWord(i.status), i.project, ...(i.archived ? ['archived project'] : [])].join(' · ')),
    key: i.key,
  };
}

/**
 * The rows for the typed text. `list` is undefined until the vault has been read once; `reading` while it is being read,
 * with `list` then the last one known. `waiting` is the key that Enter was pressed on meanwhile.
 *
 * VS Code shows nothing at all for a list with no rows, so a first row says why there are none. It is also there when the
 * full key of no item is typed, even if longer keys match: Enter on it must not open one of those.
 */
export function searchRows(list: SearchList | undefined, typed: string, reading: boolean, waiting?: string): SearchRow[] {
  const items = list ? searchItems(list, typed) : [];
  const key = parseItemKey(typed);
  const noSuchKey = key !== undefined && items[0]?.key !== key;
  const rows = items.map(itemRow);
  if (rows.length && !noSuchKey) {
    return rows;
  }
  if (reading) {
    return [{ icon: 'loading', label: waiting ? `Opening ${waiting} once the agent vault has been read…` : 'Reading the agent vault…' }, ...rows];
  }
  const text = typed.trim();
  const short = text.length > TYPED_MAX ? `${text.slice(0, TYPED_MAX)}…` : text;
  return [{ icon: 'info', label: noSuchKey ? `The agent vault has no item ${key}` : text ? `No item matches "${plain(short)}"` : 'The agent vault has no items' }, ...rows];
}
