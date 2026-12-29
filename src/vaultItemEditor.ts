import * as vscode from 'vscode';
import { e2eRecord } from './e2eEnv';
import { normalizePath } from './format';
import { KEYBOARD_SETTLES_MS } from './rowPickers';
import type { AgentVaultHost, Disposable } from './vaultHost';
import { realFolder } from './vaultServer';
import { recordedVault } from './workerWorktrees';
import type { Item, Status } from '../vendor/vault/host.cjs';
import { checkAssignee, checkLabel, coreErrorText, isPriority, KnownValues, knownValues, labelDiff, legalMoves, rankBetween, RankPlace, SLOW_MOVE_MS, SLOW_WRITE_MS, withSlowNotice } from './vaultItemEdits';

/**
 * The edits of the agent vault's items (SA-436), apart from the panel they are asked for in (SA-498). Status, priority,
 * assignee and labels go through VS Code's pickers, run here; the item panel's text goes through the same read, checks
 * and write. Each checks its value first (vaultItemEdits.ts), re-reads the item from disk, and writes through
 * AgentVaultHost, so core reloads before it writes. A field another writer changed since the edit began is not
 * overwritten without asking, and nothing is written once the vault folder has changed.
 */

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

/** The edits made with a picker, which runs here, in the extension host. */
export type PickOp = 'status' | 'priority' | 'assignee' | 'labels';
/** The edits made from a row or card: a picker's, or the card's own rank (SA-527). */
export type RowOp = PickOp | 'rank';
/** Every edit a page can ask for. The item panel's own carry their text. */
export type EditOp = RowOp | 'summary' | 'description' | 'comment';

/**
 * How an edit ended: written (or nothing to write), given up by the user, or refused with a reason. `item` is the item
 * as a picker's write left it. `busy` when it was refused because another edit of the item is running.
 */
export type Outcome = { outcome: 'saved'; item?: Item } | { outcome: 'cancelled' } | { outcome: 'failed'; error: string; busy?: true };
export const SAVED: Outcome = { outcome: 'saved' };
export const CANCELLED: Outcome = { outcome: 'cancelled' };
const BUSY: Outcome = { outcome: 'failed', error: 'Another change to this item is still being made.', busy: true };

/** What a picker opens from: the item, and the assignees and labels the vault has. */
export interface PickStart {
  item: Pick<Item, 'status' | 'priority' | 'assignee' | 'labels'>;
  known: KnownValues;
}

/** `item`, with what the vault in memory has. That is worked out only when read, since going through a big vault takes a moment. */
const withKnown = (item: Item, host: AgentVaultHost): { item: Item; known: KnownValues } => ({
  item,
  get known() {
    return knownValues(host.items());
  },
});

/** The panel or list an edit was asked for in. */
export interface EditFrom {
  /** For a list, whose rows can be older than the vault open now: the folder of the vault the row was drawn from. */
  root?: string;
  /**
   * Gives the panel or list the keyboard. Called when a question has been answered: one asked just after a picker
   * closed can leave the keyboard on the webview's outer frame, where no key reaches the page. With `pickers`, also once
   * the user has chosen. Waited for, so it can't take the keyboard from a box or question that follows.
   */
  focus: () => unknown;
  /**
   * Whether the user has taken the keyboard elsewhere since the last `focus` (SA-539), which the list's own menu and
   * pickers are not. Asked just before a question shows, which takes the keyboard itself: VS Code gives it back to where
   * the user was, so `focus` is not called after it.
   */
  left?: () => boolean;
  /**
   * For a list in a side bar (SA-513), where VS Code gives the keyboard to the editor area when a picker opened from there
   * closes, and for an item's panel (SA-525), whose page VS Code now and then does not pass it on to. `while(show)` shows a
   * picker or box and is told when it is gone, for the Escape key binding that brings the keyboard back. A picker the user
   * left for somewhere else brings nothing back.
   */
  pickers?: { while<T>(show: () => PromiseLike<T>): Promise<T> };
}

