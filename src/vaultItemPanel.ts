import { randomBytes } from 'crypto';
import { appendFileSync, statSync } from 'fs';
import * as vscode from 'vscode';
import { e2eEnv, e2eRecord } from './e2eEnv';
import { renderVaultMarkdown } from './markdown';
import { reduceMotionClass, reduceMotionSetting } from './motion';
import { hoverDelayAttr } from './tooltips';
import type { AgentVaultHost, Disposable } from './vaultHost';
import type { Item, Status } from '../vendor/vault/host.cjs';
import {
  checkAssignee,
  checkCommentBody,
  checkLabel,
  COMMENT_AUTHOR_DEFAULT,
  COMMENT_AUTHOR_SETTING,
  commentAuthor,
  coreErrorText,
  DESCRIPTION_MAX,
  isPriority,
  knownValues,
  labelDiff,
  legalMoves,
  parseTextSave,
  unchangedSince,
  withSlowNotice,
} from './vaultItemEdits';
import { buildItemModel, ItemPanelModel, panelTitle, parseItemKey, sameModel } from './vaultItemModel';
import { decideOpen, OpenKind } from './vaultOpen';
import type { ItemSessionView } from './vaultSessionLinks';
import { pageStateFor, VAULT_FOLDER_SETTING_ID, VaultPageState } from './vaultView';
import { START_WORKER_COMMAND } from './vaultWorker';

/**
 * End-to-end tests only (docs/dev/e2e.md): a file the item panel appends a `vault-open-external` line to instead of
 * opening a URL in the browser, which the test window cannot see or close. Ignored in production mode (e2eEnv).
 */
const OPEN_EXTERNAL_STAND_IN_ENV = 'SESSIONSAI_E2E_OPEN_EXTERNAL';

/** The codicon for each item type, as the Agent Vault view's rows use them. */
export const TYPE_ICONS: Record<string, string> = {
  epic: 'rocket',
  story: 'bookmark',
  task: 'tasklist',
  bug: 'bug',
  subtask: 'list-tree',
};

/** Each status's codicon and words, as the page draws them, for the status picker. */
const STATUS_ICONS: Record<string, string> = {
  todo: 'circle-large-outline',
  in_progress: 'play-circle',
  in_review: 'eye',
  blocked: 'debug-pause',
  done: 'pass',
  disregard: 'circle-slash',
};
const STATUS_WORDS: Record<string, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  blocked: 'Blocked',
  done: 'Done',
  disregard: 'Disregarded',
};
const PRIORITY_ICONS: Record<string, string> = { highest: 'arrow-up', high: 'chevron-up', medium: 'dash', low: 'chevron-down', lowest: 'arrow-down' };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const statusWord = (s: string) => STATUS_WORDS[s] ?? cap(s.replace(/_/g, ' '));

/** The edits the page can ask for (SA-436). Pickers run here, in the extension host; saves carry their text. */
export type EditOp = 'status' | 'priority' | 'assignee' | 'labels' | 'summary' | 'description' | 'comment';

/** The comment author setting's full id, which the composer's Open Setting button opens. */
export const COMMENT_AUTHOR_SETTING_ID = `claudeSessions.${COMMENT_AUTHOR_SETTING}`;

/** Who the composer signs comments as, from the setting, or why it cannot sign them (SA-454). */
export type CommentAs = { author: string } | { problem: string };

/** The comment author setting as it is now: the name, or why it is not one. */
export function commentAsNow(): CommentAs {
  const c = commentAuthor(vscode.workspace.getConfiguration('claudeSessions').get<unknown>(COMMENT_AUTHOR_SETTING, COMMENT_AUTHOR_DEFAULT));
  return c.ok ? { author: c.value } : { problem: c.reason };
}

/** How an edit ended: written (or nothing to write), given up by the user, or refused with a reason. */
type Outcome = { outcome: 'saved' } | { outcome: 'cancelled' } | { outcome: 'failed'; error: string };
const SAVED: Outcome = { outcome: 'saved' };
const CANCELLED: Outcome = { outcome: 'cancelled' };

/** The page's message that asks for each picker. */
const PICKERS: Record<string, EditOp> = {
  pickStatus: 'status',
  pickPriority: 'priority',
  pickAssignee: 'assignee',
  pickLabels: 'labels',
};

