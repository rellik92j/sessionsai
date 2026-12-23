import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import type { Item, VaultSnapshot } from '../vendor/vault/host.cjs';
import { e2eRecord } from './e2eEnv';
import { reduceMotionClass, reduceMotionSetting } from './motion';
import { hoverDelayAttr } from './tooltips';
import type { AgentVaultHost, Disposable, VaultHostState } from './vaultHost';
import type { PickOp, VaultItemEditor } from './vaultItemEditor';
import { buildVaultView, snapshotWith, VaultViewModel, ViewSnapshot } from './vaultItems';
import { CREATE_VAULT_COMMAND } from './vaultCreateCommand';
import { OPEN_VAULT_ITEM_COMMAND, RowPickers, VaultRowMenu } from './vaultRowMenu';
import { VAULT_FOLDER_SETTING } from './vaultServer';
import { editedWords } from './vaultTabModel';
import { START_WORKER_COMMAND } from './vaultWorker';

/** The setting the view's no-vault states open. */
export const VAULT_FOLDER_SETTING_ID = `claudeSessions.${VAULT_FOLDER_SETTING}`;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** globalState: true once the view has been revealed for a newly set folder (SA-452), so it is revealed only once. */
export const VAULT_VIEW_REVEALED_KEY = 'agentVault.viewRevealed';

/**
 * The view is contributed collapsed at the bottom of the sidebar, so setting the folder gives no sign of it. The first
 * time the folder setting goes from empty to a value, this expands and reveals it once, without taking focus (the user
 * may still be typing the path in the Settings editor). True when it did. Remembered in `memento`, so a view the user
 * collapses again stays collapsed; with no memento there is nowhere to remember it, so it does nothing.
 */
export function revealVaultViewOnFirstFolder(
  before: string,
  after: string,
  memento: Pick<vscode.Memento, 'get' | 'update'> | undefined,
  log: (line: string) => void = () => undefined,
): boolean {
  if (before.trim() || !after.trim() || !memento || memento.get(VAULT_VIEW_REVEALED_KEY)) {
    return false;
  }
  void Promise.resolve(memento.update(VAULT_VIEW_REVEALED_KEY, true)).catch((err) => log(`Agent vault view: ${message(err)}`));
  e2eRecord({ event: 'vaultViewRevealed' });
  // VS Code's own focus command for the view; preserveFocus opens and expands it but leaves the focus where it is.
  void Promise.resolve(vscode.commands.executeCommand(`${VaultView.viewId}.focus`, { preserveFocus: true })).catch((err) =>
    log(`Agent vault view: could not reveal it: ${message(err)}`),
  );
  return true;
}

/**
 * What the page is told about the vault: not open (and why), opening, or open with the rows. `root` is the folder of the
 * vault the rows are from, which a row's menu gives back.
 */
export type VaultPageState =
  | { kind: 'none'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'failed'; message: string }
  | { kind: 'opening' }
  | { kind: 'open'; root: string; model: VaultViewModel };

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

/** Why a host state that is not open is not, for the end of a warning. */
export function notOpenReason(state: VaultHostState): string {
  return state.kind === 'refused' ? state.reason : state.kind === 'failed' ? state.message : 'it is still opening.';
}

// ---------- what the view and the vault's editor tab (SA-496) share ----------

/** The folders a vault page loads its files from. */
export const vaultPageRoots = (extensionUri: vscode.Uri): vscode.Uri[] => [
  vscode.Uri.joinPath(extensionUri, 'node_modules', '@vscode', 'codicons', 'dist'),
  vscode.Uri.joinPath(extensionUri, 'media'),
];

/**
 * A vault page: the view's look, tooltips, filters and shared page code (media/vaultPage.js), then its own `styles` and
 * `scripts` from media/.
 */