/** Runs the edits, one at a time for each item, however many places ask for them. One per window. */
export class VaultItemEditor {
  /** The `itemId`s of the items being edited now. */
  private readonly editing = new Set<string>();
  /** Settles when the last edit of `editInTurn` is over. */
  private turn: Promise<unknown> = Promise.resolve();
  /** `itemId` -> the last edit of that item in `editInTurn` that is not over yet. */
  private readonly inTurn = new Map<string, { op: EditOp; page: number; result: Promise<Outcome> }>();

  constructor(private readonly deps: { host: AgentVaultHost; log: (line: string) => void }) {}

  /**
   * An item across vaults (SA-644): another vault can have an item with the same key. The vault is the one the row was
   * drawn from, or for a panel the one open now, and goes by its real folder, as for a worker's start (SA-556). Worked out
   * once for each edit, as it is asked for: by the edit's end the folder can be another one, or gone.
   */
  private itemId(key: string, from?: EditFrom): string {
    const { state } = this.deps.host;
    const root = from?.root ?? ('root' in state ? state.root : undefined);
    return `${normalizePath(recordedVault(root, realFolder).vault)}\0${key}`;
  }

  /**
   * Runs one edit of `key`, and says why when it was refused. The edit has its own hold on the vault: it re-reads the
   * item before it writes, and hiding or closing the panel in between would otherwise close the vault under it and lose
   * the save. The edit belongs to the vault open when it began: see `ItemEdit.checkVault()`. One refused because another
   * edit of the item is running shows no warning: its caller says so.
   *
   * `from.root` is for a list. The edit is refused when another vault than its rows' is open, which can have an item
   * with the same key. It waits for a vault still opening, since a list shown again draws its rows before that.
   */
  async edit(key: string, op: EditOp, run: (edit: ItemEdit) => Promise<Outcome>, from?: EditFrom): Promise<Outcome> {
    const id = this.itemId(key, from);
    return this.inTurn.has(id) ? BUSY : this.start(id, key, op, run, from);
  }

  /**
   * As `edit()`, for a card moved in the vault tab (SA-518, SA-527): it begins once the one asked for before it is over,
   * whatever its item and however it ended. A card is ranked by its neighbours, so each ranking has to read the order that
   * the one before it wrote.
   *
   * An edit asked for while an earlier one of the same item had yet to end is given up when that one fails. The warning
   * for that one covers it if it is of the same kind and from the same page, as the keyboard's presses are: the user made
   * it from where that one was to put the card. Otherwise it gets its own: a page that has loaded since (`page` counts
   * them) shows the card where it was.
   */
  async editInTurn(key: string, op: EditOp, run: (edit: ItemEdit) => Promise<Outcome>, from: EditFrom, page: number): Promise<Outcome> {
    const { host } = this.deps;
    if (host.closing) {
      return this.refused(key, op, 'The window is closing. Nothing was changed.');
    }
    const id = this.itemId(key, from);
    // The vault stays open while this waits, also when the tab or the window is closed meanwhile.
    const hold = host.acquire();
    const before = this.inTurn.get(id);
    const result = this.turn
      .then(async () => {
        if (!before || (await before.result).outcome === 'saved') {
          return this.start(id, key, op, run, from);
        }
        return before.op === op && before.page === page ? CANCELLED : this.refused(key, op, 'its move before this one was not saved, so this one was not made.');
      })
      .finally(() => {
        hold.dispose();
        if (this.inTurn.get(id)?.result === result) {
          this.inTurn.delete(id);
        }
      });
    this.inTurn.set(id, { op, page, result });
    this.turn = result.catch(() => undefined);
    host.finishFirst(this.turn);
    return result;
  }

  /** Says why an edit was not made. */
  private refused(key: string, op: EditOp, error: string): Outcome {
    this.deps.log(`Agent vault item ${key}: ${op} not changed. ${error}`);
    void vscode.window.showWarningMessage(op === 'comment' ? `Could not add the comment to ${key}: ${error}` : `Could not change the ${op} of ${key}: ${error}`);
    return { outcome: 'failed', error };
  }

