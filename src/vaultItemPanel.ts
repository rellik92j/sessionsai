import { randomBytes } from 'crypto';
import { appendFileSync, statSync } from 'fs';
import * as vscode from 'vscode';
import { e2eEnv, e2eRecord } from './e2eEnv';
import { renderVaultMarkdown } from './markdown';
import { reduceMotionClass, reduceMotionSetting } from './motion';
import { hoverDelayAttr } from './tooltips';
import { historyBehind, historyLimit, ItemHistory } from './vaultHistory';
import type { AgentVaultHost, Disposable } from './vaultHost';
import type { Item } from '../vendor/vault/host.cjs';
import {
  checkCommentBody,
  COMMENT_AUTHOR_DEFAULT,
  COMMENT_AUTHOR_SETTING,
  commentAuthor,
  DESCRIPTION_MAX,
  parseTextSave,
  unchangedSince,
  vaultItemId,
} from './vaultItemEdits';
import { CANCELLED, EditFrom, EditOp, ItemEdit, Outcome, PickOp, SAVED, VaultItemEditor } from './vaultItemEditor';
import { buildItemModel, ItemPanelModel, panelTitle, parseItemKey, sameModel } from './vaultItemModel';
import { VaultItemPicker } from './vaultItemPicker';
import { decideOpen, OpenKind } from './vaultOpen';
import type { ItemSessionView } from './vaultSessionLinks';
import { parseUnsent, UNSENT_FIELDS, UnsentField, UnsentTexts } from './vaultUnsentText';
import { notOpenReason, pageStateFor, VAULT_FOLDER_SETTING_ID, VaultPageState } from './vaultView';
import { START_WORKER_COMMAND } from './vaultWorker';

/**
 * End-to-end tests only (docs/dev/e2e.md): a file the item panel appends a `vault-open-external` line to instead of
 * opening a URL in the browser, which the test window cannot see or close. Ignored in production mode (e2eEnv).
 */
const OPEN_EXTERNAL_STAND_IN_ENV = 'SESSIONSAI_E2E_OPEN_EXTERNAL';

/**
 * What the Escape key binding of the panels' pickers runs once it has closed one (SA-525). VS Code's own command, run from
 * the key binding, comes too soon: a webview's outer frame says every 250 ms whether it has the keyboard, and "no", sent
 * just before the picker closed, then arrives after it and stops the keyboard from being passed on to the page.
 */
export const FOCUS_ITEM_PANEL_COMMAND = 'claudeSessions.vault.focusItemPanel';

/** Gives the editor in front, which the panel is, the keyboard, and its page with it. */
export const focusEditor = (): Thenable<unknown> => vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');

/** The codicon for each item type, as the Agent Vault view's rows use them. */
export const TYPE_ICONS: Record<string, string> = {
  epic: 'rocket',
  story: 'bookmark',
  task: 'tasklist',
  bug: 'bug',
  subtask: 'list-tree',
};

/** The comment author setting's full id, which the composer's Open Setting button opens. */
export const COMMENT_AUTHOR_SETTING_ID = `claudeSessions.${COMMENT_AUTHOR_SETTING}`;

/** Who the composer signs comments as, from the setting, or why it cannot sign them (SA-454). */
export type CommentAs = { author: string } | { problem: string };

/** The comment author setting as it is now: the name, or why it is not one. */
export function commentAsNow(): CommentAs {
  const c = commentAuthor(vscode.workspace.getConfiguration('claudeSessions').get<unknown>(COMMENT_AUTHOR_SETTING, COMMENT_AUTHOR_DEFAULT));
  return c.ok ? { author: c.value } : { problem: c.reason };
}

/** The page's message that asks for each picker. */
const PICKERS: Record<string, PickOp> = {
  pickStatus: 'status',
  pickPriority: 'priority',
  pickAssignee: 'assignee',
  pickLabels: 'labels',
};

/** Which editor Edit opens a description in: the last one chosen in any item's panel, on this machine (SA-522). */
export type DescriptionEditor = 'formatted' | 'markdown';
export const DESCRIPTION_EDITOR_KEY = 'claudeSessions.vault.descriptionEditor';

/** What the page is told: the item, the item gone from the vault, or the vault not open (and why). */
export type ItemPageState =
  | Exclude<VaultPageState, { kind: 'open' }>
  /** `root` is the open vault's folder: the page keeps it with each draft, and sends it back with the text (SA-482). */
  | { kind: 'open'; root: string; model: ItemPanelModel; commentAs: CommentAs; descriptionEditor: DescriptionEditor }
  | { kind: 'gone'; key: string };

