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

interface PickerRow extends vscode.QuickPickItem {
  row: SearchRow;
}

/**
 * How long after the list changed by itself a choice may still have been made on the rows before it: VS Code tells the
 * extension the place of the chosen row, not which row it was.
 */
const SWAP_MS = 300;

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
    const hold = host.acquire();
    const qp = vscode.window.createQuickPick<PickerRow>();
    let list = this.last;
    let reading = true;
    /** The full key Enter was pressed on while the vault was being read. */
    let waiting: string | undefined;
    let rows: SearchRow[] = [];
    /** Set when the list changed by itself: the rows until then, the key of the one the user was on, and until when. */
    let swapped: { rows: SearchRow[]; on: string | undefined; until: number } | undefined;
    /** The row the user had moved to went away, and no other has been moved to since. */
    let gone = false;
    let finished = false;
    let resolve: () => void;
    const closed = new Promise<void>((r) => (resolve = r));

    /** Closes the box, does `then`, and lets go of the vault; in that order, so a panel opened by `then` keeps it open. */
    const finish = (then?: () => void): void => {
      if (finished) {
        return;
      }
      finished = true;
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
      const moved = !typed && (gone || (on !== undefined && on.key !== rows[0]?.key));
      swapped = typed || !rows.length ? undefined : { rows, on: on?.key, until: Date.now() + SWAP_MS };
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
      gone = moved && !active;
      qp.items = items;
      // Always said, or VS Code would put the user on the first row when theirs is gone.
      qp.activeItems = active ? [active] : [];
    };

    /** The row that was chosen; undefined when that is not certain, and nothing must open. */
    const chosen = (): SearchRow | undefined => {
      const row = qp.selectedItems[0]?.row;
      if (!row || !swapped || Date.now() > swapped.until) {
        return row;
      }
      // Made on the rows before the change, or on those after it? Certain only for the row the user was on, whichever
      // of the two it was, and for the item whose full key is typed.
      const { on } = swapped;
      const before = swapped.rows[rows.indexOf(row)];
      if (on !== undefined && (row.key === on || before?.key === on)) {
        return rows.find((r) => r.key === on);
      }
      return row.key === undefined || row.key === parseItemKey(qp.value) ? row : undefined;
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
        if (active.length) {
          gone = false;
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
      qp.show();
    }
    return closed;
  }
}
