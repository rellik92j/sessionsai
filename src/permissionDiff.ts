// View diff and Edit, then allow on a Chat here permission card (SA-123): the diff editors a card opens, the editable
// copy of Claude's proposal behind Edit, then allow, and closing both once the card is answered.

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import * as vscode from 'vscode';
import type { PermissionPiece } from './claudeChat';
import type { CardDiffState } from './chatView';
import { copilotProposal, diffFile, editedInput, proposedContent, type EditedAnswer, type FileProposal, type Proposal } from './proposedEdit';
import { openTextDiff } from './textDiff';

const SCHEME = 'sessionsai-proposed';

/** Between a request's id and a file's number, in the key of a diff of a request's second file or later (openCopilot). */
const FILE_KEY = '\n#';
const requestOf = (key: string): string => key.split(FILE_KEY)[0];

/** How old an editable copy left behind by an earlier window (closed or reloaded mid-edit) is before it is deleted. */
export const STALE_COPY_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes the editable copies in `folder` (one subfolder each) that nothing has touched for `maxAge`: those a window
 * closed or reloaded with an editable diff open left behind. Newer ones stay, since other windows share the folder.
 */
export async function clearStaleCopies(folder: string, maxAge = STALE_COPY_MS, now = Date.now()): Promise<void> {
  const entries = await fs.readdir(folder).catch(() => [] as string[]);
  for (const entry of entries) {
    const dir = path.join(folder, entry);
    const inside = await fs.readdir(dir).catch(() => [] as string[]);
    const times = await Promise.all([dir, ...inside.map((f) => path.join(dir, f))].map((p) => fs.stat(p).then((s) => s.mtimeMs, () => now)));
    if (now - Math.max(...times) > maxAge) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** One card's diffs: the file as it was when first opened, Claude's proposal, and the editable copy if there is one. */
interface CardDiff {
  file: string;
  toolName: string;
  input: Record<string, unknown>;
  current: string | undefined;
  proposal: Proposal;
  left: vscode.Uri;
  right: vscode.Uri;
  /** Edit, then allow: the editable copy of the proposal, a file of the extension's own. */
  edit?: vscode.Uri;
}

const sameUri = (a: unknown, b: vscode.Uri) => !!a && String(a) === String(b);

/** The diff editors' URIs of a tab (`input`), if any: a text tab's file, or a diff tab's two sides. */
function tabUris(input: unknown): unknown[] {
  if (!input || typeof input !== 'object') {
    return [];
  }
  const i = input as { uri?: unknown; original?: unknown; modified?: unknown };
  return [i.uri, i.original, i.modified].filter(Boolean);
}

/**
 * The cards' diffs, by the owner (a transcript tab) and the card's request id. The file is read once, when a card's
 * first diff opens, so the left side, the proposal and the input sent by Allow with my edits all start from the same
 * text. `changed` is called when what a card shows changes without the chat doing anything: its editable diff closed.
 */
export class PermissionDiffs<Owner extends object> implements vscode.Disposable {
  private readonly cards = new Map<Owner, Map<string, CardDiff>>();
  /** The read-only sides, by the id in their URI's query. */
  private readonly texts = new Map<string, string>();
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    /** Where the editable copies go: a folder of the extension's own, outside any workspace. */
    private readonly folder: string = path.join(os.tmpdir(), 'sessionsai-proposed-edits'),
    private readonly changed: (owner: Owner) => void = () => undefined,
  ) {
    // Copies an earlier window could not delete before it went (dispose does not wait for closeAll).
    void clearStaleCopies(folder);
    this.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, { provideTextDocumentContent: (uri) => this.texts.get(uri.query) ?? '' }),
    );
    // Closing an editable diff without answering drops the edits: the copy is deleted and the card offers Edit, then
    // allow again. Closing a read-only one changes nothing.
    const tabs = vscode.window.tabGroups;
    if (tabs?.onDidChangeTabs) {
      this.subscriptions.push(tabs.onDidChangeTabs((e) => void this.tabsClosed(e.closed.map((t) => t.input))));
    }
  }

  /** What the card shows of its diffs. With several files (a Copilot CLI write), a problem names the file it is in. */
  state(owner: Owner, requestId: string): CardDiffState | undefined {
    const mine = this.cards.get(owner);
    const d = mine?.get(requestId);
    if (!mine || !d) {
      return undefined;
    }
    const all = [...mine].filter(([key]) => requestOf(key) === requestId).map(([, one]) => one);
    const problems = all.flatMap((one) => (one.proposal.problem ? [all.length > 1 ? `${path.basename(one.file)}: ${one.proposal.problem}` : one.proposal.problem] : []));
    return { editing: !!d.edit, problem: problems.length ? problems.join('; ') : undefined };
  }

  /**
   * View diff (`edit` false) or Edit, then allow (`edit` true) on `card`, whose file is `file` (absolute): opens the
   * diff of the file now against it with the change, read-only or with the right side editable. Opening one already
   * open brings it to the front, edits kept. False for a card with no diff.
   */
  async open(owner: Owner, card: PermissionPiece, file: string, edit: boolean): Promise<boolean> {
    if (card.copilot || !diffFile(card.toolName, card.input)) {
      return false;
    }
    return this.openOne(owner, card, card.requestId, file, edit, "Claude's", (current) => proposedContent(card.toolName, card.input, current));
  }

  /**
   * View diff on a Copilot CLI write's card (SA-390): one read-only diff for each file it changes, `resolve` making each
   * path absolute. False for a card with none.
   */
  async openCopilot(owner: Owner, card: PermissionPiece, resolve: (file: string) => string): Promise<boolean> {
    const files: readonly FileProposal[] = card.copilot?.files ?? [];
    for (const [i, f] of files.entries()) {
      // Answered while an earlier file's diff opened: the rest stay closed.
      if (card.state !== 'pending') {
        break;
      }
      await this.openOne(owner, card, i ? `${card.requestId}${FILE_KEY}${i}` : card.requestId, resolve(f.file), false, "Copilot's", (current) => copilotProposal(f, current));
    }
    return files.length > 0;
  }

  /** One diff of `card`, kept under `key`: its request id, or for a request's further files that and FILE_KEY. */
  private async openOne(
    owner: Owner,
    card: PermissionPiece,
    key: string,
    file: string,
    edit: boolean,
    whose: string,
    propose: (current: string | undefined) => Proposal | undefined,
  ): Promise<boolean> {
    let mine = this.cards.get(owner);
    let d = mine?.get(key);
    if (!d) {
      const current = await fs.readFile(file, 'utf8').then(
        (t) => t,
        () => undefined,
      );
      const proposal = propose(current);
      if (!proposal) {
        return false;
      }
      const side = (text: string) => {
        const id = randomUUID();
        this.texts.set(id, text);
        // The path keeps the file's name, so the diff gets its language and the tab its name.
        return vscode.Uri.from({ scheme: SCHEME, path: `/${path.basename(file)}`, query: id });
      };
      d = { file, toolName: card.toolName, input: card.input, current, proposal, left: side(current ?? ''), right: side(proposal.content) };
      if (!mine) {
        this.cards.set(owner, (mine = new Map()));
      }
      mine.set(key, d);
    }
    const name = path.basename(file);
    const now = d.current === undefined ? `${name} (new file)` : `${name} (now)`;
    if (!edit) {
      await openTextDiff(d.left, d.right, `${now} ↔ ${whose} proposal`, { preview: false, viewColumn: vscode.ViewColumn.Beside });
    } else {
      if (!d.edit) {
        const copy = path.join(this.folder, randomUUID().slice(0, 8), name);
        await fs.mkdir(path.dirname(copy), { recursive: true });
        await fs.writeFile(copy, d.proposal.content, 'utf8');
        d.edit = vscode.Uri.file(copy);
      }
      await openTextDiff(d.left, d.edit, `${now} ↔ your edit of ${whose} proposal`, { preview: false, viewColumn: vscode.ViewColumn.Beside });
    }
    // Answered while the diff opened: what it opened goes too.
    if (!this.kept(owner, key, d)) {
      await this.closeDiff(d);
    }
    return true;
  }

  /**
   * What Allow with my edits sends: the call with the editable side's text now, saved or not, or that the user kept the
   * file as it is (editedInput). Undefined when the card has no editable diff open.
   */
  async editedAnswer(owner: Owner, requestId: string): Promise<EditedAnswer | undefined> {
    const d = this.cards.get(owner)?.get(requestId);
    if (!d?.edit) {
      return undefined;
    }
    const doc = vscode.workspace.textDocuments?.find((t) => sameUri(t.uri, d.edit!));
    const text = doc ? doc.getText() : await fs.readFile(d.edit.fsPath, 'utf8').catch(() => undefined);
    return text === undefined ? undefined : editedInput(d.toolName, d.input, d.current, d.proposal.content, text);
  }

  /** Closes the diffs of every card of `owner` but those in `open` (the cards still waiting), and forgets them. */
  async settle(owner: Owner, open: ReadonlySet<string>): Promise<void> {
    const mine = this.cards.get(owner);
    for (const id of [...(mine?.keys() ?? [])]) {
      if (!open.has(requestOf(id))) {
        await this.close(owner, id);
      }
    }
  }

  /** Closes every diff of `owner` (its tab closed). */
  closeAll(owner: Owner): Promise<void> {
    return this.settle(owner, new Set());
  }

  private async close(owner: Owner, requestId: string): Promise<void> {
    const mine = this.cards.get(owner);
    const d = mine?.get(requestId);
    if (!mine || !d) {
      return;
    }
    mine.delete(requestId);
    if (!mine.size) {
      this.cards.delete(owner);
    }
    await this.closeDiff(d);
  }

  /** Whether `d` is still a card's: settle may have let it go while a diff was opening. */
  private kept(owner: Owner, requestId: string, d: CardDiff): boolean {
    return this.cards.get(owner)?.get(requestId) === d;
  }

  private async closeDiff(d: CardDiff): Promise<void> {
    const uris = [d.left, d.right, ...(d.edit ? [d.edit] : [])];
    // Edits not saved would have VS Code ask whether to save a file that is about to go: they are saved first, quietly.
    const doc = d.edit && vscode.workspace.textDocuments?.find((t) => sameUri(t.uri, d.edit!));
    if (doc?.isDirty) {
      await doc.save().then(
        () => undefined,
        () => undefined,
      );
    }
    const tabs = vscode.window.tabGroups;
    const mineTabs = tabs?.all.flatMap((g) => g.tabs).filter((t) => tabUris(t.input).some((u) => uris.some((x) => sameUri(u, x)))) ?? [];
    if (mineTabs.length) {
      await Promise.resolve(tabs.close(mineTabs, true)).catch(() => undefined);
    }
    this.texts.delete(d.left.query);
    this.texts.delete(d.right.query);
    if (d.edit) {
      await fs.rm(path.dirname(d.edit.fsPath), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Tabs closed by the user: an editable diff no longer open drops its copy, and its card goes back to Edit, then allow. */
  private async tabsClosed(inputs: readonly unknown[]): Promise<void> {
    const closed = inputs.flatMap(tabUris);
    for (const [owner, mine] of this.cards) {
      for (const d of mine.values()) {
        const copy = d.edit;
        if (!copy || !closed.some((u) => sameUri(u, copy)) || this.stillOpen(copy)) {
          continue;
        }
        d.edit = undefined;
        await fs.rm(path.dirname(copy.fsPath), { recursive: true, force: true }).catch(() => undefined);
        this.changed(owner);
      }
    }
  }

  private stillOpen(uri: vscode.Uri): boolean {
    return !!vscode.window.tabGroups?.all.some((g) => g.tabs.some((t) => tabUris(t.input).some((u) => sameUri(u, uri))));
  }

  dispose(): void {
    for (const owner of [...this.cards.keys()]) {
      void this.closeAll(owner);
    }
    this.subscriptions.forEach((s) => s.dispose());
  }
}