export interface VaultItemPanelsDeps {
  extensionUri: vscode.Uri;
  host: AgentVaultHost;
  log: (line: string) => void;
  /** Shows a folder (or a file) selected in the system's file manager; the extension's own, which e2e records. */
  revealInOS: (file: string) => Promise<void>;
  /** What runs the edits, shared with every other place an item can be edited in; one of the panels' own when left out. */
  editor?: VaultItemEditor;
  /** What the Escape key binding of the panels' pickers goes by (SA-525). Without it a picker leaves the keyboard where VS Code puts it. */
  pickers?: EditFrom['pickers'];
  /** Where the description editor last chosen is kept, for every item. */
  memento?: Pick<vscode.Memento, 'get' | 'update'>;
  /** The sessions that worked on an item (SA-437); the panel has no Sessions section without it. */
  sessions?: ItemSessionsSource;
  /** The folder unsent text is kept in (SA-794); without it, a closed tab's is lost. */
  unsentDir?: string;
}

/** A page's save of its text, by the number the page gave it; no `result` while it runs. `root` is the vault it was for. */
type SentSave = { n: unknown; text: unknown; root?: string; result?: Outcome };

/** What the panels share. */
interface Shared {
  unsent?: UnsentTexts;
  /** `saveId` -> the last save of that text, for the page that comes back, also in a tab closed and opened again. */
  saves: Map<string, SentSave>;
  /** The panel of an item now, which can be another than the one an edit was made in. */
  panel(key: string): ItemPanel | undefined;
}

/** Where an item panel's Sessions section comes from (SA-437). */
export interface ItemSessionsSource {
  /** The rows for `key`, from the sessions already loaded. */
  rows(key: string): ItemSessionView[];
  /** Opens a row's transcript, or its run's. */
  open(row: ItemSessionView): void;
  /** The loaded sessions changed. */
  onDidChange(listener: () => void): { dispose(): void };
}

/** How long after a history read that misses the item's latest save it is read again, each time once. */
const HISTORY_RETRY_MS = [500, 1500, 4000];

/** The text `field` of item `key`, as started in the vault at `root`. */
const saveId = (field: UnsentField, root: unknown, key: string) => `${field} ${vaultItemId(typeof root === 'string' ? root : undefined, key)}`;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The agent vault's item panels (SA-435): one editor panel per item, opened from a row of the Agent Vault view or
 * with Open Agent Vault Item… (vaultItemPicker.ts), and revealed when that item's panel is already open. Each holds the
 * vault (`AgentVaultHost.acquire()`) only while it is visible, or while an edit made in it is still running, and
 * redraws when its item, or anything it shows, changes on disk.
 *
 * Edits (SA-436), through vaultItemEditor.ts: status, priority, assignee and labels by its pickers; the summary and the
 * description through the page, which sends the text and the text it started from. Every write goes to the panel's own
 * item, never to a key a message names. The description's formatted editor (SA-522) runs in the page, and sends Markdown
 * like the other one.
 *
 * Comments (SA-454): the page's composer sends the body only; the panel signs it with the comment author setting,
 * never "me", and appends it through the same write path.
 *
 * Answers: a page hidden while its comment (SA-787), summary or description (SA-827) is saved is gone, and its answer with
 * it. So the answer is kept for the page that comes back, also in a new tab, which asks for it by the save's number.
 *
 * Unsent text (SA-794): the page says what is typed and not sent or saved, which is kept on this computer
 * (vaultUnsentText.ts) under the vault it was started in, and given to the page that shows that item of that vault next.
 *
 * Drafts (SA-482): typed text outlives a change of the vault folder, and the new vault can have an item with the same
 * key. So the page sends the vault each text was started in, and text from another one is written only after a question.
 *
 * History (SA-520): read only while the page's History section is open, and again when the item changes.
 */
export class VaultItemPanels {
  private readonly panels = new Map<string, ItemPanel>();
  private readonly editor: VaultItemEditor;
  private readonly picker: VaultItemPicker;
  private readonly shared: Shared;

  constructor(private readonly deps: VaultItemPanelsDeps) {
    this.editor = deps.editor ?? new VaultItemEditor(deps);
    this.shared = { unsent: deps.unsentDir ? new UnsentTexts(deps.unsentDir, deps.log) : undefined, saves: new Map(), panel: (key) => this.panels.get(key) };
    this.picker = new VaultItemPicker({ host: deps.host, log: deps.log, openItem: (key) => this.open(key) });
    deps.host.onDidChangeState(() => this.refresh());
    deps.host.onChanged(() => this.refresh());
    // The Sessions section (SA-437): the branch index is built after the vault opens, and sessions come and go.
    deps.host.onDidChangeLinks?.(() => this.refresh());
    deps.sessions?.onDidChange(() => this.refresh());
  }

  /** The window closes: what was typed last is written. */
  dispose(): void {
    this.shared.unsent?.flush();
  }

