import * as vscode from 'vscode';
import type { Item } from '../vendor/vault/host.cjs';
import type { AgentVaultHost } from './vaultHost';
import { parseItemKey, sameModel } from './vaultItemModel';
import { buildSearchList, findItem, SearchList, SearchRow, searchRows } from './vaultItemSearch';
import { notOpenReason } from './vaultView';

export interface VaultItemPickerDeps {
  host: AgentVaultHost;
  /** Opens the item's panel, or brings it to the front. */
  openItem: (key: string) => void;
  log: (line: string) => void;
}

/** Rows the list showed, and the one of them the user was on. */
interface Shown {
  rows: SearchRow[];
  on: SearchRow | undefined;
}

interface PickerRow extends vscode.QuickPickItem {
  row: SearchRow;
}

/** How long a choice may still have been meant for the rows before a change, once VS Code has drawn those after it. */
const SWAP_MS = 300;

/**
 * How long to wait for VS Code to say it has drawn them, so that the box never refuses a row for good. 1.123.0 and
 * 1.151.1 say so after every change, also when the user stays on the same row or is on none. What is left is a VS Code
 * that does not, and two changes so close together that it draws them as one: then this counts from the last change.
 */
const DRAWN_MAX_MS = 5_000;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Open Agent Vault Item… with no key (SA-519): a quick pick of every item in the vault. It holds the vault from when it
 * opens until it closes, and SessionsAI finds and orders the rows itself (vaultItemSearch.ts), since VS Code's own
 * filter needs the words in one piece and its sort puts SA-10 before SA-1.
 *
 * With no vault view open the vault has to be read first, which takes seconds. The box takes text and Enter meanwhile,
 * and lists the items it last had, if any. Those are kept in memory only, and dropped when the vault folder changes or
 * the vault can't be read.
 */
export class VaultItemPicker {
  private last: SearchList | undefined;
  /** Closes the box that is open. */
  private close: (() => void) | undefined;

  constructor(private readonly deps: VaultItemPickerDeps) {
    deps.host.onDidChangeState((state) => {
      if (state.kind === 'refused' || state.kind === 'failed') {
        this.last = undefined;
      }
    });
  }

  /** The vault folder setting changed: the list is another vault's. */
  folderChanged(): void {
    this.last = undefined;
    this.close?.();
  }

  /** Shows the box. Resolves once it has closed and the vault is let go of. */
  open(): Promise<void> {
    this.close?.();
    const { host, openItem, log } = this.deps;
    const qp = vscode.window.createQuickPick<PickerRow>();
    const hold = host.acquire();
    let list = this.last;
    let reading = true;
    /** The full key Enter was pressed on while the vault was being read. */
    let waiting: string | undefined;
    let rows: SearchRow[] = [];
    /**
     * Set when the list changed by itself, until no choice made before that can come in: what it showed since, the
     * newest last; the places VS Code said the user was on since; and the places it has yet to say because of the
     * changes, in order (-1 for no row). It says those as it draws the new rows, so after any choice made on the old.
     */
    let swapped: { shown: Shown[]; moves: Set<number>; due: number[] } | undefined;
    let swapTimer: NodeJS.Timeout | undefined;
    const endSwapIn = (ms: number): void => {
      clearTimeout(swapTimer);
      swapTimer = setTimeout(() => (swapped = undefined), ms);
    };
    let finished = false;
    let resolve: () => void;
    const closed = new Promise<void>((r) => (resolve = r));

    /** Closes the box, does `then`, and lets go of the vault; in that order, so a panel opened by `then` keeps it open. */
    const finish = (then?: () => void): void => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(swapTimer);
      if (this.close === finish) {
        this.close = undefined;
      }
      subs.forEach((s) => s.dispose());
      qp.dispose();
      try {
        then?.();
      } finally {
        hold.dispose();
        resolve();
      }
    };
    const warn = (text: string) => finish(() => void vscode.window.showWarningMessage(text));
    const openKey = (key: string) => finish(() => openItem(key));
    const failed = (why: string) => warn(`Could not open ${waiting ?? 'an item'}: ${why}`);
    const noItem = (key: string) => warn(`The agent vault has no item ${key}.`);

