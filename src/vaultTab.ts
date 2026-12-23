import * as path from 'path';
import * as vscode from 'vscode';
import type { Item, VaultSnapshot } from '../vendor/vault/host.cjs';
import { reduceMotionSetting } from './motion';
import type { AgentVaultHost, Disposable } from './vaultHost';
import type { PickOp, VaultItemEditor } from './vaultItemEditor';
import { parseItemKey, sameModel } from './vaultItemModel';
import {
  arrange,
  buildTabBase,
  buildTabModel,
  DEFAULT_TAB_VIEW,
  editedWords,
  parseTabView,
  pickStart,
  TabView,
  VaultTabBase,
  VaultTabModel,
  withItems,
} from './vaultTabModel';
import { handleVaultPageMessage, OPEN_VAULT_ITEM_COMMAND, pageStateFor, vaultPageHtml, vaultPageRoots, VaultPageState } from './vaultView';

/** Opens the whole agent vault in an editor tab, or brings that tab to the front. */
export const OPEN_VAULT_TAB_COMMAND = 'claudeSessions.vault.openTab';

/** The right-click menu of a row or card (SA-498), as package.json's `webview/context` contributes it. */
export const VAULT_ROW_MENU: Record<string, PickOp | 'open'> = {
  'claudeSessions.vault.row.open': 'open',
  'claudeSessions.vault.row.status': 'status',
  'claudeSessions.vault.row.priority': 'priority',
  'claudeSessions.vault.row.assignee': 'assignee',
  'claudeSessions.vault.row.labels': 'labels',
};

/**
 * What the page is told: the vault not open (and why), or its rows. `root` is the folder of the vault the rows are from,
 * which a row's menu gives back. `updating` while they are the last ones known.
 */
export type VaultTabState = Exclude<VaultPageState, { kind: 'open' }> | { kind: 'open'; root: string; model: VaultTabModel; updating?: true };

/** An edit made in the tab, sent with the rows it changed: its item, and what a screen reader hears. */
interface Edited {
  key: string;
  say: string;
}

export interface VaultTabDeps {
  extensionUri: vscode.Uri;
  host: AgentVaultHost;
  /** What runs the edits, shared with the item panels. */
  editor: VaultItemEditor;
  /** The agent vault folder setting as it is now. */
  folder: () => string;
  log: (line: string) => void;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The agent vault's editor tab (SA-496): every item in one list with sortable columns, grouped by status or by parent.
 * One per window. Like the item panels it holds the vault (`AgentVaultHost.acquire()`) only while it is visible, and
 * draws again when the vault changes on disk.
 *
 * Reading a vault of several hundred items from disk takes seconds, so the rows last read are kept while the tab is
 * open. A tab shown again draws them at once, marked as updating, until the vault has been read.
 *
 * Edits (SA-498) come from the menu of a row or card, through vaultItemEditor.ts. The row changes when the write has
 * returned, never before, and from what core then has in memory rather than from another read of the vault.
 */
export class VaultTab {
  private panel: vscode.WebviewPanel | undefined;
  private pageReady = false;
  private hold: Disposable | undefined;
  /** Bumped by each post, so a slower earlier one never overwrites a later one. */
  private posts = 0;
  /** What the page shows now, to skip a post that would draw the same page. */
  private last: VaultTabState | undefined;
  /** The vault as last read, while the tab is open. */
  private base: VaultTabBase | undefined;
  private view: TabView = DEFAULT_TAB_VIEW;
  /** How many orders the page had asked for when it asked for `view`; each message says so. */
  private seq = 0;

  constructor(private readonly deps: VaultTabDeps) {
    deps.host.onDidChangeState(() => void this.post());
    deps.host.onChanged((snapshot) => void this.post(snapshot));
  }

  /** Opens the tab, or brings it to the front in the editor group it is in. */
  open(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const { extensionUri } = this.deps;
    const panel = vscode.window.createWebviewPanel('claudeSessions.vaultTab', 'Agent Vault', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: vaultPageRoots(extensionUri),
    });
    this.panel = panel;
    panel.iconPath = new vscode.ThemeIcon('table');
    panel.webview.html = vaultPageHtml(panel.webview, extensionUri, { styles: ['vaultTab.css'], scripts: ['vaultTabRows.js', 'vaultTab.js'] });
    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    panel.onDidChangeViewState(() => {
      // Hidden, the page is gone (no retainContextWhenHidden) and comes back with a new `ready`.
      if (!panel.visible) {
        this.pageReady = false;
      }
      this.syncHold();
    });
    panel.onDidDispose(() => {
      // A read of the vault still running has no page to post to, and must not bring `base` back.
      this.posts++;
      this.panel = undefined;
      this.pageReady = false;
      this.last = undefined;
      this.base = undefined;
      this.view = DEFAULT_TAB_VIEW;
      this.syncHold();
    });
    this.syncHold();
  }

  /** Applies a changed `workbench.reduceMotion` to the page without reloading it. */
  applyReduceMotion(): void {
    void this.panel?.webview.postMessage({ type: 'reduceMotion', value: reduceMotionSetting() });
  }

  /** Holds the vault while the tab shows, and lets it go when it is hidden or closed. */
  private syncHold(): void {
    if (this.panel?.visible) {
      this.hold ??= this.deps.host.acquire();
    } else if (this.hold) {
      this.hold.dispose();
      this.hold = undefined;
    }
  }

