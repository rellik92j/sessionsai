import * as path from 'path';
import type {
  Item,
  LinkRow,
  LinkType,
  Priority,
  RelatedItems,
  Status,
  VaultService,
  VaultSnapshot,
} from '../vendor/vault/host.cjs';
import type { boardColumns, classifyOpen, isClosed, isHandoff, PRIORITIES, STATUSES, TRANSITIONS } from '../vendor/vault/rules.cjs';
import { FolderProbe, vaultFolderProblem, vaultFolderState, VaultFolderState } from './vaultServer';
import { buildLinkIndex, LinkIndex } from './vaultSessionLinks';

/**
 * The agent vault opened in the extension host (SA-433), for the native vault views (SA-434 on). It reads and writes
 * through the `VaultService` todo-vault ships in vendor/vault/host.cjs, so every rule (readiness, work order,
 * dependencies, the workflow) is core's own and fields SessionsAI does not know survive every write.
 *
 * No vscode import, so the tests run it as it is. The types come from the bundled `.d.cts` files and are erased; the
 * code itself is `require`d from the extension's folder on the first `acquire()`, never at activation, and never
 * bundled into dist/extension.js.
 */

/** Where the bundled host and rules are, relative to the extension's folder (synced by scripts/sync-vault.mjs). */
export const BUNDLED_HOST_PATH = 'vendor/vault/host.cjs';
export const BUNDLED_RULES_PATH = 'vendor/vault/rules.cjs';

/** What rules.cjs exports that the host and the vault views use. Every call into it runs in the extension host. */
export interface VaultRules {
  TRANSITIONS: typeof TRANSITIONS;
  STATUSES: typeof STATUSES;
  /** The priorities, highest first (the item panel's priority picker, SA-436). */
  PRIORITIES: typeof PRIORITIES;
  boardColumns: typeof boardColumns;
  isClosed: typeof isClosed;
  /**
   * Whether a comment is a HANDOFF, by core's own rule (the item panel's pinned handoff, the transcript's vault chip).
   * Typed from rules.d.cts, so a pinned release whose rules.cjs lacks the export fails to compile.
   */
  isHandoff: typeof isHandoff;
  /** Whether a link's target may be opened (the item panel, SA-435, after SessionsAI's own path guard). */
  classifyOpen: typeof classifyOpen;
}

/** What the two bundled files export that the host uses. */
export interface VaultModules {
  host: { VaultService: typeof VaultService };
  rules: VaultRules;
}

/** Structurally a `vscode.Disposable`. */
export interface Disposable {
  dispose(): void;
}

/**
 * Where the host stands:
 * - `closed`: no view holds it, so nothing is open or watched;
 * - `refused`: the folder setting names no vault this host may open, and `reason` says why;
 * - `opening`: being opened;
 * - `open`: open and watched;
 * - `failed`: the bundle or the vault could not be opened.
 */
export type VaultHostState =
  | { kind: 'closed' }
  | { kind: 'refused'; folderState: VaultFolderState; reason: string }
  | { kind: 'opening'; root: string }
  | { kind: 'open'; root: string }
  | { kind: 'failed'; root: string; message: string };

/** The fields the item panel edits. Others are left as they are: core reloads, then writes only these. */
export interface ItemPatch {
  summary?: string;
  description?: string;
  priority?: Priority;
  /** null clears it. */
  assignee?: string | null;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
}

export interface AgentVaultHostDeps {
  /** Loads host.cjs and rules.cjs. Called once, on the first `acquire()` that has a vault to open. */
  load: () => VaultModules;
  /** The agent vault folder setting as it is now (SA-430's `claudeSessions.agentVault.folder`). */
  folder: () => string;
  probe: FolderProbe;
  /** Whether the user chose Use It for this folder with no PROTOCOL.md (SA-430); one answer covers both. */
  personalOk: (folder: string) => boolean;
  log: (line: string) => void;
  /** For the OneDrive roots; process.env when left out. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The OneDrive folders the environment names, absolute and once each, for `VaultService.useSyncedRoots`: a file in
 * one is linked rather than copied into the vault when an attach asks for that. Nothing else is read.
 */
export function syncedRootsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const name of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    const v = env[name]?.trim();
    if (!v || !path.isAbsolute(v)) {
      continue;
    }
    const r = path.resolve(v);
    const key = process.platform === 'win32' ? r.toLowerCase() : r;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(r);
    }
  }
  return roots;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * One per window. A view holds it with `acquire()` while it needs the vault and disposes that when it stops; the
 * vault is opened, and watched, only while at least one holder has it. The last release, a change of the folder
 * setting, `dispose()` and the extension's deactivate each stop the watcher.
 */
