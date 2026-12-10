import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import type { VaultSnapshot } from '../vendor/vault/host.cjs';
import { reduceMotionClass, reduceMotionSetting } from './motion';
import { hoverDelayAttr } from './tooltips';
import type { AgentVaultHost, Disposable, VaultHostState } from './vaultHost';
import { buildVaultView, VaultViewModel } from './vaultItems';

/** The setting the view's no-vault states open. */
export const VAULT_FOLDER_SETTING_ID = 'claudeSessions.agentVault.folder';
/** Opens a row's item. Takes the key alone, so the item panel (SA-435) can change what it opens without the view. */
export const OPEN_VAULT_ITEM_COMMAND = 'claudeSessions.vault.openItem';

/** What the page is told about the vault: not open (and why), opening, or open with the rows. */
export type VaultPageState =
  | { kind: 'none'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'failed'; message: string }
  | { kind: 'opening' }
  | { kind: 'open'; model: VaultViewModel };

/** The page's state for a host state that is not open. */
export function pageStateFor(state: VaultHostState): VaultPageState {
  switch (state.kind) {
    case 'refused':
      return state.folderState === 'empty'
        ? { kind: 'none', reason: state.reason }
        : { kind: 'refused', reason: state.reason };
    case 'failed':
      return { kind: 'failed', message: state.message };
    default:
      return { kind: 'opening' };
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The Agent Vault view (SA-434), in SessionsAI's activity bar container beside Sessions: the ready set, then the items
 * by status. It holds the agent vault open (`AgentVaultHost.acquire()`) only while it is visible, so a collapsed or
 * hidden view loads nothing and watches nothing.
 */
export class VaultView implements vscode.WebviewViewProvider {
  static readonly viewId = 'claudeSessions.vault';
  private view: vscode.WebviewView | undefined;
  private pageReady = false;
  private hold: Disposable | undefined;
  /** Bumped by each post, so a slower earlier one never overwrites a later one. */
  private posts = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly host: AgentVaultHost,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    host.onDidChangeState(() => void this.post());
    host.onChanged((snapshot) => void this.post(snapshot));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.pageReady = false;
    const codicons = vscode.Uri.joinPath(this.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [codicons, media] };
    view.webview.html = this.html(view.webview, codicons, media);
    view.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    view.onDidChangeVisibility(() => {
      // Hidden, the page is gone (no retainContextWhenHidden) and comes back with a new `ready`.
      if (!view.visible) {
        this.pageReady = false;
      }
      this.syncHold();
    });
    view.onDidDispose(() => {
      this.view = undefined;
      this.pageReady = false;
      this.syncHold();
    });
    this.syncHold();
  }

  /** Applies a changed `workbench.reduceMotion` to the page without reloading it. */
  applyReduceMotion(): void {
    this.view?.webview.postMessage({ type: 'reduceMotion', value: reduceMotionSetting() });
  }

  /**
   * Opens the item's file read-only: in the preview tab, so a run of clicks does not pile up tabs, then marked
   * read-only for this session, as agents write the vault and the user reviews it. Until the item panel (SA-435).
   */
  async openItem(key: unknown): Promise<void> {
    if (typeof key !== 'string' || !key) {
      return;
    }
    let file: string;
    try {
      if (!this.host.item(key)) {
        void vscode.window.showWarningMessage(`The agent vault has no item ${key}.`);
        return;
      }
      file = this.host.itemPath(key);
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not open ${key}: ${message(err)}`);
      return;
    }
    const uri = vscode.Uri.file(file);
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: true });
    // The command acts on the active editor: only run it when that is the one just opened.
    const active = vscode.window.activeTextEditor ?? editor;
    if (active?.document.uri.toString() === uri.toString()) {
      await vscode.commands.executeCommand('workbench.action.files.setActiveEditorReadonlyInSession');
    } else {
      this.log(`Agent vault: ${key} opened, but another editor was active, so it was not marked read-only.`);
    }
  }

  /** Holds the vault while the view shows, and lets it go when it is hidden or disposed. */
  private syncHold(): void {
    if (this.view?.visible) {
      this.hold ??= this.host.acquire();
    } else if (this.hold) {
      this.hold.dispose();
      this.hold = undefined;
    }
  }

  private async post(snapshot?: VaultSnapshot): Promise<void> {
    const view = this.view;
    if (!view || !this.pageReady) {
      return;
    }
    const n = ++this.posts;
    let state: VaultPageState;
    if (this.host.state.kind === 'open') {
      try {
        const snap = snapshot ?? (await this.host.snapshot());
        if (n !== this.posts || this.host.state.kind !== 'open') {
          return;
        }
        state = {
          kind: 'open',
          model: buildVaultView(snap, this.host.ready().items, (key) => this.host.dependencies(key), this.host.rules()),
        };
      } catch (err) {
        if (n !== this.posts || this.host.state.kind !== 'open') {
          return;
        }
        this.log(`Agent vault view: ${message(err)}`);
        state = { kind: 'failed', message: message(err) };
      }
    } else {
      state = pageStateFor(this.host.state);
    }
    view.description = state.kind === 'open' ? `${state.model.ready.length} ready` : undefined;
    void view.webview.postMessage({ type: 'state', state });
  }

  private onMessage(msg: any): void {
    switch (msg?.type) {
      case 'ready':
        this.pageReady = true;
        void this.post();
        break;
      case 'open':
        void vscode.commands.executeCommand(OPEN_VAULT_ITEM_COMMAND, msg.key);
        break;
      case 'openSetting':
        void vscode.commands.executeCommand('workbench.action.openSettings', VAULT_FOLDER_SETTING_ID);
        break;
      case 'retry':
        this.host.folderChanged();
        break;
    }
  }

  private html(webview: vscode.Webview, codicons: vscode.Uri, media: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64');
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    const uri = (base: vscode.Uri, file: string) => webview.asWebviewUri(vscode.Uri.joinPath(base, file));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri(codicons, 'codicon.css')}">
<link rel="stylesheet" href="${uri(media, 'vault.css')}">
<link rel="stylesheet" href="${uri(media, 'tooltip.css')}">
</head>
<body class="${reduceMotionClass()}"${hoverDelayAttr()}>
<div id="app"></div>
<script nonce="${nonce}" src="${uri(media, 'tooltip.js')}"></script>
<script nonce="${nonce}" src="${uri(media, 'vaultFilter.js')}"></script>
<script nonce="${nonce}" src="${uri(media, 'vault.js')}"></script>
</body>
</html>`;
  }
}