  /** The keys of the panels open now, for tests. */
  get openKeys(): string[] {
    return [...this.panels.keys()];
  }

  /** Opens the item's panel, or reveals it when it is already open. The key is not checked here. */
  open(key: string): void {
    const existing = this.panels.get(key);
    if (existing) {
      existing.reveal();
      return;
    }
    const panel = new ItemPanel(key, this.deps, this.editor, this.shared, (k) => this.open(k), () => this.refresh(), () => this.panels.delete(key));
    this.panels.set(key, panel);
  }

  /**
   * The command: a key from a row (or another caller), or, with none, an item found in a list of them all (SA-519). A
   * key given is checked against the vault first, so one that names nothing opens no panel and says so.
   */
  async openCommand(arg: unknown): Promise<void> {
    if (typeof arg !== 'string' || !arg) {
      return this.picker.open();
    }
    const key = parseItemKey(arg) ?? arg;
    if (this.panels.has(key)) {
      this.open(key);
      return;
    }
    // The view may be collapsed, so nothing holds the vault: hold it just long enough to check the key.
    const hold = this.deps.host.acquire();
    try {
      const state = await this.deps.host.whenSettled();
      if (state.kind !== 'open') {
        void vscode.window.showWarningMessage(`Could not open ${key}: the agent vault is not open. ${notOpenReason(state)}`);
        return;
      }
      if (!this.deps.host.item(key)) {
        void vscode.window.showWarningMessage(`The agent vault has no item ${key}.`);
        return;
      }
      this.open(key);
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not open ${key}: ${message(err)}`);
    } finally {
      hold.dispose();
    }
  }

  /** Opens a link in item `key`'s Markdown that another page draws, as the item's own panel does (SA-641). */
  openHref(key: string, href: string): Promise<void> {
    return openTarget(this.deps, key, 'external', href);
  }

  /** The vault folder setting changed: the item search closes, and forgets the items it last listed. */
  folderChanged(): void {
    this.picker.folderChanged();
  }

  /** The comment author setting changed: every open panel's composer says the new name, or why there is none. */
  commentAuthorChanged(): void {
    this.refresh();
  }

  /** Applies a changed `workbench.reduceMotion` to every open panel. */
  applyReduceMotion(): void {
    for (const p of this.panels.values()) {
      p.applyReduceMotion();
    }
  }

  private refresh(): void {
    for (const p of this.panels.values()) {
      void p.post();
    }
  }
}

/** One item's panel. */
class ItemPanel {
  private readonly panel: vscode.WebviewPanel;
  private pageReady = false;
  private hold: Disposable | undefined;
  /** Bumped by each post, so a slower earlier one never overwrites a later one. */
  private posts = 0;
  /** What the page shows now, to skip a post that would draw the same page. */
  private last: ItemPageState | undefined;
  /** The model the page's link and attachment indexes refer to. */
  private model: ItemPanelModel | undefined;
  private disposed = false;
  /** How many changes the page's History section shows; undefined while it is closed (SA-520). */
  private historyShown: number | undefined;
  /** Bumped by each history read and by whatever makes one's answer stale, which is then dropped. */
  private historyReads = 0;
  private historyRetry: ReturnType<typeof setTimeout> | undefined;
  /** The item the history was last read for, as JSON: another change in the vault reads nothing. */
  private historyItem: string | undefined;
  /** The unsent text the page has, by the vault each was started in. */
  private readonly unsent = new Map<UnsentField, { root: string; text: string }>();
  /** The vault whose unsent text the page was last given. */
  private unsentRoot: string | undefined;

  constructor(
    private readonly key: string,
    private readonly deps: VaultItemPanelsDeps,
    private readonly editor: VaultItemEditor,
    private readonly shared: Shared,
    private readonly openItem: (key: string) => void,
    private readonly refreshAll: () => void,
    onDispose: () => void,
  ) {
    const codicons = vscode.Uri.joinPath(deps.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
    const media = vscode.Uri.joinPath(deps.extensionUri, 'media');
    const bundled = vscode.Uri.joinPath(deps.extensionUri, 'dist', 'webview');
    let summary: string | undefined;
    let type: string | undefined;
    try {
      const item = deps.host.state.kind === 'open' ? deps.host.item(key) : undefined;
      summary = item?.summary;
      type = item?.type;
    } catch {
      // Not open yet: the title follows once it is.
    }
    this.panel = vscode.window.createWebviewPanel('claudeSessions.vaultItem', panelTitle(key, summary), vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [codicons, media, bundled],
    });
    this.panel.iconPath = new vscode.ThemeIcon(TYPE_ICONS[type ?? ''] ?? 'note');
    this.panel.webview.html = this.html(this.panel.webview, codicons, media, bundled);
    this.panel.webview.onDidReceiveMessage((msg) => void this.onMessage(msg));
    this.panel.onDidChangeViewState(() => {
      // Hidden, the page is gone (no retainContextWhenHidden) and comes back with a new `ready`.
      if (!this.panel.visible) {
        this.pageReady = false;
        this.closeHistory();
        this.shared.unsent?.flush();
      }
      this.syncHold();
    });
    this.panel.onDidDispose(() => {
      this.disposed = true;
      this.pageReady = false;
      this.closeHistory();
      this.shared.unsent?.flush();
      this.syncHold();
      onDispose();
    });
    this.syncHold();
  }

  reveal(): void {
    this.panel.reveal();
  }

  applyReduceMotion(): void {
    void this.panel.webview.postMessage({ type: 'reduceMotion', value: reduceMotionSetting() });
  }

  /** Holds the vault while the panel shows, and lets it go when it is hidden or closed. */
  private syncHold(): void {
    if (!this.disposed && this.panel.visible) {
      this.hold ??= this.deps.host.acquire();
    } else if (this.hold) {
      this.hold.dispose();
      this.hold = undefined;
    }
  }

  /** Builds the page's state from the vault as it is now and posts it, unless the page already shows that. */
  async post(): Promise<void> {
    if (this.disposed || !this.pageReady) {
      return;
    }
    const n = ++this.posts;
    const host = this.deps.host;
    let state: ItemPageState;
    if (host.state.kind === 'open') {
      try {
        const item = host.item(this.key);
        if (!item) {
          state = { kind: 'gone', key: this.key };
        } else {
          const model = buildItemModel(item, {
            dependencies: host.dependencies(this.key),
            dependents: host.dependents(this.key),
            related: host.related(this.key),
            parent: item.parent ? host.item(item.parent) : undefined,
            rules: host.rules(),
            render: renderVaultMarkdown,
            sessions: this.deps.sessions?.rows(this.key) ?? [],
            ready: host.isReady(this.key),
          });
          const descriptionEditor = this.deps.memento?.get(DESCRIPTION_EDITOR_KEY) === 'markdown' ? 'markdown' : 'formatted';
          state = { kind: 'open', root: host.state.root, model, commentAs: commentAsNow(), descriptionEditor };
          this.panel.title = panelTitle(this.key, item.summary);
          this.panel.iconPath = new vscode.ThemeIcon(TYPE_ICONS[item.type] ?? 'note');
        }
      } catch (err) {
        this.deps.log(`Agent vault item ${this.key}: ${message(err)}`);
        state = { kind: 'failed', message: message(err) };
      }
    } else {
      state = pageStateFor(host.state) as ItemPageState;
    }
    if (n !== this.posts) {
      return;
    }
    if (!sameModel(state, this.last)) {
      this.last = state;
      if (state.kind === 'open') {
        this.model = state.model;
      }
      void this.panel.webview.postMessage({ type: 'state', state });
    }
    if (state.kind === 'open' && state.root !== this.unsentRoot) {
      this.unsentRoot = state.root;
      this.giveUnsent();
    }
    this.refreshHistory(state.kind === 'open');
  }

  // --------------------------------------------------------------- unsent text (SA-794)

  /** Gives the page what is kept for this item of the vault it shows. The page takes it where it has no text of its own. */
  private giveUnsent(): void {
    const { unsent } = this.shared;
    const root = this.unsentRoot;
    const { state } = this.deps.host;
    const item = state.kind === 'open' && state.root === root ? this.deps.host.item(this.key) : undefined;
    if (!unsent || root === undefined || !item) {
      return;
    }
    const texts = unsent.read(root, this.key);
    for (const field of ['summary', 'description'] as const) {
      const t = texts[field];
      const save = t && this.sentSave(field, t.saving, root);
      if (t && !save) {
        // Of another window, or from before a reload: no answer comes here.
        delete t.saving;
      }
      // Saved after all, such as just before the window was reloaded. Not while a save runs: the vault's text is still to change.
      if (t && !(save && !save.result) && !t.ahead && unchangedSince(t.text, item[field])) {
        unsent.remove(root, this.key, field, t.text);
        delete texts[field];
      }
    }
    if (Object.keys(texts).length) {
      void this.panel.webview.postMessage({ type: 'unsent', root, texts });
      this.answerSave('summary', texts.summary?.saving, root);
      this.answerSave('description', texts.description?.saving, root);
      this.answerSave('comment', texts.comment?.sent?.n, root);
    }
  }

  /** The page says what the text of a field is now, or, with none, that it was sent, saved or cleared. */
  private keepUnsent(msg: any): void {
    const { unsent } = this.shared;
    const field = UNSENT_FIELDS.find((f) => f === msg.field);
    if (!unsent || !field) {
      return;
    }
    const text = typeof msg.root === 'string' && msg.root ? parseUnsent(field, msg.draft) : undefined;
    const had = this.unsent.get(field);
    if (had && (!text || had.root !== msg.root)) {
      unsent.remove(had.root, this.key, field, had.text);
    }
    if (text) {
      this.unsent.set(field, { root: msg.root, text: text.text });
      unsent.write(msg.root, this.key, field, text);
      const save = this.sentSave(field, text.saving, msg.root);
      if (save?.result?.outcome === 'saved' && typeof save.text === 'string') {
        // The page has not had the answer yet, and would put back what the vault has taken.
        unsent.taken(msg.root, this.key, field, save.text, save.n);
      }
      return;
    }
    this.unsent.delete(field);
    // The page was full of another vault's text when this vault's was given.
    if (had && had.root !== this.unsentRoot) {
      this.giveUnsent();
    }
  }

  // --------------------------------------------------------------- history (SA-520)

  /** The page opened its History section, or asks for more of it, or for another try. */
  private openHistory(limit: unknown): void {
    this.historyShown = historyLimit(limit);
    void this.readHistory();
  }

  private closeHistory(): void {
    this.historyShown = undefined;
    this.dropHistory();
  }

  /** Forgets the read under way and the one waiting to be made again. */
  private dropHistory(): void {
    this.historyReads++;
    this.historyItem = undefined;
    clearTimeout(this.historyRetry);
  }

  /** After each post: an open section is read again if the item changed, and an answer from a closed vault is dropped. */
  private refreshHistory(open: boolean): void {
    if (!open) {
      this.dropHistory();
    } else if (this.historyShown !== undefined && JSON.stringify(this.deps.host.item(this.key)) !== this.historyItem) {
      void this.readHistory();
    }
  }

  /** `told` is the answer the page has, when this read is made again after it. */
  private async readHistory(attempt = 0, told?: ItemHistory): Promise<void> {
    clearTimeout(this.historyRetry);
    const n = ++this.historyReads;
    const host = this.deps.host;
    const limit = this.historyShown;
    const item = limit !== undefined && host.state.kind === 'open' ? host.item(this.key) : undefined;
    if (limit === undefined || !item) {
      return;
    }
    this.historyItem = JSON.stringify(item);
    let history: ItemHistory | undefined;
    try {
      history = await host.history(this.key, limit);
    } catch (err) {
      history = { kind: 'failed', message: `This item's history could not be read: ${message(err)}` };
    }
    if (n !== this.historyReads || !history) {
      return;
    }
    if (history.kind === 'failed') {
      this.deps.log(`Agent vault item ${this.key}: ${history.message}`);
    }
    if (!sameModel(history, told)) {
      void this.panel.webview.postMessage({ type: 'history', history, limit });
    }
    if (attempt < HISTORY_RETRY_MS.length && historyBehind(item, history)) {
      this.historyRetry = setTimeout(() => void this.readHistory(attempt + 1, history), HISTORY_RETRY_MS[attempt]);
    }
  }

