import * as vscode from 'vscode';
import type { Item } from '../vendor/vault/host.cjs';
import type { AgentVaultHost, Disposable } from './vaultHost';
import type { EditFrom, ItemEdit, Outcome, PickOp, PickStart, VaultItemEditor } from './vaultItemEditor';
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

/** The webview a menu command came from: its view's id or its panel's type, which VS Code puts in the argument. */
export const menuWebview = (arg: unknown): unknown => (arg as { webview?: unknown } | undefined | null)?.webview;

/** On while a picker or box opened from a row of the Agent Vault view shows. package.json's Escape key binding goes by it. */
export const ROW_PICKER_CONTEXT = 'claudeSessions.vaultRowPicker';
/** The same for one opened from an item's panel (SA-525), whose Escape key binding gives the panel the keyboard. */
export const ITEM_PICKER_CONTEXT = 'claudeSessions.vaultItemPicker';

/**
 * Keeps `ROW_PICKER_CONTEXT` (SA-513), or another such context. An extension is not told why a picker closed, so Escape
 * has a key binding that closes it and gives the view the keyboard; a picker closed by a click elsewhere leaves the
 * keyboard there. Left on, it would change what Escape does in every picker of VS Code, so it goes off however a picker
 * ends, when the extension stops, and when it starts: VS Code keeps a context of an extension host that is gone.
 */
export class RowPickers implements Disposable {
  /** How many show or are about to: one can open just before the one it replaces is known to have closed. */
  private showing = 0;
  private disposed = false;

  constructor(private readonly context: string = ROW_PICKER_CONTEXT) {
    void this.set(false);
  }

  /** Whether one shows, or is about to. */
  get open(): boolean {
    return this.showing > 0;
  }

  async while<T>(show: () => PromiseLike<T>): Promise<T> {
    this.showing++;
    try {
      await this.set(true);
      return await show();
    } finally {
      if (--this.showing === 0) {
        await this.set(false);
      }
    }
  }

  /** Off for good. */
  dispose(): Promise<void> {
    this.disposed = true;
    return this.set(false);
  }

  private async set(on: boolean): Promise<void> {
    if (on && this.disposed) {
      return;
    }
    try {
      await vscode.commands.executeCommand('setContext', this.context, on);
    } catch {
      // Without it the picker still works, and Escape leaves the keyboard where VS Code puts it.
    }
  }
}

/** The list the menu's rows are in, and what it does for an edit made from one. */
export interface RowMenuList extends Pick<EditFrom, 'focus' | 'left' | 'pickers'> {
  /** What a picker opens from: the item as the list, drawn from the vault in `root`, has it. As core has it when left out. */
  pickStart?: (root: string, key: string) => PickStart | undefined;
  /** Shows the vault as an edit left it. Called while the edit still holds the vault. `move` is a drag's `CardMove.id`. */
  showEdited: (root: string, op: PickOp, item: Item, move?: string) => void;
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

  /** Runs one edit of an item drawn from the vault in `root`, and shows what it wrote. `move` is a drag's `CardMove.id`. */
  async edit(key: string, what: PickOp, root: string, run: (edit: ItemEdit) => Promise<Outcome>, move?: string): Promise<Outcome> {
    const { editor, list } = this.deps;
    const result = await editor.edit(
      key,
      what,
      async (edit) => {
        const ended = await run(edit);
        if (ended.outcome === 'saved' && ended.item) {
          list.showEdited(edit.root, what, ended.item, move);
        }
        return ended;
      },
      { root, focus: list.focus, left: list.left, pickers: list.pickers },
    );
    if (result.outcome === 'failed' && result.busy) {
      void vscode.window.showWarningMessage(`Could not change the ${what} of ${key}: ${result.error}`);
    }
    return result;
  }
}