  private async post(snapshot?: VaultSnapshot): Promise<void> {
    const panel = this.panel;
    if (!panel || !this.pageReady) {
      return;
    }
    const n = ++this.posts;
    const { host } = this.deps;
    let state: VaultTabState;
    if (host.state.kind === 'open') {
      const { root } = host.state;
      // Read before now, and hidden since: those rows show while the vault is read again.
      const known = snapshot || this.last ? undefined : this.knownBase();
      if (known?.root === root) {
        this.send(panel, { kind: 'open', root, model: buildTabModel(known, this.view), updating: true });
      }
      try {
        const snap = snapshot ?? (await host.snapshot());
        if (n !== this.posts || host.state.kind !== 'open') {
          return;
        }
        this.base = buildTabBase(root, snap, host.ready(), (key) => host.dependencies(key), host.rules());
        state = { kind: 'open', root, model: buildTabModel(this.base, this.view) };
      } catch (err) {
        if (n !== this.posts || host.state.kind !== 'open') {
          return;
        }
        this.deps.log(`Agent vault tab: ${message(err)}`);
        state = { kind: 'failed', message: message(err) };
      }
    } else {
      const page = pageStateFor(host.state) as Exclude<VaultPageState, { kind: 'open' }>;
      const known = page.kind === 'opening' ? this.knownBase() : undefined;
      if (page.kind !== 'opening') {
        this.base = undefined;
      }
      state = known ? { kind: 'open', root: known.root, model: buildTabModel(known, this.view), updating: true } : page;
    }
    this.send(panel, state);
  }

  /** The vault as last read, if it is the one the folder setting names now. */
  private knownBase(): VaultTabBase | undefined {
    const folder = this.deps.folder().trim();
    return folder && this.base?.root === path.resolve(folder) ? this.base : undefined;
  }

  private send(panel: vscode.WebviewPanel, state: VaultTabState, edited?: Edited): void {
    if (!edited && sameModel(state, this.last)) {
      return;
    }
    this.last = state;
    void panel.webview.postMessage({ type: 'state', state, seq: this.seq, ...(edited ? { edited } : {}) });
  }

  // ------------------------------------------------------------------ the menu of a row or card (SA-498)

  /** One of `VAULT_ROW_MENU`'s commands. `arg` is what VS Code merges from the page's `data-vscode-context`. */
  async menuCommand(what: PickOp | 'open', arg: unknown): Promise<void> {
    const { vaultItemKey, vaultRoot } = (arg ?? {}) as { vaultItemKey?: unknown; vaultRoot?: unknown };
    const key = typeof vaultItemKey === 'string' ? parseItemKey(vaultItemKey) : undefined;
    if (!key || typeof vaultRoot !== 'string') {
      return;
    }
    const { editor, host } = this.deps;
    if (what === 'open') {
      if ('root' in host.state && host.state.root !== vaultRoot) {
        void vscode.window.showWarningMessage(`Could not open ${key}: the agent vault folder changed since this item was shown.`);
        return;
      }
      await vscode.commands.executeCommand(OPEN_VAULT_ITEM_COMMAND, key);
      return;
    }
    const result = await editor.edit(
      key,
      what,
      async (edit) => {
        // From the rows the tab has, so the picker opens at once rather than after a read of the vault.
        const picked = await edit.pick(what, this.base?.root === edit.root ? pickStart(this.base, key) : undefined);
        if (picked.outcome === 'saved' && picked.item) {
          this.showEdited(edit.root, what, picked.item);
        }
        return picked;
      },
      { root: vaultRoot, focus: () => this.panel?.active && this.panel.reveal() },
    );
    if (result.outcome === 'failed' && result.busy) {
      void vscode.window.showWarningMessage(`Could not change the ${what} of ${key}: ${result.error}`);
    }
  }

  /**
   * Shows the vault as an edit left it. Called while the edit still holds the vault, so core answers from memory. A
   * hidden tab keeps it for when it shows again.
   */
  private showEdited(root: string, op: PickOp, item: Item): void {
    const { host } = this.deps;
    if (this.base?.root !== root || host.state.kind !== 'open' || host.state.root !== root) {
      return;
    }
    try {
      this.base = withItems(this.base, host.items(), host.ready(), (key) => host.dependencies(key));
    } catch (err) {
      // The edit is saved all the same, and the change on disk redraws the tab.
      this.deps.log(`Agent vault tab: ${message(err)}`);
      return;
    }
    if (this.panel && this.pageReady && this.last?.kind === 'open') {
      const { updating } = this.last;
      const state: VaultTabState = { kind: 'open', root, model: buildTabModel(this.base, this.view), ...(updating ? { updating } : {}) };
      this.send(this.panel, state, { key: item.key, say: editedWords(op, item) });
    }
  }

  private onMessage(msg: any): void {
    switch (msg?.type) {
      case 'ready':
        this.pageReady = true;
        this.last = undefined;
        this.arrangeAs(msg);
        void this.post();
        break;
      case 'arrange':
        this.arrangeAs(msg);
        // From the rows the page has: nothing is read from disk.
        if (this.panel && this.pageReady && this.base && this.last?.kind === 'open') {
          const sections = arrange(this.base, this.view);
          this.last = { ...this.last, model: { ...this.last.model, view: this.view, sections } };
          void this.panel.webview.postMessage({ type: 'order', view: this.view, sections, seq: this.seq });
        }
        break;
      default:
        handleVaultPageMessage(msg, this.deps.host, this.deps.log);
        break;
    }
  }

  /** Takes the grouping and sort a message asks for. */
  private arrangeAs(msg: any): void {
    this.view = parseTabView(msg.view);
    this.seq = typeof msg.seq === 'number' ? msg.seq : 0;
  }
}