  private async start(id: string, key: string, op: EditOp, run: (edit: ItemEdit) => Promise<Outcome>, from?: EditFrom): Promise<Outcome> {
    if (this.editing.has(id)) {
      return BUSY;
    }
    this.editing.add(id);
    let result: Outcome;
    let hold: Disposable | undefined;
    try {
      if (from?.root !== undefined) {
        hold = this.deps.host.acquire();
        await this.deps.host.whenSettled();
      }
      const began = this.deps.host.state;
      if (from?.root !== undefined && 'root' in began && began.root !== from.root) {
        throw new Error('The agent vault folder changed since this item was shown. Nothing was changed.');
      }
      if (began.kind !== 'open') {
        throw new Error('The agent vault was not open when this edit began. Nothing was changed.');
      }
      hold ??= this.deps.host.acquire();
      result = await run(new ItemEdit(key, began.root, this.deps, from));
    } catch (err) {
      result = { outcome: 'failed', error: coreErrorText(err) };
    } finally {
      hold?.dispose();
      this.editing.delete(id);
    }
    if (result.outcome === 'failed') {
      this.refused(key, op, result.error);
    }
    e2eRecord({ event: 'vault-edit', key, op, outcome: result.outcome });
    return result;
  }
}

/** One edit of one item, from its start to its write. */
export class ItemEdit {
  /** When `chosen()` last gave the keyboard back, on `performance.now()`'s clock. */
  private focusedAt = -Infinity;

  /** `root` is the folder of the vault the edit began in, the only one it may write to. */
  constructor(
    private readonly key: string,
    readonly root: string,
    private readonly deps: { host: AgentVaultHost },
    private readonly from?: EditFrom,
  ) {}

  /** Shows a picker or box, as the list it was asked for in wants it shown. */
  private async show<T>(open: () => PromiseLike<T>): Promise<T> {
    return this.from?.pickers ? this.from.pickers.while(open) : open();
  }

  /**
   * The user has chosen, in the last picker or box there is: the keyboard goes back at once where VS Code does not do
   * it, before anything is read, asked or written.
   */
  private async chosen(): Promise<void> {
    if (this.from?.pickers) {
      await this.from.focus();
      this.focusedAt = performance.now();
    }
  }

  /** Before a picker that follows `chosen()`: waits until the page can't take the keyboard from it any more. */
  private async keyboardSettled(): Promise<void> {
    const left = this.focusedAt + KEYBOARD_SETTLES_MS - performance.now();
    if (left > 0) {
      await new Promise((resolve) => setTimeout(resolve, left));
    }
  }

  /**
   * Refuses the running edit when the vault folder changed since it began, while a picker or question was open, say:
   * the new vault can have an item with the same key, which the user never meant to change. Core keeps a write in the
   * vault that is open when it is asked for (0.15.0), and can't know that the user chose in another.
   */
  private checkVault(): void {
    const s = this.deps.host.state;
    if ('root' in s && s.root !== this.root) {
      throw new Error('The agent vault folder changed while this edit was open. Nothing was changed.');
    }
  }