export class AgentVaultHost {
  private modules?: VaultModules;
  private service?: VaultService;
  private holders = 0;
  private watchingNow = false;
  private disposed = false;
  private current: VaultHostState = { kind: 'closed' };
  /** Open and close steps, one at a time, in the order they were asked for. */
  private steps: Promise<void> = Promise.resolve();
  private readonly stateListeners = new Set<(state: VaultHostState) => void>();
  private readonly changeListeners = new Set<(snapshot: VaultSnapshot) => void>();
  /** Branch -> items, for the sessions' links (SA-437): built when the vault opens and on every change, dropped when it closes. */
  private linkIdx: LinkIndex | undefined;
  private readonly linkListeners = new Set<() => void>();

  constructor(private readonly deps: AgentVaultHostDeps) {}

  get state(): VaultHostState {
    return this.current;
  }

  /** Whether the service's watcher is running. */
  get watching(): boolean {
    return this.watchingNow;
  }

  /** Whether host.cjs has been loaded in this window. */
  get loaded(): boolean {
    return this.modules !== undefined;
  }

  /**
   * Holds the vault open until the returned value is disposed. The first holder opens it (after the folder check);
   * the last one to let go stops the watcher. `whenSettled()` says how the open went.
   */
  acquire(): Disposable {
    if (this.disposed) {
      throw new Error('The agent vault host has been disposed.');
    }
    let held = true;
    if (++this.holders === 1) {
      this.step();
    }
    return {
      dispose: () => {
        if (!held) {
          return;
        }
        held = false;
        if (--this.holders === 0) {
          this.step();
        }
      },
    };
  }

  /** The folder setting changed: the old vault stops, and the new one is checked and opened if anyone holds the host. */
  folderChanged(): void {
    if (!this.disposed) {
      this.step(true);
    }
  }

  /** The state once every open and close asked for so far has finished. */
  async whenSettled(): Promise<VaultHostState> {
    await this.steps;
    return this.current;
  }

  onDidChangeState(listener: (state: VaultHostState) => void): Disposable {
    this.stateListeners.add(listener);
    return { dispose: () => void this.stateListeners.delete(listener) };
  }

  /** A fresh snapshot after each change on disk, this window's own writes included, while the vault is open. */
  onChanged(listener: (snapshot: VaultSnapshot) => void): Disposable {
    this.changeListeners.add(listener);
    return { dispose: () => void this.changeListeners.delete(listener) };
  }

  /**
   * Which items each branch names (SA-437), from the vault as last read: undefined while it is not open. A new object
   * after every change, so a cache keyed on it knows to start again.
   */
  get links(): LinkIndex | undefined {
    return this.linkIdx;
  }

  /** The link index was built again, or dropped. */
  onDidChangeLinks(listener: () => void): Disposable {
    this.linkListeners.add(listener);
    return { dispose: () => void this.linkListeners.delete(listener) };
  }

  /** Stops the watcher and lets go of every holder and listener. For the extension's deactivate. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.holders = 0;
    this.step();
    await this.steps;
    this.stateListeners.clear();
    this.changeListeners.clear();
    this.linkListeners.clear();
  }

  // ------------------------------------------------------------------ reads

  /** The whole vault, re-read from disk, queued behind any write in flight. */
  snapshot(): Promise<VaultSnapshot> {
    return this.open().snapshot();
  }

  /**
   * The ready set: what `vault_ready` lists, by core's own `isReady` and in its work order (due date, priority, key).
   * `total` counts them all when there are more than `limit`. The one place the views get the ready set from, so core's
   * `VaultService.prime` can take its place here alone once the bundle has it.
   */
  ready(project?: string, limit = 500): { total: number; items: Item[] } {
    return this.open().listItems({ ...(project ? { project } : {}), ready: true, sort: 'work', limit });
  }

