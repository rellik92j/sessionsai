import * as path from 'path';
import * as vscode from 'vscode';
import type { Item, VaultSnapshot } from '../vendor/vault/host.cjs';
import { reduceMotionSetting } from './motion';
import type { AgentVaultHost, Disposable } from './vaultHost';
import type { ItemEdit, Outcome, PickOp, RowOp, VaultItemEditor } from './vaultItemEditor';
import { sameModel } from './vaultItemModel';
import { VaultRowMenu } from './vaultRowMenu';
import {
  arrange,
  buildTabBase,
  buildTabModel,
  DEFAULT_TAB_VIEW,
  editedWords,
  parseMove,
  parseRank,
  parseTabView,
  pickStart,
  TabView,
  VaultTabBase,
  VaultTabModel,
  withItems,
} from './vaultTabModel';
import { handleVaultPageMessage, pageStateFor, vaultPageHtml, vaultPageRoots, VaultPageState } from './vaultView';

/** Opens the whole agent vault in an editor tab, or brings that tab to the front. */
export const OPEN_VAULT_TAB_COMMAND = 'claudeSessions.vault.openTab';

/**
 * What the page is told: the vault not open (and why), or its rows. `root` is the folder of the vault the rows are from,
 * which a row's menu gives back. `updating` while they are the last ones known.
 */
export type VaultTabState = Exclude<VaultPageState, { kind: 'open' }> | { kind: 'open'; root: string; model: VaultTabModel; updating?: true };

/** An edit made in the tab, sent with the rows it changed: its item, what a screen reader hears, and the id of a card's move or ranking. */
interface Edited {
  key: string;
  say: string;
  move?: string;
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
 * Edits (SA-498) come from the menu of a row or card (vaultRowMenu.ts), through vaultItemEditor.ts. The row changes when
 * the write has returned, never before, and from what core then has in memory rather than from another read of the vault.
 * A card dragged to another column (SA-518), or ranked within its own (SA-527), is drawn there at once, by the page alone
 * and marked as being saved, until `moveEnded`.
 */
export class VaultTab {
  private panel: vscode.WebviewPanel | undefined;
  private pageReady = false;
  /** How many times a page has loaded: a new one knows nothing of the moves the last one asked for. */
  private pages = 0;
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

  private readonly menu: VaultRowMenu;

  constructor(private readonly deps: VaultTabDeps) {
    this.menu = new VaultRowMenu({
      host: deps.host,
      editor: deps.editor,
      list: {
        // From the rows the tab has, so the picker opens at once rather than after a read of the vault.
        pickStart: (root, key) => (this.base?.root === root ? pickStart(this.base, key) : undefined),
        showEdited: (root, op, item, move) => this.showEdited(root, op, item, move),
        focus: () => this.panel?.active && this.panel.reveal(),
      },
    });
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
    panel.webview.html = vaultPageHtml(panel.webview, extensionUri, { styles: ['vaultTab.css'], scripts: ['vaultTabRows.js', 'vaultTabDrag.js', 'vaultTab.js'] });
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

  // ------------------------------------------------------------------ edits from a row or card (SA-498)

  /** One of `VAULT_ROW_MENU`'s commands, on a row or card here. */
  menuCommand(what: PickOp | 'open', arg: unknown): Promise<void> {
    return this.menu.command(what, arg);
  }

  /** A card dropped on another column (SA-518). */
  private async move(msg: unknown): Promise<void> {
    const move = parseMove(msg);
    if (move) {
      await this.saveCard('status', move, (edit) => edit.move(move.from, move.to));
    }
  }

  /** A card ranked within its column, by a drag or from the keyboard (SA-527). */
  private async rank(msg: unknown): Promise<void> {
    const rank = parseRank(msg);
    if (rank) {
      await this.saveCard('rank', rank, (edit) => edit.rank(rank.status, rank.place));
    }
  }

  /** Runs the edit of a card the page shows as being saved. `moveEnded` tells the page that it is over, saved or not. */
  private async saveCard(op: RowOp, { id, key, root }: { id: string; key: string; root: string }, run: (edit: ItemEdit) => Promise<Outcome>): Promise<void> {
    const { outcome } = await this.menu.edit(key, op, root, run, { id, page: this.pages });
    if (this.panel && this.pageReady) {
      void this.panel.webview.postMessage({ type: 'moveEnded', id, key, ok: outcome === 'saved' });
    }
  }

  /**
   * Shows the vault as an edit left it. Called while the edit still holds the vault, so core answers from memory. A
   * hidden tab keeps it for when it shows again.
   */
  private showEdited(root: string, op: RowOp, item: Item, move?: string): void {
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
      this.send(this.panel, state, { key: item.key, say: editedWords(op, item), ...(move ? { move } : {}) });
    }
  }

  private onMessage(msg: any): void {
    switch (msg?.type) {
      case 'ready':
        this.pageReady = true;
        this.pages++;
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
      case 'move':
        void this.move(msg);
        break;
      case 'rank':
        void this.rank(msg);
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