  /**
   * One write to the vault the edit began in: nothing is awaited between that check and the write. Core holds it
   * behind the vault's write lock while another process writes (up to 30 s, then a refusal naming the lock), so a write
   * still running after `noticeMs` shows a progress notification until it ends.
   */
  write<T>(run: () => Promise<T>, noticeMs = SLOW_WRITE_MS): Promise<T> {
    const checked = () => {
      this.checkVault();
      return run();
    };
    return withSlowNotice(checked, (done) => {
      void vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Still saving ${this.key} to the agent vault: another process may be writing to it…` },
        () => done,
      );
    }, noticeMs);
  }

  /**
   * The item, and what the vault has, as they are on disk now; throws when the item is gone, or the vault is another one.
   * Also when a file of `others` can't be read.
   */
  async current(others?: readonly string[]): Promise<{ item: Item; known: KnownValues }> {
    this.checkVault();
    const { host } = this.deps;
    const { item } = await host.fresh(this.key, others).catch((err) => {
      // A vault let go of during the read fails it: say the folder changed when that is why.
      this.checkVault();
      throw err;
    });
    this.checkVault();
    if (!item) {
      throw new Error(`${this.key} is no longer in the vault.`);
    }
    return withKnown(item, host);
  }

  /** The item, and what the vault has, as core last had them in memory; undefined when it has no such item. */
  private inMemory(): PickStart | undefined {
    this.checkVault();
    const { host } = this.deps;
    const item = host.item(this.key);
    if (!item) {
      return undefined;
    }
    return withKnown(item, host);
  }

  /**
   * Shows the picker and writes the choice. It opens at once, from `start` when given and otherwise from the item in
   * memory (SA-514); only an item memory does not have is read from disk first, which says it is gone. Memory can be
   * behind the disk, so the item is read again after the choice, to ask about what another writer changed. Labels need
   * no question, since core adds and removes them on the item as it is on disk, but are not written unless it can be read.
   */
  async pick(op: PickOp, start?: PickStart): Promise<Outcome> {
    const from = start ?? this.inMemory() ?? (await this.current());
    switch (op) {
      case 'status':
        return this.pickStatus(from);
      case 'priority':
        return this.pickPriority(from);
      case 'assignee':
        return this.pickAssignee(from);
      default:
        return this.pickLabels(from);
    }
  }

  /**
   * Moves the item from the status its card had when it was picked up to the one of the column it was dropped on
   * (SA-518). If another writer has moved it since, nothing is written.
   */
  async move(from: string, to: string): Promise<Outcome> {
    const { status } = (await this.current()).item;
    if (status !== from) {
      return { outcome: 'failed', error: `it moved to ${statusWord(status)} while you were dragging it. Nothing was changed.` };
    }
    const next = legalMoves(this.deps.host.rules().TRANSITIONS, status).find((s) => s === to);
    if (!next) {
      return { outcome: 'failed', error: `The vault's workflow has no move from ${statusWord(status)} to ${statusWord(to)}.` };
    }
    return { outcome: 'saved', item: await this.write(() => this.deps.host.transition(this.key, next), SLOW_MOVE_MS) };
  }

  /**
   * Ranks the item next to another card of its column (SA-527). `status` is the column's. If either has left the column by
   * now, nothing is written.
   *
   * Core has no way yet to check a status under its write lock (TV-115), so another program can still move the item
   * between this read and the write. The item then has that program's status and also the rank, and a warning says so.
   */
  async rank(status: string, place: RankPlace): Promise<Outcome> {
    const { host } = this.deps;
    const beside = place.after ?? place.before;
    const { item } = await this.current([beside]);
    if (item.status !== status) {
      return { outcome: 'failed', error: `it moved to ${statusWord(item.status)} before its new place was saved. Nothing was changed.` };
    }
    const other = host.item(beside);
    if (!other || other.project !== item.project) {
      return { outcome: 'failed', error: `${beside}, which it was to go next to, is no longer in ${other ? 'its project' : 'the vault'}. Nothing was changed.` };
    }
    if (other.status !== status) {
      return { outcome: 'failed', error: `${beside}, which it was to go next to, moved to ${statusWord(other.status)}. Nothing was changed.` };
    }
    const between = rankBetween(host.items(), item, place, host.rules());
    if (!between) {
      return { outcome: 'saved', item };
    }
    const ranked = await this.write(() => host.moveItem(this.key, between), SLOW_MOVE_MS);
    if (ranked.status !== status) {
      void vscode.window.showWarningMessage(`${this.key} was ranked, but another program had just moved it to ${statusWord(ranked.status)}. It keeps that status.`);
    }
    return { outcome: 'saved', item: ranked };
  }

  /**
   * The moves the workflow allows from the item's status, and only those. If another writer moved the item while the
   * picker was open, nothing is written: the picker opens again from the new status.
   */
  private async pickStatus({ item }: PickStart): Promise<Outcome> {
    for (;;) {
      const moves = legalMoves(this.deps.host.rules().TRANSITIONS, item.status);
      if (!moves.length) {
        return { outcome: 'failed', error: `The vault's workflow has no move from ${statusWord(item.status)}.` };
      }
      const title = `Move ${this.key} from ${statusWord(item.status)}`;
      const picked = await this.show(() =>
        vscode.window.showQuickPick(
          moves.map((s) => ({ label: `$(${STATUS_ICONS[s] ?? 'circle-outline'}) ${statusWord(s)}`, status: s as Status })),
          { title, placeHolder: 'The moves the vault\'s workflow allows from here' },
        ),
      );
      if (!picked) {
        return CANCELLED;
      }
      await this.chosen();
      const now = (await this.current()).item;
      if (now.status !== item.status) {
        void vscode.window.showInformationMessage(`${this.key} moved to ${statusWord(now.status)} while the picker was open. Nothing was changed: pick again.`);
        item = now;
        await this.keyboardSettled();
        continue;
      }
      return { outcome: 'saved', item: await this.write(() => this.deps.host.transition(this.key, picked.status)) };
    }
  }

  private async pickPriority({ item }: PickStart): Promise<Outcome> {
    const priorities = this.deps.host.rules().PRIORITIES;
    const picked = await this.show(() =>
      vscode.window.showQuickPick(
        priorities.map((p) => ({
          label: `$(${PRIORITY_ICONS[p] ?? 'dash'}) ${cap(p)}`,
          description: p === item.priority ? 'current' : undefined,
          priority: p,
        })),
        { title: `Priority of ${this.key}`, placeHolder: `Now ${cap(item.priority)}` },
      ),
    );
    if (!picked || !isPriority(priorities, picked.priority)) {
      return CANCELLED;
    }
    await this.chosen();
    // Compared with the item on disk, not with the one the picker opened from: the one marked current may not be.
    let now = (await this.current()).item;
    for (let known = item.priority; now.priority !== known && now.priority !== picked.priority; ) {
      known = now.priority;
      const agreed = await this.confirm(`${this.key}'s priority changed to ${cap(known)} while you were choosing. Set it to ${cap(picked.priority)} anyway?`, 'Set Anyway', 'Leave It');
      if (!agreed) {
        return CANCELLED;
      }
      now = agreed;
    }
    if (now.priority === picked.priority) {
      return CANCELLED;
    }
    return { outcome: 'saved', item: await this.write(() => this.deps.host.updateItem(this.key, { priority: picked.priority })) };
  }

  /** Unassigned, a name already in the vault, or one typed. Replacing an assignee asks first. */
  private async pickAssignee({ item, known }: PickStart): Promise<Outcome> {
    const base = item.assignee || null;
    const OTHER = 'other';
    const rows: Array<vscode.QuickPickItem & { value: string | null | typeof OTHER }> = [];
    if (base) {
      rows.push({ label: '$(circle-slash) Unassigned', value: null });
    }
    for (const name of known.assignees) {
      rows.push({ label: `$(account) ${name}`, description: name === base ? 'current' : undefined, value: name });
    }
    rows.push({ label: '$(edit) Someone else…', value: OTHER });
    const picked = await this.show(() => vscode.window.showQuickPick(rows, { title: `Assignee of ${this.key}`, placeHolder: base ? `Now ${base}` : 'Unassigned now' }));
    if (!picked) {
      return CANCELLED;
    }
    let next: string | null;
    if (picked.value === OTHER) {
      const typed = await this.show(() =>
        vscode.window.showInputBox({
          title: `Assignee of ${this.key}`,
          prompt: 'A name, such as an agent\'s name or yours',
          value: base ?? '',
          validateInput: (v) => {
            const c = checkAssignee(v);
            return c.ok ? undefined : c.reason;
          },
        }),
      );
      if (typed === undefined) {
        return CANCELLED;
      }
      await this.chosen();
      const c = checkAssignee(typed);
      if (!c.ok) {
        return { outcome: 'failed', error: c.reason };
      }
      next = c.value;
    } else {
      await this.chosen();
      const c = checkAssignee(picked.value);
      if (!c.ok) {
        return { outcome: 'failed', error: c.reason };
      }
      next = c.value;
    }
    if (base && next !== base && !(await this.ask(`${base} holds ${this.key}. ${next ? `Reassign it to ${next}` : 'Unassign it'}?`, next ? 'Reassign' : 'Unassign'))) {
      return CANCELLED;
    }
    let now = (await this.current()).item.assignee || null;
    for (let known = base; now !== known && now !== next; ) {
      known = now;
      const agreed = await this.confirm(`${this.key}'s assignee changed to ${known ?? 'nobody'} while you were choosing. ${next ? `Assign it to ${next}` : 'Unassign it'} anyway?`, 'Change Anyway', 'Leave It');
      if (!agreed) {
        return CANCELLED;
      }
      now = agreed.assignee || null;
    }
    if (now === next) {
      return CANCELLED;
    }
    return { outcome: 'saved', item: await this.write(() => this.deps.host.updateItem(this.key, { assignee: next })) };
  }

  /**
   * The vault's labels, the item's own ticked, and a new one typed. Written as labels to add and to remove, which core
   * applies to the item as it is on disk, so a label another writer added meanwhile is kept.
   */
  private async pickLabels({ item, known }: PickStart): Promise<Outcome> {
    const current = item.labels ?? [];
    const all = [...new Set([...current, ...known.labels])].sort((a, b) => a.localeCompare(b));
    const NEW = '\u0000new';
    const rows: Array<vscode.QuickPickItem & { value: string }> = all.map((l) => ({
      label: l,
      picked: current.includes(l),
      description: l === 'umbrella' ? 'never ready: gathers other work' : undefined,
      value: l,
    }));
    rows.push({ label: '$(add) New label…', value: NEW, alwaysShow: true });
    const picked = await this.show(() =>
      vscode.window.showQuickPick(rows, {
        title: `Labels of ${this.key}`,
        placeHolder: 'Tick the labels it should have',
        canPickMany: true,
      }),
    );
    if (!picked) {
      return CANCELLED;
    }
    const chosen = picked.filter((r) => r.value !== NEW).map((r) => r.value);
    if (picked.some((r) => r.value === NEW)) {
      const typed = await this.show(() =>
        vscode.window.showInputBox({
          title: `New label for ${this.key}`,
          prompt: 'One label, up to 60 characters, with no comma',
          validateInput: (v) => {
            const c = checkLabel(v);
            return c.ok ? undefined : c.reason;
          },
        }),
      );
      if (typed === undefined) {
        return CANCELLED;
      }
      await this.chosen();
      const c = checkLabel(typed);
      if (!c.ok) {
        return { outcome: 'failed', error: c.reason };
      }
      chosen.push(c.value);
    } else {
      await this.chosen();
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
    // Nothing to compare: this says an item is gone or can't be read before the write waits for the vault's lock. Core
    // checks both again under it.
    await this.current();
    return { outcome: 'saved', item: await this.write(() => this.deps.host.updateItem(this.key, { ...(add.length ? { addLabels: add } : {}), ...(remove.length ? { removeLabels: remove } : {}) })) };
  }

  /**
   * A question whose answer is followed by the write, see `ask()`: `action` writes over what the user has not seen, or in
   * a vault they may not expect, and `keep` is the button that does not. The item is read again once it is agreed to,
   * since the question can have been open for any time: an item gone or unreadable by now is refused before the write is
   * queued. Returns the item as it was read then, or undefined when it was not agreed to. The caller compares the field it
   * is about to write with the value it asked about, and asks again while they differ (SA-591).
   */
  async confirm(message: string, action: string, keep: string, detail?: string): Promise<Item | undefined> {
    return (await this.ask(message, action, detail, keep)) ? (await this.current()).item : undefined;
  }

  /**
   * A modal question with one action besides Cancel; true when the action was chosen.
   *
   * VS Code gives the first button the keyboard, and Space or Enter presses it. The question can come up while the user is
   * typing, and nothing can hold back a key that is on its way, so with `keep` that button is first and does what Cancel
   * does (SA-639). Cancel itself can't be first: VS Code always puts it last.
   */
  private async ask(message: string, action: string, detail?: string, keep?: string): Promise<boolean> {
    const left = this.from?.left?.() ?? false;
    const answer = await vscode.window.showWarningMessage(message, { modal: true, ...(detail ? { detail } : {}) }, ...(keep ? [keep] : []), action);
    if (!left) {
      await this.from?.focus();
    }
    return answer === action;
  }
}