  private async onMessage(msg: any): Promise<void> {
    const pick = typeof msg?.type === 'string' && Object.prototype.hasOwnProperty.call(PICKERS, msg.type) ? PICKERS[msg.type] : undefined;
    if (pick) {
      await this.edit(pick, (edit) => edit.pick(pick));
      return;
    }
    switch (msg?.type) {
      case 'saveSummary':
      case 'saveDescription':
        await this.save(msg.type === 'saveSummary' ? 'summary' : 'description', msg.text, msg, (edit) => this.saveText(edit, msg));
        break;
      case 'addComment':
        await this.save('comment', msg.body, msg, (edit) => this.saveComment(edit, msg));
        break;
      case 'unsent':
        this.keepUnsent(msg);
        break;
      case 'preview':
        this.preview(msg);
        break;
      case 'descriptionEditor':
        // The page says which editor the user went over to; the other panels are told too.
        if (msg.editor === 'formatted' || msg.editor === 'markdown') {
          await this.deps.memento?.update(DESCRIPTION_EDITOR_KEY, msg.editor);
          this.refreshAll();
        }
        break;
      case 'openHistory':
        this.openHistory(msg.limit);
        break;
      case 'closeHistory':
        this.closeHistory();
        break;
      case 'ready':
        this.pageReady = true;
        this.closeHistory();
        this.last = undefined;
        this.unsentRoot = undefined;
        await this.post();
        for (const w of Array.isArray(msg.waits) ? msg.waits : []) {
          const field = UNSENT_FIELDS.find((f) => f === w?.op);
          if (field) {
            this.answerSave(field, w.n, w.root);
          }
        }
        break;
      case 'openItem':
        if (typeof msg.key === 'string') {
          await this.openOther(msg.key);
        }
        break;
      case 'openLink':
        await this.openLink(msg.i);
        break;
      case 'openAttachment':
        await this.openAttachment(msg.i);
        break;
      case 'openSession': {
        // By its place in the Sessions section the panel drew, never a session key from the page.
        const row = typeof msg.i === 'number' ? this.model?.sessions[msg.i] : undefined;
        if (row) {
          e2eRecord({ event: 'vault-open-session', key: this.key, session: row.sessionKey, run: row.run ?? null });
          this.deps.sessions?.open(row);
        }
        break;
      }
      case 'openHref':
        if (typeof msg.href === 'string') {
          await openTarget(this.deps, this.key, 'external', msg.href);
        }
        break;
      case 'copy':
        if (typeof msg.text === 'string') {
          await vscode.env.clipboard.writeText(msg.text);
        }
        break;
      case 'startWorker':
        // The panel's own item, never a key from the page; the command reads it fresh and refuses it unless ready (SA-438).
        // The vault it was drawn from is the page's to say: the host may have another one open by now (SA-556).
        if (typeof msg.root === 'string') {
          void vscode.commands.executeCommand(START_WORKER_COMMAND, this.key, msg.root);
        }
        break;
      case 'openSetting':
        void vscode.commands.executeCommand('workbench.action.openSettings', VAULT_FOLDER_SETTING_ID);
        break;
      case 'openCommentSetting':
        void vscode.commands.executeCommand('workbench.action.openSettings', COMMENT_AUTHOR_SETTING_ID);
        break;
      case 'retry':
        this.deps.host.folderChanged();
        break;
    }
  }