  /** The item, or undefined for a key that names nothing. */
  item(key: string): Item | undefined {
    return this.open().read((v) => (v.hasItem(key) ? v.getItem(key) : undefined));
  }

  /** Its children, its backlinks, and the status of each item its links name. */
  related(key: string): RelatedItems {
    return this.open().getRelated(key);
  }

  /** Each key in its `dependsOn`, with the item it names, or undefined for a key that names nothing (unmet). */
  dependencies(key: string): Array<{ key: string; item: Item | undefined }> {
    return this.open().read((v) => (v.hasItem(key) ? v.dependencies(key) : []));
  }

  /** The items whose `dependsOn` names this one. */
  dependents(key: string): Item[] {
    return this.open().read((v) => (v.hasItem(key) ? v.dependents(key) : []));
  }

  /** Whether the item is ready, by core's rule. False for a key that names nothing. */
  isReady(key: string): boolean {
    return this.open().read((v) => v.hasItem(key) && v.isReady(v.getItem(key)));
  }

  /** The item's file in the open vault, for any key (whether or not an item has it). */
  itemPath(key: string): string {
    return this.open().read((v) => v.itemPath(key));
  }

  /**
   * The item as it is on disk now, with the whole vault: `snapshot()` re-reads every file, queued behind any write in
   * flight. The item panel's edits (SA-436) check against this just before they write. `item` is undefined for a key
   * that names nothing.
   */
  async fresh(key: string): Promise<{ item: Item | undefined; items: Item[] }> {
    const snap = await this.snapshot();
    return { item: snap.items.find((i) => i.key === key), items: snap.items };
  }

  /** An attachment's stored path as an absolute path (core resolves one stored inside the vault against its folder). */
  resolveAttachment(stored: string): string {
    return this.open().resolveAttachment(stored);
  }

  /** rules.cjs as the host loaded it, for the views' ordering and grouping. Only while the vault is open. */
  rules(): VaultRules {
    this.open();
    if (!this.modules) {
      throw new Error('The agent vault is not open: the bundle is not loaded.');
    }
    return this.modules.rules;
  }

  /** The statuses the workflow lets an item move to from `status`. */
  allowedMoves(status: Status): readonly Status[] {
    this.open();
    return this.modules?.rules.TRANSITIONS[status] ?? [];
  }

  // ----------------------------------------------------------------- writes
  // Each goes through VaultService's queue and takes the vault's cross-process write lock (todo-vault 0.12.0), which
  // re-reads the item from disk under the lock before it writes. A write can wait up to 30 s for another process to
  // let go, then fails with a VaultError that names the lock folder.

  transition(key: string, status: Status): Promise<Item> {
    return this.open().transition(key, status);
  }

  updateItem(key: string, patch: ItemPatch): Promise<Item> {
    return this.open().updateItem(key, patch);
  }

  /**
   * Appends a comment signed `author` (SA-454). The author is required here, and passed as VaultService's third
   * argument, which only todo-vault 0.12.0's types have: against v0.11.0's, whose host signed every comment "me" (a
   * comment the protocol forbids), this does not compile.
   */
  addComment(key: string, body: string, author: string): Promise<Item> {
    return this.open().addComment(key, body, author);
  }

  addLink(key: string, link: { type: LinkType; target: string; label?: string }): Promise<Item> {
    return this.open().addLink(key, link);
  }

  removeLink(key: string, link: LinkRow): Promise<Item> {
    return this.open().removeLink(key, link);
  }

  relabelLink(key: string, link: LinkRow, newLabel: string): Promise<Item> {
    return this.open().relabelLink(key, link, newLabel);
  }

  // -------------------------------------------------------------- internals

  /** The service, when the vault is open; otherwise throws, saying why. */
  private open(): VaultService {
    const s = this.current;
    if (s.kind === 'open' && this.service) {
      return this.service;
    }
    switch (s.kind) {
      case 'refused':
        throw new Error(`The agent vault is not open. ${s.reason}`);
      case 'failed':
        throw new Error(`The agent vault ${s.root} could not be opened: ${s.message}`);
      case 'opening':
        throw new Error(`The agent vault ${s.root} is still opening.`);
      default:
        throw new Error('The agent vault is not open: no view holds it.');
    }
  }