/** What the page is told: the item, the item gone from the vault, or the vault not open (and why). */
export type ItemPageState =
  | Exclude<VaultPageState, { kind: 'open' }>
  /** `root` is the open vault's folder: the page keeps it with each draft, and sends it back with the text (SA-482). */
  | { kind: 'open'; root: string; model: ItemPanelModel; commentAs: CommentAs }
  | { kind: 'gone'; key: string };

export interface VaultItemPanelsDeps {
  extensionUri: vscode.Uri;
  host: AgentVaultHost;
  log: (line: string) => void;
  /** Shows a folder (or a file) selected in the system's file manager; the extension's own, which e2e records. */
  revealInOS: (file: string) => Promise<void>;
  /** The sessions that worked on an item (SA-437); the panel has no Sessions section without it. */
  sessions?: ItemSessionsSource;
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

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The agent vault's item panels (SA-435): one editor panel per item, opened from a row of the Agent Vault view or
 * from the palette's Open Agent Vault Item…, and revealed when that item's panel is already open. Each holds the
 * vault (`AgentVaultHost.acquire()`) only while it is visible, or while an edit made in it is still running, and
 * redraws when its item, or anything it shows, changes on disk.
 *
 * Edits (SA-436): status, priority, assignee and labels through VS Code's pickers, run here; the summary and the
 * description through the page, which sends the text and the text it started from. Every write goes to the panel's own
 * item, never to a key a message names, after the checks in vaultItemEdits.ts and a fresh re-read of the item, and
 * through AgentVaultHost, so core reloads before it writes. A field another writer changed since the edit began is
 * not overwritten without asking.
 *
 * Comments (SA-454): the page's composer sends the body only; the panel signs it with the comment author setting,
 * never "me", and appends it through the same write path.
 *
 * Drafts (SA-482): typed text outlives a change of the vault folder, and the new vault can have an item with the same
 * key. So the page sends the vault each text was started in, and text from another one is written only after a question.
 */
export class VaultItemPanels {
  private readonly panels = new Map<string, ItemPanel>();

  constructor(private readonly deps: VaultItemPanelsDeps) {
    deps.host.onDidChangeState(() => this.refresh());
    deps.host.onChanged(() => this.refresh());
    // The Sessions section (SA-437): the branch index is built after the vault opens, and sessions come and go.
    deps.host.onDidChangeLinks?.(() => this.refresh());
    deps.sessions?.onDidChange(() => this.refresh());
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
    const panel = new ItemPanel(key, this.deps, (k) => this.open(k), () => this.panels.delete(key));
    this.panels.set(key, panel);
  }