  // ------------------------------------------------------------------ edits (SA-436)

  /**
   * Runs one edit of the panel's item, and tells the page how it ended. `sent` is a save of the page's text, started in
   * the vault at `from`. Text the vault has taken is unsent no more, whether or not there is still a page to say so.
   *
   * The item as it was written goes to the page before the answer: an editor open or opened then would otherwise take the
   * user's own save for a change made by someone else, until the vault's next snapshot (SA-639).
   */
  private async edit(op: EditOp, run: (edit: ItemEdit) => Promise<Outcome>, sent?: SentSave, from?: unknown): Promise<Outcome> {
    const began = (edit: ItemEdit) => {
      if (sent) {
        sent.root = edit.root;
      }
      return run(edit);
    };
    const result = await this.editor.edit(this.key, op, began, { focus: () => this.takeKeyboard(), pickers: this.deps.pickers });
    if (sent) {
      sent.result = result;
    }
    if (result.outcome === 'saved') {
      const field = UNSENT_FIELDS.find((f) => f === op);
      if (field && typeof from === 'string' && typeof sent?.text === 'string') {
        this.shared.unsent?.taken(from, this.key, field, sent.text, sent.n);
      }
      await this.post();
    }
    this.postEdit(op, result, sent);
    return result;
  }

  /** Saves `text`, which the page sent with `msg` and may no longer be there to hear about. */
  private async save(field: UnsentField, text: unknown, msg: any, run: (edit: ItemEdit) => Promise<Outcome>): Promise<void> {
    const sent: SentSave = { n: msg.n, text };
    this.shared.saves.set(saveId(field, msg.root, this.key), sent);
    // Before the vault has it: a window closed during the save must still know that it was sent.
    this.shared.unsent?.flush();
    const result = await this.edit(field, run, sent, msg.root);
    // Closed meanwhile, and maybe opened again: that tab's page waits for the answer.
    const now = this.disposed ? this.shared.panel(this.key) : undefined;
    if (now) {
      if (result.outcome === 'saved') {
        await now.post();
      }
      now.postEdit(field, result, sent);
    }
  }

