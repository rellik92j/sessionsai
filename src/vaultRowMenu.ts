import * as vscode from 'vscode';
import type { Item } from '../vendor/vault/host.cjs';
import type { AgentVaultHost } from './vaultHost';
import type { EditFrom, ItemEdit, Outcome, PickOp, PickStart, RowOp, VaultItemEditor } from './vaultItemEditor';
import { parseItemKey } from './vaultItemModel';

/** Opens an item's panel (SA-435): a row's key, or with none, a key typed into an input box. */
export const OPEN_VAULT_ITEM_COMMAND = 'claudeSessions.vault.openItem';

/** The right-click menu of a row or card (SA-498), as package.json's `webview/context` contributes it. */
export const VAULT_ROW_MENU: Record<string, PickOp | 'open'> = {
  'claudeSessions.vault.row.open': 'open',
  'claudeSessions.vault.row.status': 'status',
  'claudeSessions.vault.row.priority': 'priority',
  'claudeSessions.vault.row.assignee': 'assignee',
  'claudeSessions.vault.row.labels': 'labels',
};

/** The list the menu's rows are in, and what it does for an edit made from one. */
export interface RowMenuList extends Pick<EditFrom, 'focus' | 'left' | 'pickers'> {
  /** What a picker opens from: the item as the list, drawn from the vault in `root`, has it. As core has it when left out. */
  pickStart?: (root: string, key: string) => PickStart | undefined;
  /** Shows the vault as an edit left it. Called while the edit still holds the vault. `move` is the id of a card's move or ranking. */
  showEdited: (root: string, op: RowOp, item: Item, move?: string) => void;
}

/** The menu of a list's rows, and the edits made from it. */
export class VaultRowMenu {
  constructor(private readonly deps: { host: AgentVaultHost; editor: VaultItemEditor; list: RowMenuList }) {}

  /** One of `VAULT_ROW_MENU`'s commands. `arg` is what VS Code merges from the page's `data-vscode-context`. */
  async command(what: PickOp | 'open', arg: unknown): Promise<void> {
    const { vaultItemKey, vaultRoot } = (arg ?? {}) as { vaultItemKey?: unknown; vaultRoot?: unknown };
    const key = typeof vaultItemKey === 'string' ? parseItemKey(vaultItemKey) : undefined;
    if (!key || typeof vaultRoot !== 'string') {
      return;
    }
    const { host, list } = this.deps;
    if (what === 'open') {
      if ('root' in host.state && host.state.root !== vaultRoot) {
        void vscode.window.showWarningMessage(`Could not open ${key}: the agent vault folder changed since this item was shown.`);
        return;
      }
      await vscode.commands.executeCommand(OPEN_VAULT_ITEM_COMMAND, key);
      return;
    }
    await this.edit(key, what, vaultRoot, (edit) => edit.pick(what, list.pickStart?.(edit.root, key)));
  }

  /**
   * Runs one edit of an item drawn from the vault in `root`, and shows what it wrote. `move` is a card's move or ranking,
   * which are made one after the other: its id, and which page of the list asked for it.
   */
  async edit(key: string, what: RowOp, root: string, run: (edit: ItemEdit) => Promise<Outcome>, move?: { id: string; page: number }): Promise<Outcome> {
    const { editor, list } = this.deps;
    const from: EditFrom = { root, focus: list.focus, left: list.left, pickers: list.pickers };
    const runAndShow = async (edit: ItemEdit) => {
      const ended = await run(edit);
      if (ended.outcome === 'saved' && ended.item) {
        list.showEdited(edit.root, what, ended.item, move?.id);
      }
      return ended;
    };
    const result = await (move === undefined ? editor.edit(key, what, runAndShow, from) : editor.editInTurn(key, what, runAndShow, from, move.page));
    if (result.outcome === 'failed' && result.busy) {
      void vscode.window.showWarningMessage(`Could not change the ${what} of ${key}: ${result.error}`);
    }
    return result;
  }
}
