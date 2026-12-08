// Follows the last text editor for Chat here's editor context (SA-345): which file it shows and what is selected in it.
// A transcript tab is a webview, so focusing it leaves no active text editor: the last one is kept, as Claude Code's
// own IDE integration keeps the last selection. Each change gets a number, so a send names the snapshot its chip showed.
import * as vscode from 'vscode';
import { EditorSnapshot, sameSnapshot, snapshotOf } from './editorContext';

/** How long the tracker waits for the selection to settle before it says it changed. */
const SETTLE_MS = 150;
/** How many snapshots are kept by number, for a send that names one the chip showed a moment ago. */
const KEPT = 8;

export class EditorTracker implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  /** The current snapshot's number, 0 for none. */
  private current = 0;
  private seq = 0;
  private readonly kept = new Map<number, { snapshot: EditorSnapshot; doc: vscode.TextDocument }>();
  private timer: NodeJS.Timeout | undefined;
  /** The editor whose selection is settling, until the timer takes it. */
  private pending: vscode.TextEditor | undefined;

  constructor(private readonly onChange: () => void) {
    const w = vscode.window;
    this.subscriptions.push(
      // Undefined (a webview took focus) and editors Chat here cannot name (output, a diff's git side) keep the last one.
      w.onDidChangeActiveTextEditor((e) => e && this.look(e)),
      w.onDidChangeTextEditorSelection((e) => this.look(e.textEditor)),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (this.pending?.document === doc) {
          this.cancel();
        }
        if (this.kept.get(this.current)?.doc === doc) {
          this.drop();
        }
      }),
    );
    // VS Code may keep a document open for minutes after its last tab closes, so a closed tab is watched too.
    const tabs = w.tabGroups;
    if (tabs?.onDidChangeTabs) {
      this.subscriptions.push(tabs.onDidChangeTabs(() => this.dropIfNoTab()));
    }
    // A tab change fires while visibleTextEditors still lists the editor that just closed, so the check runs again
    // once the visible editors catch up.
    if (w.onDidChangeVisibleTextEditors) {
      this.subscriptions.push(w.onDidChangeVisibleTextEditors(() => this.dropIfNoTab()));
    }
    if (w.activeTextEditor) {
      this.take(w.activeTextEditor);
    }
  }

  /** The current snapshot's number (0 for none) and the snapshot. */
  get now(): { id: number; snapshot?: EditorSnapshot } {
    return { id: this.current, snapshot: this.kept.get(this.current)?.snapshot };
  }

  /** The snapshot numbered `id`, if it is one of the last few. */
  snapshot(id: number): EditorSnapshot | undefined {
    return this.kept.get(id)?.snapshot;
  }

  /** Forgets the current snapshot (its document closed) and says so. */
  private drop(): void {
    if (this.set(undefined)) {
      this.onChange();
    }
  }

  /** Drops the current snapshot, and any selection still settling, whose document nothing shows any more. */
  private dropIfNoTab(): void {
    // A selection still settling in an editor whose file just closed must not bring the chip back once it settles.
    if (this.pending && !shown(this.pending.document)) {
      this.cancel();
    }
    const doc = this.kept.get(this.current)?.doc;
    if (doc && !shown(doc)) {
      this.drop();
    }
  }

  private look(editor: vscode.TextEditor): void {
    clearTimeout(this.timer);
    this.pending = editor;
    this.timer = setTimeout(() => {
      this.pending = undefined;
      if (this.take(editor)) {
        this.onChange();
      }
    }, SETTLE_MS);
    this.timer.unref?.();
  }

  /** Forgets a selection that has not settled yet. */
  private cancel(): void {
    clearTimeout(this.timer);
    this.pending = undefined;
  }

  /** Takes the editor's snapshot; true when it changed. An editor that gives none, or whose file closed, leaves the last one. */
  private take(editor: vscode.TextEditor): boolean {
    if (editor.document.isClosed) {
      return false;
    }
    const snap = snapshotOf(editor as unknown as Parameters<typeof snapshotOf>[0], (uri) => notebookOf(uri as unknown as vscode.Uri));
    if (!snap) {
      return false;
    }
    return this.set(snap, editor.document);
  }

  private set(snapshot: EditorSnapshot | undefined, doc?: vscode.TextDocument): boolean {
    if (sameSnapshot(snapshot, this.kept.get(this.current)?.snapshot)) {
      return false;
    }
    if (!snapshot || !doc) {
      this.current = 0;
      return true;
    }
    this.current = ++this.seq;
    this.kept.set(this.current, { snapshot, doc });
    for (const id of this.kept.keys()) {
      if (this.kept.size <= KEPT) {
        break;
      }
      this.kept.delete(id);
    }
    return true;
  }

  dispose(): void {
    this.cancel();
    this.subscriptions.forEach((s) => s.dispose());
  }
}

/**
 * Whether a tab in any group, or a visible text editor, still shows the document. The visible editors count too
 * because a tab's input may be one we cannot read (a merge editor, or a kind VS Code adds later).
 */
function shown(doc: vscode.TextDocument): boolean {
  const want = tabKey(doc.uri);
  const w = vscode.window;
  const inTab = (w.tabGroups?.all ?? []).some((g) => g.tabs.some((t) => tabUris(t.input).some((u) => tabKey(u) === want)));
  return inTab || (w.visibleTextEditors ?? []).some((e) => e.document === doc || tabKey(e.document.uri) === want);
}

/**
 * The documents a tab shows: a text tab's file, both sides of a diff, a notebook. Read by shape, not by TabInput class,
 * so a custom or webview tab simply shows none.
 */
function tabUris(input: unknown): vscode.Uri[] {
  const i = (input ?? {}) as { uri?: vscode.Uri; modified?: vscode.Uri; original?: vscode.Uri };
  return [i.uri, i.modified, i.original].filter((u): u is vscode.Uri => !!u && typeof u.path === 'string');
}

/** A document's identity for matching it to a tab. A notebook cell matches its notebook's tab, which has the same path. */
function tabKey(uri: vscode.Uri): string {
  const scheme = uri.scheme === 'vscode-notebook-cell' ? 'file' : uri.scheme;
  return `${scheme}:${uri.path}`;
}

/** The notebook a cell's document belongs to, with the cell's number from 1: only a notebook saved as a file. */
function notebookOf(uri: vscode.Uri): { file: string; cell: number } | undefined {
  for (const nb of vscode.workspace.notebookDocuments ?? []) {
    if (nb.uri.scheme !== 'file') {
      continue;
    }
    const cell = nb.getCells().find((c) => c.document.uri.toString() === uri.toString());
    if (cell) {
      return { file: nb.uri.fsPath, cell: cell.index + 1 };
    }
  }
  return undefined;
}