  /** The save `n` of a text started in the vault at `root`, if this window made it and no later one took its place. */
  private sentSave(field: UnsentField, n: unknown, root: unknown): SentSave | undefined {
    const last = typeof n === 'number' ? this.shared.saves.get(saveId(field, root, this.key)) : undefined;
    return last?.n === n ? last : undefined;
  }

  /**
   * Answers a page shown again that still waits for its save `n` of a text started in the vault at `root` (SA-787,
   * SA-827). One still running is answered when it ends. One not known here never came, or was sent before the window was
   * reloaded.
   */
  private answerSave(field: UnsentField, n: unknown, root: unknown): void {
    if (typeof n !== 'number') {
      return;
    }
    const sent = this.sentSave(field, n, root);
    if (!sent) {
      const error = field === 'comment' ? 'This comment may not have been added. Look for it above before you send it again.' : `This ${field} may not have been saved. Save it again to be sure.`;
      this.postEdit(field, { outcome: 'failed', error }, { n, text: undefined });
    } else if (sent.result) {
      this.postEdit(field, sent.result, sent);
    }
  }

  /**
   * After a choice or a question, if the panel is still the tab in front: see `EditFrom.focus`. By a command and not
   * `reveal()`, which can't be waited for and could take the keyboard from the question that follows.
   */
  private async takeKeyboard(): Promise<void> {
    // A closed panel throws when it is asked whether it is active, which would fail the edit.
    if (this.disposed || !this.panel.active) {
      return;
    }
    try {
      await focusEditor();
    } catch (err) {
      this.deps.log(`Agent vault item ${this.key}: could not take the keyboard. ${message(err)}`);
    }
  }