export function vaultPageHtml(webview: vscode.Webview, extensionUri: vscode.Uri, page: { styles: string[]; scripts: string[] }): string {
  const nonce = randomBytes(16).toString('base64');
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  const [codicons, media] = vaultPageRoots(extensionUri);
  const uri = (base: vscode.Uri, file: string) => webview.asWebviewUri(vscode.Uri.joinPath(base, file));
  const style = (href: vscode.Uri) => `<link rel="stylesheet" href="${href}">`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${[uri(codicons, 'codicon.css'), ...['vault.css', ...page.styles, 'tooltip.css'].map((f) => uri(media, f))].map(style).join('\n')}
</head>
<body class="${reduceMotionClass()}"${hoverDelayAttr()}>
<div id="app"></div>
${['tooltip.js', 'vaultFilter.js', 'vaultPage.js', 'vaultRowMenu.js', ...page.scripts].map((f) => `<script nonce="${nonce}" src="${uri(media, f)}"></script>`).join('\n')}
</body>
</html>`;
}

/** Does what a vault page's message asks for: open an item, start a worker, or one of the not-open states' buttons. */
export function handleVaultPageMessage(msg: any, host: Pick<AgentVaultHost, 'folderChanged'>, log: (line: string) => void): void {
  switch (msg?.type) {
    case 'open':
      void vscode.commands.executeCommand(OPEN_VAULT_ITEM_COMMAND, msg.key);
      break;
    case 'startWorker':
      // The key is only which item was clicked: the command reads it fresh and refuses one that is not ready (SA-438).
      if (typeof msg.key === 'string' && msg.key) {
        void vscode.commands.executeCommand(START_WORKER_COMMAND, msg.key);
      }
      break;
    case 'openSetting':
      void vscode.commands.executeCommand('workbench.action.openSettings', VAULT_FOLDER_SETTING_ID);
      break;
    case 'pickFolder':
      void pickVaultFolder(log);
      break;
    case 'createVault':
      void vscode.commands.executeCommand(CREATE_VAULT_COMMAND);
      break;
    case 'retry':
      host.folderChanged();
      break;
  }
}

/**
 * Pick vault folder… (SA-452): a folder picker that writes the chosen folder to the setting, in the user settings
 * (it is machine-scoped). The setting's change then reopens the view on it, as a typed path would.
 */
async function pickVaultFolder(log: (line: string) => void): Promise<void> {
  try {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Use as Agent Vault',
      title: 'Pick the folder of your agent vault',
    });
    const folder = picked?.[0]?.fsPath;
    if (!folder) {
      return;
    }
    await vscode.workspace.getConfiguration('claudeSessions').update(VAULT_FOLDER_SETTING, folder, vscode.ConfigurationTarget.Global);
  } catch (err) {
    log(`Agent vault view: ${message(err)}`);
    void vscode.window.showErrorMessage(`The agent vault folder could not be set: ${message(err)}`);
  }
}

/**
 * The Agent Vault view (SA-434), in SessionsAI's activity bar container beside Sessions: the ready set, then the items
 * by status. It holds the agent vault open (`AgentVaultHost.acquire()`) only while it is visible, so a collapsed or
 * hidden view loads nothing and watches nothing.
 *
 * A row's menu (SA-513) is the vault tab's, with the same commands (vaultRowMenu.ts). The row changes when the write has
 * returned, from what core then has in memory.
 */
export class VaultView implements vscode.WebviewViewProvider {
  static readonly viewId = 'claudeSessions.vault';
  private view: vscode.WebviewView | undefined;
  private pageReady = false;
  private hold: Disposable | undefined;
  /** Bumped by each post, so a slower earlier one never overwrites a later one. */
  private posts = 0;
  /** The vault as the page shows it now, and its folder; undefined when it shows none. */
  private shown: { root: string; snapshot: ViewSnapshot } | undefined;
  /**
   * Where the page last said the keyboard is: in it, in its right-click menu ('menu', which the Command Palette and Go to
   * File opened from it with their keys count as too), or elsewhere, which can be a picker opened from a row. A user who
   * goes elsewhere from a menu still counts as in it, since VS Code tells neither the page nor the extension: a late
   * question then gives the view the keyboard, rather than leave it nowhere.
   */
  private keyboard: 'page' | 'menu' | 'elsewhere' = 'page';
  private readonly menu: VaultRowMenu;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly host: AgentVaultHost,
    /** What runs the edits, shared with the vault's tab and the item panels, and what the Escape key binding goes by. */
    edits: { editor: VaultItemEditor; pickers: RowPickers },
    private readonly log: (line: string) => void = () => undefined,
  ) {
    const { pickers } = edits;
    this.menu = new VaultRowMenu({
      host,
      editor: edits.editor,
      list: {
        showEdited: (root, op, item) => this.showEdited(root, op, item),
        focus: () => this.focus(),
        // A page also loses the keyboard to the pickers of its rows, which a question closes, and when the user goes to
        // another program. Then the view should have it back.
        left: () => this.keyboard === 'elsewhere' && !pickers.open && vscode.window.state.focused,
        pickers: {
          while: (show) =>
            pickers.while(() => {
              this.menuClosed();
              return show();
            }),
        },
      },
    });
    host.onDidChangeState(() => void this.post());
    host.onChanged((snapshot) => void this.post(snapshot));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.pageReady = false;
    view.webview.options = { enableScripts: true, localResourceRoots: vaultPageRoots(this.extensionUri) };
    view.webview.html = vaultPageHtml(view.webview, this.extensionUri, { styles: [], scripts: ['vault.js'] });
    view.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    view.onDidChangeVisibility(() => {
      // Hidden, the page is gone (no retainContextWhenHidden) and comes back with a new `ready`.
      if (!view.visible) {
        this.pageReady = false;
        this.shown = undefined;
      }
      this.syncHold();
    });
    view.onDidDispose(() => {
      this.view = undefined;
      this.pageReady = false;
      this.shown = undefined;
      this.syncHold();
    });
    this.syncHold();
  }

  /** Applies a changed `workbench.reduceMotion` to the page without reloading it. */
  applyReduceMotion(): void {
    this.view?.webview.postMessage({ type: 'reduceMotion', value: reduceMotionSetting() });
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

  /** One of `VAULT_ROW_MENU`'s commands, on a row here. */
  menuCommand(what: PickOp | 'open', arg: unknown): Promise<void> {
    if (what === 'open') {
      this.menuClosed();
    }
    return this.menu.command(what, arg);
  }

  /** What was chosen in the page's menu has taken the keyboard from it, and the page, without it already, will not say so. */
  private menuClosed(): void {
    if (this.keyboard === 'menu') {
      this.keyboard = 'elsewhere';
    }
  }

  /** Gives the view the keyboard. Not while it is hidden, which would show it again. */
  private async focus(): Promise<void> {
    if (!this.view?.visible) {
      return;
    }
    this.keyboard = 'page';
    try {
      await vscode.commands.executeCommand(`${VaultView.viewId}.focus`);
    } catch (err) {
      this.log(`Agent vault view: ${message(err)}`);
    }
  }

  /** The page's state for the open vault in `root`, as it is in `snapshot`. */
  private openState(root: string, snapshot: ViewSnapshot): VaultPageState {
    const { host } = this;
    return { kind: 'open', root, model: buildVaultView(snapshot, host.ready(), (key) => host.dependencies(key), host.rules()) };
  }

  /** Shows the vault as an edit from a row left it. Called while the edit still holds the vault, so core answers from memory. */
  private showEdited(root: string, op: PickOp, item: Item): void {
    const { host, view, shown } = this;
    if (!view || !this.pageReady || shown?.root !== root || host.state.kind !== 'open' || host.state.root !== root) {
      return;
    }
    try {
      const snapshot = snapshotWith(shown.snapshot, host.items(), host.rules());
      const state = this.openState(root, snapshot);
      this.shown = { root, snapshot };
      this.send(view, state, { key: item.key, say: editedWords(op, item) });
    } catch (err) {
      // The edit is saved all the same, and the change on disk redraws the view.
      this.log(`Agent vault view: ${message(err)}`);
    }
  }

  private send(view: vscode.WebviewView, state: VaultPageState, edited?: { key: string; say: string }): void {
    view.description = state.kind === 'open' ? `${state.model.ready.length} ready` : undefined;
    void view.webview.postMessage({ type: 'state', state, ...(edited ? { edited } : {}) });
  }

  private async post(snapshot?: VaultSnapshot): Promise<void> {
    const view = this.view;
    if (!view || !this.pageReady) {
      return;
    }
    const n = ++this.posts;
    let state: VaultPageState;
    let shown: VaultView['shown'];
    if (this.host.state.kind === 'open') {
      const { root } = this.host.state;
      try {
        const snap = snapshot ?? (await this.host.snapshot());
        if (n !== this.posts || this.host.state.kind !== 'open') {
          return;
        }
        state = this.openState(root, snap);
        shown = { root, snapshot: snap };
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
    this.shown = shown;
    this.send(view, state);
  }

  private onMessage(msg: any): void {
    switch (msg?.type) {
      case 'ready':
        this.pageReady = true;
        void this.post();
        break;
      case 'keyboard':
        this.keyboard = msg.on === true ? 'page' : msg.menu === true ? 'menu' : 'elsewhere';
        break;
      default:
        handleVaultPageMessage(msg, this.host, this.log);
        break;
    }
  }
}