  /**
   * The command: a key from a row (or another caller), or, with none, one typed into an input box. The key is
   * checked against the vault first, so a key that names nothing opens no panel and says so.
   */
  async openCommand(arg: unknown): Promise<void> {
    let key: string | undefined;
    if (typeof arg === 'string' && arg) {
      key = parseItemKey(arg) ?? arg;
    } else {
      const typed = await vscode.window.showInputBox({
        title: 'Open Agent Vault Item',
        prompt: 'The key of an item in the agent vault',
        placeHolder: 'SA-123',
        validateInput: (v) => (!v.trim() || parseItemKey(v) ? undefined : 'A key is a project key, a dash and a number, such as SA-123.'),
      });
      key = typed === undefined ? undefined : parseItemKey(typed);
    }
    if (!key) {
      return;
    }
    if (this.panels.has(key)) {
      this.open(key);
      return;
    }
    // The view may be collapsed, so nothing holds the vault: hold it just long enough to check the key.
    const hold = this.deps.host.acquire();
    try {
      const state = await this.deps.host.whenSettled();
      if (state.kind !== 'open') {
        const page = pageStateFor(state);
        const why = page.kind === 'failed' ? page.message : page.kind === 'none' || page.kind === 'refused' ? page.reason : 'it is still opening.';
        void vscode.window.showWarningMessage(`Could not open ${key}: the agent vault is not open. ${why}`);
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

  constructor(
    private readonly key: string,
    private readonly deps: VaultItemPanelsDeps,
    private readonly openItem: (key: string) => void,
    onDispose: () => void,
  ) {
    const codicons = vscode.Uri.joinPath(deps.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
    const media = vscode.Uri.joinPath(deps.extensionUri, 'media');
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
      localResourceRoots: [codicons, media],
    });
    this.panel.iconPath = new vscode.ThemeIcon(TYPE_ICONS[type ?? ''] ?? 'note');
    this.panel.webview.html = this.html(this.panel.webview, codicons, media);
    this.panel.webview.onDidReceiveMessage((msg) => void this.onMessage(msg));
    this.panel.onDidChangeViewState(() => {
      // Hidden, the page is gone (no retainContextWhenHidden) and comes back with a new `ready`.
      if (!this.panel.visible) {
        this.pageReady = false;
      }
      this.syncHold();
    });
    this.panel.onDidDispose(() => {
      this.disposed = true;
      this.pageReady = false;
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
          state = { kind: 'open', root: host.state.root, model, commentAs: commentAsNow() };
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
    if (n !== this.posts || sameModel(state, this.last)) {
      return;
    }
    this.last = state;
    if (state.kind === 'open') {
      this.model = state.model;
    }
    void this.panel.webview.postMessage({ type: 'state', state });
  }

  private async onMessage(msg: any): Promise<void> {
    const pick = typeof msg?.type === 'string' && Object.prototype.hasOwnProperty.call(PICKERS, msg.type) ? PICKERS[msg.type] : undefined;
    if (pick) {
      await this.edit(pick, () => this.runPicker(pick));
      return;
    }
    switch (msg?.type) {
      case 'saveSummary':
      case 'saveDescription':
        await this.edit(msg.type === 'saveSummary' ? 'summary' : 'description', () => this.saveText(msg));
        break;
      case 'addComment':
        await this.edit('comment', () => this.saveComment(msg));
        break;
      case 'preview':
        this.preview(msg);
        break;
      case 'ready':
        this.pageReady = true;
        this.last = undefined;
        await this.post();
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
          await this.openTarget('external', msg.href);
        }
        break;
      case 'copy':
        if (typeof msg.text === 'string') {
          await vscode.env.clipboard.writeText(msg.text);
        }
        break;
      case 'startWorker':
        // The panel's own item, never a key from the page; the command reads it fresh and refuses it unless ready (SA-438).
        void vscode.commands.executeCommand(START_WORKER_COMMAND, this.key);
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

  /** True while an edit from this panel is being chosen or written: one at a time. */
  private editing = false;
  /** The folder of the vault the running edit began in, the only one it may write to. */
  private editRoot: string | undefined;

  /**
   * Runs one edit, tells the page how it ended, and says why when core refused it. The edit has its own hold on the
   * vault: it re-reads the item before it writes, and hiding or closing the panel in between would otherwise close the
   * vault under it and lose the save. The edit belongs to the vault open when it began: see `checkVault()`.
   */
  private async edit(op: EditOp, run: () => Promise<Outcome>): Promise<void> {
    if (this.editing) {
      this.postEdit(op, { outcome: 'failed', error: 'Another change to this item is still being made.' });
      return;
    }
    this.editing = true;
    let result: Outcome;
    let hold: Disposable | undefined;
    try {
      const began = this.deps.host.state;
      if (began.kind !== 'open') {
        throw new Error('The agent vault was not open when this edit began. Nothing was changed.');
      }
      this.editRoot = began.root;
      hold = this.deps.host.acquire();
      result = await run();
    } catch (err) {
      result = { outcome: 'failed', error: coreErrorText(err) };
    } finally {
      hold?.dispose();
      this.editRoot = undefined;
      this.editing = false;
    }
    if (result.outcome === 'failed') {
      this.deps.log(`Agent vault item ${this.key}: ${op} not changed. ${result.error}`);
      void vscode.window.showWarningMessage(
        op === 'comment' ? `Could not add the comment to ${this.key}: ${result.error}` : `Could not change the ${op} of ${this.key}: ${result.error}`,
      );
    }
    e2eRecord({ event: 'vault-edit', key: this.key, op, outcome: result.outcome });
    this.postEdit(op, result);
  }

  private postEdit(op: EditOp, result: Outcome): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage({ type: 'editResult', op, ...result });
    }
  }

  /**
   * Refuses the running edit when the vault folder changed since it began, while a picker or question was open, say:
   * the new vault can have an item with the same key, which the user never meant to change.
   */
  private checkVault(): void {
    const s = this.deps.host.state;
    if ('root' in s && s.root !== this.editRoot) {
      throw new Error('The agent vault folder changed while this edit was open. Nothing was changed.');
    }
  }

  /**
   * One write to the vault the edit began in: nothing is awaited between that check and the write. Core holds it
   * behind the vault's write lock while another process writes (up to 30 s, then a refusal naming the lock), so a write
   * still running after a second shows a progress notification until it ends.
   */
  private write<T>(run: () => Promise<T>): Promise<T> {
    const checked = () => {
      this.checkVault();
      return run();
    };
    return withSlowNotice(checked, (done) => {
      void vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Still saving ${this.key} to the agent vault: another process may be writing to it…` },
        () => done,
      );
    });
  }

  /** The item and the vault as they are on disk now; throws when the item is gone, or the vault is another one. */
  private async current(): Promise<{ item: Item; items: Item[] }> {
    this.checkVault();
    const { item, items } = await this.deps.host.fresh(this.key).catch((err) => {
      // A vault let go of during the read fails it: say the folder changed when that is why.
      this.checkVault();
      throw err;
    });
    this.checkVault();
    if (!item) {
      throw new Error(`${this.key} is no longer in the vault.`);
    }
    return { item, items };
  }

  private runPicker(op: EditOp): Promise<Outcome> {
    switch (op) {
      case 'status':
        return this.pickStatus();
      case 'priority':
        return this.pickPriority();
      case 'assignee':
        return this.pickAssignee();
      default:
        return this.pickLabels();
    }
  }

  /**
   * The moves the workflow allows from the item's status, and only those. If another writer moved the item while the
   * picker was open, nothing is written: the picker opens again from the new status.
   */
  private async pickStatus(): Promise<Outcome> {
    let { item } = await this.current();
    for (;;) {
      const moves = legalMoves(this.deps.host.rules().TRANSITIONS, item.status);
      if (!moves.length) {
        return { outcome: 'failed', error: `The vault's workflow has no move from ${statusWord(item.status)}.` };
      }
      const picked = await vscode.window.showQuickPick(
        moves.map((s) => ({ label: `$(${STATUS_ICONS[s] ?? 'circle-outline'}) ${statusWord(s)}`, status: s as Status })),
        { title: `Move ${this.key} from ${statusWord(item.status)}`, placeHolder: 'The moves the vault\'s workflow allows from here' },
      );
      if (!picked) {
        return CANCELLED;
      }
      const now = (await this.current()).item;
      if (now.status !== item.status) {
        void vscode.window.showInformationMessage(`${this.key} moved to ${statusWord(now.status)} while the picker was open. Nothing was changed: pick again.`);
        item = now;
        continue;
      }
      await this.write(() => this.deps.host.transition(this.key, picked.status));
      return SAVED;
    }
  }

  private async pickPriority(): Promise<Outcome> {
    const { item } = await this.current();
    const priorities = this.deps.host.rules().PRIORITIES;
    const picked = await vscode.window.showQuickPick(
      priorities.map((p) => ({
        label: `$(${PRIORITY_ICONS[p] ?? 'dash'}) ${cap(p)}`,
        description: p === item.priority ? 'current' : undefined,
        priority: p,
      })),
      { title: `Priority of ${this.key}`, placeHolder: `Now ${cap(item.priority)}` },
    );
    if (!picked || picked.priority === item.priority || !isPriority(priorities, picked.priority)) {
      return CANCELLED;
    }
    const now = (await this.current()).item;
    if (now.priority !== item.priority && !(await this.confirm(`${this.key}'s priority changed to ${cap(now.priority)} while you were choosing. Set it to ${cap(picked.priority)} anyway?`, 'Set Anyway'))) {
      return CANCELLED;
    }
    await this.write(() => this.deps.host.updateItem(this.key, { priority: picked.priority }));
    return SAVED;
  }

  /** Unassigned, a name already in the vault, or one typed. Replacing an assignee asks first. */
  private async pickAssignee(): Promise<Outcome> {
    const { item, items } = await this.current();
    const base = item.assignee || null;
    const OTHER = 'other';
    const rows: Array<vscode.QuickPickItem & { value: string | null | typeof OTHER }> = [];
    if (base) {
      rows.push({ label: '$(circle-slash) Unassigned', value: null });
    }
    for (const name of knownValues(items).assignees) {
      rows.push({ label: `$(account) ${name}`, description: name === base ? 'current' : undefined, value: name });
    }
    rows.push({ label: '$(edit) Someone else…', value: OTHER });
    const picked = await vscode.window.showQuickPick(rows, { title: `Assignee of ${this.key}`, placeHolder: base ? `Now ${base}` : 'Unassigned now' });
    if (!picked) {
      return CANCELLED;
    }
    let next: string | null;
    if (picked.value === OTHER) {
      const typed = await vscode.window.showInputBox({
        title: `Assignee of ${this.key}`,
        prompt: 'A name, such as an agent\'s name or yours',
        value: base ?? '',
        validateInput: (v) => {
          const c = checkAssignee(v);
          return c.ok ? undefined : c.reason;
        },
      });
      if (typed === undefined) {
        return CANCELLED;
      }
      const c = checkAssignee(typed);
      if (!c.ok) {
        return { outcome: 'failed', error: c.reason };
      }
      next = c.value;
    } else {
      const c = checkAssignee(picked.value);
      if (!c.ok) {
        return { outcome: 'failed', error: c.reason };
      }
      next = c.value;
    }
    if (next === base) {
      return CANCELLED;
    }
    if (base && !(await this.confirm(`${base} holds ${this.key}. ${next ? `Reassign it to ${next}` : 'Unassign it'}?`, next ? 'Reassign' : 'Unassign'))) {
      return CANCELLED;
    }
    const now = (await this.current()).item;
    const nowAssignee = now.assignee || null;
    if (nowAssignee !== base && !(await this.confirm(`${this.key}'s assignee changed to ${nowAssignee ?? 'nobody'} while you were choosing. ${next ? `Assign it to ${next}` : 'Unassign it'} anyway?`, 'Change Anyway'))) {
      return CANCELLED;
    }
    await this.write(() => this.deps.host.updateItem(this.key, { assignee: next }));
    return SAVED;
  }

  /**
   * The vault's labels, the item's own ticked, and a new one typed. Written as labels to add and to remove, which core
   * applies to the item as it is on disk, so a label another writer added meanwhile is kept.
   */
  private async pickLabels(): Promise<Outcome> {
    const { item, items } = await this.current();
    const current = item.labels ?? [];
    const all = [...new Set([...current, ...knownValues(items).labels])].sort((a, b) => a.localeCompare(b));
    const NEW = '\u0000new';
    const rows: Array<vscode.QuickPickItem & { value: string }> = all.map((l) => ({
      label: l,
      picked: current.includes(l),
      description: l === 'umbrella' ? 'never ready: gathers other work' : undefined,
      value: l,
    }));
    rows.push({ label: '$(add) New label…', value: NEW, alwaysShow: true });
    const picked = await vscode.window.showQuickPick(rows, {
      title: `Labels of ${this.key}`,
      placeHolder: 'Tick the labels it should have',
      canPickMany: true,
    });
    if (!picked) {
      return CANCELLED;
    }
    const chosen = picked.filter((r) => r.value !== NEW).map((r) => r.value);
    if (picked.some((r) => r.value === NEW)) {
      const typed = await vscode.window.showInputBox({
        title: `New label for ${this.key}`,
        prompt: 'One label, up to 60 characters, with no comma',
        validateInput: (v) => {
          const c = checkLabel(v);
          return c.ok ? undefined : c.reason;
        },
      });
      if (typed === undefined) {
        return CANCELLED;
      }
      const c = checkLabel(typed);
      if (!c.ok) {
        return { outcome: 'failed', error: c.reason };
      }
      chosen.push(c.value);
    }
    for (const l of chosen) {
      const c = checkLabel(l);
      if (!c.ok) {
        return { outcome: 'failed', error: `${l}: ${c.reason}` };
      }
    }
    const { add, remove } = labelDiff(current, chosen);
    if (!add.length && !remove.length) {
      return CANCELLED;
    }
    await this.write(() => this.deps.host.updateItem(this.key, { ...(add.length ? { addLabels: add } : {}), ...(remove.length ? { removeLabels: remove } : {}) }));
    return SAVED;
  }

  /**
   * Asks before text started in another vault is written to this one's item (SA-482); true when there is nothing to ask
   * or the user agreed. A message that names no vault is asked about too.
   */
  private async confirmVault(what: 'summary' | 'description' | 'comment', msg: any, item: Item): Promise<boolean> {
    if (msg?.root === this.editRoot) {
      return true;
    }
    const from = typeof msg?.root === 'string' && msg.root ? `another vault, ${msg.root}` : 'another vault';
    const here = `The vault open now is ${this.editRoot}, where ${this.key} is "${item.summary}".`;
    return what === 'comment'
      ? this.confirm(`This comment was started for ${this.key} in ${from}.`, 'Add Here', `${here} Add Here adds the comment to that item, and it can't be removed afterwards. Cancel keeps your text in the panel.`)
      : this.confirm(`This ${what} was started for ${this.key} in ${from}.`, 'Overwrite', `${here} Overwrite replaces that item's ${what} with yours. Cancel keeps your draft open.`);
  }

  /**
   * A summary or description from the page. If the field changed on disk since the editor opened, or the draft was
   * started in another vault, nothing is written without the user's Overwrite; Cancel keeps the draft in the page.
   */
  private async saveText(msg: unknown): Promise<Outcome> {
    const save = parseTextSave(msg);
    if (!save.ok) {
      return { outcome: 'failed', error: save.reason };
    }
    const { field, text, base } = save.value;
    const { item } = await this.current();
    const onDisk = field === 'summary' ? item.summary : item.description;
    if (unchangedSince(text, onDisk)) {
      return SAVED;
    }
    if ((msg as { root?: unknown }).root !== this.editRoot) {
      // One question, not two: the text it started from is another vault's, so comparing it says nothing here.
      if (!(await this.confirmVault(field, msg, item))) {
        return CANCELLED;
      }
    } else if (!unchangedSince(base, onDisk) && !(await this.confirm(`${this.key}'s ${field} changed on disk while you were editing it.`, 'Overwrite', 'Overwrite replaces it with yours. Cancel keeps your draft open, with the new text in the panel.'))) {
      return CANCELLED;
    }
    await this.write(() => this.deps.host.updateItem(this.key, field === 'summary' ? { summary: text } : { description: text }));
    return SAVED;
  }

  /**
   * A comment from the page's composer (SA-454), signed with the comment author setting as it is now, not as the page
   * last showed it. Comments only append, so there is nothing on disk to compare against; the item is re-read so a
   * comment on an item that is gone says so.
   */
  private async saveComment(msg: any): Promise<Outcome> {
    const body = checkCommentBody(msg?.body);
    if (!body.ok) {
      return { outcome: 'failed', error: body.reason };
    }
    const as = commentAsNow();
    if ('problem' in as) {
      return { outcome: 'failed', error: `${as.problem} Set Agent Vault: Comment Author to sign comments.` };
    }
    const { item } = await this.current();
    if (!(await this.confirmVault('comment', msg, item))) {
      return CANCELLED;
    }
    await this.write(() => this.deps.host.addComment(this.key, body.value, as.author));
    return SAVED;
  }

  /** The description editor's preview, drawn by the same renderer as the saved description. */
  private preview(msg: any): void {
    if (typeof msg?.text !== 'string' || msg.text.length > DESCRIPTION_MAX || typeof msg.n !== 'number' || this.disposed) {
      return;
    }
    void this.panel.webview.postMessage({ type: 'preview', n: msg.n, html: msg.text.trim() ? renderVaultMarkdown(msg.text, 'assistant') : '' });
  }

  /** A modal question with one action besides Cancel; true when the action was chosen. */
  private async confirm(message: string, action: string, detail?: string): Promise<boolean> {
    const answer = await vscode.window.showWarningMessage(message, { modal: true, ...(detail ? { detail } : {}) }, action);
    return answer === action;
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
        return this.openTarget('external', link.target);
      case 'file':
        return this.openTarget('file', link.target);
      case 'folder':
        return this.openTarget('folder', link.target);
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
    await this.openTarget('file', file);
  }

  /** Opens a URL, a file or a folder, if the rules allow it; otherwise says why. */
  private async openTarget(kind: OpenKind, target: string): Promise<void> {
    let rules;
    try {
      rules = this.deps.host.rules();
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not open ${target}: ${message(err)}`);
      return;
    }
    const verdict = decideOpen(target, kind, rules);
    e2eRecord({ event: 'vault-open', kind, target, ok: verdict.ok });
    if (!verdict.ok) {
      this.deps.log(`Agent vault item ${this.key}: did not open ${target}. ${verdict.reason}`);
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
        await this.deps.revealInOS(target);
      } else if (stat.isDirectory()) {
        void vscode.window.showWarningMessage(`${target} is a folder, not a file.`);
      } else {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(target));
      }
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not open ${target}: ${message(err)}`);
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
<link rel="stylesheet" href="${uri(media, 'vaultItem.css')}">
<link rel="stylesheet" href="${uri(media, 'tooltip.css')}">
</head>
<body class="${reduceMotionClass()}"${hoverDelayAttr()}>
<div id="app" data-key="${this.key.replace(/[^A-Z0-9-]/gi, '')}"></div>
<script nonce="${nonce}" src="${uri(media, 'tooltip.js')}"></script>
<script nonce="${nonce}" src="${uri(media, 'vaultItem.js')}"></script>
</body>
</html>`;
  }
}