  /**
   * A save's number goes back, with the vault it was for and, for a summary or description that was saved, the text it
   * took: the page's draft can be a longer one by then, or another.
   */
  private postEdit(op: EditOp, result: Outcome, sent?: SentSave): void {
    if (!this.disposed) {
      const save = typeof sent?.n === 'number' ? { n: sent.n, root: sent.root, ...(op !== 'comment' && result.outcome === 'saved' && { text: sent.text }) } : {};
      void this.panel.webview.postMessage({ type: 'editResult', op, ...save, outcome: result.outcome, ...(result.outcome === 'failed' ? { error: result.error } : {}) });
    }
  }

  /**
   * Asks before text started in another vault is written to this one's item (SA-482). Returns the item, read again if
   * there was something to ask, or undefined when the user did not agree. A message that names no vault is asked about too.
   */
  private async confirmVault(edit: ItemEdit, what: 'summary' | 'description' | 'comment', msg: any, item: Item): Promise<Item | undefined> {
    if (msg?.root === edit.root) {
      return item;
    }
    const from = typeof msg?.root === 'string' && msg.root ? `another vault, ${msg.root}` : 'another vault';
    const here = `The vault open now is ${edit.root}, where ${this.key} is "${item.summary}".`;
    return what === 'comment'
      ? edit.confirm(`This comment was started for ${this.key} in ${from}.`, 'Add Here', 'Keep Text', `${here} Add Here adds the comment to that item, and it can't be removed afterwards. Keep Text leaves your text in the panel.`)
      : edit.confirm(`This ${what} was started for ${this.key} in ${from}.`, 'Overwrite', 'Keep Draft', `${here} Overwrite replaces that item's ${what} with yours. Keep Draft leaves your draft open.`);
  }

  /**
   * A summary or description from the page. If the field changed on disk since the editor opened, or the draft was
   * started in another vault, nothing is written without the user's Overwrite; Keep Draft and Cancel leave the draft in
   * the page. A field that changed again while a question was open is asked about again (SA-591). A text nobody changed is
   * not written, nor asked about: over a newer one, that would put the old one back.
   */
  private async saveText(edit: ItemEdit, msg: unknown): Promise<Outcome> {
    const save = parseTextSave(msg);
    if (!save.ok) {
      return { outcome: 'failed', error: save.reason };
    }
    const { field, text, base } = save.value;
    const textOf = (item: Item) => (field === 'summary' ? item.summary : item.description) ?? '';
    const { item } = await edit.current();
    let onDisk = textOf(item);
    if (unchangedSince(text, onDisk)) {
      return SAVED;
    }
    // The text on disk that the user started from, or was last asked about.
    let known = base;
    let again = '';
    if ((msg as { root?: unknown }).root !== edit.root) {
      // One question, not two: the text it started from is another vault's, so comparing it says nothing here.
      const agreed = await this.confirmVault(edit, field, msg, item);
      if (!agreed) {
        return CANCELLED;
      }
      known = onDisk;
      again = ' again';
      onDisk = textOf(agreed);
    } else if (unchangedSince(text, base)) {
      return SAVED;
    }
    while (!unchangedSince(known, onDisk) && !unchangedSince(text, onDisk)) {
      known = onDisk;
      const agreed = await edit.confirm(`${this.key}'s ${field} changed on disk${again} while you were ${again ? 'being asked about it' : 'editing it'}.`, 'Overwrite', 'Keep Draft', 'Overwrite replaces it with yours. Keep Draft leaves your draft open, with the new text in the panel.');
      if (!agreed) {
        return CANCELLED;
      }
      again = ' again';
      onDisk = textOf(agreed);
    }
    if (unchangedSince(text, onDisk)) {
      return SAVED;
    }
    await edit.write(() => this.deps.host.updateItem(this.key, field === 'summary' ? { summary: text } : { description: text }));
    return SAVED;
  }