  /** Builds the link index from a snapshot (or drops it), and says so. */
  private setLinks(snapshot: VaultSnapshot | undefined): void {
    try {
      this.linkIdx = snapshot === undefined ? undefined : buildLinkIndex(Array.isArray(snapshot?.items) ? snapshot.items : []);
    } catch (err) {
      this.linkIdx = undefined;
      this.deps.log(`Agent vault: could not link sessions to items: ${message(err)}`);
    }
    for (const l of [...this.linkListeners]) {
      try {
        l();
      } catch (err) {
        this.deps.log(`Agent vault: a link listener failed: ${message(err)}`);
      }
    }
  }

  private setState(next: VaultHostState): void {
    this.current = next;
    if (next.kind !== 'open' && this.linkIdx) {
      this.setLinks(undefined);
    }
    for (const l of [...this.stateListeners]) {
      try {
        l(next);
      } catch (err) {
        this.deps.log(`Agent vault: a state listener failed: ${message(err)}`);
      }
    }
  }

  /** Queues one step that brings the vault in line with the holders and the setting; `reopen` for a new folder. */
  private step(reopen = false): void {
    this.steps = this.steps.then(() => this.apply(reopen)).catch((err) => this.deps.log(`Agent vault: ${message(err)}`));
  }

  /**
   * Stops the watcher, then waits for the work already queued on the service to finish (SA-464). Closing the watcher
   * does not end a reload it started just before: that reload still reads the vault and runs four git processes in its
   * folder (the snapshot's git status), so stop, dispose and deactivate would return while the folder is still in
   * use. `listScratch` is the cheapest call that joins the service's one queue, behind everything already in it; with
   * the watcher closed, nothing new joins it from the watcher's side.
   */
  private async stop(): Promise<void> {
    if (this.watchingNow && this.service) {
      this.watchingNow = false;
      const service = this.service;
      await service.stopWatching();
      await service.listScratch().catch(() => undefined);
    }
  }

  private async apply(reopen: boolean): Promise<void> {
    if (this.holders === 0 || this.disposed) {
      await this.stop();
      if (this.current.kind !== 'closed') {
        this.setState({ kind: 'closed' });
      }
      return;
    }
    const folder = this.deps.folder().trim();
    const folderState = vaultFolderState(folder, this.deps.probe);
    if (!(folderState === 'ok' || (folderState === 'no-protocol' && this.deps.personalOk(folder)))) {
      await this.stop();
      const reason = vaultFolderProblem(folderState, folder) ?? '';
      this.deps.log(`Agent vault: not opened. ${reason}`);
      this.setState({ kind: 'refused', folderState, reason });
      return;
    }
    const root = path.resolve(folder);
    if (!reopen && this.current.kind === 'open' && this.current.root === root && this.watchingNow) {
      return;
    }
    this.setState({ kind: 'opening', root });
    try {
      const service = this.ensureService();
      // open() stops the watcher on any vault it had, loads this one and starts watching it.
      const snapshot = await service.open(root);
      this.watchingNow = true;
      this.deps.log(`Agent vault: opened ${root}.`);
      this.setState({ kind: 'open', root });
      this.setLinks(snapshot);
    } catch (err) {
      // A vault that fails to load leaves the service on the one it had, still watched: stop that.
      this.watchingNow = true;
      await this.stop().catch(() => undefined);
      this.deps.log(`Agent vault: ${root} could not be opened: ${message(err)}`);
      this.setState({ kind: 'failed', root, message: message(err) });
    }
  }

  private ensureService(): VaultService {
    if (!this.service) {
      this.modules ??= this.deps.load();
      const service = new this.modules.host.VaultService({
        log: (msg, err) => this.deps.log(`Agent vault: ${msg} ${message(err)}`),
      });
      // Nothing here attaches files, so no copy can happen; this is the second guard for when something does.
      service.useSyncedRoots(syncedRootsFromEnv(this.deps.env ?? process.env));
      service.onChanged((snapshot) => {
        if (this.current.kind !== 'open') {
          return;
        }
        this.setLinks(snapshot);
        for (const l of [...this.changeListeners]) {
          try {
            l(snapshot);
          } catch (err) {
            this.deps.log(`Agent vault: a change listener failed: ${message(err)}`);
          }
        }
      });
      this.service = service;
    }
    return this.service;
  }
}