    /** Draws the rows for the text; `typed` when the text changed, otherwise the list did. */
    const draw = (typed: boolean): void => {
      qp.busy = reading;
      const next = searchRows(list, qp.value, reading, waiting);
      if (!typed && sameModel(next, rows)) {
        return;
      }
      const on = qp.activeItems[0]?.row;
      // Also when they are on none, since their row went away: they stay on none until they move to one.
      const moved = !typed && rows.length > 0 && on !== rows[0];
      // Within an earlier change, the place VS Code last named may be one in the rows before it: that is not taken over.
      const before = typed || !rows.length ? undefined : (swapped ?? { shown: [{ rows, on }], moves: new Set<number>(), due: [] });
      rows = next;
      const items = rows.map((row): PickerRow => ({
        label: row.label,
        description: row.description,
        detail: row.detail,
        iconPath: new vscode.ThemeIcon(row.icon),
        alwaysShow: true,
        row,
      }));
      const active = moved ? items.find((i) => i.row.key !== undefined && i.row.key === on?.key) : items[0];
      if (before) {
        // VS Code goes to the first row, then to the one it is told, and says both.
        const due = active === items[0] ? [0] : [0, active ? items.indexOf(active) : -1];
        swapped = { shown: [...before.shown, { rows, on: active?.row }], moves: before.moves, due: [...before.due, ...due] };
        endSwapIn(DRAWN_MAX_MS);
      } else {
        swapped = undefined;
      }
      qp.items = items;
      // Always said, or VS Code would put the user on the first row when theirs is gone.
      qp.activeItems = active ? [active] : [];
    };

    /** The row that was chosen; undefined when that is not certain, and nothing must open. */
    const chosen = (): SearchRow | undefined => {
      const row = qp.selectedItems[0]?.row;
      if (!row || !swapped) {
        return row;
      }
      // Made on the rows before the change, or on those after it? It counts if that makes no difference, or if the full
      // key of its item is typed.
      const { shown, moves } = swapped;
      const place = rows.indexOf(row);
      if (row.key === undefined || row.key === parseItemKey(qp.value) || shown.every((s) => s.rows[place]?.key === row.key)) {
        return row;
      }
      // Otherwise only for the one item the user was on in this place. Not if they moved to the place since: that may
      // have been in the rows before, where another item had it.
      const on = new Set(shown.filter((s) => s.on && s.rows[place] === s.on).map((s) => s.on?.key));
      return on.size === 1 && !moves.has(place) ? rows.find((r) => on.has(r.key)) : undefined;
    };

    const accept = (): void => {
      const row = chosen();
      // A row that opens nothing can be chosen again, which VS Code would not report while it is still selected.
      qp.selectedItems = [];
      if (row?.key) {
        openKey(row.key);
        return;
      }
      const key = parseItemKey(qp.value);
      if (!row || !key) {
        return;
      }
      if (reading) {
        waiting = key;
        draw(false);
      } else {
        noItem(key);
      }
    };

    /** Takes the vault's items as they are now, and answers an Enter that waited for them. */
    const take = (items: readonly Item[]): void => {
      const { isClosed } = host.rules();
      list = this.last = buildSearchList(items, host.projects(), isClosed);
      reading = false;
      if (waiting) {
        const key = waiting;
        (findItem(list, key) ? openKey : noItem)(key);
        return;
      }
      draw(false);
    };

    const read = (): void => {
      try {
        take(host.items());
      } catch (err) {
        this.last = undefined;
        log(`Agent vault search: ${message(err)}`);
        failed(message(err));
      }
    };

    const subs = [
      qp.onDidHide(() => finish()),
      qp.onDidAccept(accept),
      qp.onDidChangeValue(() => {
        waiting = undefined;
        draw(true);
      }),
      qp.onDidChangeActive((active) => {
        if (!swapped) {
          return;
        }
        // Whether this is a change's report or a move by the user can't be told for sure, so it counts as a move too. A
        // move on the old rows passes for the report only if it is to the very place that is due.
        const place = active.length ? rows.indexOf(active[0].row) : -1;
        swapped.moves.add(place);
        // A report is looked up in the rows of now: the place an earlier change waits for comes in as no row when fewer
        // rows have replaced its own.
        const due = swapped.due[0] < rows.length ? swapped.due[0] : -1;
        if (swapped.due.length && place === due) {
          swapped.due.shift();
          if (!swapped.due.length) {
            endSwapIn(SWAP_MS);
          }
        }
      }),
      host.onDidChangeState((state) => {
        // The vault was closed or changed while its items show.
        if (!reading && state.kind !== 'open') {
          finish();
        }
      }),
      host.onChanged((snapshot) => {
        if (!reading) {
          take(snapshot.items);
        }
      }),
    ];
    this.close = finish;
    qp.title = 'Open Agent Vault Item';
    qp.placeholder = 'A key, such as SA-123, or words from the summary';
    qp.matchOnDescription = true;
    try {
      // Not in VS Code's public API (docs/dev/vault-embed.md). Without it a full key still comes first, and only part of
      // a key mixes open and closed items.
      (qp as { sortByLabel?: boolean }).sortByLabel = false;
    } catch {
      // This VS Code refuses it.
    }
    if (host.state.kind === 'open') {
      read();
    } else {
      draw(true);
      void host.whenSettled().then((state) => {
        if (finished) {
          return;
        }
        if (state.kind === 'open') {
          read();
        } else {
          failed(`the agent vault is not open. ${notOpenReason(state)}`);
        }
      });
    }
    if (!finished) {
      try {
        qp.show();
      } catch (err) {
        finish();
        throw err;
      }
    }
    return closed;
  }
}
