import * as path from 'path';
import * as vscode from 'vscode';
import type { VaultSnapshot } from '../vendor/vault/host.cjs';
import { reduceMotionSetting } from './motion';
import type { AgentVaultHost, Disposable } from './vaultHost';
import { sameModel } from './vaultItemModel';
import { arrange, buildTabBase, buildTabModel, DEFAULT_TAB_VIEW, parseTabView, TabView, VaultTabBase, VaultTabModel } from './vaultTabModel';
import { handleVaultPageMessage, pageStateFor, vaultPageHtml, vaultPageRoots, VaultPageState } from './vaultView';

/** Opens the whole agent vault in an editor tab, or brings that tab to the front. */
export const OPEN_VAULT_TAB_COMMAND = 'claudeSessions.vault.openTab';

/** What the page is told: the vault not open (and why), or its rows. `updating` while they are the last ones known. */
export type VaultTabState = Exclude<VaultPageState, { kind: 'open' }> | { kind: 'open'; model: VaultTabModel; updating?: true };

export interface VaultTabDeps {
  extensionUri: vscode.Uri;
  host: AgentVaultHost;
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
        this.send(panel, { kind: 'open', model: buildTabModel(known, this.view), updating: true });
      }
      try {
        const snap = snapshot ?? (await host.snapshot());
        if (n !== this.posts || host.state.kind !== 'open') {
          return;
        }
        this.base = buildTabBase(root, snap, host.ready(), (key) => host.dependencies(key), host.rules());
        state = { kind: 'open', model: buildTabModel(this.base, this.view) };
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
      state = known ? { kind: 'open', model: buildTabModel(known, this.view), updating: true } : page;
    }
    this.send(panel, state);
  }

  /** The vault as last read, if it is the one the folder setting names now. */
  private knownBase(): VaultTabBase | undefined {
    const folder = this.deps.folder().trim();
    return folder && this.base?.root === path.resolve(folder) ? this.base : undefined;
  }

  private send(panel: vscode.WebviewPanel, state: VaultTabState): void {
    if (sameModel(state, this.last)) {
      return;
    }
    this.last = state;
    void panel.webview.postMessage({ type: 'state', state, seq: this.seq });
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