  /**
   * A comment from the page's composer (SA-454), signed with the comment author setting as it is now, not as the page
   * last showed it. Comments only append, so there is nothing on disk to compare against; the item is re-read so a
   * comment on an item that is gone says so.
   */
  private async saveComment(edit: ItemEdit, msg: any): Promise<Outcome> {
    const body = checkCommentBody(msg?.body);
    if (!body.ok) {
      return { outcome: 'failed', error: body.reason };
    }
    const as = commentAsNow();
    if ('problem' in as) {
      return { outcome: 'failed', error: `${as.problem} Set Agent Vault: Comment Author to sign comments.` };
    }
    const { item } = await edit.current();
    if (!(await this.confirmVault(edit, 'comment', msg, item))) {
      return CANCELLED;
    }
    await edit.write(() => this.deps.host.addComment(this.key, body.value, as.author));
    return SAVED;
  }

  /** The description editor's preview, drawn by the same renderer as the saved description. */
  private preview(msg: any): void {
    if (typeof msg?.text !== 'string' || msg.text.length > DESCRIPTION_MAX || typeof msg.n !== 'number' || this.disposed) {
      return;
    }
    void this.panel.webview.postMessage({ type: 'preview', n: msg.n, html: msg.text.trim() ? renderVaultMarkdown(msg.text, 'assistant') : '' });
  }

  private async openOther(key: string): Promise<void> {
    try {
      if (this.deps.host.item(key)) {
        this.openItem(key);
        return;
      }
      void vscode.window.showWarningMessage(`The agent vault has no item ${key}.`);
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not open ${key}: ${message(err)}`);
    }
  }

  private async openLink(i: unknown): Promise<void> {
    const link = typeof i === 'number' ? this.model?.links[i] : undefined;
    if (!link) {
      return;
    }
    switch (link.type) {
      case 'url':
        return openTarget(this.deps, this.key, 'external', link.target);
      case 'file':
        return openTarget(this.deps, this.key, 'file', link.target);
      case 'folder':
        return openTarget(this.deps, this.key, 'folder', link.target);
      case 'item':
        return this.openOther(link.target);
      default:
        // A note is text, and an Outlook id's scheme is not one the vault opens: the page offers Copy instead.
        return;
    }
  }

  private async openAttachment(i: unknown): Promise<void> {
    const att = typeof i === 'number' ? this.model?.attachments[i] : undefined;
    if (!att) {
      return;
    }
    let file: string;
    try {
      file = this.deps.host.resolveAttachment(att.path);
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not open ${att.name}: ${message(err)}`);
      return;
    }
    await openTarget(this.deps, this.key, 'file', file);
  }

  private html(webview: vscode.Webview, codicons: vscode.Uri, media: vscode.Uri, bundled: vscode.Uri): string {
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
<link rel="stylesheet" href="${uri(media, 'vaultItem.css')}">
<link rel="stylesheet" href="${uri(media, 'tooltip.css')}">
</head>
<body class="${reduceMotionClass()}"${hoverDelayAttr()}>
<div id="app" data-key="${this.key.replace(/[^A-Z0-9-]/gi, '')}" data-description-editor="${uri(bundled, 'descriptionEditor.js')}"></div>
<script nonce="${nonce}" src="${uri(media, 'tooltip.js')}"></script>
<script nonce="${nonce}" src="${uri(media, 'vaultItem.js')}"></script>
</body>
</html>`;
  }
}

/** Opens a URL, a file or a folder that item `key` names, if the rules allow it; otherwise says why. */
async function openTarget(deps: VaultItemPanelsDeps, key: string, kind: OpenKind, target: string): Promise<void> {
  let rules;
  try {
    rules = deps.host.rules();
  } catch (err) {
    void vscode.window.showWarningMessage(`Could not open ${target}: ${message(err)}`);
    return;
  }
  const verdict = decideOpen(target, kind, rules);
  e2eRecord({ event: 'vault-open', kind, target, ok: verdict.ok });
  if (!verdict.ok) {
    deps.log(`Agent vault item ${key}: did not open ${target}. ${verdict.reason}`);
    void vscode.window.showWarningMessage(verdict.reason);
    return;
  }
  try {
    if (kind === 'external') {
      const record = e2eEnv(OPEN_EXTERNAL_STAND_IN_ENV);
      if (record) {
        appendFileSync(record, JSON.stringify({ t: Date.now(), event: 'vault-open-external', url: target }) + '\n');
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(target, true));
      return;
    }
    const stat = statSync(target, { throwIfNoEntry: false });
    if (!stat) {
      void vscode.window.showWarningMessage(`${target} no longer exists.`);
      return;
    }
    if (kind === 'folder') {
      await deps.revealInOS(target);
    } else if (stat.isDirectory()) {
      void vscode.window.showWarningMessage(`${target} is a folder, not a file.`);
    } else {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(target));
    }
  } catch (err) {
    void vscode.window.showWarningMessage(`Could not open ${target}: ${message(err)}`);
  }
}
